/**
 * Persistence for the CRS explorer's favorites and recently used systems. Two
 * localStorage-backed lists of `AUTHORITY:CODE` ids, global to the user and not
 * part of a project (a `.geolibre.json` is shared, a favorite is personal),
 * mirroring `browser-favorites.ts`. UI-free so it unit-tests in isolation.
 */

export const CRS_FAVORITES_STORAGE_KEY = "geolibre.crs.favorites";
export const CRS_RECENT_STORAGE_KEY = "geolibre.crs.recent";
export const MAX_CRS_FAVORITES = 200;
export const MAX_CRS_RECENT = 12;

/** Fired on `window` after either list is written (same-tab refresh). */
export const CRS_LISTS_CHANGED_EVENT = "geolibre:crs-lists-changed";

/** `AUTHORITY:CODE`, the only shape the lists hold. */
const ID_PATTERN = /^(EPSG|ESRI):\d{3,7}$/;

function readList(key: string, max: number): string[] {
  if (typeof window === "undefined") return [];
  try {
    const value = window.localStorage.getItem(key);
    if (!value) return [];
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    // Validate and dedupe on read, so a hand-edited store cannot feed junk or an
    // unbounded list into the explorer.
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !ID_PATTERN.test(item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out.slice(0, max);
  } catch {
    return [];
  }
}

function writeList(key: string, max: number, ids: string[]): string[] {
  const next = [...new Set(ids.filter((id) => ID_PATTERN.test(id)))].slice(0, max);
  if (typeof window === "undefined") return next;
  try {
    window.localStorage.setItem(key, JSON.stringify(next));
    window.dispatchEvent(new Event(CRS_LISTS_CHANGED_EVENT));
  } catch {
    // Best-effort persistence; report what is stored, not a change that was lost.
    return readList(key, max);
  }
  return next;
}

/** The favorite CRS ids, most recently added first. */
export function readCrsFavorites(): string[] {
  return readList(CRS_FAVORITES_STORAGE_KEY, MAX_CRS_FAVORITES);
}

/** The recently used CRS ids, most recent first. */
export function readCrsRecent(): string[] {
  return readList(CRS_RECENT_STORAGE_KEY, MAX_CRS_RECENT);
}

/**
 * Star a system, or unstar it when it is already a favorite.
 *
 * @param id - An `AUTHORITY:CODE` id.
 * @returns The favorites after the change.
 */
export function toggleCrsFavorite(id: string): string[] {
  const current = readCrsFavorites();
  return writeList(
    CRS_FAVORITES_STORAGE_KEY,
    MAX_CRS_FAVORITES,
    current.includes(id) ? current.filter((item) => item !== id) : [id, ...current],
  );
}

/**
 * Record a system as just used, moving it to the front of the recent list.
 *
 * @param id - An `AUTHORITY:CODE` id.
 * @returns The recent list after the change.
 */
export function addCrsRecent(id: string): string[] {
  return writeList(CRS_RECENT_STORAGE_KEY, MAX_CRS_RECENT, [
    id,
    ...readCrsRecent().filter((item) => item !== id),
  ]);
}

/** Empty the recent list. */
export function clearCrsRecent(): string[] {
  return writeList(CRS_RECENT_STORAGE_KEY, MAX_CRS_RECENT, []);
}
