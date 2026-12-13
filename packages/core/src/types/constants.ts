import projectConstants from "../project-constants.json";

export const OPENFREEMAP_BASEMAPS = [
  {
    id: "liberty",
    name: "Liberty",
    styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  },
  {
    id: "liberty-3d",
    name: "Liberty 3D",
    styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  },
  {
    id: "positron",
    name: "Positron",
    styleUrl: "https://tiles.openfreemap.org/styles/positron",
  },
  {
    id: "bright",
    name: "Bright",
    styleUrl: "https://tiles.openfreemap.org/styles/bright",
  },
  {
    id: "dark",
    name: "Dark",
    styleUrl: "https://tiles.openfreemap.org/styles/dark",
  },
  {
    id: "fiord",
    name: "Fiord",
    styleUrl: "https://tiles.openfreemap.org/styles/fiord",
  },
] as const;

/**
 * Protomaps v5 basemap flavors. These are resolved to full style URLs at use
 * time by `getProtomapsStyleUrl`, which injects the `VITE_PROTOMAPS_API_KEY`
 * runtime env var. The key is only present in builds configured with it (e.g.
 * the GitHub Pages web demo), so consumers should hide these options when no
 * key is available.
 */
export const PROTOMAPS_BASEMAPS = [
  { id: "protomaps-light", name: "Light", flavor: "light" },
  { id: "protomaps-dark", name: "Dark", flavor: "dark" },
  { id: "protomaps-white", name: "White", flavor: "white" },
  { id: "protomaps-grayscale", name: "Grayscale", flavor: "grayscale" },
  { id: "protomaps-black", name: "Black", flavor: "black" },
] as const;

export const DEFAULT_BASEMAP = "https://tiles.openfreemap.org/styles/liberty";

export const BLANK_BASEMAP = "";

export const PROJECT_VERSION: string = projectConstants.PROJECT_VERSION;

/** Built-in plugin IDs that support project-state persistence (`getProjectState` / `applyProjectState`). */
export const PLUGIN_STATE_IDS: readonly string[] = projectConstants.PLUGIN_STATE_IDS;

/**
 * Every layer type supported by GeoLibre projects.
 * Kept in lockstep with `LAYER_TYPES` in `packages/core/src/project-constants.json`
 * via {@link LAYER_TYPE_KEYS} (compile-time) and the module-load check below.
 */
export type LayerType =
  | "geojson"
  | "raster"
  | "wms"
  | "wmts"
  | "xyz"
  | "vector-tiles"
  | "arcgis"
  | "pmtiles"
  | "mbtiles"
  | "zarr"
  | "lidar"
  | "gaussian-splat"
  | "3d-tiles"
  | "cog"
  | "flatgeobuf"
  | "geoparquet"
  | "duckdb-query"
  | "deckgl-viz"
  | "video"
  | "image"
  | "streaming";

const LAYER_TYPE_KEYS: Record<LayerType, true> = {
  geojson: true,
  raster: true,
  wms: true,
  wmts: true,
  xyz: true,
  "vector-tiles": true,
  arcgis: true,
  pmtiles: true,
  mbtiles: true,
  zarr: true,
  lidar: true,
  "gaussian-splat": true,
  "3d-tiles": true,
  cog: true,
  flatgeobuf: true,
  geoparquet: true,
  "duckdb-query": true,
  "deckgl-viz": true,
  video: true,
  image: true,
  streaming: true,
};

/**
 * Every layer type, as a runtime list loaded from `project-constants.json`
 * (shared with Python) so untrusted input can be validated against one
 * canonical source. Verified against {@link LAYER_TYPE_KEYS} at module load
 * and in `tests/section4a-perf-and-constants.test.ts`.
 */
export const LAYER_TYPES: readonly LayerType[] = (() => {
  const fromJson = projectConstants.LAYER_TYPES;
  const expectedKeys = Object.keys(LAYER_TYPE_KEYS);
  if (
    fromJson.length !== expectedKeys.length ||
    new Set(fromJson).size !== expectedKeys.length ||
    !fromJson.every((t) => Object.hasOwn(LAYER_TYPE_KEYS, t))
  ) {
    throw new Error(
      "project-constants.json LAYER_TYPES is out of sync with packages/core/src/types/constants.ts LayerType",
    );
  }
  return fromJson as readonly LayerType[];
})();

/**
 * Layer types that support vector style editing in MCP preview surfaces.
 * Loaded from `project-constants.json` so TS and Python cannot drift.
 */
export const PREVIEW_VECTOR_STYLE_TYPES: readonly LayerType[] = (() => {
  const fromJson = projectConstants.PREVIEW_VECTOR_STYLE_TYPES;
  if (!fromJson.every((t) => Object.hasOwn(LAYER_TYPE_KEYS, t))) {
    throw new Error(
      "project-constants.json PREVIEW_VECTOR_STYLE_TYPES contains an unknown LayerType",
    );
  }
  return fromJson as readonly LayerType[];
})();
