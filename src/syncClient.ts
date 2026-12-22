import {
  readStored,
  readWorkerSync,
  writeStored,
  writeWorkerSync,
} from "./storage";
import { createBreaker, onBrowserOnline, timeoutSignal } from "./resilience";
import type { FavoriteLine, RecentSearch, SavedPlace } from "./contracts";

export type SyncState = {
  bookmarks: SavedPlace[];
  favoriteLines: FavoriteLine[];
  recentSearches: RecentSearch[];
  updatedAt: number;
};
export type BoardBookmark = Pick<SavedPlace, "id" | "label" | "lat" | "lon">;
export type BoardEntry = {
  id: string;
  label: string;
  departISO: string;
  arriveISO: string;
  durationMin: number;
  summary: string;
};
export type NearbyDeparture = {
  routeName: string;
  headsign: string;
  departISO: string;
  realtime: boolean;
};
export type NearbyStop = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  departures: NearbyDeparture[];
};

const DIRTY_KEY = "tt_sync_dirty_v1";
const breaker = createBreaker();
export let syncEnabled = true;
const refreshFlag = () => {
  syncEnabled = breaker.allow();
  return syncEnabled;
};
onBrowserOnline(() => {
  breaker.reset();
  refreshFlag();
});
export function resetSyncBreaker() {
  breaker.reset();
  refreshFlag();
}

export const loadSync = () => readWorkerSync();
export const saveSync = (v: { url: string; token: string }) =>
  writeWorkerSync(v);
export const isSyncDirty = () =>
  readStored<boolean>(
    DIRTY_KEY,
    false,
    (v): v is boolean => typeof v === "boolean",
  );
export const setSyncDirty = (dirty: boolean) => writeStored(DIRTY_KEY, dirty);

function config() {
  const { url, token } = readWorkerSync();
  if (url && token) return { url: url.replace(/\/+$/, ""), token };
  if (
    typeof location !== "undefined" &&
    location.hostname === "timetransit-site.charlesdvaught-34c.workers.dev"
  )
    return { url: location.origin, token: "" };
  return null;
}
export const syncConfigured = () => !!config();

function unconfigured503(status: number, body: string) {
  return status === 503 && /not configured|TT_SYNC_TOKEN|secret/i.test(body);
}

async function req(
  path: string,
  init: RequestInit,
  opts: { bypassBreaker?: boolean } = {},
): Promise<Response | null> {
  const c = config();
  if (!c) return null;
  if (!opts.bypassBreaker && !refreshFlag()) return null;
  const { signal, cleanup } = timeoutSignal(10_000, init.signal ?? undefined);
  try {
    const r = await fetch(`${c.url}${path}`, {
      ...init,
      signal,
      headers: {
        ...(init.headers as Record<string, string>),
        Authorization: `Bearer ${c.token}`,
      },
    });
    if (r.status >= 500) {
      const text = await r
        .clone()
        .text()
        .catch(() => "");
      breaker.fail({ unconfigured: unconfigured503(r.status, text) });
      refreshFlag();
      return null;
    }
    if (r.ok) {
      breaker.ok();
      refreshFlag();
      return r;
    }
    return null;
  } catch {
    breaker.fail();
    refreshFlag();
    return null;
  } finally {
    cleanup();
  }
}

function validState(v: unknown): v is SyncState {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const s = v as SyncState;
  return (
    Array.isArray(s.bookmarks) &&
    Array.isArray(s.favoriteLines) &&
    Array.isArray(s.recentSearches) &&
    typeof s.updatedAt === "number" &&
    Number.isFinite(s.updatedAt)
  );
}

export function mergeSyncState(local: SyncState, remote: SyncState): SyncState {
  const marks = new Map<string, SavedPlace>();
  for (const m of [...remote.bookmarks, ...local.bookmarks]) {
    const prev = marks.get(m.id);
    if (!prev || m.updatedAt >= prev.updatedAt) marks.set(m.id, m);
  }
  const favs = new Map<string, FavoriteLine>();
  for (const f of [...remote.favoriteLines, ...local.favoriteLines])
    favs.set(f.routeId, f);
  const recs = new Map<string, RecentSearch>();
  for (const r of [...remote.recentSearches, ...local.recentSearches]) {
    const prev = recs.get(r.id);
    if (!prev || r.ts >= prev.ts) recs.set(r.id, r);
  }
  return {
    bookmarks: [...marks.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 4),
    favoriteLines: [...favs.values()].slice(0, 32),
    recentSearches: [...recs.values()].sort((a, b) => b.ts - a.ts).slice(0, 8),
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
  };
}

let flushing = false;
export async function syncState(local: SyncState): Promise<SyncState | null> {
  if (flushing) {
    setSyncDirty(true);
    return null;
  }
  flushing = true;
  try {
    const r = await req("/api/state", { method: "GET" });
    if (!r) {
      setSyncDirty(true);
      return null;
    }
    let remote: SyncState;
    try {
      const j: unknown = await r.json();
      if (!validState(j)) {
        setSyncDirty(true);
        return null;
      }
      remote = j;
    } catch {
      setSyncDirty(true);
      return null;
    }
    const merged = mergeSyncState(local, remote);
    const put = await req("/api/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(merged),
    });
    if (!put) {
      setSyncDirty(true);
      return null;
    }
    setSyncDirty(false);
    try {
      const j: unknown = await put.json();
      return validState(j) ? j : merged;
    } catch {
      return merged;
    }
  } finally {
    flushing = false;
  }
}

export async function boardFetch(
  origin: { lat: number; lon: number },
  bookmarks: BoardBookmark[],
): Promise<{
  board: (BoardEntry | null)[];
  sources: string[];
  stale?: boolean;
} | null> {
  const r = await req("/api/board", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ origin, bookmarks: bookmarks.slice(0, 4) }),
  });
  if (!r) return null;
  try {
    const j = await r.json();
    if (!j || !Array.isArray(j.board)) return null;
    return {
      ...j,
      ...(r.headers.get("x-feed-stale") === "1" || j.stale
        ? { stale: true }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function nearbyFetch(
  lat: number,
  lon: number,
): Promise<NearbyStop[]> {
  const p = new URLSearchParams({
    lat: String(lat),
    lon: String(lon),
    radius: "450",
  });
  const r = await req(`/api/nearby?${p}`, { method: "GET" });
  if (!r) return [];
  try {
    const j = await r.json();
    return j && Array.isArray(j.stops) ? (j.stops as NearbyStop[]) : [];
  } catch {
    return [];
  }
}
