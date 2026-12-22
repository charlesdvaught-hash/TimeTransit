export type BreakerState = "closed" | "open" | "half-open";
export type Breaker = {
  state: (now?: number) => BreakerState;
  allow: (now?: number) => boolean;
  ok: () => void;
  fail: (opts?: { unconfigured?: boolean; now?: number }) => void;
  reset: () => void;
  downUntil: () => number;
};

export function createBreaker(
  opts: { baseMs?: number; maxMs?: number; unconfiguredMs?: number } = {},
): Breaker {
  const baseMs = opts.baseMs ?? 30_000;
  const maxMs = opts.maxMs ?? 5 * 60_000;
  const unconfiguredMs = opts.unconfiguredMs ?? 30 * 60_000;
  let strikes = 0;
  let until = 0;
  const state = (now = Date.now()): BreakerState => {
    if (!until) return "closed";
    return now < until ? "open" : "half-open";
  };
  return {
    state,
    allow: (now = Date.now()) => state(now) !== "open",
    ok: () => {
      strikes = 0;
      until = 0;
    },
    fail: (f = {}) => {
      const now = f.now ?? Date.now();
      if (f.unconfigured) {
        until = now + unconfiguredMs;
        return;
      }
      strikes = Math.min(strikes + 1, 5);
      until = now + Math.min(baseMs * 2 ** (strikes - 1), maxMs);
    },
    reset: () => {
      strikes = 0;
      until = 0;
    },
    downUntil: () => until,
  };
}

export const isRetryableStatus = (status: number) =>
  status === 429 || status === 502 || status === 503 || status === 504;

export function retryAfterMs(
  header: string | null | undefined,
  maxMs = 4000,
): number | undefined {
  if (!header) return undefined;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, maxMs);
  const date = Date.parse(header);
  if (Number.isFinite(date))
    return Math.min(Math.max(0, date - Date.now()), maxMs);
  return undefined;
}

export function backoffMs(attempt: number, baseMs = 200, maxMs = 2000) {
  const cap = Math.min(baseMs * 2 ** attempt, maxMs);
  return Math.round(Math.random() * cap);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(new DOMException("Cancelled", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Cancelled", "AbortError"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function timeoutSignal(
  ms: number,
  outer?: AbortSignal,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (typeof AbortController === "undefined")
    return { signal: outer, cleanup: () => {} };
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort(outer?.reason);
  if (outer?.aborted) {
    onOuter();
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  outer?.addEventListener("abort", onOuter, { once: true });
  const t = setTimeout(
    () => ctrl.abort(new DOMException("Timeout", "AbortError")),
    ms,
  );
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(t);
      outer?.removeEventListener("abort", onOuter);
    },
  };
}

const onlineHandlers = new Set<() => void>();
let onlineBound = false;
export function onBrowserOnline(cb: () => void) {
  onlineHandlers.add(cb);
  if (
    !onlineBound &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    onlineBound = true;
    window.addEventListener("online", () => {
      onlineHandlers.forEach((h) => h());
    });
  }
  return () => {
    onlineHandlers.delete(cb);
  };
}
