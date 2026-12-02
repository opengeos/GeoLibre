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
 * Every layer type, as a runtime list so untrusted input (an imported Layer
 * Library bundle, a hand-edited project) can be validated against it.
 * {@link LayerType} is derived from this array, so the two cannot drift.
 */
export const LAYER_TYPES = [
  "geojson",
  "raster",
  "wms",
  "wmts",
  "xyz",
  "vector-tiles",
  "arcgis",
  "pmtiles",
  "mbtiles",
  "zarr",
  "lidar",
  "gaussian-splat",
  "3d-tiles",
  "cog",
  "flatgeobuf",
  "geoparquet",
  "duckdb-query",
  "deckgl-viz",
  "video",
  "image",
  "streaming",
] as const;

export type LayerType = (typeof LAYER_TYPES)[number];
