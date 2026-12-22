import { distance, type Place } from "./core";

export type Suggestion = {
  id: string;
  kind: "type" | "place";
  label: string;
  detail?: string;
  place?: Place; // set only when the name has exactly one location
  places?: Place[]; // every location sharing this name
  kinds?: string[]; // venue types seen on the grouped places
};

const filler = new Set(["the", "of", "and", "at", "in", "on", "near", "by"]);

// Lowercase + strip combining diacritics so "cafe" matches "Café".
export const foldText = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

function words(text: string) {
  return foldText(text)
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => word && !filler.has(word));
}

// Bounded Optimal String Alignment (Damerau-Levenshtein) distance: treats
// adjacent transpositions ("taregt" <-> "target", "pahrmacy" <-> "pharmacy")
// as cost 1 and exits early once a row exceeds `cap`.
export const editDistance = (a: string, b: string, cap: number) => {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev2: number[] | null = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (
        prev2 &&
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      )
        v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > cap) return cap + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
};

// a query word counts as "close" on exact, prefix (>=3 chars), or small typo
export const typoCap = (len: number) => (len >= 7 ? 2 : len >= 4 ? 1 : 0);

const wordHit = (asked: string, found: string[]) => {
  const cap = typoCap(asked.length);
  return found.some(
    (w) =>
      w === asked ||
      (asked.length >= 3 && w.startsWith(asked)) ||
      (w.length >= 3 && asked.startsWith(w)) ||
      (cap > 0 && editDistance(asked, w, cap) <= cap),
  );
};

export function nameScore(query: string, name: string) {
  const asked = words(query);
  const found = words(name);
  if (!asked.length || !found.length) return 0;
  if (found.join(" ") === asked.join(" ")) return 1000 + found.length;
  // Compact alphanumeric comparison catches missing/extra spaces such as
  // "traderjoes" <-> "Trader Joe's" or "star bucks" <-> "Starbucks".
  const askedCompact = asked.join("");
  const foundCompact = found.join("");
  if (askedCompact.length >= 4 && askedCompact === foundCompact)
    return 960 + found.length;
  const hits = asked.filter((word) => wordHit(word, found)).length;
  if (!hits) {
    if (askedCompact.length >= 5 && foundCompact.includes(askedCompact))
      return foundCompact.startsWith(askedCompact) ? 420 : 280;
    if (foundCompact.length >= 5 && askedCompact.includes(foundCompact))
      return 260;
    return 0;
  }
  const exactHits = asked.filter((word) => found.includes(word)).length;
  let score = (hits / asked.length) * 300 + exactHits * 40;
  if (hits === asked.length) score += 100;
  if (found[0] === asked[0] || wordHit(asked[0], [found[0]])) score += 200;
  return score;
}

const same = (a: Place, b: Place) =>
  foldText(a.name.trim()) === foldText(b.name.trim()) && distance(a, b) < 0.2;

export function mergeSuggestions(query: string, ...lists: Place[][]) {
  // group by name: branches collapse into one pickable name; the app
  // decides which branch later, when the whole trip is known
  const groups = new Map<string, Place[]>();
  for (const place of lists.flat()) {
    const key = foldText(place.name.trim());
    const g = groups.get(key) || [];
    if (!g.some((other) => same(other, place))) g.push(place);
    groups.set(key, g);
  }
  const merged: Suggestion[] = [...groups.values()].map((places) => {
    const kinds = [
      ...new Set(places.map((p) => p.kind).filter(Boolean)),
    ] as string[];
    const where =
      places[0].address ||
      `${places[0].lat.toFixed(3)}, ${places[0].lon.toFixed(3)}`;
    return {
      id: `place-${places[0].id}`,
      kind: "place",
      label: places[0].name,
      detail:
        places.length > 1
          ? `${places.length} locations`
          : kinds.length
            ? `${kinds[0]} · ${where}`
            : where,
      place: places.length === 1 ? places[0] : undefined,
      places,
      kinds,
    };
  });
  const asked = words(query);
  const scored = merged.map((suggestion) => {
    // venue type counts like a name signal — "arcade" should surface real
    // arcades (kind "amusement arcade"), not only names containing "arcade".
    // full-query type hit gets a bonus so kind matches edge out name-only hits.
    const kinds = suggestion.kinds ?? [];
    const typeScore = Math.max(0, ...kinds.map((k) => nameScore(query, k)));
    const typeHit = kinds.some(
      (k) => asked.length && asked.every((w) => wordHit(w, words(k))),
    );
    return {
      suggestion,
      score:
        nameScore(query, suggestion.label) + typeScore + (typeHit ? 250 : 0),
    };
  });
  return scored
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.suggestion);
}
