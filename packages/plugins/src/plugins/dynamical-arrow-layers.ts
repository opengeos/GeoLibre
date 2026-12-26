/**
 * Layers of wind arrows that follow the map.
 *
 * Such a layer is a point layer with the arrows of one view and one step in it, and the wind they
 * come from in its metadata. While it shows, the arrows of each new view are read from the archive
 * and put in their place. It works from the layer alone, so it goes on after the Dynamical panel is
 * closed and in a project opened later.
 */
import {
  type AppState,
  effectiveLayerRenderState,
  type GeoLibreLayer,
  useAppStore,
  withoutHistory,
} from "@geolibre/core";
import { LocalizedError, localizedMessage } from "../localized-error";
import type { GeoLibreAppAPI } from "../types";
import { bboxContains } from "./dynamical-api";
import {
  type ArrowGrid,
  type ArrowSlice,
  type ArrowSource,
  type ArrowView,
  arrowGrid,
  coversArrowGrid,
  readArrows,
  shrinkLevels,
} from "./dynamical-arrows";

/** What a layer's `metadata.dynamicalArrows` holds. */
export interface ArrowLayerInfo {
  /** The dataset's id in the catalog. */
  dataset: string;
  /** The name of the wind's first component. */
  variable: string;
  /** The step to show. */
  slice: ArrowSlice;
  /** What the layer's arrows show now, if it has any. */
  drawn?: { slice: ArrowSlice; grid: ArrowGrid };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSlice(value: unknown): value is ArrowSlice {
  return isRecord(value) && Object.values(value).every(Number.isFinite);
}

function isGrid(value: unknown): value is ArrowGrid {
  return (
    isRecord(value) &&
    ["chessboard", "thinsOut"].every((key) => typeof value[key] === "boolean") &&
    ["size", "west", "east", "north", "south"].every((key) => Number.isInteger(value[key]))
  );
}

/**
 * The wind a layer shows as arrows.
 *
 * Returns:
 *   The wind, or null for any other layer. A project file can hold anything, so what does not have
 *   the right form is left out.
 */
export function arrowLayerInfo(layer: GeoLibreLayer): ArrowLayerInfo | null {
  const info = layer.metadata.dynamicalArrows;
  if (layer.type !== "geojson" || !isRecord(info) || !isSlice(info.slice)) return null;
  const { dataset, variable, slice, drawn } = info;
  if (typeof dataset !== "string" || typeof variable !== "string") return null;
  return isRecord(drawn) && isSlice(drawn.slice) && isGrid(drawn.grid)
    ? { dataset, variable, slice, drawn: { slice: drawn.slice, grid: drawn.grid } }
    : { dataset, variable, slice };
}

/** Whether two slices are the same step. */
export function sameSlice(a: ArrowSlice, b: ArrowSlice): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
}

/** The scale of zoom 0 at the equator, as ArcGIS states one: on a screen of 96 dots per inch. */
const SCALE_AT_ZOOM_0 = 295_828_764;

/** What gives the ArcGIS map while that draws. */
export type ArcgisViewSource = Pick<GeoLibreAppAPI, "getArcgisView">;

/**
 * The view to draw arrows for, or null when there is none.
 *
 * Args:
 *   state: The app's state.
 *   app: The host's API.
 */
export function currentArrowView(state: AppState, app: ArcgisViewSource): ArrowView | null {
  const { center, zoom, bbox } = state.mapView;
  // The box is missing until a map has measured it, and out of date between a jump that is asked
  // for in the store and the map's arrival there.
  if (!bbox || ![...center, zoom, ...bbox].every(Number.isFinite)) return null;
  if (!bboxContains(bbox, center[0], center[1])) return null;
  const globe = state.preferences.map.projection === "globe";
  const scale = app.getArcgisView?.()?.scale;
  if (!scale) return { center, zoom, bbox, globe };
  // ArcGIS counts zooms by the tiles of its basemap, which can have half the usual size, and its
  // globe has the same size wherever the view is.
  const levels = Math.log2(SCALE_AT_ZOOM_0 / scale) - (globe ? shrinkLevels(center[1]) : 0);
  return { center, zoom: levels, bbox, globe };
}

/** Change a layer without an undo step, and without making a saved project count as changed. */
function updateQuietly(
  layerId: string,
  change: (layer: GeoLibreLayer) => Partial<GeoLibreLayer>,
): void {
  const { isDirty, layers, updateLayer } = useAppStore.getState();
  const layer = layers.find((entry) => entry.id === layerId);
  if (!layer) return;
  withoutHistory(() => updateLayer(layerId, change(layer)));
  if (!isDirty) useAppStore.setState({ isDirty: false });
}

/** The error the Layers panel shows on a layer, or null to clear it. */
function withError(layer: GeoLibreLayer, lastError: string | null): Partial<GeoLibreLayer> {
  if ((layer.connection?.lastError ?? null) === lastError) return {};
  return {
    connection: {
      interval: null,
      lastSyncedAt: null,
      onFailure: "keep-last",
      ...layer.connection,
      layerId: layer.id,
      lastError,
    },
  };
}

function errorText(error: unknown): string {
  if (error instanceof LocalizedError) return error.message;
  console.error("[GeoLibre] The arrows of a layer could not be read", error);
  return localizedMessage(
    "plugin.geolibre-dynamical.arrowsFailed",
    "Could not read the arrows for this view. Move the map to try again.",
  );
}

/** Opens the archive of a wind, by its dataset's id and the name of its first component. */
export type OpenArrowSource = (dataset: string, variable: string) => Promise<ArrowSource>;

/**
 * Keep the arrows of every arrow layer up to date with the map's view and the layer's step.
 *
 * In a shared session the arrows are those of the host's view, for everyone: a layer's data is the
 * same on every screen.
 *
 * Args:
 *   open: Opens a wind's archive.
 *   app: The host's API.
 *
 * Returns:
 *   A function that stops it.
 */
export function followArrowLayers(open: OpenArrowSource, app: ArcgisViewSource): () => void {
  /** What each layer's arrows are being read for, or could not be read for. */
  const jobs = new Map<string, { view: ArrowView; info: ArrowLayerInfo }>();
  let view: ArrowView | null = null;
  let watchedView: unknown[] = [];
  let watchedLayers: unknown[] = [];

  const draw = async (layerId: string, job: { view: ArrowView; info: ArrowLayerInfo }) => {
    const { dataset, variable, slice } = job.info;
    const isCurrent = () => jobs.get(layerId) === job;
    try {
      const source = await open(dataset, variable);
      if (!isCurrent()) return;
      const read = await readArrows(source, slice, job.view, isCurrent);
      if (!read || !isCurrent()) return;
      jobs.delete(layerId);
      updateQuietly(layerId, (layer) => ({
        geojson: read.arrows,
        metadata: {
          ...layer.metadata,
          dynamicalArrows: { dataset, variable, slice, drawn: { slice, grid: read.grid } },
        },
        ...withError(layer, null),
      }));
    } catch (error) {
      // The job stays, so that the same read is not tried over and over: only the next view, step
      // or showing of the layer starts another.
      if (isCurrent()) updateQuietly(layerId, (layer) => withError(layer, errorText(error)));
    }
  };

  const follow = (): void => {
    const state = useAppStore.getState();
    const { layers, layerGroups, collaboration, mapView } = state;
    const changed = (before: unknown[], now: unknown[]) =>
      now.length !== before.length || now.some((value, index) => value !== before[index]);
    const nowView = [
      mapView,
      state.preferences.map.projection,
      collaboration.isActive,
      collaboration.role,
    ];
    const nowLayers = [layers, layerGroups];
    const moved = changed(watchedView, nowView);
    if (!moved && !changed(watchedLayers, nowLayers)) return;
    watchedView = nowView;
    watchedLayers = nowLayers;
    // The same object until something about the view changes, which tells whether a job is for it.
    if (moved) {
      const guest = collaboration.isActive && collaboration.role !== "host";
      view = guest ? null : currentArrowView(state, app);
    }

    const shown = new Set<string>();
    for (const layer of layers) {
      const info = arrowLayerInfo(layer);
      if (!view || !info || !effectiveLayerRenderState(layer, layerGroups).visible) continue;
      if (mapView.zoom < layer.style.minZoom || mapView.zoom > layer.style.maxZoom) continue;
      shown.add(layer.id);
      if (
        info.drawn &&
        !layer.connection?.lastError &&
        sameSlice(info.drawn.slice, info.slice) &&
        coversArrowGrid(info.drawn.grid, arrowGrid(view))
      ) {
        jobs.delete(layer.id);
        continue;
      }
      const current = jobs.get(layer.id);
      if (
        current?.view === view &&
        current.info.dataset === info.dataset &&
        current.info.variable === info.variable &&
        sameSlice(current.info.slice, info.slice)
      ) {
        continue;
      }
      const job = { view, info };
      jobs.set(layer.id, job);
      void draw(layer.id, job);
    }
    for (const layerId of jobs.keys()) if (!shown.has(layerId)) jobs.delete(layerId);
  };

  const unsubscribe = useAppStore.subscribe(follow);
  follow();
  return () => {
    unsubscribe();
    jobs.clear();
  };
}
