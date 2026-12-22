// Search + trip orchestration extracted from useTimeTransit: run() splits
// the term on "+" — a single segment streams explore candidates pre-ranked
// by one-to-all reachability, 2–4 run the multi-stop optimizer (per-stop
// dwell, optional round trip, pinned places). Also owns the selected
// journey's live-departure compare and the watchdog mid-trip reroute.
// Trip inputs (origin/departure/dwell/pins) stay in the controller and
// arrive as args; the offline snapshot stays in useTripCache, reached
// through the tripCache bridge the controller fills once that hook mounts.
import { useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import {
  distance,
  optimizeKeystones,
  type KeystoneRoute,
  rank,
  rankByReachability,
  scanOrder,
  type Itinerary,
  type Pin,
  type Place,
  type ReachableStop,
  type Result,
  type TripChain,
} from "./core";
import { plan, planOptions, reachable, search } from "./api";
import {
  llmContext,
  parseQuery,
  rankPlaces,
  shouldParse,
  toTerm,
} from "./semantic"; // STAGE-1
import { discoverPlaces } from "./discovery";
import { nameScore } from "./suggestions"; // STAGE-1
import type { CachedPlan, SemanticParseResult } from "./contracts"; // STAGE-1
import {
  arrivalAtPoint,
  inCoverage,
  reachableStops,
  scan,
  scanItinerary,
  type ScanIndex,
  type ScanResult,
} from "./scan";
import { loadScanIndex } from "./scanData";
import { fetchTripDelays, feedStale } from "./gtfsrt"; // WAVE-2
import { transferTiers } from "./transferRisk";
import { liveDeparturesChained } from "./fallbackEta";
import { trySource } from "./liveSource";
import { loadPlaces, placesInCorridor, searchPlaces } from "./places";
import { searchPlaces as gmapsSearchPlaces } from "./gmaps"; // PHASE-B
import { observation } from "./reliability";
import { addObservations } from "./reliabilityStore";
import { transferViolations, type LiveDeparture } from "./transit";
import { departureSnapshot, resolveTripCandidates } from "./tripCandidates";
import { offline } from "./useTripCache"; // WAVE-2
import type { Preferences } from "./preferences";
let lastLiveCompare = 0;
type LiveOption = {
  trip: Itinerary;
  byIndex: Record<number, LiveDeparture>;
  delay: number;
  cancelled: boolean;
  realtime: boolean;
  end: number;
};
export type TripCacheBridge = {
  setOfflineCache: Dispatch<SetStateAction<CachedPlan | null>>;
  restoreCachedPlan: () => boolean;
};
// Prospect-stage candidate timing: local scan arrival (free in coverage)
// or one-to-all stop times + walk-off (one call outside it), with a
// direct-walk floor. Returns undefined when no estimate can see the
// place — the caller decides whether a real plan() is warranted.
export function candidateTimer(args: {
  origin: Place;
  start: Date;
  scan: Promise<{ idx: ScanIndex; r: ScanResult } | undefined>;
  oneToAll: () => Promise<ReachableStop[]>;
  walkSpeed: number;
  maxWalkM: number;
}): (place: Place) => Promise<number | undefined> {
  let oneToAllP: Promise<ReachableStop[]> | undefined;
  return async (place) => {
    const s = await args.scan;
    let est: number | undefined;
    if (s) {
      const at = arrivalAtPoint(
        s.idx,
        s.r,
        place,
        args.walkSpeed,
        args.maxWalkM,
      );
      if (at !== undefined) est = (at - args.start.getTime()) / 1000;
    } else {
      oneToAllP ??= args.oneToAll();
      const stops = await oneToAllP;
      let best = Infinity;
      for (const st of stops) {
        const km = distance(place, st);
        if (km * 1000 <= args.maxWalkM)
          best = Math.min(best, st.minutes * 60 + (km * 1000) / args.walkSpeed);
      }
      if (Number.isFinite(best)) est = best;
    }
    const walkM = distance(args.origin, place) * 1000;
    if (walkM <= args.maxWalkM)
      est = Math.min(est ?? Infinity, walkM / args.walkSpeed);
    return Number.isFinite(est) ? est : undefined;
  };
}
export function useTripSearch({
  origin,
  departure,
  arriveBy,
  preferences,
  pinned,
  dwell,
  dwells,
  stopPins,
  stopDeadlines = [],
  returnByMs,
  back,
  recordRecent,
  setError,
  recordProviders,
  tripCache,
}: {
  origin: Place;
  departure: string;
  arriveBy: boolean;
  preferences: Preferences;
  pinned: Record<string, Place>;
  dwell: number;
  dwells: number[];
  stopPins: (Pin | undefined)[];
  stopDeadlines?: (number | undefined)[];
  returnByMs?: number;
  back: boolean;
  recordRecent: (term: string) => void;
  setError: Dispatch<SetStateAction<string>>;
  recordProviders: (names: string[]) => void;
  tripCache: { current: TripCacheBridge };
}) {
  const exploreAbort = useRef<AbortController | null>(null),
    tripAbort = useRef<AbortController | null>(null);
  const [query, setQuery] = useState(""),
    [results, setResults] = useState<Result[]>([]),
    [selected, setSelected] = useState<Result | null>(null),
    [exploreBusy, setExploreBusy] = useState(false),
    [tripBusy, setTripBusy] = useState(false),
    [progress, setProgress] = useState([0, 0]),
    [chain, setChain] = useState<TripChain | null>(null),
    [chains, setChains] = useState<KeystoneRoute[]>([]),
    [chainWarnings, setChainWarnings] = useState<string[]>([]), // STAGE-3
    [chainNote, setChainNote] = useState(""),
    [scheduleOnly, setScheduleOnly] = useState(false),
    [interpreted, setInterpreted] = useState<string | null>(null), // STAGE-1
    [liveDepartures, setLiveDepartures] = useState<
      Record<number, LiveDeparture>
    >({}),
    [liveChoice, setLiveChoice] = useState<{
      trip: Itinerary;
      delay: number;
      options: {
        trip: Itinerary;
        delay: number;
        cancelled: boolean;
        realtime: boolean;
      }[];
    } | null>(null);
  function invalidateTrip() {
    tripAbort.current?.abort();
    tripAbort.current = null;
    setTripBusy(false);
    setChain(null);
    setChains([]);
    setChainWarnings([]); // STAGE-3
  }
  function abortExplore() {
    exploreAbort.current?.abort();
    setExploreBusy(false);
  }
  useEffect(() => {
    setLiveDepartures({});
    setLiveChoice(null);
    if (!selected) return;
    const c = new AbortController();
    const options = (
      selected.alternatives?.length ? selected.alternatives : [selected.trip]
    ).slice(0, 2);
    if (
      !options.some((trip) =>
        trip.legs.some((leg) => leg.mode !== "WALK" && leg.tripId),
      )
    )
      return;
    if (Date.now() - lastLiveCompare < 60000) return;
    lastLiveCompare = Date.now();
    const refs = options.flatMap((trip) => {
      const first = trip.legs.findIndex(
        (leg) => leg.mode !== "WALK" && leg.tripId,
      );
      return first < 0 ? [] : [{ trip, leg: trip.legs[first], index: first }];
    });
    liveDeparturesChained(
      refs.map((x) => x.leg),
      c.signal,
      { mode: "planning" },
    )
      .then((lives) => {
        if (c.signal.aborted) return;
        const checked = options.map((trip): LiveOption | null => {
          const mine = refs
            .map((x, i) => ({ ...x, live: lives[i] }))
            .filter((x) => x.trip === trip);
          const byIndex: Record<number, LiveDeparture> = {};
          for (const x of mine) {
            if (!x.live) continue;
            byIndex[x.index] = x.live;
            if (x.live.realtime && !x.live.cancelled)
              addObservations([
                observation(
                  { ...x.leg, scheduledStartTime: x.live.scheduledTime },
                  "feed",
                  "departure",
                  x.live.expectedTime,
                ),
              ]);
          }
          const known = mine
            .map((x) => x.live)
            .filter((l): l is LiveDeparture => !!l);
          const last = [...mine].reverse().find((x) => x.live)?.live;
          return {
            trip,
            byIndex,
            delay: last?.delay ?? 0,
            cancelled: known.some((l) => l.cancelled),
            realtime: known.some((l) => l.realtime),
            end: Date.parse(trip.endTime) + (last?.delay ?? 0) * 1000,
          };
        });
        const valid = checked.filter((x): x is LiveOption => !!x);
        if (!valid.length || !valid.some((x) => x.realtime || x.cancelled))
          return;
        const best =
          [...valid]
            .filter((x) => !x.cancelled)
            .sort((a, b) => a.end - b.end)[0] ?? valid[0];
        setLiveChoice({
          trip: best.trip,
          delay: best.delay,
          options: valid.map(({ trip, delay, cancelled, realtime }) => ({
            trip,
            delay,
            cancelled,
            realtime,
          })),
        });
        setLiveDepartures(best.byIndex);
      })
      .catch((e) => {
        if ((e as Error).name !== "AbortError") console.warn(e);
      });
    return () => c.abort();
  }, [selected]);
  // STAGE-1: pin parsed anchors to strong local name matches so the
  // optimizer can't drift to a different venue with a similar name
  async function anchorPins(
    result: SemanticParseResult,
    pins: Record<string, Place>,
  ) {
    await loadPlaces();
    const next = { ...pins };
    for (const anchor of result.high_priority_anchors) {
      const hit = searchPlaces(anchor.normalized_entity_name, origin).find(
        (p) => nameScore(anchor.normalized_entity_name, p.name) >= 500,
      );
      if (hit) next[anchor.normalized_entity_name.toLowerCase()] = hit;
    }
    return next;
  }
  async function run(
    term: string,
    pins = pinned,
    depth = 0,
    expand?: string[],
    constraints?: { min_rating: number | null; max_price: number | null },
  ) {
    if (!term.trim()) return;
    if (!depth) recordRecent(term); // depth>0 = internal semantic re-run
    // STAGE-1: offer free-form sentences to the semantic parser once per run
    if (!depth) {
      if (shouldParse(term, preferences.aiMode)) {
        const parsed = await parseQuery(term, await llmContext(origin));
        if (parsed) {
          const next = toTerm(parsed);
          const found = await anchorPins(parsed, pins);
          expand = parsed.related_terms.slice(0, 3);
          constraints = {
            min_rating: parsed.min_rating,
            max_price: parsed.max_price,
          };
          if (next !== term.trim()) {
            setInterpreted(next);
            return run(next, found, 1, expand, constraints);
          }
          pins = found;
        }
      }
      setInterpreted(null);
    }
    const segments = term
      .split("+")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length >= 2) return runTrip(term, segments, pins);
    return runExplore(term, pins, expand, constraints);
  }
  async function runExplore(
    term: string,
    pins = pinned,
    expand?: string[],
    constraints?: { min_rating: number | null; max_price: number | null },
  ) {
    const start = departureSnapshot(departure);
    exploreAbort.current?.abort();
    invalidateTrip();
    const c = new AbortController();
    exploreAbort.current = c;
    setQuery(term);
    setExploreBusy(true);
    setError("");
    tripCache.current.setOfflineCache(null);
    setResults([]);
    setSelected(null);
    setChain(null);
    setChains([]);
    setProgress([0, 0]);
    try {
      const reachPromise = reachable(origin, start, c.signal).catch(
        () => [] as ReachableStop[],
      );
      const scanPromise = loadScanIndex().catch(() => undefined);
      loadPlaces();
      // One-shot context for the run's LLM calls (origin + corridors);
      // undefined when AI is off — also gates the discovery branch below.
      const llmCtx =
        preferences.aiMode !== "none" ? await llmContext(origin) : undefined;
      const parsedQuery =
        !pins[term.trim().toLowerCase()] &&
        (!!expand?.length ||
          constraints?.min_rating != null ||
          constraints?.max_price != null);
      const candidates = pins[term.trim().toLowerCase()]
        ? [pins[term.trim().toLowerCase()]]
        : await (async () => {
            const terms = [term, ...(expand ?? []).slice(0, 3)];
            const seen = new Set<string>();
            const [remote, gm, discovered] = await Promise.all([
              Promise.all(terms.map((t) => search(t, origin, c.signal))).then(
                (a) => a.flat(),
              ),
              parsedQuery
                ? gmapsSearchPlaces(term, origin, c.signal)
                : Promise.resolve([]),
              // LLM discovery: niche/out-of-area names, geocode-verified
              // before they can enter the pool. Silent [] on any failure.
              llmCtx !== undefined
                ? discoverPlaces(term, llmCtx, origin, c.signal)
                : Promise.resolve([]),
            ]);
            const gplaces = gm
              .filter(
                (g) =>
                  (constraints?.min_rating == null ||
                    (g.detail.rating ?? 0) >= constraints.min_rating) &&
                  (constraints?.max_price == null ||
                    g.detail.priceLevel === undefined ||
                    g.detail.priceLevel <= constraints.max_price),
              )
              .map((g) => g.place);
            return [
              ...terms.flatMap((t) => searchPlaces(t, origin)),
              ...remote,
              ...gplaces,
              ...discovered,
            ].filter((p) => {
              const k = p.id ?? `${p.name.toLowerCase()}|${p.lat}|${p.lon}`;
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
          })();
      if (c.signal.aborted) return;
      const stops = await Promise.race([
        reachPromise,
        new Promise<ReachableStop[]>((resolve) =>
          setTimeout(() => resolve([]), 2500),
        ),
      ]);
      if (c.signal.aborted) return;
      const scanIdx = await scanPromise;
      if (scanIdx && inCoverage(scanIdx, origin)) {
        const t0 = start.getTime();
        const delays =
          t0 - Date.now() < 2 * 3600 * 1000
            ? await trySource("octa-rt", () => fetchTripDelays(c.signal), {
                timeoutMs: 6_000,
              })
            : undefined;
        if (c.signal.aborted) return;
        // STAGE-2
        stops.push(
          ...reachableStops(scanIdx, origin, t0, {
            walkSpeed: preferences.walkingSpeed,
            maxWalkM: preferences.walkDistance,
            delays,
          }),
        );
      }
      const reachable20 = rankByReachability(
        origin,
        candidates,
        stops,
        preferences.walkingSpeed,
        { verifiedOnly: preferences.verifiedOnly }, // STAGE-4
      ).slice(0, 24);
      // LLM-as-judge: for parsed queries the model reorders the top
      // reachability-ranked candidates by intent fit (names + kinds only,
      // never invented places); its picks get the expensive plan calls.
      // Display order stays journey-time via rank(found) downstream.
      let planned = reachable20.slice(0, 20);
      if (parsedQuery && reachable20.length > 8) {
        const order = await rankPlaces(term, reachable20, llmCtx, c.signal);
        if (c.signal.aborted) return;
        if (order?.length) {
          const picked = order.map((i) => reachable20[i]).filter(Boolean);
          const rest = reachable20.filter((p) => !picked.includes(p));
          planned = [...picked, ...rest].slice(0, 15);
        }
      }
      const distanceRanks = new Map(
        [...candidates]
          .sort((a, b) => distance(origin, a) - distance(origin, b))
          .map((p, i) => [p.id, i + 1]),
      );
      setProgress([0, planned.length]);
      setScheduleOnly(false);
      let done = 0;
      let usedScheduleFallback = false;
      const delaysForFallback =
        scanIdx &&
        inCoverage(scanIdx, origin) &&
        start.getTime() - Date.now() < 2 * 3600 * 1000
          ? await trySource("octa-rt", () => fetchTripDelays(c.signal), {
              timeoutMs: 4_000,
            }).catch(() => undefined)
          : undefined;
      const found: Result[] = [];
      let index = 0;
      await Promise.all(
        Array.from({ length: 3 }, async () => {
          while (!c.signal.aborted && index < planned.length) {
            const i = index++,
              p = planned[i];
            try {
              const alternatives = await planOptions(
                origin,
                p,
                start,
                c.signal,
                preferences,
                recordProviders,
                arriveBy,
              );
              const trip = alternatives[0];
              if (!trip)
                throw new Error("No route available for this destination.");
              found.push({
                place: p,
                trip,
                alternatives,
                distance: distance(origin, p),
                distanceRank: distanceRanks.get(p.id) ?? i + 1,
              });
              if (!c.signal.aborted) {
                setResults(rank(found));
                recordProviders(
                  trip.legs.flatMap((l) =>
                    l.agencyName ? [l.agencyName] : [],
                  ),
                );
              }
            } catch (e) {
              if (c.signal.aborted) continue;
              const fallbackTrip =
                scanIdx && inCoverage(scanIdx, origin) && inCoverage(scanIdx, p)
                  ? scanItinerary(scanIdx, origin, p, start.getTime(), {
                      walkSpeed: preferences.walkingSpeed,
                      maxWalkM: preferences.walkDistance,
                      delays: delaysForFallback,
                    })
                  : undefined;
              if (fallbackTrip) {
                usedScheduleFallback = true;
                found.push({
                  place: p,
                  trip: fallbackTrip as Itinerary,
                  alternatives: [fallbackTrip as Itinerary],
                  distance: distance(origin, p),
                  distanceRank: distanceRanks.get(p.id) ?? i + 1,
                });
                setResults(rank(found));
              } else {
                setError(
                  `Some routes could not be loaded: ${(e as Error).message}`,
                );
              }
            } finally {
              done++;
              if (!c.signal.aborted) setProgress([done, planned.length]);
            }
          }
        }),
      );
      if (!c.signal.aborted && usedScheduleFallback) {
        setScheduleOnly(true);
        setError(
          "Routing server unavailable — showing schedule estimates from local OCTA index.",
        );
      }
      if (!c.signal.aborted && !tripAbort.current && found.length)
        setSelected(rank(found)[0]);
      // WAVE-2: every fetch failed while offline → fall back to the
      // last displayed journey instead of an empty list
      else if (!c.signal.aborted && !found.length && offline())
        tripCache.current.restoreCachedPlan();
    } catch (e) {
      if (!c.signal.aborted) {
        // WAVE-2: a fetch-level network failure (TypeError) restores the
        // cached plan even if the browser still thinks it's online
        if (e instanceof TypeError && tripCache.current.restoreCachedPlan())
          setError("");
        else setError((e as Error).message);
      }
    } finally {
      if (!c.signal.aborted) setExploreBusy(false);
    }
  }
  function calibratedSpeed() {
    const samples = results.filter((r) => r.trip.duration > 0);
    return samples.length
      ? Math.max(
          5,
          Math.min(
            45,
            samples.reduce(
              (s, r) => s + (r.distance / r.trip.duration) * 3600,
              0,
            ) / samples.length,
          ),
        )
      : 18;
  }
  async function runTrip(term: string, segments: string[], pins = pinned) {
    if (segments.length > 4) {
      setError(
        "Multi-stop trips take up to 4 destinations — separate them with +.",
      );
      return;
    }
    tripAbort.current?.abort();
    abortExplore();
    const c = new AbortController();
    tripAbort.current = c;
    setQuery(term);
    setTripBusy(true);
    setScheduleOnly(false);
    setError("");
    tripCache.current.setOfflineCache(null);
    const speed = calibratedSpeed();
    setResults([]);
    setSelected(null);
    setChain(null);
    setChains([]);
    try {
      const start = departureSnapshot(departure);
      // STAGE-4: warm the scan + places indexes before resolving so segment
      // candidates can be filtered to the reachable-stop corridor
      const scanPromise = loadScanIndex().catch(() => undefined);
      loadPlaces();
      const corridor: { lat: number; lon: number }[] = [];
      const corridorReady = scanPromise
        .then((idx) => {
          if (idx && inCoverage(idx, origin))
            for (const si of scan(idx, origin, start.getTime(), {
              walkSpeed: preferences.walkingSpeed,
              maxWalkM: preferences.walkDistance,
            }).keys())
              corridor.push({ lat: idx.stops[si].la, lon: idx.stops[si].lo });
        })
        .catch(() => undefined);
      // GTFS-RT delays only need the index + departure — start fetching now
      // so the call overlaps candidate resolution instead of waiting on it
      const delaysPromise = scanPromise.then((idx) =>
        idx &&
        inCoverage(idx, origin) &&
        start.getTime() - Date.now() < 2 * 3600 * 1000
          ? trySource("octa-rt", () => fetchTripDelays(c.signal), {
              timeoutMs: 6_000,
            })
          : undefined,
      );
      const dedupe = (list: Place[]) => [
        ...new Map(list.map((p) => [p.id, p])).values(),
      ]; // STAGE-4
      // Tiered candidate timing — prospect ranking, not lock-in. Local
      // scan costs nothing; one-to-all is 1 call outside coverage; a real
      // plan() only runs for candidates the estimates can't see (stale
      // index, walks beyond maxWalkM). The routes a user actually sees
      // are still fully planned leg-by-leg by optimizeKeystones.
      const scanOpts = {
        walkSpeed: preferences.walkingSpeed,
        maxWalkM: preferences.walkDistance,
      };
      const estimate = candidateTimer({
        origin,
        start,
        scan: scanPromise.then((idx) =>
          idx && inCoverage(idx, origin)
            ? { idx, r: scan(idx, origin, start.getTime(), scanOpts) }
            : undefined,
        ),
        oneToAll: () =>
          reachable(origin, start, c.signal, 60).catch(
            () => [] as ReachableStop[],
          ),
        ...scanOpts,
      });
      const resolved = await resolveTripCandidates(
        segments.map((label, i) => {
          const m = /^([\\^$~])\s*(.+)$/.exec(label.trim());
          const text = m ? m[2].trim() : label.trim();
          const syntaxPin: Pin | undefined = m
            ? m[1] === "^"
              ? "first"
              : m[1] === "$"
                ? "last"
                : "middle"
            : undefined;
          const hit = pins[text.toLowerCase()];
          return {
            id: `seg-${i}`,
            label: hit?.name || text,
            candidates: hit ? [hit] : [],
            dwell: dwells[i] ?? dwell,
            pin: syntaxPin ?? stopPins[i],
            ...(stopDeadlines[i] !== undefined
              ? { deadlineMs: stopDeadlines[i] }
              : {}),
          };
        }),
        (query) =>
          search(query, origin, c.signal).then(async (r) => {
            await corridorReady; // STAGE-4
            return dedupe([
              ...placesInCorridor([query], corridor, {
                radiusM: preferences.walkDistance,
                verifiedOnly: preferences.verifiedOnly ?? false,
                origin,
              }),
              ...searchPlaces(query, origin),
              ...r,
            ]);
          }),
        async (place) => {
          const est = await estimate(place);
          if (est !== undefined) return { duration: est };
          return plan(
            origin,
            place,
            start,
            c.signal,
            preferences,
            recordProviders,
            arriveBy,
          );
        },
        c.signal,
      );
      const scanIdx = await scanPromise; // settled alongside corridorReady
      const delays = await delaysPromise; // started before resolution
      const hasTimeWindow =
        returnByMs !== undefined ||
        resolved.some((s) => s.deadlineMs !== undefined);
      let order =
        scanIdx && inCoverage(scanIdx, origin)
          ? scanOrder(scanIdx, origin, resolved, start.getTime(), {
              back,
              walkSpeed: preferences.walkingSpeed,
              maxWalkM: preferences.walkDistance,
              delays,
              verifiedOnly: preferences.verifiedOnly,
              returnByMs,
            })
          : undefined;
      let windowFallbackNote = "";
      if (order && !order.length && hasTimeWindow && scanIdx) {
        order = scanOrder(
          scanIdx,
          origin,
          resolved.map((s) => ({ ...s, deadlineMs: undefined })),
          start.getTime(),
          {
            back,
            walkSpeed: preferences.walkingSpeed,
            maxWalkM: preferences.walkDistance,
            delays,
            verifiedOnly: preferences.verifiedOnly,
          },
        );
        windowFallbackNote =
          "No route meets every deadline/return-by — showing closest achievable order.";
      }
      if (order && resolved.some((s) => s.pin)) {
        const free = scanOrder(
          scanIdx!,
          origin,
          resolved.map((s) => ({ ...s, pin: undefined })),
          start.getTime(),
          {
            back,
            walkSpeed: preferences.walkingSpeed,
            maxWalkM: preferences.walkDistance,
            delays,
            verifiedOnly: preferences.verifiedOnly,
            returnByMs: windowFallbackNote ? undefined : returnByMs,
          },
        );
        const saved = (order[0]?.total ?? 0) - (free[0]?.total ?? 0);
        if (saved > 120 && free[0]) {
          const seq = free[0].combo.map((v) => v.stop.label).join(" → ");
          setChainNote(
            [
              windowFallbackNote,
              `Reordering as ${seq} saves about ${Math.round(saved / 60)} min`,
            ]
              .filter(Boolean)
              .join(" · "),
          );
        } else setChainNote(windowFallbackNote);
      } else setChainNote(windowFallbackNote);
      let usedScheduleFallback = false;
      const routes = await optimizeKeystones(
        origin,
        resolved,
        start,
        back,
        async (a, b, t) => {
          try {
            return await plan(
              a,
              b,
              t,
              c.signal,
              preferences,
              recordProviders,
              arriveBy,
            );
          } catch (e) {
            if (c.signal.aborted) throw e;
            const fb =
              scanIdx && inCoverage(scanIdx, a) && inCoverage(scanIdx, b)
                ? scanItinerary(scanIdx, a, b, t.getTime(), {
                    walkSpeed: preferences.walkingSpeed,
                    maxWalkM: preferences.walkDistance,
                    delays,
                  })
                : undefined;
            if (fb) {
              usedScheduleFallback = true;
              return fb as Itinerary;
            }
            throw e;
          }
        },
        speed,
        order,
        3,
        returnByMs,
      );
      if (!c.signal.aborted && usedScheduleFallback) {
        setScheduleOnly(true);
        setError(
          "Routing server unavailable — showing schedule estimates from local OCTA index.",
        );
      }
      if (!c.signal.aborted) {
        const trip = routes[0].chain;
        setChains(routes);
        setChain(trip);
        setSelected(null);
        // STAGE-3: live transfer check — first boarding leg per visit vs the
        // rider's planned arrival; shares the 60s live-compare throttle
        const refs = trip.visits
          .map((v, visit) => ({
            visit,
            leg: v.trip.legs.find((l) => l.mode !== "WALK" && l.tripId),
          }))
          .filter((r) => !!r.leg);
        // Risk-tiered cadence: HIGH_RISK transfers poll every 15s (tight
        // windows need Transit-grade data), everything else stays at 60s.
        // A stale feed elevates sub-9-minute buffers into HIGH_RISK.
        const risk = transferTiers(trip, { staleFeed: feedStale() });
        const pollMs = Math.min(60_000, ...risk.map((p) => p.pollIntervalMs));
        if (
          refs.length &&
          refs.some(
            (r) =>
              Date.parse(r.leg!.scheduledStartTime || r.leg!.startTime) -
                Date.now() <
              2 * 3600 * 1000,
          ) &&
          Date.now() - lastLiveCompare >= pollMs
        ) {
          lastLiveCompare = Date.now();
          liveDeparturesChained(
            refs.map((r) => r.leg!),
            c.signal,
            { mode: "guidance" },
          )
            .then((lives) => {
              if (c.signal.aborted) return;
              const byVisit: (LiveDeparture | undefined)[] = [];
              refs.forEach((r, i) => (byVisit[r.visit] = lives[i]));
              setChainWarnings(
                transferViolations(trip, byVisit).map((x) => {
                  const live = byVisit[x.visit];
                  return `${live?.routeName || "Transit"} ${
                    x.cancelled ? "is cancelled" : "leaves before you arrive"
                  } · ${trip.visits[x.visit].place.name}`;
                }),
              );
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      if (!c.signal.aborted) {
        if (e instanceof TypeError && tripCache.current.restoreCachedPlan())
          setError("");
        else setError((e as Error).message);
      }
    } finally {
      if (!c.signal.aborted) setTripBusy(false);
    }
  }
  // mid-trip reroute: replace the selected journey — or re-solve remaining
  // unvisited stops in an active multi-stop chain — from the rider's position
  async function reroute(from: { lat: number; lon: number }, at: number) {
    const here: Place = { id: "reroute", name: "Current location", ...from };
    if (chain) {
      const remaining = chain.visits.filter((v) => {
        const end = Date.parse(v.trip.endTime);
        return !Number.isFinite(end) || end > at;
      });
      if (remaining.length < 2) {
        if (!remaining.length) return;
        const target = remaining[0];
        const scanIdx = await loadScanIndex().catch(() => undefined);
        const trip = await plan(
          here,
          target.place,
          new Date(at),
          undefined,
          preferences,
        ).catch(() =>
          scanIdx &&
          inCoverage(scanIdx, here) &&
          inCoverage(scanIdx, target.place)
            ? (scanItinerary(scanIdx, here, target.place, at, {
                walkSpeed: preferences.walkingSpeed,
                maxWalkM: preferences.walkDistance,
              }) as Itinerary | undefined)
            : undefined,
        );
        if (!trip) return;
        setChain({
          visits: [{ stop: target.stop, place: target.place, trip }],
          duration: trip.duration + target.stop.dwell * 60,
        });
        return;
      }
      const scanIdx = await loadScanIndex().catch(() => undefined);
      const stops = remaining.map((v) => ({
        ...v.stop,
        candidates: [v.place],
      }));
      const order =
        scanIdx && inCoverage(scanIdx, here)
          ? scanOrder(scanIdx, here, stops, at, {
              back: !!chain.returnTrip,
              walkSpeed: preferences.walkingSpeed,
              maxWalkM: preferences.walkDistance,
              returnByMs,
            })
          : undefined;
      let usedFallback = false;
      const routes = await optimizeKeystones(
        here,
        stops,
        new Date(at),
        !!chain.returnTrip,
        async (a, b, t) => {
          try {
            return await plan(a, b, t, undefined, preferences);
          } catch (e) {
            const fb =
              scanIdx && inCoverage(scanIdx, a) && inCoverage(scanIdx, b)
                ? scanItinerary(scanIdx, a, b, t.getTime(), {
                    walkSpeed: preferences.walkingSpeed,
                    maxWalkM: preferences.walkDistance,
                  })
                : undefined;
            if (fb) {
              usedFallback = true;
              return fb as Itinerary;
            }
            throw e;
          }
        },
        calibratedSpeed(),
        order?.length ? order : undefined,
        3,
        returnByMs,
      ).catch(() => undefined);
      if (!routes?.length) return;
      if (usedFallback) setScheduleOnly(true);
      setChains(routes);
      setChain(routes[0].chain);
      setChainWarnings([
        `Re-routed ${remaining.length} remaining stops from current location.`,
      ]);
      return;
    }
    if (!selected) return;
    const scanIdx = await loadScanIndex().catch(() => undefined);
    const opts = await planOptions(
      here,
      selected.place,
      new Date(at),
      undefined,
      preferences,
    ).catch(() => undefined);
    if (opts?.length) {
      setLiveChoice(null);
      setSelected({ ...selected, trip: opts[0], alternatives: opts.slice(1) });
      return;
    }
    const fb =
      scanIdx &&
      inCoverage(scanIdx, here) &&
      inCoverage(scanIdx, selected.place)
        ? (scanItinerary(scanIdx, here, selected.place, at, {
            walkSpeed: preferences.walkingSpeed,
            maxWalkM: preferences.walkDistance,
          }) as Itinerary | undefined)
        : undefined;
    if (!fb) return;
    setScheduleOnly(true);
    setLiveChoice(null);
    setSelected({ ...selected, trip: fb, alternatives: [fb] });
  }
  return {
    query,
    setQuery,
    results,
    setResults,
    selected,
    setSelected,
    exploreBusy,
    tripBusy,
    progress,
    setProgress,
    chain,
    setChain,
    chains,
    setChains,
    chainWarnings, // STAGE-3
    chainNote,
    scheduleOnly,
    interpreted,
    setInterpreted,
    liveDepartures,
    liveChoice,
    run,
    reroute,
    invalidateTrip,
    abortExplore,
  };
}
