import type { ConversionToolKind, RasterToolKind, VectorToolKind } from "@geolibre/core";
import { type BuiltInMapControl, type MapEngine } from "@geolibre/map";
import type { GeoLibreMapControlPosition } from "@geolibre/plugins";
import type { ParseKeys } from "i18next";
import type { createAppAPI } from "../../../hooks/usePlugins";
import type { AddDataKind } from "../AddDataDialog";

/** The live app API surface plugins and panels are driven through. */
export type AppApi = ReturnType<typeof createAppAPI>;

/** A ref to the live map engine, shared across the toolbar pieces. */
export type MapControllerRef = React.RefObject<MapEngine | null>;

/** Built-in map controls that the Controls menu can toggle (all but the layer control). */
export type ToolbarMapControl = Exclude<BuiltInMapControl, "layer-control">;

/**
 * The appApi-backed "add layer" handlers shared by the Add Data menu and the
 * command palette, so each panel is opened the same way from both places.
 */
export interface AddLayerHandlers {
  vector: () => void;
  raster: () => void;
  stac: () => void;
  flatGeobuf: () => void;
  pmtiles: () => void;
  zarr: () => void;
  netcdf: () => void;
  spaceborneLidar: () => void;
  lidar: () => void;
  splatting: () => void;
  threeDTiles: () => void;
  duckdb: () => void;
}

/** Shared styling/affordances passed to each toolbar menu's trigger button. */
export interface ToolbarChrome {
  buttonClass: string;
  buttonSize: "icon" | "sm";
  iconClassName: string;
  renderLabel: (label: string) => React.ReactNode;
}

export const MAP_CONTROL_ITEMS: Array<{
  id: ToolbarMapControl;
  labelKey: ParseKeys;
}> = [
  { id: "navigation", labelKey: "toolbar.mapControl.navigation" },
  { id: "fullscreen", labelKey: "toolbar.mapControl.fullscreen" },
  { id: "compass", labelKey: "toolbar.mapControl.compass" },
  { id: "geolocate", labelKey: "toolbar.mapControl.geolocate" },
  { id: "globe", labelKey: "toolbar.mapControl.globe" },
  { id: "terrain", labelKey: "toolbar.mapControl.terrain" },
  { id: "scale", labelKey: "toolbar.mapControl.scale" },
  { id: "attribution", labelKey: "toolbar.mapControl.attribution" },
  { id: "logo", labelKey: "toolbar.mapControl.logo" },
  { id: "maptoolkit-logo", labelKey: "toolbar.mapControl.maptoolkitLogo" },
];

/**
 * The logo controls, grouped under the Controls → Logos submenu (rather than
 * rendered as flat toggles like the other map controls). Kept as a Set so
 * ControlsMenu can filter them out of the flat list and render them together.
 */
export const LOGO_CONTROL_IDS = new Set<ToolbarMapControl>(["logo", "maptoolkit-logo"]);

export const NEW_PROJECT_VISIBLE_BUILT_IN_CONTROLS = new Set<BuiltInMapControl>([
  "fullscreen",
  "compass",
  "globe",
  "layer-control",
]);

export const ALL_BUILT_IN_CONTROL_IDS: BuiltInMapControl[] = [
  ...MAP_CONTROL_ITEMS.map(({ id }) => id),
  "layer-control",
];

export const PLUGIN_POSITION_ITEMS: Array<{
  value: GeoLibreMapControlPosition;
  labelKey: ParseKeys;
}> = [
  { value: "top-left", labelKey: "toolbar.position.topLeft" },
  { value: "top-right", labelKey: "toolbar.position.topRight" },
  { value: "bottom-left", labelKey: "toolbar.position.bottomLeft" },
  { value: "bottom-right", labelKey: "toolbar.position.bottomRight" },
];

export const FEEDBACK_URL = "https://github.com/opengeos/GeoLibre/issues";
export const WEBSITE_URL = "https://geolibre.app";
export const GITHUB_URL = "https://github.com/opengeos/GeoLibre";
// A small (~350 KB) CORS-enabled Las Vegas Strip sample, so the URL field works
// out of the box on both the desktop and web builds.
export const DEFAULT_OSM_PBF_URL = "https://data.source.coop/giswqs/opengeos/LasVegas.osm.pbf";

/**
 * Sample ArcGIS tile packages for the Add VTPK/TPKX dialog: vector `.vtpk` and
 * raster `.tpkx` files on Source Cooperative, which serves them with the range
 * requests and CORS headers the in-browser reader needs. `labelKey` is a
 * `toolbar.item` i18n key.
 */
export const TILE_PACKAGE_SAMPLES = [
  {
    labelKey: "toolbar.item.vtpkSampleLeon",
    url: "https://data.source.coop/gishub/vtpk/leon.vtpk",
  },
  {
    labelKey: "toolbar.item.vtpkSampleWorld",
    url: "https://data.source.coop/gishub/vtpk/world.vtpk",
  },
  {
    labelKey: "toolbar.item.vtpkSampleSanFrancisco",
    url: "https://data.source.coop/gishub/vtpk/sanfrancisco.tpkx",
  },
  {
    labelKey: "toolbar.item.vtpkSampleUsa",
    url: "https://data.source.coop/gishub/vtpk/usa.tpkx",
  },
] as const;

// Static command metadata for the menus that map a single id to a label. These
// drive the command palette so it stays in sync with the menus without each
// action being defined twice. The `run` closures are built in the component
// where the store setters are in scope.
export const ADD_DATA_KIND_COMMANDS: Array<{
  kind: AddDataKind;
  titleKey: ParseKeys;
}> = [
  { kind: "delimited-text", titleKey: "toolbar.layerType.delimitedText" },
  { kind: "cad", titleKey: "toolbar.item.cadLayer" },
  { kind: "gpx", titleKey: "toolbar.layerType.gpx" },
  { kind: "geopdf", titleKey: "toolbar.layerType.geopdf" },
  { kind: "landxml", titleKey: "toolbar.layerType.landxml" },
  { kind: "indoorgml", titleKey: "toolbar.layerType.indoorgml" },
  { kind: "cityjson", titleKey: "toolbar.layerType.cityjson" },
  { kind: "mbtiles", titleKey: "toolbar.layerType.mbtiles" },
  { kind: "xyz", titleKey: "toolbar.layerType.xyz" },
  { kind: "wms", titleKey: "toolbar.layerType.wms" },
  { kind: "wfs", titleKey: "toolbar.layerType.wfs" },
  { kind: "wmts", titleKey: "toolbar.layerType.wmts" },
  { kind: "arcgis", titleKey: "toolbar.layerType.arcgis" },
  { kind: "video", titleKey: "toolbar.layerType.video" },
  { kind: "deckgl-viz", titleKey: "toolbar.layerType.deckglViz" },
  { kind: "postgres", titleKey: "toolbar.layerType.postgres" },
  { kind: "mssql", titleKey: "toolbar.layerType.mssql" },
  { kind: "iceberg", titleKey: "toolbar.layerType.iceberg" },
  { kind: "warehouse", titleKey: "toolbar.layerType.warehouse" },
  { kind: "streaming", titleKey: "toolbar.layerType.streaming" },
];

export const CONVERSION_COMMANDS: Array<{
  kind: ConversionToolKind;
  titleKey: ParseKeys;
}> = [
  {
    kind: "vector-to-geoparquet",
    titleKey: "toolbar.conversion.vectorToGeoparquet",
  },
  {
    kind: "vector-to-flatgeobuf",
    titleKey: "toolbar.conversion.vectorToFlatgeobuf",
  },
  {
    kind: "vector-to-shapefile",
    titleKey: "toolbar.conversion.vectorToShapefile",
  },
  {
    kind: "vector-to-geopackage",
    titleKey: "toolbar.conversion.vectorToGeopackage",
  },
  { kind: "csv-to-geoparquet", titleKey: "toolbar.conversion.csvToGeoparquet" },
  { kind: "vector-to-pmtiles", titleKey: "toolbar.conversion.vectorToPmtiles" },
  {
    kind: "raster-to-pmtiles",
    titleKey: "toolbar.conversion.rasterToPmtiles",
  },
  { kind: "raster-to-cog", titleKey: "toolbar.conversion.rasterToCog" },
];

export const VECTOR_TOOL_COMMANDS: Array<{
  kind: VectorToolKind;
  titleKey: ParseKeys;
}> = [
  { kind: "buffer", titleKey: "toolbar.vectorTool.buffer" },
  { kind: "centroids", titleKey: "toolbar.vectorTool.centroids" },
  { kind: "convex-hull", titleKey: "toolbar.vectorTool.convexHull" },
  { kind: "dissolve", titleKey: "toolbar.vectorTool.dissolve" },
  { kind: "bounding-box", titleKey: "toolbar.vectorTool.boundingBox" },
  { kind: "simplify", titleKey: "toolbar.vectorTool.simplify" },
  { kind: "decode-polyline", titleKey: "toolbar.vectorTool.decodePolyline" },
  { kind: "encode-polyline", titleKey: "toolbar.vectorTool.encodePolyline" },
  { kind: "clip", titleKey: "toolbar.vectorTool.clip" },
  { kind: "intersection", titleKey: "toolbar.vectorTool.intersection" },
  { kind: "difference", titleKey: "toolbar.vectorTool.difference" },
  { kind: "union", titleKey: "toolbar.vectorTool.union" },
  { kind: "spatial-join", titleKey: "toolbar.vectorTool.spatialJoin" },
  { kind: "summarize-within", titleKey: "toolbar.vectorTool.summarizeWithin" },
  { kind: "attribute-join", titleKey: "toolbar.vectorTool.attributeJoin" },
  { kind: "select-by-value", titleKey: "toolbar.vectorTool.selectByValue" },
  {
    kind: "select-by-location",
    titleKey: "toolbar.vectorTool.selectByLocation",
  },
  { kind: "reproject", titleKey: "toolbar.vectorTool.reproject" },
  { kind: "explode", titleKey: "toolbar.vectorTool.explode" },
  { kind: "aggregate", titleKey: "toolbar.vectorTool.aggregate" },
  { kind: "smooth", titleKey: "toolbar.vectorTool.smooth" },
  { kind: "extract-vertices", titleKey: "toolbar.vectorTool.extractVertices" },
  {
    kind: "points-along-geometry",
    titleKey: "toolbar.vectorTool.pointsAlongGeometry",
  },
  { kind: "grid", titleKey: "toolbar.vectorTool.grid" },
  { kind: "voronoi", titleKey: "toolbar.vectorTool.voronoi" },
  { kind: "dggs-grid", titleKey: "toolbar.vectorTool.dggsGenerator" },
  { kind: "dggs-bin", titleKey: "toolbar.vectorTool.dggsBinning" },
  { kind: "dggs-compact", titleKey: "toolbar.vectorTool.dggsCompact" },
  { kind: "create-routes", titleKey: "toolbar.vectorTool.createRoutes" },
  {
    kind: "locate-features-along-routes",
    titleKey: "toolbar.vectorTool.locateFeaturesAlongRoutes",
  },
  { kind: "dynamic-segmentation", titleKey: "toolbar.vectorTool.dynamicSegmentation" },
  { kind: "fix-polygon-overlaps", titleKey: "toolbar.vectorTool.fixPolygonOverlaps" },
  { kind: "fill-polygon-gaps", titleKey: "toolbar.vectorTool.fillPolygonGaps" },
];

/**
 * Tool ids in the registry's Join group. Kept static so this table doesn't pull
 * in the tool registry. When you add a tool with `group: "Join"`, add its id
 * here too; "matches the registry's Join group" in
 * tests/toolbar-commands.test.ts fails until you do.
 */
const VECTOR_JOIN_KINDS: ReadonlySet<VectorToolKind> = new Set<VectorToolKind>([
  "spatial-join",
  "summarize-within",
  "attribute-join",
]);

/** The Processing menu's Join group, in command-list order. */
export const VECTOR_JOIN_TOOL_COMMANDS = VECTOR_TOOL_COMMANDS.filter(({ kind }) =>
  VECTOR_JOIN_KINDS.has(kind),
);

export const RASTER_TOOL_COMMANDS: Array<{
  kind: RasterToolKind;
  titleKey: ParseKeys;
}> = [
  { kind: "hillshade", titleKey: "toolbar.rasterTool.hillshade" },
  { kind: "slope", titleKey: "toolbar.rasterTool.slope" },
  { kind: "aspect", titleKey: "toolbar.rasterTool.aspect" },
  { kind: "reproject", titleKey: "toolbar.rasterTool.reproject" },
  { kind: "resample", titleKey: "toolbar.rasterTool.resample" },
  { kind: "clip-extent", titleKey: "toolbar.rasterTool.clipExtent" },
  { kind: "clip-mask", titleKey: "toolbar.rasterTool.clipMask" },
  { kind: "polygonize", titleKey: "toolbar.rasterTool.polygonize" },
  { kind: "contour", titleKey: "toolbar.rasterTool.contour" },
  { kind: "interpolate", titleKey: "toolbar.rasterTool.interpolate" },
  { kind: "zonal", titleKey: "toolbar.rasterTool.zonal" },
  { kind: "raster-calc", titleKey: "toolbar.rasterTool.rasterCalc" },
  { kind: "spectral-index", titleKey: "toolbar.rasterTool.spectralIndex" },
  { kind: "reclassify", titleKey: "toolbar.rasterTool.reclassify" },
  { kind: "mosaic", titleKey: "toolbar.rasterTool.mosaic" },
  { kind: "focal", titleKey: "toolbar.rasterTool.focal" },
  {
    kind: "change-difference",
    titleKey: "toolbar.rasterTool.changeDifference",
  },
  { kind: "ndvi-change", titleKey: "toolbar.rasterTool.ndviChange" },
  {
    kind: "transition-matrix",
    titleKey: "toolbar.rasterTool.transitionMatrix",
  },
  { kind: "sar-db", titleKey: "toolbar.rasterTool.sarDb" },
  { kind: "speckle-filter", titleKey: "toolbar.rasterTool.speckleFilter" },
  { kind: "sar-rgb", titleKey: "toolbar.rasterTool.sarRgb" },
  { kind: "flood-map", titleKey: "toolbar.rasterTool.floodMap" },
  { kind: "cut-fill", titleKey: "toolbar.rasterTool.cutFill" },
  { kind: "building-shadows", titleKey: "toolbar.rasterTool.buildingShadows" },
];

const RASTER_CHANGE_KINDS: ReadonlySet<RasterToolKind> = new Set<RasterToolKind>([
  "change-difference",
  "ndvi-change",
  "transition-matrix",
]);
const RASTER_SAR_KINDS: ReadonlySet<RasterToolKind> = new Set<RasterToolKind>([
  "sar-db",
  "speckle-filter",
  "sar-rgb",
  "flood-map",
]);

/** The Raster submenu's Change detection group, in command-list order. */
export const RASTER_CHANGE_TOOLS = RASTER_TOOL_COMMANDS.filter(({ kind }) =>
  RASTER_CHANGE_KINDS.has(kind),
);

const RASTER_3D_TERRAIN_KINDS: ReadonlySet<RasterToolKind> = new Set<RasterToolKind>([
  "cut-fill",
  "building-shadows",
]);

/** The Raster submenu's browser-only 3D terrain analysis group, in command-list order. */
export const RASTER_3D_TERRAIN_TOOLS = RASTER_TOOL_COMMANDS.filter(({ kind }) =>
  RASTER_3D_TERRAIN_KINDS.has(kind),
);

/** The Raster submenu's SAR group, in command-list order. */
export const RASTER_SAR_TOOLS = RASTER_TOOL_COMMANDS.filter(({ kind }) =>
  RASTER_SAR_KINDS.has(kind),
);

// Re-exported so existing toolbar imports keep working; the shared helper
// guards the URL scheme and logs opener failures instead of rejecting.
export { openExternalLink } from "../../../lib/open-external";

/** Format a recent-project timestamp for display, or "" if unparseable. */
export function formatRecentProjectTime(openedAt: string): string {
  const openedDate = new Date(openedAt);
  if (Number.isNaN(openedDate.getTime())) return "";

  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(openedDate);
}

/**
 * Whether a built-in map control starts visible in a new project.
 *
 * The Maptoolkit logo is attribution, required whenever a Maptoolkit basemap
 * is in use, so it follows the new project's basemap rather than a fixed
 * default: hiding it would leave a Maptoolkit basemap unattributed, since the
 * logo's own sync only reacts when that basemap's active state flips.
 *
 * @param control - The built-in control.
 * @param maptoolkitBasemapActive - Whether the new project shows a Maptoolkit basemap.
 * @returns `true` when the control should be shown.
 */
export function newProjectBuiltInControlVisible(
  control: BuiltInMapControl,
  maptoolkitBasemapActive: boolean,
): boolean {
  return control === "maptoolkit-logo"
    ? maptoolkitBasemapActive
    : NEW_PROJECT_VISIBLE_BUILT_IN_CONTROLS.has(control);
}

/**
 * Initial toolbar control visibility map applied when a new project is created.
 *
 * @param maptoolkitBasemapActive - Whether the new project shows a Maptoolkit basemap.
 * @returns The Controls menu's checkmarks.
 */
export function newProjectToolbarControlVisibility(
  maptoolkitBasemapActive = false,
): Record<ToolbarMapControl, boolean> {
  return MAP_CONTROL_ITEMS.reduce(
    (acc, { id }) => {
      acc[id] = newProjectBuiltInControlVisible(id, maptoolkitBasemapActive);
      return acc;
    },
    {} as Record<ToolbarMapControl, boolean>,
  );
}
