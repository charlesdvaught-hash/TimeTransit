import { useEffect, useRef, useState } from "react";
import type { Leg, Place, TripChain } from "./core";
import {
  transitLeg,
  simulationTrace,
  initialBoarding,
  updateBoarding,
} from "./boarding";
import { useTripTracking } from "./useTripTracking";
import { addObservations } from "./reliabilityStore";
import { observation } from "./reliability";
import { fetchTripDelays, fetchVehiclePositions } from "./gtfsrt";
import { trySource } from "./liveSource";
import { metroBusFor } from "./metro";
import { liveVehicle } from "./transit";
import { loadScanIndex } from "./scanData";
import { inCoverage } from "./scan";
import {
  checkChainDeadlines,
  liveBusFor,
  lookAheadBails,
  watchJourney,
  type WatchdogResult,
} from "./watchdog";
import type { LookAheadBailPoint } from "./contracts";
import { time } from "./display";

function alertPing() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    osc.frequency.value = 880;
    osc.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    setTimeout(() => ctx.close(), 500);
  } catch {
    /* audio blocked until user gesture */
  }
  navigator.vibrate?.([180, 80, 180]);
}

export function TripTracker({
  legs,
  chain,
  returnByMs,
  onApply,
  onBus,
  onDestPois,
}: {
  legs: Leg[];
  chain?: TripChain | null;
  returnByMs?: number;
  onApply?: (from: { lat: number; lon: number }, at: number) => void;
  onBus?: (pos: { lat: number; lon: number } | null) => void;
  onDestPois?: (pois: Place[]) => void;
}) {
  const tracking = useTripTracking(legs),
    [delay, setDelay] = useState(4),
    [index, setIndex] = useState(0),
    [message, setMessage] = useState(""),
    [notice, setNotice] = useState<WatchdogResult>(null),
    [bails, setBails] = useState<LookAheadBailPoint[]>([]),
    [busInfo, setBusInfo] = useState<{
      stopsAway?: number;
      eta?: number;
    } | null>(null),
    lastNotice = useRef("");
  const transit = legs.filter(transitLeg);

  // watchdog: while tracking, re-check the plan against realtime delays
  const w = tracking.watch;
  useEffect(() => {
    if (!tracking.active || !w?.fix) return;
    let alive = true;
    let pollMs = 30_000;
    const tick = async () => {
      const index = await loadScanIndex().catch(() => undefined);
      if (!alive) return;
      const covered = index && inCoverage(index, w.fix);
      const [delays, vehicles] = covered
        ? await Promise.all([
            trySource("octa-rt", () => fetchTripDelays(), { timeoutMs: 6_000 }),
            trySource("octa-rt", () => fetchVehiclePositions(), {
              timeoutMs: 6_000,
            }),
          ])
        : [undefined, undefined];
      if (!alive) return;
      const leg = transit[w.legIndex];
      let bus =
        vehicles && leg && index
          ? liveBusFor(index, leg, vehicles, delays, Date.now())
          : null;
      // GTFS-RT has no match (non-OCTA leg or missing trip) — try
      // Metro's own position ws (free, keyless), then Transit's
      // vehicle feed, which covers all agencies it serves.
      if (!bus && leg)
        bus =
          (await trySource("metro-rt", () => metroBusFor(leg), {
            timeoutMs: 11_000,
          })) ?? null;
      if (!bus && leg)
        bus =
          (await trySource("transit", () => liveVehicle(leg), {
            timeoutMs: 6_000,
          })) ?? null;
      onBus?.(bus);
      setBusInfo(bus);
      // watchdog below rides on the local scan index — outside coverage it
      // can't run, but the live marker above still can.
      if (!covered || !index) return;
      const r = watchJourney({
        index,
        legs,
        transitIndex: w.legIndex,
        phase: w.phase === "alighted" ? "waiting" : w.phase,
        position: { lat: w.fix.lat, lon: w.fix.lon },
        now: Date.now(),
        delays,
      });
      if (alive && r) {
        const key = `${r.kind}|${r.hint}`;
        if (key !== lastNotice.current) {
          lastNotice.current = key;
          alertPing();
        }
        setNotice(r);
      }
      // Look-ahead: early-exit points while boarded. An actionable bail or
      // a blown connection tightens the loop to 15s — seconds matter there.
      const b =
        w.phase === "boarded"
          ? lookAheadBails({
              index,
              legs,
              transitIndex: w.legIndex,
              delays,
              now: Date.now(),
            })
          : [];
      if (alive) {
        setBails(b);
        pollMs = b.length || r?.kind === "missed" ? 15_000 : 30_000;
      }
    };
    const loop = async () => {
      await tick();
      if (alive) timer = window.setTimeout(loop, pollMs);
    };
    let timer = 0;
    void loop();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [tracking.active, w?.phase, w?.legIndex]);
  useEffect(() => {
    if (!tracking.active) {
      setNotice(null);
      setBails([]);
      setBusInfo(null);
      lastNotice.current = "";
      onBus?.(null);
    }
  }, [tracking.active]); // eslint-disable-line react-hooks/exhaustive-deps
  // Wave-2: surface the boarded leg's destination-stop POIs to the panel/map
  useEffect(() => {
    onDestPois?.(tracking.destPois);
  }, [tracking.destPois]); // eslint-disable-line react-hooks/exhaustive-deps
  const simulation =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("simulate") === "1";
  function seed() {
    try {
      const leg = transit[Math.min(index, transit.length - 1)];
      if (!leg) throw new Error("Select a simulation leg.");
      if (delay >= -1 && delay <= 5)
        throw new Error(
          "Choose earlier than −1 min or later than 5 min to demonstrate an unreliable flag. Four minutes late is on time by the configured threshold.",
        );
      for (let i = 0; i < 5; i++) {
        const demo = { ...leg, tripId: `demo-${leg.tripId}-${i}` };
        let state = initialBoarding();
        for (const fix of simulationTrace(demo, delay * 60))
          state = updateBoarding(state, fix, demo);
        if (!state.departure || state.phase !== "alighted")
          throw new Error("Synthetic trace could not establish a full ride.");
        addObservations([
          observation(
            demo,
            "gps",
            "departure",
            new Date(state.departure).toISOString(),
            true,
          ),
          observation(
            demo,
            "gps",
            "arrival",
            new Date(state.arrival!).toISOString(),
            true,
          ),
        ]);
      }
      setMessage(
        "Seeded 5 SIMULATED trips. Enable ‘Show simulated data only’ in Route reliability.",
      );
    } catch (e) {
      setMessage((e as Error).message);
    }
  }
  return (
    <div className="trip-tracker">
      <div>
        <button
          className="tracking-button"
          disabled={!transit.length || tracking.active}
          onClick={() => tracking.start()}
        >
          Start trip · GPS
        </button>
        {tracking.active && (
          <button onClick={tracking.stop}>Stop tracking</button>
        )}
      </div>
      <p className="tracking-status" role="status">
        {tracking.status ||
          (transit.length
            ? "Opt-in GPS boarding estimate · no location history saved"
            : "Select a bus or train journey to track boarding")}
      </p>
      {tracking.error && <p role="alert">{tracking.error}</p>}
      {busInfo?.eta && tracking.active && (
        <p className="bus-eta" role="status">
          Your bus
          {busInfo.stopsAway !== undefined && busInfo.stopsAway > 0
            ? ` is ${busInfo.stopsAway} stop${busInfo.stopsAway === 1 ? "" : "s"} away`
            : ""}{" "}
          · arrives ~{time(new Date(busInfo.eta))}
        </p>
      )}
      {notice && tracking.active && (
        <p className="reroute-notice" role="alert">
          {notice.kind === "better" ? (
            <>
              Faster now: {notice.hint} · arrive {time(new Date(notice.eta))} (−
              {notice.savesMin} min)
              {onApply && (
                <button
                  onClick={() => {
                    if (tracking.watch?.fix)
                      onApply(
                        {
                          lat: tracking.watch.fix.lat,
                          lon: tracking.watch.fix.lon,
                        },
                        Date.now(),
                      );
                    setNotice(null);
                  }}
                >
                  Switch route
                </button>
              )}
            </>
          ) : (
            <>
              Heads up: {notice.hint}
              {notice.eta
                ? ` · best fallback arrives ${time(new Date(notice.eta))}`
                : ""}
            </>
          )}
          <button aria-label="Dismiss" onClick={() => setNotice(null)}>
            ×
          </button>
          <img
            className="notice-badge"
            src="transit-api-badge.svg"
            alt="Powered by Transit"
          />
        </p>
      )}
      {tracking.active &&
        chain?.visits?.length &&
        (() => {
          const delayMs =
            busInfo?.eta && transit[tracking.watch?.legIndex ?? 0]
              ? Math.max(
                  0,
                  busInfo.eta -
                    Date.parse(
                      transit[tracking.watch?.legIndex ?? 0].startTime || "",
                    ),
                )
              : 0;
          const risk = checkChainDeadlines(chain, {
            nowMs: Date.now(),
            delayMs: Number.isFinite(delayMs) ? delayMs : 0,
            returnByMs,
          });
          if (!risk.atRisk) return null;
          const parts: string[] = [];
          if (risk.breachedStops.length) {
            const first = risk.breachedStops[0];
            parts.push(`${first.label} ~${first.lateMin} min past deadline`);
          }
          if (risk.returnLateMin !== undefined)
            parts.push(`return ~${risk.returnLateMin} min late`);
          return (
            <p className="reroute-notice" role="alert">
              Deadline at risk: {parts.join(" · ")}
              {onApply && tracking.watch?.fix && (
                <button
                  onClick={() =>
                    onApply(
                      {
                        lat: tracking.watch!.fix!.lat,
                        lon: tracking.watch!.fix!.lon,
                      },
                      Date.now(),
                    )
                  }
                >
                  Re-route remaining
                </button>
              )}
            </p>
          );
        })()}
      {bails[0] && tracking.active && (
        <p className="reroute-notice" role="alert">
          Exit in {bails[0].stopsAhead} stop
          {bails[0].stopsAhead === 1 ? "" : "s"} at {bails[0].stopName}
          {bails[0].interceptRouteName
            ? ` · catch ${bails[0].interceptRouteName}`
            : ""}
          {bails[0].interceptDepartureEpoch
            ? ` ~${time(new Date(bails[0].interceptDepartureEpoch))}`
            : ""}{" "}
          · saves ~{bails[0].netTimeSavedMinutes} min
          {onApply && (
            <button
              onClick={() => {
                onApply(
                  { lat: bails[0].lat, lon: bails[0].lon },
                  bails[0].estimatedArrivalEpoch,
                );
                setBails([]);
              }}
            >
              Exit & replan
            </button>
          )}
          <button aria-label="Dismiss" onClick={() => setBails([])}>
            ×
          </button>
        </p>
      )}
      {simulation && (
        <details className="simulation-controls">
          <summary>Simulation lab · synthetic data only</summary>
          <select
            aria-label="Simulation leg"
            value={Math.min(index, Math.max(0, transit.length - 1))}
            onChange={(e) => setIndex(Number(e.target.value))}
          >
            {transit.map((l, i) => (
              <option key={i} value={i}>
                {l.agencyName} · {l.routeShortName || l.mode} · {l.from.name}
              </option>
            ))}
          </select>
          <label>
            Delay (minutes; negative = early)
            <input
              aria-label="Simulation delay"
              type="number"
              min="-30"
              max="60"
              value={delay}
              onChange={(e) =>
                setDelay(Math.max(-30, Math.min(60, Number(e.target.value))))
              }
            />
          </label>
          <button
            disabled={!transit.length || tracking.active}
            onClick={() =>
              tracking.start(true, delay, Math.min(index, transit.length - 1))
            }
          >
            Simulate ride
          </button>
          <button disabled={!transit.length} onClick={seed}>
            Seed 5 demo trips
          </button>
          <p>{message}</p>
        </details>
      )}
      <small>
        Estimates can mistake a nearby vehicle or parallel route. Keep this page
        open; GPS may pause in the background. No route can be identified from
        GPS alone.
      </small>
    </div>
  );
}
