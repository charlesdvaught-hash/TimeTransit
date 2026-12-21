import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBreaker, isRetryableStatus, retryAfterMs } from "./resilience";
import {
  isSyncDirty,
  mergeSyncState,
  resetSyncBreaker,
  saveSync,
  syncConfigured,
  syncState,
  type SyncState,
} from "./syncClient";
import { scanItinerary, type ScanIndex } from "./scan";
import {
  diversifyRoutes,
  scanOrder,
  type KeystoneRoute,
  type Place,
  type TripChain,
} from "./core";
import { applyAdventure, validateAdventure } from "./assistant";
import { checkChainDeadlines } from "./watchdog";
import { readCachedPlan, writeCachedPlan } from "./storage";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
  };
}

describe("resilience primitives", () => {
  it("opens on failure, backs off exponentially, half-opens, and recovers", () => {
    const b = createBreaker({
      baseMs: 1000,
      maxMs: 4000,
      unconfiguredMs: 60000,
    });
    expect(b.state(0)).toBe("closed");
    b.fail({ now: 0 });
    expect(b.state(500)).toBe("open");
    expect(b.allow(500)).toBe(false);
    expect(b.state(1000)).toBe("half-open");
    expect(b.allow(1000)).toBe(true);
    b.fail({ now: 1000 });
    expect(b.downUntil()).toBe(3000);
    b.ok();
    expect(b.state(3000)).toBe("closed");
    b.fail({ unconfigured: true, now: 10000 });
    expect(b.downUntil()).toBe(70000);
  });

  it("classifies retryable statuses and parses Retry-After", () => {
    expect([429, 502, 503, 504].every(isRetryableStatus)).toBe(true);
    expect([400, 401, 403, 404, 422].some(isRetryableStatus)).toBe(false);
    expect(retryAfterMs("2")).toBe(2000);
    expect(retryAfterMs("99", 4000)).toBe(4000);
    expect(retryAfterMs("nope")).toBeUndefined();
  });
});

describe("syncClient resilience", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
    resetSyncBreaker();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("works safely without global location", () => {
    expect(syncConfigured()).toBe(false);
    saveSync({ url: "https://relay.example", token: "tok" });
    expect(syncConfigured()).toBe(true);
  });

  it("marks dirty on 502, cools down, and recovers after cooldown elapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    saveSync({ url: "https://relay.example", token: "tok" });
    const base: SyncState = {
      bookmarks: [],
      favoriteLines: [],
      recentSearches: [],
      updatedAt: 1000,
    };
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    expect(await syncState(base)).toBeNull();
    expect(isSyncDirty()).toBe(true);
    expect(await syncState(base)).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(31_000);
    spy
      .mockResolvedValueOnce(
        new Response(JSON.stringify(base), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(base), { status: 200 }),
      );
    expect(await syncState(base)).toEqual(base);
    expect(isSyncDirty()).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("merges per-item without dropping edits from either device", () => {
    const local: SyncState = {
      bookmarks: [
        {
          id: "home",
          label: "Home New",
          icon: "home",
          lat: 1,
          lon: 2,
          updatedAt: 200,
        },
        {
          id: "gym",
          label: "Gym",
          icon: "gym",
          lat: 3,
          lon: 4,
          updatedAt: 150,
        },
      ],
      favoriteLines: [{ routeId: "55", shortName: "55" }],
      recentSearches: [{ id: "r1", label: "Coffee", ts: 200 }],
      updatedAt: 200,
    };
    const remote: SyncState = {
      bookmarks: [
        {
          id: "home",
          label: "Home Old",
          icon: "home",
          lat: 1,
          lon: 2,
          updatedAt: 100,
        },
        {
          id: "work",
          label: "Work",
          icon: "work",
          lat: 5,
          lon: 6,
          updatedAt: 180,
        },
      ],
      favoriteLines: [{ routeId: "43", shortName: "43" }],
      recentSearches: [{ id: "r2", label: "Museum", ts: 250 }],
      updatedAt: 250,
    };
    const merged = mergeSyncState(local, remote);
    expect(merged.bookmarks.map((b) => b.label)).toEqual([
      "Home New",
      "Work",
      "Gym",
    ]);
    expect(merged.favoriteLines.map((f) => f.routeId).sort()).toEqual([
      "43",
      "55",
    ]);
    expect(merged.recentSearches.map((r) => r.label)).toEqual([
      "Museum",
      "Coffee",
    ]);
    expect(merged.updatedAt).toBe(250);
  });
});

describe("api transient retries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries transient 503 and succeeds without failing caller", async () => {
    const { searchOrigin } = await import("./api");
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("busy", { status: 503, headers: { "Retry-After": "0" } }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            features: [
              {
                properties: {
                  osm_id: 99,
                  name: "Retry Test Place",
                  city: "LA",
                },
                geometry: { coordinates: [-118.2, 34.0] },
              },
            ],
          }),
          { status: 200 },
        ),
      );
    const out = await searchOrigin("retry-unique-origin-503", {
      id: "o",
      name: "O",
      lat: 34.0,
      lon: -118.2,
    });
    expect(out[0].name).toContain("Retry Test Place");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("does not retry terminal 404 errors", async () => {
    const { searchOrigin } = await import("./api");
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("not found", { status: 404 }));
    await expect(
      searchOrigin("terminal-404-unique-origin", {
        id: "o",
        name: "O",
        lat: 34.0,
        lon: -118.2,
      }),
    ).rejects.toThrow("404");
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("events cooldown recovery", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("cools down after 502 and recovers when cooldown expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    vi.stubEnv("VITE_TRANSIT_RELAY", "https://relay.example");
    const ev = await import("./events");
    ev.resetEventsBreaker();
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("down", { status: 502 }));
    expect(await ev.searchEvents({ lat: 33.8, lon: -117.9 })).toEqual([]);
    expect(ev.eventsEnabled).toBe(false);
    expect(await ev.searchEvents({ lat: 33.8, lon: -117.9 })).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    spy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          events: [
            {
              id: "e1",
              title: "Show",
              venue: "V",
              lat: 33.8,
              lon: -117.9,
              start: "2026-12-21T20:00:00Z",
              source: "mobilizon",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const recovered = await ev.searchEvents({ lat: 33.8, lon: -117.9 });
    expect(recovered).toHaveLength(1);
    expect(ev.eventsEnabled).toBe(true);
  });
});

const syntheticIndex: ScanIndex = {
  v: 1,
  feed: { start: "20260101", end: "20271231" },
  bbox: [33.6, -118.1, 34.0, -117.6],
  stops: [
    { i: "S0", n: "Origin Stop", la: 33.7, lo: -117.9 },
    { i: "S1", n: "Mid Stop", la: 33.72, lo: -117.9 },
    { i: "S2", n: "Dest Stop", la: 33.75, lo: -117.9 },
  ],
  services: [{ id: "SVC", d: 127, s: "20260101", e: "20271231", x: [] }],
  patterns: [
    {
      r: "55",
      rid: "55",
      dir: 0,
      h: "North",
      c: "e95420",
      rt: 3,
      stops: [0, 1, 2],
      trips: [
        { s: 0, i: "T1", t: [36000, 36600, 37200] },
        { s: 0, i: "T2", t: [37200, 37800, 38400] },
      ],
    },
  ],
  walks: [],
};

describe("scanItinerary schedule-only fallback", () => {
  it("reconstructs a bus itinerary with GTFS-RT delay", () => {
    const departMs = Date.parse("2026-12-21T17:58:00Z"); // 09:58 PST
    const delays = new Map([["T1", new Map([["S2", { d: 180 }]])]]);
    const it = scanItinerary(
      syntheticIndex,
      { id: "o", name: "O", lat: 33.7, lon: -117.9 },
      { id: "d", name: "D", lat: 33.75, lon: -117.9 },
      departMs,
      { delays, maxWalkM: 500 },
    );
    expect(it).toBeDefined();
    expect(
      it!.legs.some((l) => l.mode === "BUS" && l.routeShortName === "55"),
    ).toBe(true);
    const bus = it!.legs.find((l) => l.mode === "BUS")!;
    expect(Date.parse(bus.endTime) - Date.parse(bus.scheduledEndTime!)).toBe(
      180_000,
    );
  });

  it("returns direct walk for close destinations", () => {
    const it = scanItinerary(
      syntheticIndex,
      { id: "o", name: "O", lat: 33.7, lon: -117.9 },
      { id: "d", name: "D", lat: 33.701, lon: -117.9 },
      Date.parse("2026-12-21T17:58:00Z"),
      { maxWalkM: 500 },
    );
    expect(it?.legs).toHaveLength(1);
    expect(it?.legs[0].mode).toBe("WALK");
  });
});

describe("Adventure deadlines, return_by, and route diversity", () => {
  it("prunes stop orders that miss a deadlineMs or returnByMs", () => {
    const departMs = Date.parse("2026-12-21T17:58:00Z"); // 09:58 PST
    const origin: Place = { id: "o", name: "O", lat: 33.7, lon: -117.9 };
    const mid: Place = {
      id: "m",
      name: "Post Office",
      lat: 33.72,
      lon: -117.9,
    };
    const far: Place = { id: "f", name: "Museum", lat: 33.75, lon: -117.9 };
    const ok = scanOrder(
      syntheticIndex,
      origin,
      [
        {
          id: "s1",
          label: "Post Office",
          candidates: [mid],
          dwell: 5,
          deadlineMs: departMs + 15 * 60_000,
        },
        { id: "s2", label: "Museum", candidates: [far], dwell: 5 },
      ],
      departMs,
      { maxWalkM: 500, returnByMs: departMs + 50 * 60_000 },
    );
    expect(ok).toHaveLength(1);
    expect(ok[0].combo.map((v) => v.stop.id)).toEqual(["s1", "s2"]);

    const missedReturn = scanOrder(
      syntheticIndex,
      origin,
      [
        {
          id: "s1",
          label: "Post Office",
          candidates: [mid],
          dwell: 5,
          deadlineMs: departMs + 15 * 60_000,
        },
        { id: "s2", label: "Museum", candidates: [far], dwell: 5 },
      ],
      departMs,
      { maxWalkM: 500, returnByMs: departMs + 40 * 60_000 },
    );
    expect(missedReturn).toEqual([]);

    const missed = scanOrder(
      syntheticIndex,
      origin,
      [
        {
          id: "s1",
          label: "Post Office",
          candidates: [mid],
          dwell: 5,
          deadlineMs: departMs + 5 * 60_000,
        },
        { id: "s2", label: "Museum", candidates: [far], dwell: 5 },
      ],
      departMs,
      { maxWalkM: 500 },
    );
    expect(missed).toEqual([]);
  });

  it("prefers diverse transit routes when selecting top Adventure cards", () => {
    const mk = (
      id: string,
      placeId: string,
      route: string,
      score: number,
    ): KeystoneRoute => {
      const p: Place = { id: placeId, name: placeId, lat: 33.7, lon: -117.9 };
      const chain: TripChain = {
        duration: score,
        visits: [
          {
            stop: { id: "k", label: "k", candidates: [p], dwell: 10 },
            place: p,
            trip: {
              duration: score,
              startTime: "2026-12-21T18:00:00Z",
              endTime: "2026-12-21T18:30:00Z",
              transfers: 0,
              legs: [
                {
                  mode: "BUS",
                  duration: score,
                  routeShortName: route,
                  startTime: "",
                  endTime: "",
                  from: p,
                  to: p,
                },
              ],
            },
          },
        ],
      };
      return {
        keystone: { stop: chain.visits[0].stop, place: p },
        chain,
        options: 0,
        score,
      };
    };
    const rA = mk("a", "p1", "55", 1000);
    const rB = mk("b", "p1", "55", 1050); // identical place+route
    const rC = mk("c", "p2", "43", 1200); // distinct corridor
    const picked = diversifyRoutes([rA, rB, rC], 2, 600);
    expect(picked.map((r) => r.keystone.place.id)).toEqual(["p1", "p2"]);
  });

  it("validates and maps per-stop deadlines in AdventurePlan", () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    const res = validateAdventure({
      stops: [
        {
          query: "post office",
          type: "category",
          dwell_min: 15,
          position: "first",
          deadline: future,
        },
      ],
      round_trip: false,
      depart_at: null,
      return_by: null,
      notes: null,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const applied = applyAdventure(res.result);
    expect(applied.deadlines[0]).toBe(Date.parse(future));
  });

  it("detects breached stop deadlines and return_by overruns mid-trip", () => {
    const base = Date.parse("2026-12-21T18:00:00Z");
    const p: Place = { id: "p1", name: "Post Office", lat: 33.7, lon: -117.9 };
    const chain: TripChain = {
      duration: 2400,
      visits: [
        {
          stop: {
            id: "s1",
            label: "Post Office",
            candidates: [p],
            dwell: 15,
            deadlineMs: base + 20 * 60_000,
          },
          place: p,
          trip: {
            duration: 900,
            startTime: new Date(base).toISOString(),
            endTime: new Date(base + 15 * 60_000).toISOString(),
            transfers: 0,
            legs: [],
          },
        },
      ],
      returnTrip: {
        duration: 600,
        startTime: new Date(base + 30 * 60_000).toISOString(),
        endTime: new Date(base + 40 * 60_000).toISOString(),
        transfers: 0,
        legs: [],
      },
    };
    const ok = checkChainDeadlines(chain, {
      nowMs: base,
      delayMs: 0,
      returnByMs: base + 45 * 60_000,
    });
    expect(ok.atRisk).toBe(false);
    expect(ok.breachedStops).toEqual([]);

    const late = checkChainDeadlines(chain, {
      nowMs: base,
      delayMs: 10 * 60_000,
      returnByMs: base + 45 * 60_000,
    });
    expect(late.atRisk).toBe(true);
    expect(late.breachedStops).toEqual([
      { visit: 0, label: "Post Office", lateMin: 5 },
    ]);
    expect(late.returnLateMin).toBe(5);
  });
});

describe("gmaps, transit breakers, and TripChain cache round-trip", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", memoryStorage());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("recovers gmaps after transient 502 once cooldown expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    vi.stubEnv("VITE_TRANSIT_RELAY", "https://relay.example");
    const gm = await import("./gmaps");
    gm.resetGmapsBreaker();
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    expect(await gm.detailsFor("pid-cooldown")).toBeUndefined();
    expect(gm.gmapsEnabled).toBe(false);
    expect(await gm.detailsFor("pid-cooldown")).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    spy.mockResolvedValueOnce(
      new Response(JSON.stringify({ rating: 4.6 }), { status: 200 }),
    );
    expect(await gm.detailsFor("pid-cooldown")).toEqual({ rating: 4.6 });
    expect(gm.gmapsEnabled).toBe(true);
  });

  it("cools down transit on 503 and hard-disables on 401", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    vi.resetModules();
    const tr = await import("./transit");
    tr.resetTransitBreaker();
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("busy", { status: 503 }));
    await expect(tr.stopDepartures(["OCTA:1"], 1762807200)).rejects.toThrow(
      /503/,
    );
    await expect(tr.stopDepartures(["OCTA:2"], 1762807200)).rejects.toThrow(
      /cooling down/,
    );
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    spy.mockResolvedValueOnce(
      new Response(JSON.stringify({ route_departures: [] }), { status: 200 }),
    );
    expect(await tr.stopDepartures(["OCTA:3"], 1762807200)).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    await expect(tr.stopDepartures(["OCTA:4"], 1762807200)).rejects.toThrow(
      /key missing/,
    );
    vi.advanceTimersByTime(600_000);
    await expect(tr.stopDepartures(["OCTA:5"], 1762807200)).rejects.toThrow(
      /disabled for this session/,
    );
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("persists and restores a multi-stop TripChain in tt_last_plan_cache_v1", () => {
    const p: Place = { id: "p1", name: "Coffee", lat: 33.7, lon: -117.9 };
    const chain: TripChain = {
      duration: 900,
      visits: [
        {
          stop: { id: "s0", label: "Coffee", candidates: [p], dwell: 15 },
          place: p,
          trip: {
            duration: 900,
            startTime: "2026-12-21T18:00:00Z",
            endTime: "2026-12-21T18:15:00Z",
            transfers: 0,
            legs: [],
          },
        },
      ],
    };
    writeCachedPlan({
      savedAt: 123456,
      query: "coffee + museum",
      origin: { lat: 33.7, lon: -117.9, name: "Start" },
      mode: "depart",
      results: [],
      chain,
      chains: [],
    });
    const restored = readCachedPlan();
    expect(restored?.query).toBe("coffee + museum");
    expect((restored?.chain as TripChain).visits).toHaveLength(1);
  });

  it("does not thrash syncClient on unconfigured 503", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    const sync = await import("./syncClient");
    sync.resetSyncBreaker();
    sync.saveSync({ url: "https://sync.example", token: "tok" });
    const localState = {
      bookmarks: [],
      favoriteLines: [],
      recentSearches: [],
      updatedAt: 1,
    };
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "not configured" }), {
        status: 503,
      }),
    );
    expect(await sync.syncState(localState)).toBeNull();
    expect(sync.syncEnabled).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(await sync.syncState(localState)).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30 * 60_000);
    spy.mockResolvedValueOnce(
      new Response(JSON.stringify(null), { status: 200 }),
    );
    expect(await sync.syncState(localState)).toBeNull();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(sync.syncEnabled).toBe(true);
  });

  it("cools down semantic /llm on 502/503 and recovers after cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T12:00:00Z"));
    vi.stubEnv("VITE_TRANSIT_RELAY", "https://relay.example");
    vi.resetModules();
    const sem = await import("./semantic");
    sem.resetLlmBreaker();
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    expect(await sem.suggestPlaces("tacos")).toBeNull();
    expect(sem.llmEnabled()).toBe(false);
    expect(await sem.suggestPlaces("ramen")).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    spy.mockResolvedValueOnce(
      new Response(JSON.stringify({ suggestions: [{ name: "Taco Bell" }] }), {
        status: 200,
      }),
    );
    expect(await sem.suggestPlaces("tacos")).toEqual([{ name: "Taco Bell" }]);
    expect(sem.llmEnabled()).toBe(true);
    spy.mockResolvedValueOnce(new Response("unconfigured", { status: 503 }));
    expect(await sem.suggestPlaces("sushi")).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(await sem.suggestPlaces("pho")).toBeNull();
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("aborts api retries promptly when AbortSignal fires", async () => {
    const api = await import("./api");
    const origin: Place = { id: "o", name: "Start", lat: 33.78, lon: -118.1 };
    const ac = new AbortController();
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        setTimeout(() => ac.abort(), 5);
        return new Response("busy", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      });
    await expect(api.suggest("coffee", origin, ac.signal)).rejects.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("honors Retry-After header on api 429 retry", async () => {
    vi.useFakeTimers();
    const api = await import("./api");
    const origin: Place = { id: "o", name: "Start", lat: 33.78, lon: -118.1 };
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("slow down", {
          status: 429,
          headers: { "Retry-After": "1" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ features: [] }), { status: 200 }),
      );
    const p = api.suggest("bakery", origin);
    await vi.advanceTimersByTimeAsync(1100);
    await expect(p).resolves.toEqual([]);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe("relay stale-while-error shielding and GTFS freshness", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("serves stale /events and /api/nearby on upstream failure while keeping /v4 and /gmaps uncached", async () => {
    const { readFileSync } = await import("node:fs");
    const octa = JSON.parse(readFileSync("public/scan/octa.json", "utf8")) as {
      feed?: { start?: string; end?: string };
    };
    expect(octa.feed?.end).toMatch(/^\d{8}$/);
    const end = octa.feed!.end!;
    const expiry = Date.UTC(
      Number(end.slice(0, 4)),
      Number(end.slice(4, 6)) - 1,
      Number(end.slice(6, 8)),
      23,
      59,
      59,
    );
    expect(
      expiry,
      `public/scan/octa.json GTFS feed expired on ${end} — rebuild scan index`,
    ).toBeGreaterThan(Date.now());

    const store = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (req: Request | string) => {
          const hit = store.get(typeof req === "string" ? req : req.url);
          return hit ? hit.clone() : undefined;
        },
        put: async (req: Request | string, res: Response) => {
          store.set(typeof req === "string" ? req : req.url, res.clone());
        },
      },
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T18:00:00Z"));
    const relayUrl = "../worker/transit-relay.js";
    const mod = (await import(/* @vite-ignore */ relayUrl)) as {
      default: {
        fetch: (
          req: Request,
          env: Record<string, unknown>,
        ) => Promise<Response>;
      };
    };
    const env = {
      ALLOWED_ORIGINS: "http://localhost:5173",
      TRANSIT_API_KEY: "test-key",
      GMAPS_API_KEY: "test-gmaps",
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const u = String(input);
        if (u.includes("api.transitous.org/api/v1/map/stops"))
          return new Response(
            JSON.stringify([{ stopId: "S1", name: "Main" }]),
            {
              status: 200,
            },
          );
        if (u.includes("api.transitous.org/api/v1/stoptimes"))
          return new Response(JSON.stringify({ stopTimes: [] }), {
            status: 200,
          });
        if (u.includes("api.transitous.org/api/v1/plan"))
          return new Response(
            JSON.stringify({
              itineraries: [
                {
                  startTime: "2026-12-21T18:05:00Z",
                  endTime: "2026-12-21T18:20:00Z",
                  duration: 900,
                  legs: [{ mode: "BUS", routeShortName: "47" }],
                },
              ],
            }),
            { status: 200 },
          );
        if (u.includes("external.transitapp.com"))
          return new Response(JSON.stringify({ route_departures: [] }), {
            status: 200,
          });
        if (u.includes("places.googleapis.com"))
          return new Response(JSON.stringify({ rating: 4.5 }), { status: 200 });
        return new Response(JSON.stringify({ results: [], events: [] }), {
          status: 200,
        });
      });

    // Warm /events, /api/nearby, and /api/board
    const e1 = await mod.default.fetch(
      new Request("https://relay.example/events?lat=33.78&lon=-117.90"),
      env,
    );
    expect(e1.status).toBe(200);
    expect(e1.headers.get("x-feed-stale")).toBe("0");

    const n1 = await mod.default.fetch(
      new Request(
        "https://relay.example/api/nearby?lat=33.78&lon=-117.90&radius=400",
      ),
      env,
    );
    expect(n1.status).toBe(200);
    expect(n1.headers.get("x-feed-stale")).toBe("0");

    const boardReq = () =>
      new Request("https://relay.example/api/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          origin: { lat: 33.78, lon: -117.9 },
          bookmarks: [{ id: "b1", label: "Work", lat: 33.8, lon: -117.88 }],
        }),
      });
    const b1 = await mod.default.fetch(boardReq(), env);
    expect(b1.status).toBe(200);
    expect(b1.headers.get("x-feed-stale")).toBe("0");

    // /v4/* and /gmaps/* must stay strictly uncached
    const cacheKeysBefore = store.size;
    await mod.default.fetch(
      new Request(
        "https://relay.example/v4/public/stop_departures?global_stop_id=OCTA:1",
      ),
      env,
    );
    await mod.default.fetch(
      new Request("https://relay.example/gmaps/details?id=ChIJtest"),
      env,
    );
    expect(store.size).toBe(cacheKeysBefore);

    // Expire /api/nearby & /api/board fresh TTL (45s, maxStale 10m) and fail upstream
    vi.advanceTimersByTime(60_000);
    fetchSpy.mockImplementation(
      async () => new Response("upstream down", { status: 502 }),
    );
    const n2 = await mod.default.fetch(
      new Request(
        "https://relay.example/api/nearby?lat=33.78&lon=-117.90&radius=400",
      ),
      env,
    );
    expect(n2.status).toBe(200);
    expect(n2.headers.get("x-feed-stale")).toBe("1");
    expect(Number(n2.headers.get("x-feed-age-ms"))).toBeGreaterThanOrEqual(
      60_000,
    );

    const b2 = await mod.default.fetch(boardReq(), env);
    expect(b2.status).toBe(200);
    expect(b2.headers.get("x-feed-stale")).toBe("1");

    // Expire /events fresh TTL (15m, maxStale 6h) and fail upstream
    vi.advanceTimersByTime(15 * 60_000);
    const e2 = await mod.default.fetch(
      new Request("https://relay.example/events?lat=33.78&lon=-117.90"),
      env,
    );
    expect(e2.status).toBe(200);
    expect(e2.headers.get("x-feed-stale")).toBe("1");
    expect(Number(e2.headers.get("x-feed-age-ms"))).toBeGreaterThanOrEqual(
      16 * 60_000,
    );
    vi.useRealTimers();
  });

  it("reports liveSource cooldown via anyLiveSourceDown", async () => {
    const ls = await import("./liveSource");
    ls.resetSourceHealth();
    expect(ls.anyLiveSourceDown(1000)).toBe(false);
    ls.reportSource("octa-rt", false, 1000);
    expect(ls.anyLiveSourceDown(2000)).toBe(true);
    expect(ls.anyLiveSourceDown(62_000)).toBe(false);
    ls.resetSourceHealth();
  });
});
