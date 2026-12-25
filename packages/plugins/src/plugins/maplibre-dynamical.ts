import { DYNAMICAL_PLUGIN_ID } from "../plugin-ids";
export { DYNAMICAL_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import {
  type GeoLibreLayer,
  useAppStore,
  VECTOR_COLOR_RAMPS,
  zarrIndexSelector,
  type ZarrLayerSelector,
} from "@geolibre/core";
import type { Map as MapLibreMap } from "maplibre-gl";
import proj4 from "proj4";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { LocalizedError } from "../localized-error";
import { createPluginTranslator, pluginDisplayTitle } from "../plugin-i18n";
import { ByteCache } from "./byte-cache";
import { addZarrRasterLayer, setZarrLayerSelector } from "./components/zarr";
import {
  DYNAMICAL_CATALOG_PAGE_URL,
  DYNAMICAL_HOME_URL,
  type DynamicalDataset,
  type DynamicalVariable,
  arrowMinZoom,
  arrowViewChunks,
  datasetGlobeUnsupported,
  datasetMapSupport,
  defaultSliceIndex,
  defaultVariableStyle,
  fetchDynamicalCatalog,
  formatLeadTime,
  formatUtc,
  formatUtcTimeOfDay,
  bboxCenter,
  bboxContains,
  isLeadTimeDimension,
  isProjectedGrid,
  isTemporalDimension,
  memberDimension,
  nearestIndex,
  nearestLongitudeIndex,
  needsRegionalView,
  POINT_SERIES_BUDGET_BYTES,
  projectedBounds,
  projectedDimensions,
  projectionFromSpatialRef,
  regionalMinZoom,
  sampleRange,
  seriesCsv,
  seriesDimension,
  seriesWindow,
  sliceDimensions,
  stepForUtcDate,
  summarizeSeries,
  utcDateKey,
  wrapLongitude,
  type SeriesStep,
} from "./dynamical-api";
import {
  type ArcgisViewSource,
  arrowLayerInfo,
  currentArrowView,
  drawWindAs,
  followArrowLayers,
  sameSlice,
} from "./dynamical-arrow-layers";
import {
  arrowLayerStyle,
  arrowScale,
  type ArrowSlice,
  type ArrowSource,
  namedByOrigin,
  readArrows,
  VectorField,
  type VectorGrid,
  vectorName,
  type VectorPair,
  vectorPairs,
  vectorSpeed,
} from "./dynamical-arrows";
import {
  movingLines,
  type StillReason,
  stillReason,
  watchStillReason,
} from "./dynamical-line-layers";
import { renderSeriesChart } from "./dynamical-series-chart";
import { registerGribberishCodec } from "./grib2-codec";
import { getControlMap } from "./style-map";
import {
  DEFAULT_ICECHUNK_BRANCH,
  icechunkLayerUrl,
  icechunkTimeAttributesReader,
  openIcechunkStore,
  repositoryOpenError,
  type ZarrKeyReader,
} from "./stac-icechunk";
import { parseCfTimeUnits } from "./zarr-time-axis";

const PANEL_ID = DYNAMICAL_PLUGIN_ID;
const PLUGIN_NAME = "Dynamical";
/** `metadata.sourceKind` is the Zarr control's; this key marks the layers this panel added. */
const DATASET_METADATA_KEY = "dynamicalDatasetId";
/** How far below its minimum zoom a regional layer still draws. */
const REGIONAL_ZOOM_TOLERANCE = 0.05;
/** Wait this long after a slider stops before re-slicing a live layer. */
const SLICE_DEBOUNCE_MS = 250;
/** Marks the entries of the variable list that draw arrows. */
const ARROWS_OPTION = "arrows:";
/** Bytes of wind to keep, so that stepping through the lead times of one chunk only decodes. */
const ARROW_CACHE_BYTES = 96 * 2 ** 20;
/** Steps of a wind to keep decoded: enough to go back one, or for a few layers. */
const MAX_ARROW_FIELDS = 3;

const CSS = {
  panel:
    "display:flex;flex-direction:column;gap:10px;padding:10px;height:100%;" +
    "box-sizing:border-box;overflow-y:auto;color:hsl(var(--foreground));font-size:12px;",
  hint: "margin:0;color:hsl(var(--muted-foreground));line-height:1.45;",
  label: "display:flex;flex-direction:column;gap:4px;font-size:11px;font-weight:600;",
  input:
    "width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid hsl(var(--border));" +
    "border-radius:6px;background:hsl(var(--background));color:hsl(var(--foreground));",
  info:
    "display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:6px;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--muted));",
  infoSummary: "font-weight:600;cursor:pointer;",
  infoText: "margin:0;font-size:11px;line-height:1.45;",
  facts: "margin:0;padding-inline-start:16px;font-size:11px;line-height:1.5;",
  links: "display:flex;gap:12px;flex-wrap:wrap;font-size:11px;",
  link: "color:hsl(var(--primary));text-decoration:underline;",
  slider: "display:flex;flex-direction:column;gap:2px;",
  sliderHead: "display:flex;justify-content:space-between;gap:8px;font-size:11px;font-weight:600;",
  sliderValue:
    "font-weight:400;color:hsl(var(--muted-foreground));font-variant-numeric:tabular-nums;",
  range: "flex:1;min-width:0;",
  sliderRow: "display:flex;align-items:center;gap:4px;",
  stepButton:
    "flex:none;width:24px;height:24px;padding:0;border:1px solid hsl(var(--border));" +
    "border-radius:6px;background:hsl(var(--background));color:hsl(var(--foreground));" +
    "cursor:pointer;line-height:1;",
  pickerRow: "display:flex;gap:6px;margin-top:4px;",
  pickerInput:
    "flex:1;min-width:0;box-sizing:border-box;padding:4px 6px;border:1px solid hsl(var(--border));" +
    "border-radius:6px;background:hsl(var(--background));color:hsl(var(--foreground));" +
    "font-size:11px;",
  row: "display:flex;gap:8px;",
  primary:
    "padding:7px 10px;border:none;border-radius:6px;background:hsl(var(--primary));" +
    "color:hsl(var(--primary-foreground));cursor:pointer;font-weight:600;",
  secondary:
    "padding:6px 10px;border:1px solid hsl(var(--border));border-radius:6px;" +
    "background:hsl(var(--background));color:hsl(var(--foreground));cursor:pointer;font-weight:600;",
  textButton:
    "padding:0;border:none;background:none;color:hsl(var(--primary));text-decoration:underline;" +
    "cursor:pointer;font-size:11px;",
  table: "width:100%;border-collapse:collapse;font-size:11px;font-variant-numeric:tabular-nums;",
  cell: "padding:2px 6px;border-bottom:1px solid hsl(var(--border));text-align:end;",
  status:
    "box-sizing:border-box;width:100%;padding:8px;border-radius:6px;background:hsl(var(--muted));" +
    "color:hsl(var(--muted-foreground));line-height:1.45;",
  statusError:
    "box-sizing:border-box;width:100%;padding:8px;border-radius:6px;" +
    "background:hsl(var(--destructive) / 0.12);color:hsl(var(--destructive));line-height:1.45;",
  attribution: "margin:0;font-size:10px;color:hsl(var(--muted-foreground));line-height:1.4;",
} as const;

/** One non-spatial dimension of the chosen variable, with the steps the slider moves over. */
interface SliceAxis {
  name: string;
  /** What each step reads as. */
  labels: string[];
  /** Epoch milliseconds for a timestamp axis, seconds for a lead-time axis. */
  values: number[];
  /** Whether `values` are timestamps, which also get a day and run picker. */
  temporal: boolean;
}

/** A grid's horizontal coordinates, and how a longitude/latitude reaches them. */
interface GridCoordinates {
  x: { name: string; values: Float64Array };
  y: { name: string; values: Float64Array };
  /** proj4 definition of a projected grid; null for a latitude/longitude grid. */
  projection: string | null;
}

/** How a variable is drawn. Arrows draw a wind, which goes by the name of its first component. */
type Drawing = "colors" | "arrows";

/** The layer this panel added last of a {@link Drawing}, which its sliders keep re-slicing. */
interface LiveLayer {
  id: string;
  datasetId: string;
  variable: string;
  /** The name the panel gave it, so a name the user typed is left alone. */
  name: string;
  /** The slider positions it shows, by dimension name. */
  steps: Record<string, number>;
  /** The coordinate values it shows along those dimensions. */
  values: Record<string, number>;
}

/**
 * Panel state, at module scope so a rebuild (a language change) keeps the
 * selection; reset when the plugin deactivates.
 */
interface PanelState {
  datasetId: string | null;
  variable: string | null;
  drawing: Drawing;
  /** Whether arrows are to be moving lines, on a map that can draw them. */
  moving: boolean;
  /** Slider positions, by dimension name, for the chosen dataset. */
  indices: Record<string, number>;
  colormap: string | null;
  min: string;
  max: string;
  /** Slice key that last auto-filled each bound, or null when defaults or the user set it. */
  sampledRangeKey: { min: string | null; max: string | null };
  aboutOpen: boolean;
  live: Record<Drawing, LiveLayer | null>;
  /** The point a time series was read at; it carries over to other variables and datasets. */
  point: { lng: number; lat: number } | null;
}

function initialState(): PanelState {
  return {
    datasetId: null,
    variable: null,
    drawing: "colors",
    moving: false,
    indices: {},
    colormap: null,
    min: "",
    max: "",
    sampledRangeKey: { min: null, max: null },
    aboutOpen: false,
    live: { colors: null, arrows: null },
    point: null,
  };
}

let state: PanelState = initialState();
let appRef: GeoLibreAppAPI | null = null;
let unregisterPanel: (() => void) | null = null;
let unsubscribeLocale: (() => void) | null = null;
let panelContainer: HTMLElement | null = null;
let disposePanel: (() => void) | null = null;
/** The catalog, read once per session; a failed read is retried on the next open. */
let catalogPromise: Promise<DynamicalDataset[]> | null = null;
/** Slice axes per repository and variable, read once per session. */
const axesCache = new Map<string, Promise<SliceAxis[]>>();
/** Horizontal grid coordinates per repository, read once per session. */
const gridCache = new Map<string, Promise<GridCoordinates>>();
/** Winds opened for arrows, by dataset and variable. */
const arrowSources = new Map<string, Promise<ArrowSource>>();
/** The steps of them used last, oldest first. */
const arrowFields = new Map<string, VectorField>();
const arrowBytes = new ByteCache(ARROW_CACHE_BYTES);
/** The source and layer marking the point a series was read at. */
const POINT_SOURCE_ID = "geolibre-dynamical-point";
const POINT_LAYER_ID = "geolibre-dynamical-point-circle";

const tr = createPluginTranslator(() => appRef, DYNAMICAL_PLUGIN_ID);

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  style?: string,
  content?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (style) node.style.cssText = style;
  if (content !== undefined) node.textContent = content;
  return node;
}

function link(content: string, href: string): HTMLAnchorElement {
  const anchor = element("a", CSS.link, content);
  anchor.href = href;
  anchor.target = "_blank";
  anchor.rel = "noopener";
  return anchor;
}

function labelled(text: string, control: HTMLElement): HTMLLabelElement {
  const label = element("label", CSS.label, text);
  label.append(control);
  return label;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadCatalog(): Promise<DynamicalDataset[]> {
  catalogPromise ??= fetchDynamicalCatalog().catch((error: unknown) => {
    catalogPromise = null;
    throw error;
  });
  return catalogPromise;
}

/**
 * Open a dataset's repository, through the reader the STAC browser shares. A virtual repository
 * first teaches zarrita the `gribberish` codec its chunks decode with.
 */
async function openRepository(dataset: DynamicalDataset): Promise<ZarrKeyReader> {
  try {
    if (dataset.virtual) await registerGribberishCodec();
    return await openIcechunkStore(dataset.repositoryUrl, DEFAULT_ICECHUNK_BRANCH);
  } catch (error) {
    throw repositoryOpenError(
      error,
      tr("openFailed", "Could not open the {{name}} repository.", { name: dataset.title }),
    );
  }
}

/** A zarrita group over a repository reader. Imported lazily, like the reader itself. */
async function zarrRoot(store: ZarrKeyReader) {
  const zarr = await import("zarrita");
  // zarrita addresses keys absolutely, which is what the reader wants. Uncast, so a change to
  // either side's contract fails the build rather than the read.
  return { zarr, root: zarr.root(store) };
}

/** Milliseconds per unit of a CF duration unit (`seconds`, `hours`), or null. */
function durationUnitMs(units: unknown): number | null {
  if (typeof units !== "string") return null;
  return parseCfTimeUnits(`${units} since 1970-01-01`)?.unitMs ?? null;
}

/**
 * The array that holds a dimension's coordinates. A variable in a group, such as
 * `pressure_level/wind_u`, has them beside it. For a level that is the only place: at the root,
 * its name is the group's.
 *
 * Returns:
 *   The array, or null when the repository has none.
 */
async function openCoordinate(
  store: ZarrKeyReader,
  zarr: Awaited<ReturnType<typeof zarrRoot>>["zarr"],
  root: Awaited<ReturnType<typeof zarrRoot>>["root"],
  variable: DynamicalVariable,
  name: string,
) {
  const group = variable.name.slice(0, variable.name.lastIndexOf("/") + 1);
  for (const path of new Set([group + name, name])) {
    if (!(await store.get(`/${path}/zarr.json`))) continue;
    const node = await zarr.open.v3(root.resolve(path));
    if (node.kind === "array") return node;
  }
  return null;
}

/**
 * Read the coordinates of each non-spatial dimension, to label the sliders. A dimension with no
 * coordinate array slides over its indices.
 */
function readSliceAxes(
  dataset: DynamicalDataset,
  variable: DynamicalVariable,
  store: ZarrKeyReader,
): Promise<SliceAxis[]> {
  const key = JSON.stringify([dataset.repositoryUrl, variable.name]);
  let pending = axesCache.get(key);
  if (!pending) {
    pending = (async () => {
      const { zarr, root } = await zarrRoot(store);
      const axes: SliceAxis[] = [];
      for (const name of sliceDimensions(dataset, variable)) {
        let coordinates: number[] = [];
        let attributes: Record<string, unknown> = {};
        // Only a coordinate the repository lacks falls back to indices. A failed read rejects,
        // which drops the cached promise, rather than labelling the sliders with indices all session.
        const array = await openCoordinate(store, zarr, root, variable, name);
        if (array) {
          attributes = array.attrs as Record<string, unknown>;
          const steps = Array.from((await zarr.get(array)).data as ArrayLike<unknown>);
          // Words, as in `mean` and `standard_deviation`: the slider moves over their indices.
          if (steps.some((step) => typeof step === "string")) {
            axes.push({
              name,
              values: steps.map((_, index) => index),
              labels: steps.map(String),
              temporal: false,
            });
            continue;
          }
          coordinates = steps.map(Number);
        } else {
          const size = dataset.dimensions[name]?.size ?? 1;
          coordinates = Array.from({ length: size }, (_, index) => index);
        }
        const time = isTemporalDimension(dataset, name)
          ? parseCfTimeUnits(String(attributes.units ?? dataset.dimensions[name]?.unit ?? ""))
          : null;
        if (time) {
          const values = coordinates.map((value) => time.epochMs + value * time.unitMs);
          axes.push({
            name,
            values,
            labels: values.map(formatUtc),
            temporal: true,
          });
        } else if (isLeadTimeDimension(name)) {
          const unitMs = durationUnitMs(attributes.units ?? dataset.dimensions[name]?.unit) ?? 1000;
          const values = coordinates.map((value) => (value * unitMs) / 1000);
          axes.push({
            name,
            values,
            labels: values.map(formatLeadTime),
            temporal: false,
          });
        } else {
          // `500 hPa`; a unit of 1 marks a plain number, such as an ensemble member.
          const unit = String(attributes.units ?? dataset.dimensions[name]?.unit ?? "");
          axes.push({
            name,
            values: coordinates,
            labels: coordinates.map((value) =>
              unit && unit !== "1" ? `${value} ${unit}` : `${value}`,
            ),
            temporal: false,
          });
        }
      }
      return axes;
    })();
    axesCache.set(key, pending);
    void pending.catch(() => axesCache.delete(key));
  }
  return pending;
}

/** The chosen step of each axis, by dimension name. */
function stepsOf(axes: SliceAxis[], indices: Record<string, number>): Record<string, number> {
  return Object.fromEntries(axes.map((axis) => [axis.name, indices[axis.name] ?? 0]));
}

/** The chosen coordinate value of each axis, by dimension name. */
function valuesOf(axes: SliceAxis[], indices: Record<string, number>): Record<string, number> {
  return Object.fromEntries(axes.map((axis) => [axis.name, axis.values[indices[axis.name] ?? 0]]));
}

/** A variable as the panel lists it. Arrows go by the name of the wind, not of one component. */
function listedVariable(
  dataset: DynamicalDataset,
  drawing: Drawing,
  name: string | null,
): DynamicalVariable | undefined {
  if (drawing === "colors") return dataset.variables.find((variable) => variable.name === name);
  const pairs = vectorPairs(dataset);
  const pair = pairs.find(({ u }) => u.name === name);
  return pair && { ...pair.u, longName: vectorName(pair, pairs) };
}

/** The renderer selector for the chosen steps. */
function selectorFor(axes: SliceAxis[], indices: Record<string, number>): ZarrLayerSelector {
  return zarrIndexSelector(stepsOf(axes, indices));
}

/**
 * The step of an axis that arrows always show, or null when it is the user's to choose. Of a
 * statistic that is the mean: the spreads of two components do not make a wind.
 */
function windStep(axis: SliceAxis): number | null {
  const mean = axis.labels.indexOf("mean");
  return mean < 0 ? null : mean;
}

/** The axes that get a slider. */
function slidingAxes(axes: SliceAxis[], drawing: Drawing): SliceAxis[] {
  return drawing === "colors" ? axes : axes.filter((axis) => windStep(axis) === null);
}

/** What an arrow layer keeps of the chosen steps: their values, which outlast their positions. */
function arrowSlice(axes: SliceAxis[], indices: Record<string, number>): ArrowSlice {
  return Object.fromEntries(
    slidingAxes(axes, "arrows").map((axis) => [axis.name, axis.values[indices[axis.name] ?? 0]]),
  );
}

/** `init 2026-10-07 06:00 UTC +6 h`, or the analysis time; what a layer name says of its slice. */
function sliceLabel(axes: SliceAxis[], indices: Record<string, number>): string {
  return axes
    .map((axis) => {
      const label = axis.labels[indices[axis.name] ?? 0] ?? "";
      if (axis.name === "init_time") return tr("initLabel", "init {{time}}", { time: label });
      if (isLeadTimeDimension(axis.name) || axis.name === "time") return label;
      // `500 hPa` and `mean` speak for themselves; a bare number or extra time axis needs its axis.
      return !axis.temporal && /[a-z]/i.test(label) ? label : `${axis.name} ${label}`;
    })
    .join(" ");
}

/** The valid time of a forecast slice: the run time plus the lead time. */
function validTime(axes: SliceAxis[], indices: Record<string, number>): number | null {
  const init = axes.find((axis) => axis.name === "init_time");
  const lead = axes.find((axis) => isLeadTimeDimension(axis.name));
  if (!init || !lead) return null;
  const start = init.values[indices[init.name] ?? 0];
  const offset = lead.values[indices[lead.name] ?? 0];
  return Number.isFinite(start) && Number.isFinite(offset) ? start + offset * 1000 : null;
}

/**
 * A value range read from the data: one chunk around the centre of the grid, at the chosen slice.
 * One chunk keeps it to a single read while still landing on the domain rather than its corner.
 */
async function sampleClim(
  dataset: DynamicalDataset,
  variable: DynamicalVariable,
  store: ZarrKeyReader,
  axes: SliceAxis[],
  indices: Record<string, number>,
  diverging: boolean,
): Promise<[number, number] | null> {
  const { zarr, root } = await zarrRoot(store);
  const array = await zarr.open.v3(root.resolve(variable.name), { kind: "array" });
  const selection = variable.dimensions.map((name, position) => {
    const axis = axes.find((candidate) => candidate.name === name);
    if (axis) return indices[name] ?? 0;
    const size = array.shape[position] ?? 1;
    const chunk = Math.max(1, Math.min(variable.chunks[position] || size, size));
    const start = Math.floor(size / 2 / chunk) * chunk;
    return zarr.slice(start, Math.min(start + chunk, size));
  });
  const chunk = await zarr.get(array, selection);
  return sampleRange(chunk.data as ArrayLike<number>, diverging);
}

/** The CRS of a projected grid, from its CF `spatial_ref` variable. */
async function readProjection(store: ZarrKeyReader): Promise<string | null> {
  const bytes = await store.get("/spatial_ref/zarr.json");
  if (!bytes) return null;
  try {
    const document = JSON.parse(new TextDecoder().decode(bytes)) as {
      attributes?: Record<string, unknown>;
    };
    return projectionFromSpatialRef(document.attributes ?? {});
  } catch {
    return null;
  }
}

function liveLayerExists(live: LiveLayer | null): live is LiveLayer {
  return Boolean(live && useAppStore.getState().layers.some((layer) => layer.id === live.id));
}

/** The lowest of the arrow layers on top of all others: colors go below it to not hide them. */
function lowestTopArrowLayer(): string | null {
  const { layers } = useAppStore.getState();
  let index = layers.length;
  while (index > 0 && arrowLayerInfo(layers[index - 1])) index -= 1;
  return layers[index]?.id ?? null;
}

/** The map's size in CSS pixels, which decides how many chunks a view holds. */
function viewportSize(app: GeoLibreAppAPI): { width: number; height: number } {
  const container = getControlMap(app)?.getContainer();
  return {
    width: container?.clientWidth || window.innerWidth,
    height: container?.clientHeight || window.innerHeight,
  };
}

/**
 * Bring the map in to a regional layer's minimum zoom before it is added, so the renderer's first
 * read covers a region rather than the globe. Stays over the current view when the dataset covers
 * it, and moves to the dataset otherwise.
 *
 * Returns:
 *   A function that puts the camera back, for an add that fails; null when nothing moved.
 */
function zoomInForRegionalLayer(
  app: GeoLibreAppAPI,
  dataset: DynamicalDataset,
  minZoom: number,
): (() => void) | null {
  const map = getControlMap(app);
  if (!map) return null;
  const center = map.getCenter();
  const zoom = map.getZoom();
  const bbox = dataset.bbox;
  const inside = !bbox || bboxContains(bbox, center.lng, center.lat);
  if (zoom >= minZoom && inside) return null;
  map.jumpTo({ center: inside ? center : bboxCenter(bbox), zoom: Math.max(zoom, minZoom) });
  return () => map.jumpTo({ center, zoom });
}

/**
 * Hide a regional layer below its minimum zoom, where a view would read more chunks than the
 * budget allows.
 *
 * MapLibre skips a layer's render passes outside its zoom range, and the renderer only fetches from
 * them, so this keeps a zoomed-out view (or a re-slice while zoomed out) from reading anything. The
 * Zarr control has no zoom option and the layer sync leaves control-rendered layers' zoom ranges
 * alone, so the range is set here. The renderer also fetches once while it initializes, gated on
 * its own minimum zoom rather than MapLibre's; that is set too, when the renderer still has the
 * field, for a view zoomed out while the layer's metadata loads.
 */
function applyRegionalZoomRange(app: GeoLibreAppAPI, layerId: string, minZoom: number): void {
  const map = getControlMap(app);
  const layer = useAppStore.getState().layers.find((entry) => entry.id === layerId);
  if (!map || !layer) return;
  // A zoom animation can settle a hair short of a whole level (3.9999 shows as "4.00"), which
  // would leave the layer hidden at the zoom the panel names; the margin widens a view by ~3%.
  const threshold = Math.max(0, minZoom - REGIONAL_ZOOM_TOLERANCE);
  const nativeIds = layer.metadata.nativeLayerIds;
  for (const nativeId of Array.isArray(nativeIds) ? nativeIds : []) {
    if (typeof nativeId !== "string") continue;
    const native = map.getLayer(nativeId) as { implementation?: { minZoom?: unknown } } | undefined;
    if (!native) continue;
    map.setLayerZoomRange(nativeId, threshold, 24);
    const renderer = native.implementation;
    if (renderer && typeof renderer.minZoom === "number") renderer.minZoom = threshold;
  }
  if (layer.source.minZoom !== threshold) {
    useAppStore.getState().updateLayer(layerId, {
      source: { ...layer.source, minZoom: threshold },
    });
  }
}

/** Read a 1-D coordinate array. */
async function readCoordinate(store: ZarrKeyReader, name: string): Promise<Float64Array> {
  const { zarr, root } = await zarrRoot(store);
  const array = await zarr.open.v3(root.resolve(name), { kind: "array" });
  return Float64Array.from((await zarr.get(array)).data as ArrayLike<number>, Number);
}

/** A grid's horizontal coordinates and CRS, read once per repository. */
function readGridCoordinates(
  dataset: DynamicalDataset,
  store: ZarrKeyReader,
): Promise<GridCoordinates> {
  let pending = gridCache.get(dataset.repositoryUrl);
  if (!pending) {
    pending = (async () => {
      const spatial = Object.values(dataset.dimensions).filter((dim) => dim.type === "spatial");
      const xName =
        spatial.find((dim) => dim.axis === "x" || dim.name === "longitude")?.name ?? "longitude";
      const yName =
        spatial.find((dim) => dim.axis === "y" || dim.name === "latitude")?.name ?? "latitude";
      const projected = isProjectedGrid(dataset);
      const [x, y, projection] = await Promise.all([
        readCoordinate(store, xName),
        readCoordinate(store, yName),
        projected ? readProjection(store) : Promise.resolve(null),
      ]);
      if (projected && !projection) throw new Error("The grid's CRS could not be read.");
      return { x: { name: xName, values: x }, y: { name: yName, values: y }, projection };
    })();
    gridCache.set(dataset.repositoryUrl, pending);
    void pending.catch(() => gridCache.delete(dataset.repositoryUrl));
  }
  return pending;
}

/** Open a wind to read arrows from. */
async function readArrowSource(datasetId: string, variable: string): Promise<ArrowSource> {
  const dataset = (await loadCatalog()).find((entry) => entry.id === datasetId);
  const pair = dataset && vectorPairs(dataset).find((entry) => entry.u.name === variable);
  if (!dataset || !pair) {
    throw new LocalizedError(
      "plugin.geolibre-dynamical.arrowsGone",
      "dynamical.org no longer lists the data for these arrows.",
    );
  }
  const store = await openRepository(dataset);
  const [axes, grid, { zarr }] = await Promise.all([
    readSliceAxes(dataset, pair.u, store),
    readGridCoordinates(dataset, store),
    zarrRoot(store),
  ]);
  const root = zarr.root(
    zarr.withByteCaching(store, {
      cache: arrowBytes,
      keyFor: (path, range) => JSON.stringify([dataset.repositoryUrl, path, range]),
    }),
  );
  const arrays = await Promise.all(
    [pair.u, pair.v].map(({ name }) => zarr.open.v3(root.resolve(name), { kind: "array" })),
  );
  const { dimensions, chunks } = pair.u;
  const rows = chunks[dimensions.indexOf(grid.y.name)];
  const columns = chunks[dimensions.indexOf(grid.x.name)];
  const cells = (chunk: number, index: number, size: number) =>
    zarr.slice(index * chunk, Math.min((index + 1) * chunk, size));
  const readBlock = async (steps: Record<string, number>, row: number, column: number) => {
    const at: Record<string, number | ReturnType<typeof cells>> = {
      ...steps,
      [grid.y.name]: cells(rows, row, grid.y.values.length),
      [grid.x.name]: cells(columns, column, grid.x.values.length),
    };
    const selection = dimensions.map((name) => at[name]);
    const [u, v] = await Promise.all(
      arrays.map(async (array) => {
        const { data } = await zarr.get(array, selection);
        // A virtual archive's values decode to twice the size.
        return data instanceof Float32Array ? data : Float32Array.from(data as Float64Array);
      }),
    );
    return { u, v };
  };
  const toGrid = grid.projection ? proj4("EPSG:4326", grid.projection) : null;
  const vectorGrid: VectorGrid = {
    x: grid.x.values,
    y: grid.y.values,
    project:
      toGrid &&
      ((lngLat) => {
        try {
          return toGrid.forward(lngLat);
        } catch {
          // Outside the projection's domain, so outside the grid.
          return [Number.NaN, Number.NaN];
        }
      }),
    alongGrid: !pair.u.standardName?.startsWith("eastward_"),
  };
  return {
    byOrigin: namedByOrigin(pair),
    maxChunks: arrowViewChunks(pair.u),
    field: (slice) => {
      const steps = Object.fromEntries(
        axes.map((axis) => [axis.name, windStep(axis) ?? axis.values.indexOf(slice[axis.name])]),
      );
      if (Object.values(steps).includes(-1)) {
        throw new LocalizedError(
          "plugin.geolibre-dynamical.arrowStepGone",
          "The archive no longer has the step this layer shows. Add the layer again from the Dynamical panel.",
        );
      }
      const key = JSON.stringify([dataset.id, variable, steps]);
      const field =
        arrowFields.get(key) ??
        new VectorField(vectorGrid, { rows, columns }, (row, column) =>
          readBlock(steps, row, column),
        );
      arrowFields.delete(key);
      arrowFields.set(key, field);
      for (const oldest of arrowFields.keys()) {
        if (arrowFields.size <= MAX_ARROW_FIELDS) break;
        arrowFields.delete(oldest);
      }
      return field;
    },
  };
}

/** {@link readArrowSource}, once per wind until the plugin is closed or it fails. */
function openArrowSource(datasetId: string, variable: string): Promise<ArrowSource> {
  const key = JSON.stringify([datasetId, variable]);
  let pending = arrowSources.get(key);
  if (!pending) {
    pending = readArrowSource(datasetId, variable);
    arrowSources.set(key, pending);
    void pending.catch(() => arrowSources.delete(key));
  }
  return pending;
}

/**
 * Keep every layer of wind arrows up to date with the map, whether the plugin is open or not.
 *
 * Args:
 *   app: The host's API.
 *   map: The map to draw moving lines on, if the renderer can.
 *
 * Returns:
 *   A function that stops it.
 */
export function followDynamicalArrows(app: ArcgisViewSource, map?: MapLibreMap | null): () => void {
  return followArrowLayers(openArrowSource, app, map ? movingLines(map) : null);
}

/**
 * The grid cell nearest a longitude/latitude, as an index per horizontal dimension.
 *
 * Returns:
 *   The indices, or null when the point falls outside the grid.
 */
function locateCell(
  grid: GridCoordinates,
  lng: number,
  lat: number,
): Record<string, number> | null {
  let column: number | null;
  let row: number | null;
  if (grid.projection) {
    let x: number;
    let y: number;
    try {
      [x, y] = proj4("EPSG:4326", grid.projection, [lng, lat]) as [number, number];
    } catch {
      // Outside the projection's domain, so outside the grid.
      return null;
    }
    column = nearestIndex(grid.x.values, x);
    row = nearestIndex(grid.y.values, y);
  } else {
    column = nearestLongitudeIndex(grid.x.values, wrapLongitude(lng, grid.x.values));
    row = nearestIndex(grid.y.values, lat);
  }
  return column === null || row === null ? null : { [grid.x.name]: column, [grid.y.name]: row };
}

/** A point's series, read and summarized, with what the chart and CSV need to say about it. */
interface PointSeries {
  steps: SeriesStep[];
  /** The window's first step along the series dimension. */
  start: number;
  dimension: string;
  members: number;
}

/**
 * Read one grid cell of a variable along its series dimension, every ensemble member included,
 * over the window {@link seriesWindow} allows; other dimensions stay at the panel's steps.
 *
 * `arrays` names what to read: the variable itself, or a wind's two components for its speed.
 */
async function readPointSeries(
  dataset: DynamicalDataset,
  variable: DynamicalVariable,
  arrays: string[],
  store: ZarrKeyReader,
  axes: SliceAxis[],
  indices: Record<string, number>,
  cell: Record<string, number>,
): Promise<PointSeries | null> {
  const dimension = seriesDimension(dataset, variable);
  const axis = axes.find((candidate) => candidate.name === dimension);
  if (!dimension || !axis) return null;
  const [start, end] = seriesWindow(
    dataset,
    variable,
    dimension,
    indices[dimension] ?? 0,
    axis.labels.length,
    POINT_SERIES_BUDGET_BYTES / arrays.length,
  );
  const member = memberDimension(dataset, variable);
  const { zarr, root } = await zarrRoot(store);
  const selection = variable.dimensions.map((name) => {
    if (name === dimension) return zarr.slice(start, end);
    if (name === member) return null;
    return cell[name] ?? indices[name] ?? 0;
  });
  const [chunk, second] = await Promise.all(
    arrays.map(async (name) =>
      zarr.get(await zarr.open.v3(root.resolve(name), { kind: "array" }), selection),
    ),
  );
  const data = chunk.data as ArrayLike<number>;
  const across = second?.data as ArrayLike<number> | undefined;
  // What is left of the array's dimensions: the series and, for an ensemble, the members.
  const kept = variable.dimensions.filter((name) => name === dimension || name === member);
  const stepStride = chunk.stride[kept.indexOf(dimension)] ?? 1;
  const memberAxis = member ? kept.indexOf(member) : -1;
  const memberCount = memberAxis >= 0 ? chunk.shape[memberAxis] : 1;
  const memberStride = memberAxis >= 0 ? chunk.stride[memberAxis] : 0;

  // A forecast's steps are lead times after its run; an analysis's are times already.
  const init = axes.find((candidate) => candidate.name === "init_time");
  const runStart = init ? init.values[indices[init.name] ?? 0] : 0;
  const times: number[] = [];
  const values: Float64Array[] = [];
  for (let step = 0; step < end - start; step += 1) {
    const raw = axis.values[start + step];
    times.push(isLeadTimeDimension(dimension) ? runStart + raw * 1000 : raw);
    const row = new Float64Array(memberCount);
    for (let m = 0; m < memberCount; m += 1) {
      const at = step * stepStride + m * memberStride;
      row[m] = across ? Math.hypot(Number(data[at]), Number(across[at])) : Number(data[at]);
    }
    values.push(row);
  }
  return { steps: summarizeSeries(times, values), start, dimension, members: memberCount };
}

/**
 * The map's `styledata`/`sourcedata` listener that puts the point marker back after a basemap
 * change drops it, while a marker is shown. `styledata` can fire before the new style has loaded,
 * so `sourcedata` retries once it has.
 */
let markerHeal: {
  map: { off(type: "styledata" | "sourcedata", listener: () => void): unknown };
  listener: () => void;
} | null = null;

function stopMarkerHeal(): void {
  markerHeal?.map.off("styledata", markerHeal.listener);
  markerHeal?.map.off("sourcedata", markerHeal.listener);
  markerHeal = null;
}

/** Mark the point a series was read at, and keep it marked across style changes. */
function showPointMarker(app: GeoLibreAppAPI, lng: number, lat: number): void {
  const map = getControlMap(app);
  if (!map) return;
  stopMarkerHeal();
  const listener = () => {
    if (map.isStyleLoaded() && !map.getSource(POINT_SOURCE_ID)) addPointMarker(map, lng, lat);
  };
  map.on("styledata", listener);
  map.on("sourcedata", listener);
  markerHeal = { map, listener };
  // A style still loading would refuse the source; the listener adds it once the style is ready.
  if (map.isStyleLoaded()) addPointMarker(map, lng, lat);
}

function addPointMarker(
  map: NonNullable<ReturnType<typeof getControlMap>>,
  lng: number,
  lat: number,
) {
  const data = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: {},
        geometry: { type: "Point" as const, coordinates: [lng, lat] },
      },
    ],
  };
  const source = map.getSource(POINT_SOURCE_ID) as
    | { setData?: (data: unknown) => void }
    | undefined;
  if (source?.setData) {
    source.setData(data);
    return;
  }
  map.addSource(POINT_SOURCE_ID, { type: "geojson", data });
  map.addLayer({
    id: POINT_LAYER_ID,
    type: "circle",
    source: POINT_SOURCE_ID,
    paint: {
      "circle-radius": 6,
      "circle-color": "#ffffff",
      "circle-stroke-color": "#111827",
      "circle-stroke-width": 2,
    },
  });
}

function removePointMarker(app: GeoLibreAppAPI | null): void {
  stopMarkerHeal();
  const map = getControlMap(app);
  if (!map) return;
  if (map.getLayer(POINT_LAYER_ID)) map.removeLayer(POINT_LAYER_ID);
  if (map.getSource(POINT_SOURCE_ID)) map.removeSource(POINT_SOURCE_ID);
}

/**
 * The regional layers this panel added, by layer id, so a resize can recompute their minimum
 * zoom: the budget is per view, and a larger map at the same zoom holds more chunks.
 */
const regionalLayers = new Map<
  string,
  { dataset: DynamicalDataset; variable: DynamicalVariable }
>();
/** The map the resize listener is on, and the listener, while any regional layer exists. */
let resizeWatch: {
  map: { off(type: "resize", listener: () => void): unknown };
  listener: () => void;
} | null = null;

function stopResizeWatch(): void {
  resizeWatch?.map.off("resize", resizeWatch.listener);
  resizeWatch = null;
}

/** Re-apply every live regional layer's minimum zoom for the map's current size. */
function refreshRegionalZoomRanges(app: GeoLibreAppAPI): void {
  const layers = useAppStore.getState().layers;
  for (const [layerId, entry] of regionalLayers) {
    if (!layers.some((layer) => layer.id === layerId)) {
      regionalLayers.delete(layerId);
      continue;
    }
    applyRegionalZoomRange(
      app,
      layerId,
      regionalMinZoom(entry.dataset, entry.variable, viewportSize(app)),
    );
  }
  if (!regionalLayers.size) stopResizeWatch();
}

/** Track a regional layer, listening for map resizes while any exists. */
function watchRegionalLayer(
  app: GeoLibreAppAPI,
  layerId: string,
  dataset: DynamicalDataset,
  variable: DynamicalVariable,
): void {
  regionalLayers.set(layerId, { dataset, variable });
  const map = getControlMap(app);
  if (!map || resizeWatch?.map === map) return;
  stopResizeWatch();
  const listener = () => refreshRegionalZoomRanges(app);
  map.on("resize", listener);
  resizeWatch = { map, listener };
}

/**
 * Re-slices run one after another, so an older one cannot land last. Module-wide, so a panel
 * rebuilt for a language change queues behind the one it replaced.
 */
let sliceChain: Promise<void> = Promise.resolve();

function buildPanel(container: HTMLElement): () => void {
  container.replaceChildren();
  container.style.cssText = CSS.panel;
  let disposed = false;
  // The other renderers host no custom layer for the lines.
  // engine-audit-allow: getMap-mapbox
  const lineMap = appRef?.getMap?.() ?? null;
  let catalog: DynamicalDataset[] = [];
  let axes: SliceAxis[] = [];
  let axesRequest = 0;
  let busy = false;
  /** Whether `axes` belongs to the chosen variable; Add waits for it. */
  let axesReady = false;
  let sliceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the status line holds a re-slice failure, which the next success clears. */
  let sliceErrorShown = false;

  const statusBox = element("div");
  const setStatus = (message: string | null, error = false): void => {
    if (disposed) return;
    if (!message) {
      statusBox.style.display = "none";
      return;
    }
    statusBox.style.cssText = error ? CSS.statusError : CSS.status;
    statusBox.textContent = message;
  };
  setStatus(null);

  // --- About ----------------------------------------------------------------
  const about = element("details", CSS.info);
  about.open = state.aboutOpen;
  about.addEventListener("toggle", () => {
    state.aboutOpen = about.open;
  });
  const aboutLinks = element("div", CSS.links);
  aboutLinks.append(
    link("dynamical.org", DYNAMICAL_HOME_URL),
    link(tr("catalogLink", "Data catalog"), DYNAMICAL_CATALOG_PAGE_URL),
  );
  about.append(
    element("summary", CSS.infoSummary, tr("aboutSummary", "About dynamical.org")),
    element(
      "p",
      CSS.infoText,
      tr(
        "aboutText",
        "dynamical.org publishes weather forecasts and analyses from NOAA, ECMWF, DWD, ECCC and NASA as free, cloud-optimized Icechunk (Zarr) archives, updated as each model run lands.",
      ),
    ),
    element(
      "p",
      CSS.infoText,
      tr(
        "aboutAccess",
        "GeoLibre reads the archives straight from their cloud storage, one map slice at a time, and decodes the low-latency virtual datasets from the producers' original GRIB2 files. Analyses and ensembles store a long time series in every chunk, so they draw a region at a time, once the map is zoomed in.",
      ),
    ),
    aboutLinks,
  );

  // --- Controls -------------------------------------------------------------
  const datasetSelect = element("select", CSS.input);
  const datasetInfo = element("div", CSS.info);
  datasetInfo.style.display = "none";
  const variableSelect = element("select", CSS.input);
  const variableLabel = labelled(tr("variable", "Variable"), variableSelect);
  const slidersBox = element("div", "display:flex;flex-direction:column;gap:8px;");
  const validLine = element("div", CSS.hint);
  const regionalLine = element("p", CSS.hint);
  const globeLine = element("p", CSS.hint);
  globeLine.style.display = "none";

  const colormapSelect = element("select", CSS.input);
  for (const ramp of VECTOR_COLOR_RAMPS) {
    const option = element("option", undefined, ramp.label);
    option.value = ramp.value;
    colormapSelect.append(option);
  }
  const minInput = element("input", CSS.input);
  const maxInput = element("input", CSS.input);
  for (const input of [minInput, maxInput]) {
    input.type = "number";
    input.step = "any";
    input.placeholder = tr("auto", "Auto");
  }
  const rangeRow = element("div", CSS.row);
  rangeRow.append(labelled(tr("min", "Min"), minInput), labelled(tr("max", "Max"), maxInput));
  const styleBox = element("div", "display:flex;flex-direction:column;gap:8px;");
  styleBox.append(labelled(tr("colormap", "Colormap"), colormapSelect), rangeRow);

  const motionSelect = element("select", CSS.input);
  for (const [value, text] of [
    ["arrows", tr("drawArrows", "Arrows")],
    ["lines", tr("drawLines", "Moving lines")],
  ]) {
    const option = element("option", undefined, text);
    option.value = value;
    motionSelect.append(option);
  }
  const stillLine = element("p", CSS.hint);
  const motionBox = element("div", "display:flex;flex-direction:column;gap:8px;");
  motionBox.append(labelled(tr("drawAs", "Draw as"), motionSelect), stillLine);

  const addButton = element("button", CSS.primary, tr("addToMap", "Add to map"));
  addButton.type = "button";
  const attribution = element("p", CSS.attribution);

  const editor = element("div", "display:flex;flex-direction:column;gap:10px;");
  editor.append(
    variableLabel,
    slidersBox,
    validLine,
    styleBox,
    motionBox,
    regionalLine,
    globeLine,
    addButton,
    attribution,
  );
  editor.style.display = "none";

  // --- Point time series ----------------------------------------------------
  const seriesBox = element("div", CSS.info);
  seriesBox.style.display = "none";
  const seriesHint = element("p", CSS.infoText);
  const pickButton = element("button", CSS.secondary, tr("pickPoint", "Pick a point on the map"));
  pickButton.type = "button";
  const seriesStatus = element("p", CSS.infoText);
  const seriesHeading = element("div", "font-weight:600;font-size:12px;");
  const seriesSubtitle = element("div", `${CSS.hint}font-size:11px;`);
  const chartBox = element("div");
  const seriesFooter = element("div", CSS.links);
  const csvButton = element("button", CSS.textButton, tr("downloadCsv", "Download CSV"));
  csvButton.type = "button";
  seriesFooter.append(
    element(
      "span",
      CSS.hint,
      tr("seriesPickHint", "Click the chart to show that step on the map."),
    ),
    csvButton,
  );
  const tableDetails = element("details");
  tableDetails.append(element("summary", CSS.infoSummary, tr("showValues", "Show values")));
  const seriesResult = element("div", "display:flex;flex-direction:column;gap:6px;");
  seriesResult.append(seriesHeading, seriesSubtitle, chartBox, seriesFooter, tableDetails);
  seriesResult.style.display = "none";
  seriesBox.append(
    element("div", CSS.infoSummary, tr("seriesTitle", "Time series at a point")),
    seriesHint,
    pickButton,
    seriesStatus,
    seriesResult,
  );

  container.append(
    element(
      "p",
      CSS.hint,
      tr(
        "hint",
        "Add weather forecasts and analyses from dynamical.org's open data catalog. Pick a dataset, a variable and a forecast run, then step through the lead times.",
      ),
    ),
    about,
    labelled(tr("dataset", "Dataset"), datasetSelect),
    datasetInfo,
    editor,
    seriesBox,
    statusBox,
  );

  const currentDataset = (): DynamicalDataset | undefined =>
    catalog.find((dataset) => dataset.id === state.datasetId);
  const currentVariable = (): DynamicalVariable | undefined => {
    const dataset = currentDataset();
    return dataset && listedVariable(dataset, state.drawing, state.variable);
  };

  /** Whether the 3D globe is the primary map. */
  // eslint-disable-next-line local/no-renderer-kind-checks -- the limit is zarr-cesium's grid support (EPSG:4326/3857 on -180..180, no minimum zoom), a property of that one library rather than an engine capability, and `datasetGlobeUnsupported` is the single place it is spelled out; a capability flag would only restate it.
  const onGlobe = (): boolean => useAppStore.getState().primaryRenderer === "cesium";

  /**
   * Why the dataset cannot be added to the 3D globe that is drawing now, or null when it can (or
   * the map is 2D). The globe still reads point series from it: only the layer is refused.
   */
  const globeBlock = (dataset: DynamicalDataset | undefined, drawing: Drawing): string | null => {
    if (!dataset || !onGlobe()) return null;
    if (drawing === "arrows")
      return tr(
        "globeArrows",
        "The 3D globe cannot draw arrows. Switch to a 2D map to add them; point time series still work here.",
      );
    const reason = datasetGlobeUnsupported(dataset);
    if (reason === "projected")
      return tr(
        "globeProjected",
        "The 3D globe cannot place this dataset's projected grid. Switch to a 2D map to add it as a layer; point time series still work here.",
      );
    if (reason === "wrapped")
      return tr(
        "globeWrapped",
        "The 3D globe cannot draw this dataset's 0 to 360 degree longitudes. Switch to a 2D map to add it as a layer; point time series still work here.",
      );
    if (reason === "regional")
      return tr(
        "globeRegional",
        "This dataset draws a region at a time, which the 3D globe cannot limit. Switch to a 2D map to add it as a layer; point time series still work here.",
      );
    return null;
  };

  /** Show or clear the globe notice, and keep Add off while it applies. */
  const renderGlobeBlock = (): void => {
    const reason = globeBlock(currentDataset(), state.drawing);
    globeLine.textContent = reason ?? "";
    globeLine.style.display = reason ? "" : "none";
    // The regional hint describes a zoom gate the globe does not have.
    if (reason) regionalLine.style.display = "none";
    addButton.disabled = Boolean(reason) || busy || !axesReady;
    // The button has no disabled look of its own, and this refusal lasts.
    addButton.style.opacity = reason ? "0.5" : "";
    addButton.style.cursor = reason ? "not-allowed" : "pointer";
  };

  const unsupportedReason = (dataset: DynamicalDataset): string | null =>
    datasetMapSupport(dataset) === "time-series"
      ? tr("unsupportedTimeSeries", "time-series layout, too large to map")
      : null;

  /** The chosen variable's minimum zoom, or 0 when it draws at any zoom. */
  const currentMinZoom = (): number => {
    const dataset = currentDataset();
    const variable = currentVariable();
    if (!appRef || !dataset || !variable) return 0;
    if (state.drawing === "arrows") return arrowMinZoom(dataset, variable, viewportSize(appRef));
    if (!needsRegionalView(dataset, variable)) return 0;
    return regionalMinZoom(dataset, variable, viewportSize(appRef));
  };

  const renderRegionalHint = (): void => {
    const minZoom = currentMinZoom();
    regionalLine.style.display = minZoom > 0 ? "" : "none";
    regionalLine.textContent =
      minZoom > 0
        ? tr(
            "regionalHint",
            "This dataset stores a long time series in every chunk, so it draws a region at a time: from zoom {{zoom}} in. Adding it zooms the map in if needed.",
            { zoom: minZoom },
          )
        : "";
  };

  const renderDatasets = (): void => {
    const placeholder = element(
      "option",
      undefined,
      catalog.length
        ? tr("chooseDataset", "Choose a dataset…")
        : tr("loading", "Loading the catalog…"),
    );
    placeholder.value = "";
    datasetSelect.replaceChildren(placeholder);
    const supported = element("optgroup");
    supported.label = tr("groupSupported", "Map-ready");
    const regional = element("optgroup");
    regional.label = tr("groupRegional", "Regional: draws when zoomed in");
    const unsupported = element("optgroup");
    unsupported.label = tr("groupUnsupported", "Not available in the browser");
    for (const dataset of catalog) {
      const reason = unsupportedReason(dataset);
      const option = element(
        "option",
        undefined,
        reason ? `${dataset.title} (${reason})` : dataset.title,
      );
      option.value = dataset.id;
      option.disabled = Boolean(reason);
      if (reason) unsupported.append(option);
      else if (datasetMapSupport(dataset) === "regional") regional.append(option);
      else supported.append(option);
    }
    if (supported.children.length) datasetSelect.append(supported);
    if (regional.children.length) datasetSelect.append(regional);
    if (unsupported.children.length) datasetSelect.append(unsupported);
    const dataset = currentDataset();
    datasetSelect.value = dataset && !unsupportedReason(dataset) ? dataset.id : "";
  };

  const renderDatasetInfo = (dataset: DynamicalDataset | undefined): void => {
    datasetInfo.replaceChildren();
    if (!dataset) {
      datasetInfo.style.display = "none";
      return;
    }
    datasetInfo.style.cssText = CSS.info;
    if (dataset.summary || dataset.description) {
      // The summaries are Markdown; only their `code` spans would show as such in plain text.
      const summary = (dataset.summary || dataset.description).replace(/`([^`]*)`/g, "$1");
      datasetInfo.append(element("p", CSS.infoText, summary));
    }
    const facts = element("ul", CSS.facts);
    for (const fact of [
      [dataset.spatialDomain, dataset.spatialResolution].filter(Boolean).join(" · "),
      dataset.timeDomain,
      dataset.forecastDomain,
    ]) {
      if (fact) facts.append(element("li", undefined, fact));
    }
    if (facts.children.length) datasetInfo.append(facts);
    const links = element("div", CSS.links);
    links.append(link(tr("docs", "Documentation"), dataset.docsUrl));
    if (dataset.bbox) {
      const bbox = dataset.bbox;
      const zoom = element("a", CSS.link, tr("zoom", "Zoom to extent"));
      zoom.href = "#";
      zoom.addEventListener("click", (event) => {
        event.preventDefault();
        appRef?.fitBounds?.(bbox);
      });
      links.append(zoom);
    }
    datasetInfo.append(links);
  };

  const variableOption = (value: string, text: string, comment?: string): HTMLOptionElement => {
    const option = element("option", undefined, text);
    option.value = value;
    if (comment) option.title = comment;
    return option;
  };

  const renderVariables = (dataset: DynamicalDataset): void => {
    const colors = dataset.variables.map(({ name, longName, unit, comment }) =>
      variableOption(name, unit ? `${longName} (${unit})` : longName, comment),
    );
    const pairs = vectorPairs(dataset);
    const arrows = pairs.map((pair) =>
      variableOption(ARROWS_OPTION + pair.u.name, vectorName(pair, pairs), pair.u.comment),
    );
    if (arrows.length) {
      const arrowGroup = element("optgroup");
      arrowGroup.label = tr("groupArrows", "As arrows or moving lines");
      arrowGroup.append(...arrows);
      const colorGroup = element("optgroup");
      colorGroup.label = tr("groupColors", "As colors");
      colorGroup.append(...colors);
      variableSelect.replaceChildren(arrowGroup, colorGroup);
    } else {
      variableSelect.replaceChildren(...colors);
    }
    if (!listedVariable(dataset, state.drawing, state.variable)) {
      state.drawing = "colors";
      state.variable =
        dataset.variables.find((variable) => variable.name === "temperature_2m")?.name ??
        dataset.variables[0]?.name ??
        null;
    }
    const prefix = state.drawing === "arrows" ? ARROWS_OPTION : "";
    variableSelect.value = state.variable === null ? "" : prefix + state.variable;
  };

  /** Fill the colormap and range from the variable's defaults. */
  const applyStyleDefaults = (variable: DynamicalVariable): void => {
    const style = defaultVariableStyle(variable);
    state.colormap = style.colormap;
    state.min = style.clim ? String(style.clim[0]) : "";
    state.max = style.clim ? String(style.clim[1]) : "";
    state.sampledRangeKey = { min: null, max: null };
    renderStyle();
  };

  const stillText = (reason: StillReason): string => {
    switch (reason) {
      case "renderer":
        return tr(
          "stillRenderer",
          "Only the MapLibre renderer draws moving lines. This one shows arrows instead.",
        );
      case "motion":
        return tr(
          "stillMotion",
          "Your system asks for less motion, so the map shows arrows instead.",
        );
      case "terrain":
        return tr("stillTerrain", "While 3D terrain is on, the map shows arrows instead.");
      case "crs":
        return tr("stillCrs", "In this map projection, the map shows arrows instead.");
    }
  };

  /** Offer moving lines for a wind, and say what keeps them from moving on this map. */
  const renderMotion = (): void => {
    // The globe draws no arrows either, and has its own notice.
    motionBox.style.display = state.drawing === "arrows" && !onGlobe() ? "flex" : "none";
    motionSelect.value = state.moving ? "lines" : "arrows";
    const reason = state.moving ? stillReason(lineMap) : null;
    stillLine.textContent = reason && stillText(reason);
    stillLine.style.display = reason ? "" : "none";
  };

  const renderStyle = (): void => {
    renderMotion();
    styleBox.style.display = state.drawing === "arrows" ? "none" : "flex";
    colormapSelect.value = state.colormap ?? "viridis";
    minInput.value = state.min;
    maxInput.value = state.max;
  };

  const renderValidTime = (): void => {
    const valid = validTime(axes, state.indices);
    validLine.textContent =
      valid === null ? "" : tr("validTime", "Valid {{time}}", { time: formatUtc(valid) });
    validLine.style.display = valid === null ? "none" : "";
  };

  const axisTitle = (name: string): string => {
    if (name === "init_time") return tr("axisInit", "Forecast run");
    if (isLeadTimeDimension(name)) return tr("axisLead", "Lead time");
    if (name === "time") return tr("axisTime", "Time");
    if (name === "ensemble_member") return tr("axisMember", "Ensemble member");
    // The archive's own word, like the variables' names: `pressure_level`, `statistic`.
    const words = name.replaceAll("_", " ");
    return words.charAt(0).toUpperCase() + words.slice(1);
  };

  const renderSliders = (): void => {
    slidersBox.replaceChildren();
    for (const axis of slidingAxes(axes, state.drawing)) {
      const title = axisTitle(axis.name);
      const last = Math.max(0, axis.labels.length - 1);
      const wrap = element("div", CSS.slider);
      const head = element("div", CSS.sliderHead);
      const value = element("span", CSS.sliderValue);
      // Named hook for panel tests so they do not depend on sibling DOM layout.
      value.setAttribute("data-axis-value", title);
      head.append(element("span", undefined, title), value);
      const range = element("input", CSS.range);
      range.type = "range";
      range.min = "0";
      range.max = String(last);
      range.step = "1";
      range.setAttribute("aria-label", title);
      // A long archive packs many steps into each pixel of the slider, so the buttons step one at
      // a time and a timestamp axis also takes a day and a run.
      const stepButton = (text: string, label: string, delta: number): HTMLButtonElement => {
        const button = element("button", CSS.stepButton, text);
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label);
        button.addEventListener("click", () => select((state.indices[axis.name] ?? 0) + delta));
        return button;
      };
      const previous = stepButton(
        "‹",
        tr("stepPrevious", "Previous {{axis}}", { axis: title }),
        -1,
      );
      const next = stepButton("›", tr("stepNext", "Next {{axis}}", { axis: title }), 1);
      const row = element("div", CSS.sliderRow);
      row.append(previous, range, next);
      wrap.append(head, row);

      let dateInput: HTMLInputElement | null = null;
      let runSelect: HTMLSelectElement | null = null;
      /** Each step's UTC day, read once: the slider re-syncs on every drag event. */
      let dayKeys: string[] = [];
      /** The day the run select lists, so it is rebuilt only when the day changes. */
      let shownDay: string | null = null;
      if (axis.temporal && axis.labels.length > 1) {
        dateInput = element("input", CSS.pickerInput);
        dateInput.type = "date";
        dayKeys = axis.values.map(utcDateKey);
        // A loop, not a spread: an hourly analysis holds more steps than a call takes arguments.
        const finite = axis.values.filter(Number.isFinite);
        dateInput.min = utcDateKey(finite.reduce((low, value) => Math.min(low, value), Infinity));
        dateInput.max = utcDateKey(
          finite.reduce((high, value) => Math.max(high, value), -Infinity),
        );
        dateInput.setAttribute(
          "aria-label",
          tr("pickDate", "{{axis}} date (UTC)", { axis: title }),
        );
        dateInput.addEventListener("change", () => {
          const index = stepForUtcDate(
            axis.values,
            dateInput!.value,
            state.indices[axis.name] ?? 0,
          );
          if (index >= 0) select(index);
          else sync();
        });
        runSelect = element("select", CSS.pickerInput);
        runSelect.setAttribute("aria-label", tr("pickRun", "{{axis}} time (UTC)", { axis: title }));
        runSelect.addEventListener("change", () => select(Number(runSelect!.value)));
        const picker = element("div", CSS.pickerRow);
        picker.append(dateInput, runSelect);
        wrap.append(picker);
      }

      /** Show the chosen step in every control of this axis. */
      const sync = (): void => {
        const index = state.indices[axis.name] ?? 0;
        range.value = String(index);
        value.textContent = axis.labels[index] ?? "";
        range.disabled = axis.labels.length < 2;
        previous.disabled = range.disabled || index <= 0;
        next.disabled = range.disabled || index >= last;
        if (dateInput && runSelect) {
          const day = dayKeys[index] ?? "";
          dateInput.value = day;
          if (day !== shownDay) {
            shownDay = day;
            const steps: number[] = [];
            if (day) dayKeys.forEach((key, step) => key === day && steps.push(step));
            runSelect.replaceChildren(
              ...steps.map((step) => {
                const option = element("option", undefined, formatUtcTimeOfDay(axis.values[step]));
                option.value = String(step);
                return option;
              }),
            );
          }
          runSelect.value = String(index);
        }
      };
      const select = (index: number): void => {
        const clamped = Math.min(last, Math.max(0, Math.round(index)));
        const changed = clamped !== (state.indices[axis.name] ?? 0);
        state.indices[axis.name] = clamped;
        sync();
        if (!changed) return;
        renderValidTime();
        scheduleLiveSlice();
        refreshSeries(axis.name);
      };
      range.addEventListener("input", () => select(Number(range.value)));
      sync();
      slidersBox.append(wrap);
    }
    renderValidTime();
  };

  /** Read the chosen variable's slice axes, then lay out the sliders. */
  const loadAxes = async (): Promise<void> => {
    const dataset = currentDataset();
    const variable = currentVariable();
    if (!dataset || !variable) return;
    const request = ++axesRequest;
    axes = [];
    axesReady = false;
    seriesBox.style.display = "none";
    slidersBox.replaceChildren(
      element("div", CSS.hint, tr("readingAxes", "Reading the time axes…")),
    );
    addButton.disabled = true;
    try {
      const store = await openRepository(dataset);
      const read = await readSliceAxes(dataset, variable, store);
      if (disposed || request !== axesRequest) return;
      axes = read;
      const indices: Record<string, number> = {};
      for (const axis of axes) {
        const remembered = state.indices[axis.name];
        indices[axis.name] =
          (state.drawing === "arrows" ? windStep(axis) : null) ??
          (remembered !== undefined && remembered < axis.labels.length
            ? remembered
            : defaultSliceIndex(dataset, axis.name, axis.labels.length));
      }
      state.indices = indices;
      axesReady = true;
      renderSliders();
      addButton.disabled = busy;
      renderGlobeBlock();
      renderSeriesHint();
      // A picked point carries over to the new variable or dataset.
      if (state.point) void readSeries();
      else clearSeries();
    } catch (error) {
      if (disposed || request !== axesRequest) return;
      slidersBox.replaceChildren();
      setStatus(errorMessage(error), true);
    }
  };

  const chooseDataset = (id: string): void => {
    const changed = id !== state.datasetId;
    state.datasetId = id || null;
    const dataset = currentDataset();
    renderDatasetInfo(dataset);
    if (!dataset) {
      editor.style.display = "none";
      seriesBox.style.display = "none";
      return;
    }
    if (changed) state.indices = {};
    // Back to its flex column: an empty display would make it a block and drop the gaps.
    editor.style.display = "flex";
    attribution.textContent = [
      dataset.attribution,
      dataset.license ? tr("license", "License: {{license}}", { license: dataset.license }) : "",
    ]
      .filter(Boolean)
      .join(" ");
    const previousVariable = state.variable;
    renderVariables(dataset);
    renderRegionalHint();
    renderGlobeBlock();
    const variable = currentVariable();
    if (variable && (changed || previousVariable !== state.variable || !state.colormap)) {
      applyStyleDefaults(variable);
    } else {
      renderStyle();
    }
    setStatus(null);
    void loadAxes();
  };

  /** Re-slice the live layers once the slider settles. */
  const scheduleLiveSlice = (): void => {
    if (sliceTimer) clearTimeout(sliceTimer);
    sliceTimer = setTimeout(() => {
      sliceTimer = null;
      sliceChain = sliceChain.then(applyLiveSlice).catch((error: unknown) => {
        sliceErrorShown = true;
        setStatus(
          tr("resliceFailed", "Could not show that slice: {{message}}", {
            message: errorMessage(error),
          }),
          true,
        );
      });
    }, SLICE_DEBOUNCE_MS);
  };

  const applyLiveSlice = async (): Promise<void> => {
    if (disposed) return;
    const { drawing } = state;
    const live = state.live[drawing];
    const dataset = currentDataset();
    if (!liveLayerExists(live) || !dataset || live.datasetId !== dataset.id) return;
    if (live.variable !== state.variable || !axesReady) return;
    const activeAxes = slidingAxes(axes, drawing);
    const steps = stepsOf(activeAxes, state.indices);
    const values = valuesOf(activeAxes, state.indices);
    if (!(await reslice(dataset, drawing, live, steps)) || disposed) return;
    // The slice now shown is fine, whatever an earlier one reported.
    if (sliceErrorShown) {
      sliceErrorShown = false;
      setStatus(null);
    }
    // Arrows and the colors below them stay together: one follows the other's sliders as long as
    // both showed the same coordinate values on their shared dimensions.
    const otherDrawing = drawing === "colors" ? "arrows" : "colors";
    const other = state.live[otherDrawing];
    if (!liveLayerExists(other) || other.datasetId !== dataset.id) return;
    const shared = Object.keys(other.values).filter((name) => name in live.values);
    if (shared.some((name) => other.values[name] !== live.values[name])) return;
    if (shared.every((name) => values[name] === live.values[name])) return;
    const otherVariable = listedVariable(dataset, otherDrawing, other.variable);
    if (!otherVariable) return;
    const otherAxes = await readSliceAxes(dataset, otherVariable, await openRepository(dataset));
    if (disposed || state.live[otherDrawing]?.id !== other.id) return;
    const together: Record<string, number> = {};
    for (const name of shared) {
      if (values[name] === live.values[name]) continue;
      const axis = otherAxes.find((entry) => entry.name === name);
      const index = axis ? axis.values.indexOf(values[name]) : -1;
      if (index >= 0) together[name] = index;
    }
    if (!Object.keys(together).length) return;
    await reslice(dataset, otherDrawing, other, { ...other.steps, ...together });
  };

  /**
   * Show other steps in a layer this panel added, and say so in its name.
   *
   * Returns:
   *   False when the layer does not show them.
   */
  const reslice = async (
    dataset: DynamicalDataset,
    drawing: Drawing,
    live: LiveLayer,
    steps: Record<string, number>,
  ): Promise<boolean> => {
    const variable = listedVariable(dataset, drawing, live.variable);
    if (!variable) return false;
    const sliceAxes = await readSliceAxes(dataset, variable, await openRepository(dataset));
    const indices = Object.fromEntries(
      sliceAxes.map((axis) => [axis.name, steps[axis.name] ?? windStep(axis) ?? 0]),
    );
    if (drawing === "colors") {
      const applied = await setZarrLayerSelector(live.id, selectorFor(sliceAxes, indices));
      if (!applied) return false;
    }
    if (disposed) return false;
    const { layers, updateLayer } = useAppStore.getState();
    const layer = layers.find((entry) => entry.id === live.id);
    // The current record, not the one read before the await: a name the user typed meanwhile wins.
    const current = state.live[drawing];
    if (!layer || current?.id !== live.id) return false;
    const patch: Partial<GeoLibreLayer> = {};
    const name = layerName(dataset, variable, sliceAxes, indices);
    if (layer.name === current.name && layer.name !== name) patch.name = name;
    // `followArrowLayers` reads the arrows of the new steps, wherever the map is by then.
    const info = arrowLayerInfo(layer);
    const slice = arrowSlice(sliceAxes, indices);
    if (info && !sameSlice(info.slice, slice)) {
      patch.metadata = { ...layer.metadata, dynamicalArrows: { ...info, slice } };
    }
    // A slider moved and moved back leaves nothing to undo.
    if (Object.keys(patch).length) updateLayer(live.id, patch);
    const values = valuesOf(slidingAxes(sliceAxes, drawing), indices);
    state.live[drawing] = { ...current, steps, values, name: patch.name ?? current.name };
    return true;
  };

  /** Draw the wind this panel added last the way that is chosen now. */
  const applyMotion = (): void => {
    const live = state.live.arrows;
    if (live?.datasetId !== state.datasetId || live?.variable !== state.variable) return;
    const { layers, updateLayer } = useAppStore.getState();
    const layer = layers.find((entry) => entry.id === live?.id);
    const info = layer && arrowLayerInfo(layer);
    if (info) updateLayer(layer.id, drawWindAs(layer, info, state.moving));
  };

  const layerName = (
    dataset: DynamicalDataset,
    variable: DynamicalVariable,
    sliceAxes: SliceAxis[],
    indices: Record<string, number>,
  ): string =>
    [dataset.title, variable.longName, sliceLabel(sliceAxes, indices)].filter(Boolean).join(" · ");

  const parseBound = (raw: string): number | null => {
    if (raw.trim() === "") return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const sliceRangeKey = (
    datasetId: string,
    variableName: string,
    sliceAxes: SliceAxis[],
    indices: Record<string, number>,
  ): string =>
    JSON.stringify([
      datasetId,
      variableName,
      sliceAxes.map((axis) => [axis.name, indices[axis.name] ?? 0]),
    ]);

  /** Say that a layer was added, and how it draws. */
  const showAdded = (name: string, minZoom: number, sliders: number): void =>
    setStatus(
      minZoom > 0
        ? tr(
            "addedRegional",
            "Added {{name}}. It draws from zoom {{zoom}} in and hides when zoomed out further; each new region takes a few seconds.",
            { name, zoom: minZoom },
          )
        : sliders
          ? tr(
              "addedLive",
              "Added {{name}}. Move the sliders to re-slice it; the first view of a region can take a few seconds.",
              { name },
            )
          : tr("added", "Added {{name}}.", { name }),
    );

  /** Add a wind as a layer of arrows, with those of the current view in it. */
  const addArrows = async (
    app: GeoLibreAppAPI,
    dataset: DynamicalDataset,
    wind: DynamicalVariable,
    sliceAxes: SliceAxis[],
    indices: Record<string, number>,
  ): Promise<void> => {
    const projectGeneration = useAppStore.getState().projectGeneration;
    const sameProject = () =>
      appRef === app && useAppStore.getState().projectGeneration === projectGeneration;
    const canDraw = () => sameProject() && !globeBlock(dataset, "arrows");
    const source = await openArrowSource(dataset.id, wind.name);
    if (!canDraw()) {
      if (!disposed) setStatus(null);
      return;
    }
    const minZoom = arrowMinZoom(dataset, wind, viewportSize(app));
    const restoreCamera = zoomInForRegionalLayer(app, dataset, minZoom);
    try {
      setStatus(tr("adding", "Adding {{name}}…", { name: wind.longName }));
      const slice = arrowSlice(sliceAxes, indices);
      // Where the jump went: the maps that draw arrows here report it before `jumpTo` returns.
      const view = currentArrowView(useAppStore.getState(), app);
      const read = view && (await readArrows(source, slice, view, canDraw));
      if (!canDraw()) {
        if (!disposed) setStatus(null);
        return;
      }
      if (!read?.arrows.features.length) {
        throw new Error(
          tr(
            "noArrows",
            "The dataset has no data in this view. Move the map to where it has some, then try again.",
          ),
        );
      }
      const name = layerName(dataset, wind, sliceAxes, indices);
      const store = useAppStore.getState();
      const id = store.addGeoJsonLayer(name, read.arrows, undefined, null, {
        style: {
          ...arrowLayerStyle(arrowScale(read.arrows), source.byOrigin, state.moving),
          minZoom: Math.max(0, minZoom - REGIONAL_ZOOM_TOLERANCE),
        },
        metadata: {
          dynamicalArrows: {
            dataset: dataset.id,
            variable: wind.name,
            slice,
            ...(state.moving ? { moving: true } : {}),
            drawn: { slice, grid: read.grid },
          },
          // The layer holds one view of its dataset.
          viewportLoading: true,
          ...(dataset.bbox ? { bounds: dataset.bbox } : {}),
          [DATASET_METADATA_KEY]: dataset.id,
          attribution: dataset.attribution,
          ...(dataset.license ? { license: dataset.license } : {}),
        },
      });
      store.updateLayer(id, {
        // The next view would replace what was edited.
        capabilities: { create: false, update: false, delete: false },
        // An arrow's id is its place in a grid, which says nothing.
        popup: { showFeatureId: false },
      });
      const arrowAxes = slidingAxes(sliceAxes, "arrows");
      const steps = stepsOf(arrowAxes, indices);
      const values = valuesOf(arrowAxes, indices);
      state.live.arrows = { id, datasetId: dataset.id, variable: wind.name, name, steps, values };
      showAdded(wind.longName, minZoom, Object.keys(steps).length);
    } catch (error) {
      if (!canDraw()) {
        if (!disposed) setStatus(null);
        return;
      }
      restoreCamera?.();
      throw error;
    }
  };

  const addLayer = async (): Promise<void> => {
    const app = appRef;
    const dataset = currentDataset();
    const variable = currentVariable();
    const { drawing } = state;
    if (!app || !dataset || !variable || busy || !axesReady) return;
    if (globeBlock(dataset, drawing)) {
      renderGlobeBlock();
      return;
    }
    busy = true;
    addButton.disabled = true;
    // The slice as it was clicked: changing the selection mid-add reloads the shared axes.
    const sliceAxes = axes;
    const indices = { ...state.indices };
    const stillChosen = () => state.datasetId === dataset.id && state.variable === variable.name;
    let restoreCamera: (() => void) | null = null;
    try {
      setStatus(tr("opening", "Opening {{name}}…", { name: dataset.title }));
      if (drawing === "arrows") {
        await addArrows(app, dataset, variable, sliceAxes, indices);
        return;
      }
      const store = await openRepository(dataset);
      const style = defaultVariableStyle(variable);
      const rangeKey = sliceRangeKey(dataset.id, variable.name, sliceAxes, indices);
      const staleMin = state.sampledRangeKey.min !== null && state.sampledRangeKey.min !== rangeKey;
      const staleMax = state.sampledRangeKey.max !== null && state.sampledRangeKey.max !== rangeKey;
      const effectiveMin = staleMin ? null : parseBound(state.min);
      const effectiveMax = staleMax ? null : parseBound(state.max);
      let clim: [number, number] | null =
        effectiveMin !== null && effectiveMax !== null && effectiveMax > effectiveMin
          ? [effectiveMin, effectiveMax]
          : null;
      if (!clim) {
        const minBefore = state.min;
        const maxBefore = state.max;
        const sampledMinBefore = state.sampledRangeKey.min;
        const sampledMaxBefore = state.sampledRangeKey.max;
        setStatus(tr("sampling", "Reading a sample to set the color range…"));
        const sampled = await sampleClim(
          dataset,
          variable,
          store,
          sliceAxes,
          indices,
          Boolean(style.diverging),
        );
        if (sampled) {
          const span = sampled[1] - sampled[0];
          const manualMin = sampledMinBefore === null ? effectiveMin : null;
          const manualMax = sampledMaxBefore === null ? effectiveMax : null;
          if (manualMin !== null && manualMax === null) {
            const nextMax = sampled[1] > manualMin ? sampled[1] : manualMin + span;
            clim = nextMax > manualMin ? [manualMin, nextMax] : sampled;
          } else if (manualMin === null && manualMax !== null) {
            const nextMin = sampled[0] < manualMax ? sampled[0] : manualMax - span;
            clim = nextMin < manualMax ? [nextMin, manualMax] : sampled;
          } else {
            clim = sampled;
          }
        }
        if (!disposed && stillChosen()) {
          let changed = false;
          const writeMin =
            staleMin ||
            sampledMinBefore !== null ||
            effectiveMin === null ||
            (clim !== null && clim[0] !== effectiveMin);
          const writeMax =
            staleMax ||
            sampledMaxBefore !== null ||
            effectiveMax === null ||
            (clim !== null && clim[1] !== effectiveMax);
          if (
            writeMin &&
            state.min === minBefore &&
            state.sampledRangeKey.min === sampledMinBefore
          ) {
            state.min = clim ? String(clim[0]) : "";
            state.sampledRangeKey.min = clim ? rangeKey : null;
            changed = true;
          }
          if (
            writeMax &&
            state.max === maxBefore &&
            state.sampledRangeKey.max === sampledMaxBefore
          ) {
            state.max = clim ? String(clim[1]) : "";
            state.sampledRangeKey.max = clim ? rangeKey : null;
            changed = true;
          }
          if (changed) renderStyle();
        }
      }
      const projected = projectedDimensions(dataset);
      // Given a projection, even one of plain degrees, the renderer no longer wraps longitudes: of
      // a grid from 0 to 360 it would draw nothing west of Greenwich.
      const storeProj4 = isProjectedGrid(dataset) ? await readProjection(store) : null;
      // The renderer can change during the reads above; the globe may refuse this dataset now.
      if (globeBlock(dataset, drawing)) {
        setStatus(null);
        return;
      }
      // The globe refuses any proj4, and the gate above leaves it latitude/longitude grids only,
      // which need none. Decided after the last read, for the renderer the layer is added to.
      const proj4 = onGlobe() ? null : storeProj4;
      const bounds = projected ? projectedBounds(dataset) : null;
      const name = layerName(dataset, variable, sliceAxes, indices);
      const minZoom = needsRegionalView(dataset, variable)
        ? regionalMinZoom(dataset, variable, viewportSize(app))
        : 0;
      // The jump has to come before the add, which fetches as it initializes; a failed add puts
      // the camera back.
      restoreCamera = minZoom > 0 ? zoomInForRegionalLayer(app, dataset, minZoom) : null;
      setStatus(tr("adding", "Adding {{name}}…", { name: variable.longName }));
      const layerId = await addZarrRasterLayer(app, {
        url: icechunkLayerUrl(dataset.repositoryUrl, DEFAULT_ICECHUNK_BRANCH),
        // The renderer's `store` takes `get(key: string)` where the reader wants a rooted key;
        // zarrita addresses keys absolutely, so it holds (as in the STAC browser).
        store,
        readTimeAttributes: icechunkTimeAttributesReader(store),
        variable: variable.name,
        name,
        selector: selectorFor(sliceAxes, indices),
        colormap: state.colormap ?? style.colormap,
        ...(clim ? { clim } : {}),
        ...(projected ? { spatialDimensions: projected } : {}),
        ...(proj4 ? { proj4 } : {}),
        ...(bounds ? { bounds } : {}),
        ...(minZoom > 0 ? { minZoom: Math.max(0, minZoom - REGIONAL_ZOOM_TOLERANCE) } : {}),
        beforeLayerId: lowestTopArrowLayer(),
      });
      // The layer is on the map, drawing at the zoom the camera moved to.
      restoreCamera = null;
      if (minZoom > 0) applyRegionalZoomRange(app, layerId, minZoom);
      // Tracked even at a minimum zoom of 0: a larger map later can need one.
      if (needsRegionalView(dataset, variable)) {
        watchRegionalLayer(app, layerId, dataset, variable);
      }
      const layer = useAppStore.getState().layers.find((entry) => entry.id === layerId);
      if (layer) {
        useAppStore.getState().updateLayer(layerId, {
          metadata: {
            ...layer.metadata,
            [DATASET_METADATA_KEY]: dataset.id,
            attribution: dataset.attribution,
            ...(dataset.license ? { license: dataset.license } : {}),
            ...(dataset.bbox ? { bounds: dataset.bbox } : {}),
          },
        });
      }
      state.live.colors = {
        id: layerId,
        datasetId: dataset.id,
        variable: variable.name,
        name,
        steps: stepsOf(sliceAxes, indices),
        values: valuesOf(sliceAxes, indices),
      };
      showAdded(variable.longName, minZoom, sliceAxes.length);
    } catch (error) {
      restoreCamera?.();
      setStatus(
        tr("addFailed", "Could not add the layer: {{message}}", { message: errorMessage(error) }),
        true,
      );
    } finally {
      busy = false;
      if (!disposed) {
        addButton.disabled = !axesReady;
        renderGlobeBlock();
      }
    }
  };

  // --- Point time series: reading and drawing --------------------------------
  let series: (PointSeries & { datasetId: string; variable: DynamicalVariable }) | null = null;
  let seriesRequest = 0;
  let seriesTimer: ReturnType<typeof setTimeout> | null = null;
  let stopChart: (() => void) | null = null;
  let cancelPick: (() => void) | null = null;

  const setSeriesStatus = (message: string | null): void => {
    seriesStatus.textContent = message ?? "";
    seriesStatus.style.display = message ? "" : "none";
  };
  setSeriesStatus(null);

  const clearSeries = (): void => {
    // A read still in flight is for what was cleared.
    seriesRequest += 1;
    series = null;
    seriesResult.style.opacity = "";
    stopChart?.();
    stopChart = null;
    chartBox.replaceChildren();
    seriesResult.style.display = "none";
  };

  /** What a series shows: the chosen variable, or the speed of the chosen wind. */
  const seriesSubject = (): { variable: DynamicalVariable; arrays: string[] } | null => {
    const dataset = currentDataset();
    const variable = currentVariable();
    if (!dataset || !variable) return null;
    if (state.drawing === "colors") return { variable, arrays: [variable.name] };
    const pairs = vectorPairs(dataset);
    const pair = pairs.find(({ u }) => u.name === variable.name);
    if (!pair) return null;
    return { variable: vectorSpeed(pair, pairs), arrays: [pair.u.name, pair.v.name] };
  };

  /** Show the card, with the window a pick would read, once the slice axes are known. */
  const renderSeriesHint = (): void => {
    const dataset = currentDataset();
    const subject = seriesSubject();
    const dimension = dataset && subject ? seriesDimension(dataset, subject.variable) : null;
    const axis = axes.find((candidate) => candidate.name === dimension);
    if (!dataset || !subject || !dimension || !axis || !axesReady) {
      seriesBox.style.display = "none";
      return;
    }
    const { variable, arrays } = subject;
    seriesBox.style.cssText = CSS.info;
    const [start, end] = seriesWindow(
      dataset,
      variable,
      dimension,
      state.indices[dimension] ?? 0,
      axis.labels.length,
      POINT_SERIES_BUDGET_BYTES / arrays.length,
    );
    seriesHint.textContent = tr(
      "seriesHint",
      "Click the map to chart {{name}} at one grid cell, from {{from}} to {{to}} ({{count}} steps).",
      {
        name: variable.longName,
        from: axis.labels[start] ?? "",
        to: axis.labels[end - 1] ?? "",
        count: end - start,
      },
    );
  };

  const renderTable = (): void => {
    tableDetails.querySelector("table")?.remove();
    if (!tableDetails.open || !series) return;
    const ensemble = series.members > 1;
    const table = element("table", CSS.table);
    const head = element("tr");
    for (const text of [
      tr("seriesTime", "Time (UTC)"),
      ...(ensemble
        ? [tr("seriesMean", "Ensemble mean"), tr("min", "Min"), tr("max", "Max")]
        : [series.variable.unit || tr("seriesValue", "Value")]),
    ]) {
      head.append(element("th", CSS.cell, text));
    }
    table.append(head);
    const cell = (value: number | undefined) =>
      value !== undefined && Number.isFinite(value) ? String(Number(value.toPrecision(6))) : "—";
    for (const step of series.steps) {
      const row = element("tr");
      row.append(element("td", `${CSS.cell}text-align:start;`, formatUtc(step.time)));
      row.append(element("td", CSS.cell, cell(step.value)));
      if (ensemble)
        row.append(
          element("td", CSS.cell, cell(step.min)),
          element("td", CSS.cell, cell(step.max)),
        );
      table.append(row);
    }
    tableDetails.append(table);
  };

  const renderSeries = (): void => {
    const current = series;
    if (!current || !state.point) return;
    const lat = state.point.lat.toFixed(3);
    const lon = state.point.lng.toFixed(3);
    const name = current.variable.longName;
    seriesHeading.textContent = tr("seriesHeading", "{{name}} at {{lat}}, {{lon}}", {
      name,
      lat,
      lon,
    });
    const init = axes.find((axis) => axis.name === "init_time");
    seriesSubtitle.textContent = [
      current.variable.unit,
      init && isLeadTimeDimension(current.dimension)
        ? tr("seriesRun", "Run {{time}}", { time: init.labels[state.indices.init_time ?? 0] ?? "" })
        : "",
      current.members > 1
        ? tr("seriesMembers", "{{count}} members: mean and range", { count: current.members })
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
    seriesResult.style.display = "flex";
    seriesResult.style.opacity = "";
    stopChart?.();
    stopChart = renderSeriesChart(chartBox, {
      steps: current.steps,
      currentIndex: (state.indices[current.dimension] ?? 0) - current.start,
      labels: {
        // The heading names the variable; the tooltip only needs the unit.
        value: current.variable.unit || name,
        mean: tr("seriesMean", "Ensemble mean"),
        range: tr("seriesRange", "Member range"),
        shown: tr("seriesShown", "The step shown on the map"),
        description: tr(
          "seriesDescription",
          "Time series of {{name}} at {{lat}}, {{lon}}. The arrow keys step through the values; Enter shows that step on the map.",
          { name, lat, lon },
        ),
      },
      onPick: (index) => {
        // The redraw replaces the chart, so a keyboard user keeps their place in the new one.
        const focused = chartBox.contains(document.activeElement);
        state.indices[current.dimension] = current.start + index;
        renderSliders();
        scheduleLiveSlice();
        renderSeries();
        if (focused) chartBox.querySelector<SVGElement>("svg[tabindex]")?.focus();
      },
    });
    renderTable();
  };

  /** Read the series at the picked state.point for the chosen dataset, variable and slice. */
  const readSeries = async (): Promise<void> => {
    const app = appRef;
    const dataset = currentDataset();
    const subject = seriesSubject();
    const picked = state.point;
    if (!app || !dataset || !subject || !picked || !axesReady) return;
    const { variable, arrays } = subject;
    const request = ++seriesRequest;
    const sliceAxes = axes;
    const indices = { ...state.indices };
    setSeriesStatus(tr("readingSeries", "Reading the series…"));
    // The previous chart stays while the new one loads, dimmed, so the panel does not jump.
    seriesResult.style.opacity = "0.5";
    try {
      const store = await openRepository(dataset);
      const grid = await readGridCoordinates(dataset, store);
      const cell = locateCell(grid, picked.lng, picked.lat);
      if (disposed || request !== seriesRequest) return;
      if (!cell) {
        clearSeries();
        setSeriesStatus(
          tr("outsideGrid", "That point is outside the {{name}} grid.", { name: dataset.title }),
        );
        return;
      }
      const read = await readPointSeries(
        dataset,
        variable,
        arrays,
        store,
        sliceAxes,
        indices,
        cell,
      );
      if (disposed || request !== seriesRequest) return;
      if (!read) {
        clearSeries();
        setSeriesStatus(null);
        return;
      }
      series = { ...read, datasetId: dataset.id, variable };
      // A reopened panel re-reads the point it kept; its marker went with the closed panel.
      showPointMarker(app, picked.lng, picked.lat);
      setSeriesStatus(null);
      renderSeries();
    } catch (error) {
      if (disposed || request !== seriesRequest) return;
      clearSeries();
      setSeriesStatus(
        tr("seriesFailed", "Could not read the series: {{message}}", {
          message: errorMessage(error),
        }),
      );
    }
  };

  const scheduleSeriesRead = (): void => {
    if (!state.point) return;
    if (seriesTimer) clearTimeout(seriesTimer);
    seriesTimer = setTimeout(() => {
      seriesTimer = null;
      void readSeries();
    }, SLICE_DEBOUNCE_MS);
  };

  /**
   * Keep the chart in step with a slider: the series slider moves the chart's marker while it
   * stays inside the window read, the member slider changes nothing (every member is read), and
   * anything else (another run) reads the series again.
   */
  const refreshSeries = (dimension: string): void => {
    renderSeriesHint();
    if (!state.point) return;
    const current = series;
    const dataset = currentDataset();
    const variable = seriesSubject()?.variable;
    // The series reads every member, so another member reads the same values.
    if (current && dataset && variable && dimension === memberDimension(dataset, variable)) return;
    const index = state.indices[dimension] ?? 0;
    if (
      current &&
      current.datasetId === dataset?.id &&
      current.variable.name === variable?.name &&
      dimension === current.dimension &&
      index >= current.start &&
      index < current.start + current.steps.length
    ) {
      renderSeries();
      return;
    }
    scheduleSeriesRead();
  };

  const stopPicking = (): void => {
    cancelPick?.();
    cancelPick = null;
    pickButton.textContent = tr("pickPoint", "Pick a point on the map");
  };

  const startPicking = (): void => {
    const map = getControlMap(appRef);
    if (!map) return;
    if (cancelPick) {
      stopPicking();
      return;
    }
    const canvas = map.getCanvas();
    canvas.style.cursor = "crosshair";
    const onClick = (event: { lngLat: { lng: number; lat: number } }) => {
      stopPicking();
      state.point = { lng: event.lngLat.lng, lat: event.lngLat.lat };
      if (appRef) showPointMarker(appRef, state.point.lng, state.point.lat);
      void readSeries();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") stopPicking();
    };
    map.once("click", onClick);
    document.addEventListener("keydown", onKey);
    cancelPick = () => {
      map.off("click", onClick);
      document.removeEventListener("keydown", onKey);
      canvas.style.cursor = "";
    };
    pickButton.textContent = tr("picking", "Click the map… (Esc to cancel)");
  };

  pickButton.addEventListener("click", startPicking);
  tableDetails.addEventListener("toggle", renderTable);
  csvButton.addEventListener("click", () => {
    const current = series;
    if (!current || !state.point) return;
    const unit = current.variable.unit ? ` (${current.variable.unit})` : "";
    appRef?.exportTextFile?.(
      // A variable in a group has a slash in its name.
      `${current.datasetId}-${current.variable.name.replaceAll("/", "-")}-${state.point.lat.toFixed(3)}_${state.point.lng.toFixed(3)}.csv`,
      seriesCsv(current.steps, `${current.variable.name}${unit}`),
      { description: "CSV", extensions: ["csv"], mimeType: "text/csv", promptName: true },
    );
  });

  datasetSelect.addEventListener("change", () => chooseDataset(datasetSelect.value));
  variableSelect.addEventListener("change", () => {
    const { value } = variableSelect;
    state.drawing = value.startsWith(ARROWS_OPTION) ? "arrows" : "colors";
    state.variable =
      (state.drawing === "arrows" ? value.slice(ARROWS_OPTION.length) : value) || null;
    const variable = currentVariable();
    if (variable) applyStyleDefaults(variable);
    renderRegionalHint();
    renderGlobeBlock();
    void loadAxes();
  });
  motionSelect.addEventListener("change", () => {
    state.moving = motionSelect.value === "lines";
    renderMotion();
    applyMotion();
  });
  colormapSelect.addEventListener("change", () => {
    state.colormap = colormapSelect.value;
  });
  minInput.addEventListener("input", () => {
    state.min = minInput.value;
    state.sampledRangeKey.min = null;
  });
  maxInput.addEventListener("input", () => {
    state.max = maxInput.value;
    state.sampledRangeKey.max = null;
  });
  addButton.addEventListener("click", () => void addLayer());
  // A renderer swap with the panel open moves the dataset onto or off the globe.
  const unsubscribeRenderer = useAppStore.subscribe((next, previous) => {
    if (next.primaryRenderer === previous.primaryRenderer) return;
    // A pending pick listens on the map being replaced, so it could never complete.
    stopPicking();
    renderRegionalHint();
    renderGlobeBlock();
    renderMotion();
    // No marker redraw here: this runs inside setPrimaryRenderer, while the old map is still the
    // control map, and once the new map mounts the plugin manager deactivates and reactivates
    // this plugin, which starts the panel (and its picked point) afresh.
  });

  const stopWatchingMotion = lineMap && watchStillReason(lineMap, renderMotion);

  renderDatasets();
  loadCatalog()
    .then((loaded) => {
      if (disposed) return;
      catalog = loaded;
      renderDatasets();
      if (state.datasetId && currentDataset()) chooseDataset(state.datasetId);
    })
    .catch((error: unknown) => {
      if (disposed) return;
      setStatus(
        tr("catalogFailed", "Could not load the dynamical.org catalog: {{message}}", {
          message: errorMessage(error),
        }),
        true,
      );
    });

  return () => {
    disposed = true;
    unsubscribeRenderer();
    stopWatchingMotion?.();
    if (sliceTimer) clearTimeout(sliceTimer);
    if (seriesTimer) clearTimeout(seriesTimer);
    cancelPick?.();
    stopChart?.();
    container.replaceChildren();
  };
}

function mountPanel(container: HTMLElement): void {
  disposePanel?.();
  panelContainer = container;
  disposePanel = buildPanel(container);
}

/**
 * Dynamical plugin: browses dynamical.org's catalog of cloud-optimized weather
 * forecasts, ensembles and analyses (NOAA GFS, GEFS, HRRR and MRMS, ECMWF AIFS
 * and IFS, DWD ICON-EU, ECCC HRDPS, NASA IMERG) and adds a variable as a Zarr
 * raster layer, or a wind as a point layer of arrows, read straight from its
 * Icechunk repository, with sliders for the forecast run and lead time. Virtual
 * repositories decode the producers' GRIB2 messages in the browser; analyses and
 * ensembles draw from a minimum zoom.
 */
export const maplibreDynamicalPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("geolibre-dynamical"),

  // The layers go through the shared Zarr control.

  activate: (app) => {
    appRef = app;
    unregisterPanel =
      app.registerRightPanel?.({
        id: PANEL_ID,
        title: pluginDisplayTitle(app, DYNAMICAL_PLUGIN_ID, PLUGIN_NAME),
        dock: "replace-style",
        defaultWidth: 360,
        render: (container) => {
          mountPanel(container);
          return () => {
            disposePanel?.();
            disposePanel = null;
            // The marker belongs with the chart; a reopened panel puts both back for state.point.
            removePointMarker(appRef);
            if (panelContainer === container) panelContainer = null;
          };
        },
      }) ?? null;
    unsubscribeLocale =
      app.onLocaleChange?.(() => {
        if (panelContainer) mountPanel(panelContainer);
      }) ?? null;
    app.openRightPanel?.(PANEL_ID);
  },
  deactivate: (app) => {
    app.closeRightPanel?.(PANEL_ID);
    removePointMarker(app);
    unsubscribeLocale?.();
    unsubscribeLocale = null;
    unregisterPanel?.();
    unregisterPanel = null;
    disposePanel?.();
    disposePanel = null;
    panelContainer = null;
    state = initialState();
    // A later session reads the axes afresh.
    axesCache.clear();
    stopResizeWatch();
    regionalLayers.clear();
    gridCache.clear();
    // Arrow layers still on the map open theirs again when they next need it.
    arrowSources.clear();
    arrowFields.clear();
    arrowBytes.clear();
    appRef = null;
  },
};

export default maplibreDynamicalPlugin;
