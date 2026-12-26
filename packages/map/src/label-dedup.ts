import type { LabelDedupe } from "@geolibre/core";

/** The property the aggregated dedup source carries each resolved label in. */
export const DEDUPED_LABEL_PROPERTY = "__geolibre_label";

/**
 * Pull a representative `[x, y]` from a point geometry, or null for any other
 * geometry type (only points participate in label deduplication).
 */
function pointCoordinates(geometry: GeoJSON.Geometry | null): [number, number] | null {
  if (!geometry) return null;
  if (geometry.type === "Point") {
    const [x, y] = geometry.coordinates;
    return typeof x === "number" && typeof y === "number" ? [x, y] : null;
  }
  if (geometry.type === "MultiPoint") {
    // Group a MultiPoint by its first sub-point; the remaining sub-points are
    // not separate label anchors here (dedup targets single co-located points).
    const first = geometry.coordinates[0];
    if (!Array.isArray(first)) return null;
    const [x, y] = first;
    return typeof x === "number" && typeof y === "number" ? [x, y] : null;
  }
  return null;
}

/** What the points that share a label have in common: their place, to about a centimeter. */
export function labelPlaceKey([lng, lat]: readonly number[]): string {
  return `${lng.toFixed(7)},${lat.toFixed(7)}`;
}

/**
 * Build a point FeatureCollection carrying one aggregated `__geolibre_label` per location
 * for the unique/concatenate label modes (see {@link LabelDedupe}).
 *
 * Point features are grouped by their coordinate (rounded to 7 decimals, ~1 cm).
 * For `"unique"` the first non-empty {@link field} value at a location becomes
 * the label, so co-located points (e.g. several antennas at one cell site) show
 * a single label instead of overlapping text. For `"concatenate"` the distinct
 * non-empty values at a location are joined one per line. Groups with no usable
 * value are dropped, and non-point geometries are ignored.
 *
 * @param geojson - The layer's source features.
 * @param field - The attribute whose value labels each feature.
 * @param mode - `"unique"` or `"concatenate"`; `"off"` returns null.
 * @param format - Optional value formatter (label number formatting); it runs
 *   before grouping, so `"unique"` and `"concatenate"` see the same text the
 *   map draws and two values that format alike collapse together.
 * @returns A point FeatureCollection of aggregated labels, or null when the mode
 *   is off, the field is empty, or nothing is left to label.
 */
export function buildDedupedLabelFeatures(
  geojson: GeoJSON.FeatureCollection,
  field: string,
  mode: LabelDedupe,
  format?: (value: unknown) => string | null,
): GeoJSON.FeatureCollection | null {
  if (mode === "off" || !field) return null;
  const groups = new Map<string, { coordinates: [number, number]; values: Set<string> }>();
  for (const feature of geojson.features) {
    const point = pointCoordinates(feature.geometry ?? null);
    if (!point) continue;
    const raw = feature.properties?.[field];
    const value = raw == null ? "" : (format?.(raw) ?? String(raw));
    const key = labelPlaceKey(point);
    let group = groups.get(key);
    if (!group) {
      group = { coordinates: point, values: new Set() };
      groups.set(key, group);
    }
    // A Set keeps distinct values in first-seen insertion order with O(1) adds;
    // "unique" uses the first and "concatenate" joins them all.
    if (value !== "") group.values.add(value);
  }
  const features: GeoJSON.Feature[] = [];
  for (const group of groups.values()) {
    if (group.values.size === 0) continue;
    const values = [...group.values];
    const label = mode === "concatenate" ? values.join("\n") : values[0];
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: group.coordinates },
      // A namespaced key avoids clobbering a real source field named "label".
      properties: { [DEDUPED_LABEL_PROPERTY]: label },
    });
  }
  if (features.length === 0) return null;
  return { type: "FeatureCollection", features };
}
