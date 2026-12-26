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
  windLookChange,
} from "./dynamical-arrows";
import type { MovingLines } from "./dynamical-line-layers";

/** What a layer's `metadata.dynamicalArrows` holds. */
export interface ArrowLayerInfo {
  /** The dataset's id in the catalog. */
  dataset: string;
  /** The name of the wind's first component. */
  variable: string;
  /** The step to show. */
  slice: ArrowSlice;
  /** Whether a map that can is to draw the wind as moving lines instead of arrows. */
  moving?: boolean;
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
  const { dataset, variable, slice, moving, drawn } = info;
  if (typeof dataset !== "string" || typeof variable !== "string") return null;
  return {
    dataset,
    variable,
    slice,
    ...(moving === true ? { moving } : {}),
    ...(isRecord(drawn) && isSlice(drawn.slice) && isGrid(drawn.grid)
      ? { drawn: { slice: drawn.slice, grid: drawn.grid } }
      : {}),
  };
}

/** The change to a layer that has its wind drawn as moving lines, or as arrows again. */
export function drawWindAs(
  layer: GeoLibreLayer,
  info: ArrowLayerInfo,
  moving: boolean,
): Partial<GeoLibreLayer> {
  return {
    style: { ...layer.style, ...windLookChange(layer.style, moving) },
    metadata: { ...layer.metadata, dynamicalArrows: { ...info, moving } },
  };
}

/** Whether two slices are the same step. */
export function sameSlice(a: ArrowSlice, b: ArrowSlice): boolean {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
}

/** Whether two layers show the same wind at the same step. */
function sameWind(a: ArrowLayerInfo, b: ArrowLayerInfo): boolean {
  return a.dataset === b.dataset && a.variable === b.variable && sameSlice(a.slice, b.slice);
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
 *   lines: Draws the winds that are to move, on a map that can.
 *
 * Returns:
 *   A function that stops it.
 */
export function followArrowLayers(
  open: OpenArrowSource,
  app: ArcgisViewSource,
  lines: MovingLines | null = null,
): () => void {
  /** What each layer's arrows are being read for, or could not be read for. */
  const jobs = new Map<string, { view: ArrowView; info: ArrowLayerInfo }>();
  /** The wind that each layer's moving lines follow. */
  const moving = new Map<string, ArrowLayerInfo>();
  /** Bounded block pins held for each layer's moving lines while active. */
  const retained = new Map<string, () => void>();
  let guest = false;
  let view: ArrowView | null = null;
  let watchedView: unknown[] = [];
  let watchedLayers: unknown[] = [];

  /** Whether a layer's wind moves on this map now. */
  const moves = (info: ArrowLayerInfo | null): boolean =>
    Boolean(info?.moving && !guest && lines?.canMove());

  const releaseRetained = (layerId: string): void => {
    retained.get(layerId)?.();
    retained.delete(layerId);
  };

  const draw = async (layerId: string, job: { view: ArrowView; info: ArrowLayerInfo }) => {
    const { dataset, variable, slice } = job.info;
    const isCurrent = () => jobs.get(layerId) === job;
    try {
      const source = await open(dataset, variable);
      if (!isCurrent()) return;
      const read = await readArrows(source, slice, job.view, isCurrent, (field, chunks) => {
        const layer = useAppStore.getState().layers.find(({ id }) => id === layerId);
        if (!isCurrent() || !layer || !moves(arrowLayerInfo(layer))) return;
        releaseRetained(layerId);
        retained.set(layerId, field.retainWithin(chunks));
      });
      if (!read || !isCurrent()) return;
      jobs.delete(layerId);
      const layer = useAppStore.getState().layers.find(({ id }) => id === layerId);
      if (layer && moves(arrowLayerInfo(layer))) {
        moving.set(layerId, job.info);
        if (read.arrows.features.length === 0) releaseRetained(layerId);
        // Without an arrow in view, as beside a regional model, no line would find wind either.
        lines?.draw(layerId, read.arrows.features.length > 0 ? read.field : null);
      } else {
        releaseRetained(layerId);
      }
      updateQuietly(layerId, (layer) => ({
        geojson: read.arrows,
        metadata: {
          ...layer.metadata,
          dynamicalArrows: {
            ...(arrowLayerInfo(layer) ?? job.info),
            drawn: { slice, grid: read.grid },
          },
        },
        ...withError(layer, null),
      }));
    } catch (error) {
      // The job stays, so that the same read is not tried over and over: only the next view, step
      // or showing of the layer starts another.
      if (isCurrent()) updateQuietly(layerId, (layer) => withError(layer, errorText(error)));
    }
  };

  /** Draw the arrows of some layers again. */
  const stopMoving = (isDone: (layerId: string) => boolean): void => {
    for (const layerId of moving.keys()) {
      if (!isDone(layerId)) continue;
      moving.delete(layerId);
      releaseRetained(layerId);
      lines?.draw(layerId, null);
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
    const nowLayers = [layers, layerGroups, lines?.canMove()];
    const moved = changed(watchedView, nowView);
    if (!moved && !changed(watchedLayers, nowLayers)) return;
    watchedView = nowView;
    watchedLayers = nowLayers;
    // The same object until something about the view changes, which tells whether a job is for it.
    if (moved) {
      guest = collaboration.isActive && collaboration.role !== "host";
      view = guest ? null : currentArrowView(state, app);
    }

    const shown = new Set<string>();
    const moveNow = new Set<string>();
    for (const layer of layers) {
      const info = arrowLayerInfo(layer);
      if (moves(info)) moveNow.add(layer.id);
      if (!view || !info || !effectiveLayerRenderState(layer, layerGroups).visible) continue;
      if (mapView.zoom < layer.style.minZoom || mapView.zoom > layer.style.maxZoom) continue;
      shown.add(layer.id);
      const followed = moving.get(layer.id);
      const linesAreRight =
        !moveNow.has(layer.id) || (followed !== undefined && sameWind(followed, info));
      if (
        linesAreRight &&
        info.drawn &&
        !layer.connection?.lastError &&
        sameSlice(info.drawn.slice, info.slice) &&
        coversArrowGrid(info.drawn.grid, arrowGrid(view))
      ) {
        jobs.delete(layer.id);
        continue;
      }
      const current = jobs.get(layer.id);
      if (current?.view === view && sameWind(current.info, info)) {
        continue;
      }
      const job = { view, info };
      jobs.set(layer.id, job);
      void draw(layer.id, job);
    }
    for (const layerId of jobs.keys()) if (!shown.has(layerId)) jobs.delete(layerId);
    stopMoving((layerId) => !moveNow.has(layerId));
  };

  const unsubscribe = useAppStore.subscribe(follow);
  const stopWatching = lines?.onChange(follow);
  follow();
  return () => {
    unsubscribe();
    stopWatching?.();
    jobs.clear();
    stopMoving(() => true);
    for (const release of retained.values()) release();
    retained.clear();
  };
}
