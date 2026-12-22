import type { LocalEvent } from "./contracts";
import type { Place } from "./core";
import { createBreaker, onBrowserOnline, timeoutSignal } from "./resilience";

export function eventsConfigured() {
  return !!import.meta.env.VITE_TRANSIT_RELAY;
}
const breaker = createBreaker();
export let eventsEnabled = true;
const refreshFlag = () => {
  eventsEnabled = breaker.allow();
  return eventsEnabled;
};
onBrowserOnline(() => {
  breaker.reset();
  refreshFlag();
});
export function resetEventsBreaker() {
  breaker.reset();
  refreshFlag();
}

export async function searchEvents(
  origin: Pick<Place, "lat" | "lon">,
  opts: {
    start?: string;
    end?: string;
    query?: string;
    signal?: AbortSignal;
  } = {},
): Promise<LocalEvent[]> {
  const relay = import.meta.env.VITE_TRANSIT_RELAY;
  if (!relay || !refreshFlag()) return [];
  const p = new URLSearchParams({
    lat: String(origin.lat),
    lon: String(origin.lon),
  });
  if (opts.start) p.set("start", opts.start);
  if (opts.end) p.set("end", opts.end);
  if (opts.query) p.set("q", opts.query);
  const { signal, cleanup } = timeoutSignal(5000, opts.signal);
  try {
    const r = await fetch(`${relay}/events?${p}`, { signal });
    if (!r.ok) {
      if (r.status >= 500) {
        breaker.fail();
        refreshFlag();
      }
      return [];
    }
    breaker.ok();
    refreshFlag();
    const j = await r.json();
    return Array.isArray(j.events) ? j.events : [];
  } catch {
    if (!opts.signal?.aborted) {
      breaker.fail();
      refreshFlag();
    }
    return [];
  } finally {
    cleanup();
  }
}

const EB_LINK = /eventbrite\.[a-z.]+\/e\/[^/\s?#]*?(\d{8,})(?=[/?#\s]|$)/i;

export async function eventFromLink(
  text: string,
  signal?: AbortSignal,
): Promise<{ event: LocalEvent; link: string } | undefined> {
  const m = EB_LINK.exec(text);
  const relay = import.meta.env.VITE_TRANSIT_RELAY;
  if (!m || !relay || !refreshFlag()) return undefined;
  const timed = timeoutSignal(5000, signal);
  try {
    const r = await fetch(`${relay}/eb/event?id=${m[1]}`, {
      signal: timed.signal,
    });
    if (!r.ok) {
      if (r.status >= 500) {
        breaker.fail();
        refreshFlag();
      }
      return undefined;
    }
    breaker.ok();
    refreshFlag();
    const j = await r.json();
    return j.event?.id ? { event: j.event, link: m[0] } : undefined;
  } catch {
    if (!signal?.aborted) {
      breaker.fail();
      refreshFlag();
    }
    return undefined;
  } finally {
    timed.cleanup();
  }
}
