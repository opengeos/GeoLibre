import { useCallback, useEffect, useState } from "react";
import {
  CRS_FAVORITES_STORAGE_KEY,
  CRS_LISTS_CHANGED_EVENT,
  CRS_RECENT_STORAGE_KEY,
  addCrsRecent,
  clearCrsRecent,
  readCrsFavorites,
  readCrsRecent,
  toggleCrsFavorite,
} from "../lib/crs-favorites";

/**
 * The CRS favorites and recents, kept in step with storage: a write from this
 * tab fires the lists event, and a write from another tab fires `storage`.
 *
 * @returns The two lists and the actions that change them.
 */
export function useCrsLists() {
  const [favorites, setFavorites] = useState<string[]>(() => readCrsFavorites());
  const [recent, setRecent] = useState<string[]>(() => readCrsRecent());

  useEffect(() => {
    const refresh = () => {
      setFavorites(readCrsFavorites());
      setRecent(readCrsRecent());
    };
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null ||
        event.key === CRS_FAVORITES_STORAGE_KEY ||
        event.key === CRS_RECENT_STORAGE_KEY
      ) {
        refresh();
      }
    };
    refresh();
    window.addEventListener(CRS_LISTS_CHANGED_EVENT, refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(CRS_LISTS_CHANGED_EVENT, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return {
    favorites,
    recent,
    toggleFavorite: useCallback((id: string) => void toggleCrsFavorite(id), []),
    addRecent: useCallback((id: string) => void addCrsRecent(id), []),
    clearRecent: useCallback(() => void clearCrsRecent(), []),
  };
}
