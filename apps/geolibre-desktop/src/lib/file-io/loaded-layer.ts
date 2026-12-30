/** The layer records a vector-file load produces, and their type guards. */

import type {
  CrsTransformMetadataRecord,
  GeoLibreLayer,
  LayerLevelFilter,
  LayerStyle,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import { kmlSuperOverlayArchiveId, unregisterKmlSuperOverlay } from "../kml-super-overlay";

export interface LoadedVectorLayer {
  data: FeatureCollection;
  /** Optional out-of-store GeoArrow dataset handle registered during binary load. */
  datasetId?: string;
  name?: string;
  path: string;
  /** Enclosing KML Folder names, reconstructed as nested layer groups. */
  groupPath?: string[];
  /**
   * Epoch-ms time bounds when the layer is a frame of time-tagged KML
   * placemarks. Set (with `groupId`/`visible`) by {@link sequenceTimeFrames};
   * the Time Slider animates these frames.
   */
  timeSpan?: { begin: number | null; end: number | null };
  /** Shared group id linking the frames of one animation. */
  groupId?: string;
  /** Initial visibility: only the first time step of a sequence starts visible. */
  visible?: boolean;
  /**
   * Style settings applied over the default style once the layer is added
   * (an IMDF import's stacked floors and per-type colors).
   */
  style?: Partial<LayerStyle>;
  /** Floor picker link set when the layer is added (an IMDF import). */
  levelFilter?: LayerLevelFilter;
  /** A persistent expression filter set when the layer is added. */
  filterExpression?: unknown[];
  /**
   * Which part of a multi-layer file this is (an IMDF feature type, a GPX
   * feature kind, a KML Folder or placemark), saved as `metadata.sourceEntry`
   * so a reopened project re-reads the right layer even when its display name
   * was translated or renamed, or another layer has the same one.
   */
  sourceEntry?: string;
  /**
   * Longer keys this layer would have had if the file held more layers like it,
   * so one saved back then is still found. Not saved.
   */
  sourceEntryAliases?: string[];
  /**
   * Set when the file has no other vector layer. Its {@link sourceEntry} then
   * only serves to recognize a layer imported when the file had more, and is
   * not saved.
   */
  onlyEntry?: boolean;
  /** CRS transformation details recorded at import time (issue #4169). */
  crsTransform?: CrsTransformMetadataRecord;
}

/**
 * A georeferenced image overlay produced by a KML/KMZ `<GroundOverlay>`. Unlike
 * {@link LoadedVectorLayer} it carries no `FeatureCollection`; the caller turns
 * it into an `image`-type store layer via `addImageOverlayLayer`. The `kind`
 * tag distinguishes it from a vector layer in a mixed load result.
 */
export interface LoadedImageOverlay {
  kind: "image-overlay";
  name: string;
  path: string;
  /** Image data URL (from a KMZ archive) or an absolute URL (from a KML). */
  url: string;
  /** Four `[lng, lat]` corners: top-left, top-right, bottom-right, bottom-left. */
  coordinates: [number, number][];
  /** Overlay extent as `[west, south, east, north]` in WGS84 degrees. */
  bounds: [number, number, number, number];
  /** Overlay opacity in [0, 1]. */
  opacity: number;
  /**
   * Epoch-ms time bounds when the overlay is a `<TimeSpan>`/`<TimeStamp>` frame
   * in a time-animated sequence. Set (with `groupId`/`visible`) by
   * {@link sequenceTimeFrames}; the Time Slider animates these frames.
   */
  timeSpan?: { begin: number | null; end: number | null };
  /** Shared group id linking the frames of one animation. */
  groupId?: string;
  /** Initial visibility: only the first frame of a sequence starts visible. */
  visible?: boolean;
}

/** A tiled KML Super-Overlay registered with GeoLibre's in-memory tile protocol. */
export interface LoadedKmlSuperOverlay {
  kind: "kml-super-overlay";
  name: string;
  path: string;
  url: string;
  bounds: [number, number, number, number];
  minzoom: number;
  maxzoom: number;
  tileSize: number;
}

/**
 * A 3D model produced by a KML/KMZ `<Model>` (a COLLADA `.dae` converted to a
 * self-contained GLB). The caller turns it into a deck.gl scenegraph layer. The
 * `kind` tag distinguishes it from a vector layer in a mixed load result.
 */
export interface LoadedModel {
  kind: "model";
  name: string;
  path: string;
  /** GLB model as a `data:` URL (textures embedded), renderable as glTF. */
  url: string;
  /** Model location in WGS84 degrees and meters. */
  longitude: number;
  latitude: number;
  altitude: number;
  /** `<Orientation>` heading/tilt/roll in degrees. */
  heading: number;
  tilt: number;
  roll: number;
  /** `<Scale>` factors along the model's x/y/z axes. */
  scale: { x: number; y: number; z: number };
  /**
   * The model's extent in meters (max distance from its anchored origin to any
   * bounding-box corner), used to frame it on load. `0` when unknown.
   */
  radiusMeters: number;
  /** Model-space vertical bounds after COLLADA unit/up-axis handling. */
  verticalMinMeters: number;
  verticalMaxMeters: number;
}

/**
 * A single result from a vector-file load: a vector layer, an image overlay, or
 * a 3D model. A KMZ/KML file can yield a mix (placemarks plus ground overlays
 * plus models), mirroring how a GPX file yields several vector layers.
 */
export type LoadedLayer =
  | LoadedVectorLayer
  | LoadedImageOverlay
  | LoadedKmlSuperOverlay
  | LoadedModel;

/** Narrow a {@link LoadedLayer} to its image-overlay variant. */
export function isLoadedImageOverlay(layer: LoadedLayer): layer is LoadedImageOverlay {
  return "kind" in layer && layer.kind === "image-overlay";
}

export function isLoadedKmlSuperOverlay(layer: LoadedLayer): layer is LoadedKmlSuperOverlay {
  return "kind" in layer && layer.kind === "kml-super-overlay";
}

/**
 * Free protocol archives accumulated by a batch that ultimately rejects or is
 * discarded on project switch, skipping any archive still referenced by a live
 * layer in `liveLayers`.
 */
export function unregisterLoadedKmlSuperOverlays(
  layers: readonly LoadedLayer[],
  liveLayers: readonly Pick<GeoLibreLayer, "source">[] = [],
): void {
  const liveArchiveIds = new Set<string>();
  for (const liveLayer of liveLayers) {
    const tiles = liveLayer.source?.tiles;
    if (!Array.isArray(tiles)) continue;
    for (const tile of tiles) {
      const id = typeof tile === "string" ? kmlSuperOverlayArchiveId(tile) : null;
      if (id !== null) liveArchiveIds.add(id);
    }
  }
  for (const layer of layers) {
    if (!isLoadedKmlSuperOverlay(layer)) continue;
    const id = kmlSuperOverlayArchiveId(layer.url);
    if (id !== null && liveArchiveIds.has(id)) continue;
    unregisterKmlSuperOverlay(layer.url);
  }
}

/** Narrow a {@link LoadedLayer} to its 3D-model variant. */
export function isLoadedModel(layer: LoadedLayer): layer is LoadedModel {
  return "kind" in layer && layer.kind === "model";
}

/** A KML key that needed an id or a time, since another layer had the same name. */
const KML_SHARED_NAME = /^kml:.*\}\](#\d+)?$/s;

/**
 * Find the entry of a re-read file that a layer was imported from: by its saved
 * `metadata.sourceEntry`, or for a layer saved without one, the file's only
 * entry or the first of its display name. A saved key that matches nothing means
 * the file has changed: the name then only counts when a single entry has it,
 * and none shared it when the layer was imported.
 *
 * A layer without a key gets the only entry under any name. Most were imported
 * from a file with one layer and may have been renamed; one saved before keys
 * were, from a file with several, cannot be told from them.
 *
 * @param loaded - The file's vector layers, as just read.
 * @param layer - The layer to find.
 * @returns The matching entry, or undefined when there is none or no telling which.
 */
export function findLoadedEntry(
  loaded: LoadedVectorLayer[],
  layer: Pick<GeoLibreLayer, "name" | "metadata">,
): LoadedVectorLayer | undefined {
  const entryKey = layer.metadata?.sourceEntry;
  const named = loaded.filter((entry) => entry.name === layer.name);
  if (typeof entryKey !== "string") return loaded.length === 1 ? loaded[0] : named[0];
  const only = (entries: LoadedVectorLayer[]) => (entries.length === 1 ? entries[0] : undefined);
  return (
    loaded.find((entry) => entry.sourceEntry === entryKey) ??
    only(loaded.filter((entry) => entry.sourceEntryAliases?.includes(entryKey))) ??
    (KML_SHARED_NAME.test(entryKey) ? undefined : only(named))
  );
}

/** Narrow a {@link LoadedLayer} to its vector variant. */
export function isLoadedVectorLayer(layer: LoadedLayer): layer is LoadedVectorLayer {
  return !("kind" in layer);
}
