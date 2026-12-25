// The persisted record of a Deck.gl Layer builder layer, and whether the globe can
// draw it. Kept apart from the conversion, so the layer list can ask before that is
// loaded.
import type { GeoLibreLayer } from "@geolibre/core";

/** Marks a derived globe record, so the layer sync can tell it from a native one. */
export const DECK_VIZ_GLOBE_METADATA_KEY = "deckVizGlobe";

/** The `metadata.sourceKind` the Deck.gl Layer builder stamps on its records. */
const DECK_VIZ_SOURCE_KIND = "deckgl-viz";

/** The deck.gl visualization kinds the globe draws (all 14 registry kinds). */
export const GLOBE_DECK_VIZ_KINDS: ReadonlySet<string> = new Set([
  "scatterplot",
  "icon",
  "text",
  "arc",
  "line",
  "great-circle",
  "trips",
  "hexagon",
  "grid",
  "screen-grid",
  "contour",
  "heatmap",
  "geojson",
  "scenegraph",
]);

/**
 * The deck viz style defaults, mirroring `DEFAULT_DECK_VIZ_STYLE` in the plugin
 * registry (`tests/cesium-deck-viz.test.ts` pins the two together).
 */
export const DEFAULT_VIZ_STYLE = {
  color: "#3b82f6",
  radius: 40,
  cellSize: 1000,
  lineWidth: 2,
  extruded: false,
  elevationScale: 30,
};

export type FieldMapping = Record<string, string | number>;
export type Row = Record<string | number, unknown>;

export interface VizConfig {
  layerKind: string;
  fieldMapping: FieldMapping;
  style: typeof DEFAULT_VIZ_STYLE;
  scenegraph?: {
    modelUrl?: unknown;
    sizeScale?: unknown;
    sizeMinPixels?: unknown;
    bearing?: unknown;
    altitude?: unknown;
  };
}

/**
 * Whether a store layer is a Deck.gl Layer builder record.
 *
 * @param layer - A store layer.
 * @returns True for a `deckgl-viz` record the builder created.
 */
export function isDeckVizRecord(layer: GeoLibreLayer): boolean {
  return layer.type === "deckgl-viz" && layer.metadata?.sourceKind === DECK_VIZ_SOURCE_KIND;
}

/**
 * Reads the persisted viz config, or null when it is missing or malformed.
 *
 * @param layer - A deck viz store layer.
 * @returns The config with defaults filled in, or null.
 */
export function readVizConfig(layer: GeoLibreLayer): VizConfig | null {
  const raw = layer.metadata?.vizConfig;
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<VizConfig>;
  if (typeof candidate.layerKind !== "string") return null;
  if (!candidate.fieldMapping || typeof candidate.fieldMapping !== "object") return null;
  return {
    layerKind: candidate.layerKind,
    fieldMapping: candidate.fieldMapping,
    style: { ...DEFAULT_VIZ_STYLE, ...(candidate.style ?? {}) },
    scenegraph:
      candidate.scenegraph && typeof candidate.scenegraph === "object"
        ? candidate.scenegraph
        : undefined,
  };
}

/**
 * Whether the globe can draw this deck viz record's kind.
 *
 * @param layer - A store layer.
 * @returns True for a builder record whose kind has a globe form.
 */
export function isGlobeDeckVizLayer(layer: GeoLibreLayer): boolean {
  if (!isDeckVizRecord(layer)) return false;
  const config = readVizConfig(layer);
  if (config === null || !GLOBE_DECK_VIZ_KINDS.has(config.layerKind)) return false;
  // The same data deckVizGlobeLayer converts: without it there is nothing to
  // rewrite, and calling the layer globe-capable would report it as broken.
  return dataOwner(layer, config) !== undefined;
}

/** The array or FeatureCollection a record's globe form is derived from. */
export function dataOwner(layer: GeoLibreLayer, config: VizConfig): object | undefined {
  const owner: unknown =
    config.layerKind === "geojson" ? layer.geojson : (layer.source as { data?: unknown }).data;
  return owner && typeof owner === "object" ? owner : undefined;
}
