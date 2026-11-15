import type { Itinerary, Place, Stop } from "./core";

export function departureSnapshot(value: string, now = new Date()): Date {
  return value ? new Date(value) : now;
}

export async function resolveTripCandidates(
  stops: Stop[],
  find: (query: string) => Promise<Place[]>,
  route: (place: Place) => Promise<Pick<Itinerary, "duration">>,
  signal?: AbortSignal,
): Promise<Stop[]> {
  const specificIds = new Set(
    stops.flatMap((stop) =>
      [...stop.candidates, ...(stop.alternates ?? [])].map((place) => place.id),
    ),
  );
  const TIMED = 6; // candidates ETA-checked per stop
  const DEEP = 16; // extended pool for a dominant leg
  const DOMINANT = 0.5; // one leg ≥ half of summed best ETAs → time deeper
  // Stops and their candidates resolve independently — the fetch queue
  // bounds real concurrency, so Promise.all just keeps it saturated.
  const timedPools = await Promise.all(
    stops.map(async (stop) => {
      signal?.throwIfAborted();
      if (stop.candidates.length) return { stop, candidates: [] as Place[], timed: [] as { place: Place; duration: number }[] };
      const candidates = (await find(stop.label)).filter(
        (place) => !specificIds.has(place.id),
      );
      signal?.throwIfAborted();
      let lastError: unknown;
      const timed = (
        await Promise.all(
          candidates.slice(0, TIMED).map(async (place) => {
            try {
              const trip = await route(place);
              return { place, duration: trip.duration };
            } catch (error) {
              signal?.throwIfAborted();
              if (error instanceof Error && error.name === "AbortError")
                throw error;
              lastError = error;
              return null;
            }
          }),
        )
      ).filter((t): t is { place: Place; duration: number } => t !== null);
      signal?.throwIfAborted();
      if (!timed.length) {
        const detail =
          lastError instanceof Error ? ` ${lastError.message}` : "";
        throw new Error(`No routable candidates for “${stop.label}”.${detail}`);
      }
      timed.sort((a, b) => a.duration - b.duration);
      return { stop, candidates, timed };
    }),
  );
  // Dominant-leg pass: when one stop's best ETA is ≥ half the sum of all
  // bests, its candidate choice drives most of the journey — spend extra
  // estimates timing deeper into that pool (further-out options on better
  // corridors can beat nearby ones) before locking order.
  const bestSum = timedPools.reduce(
    (s, t) => s + (t.timed[0]?.duration ?? 0),
    0,
  );
  for (const t of timedPools) {
    const { stop, candidates, timed } = t;
    if (stop.candidates.length || !timed.length) continue;
    const dominant =
      stops.length > 1 && timed[0].duration > bestSum * DOMINANT;
    if (!dominant) continue;
    const extra = await Promise.all(
      candidates.slice(TIMED, DEEP).map(async (place) => {
        try {
          const trip = await route(place);
          return { place, duration: trip.duration };
        } catch {
          return null;
        }
      }),
    );
    signal?.throwIfAborted();
    timed.push(
      ...extra.filter((x): x is { place: Place; duration: number } => !!x),
    );
    timed.sort((a, b) => a.duration - b.duration);
  }
  return timedPools.map(({ stop, candidates, timed }) => {
    if (stop.candidates.length) return stop;
    return {
      ...stop,
      pool: candidates.length,
      // untimed remainder stays available as swap/dropdown options
      alternates: candidates.slice(timed.length, 20),
      candidates: timed.map((t) => t.place),
    };
  });
}
