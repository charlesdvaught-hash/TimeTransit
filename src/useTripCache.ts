import { useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  Itinerary,
  KeystoneRoute,
  Place,
  Result,
  TripChain,
} from "./core";
import { readCachedPlan, writeCachedPlan } from "./storage";
import type { CachedPlan } from "./contracts";
export const offline = () =>
  typeof navigator === "undefined" || navigator.onLine === false;
export function useTripCache({
  selected,
  liveChoice,
  chain,
  chains,
  query,
  origin,
  arriveBy,
  departure,
  results,
  setResults,
  setSelected,
  setChain,
  setChains,
}: {
  selected: Result | null;
  liveChoice: { trip: Itinerary } | null;
  chain: TripChain | null;
  chains: KeystoneRoute[];
  query: string;
  origin: Place;
  arriveBy: boolean;
  departure: string;
  results: Result[];
  setResults: Dispatch<SetStateAction<Result[]>>;
  setSelected: Dispatch<SetStateAction<Result | null>>;
  setChain: Dispatch<SetStateAction<TripChain | null>>;
  setChains: Dispatch<SetStateAction<KeystoneRoute[]>>;
}) {
  const [offlineCache, setOfflineCache] = useState<CachedPlan | null>(null);
  const trip = liveChoice?.trip ?? selected?.trip ?? null;
  function restoreCachedPlan() {
    const cached = readCachedPlan();
    if (!cached) return false;
    const savedChain = cached.chain as TripChain | undefined;
    if (savedChain?.visits?.length) {
      setResults([]);
      setSelected(null);
      setChain(savedChain);
      setChains((cached.chains as KeystoneRoute[] | undefined) ?? []);
      setOfflineCache(cached);
      return true;
    }
    const rows = (cached.results ?? []) as Result[];
    if (!rows.length) return false;
    setChain(null);
    setChains([]);
    setResults(rows);
    setSelected(rows[0]);
    setOfflineCache(cached);
    return true;
  }
  useEffect(() => {
    if (offline()) restoreCachedPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- boot-only
  }, []);
  useEffect(() => {
    if (chain) {
      writeCachedPlan({
        savedAt: Date.now(),
        query,
        origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
        mode: arriveBy ? "arrive" : "depart",
        targetTime: departure ? Date.parse(departure) : undefined,
        results: [],
        chain,
        chains,
      });
      return;
    }
    if (!selected || !trip) return;
    writeCachedPlan({
      savedAt: Date.now(),
      query,
      origin: { lat: origin.lat, lon: origin.lon, name: origin.name },
      mode: arriveBy ? "arrive" : "depart",
      targetTime: departure ? Date.parse(departure) : undefined,
      results: results.length ? results : [{ place: selected.place, trip }],
    });
  }, [selected, trip, chain, chains]); // eslint-disable-line react-hooks/exhaustive-deps
  return { offlineCache, setOfflineCache, restoreCachedPlan };
}
