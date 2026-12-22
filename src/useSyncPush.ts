import { useEffect, useRef } from "react";
import {
  writeBookmarks,
  writeFavoriteLines,
  writeRecentSearches,
} from "./storage";
import {
  isSyncDirty,
  syncConfigured,
  syncState,
  type SyncState,
} from "./syncClient";
import type { FavoriteLine, RecentSearch, SavedPlace } from "./contracts";
export type SyncPatch = Partial<
  Pick<SyncState, "bookmarks" | "favoriteLines" | "recentSearches">
>;
export type PushSync = (patch?: SyncPatch) => void;
export type SyncLink = {
  bookmarks: SavedPlace[];
  favorites: FavoriteLine[];
  recents: RecentSearch[];
  setBookmarks: (value: SavedPlace[]) => void;
  setFavorites: (value: FavoriteLine[]) => void;
  setRecents: (value: RecentSearch[]) => void;
};
export function useSyncPush() {
  const linked = useRef<SyncLink | null>(null);
  function pushSync(patch: SyncPatch = {}) {
    const state = linked.current;
    if (!state || !syncConfigured()) return;
    const local: SyncState = {
      bookmarks: patch.bookmarks ?? state.bookmarks,
      favoriteLines: patch.favoriteLines ?? state.favorites,
      recentSearches: patch.recentSearches ?? state.recents,
      updatedAt: Date.now(),
    };
    syncState(local).then((merged) => {
      if (!merged) return;
      const current = linked.current;
      if (!current) return;
      current.setBookmarks(merged.bookmarks);
      writeBookmarks(merged.bookmarks);
      current.setFavorites(merged.favoriteLines);
      writeFavoriteLines(merged.favoriteLines);
      current.setRecents(merged.recentSearches);
      writeRecentSearches(merged.recentSearches);
    });
  }
  useEffect(() => {
    const flush = () => {
      if (isSyncDirty()) pushSync();
    };
    const onVis = () => {
      if (typeof document !== "undefined" && !document.hidden) flush();
    };
    if (typeof window !== "undefined") window.addEventListener("online", flush);
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", onVis);
    return () => {
      if (typeof window !== "undefined")
        window.removeEventListener("online", flush);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- listeners read linked ref
  }, []);
  function link(state: SyncLink) {
    linked.current = state;
  }
  return { pushSync, link };
}
