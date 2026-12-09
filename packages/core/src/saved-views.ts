import type { GeoLibreLayer, LayerCapabilityFlags, SavedViewMetadata } from "./types";

/**
 * Naming rule shared with the sidecar saved-view store (`saved_views.py`).
 * Starts with an ASCII letter or digit and allows up to 64 letters, digits,
 * dots, underscores, or hyphens.
 */
export const SAVED_VIEW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Returns true when `value` is a valid saved view reference name.
 */
export function isValidSavedViewName(value: unknown): value is string {
  return typeof value === "string" && SAVED_VIEW_NAME_RE.test(value.trim());
}

/**
 * Returns true ONLY for server-backed per-request layer types where the server
 * can genuinely enforce a saved view predicate on every read and write.
 *
 * Client-resident layers (local files, embedded GeoJSON, DuckDB/SQL queries,
 * sketches), browser range-read formats (COG, PMTiles, MBTiles, Zarr), and
 * Martin vector tiles (which require a dedicated published PostgreSQL view or
 * function rather than a sidecar runtime predicate) return false so the UI
 * never offers saved-view theater on layers that cannot enforce it.
 */
export function supportsServerSavedViews(
  layer: Pick<GeoLibreLayer, "type" | "source" | "metadata"> | undefined,
): boolean {
  if (!layer) return false;
  const sourceKind = layer.metadata?.sourceKind;
  if (sourceKind === "postgis-table") {
    return true;
  }
  return layer.type === "geojson" && layer.source?.service === "postgis";
}

/**
 * Returns the active server-stored saved view reference for a layer, or
 * `undefined` if none is attached or the layer type does not support
 * server-enforced saved views.
 */
export function layerSavedViewRef(
  layer:
    | Pick<GeoLibreLayer, "type" | "source" | "metadata" | "capabilities" | "savedView">
    | undefined,
): string | undefined {
  if (!layer || !supportsServerSavedViews(layer)) {
    return undefined;
  }
  const fromCaps = layer.capabilities?.view?.trim();
  if (fromCaps && SAVED_VIEW_NAME_RE.test(fromCaps)) {
    return fromCaps;
  }
  const fromSavedView = layer.savedView?.name?.trim();
  if (fromSavedView && SAVED_VIEW_NAME_RE.test(fromSavedView)) {
    return fromSavedView;
  }
  const fromMeta =
    typeof layer.metadata?.postgisViewName === "string"
      ? layer.metadata.postgisViewName.trim()
      : "";
  if (fromMeta && SAVED_VIEW_NAME_RE.test(fromMeta)) {
    return fromMeta;
  }
  return undefined;
}

/**
 * Normalizes untrusted saved-view display metadata from project JSON.
 */
export function normalizeSavedViewMetadata(raw: unknown): SavedViewMetadata | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidSavedViewName(obj.name)) {
    return undefined;
  }
  const name = obj.name.trim();
  const filterSummary =
    typeof obj.filterSummary === "string" && obj.filterSummary.trim()
      ? obj.filterSummary.trim()
      : "";
  if (!filterSummary) {
    return undefined;
  }

  const result: SavedViewMetadata = {
    name,
    filterSummary,
    enforcedServerSide: true,
  };

  if (typeof obj.label === "string" && obj.label.trim()) {
    result.label = obj.label.trim();
  }
  if (typeof obj.description === "string" && obj.description.trim()) {
    result.description = obj.description.trim();
  }
  if (typeof obj.hasAttributeFilter === "boolean") {
    result.hasAttributeFilter = obj.hasAttributeFilter;
  }
  if (typeof obj.hasSpatialFilter === "boolean") {
    result.hasSpatialFilter = obj.hasSpatialFilter;
  }
  if (typeof obj.ownFeaturesOnly === "boolean") {
    result.ownFeaturesOnly = obj.ownFeaturesOnly;
  }
  if (typeof obj.ownFeaturesExempt === "boolean") {
    result.ownFeaturesExempt = obj.ownFeaturesExempt;
  }
  if (typeof obj.creatorColumn === "string" && obj.creatorColumn.trim()) {
    result.creatorColumn = obj.creatorColumn.trim();
  }
  if (Array.isArray(obj.fields)) {
    const fields = obj.fields
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
    if (fields.length > 0) {
      result.fields = [...new Set(fields)];
    }
  }
  if (
    obj.capabilities &&
    typeof obj.capabilities === "object" &&
    !Array.isArray(obj.capabilities)
  ) {
    const rawCaps = obj.capabilities as Record<string, unknown>;
    const caps: Partial<LayerCapabilityFlags> = {};
    let hasCap = false;
    for (const key of ["query", "create", "update", "delete", "export"] as const) {
      if (typeof rawCaps[key] === "boolean") {
        caps[key] = rawCaps[key];
        hasCap = true;
      }
    }
    if (hasCap) {
      result.capabilities = caps;
    }
  }

  return result;
}
