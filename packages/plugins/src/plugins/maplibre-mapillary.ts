import { MAPILLARY_PLUGIN_ID } from "../plugin-ids";
export { MAPILLARY_PLUGIN_ID } from "../plugin-ids";
import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { DRAPE_AS_VECTOR_TILES, useAppStore } from "@geolibre/core";
import { updateGeoJsonSourceData } from "@geolibre/map/geojson-source-data";
import { VectorTile } from "@mapbox/vector-tile";
import type {
  GeoJSONSource,
  MapGeoJSONFeature,
  MapLayerMouseEvent,
  MapMouseEvent,
  Map as MapLibreMap,
} from "maplibre-gl";
import { PbfReader } from "pbf";
import type {
  GeoLibreAppAPI,
  GeoLibreFloatingPanelRegistration,
  GeoLibreMapControlPosition,
  GeoLibrePlugin,
} from "../types";
import { getControlMap, getStyleMap } from "./style-map";

// mapillary-js is a heavy WebGL module, so it is loaded lazily the first time
// the viewer mounts (see mountViewer) rather than statically at import time.
type MapillaryViewer = import("mapillary-js").Viewer;
type MapillaryImage = import("mapillary-js").Image;

const PANEL_ID = "geolibre-mapillary-viewer";

const SOURCE_ID = "geolibre-mapillary-coverage";
const SELECTED_SOURCE_ID = "geolibre-mapillary-selected";
const SELECTED_SEQUENCE_SOURCE_ID = "geolibre-mapillary-selected-sequence";
const SELECTED_SEQUENCE_LAYER_ID = "geolibre-mapillary-selected-sequence";
const SEQUENCE_LAYER_ID = "geolibre-mapillary-sequence";
const SEQUENCE_HIGHLIGHT_LAYER_ID = "geolibre-mapillary-sequence-highlight";
// Two point source-layers make up the "images" coverage: `overview` carries the
// sampled low-zoom points, `image` the full-resolution points once zoomed in.
// Together they show coverage points at every zoom, including the low zooms where
// Mapillary serves no sequence lines.
const OVERVIEW_LAYER_ID = "geolibre-mapillary-overview";
const IMAGE_LAYER_ID = "geolibre-mapillary-image";
const SELECTED_LAYER_ID = "geolibre-mapillary-selected-marker";
// The Layers-panel entries that stand in for the (imperatively added) coverage
// layers so the user can toggle/reorder/restyle them like any other layer. The
// sequence lines and image points are surfaced separately so each can be shown,
// hidden, and styled on its own.
const LINES_STORE_LAYER_ID = "geolibre-mapillary-lines-layer";
const POINTS_STORE_LAYER_ID = "geolibre-mapillary-points-layer";
// The point layers carrying a clickable image `id` property.
const CLICKABLE_LAYER_IDS = [IMAGE_LAYER_ID, OVERVIEW_LAYER_ID];
// Hand off between the two point source-layers: `overview` below this zoom,
// full-resolution `image` at and above it.
const POINT_MIN_ZOOM = 14;
const COVERAGE_MAX_ZOOM = 14;
const SEQUENCE_MIN_ZOOM = 6;
const WEB_MERCATOR_MAX_LAT = 85.05112878;
const GLOBE_PICK_TOLERANCE_PX = 14;
const GLOBE_CAMERA_DRIFT_TOLERANCE_PX = 0.5;
const TILE_CACHE_MAX_ENTRIES = 64;

// Mapillary green for coverage, orange for the currently viewed image, and a
// magenta highlight for the selected image's whole sequence, matching the
// colours used at mapillary.com/app.
const COVERAGE_COLOR = "#05cb63";
const SELECTED_COLOR = "#f5811f";
const SEQUENCE_HIGHLIGHT_COLOR = "#e91e63";

/** The `app.credentials` name the user's access token is saved under. */
const TOKEN_CREDENTIAL_NAME = "access-token";
const ATTRIBUTION =
  '<a href="https://www.mapillary.com/" target="_blank" rel="noopener noreferrer">© Mapillary</a>';

// The public vector-tile coverage set. The access token is appended per request.
const COVERAGE_TILE_BASE = "https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}";

// ---------------------------------------------------------------------------
// Translatable strings (host injects localized copies via setMapillaryLabels)
// ---------------------------------------------------------------------------

export interface MapillaryLabels {
  title: string;
  /** Title getter pushed by the host so the panel header re-localizes live. */
  getTitle?: () => string;
  hint: string;
  noToken: string;
  tokenPlaceholder: string;
  tokenSave: string;
  tokenHelp: string;
  tokenLabel: string;
  loading: string;
  loadError: string;
  coverageLines: string;
  coveragePoints: string;
}

let labels: MapillaryLabels = {
  title: "Mapillary",
  hint: "Click a coverage point on the map to view street-level imagery.",
  noToken:
    "A Mapillary access token is required to load coverage and imagery. Paste one below to get started.",
  tokenPlaceholder: "MLY|…",
  tokenSave: "Save token",
  tokenHelp: "Get a token",
  tokenLabel: "Mapillary access token",
  loading: "Loading imagery…",
  loadError: "Could not load this image.",
  coverageLines: "Mapillary Sequences",
  coveragePoints: "Mapillary Images",
};

export function setMapillaryLabels(next: Partial<MapillaryLabels>): void {
  labels = { ...labels, ...next };
  if (!panelContainer) return;
  // With a live viewer, only refresh the static text nodes — rebuilding would
  // tear down the mapillary-js WebGL viewer and lose the user's current photo
  // just to update hint/button copy. Otherwise (token prompt showing) a full
  // rebuild is cheap and picks up every translated string.
  if (viewer) updatePanelText();
  else buildPanel(panelContainer);
}

function updatePanelText(): void {
  if (hintEl) hintEl.textContent = labels.hint;
  if (settingsButtonEl) settingsButtonEl.textContent = labels.tokenLabel;
}

// ---------------------------------------------------------------------------
// Access token resolution
// ---------------------------------------------------------------------------

function readEnvToken(): string | undefined {
  const buildEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  const runtimeEnv = typeof window === "undefined" ? undefined : window.__GEOLIBRE_RUNTIME_ENV__;
  const env = { ...(buildEnv ?? {}), ...(runtimeEnv ?? {}) };
  return env.VITE_MAPILLARY_ACCESS_TOKEN?.trim() || undefined;
}

/** A token the user pasted into the panel overrides the build/runtime default. */
function readUserToken(): string | undefined {
  return appRef?.credentials?.get(TOKEN_CREDENTIAL_NAME).trim() || undefined;
}

function activeToken(): string | undefined {
  return readUserToken() ?? readEnvToken();
}

function saveUserToken(token: string): void {
  // The result is ignored: on a failed write the host keeps the token for this
  // session and raises the credential-storage warning on desktop.
  appRef?.credentials?.set(TOKEN_CREDENTIAL_NAME, token);
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let map: MapLibreMap | null = null;
let appRef: GeoLibreAppAPI | null = null;
let isGlobeMode = false;
let unregisterPanel: (() => void) | null = null;
let unsubscribeBasemap: (() => void) | null = null;

let panelContainer: HTMLElement | null = null;
let viewerContainer: HTMLElement | null = null;
let viewer: MapillaryViewer | null = null;
// A mount in flight, so overlapping mountViewer() calls await it instead of
// racing to construct a second Viewer (which would leak a WebGL context).
let viewerMounting: Promise<void> | null = null;
// Watches the viewer container so the WebGL viewer re-fits when the (resizable)
// panel changes size — mapillary-js does not auto-detect container resizes.
let viewerResizeObserver: ResizeObserver | null = null;
// The live text nodes, so a language change refreshes copy in place instead of
// tearing down and remounting the viewer.
let hintEl: HTMLElement | null = null;
let settingsButtonEl: HTMLButtonElement | null = null;
// An image the user clicked before the viewer finished mounting.
let pendingImageId: string | null = null;
let highlightedSequenceId: string | null = null;
/** Displayed globe sequence highlight keyed by `${sequenceId}|${z}/${x}/${y}` (or `sequenceId`). */
let highlightedSequenceKey: string | null = null;
/** Pending globe sequence highlight keyed by `${sequenceId}|${z}/${x}/${y}`. */
let pendingGlobeSequenceKey: string | null = null;
let globeSequenceToken = 0;

let clickHandler: ((event: MapLayerMouseEvent) => void) | null = null;
let dblclickHandler: ((event: MapLayerMouseEvent) => void) | null = null;
let enterHandler: (() => void) | null = null;
let leaveHandler: (() => void) | null = null;
let globeClickHandler: ((event: MapMouseEvent) => void) | null = null;
let globeDblclickHandler: ((event: MapMouseEvent) => void) | null = null;
let globeMoveHandler: (() => void) | null = null;
let globePickToken = 0;
let globeTileSession = 0;
let globeTileAbortController: AbortController | null = null;
// Bounded in-memory MVT cache for globe-mode click picking, keyed by
// `${token}:${z}/${x}/${y}`.
const globeTileCache = new Map<string, Uint8Array | null>();

// Where the floating viewer panel docks; drives the Plugins-menu position submenu.
let panelPosition: GeoLibreMapControlPosition = "top-left";

// ---------------------------------------------------------------------------
// Slippy-tile helpers & globe-mode MVT picking
// ---------------------------------------------------------------------------

export interface SlippyTileCoord {
  z: number;
  x: number;
  y: number;
}

export interface MapillaryTilePickResult {
  feature: GeoJSON.Feature<GeoJSON.Point>;
  sequenceFeatures: GeoJSON.Feature[];
  distancePx: number;
}

/** Convert a WGS84 longitude/latitude and integer zoom into XYZ slippy-tile coordinates. */
export function lngLatToSlippyTile(lng: number, lat: number, zoom: number): SlippyTileCoord {
  const z = Math.max(0, Math.floor(Number.isFinite(zoom) ? zoom : 0));
  const n = 2 ** z;
  const wrappedLng = ((((lng + 180) % 360) + 360) % 360) - 180;
  const clampedLat = Math.max(-WEB_MERCATOR_MAX_LAT, Math.min(WEB_MERCATOR_MAX_LAT, lat));
  const latRad = (clampedLat * Math.PI) / 180;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((wrappedLng + 180) / 360) * n)));
  const y = Math.max(
    0,
    Math.min(n - 1, Math.floor(((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n)),
  );
  return { z, x, y };
}

function extractSequenceFeaturesFromVectorTile(
  vectorTile: VectorTile,
  tile: SlippyTileCoord,
  sequenceId: string,
): GeoJSON.Feature[] {
  const sequenceFeatures: GeoJSON.Feature[] = [];
  let sequenceLayer: VectorTile["layers"][string] | undefined;
  try {
    sequenceLayer = vectorTile.layers.sequence;
  } catch {
    return sequenceFeatures;
  }
  if (!sequenceLayer) return sequenceFeatures;
  for (let i = 0; i < sequenceLayer.length; i += 1) {
    try {
      const vectorFeature = sequenceLayer.feature(i);
      const rawId = vectorFeature.properties?.id ?? vectorFeature.id;
      if (rawId != null && String(rawId) === sequenceId) {
        sequenceFeatures.push(vectorFeature.toGeoJSON(tile.x, tile.y, tile.z) as GeoJSON.Feature);
      }
    } catch {
      // Skip malformed sequence features instead of failing the whole tile.
    }
  }
  return sequenceFeatures;
}

function extractMapillarySequenceFeatures(
  tileData: ArrayBuffer | Uint8Array,
  tile: SlippyTileCoord,
  sequenceId: string,
): GeoJSON.Feature[] {
  const bytes = tileData instanceof Uint8Array ? tileData : new Uint8Array(tileData);
  if (bytes.byteLength === 0) return [];
  let vectorTile: VectorTile;
  try {
    vectorTile = new VectorTile(new PbfReader(bytes));
  } catch {
    return [];
  }
  return extractSequenceFeaturesFromVectorTile(vectorTile, tile, sequenceId);
}

/**
 * Decode a Mapillary MVT coverage tile and find the closest image/overview
 * point to `clickPoint` within `maxDistancePx`, along with any matching
 * `sequence` geometry features from the same tile.
 */
export function pickMapillaryTileFeature(
  tileData: ArrayBuffer | Uint8Array,
  tile: SlippyTileCoord,
  clickPoint: { x: number; y: number },
  project: (lngLat: [number, number]) => { x: number; y: number },
  maxDistancePx = GLOBE_PICK_TOLERANCE_PX,
): MapillaryTilePickResult | null {
  const bytes = tileData instanceof Uint8Array ? tileData : new Uint8Array(tileData);
  if (bytes.byteLength === 0) return null;

  let vectorTile: VectorTile;
  try {
    vectorTile = new VectorTile(new PbfReader(bytes));
  } catch {
    return null;
  }

  let bestFeature: GeoJSON.Feature<GeoJSON.Point> | null = null;
  let bestDist = Infinity;

  for (const layerName of ["image", "overview"] as const) {
    let layer: VectorTile["layers"][string] | undefined;
    try {
      layer = vectorTile.layers[layerName];
    } catch {
      continue;
    }
    if (!layer) continue;
    for (let i = 0; i < layer.length; i += 1) {
      let vectorFeature: ReturnType<typeof layer.feature>;
      let geojson: ReturnType<typeof vectorFeature.toGeoJSON>;
      try {
        vectorFeature = layer.feature(i);
        geojson = vectorFeature.toGeoJSON(tile.x, tile.y, tile.z);
      } catch {
        continue;
      }
      if (geojson.geometry?.type !== "Point") continue;
      const [lng, lat] = geojson.geometry.coordinates;
      if (typeof lng !== "number" || typeof lat !== "number") continue;
      const projected = project([lng, lat]);
      if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y)) continue;
      const dist = Math.hypot(projected.x - clickPoint.x, projected.y - clickPoint.y);
      if (dist <= maxDistancePx && dist < bestDist) {
        const properties: Record<string, unknown> = {
          ...(geojson.properties ?? {}),
        };
        if (properties.id == null && properties.image_id == null && vectorFeature.id != null) {
          properties.id = vectorFeature.id;
        }
        bestFeature = {
          type: "Feature",
          geometry: geojson.geometry,
          properties,
        };
        bestDist = dist;
      }
    }
  }

  if (!bestFeature) return null;

  const sequenceId = sequenceIdFromFeature(bestFeature);
  const sequenceFeatures = sequenceId
    ? extractSequenceFeaturesFromVectorTile(vectorTile, tile, sequenceId)
    : [];

  return { feature: bestFeature, sequenceFeatures, distancePx: bestDist };
}

function coverageTileUrl(token: string, tile?: SlippyTileCoord): string {
  const base = tile
    ? COVERAGE_TILE_BASE.replace("{z}", String(tile.z))
        .replace("{x}", String(tile.x))
        .replace("{y}", String(tile.y))
    : COVERAGE_TILE_BASE;
  return `${base}?access_token=${encodeURIComponent(token)}`;
}

function beginGlobeTileSession(): void {
  globeTileSession += 1;
  globeTileAbortController?.abort();
  globeTileAbortController = typeof AbortController !== "undefined" ? new AbortController() : null;
  globeTileCache.clear();
}

function resetGlobeTileSession(): void {
  globeTileSession += 1;
  globeTileAbortController?.abort();
  globeTileAbortController = null;
  globeTileCache.clear();
}

function setCachedGlobeTile(key: string, value: Uint8Array | null): void {
  if (globeTileCache.has(key)) globeTileCache.delete(key);
  else if (globeTileCache.size >= TILE_CACHE_MAX_ENTRIES) {
    const oldest = globeTileCache.keys().next().value;
    if (oldest !== undefined) globeTileCache.delete(oldest);
  }
  globeTileCache.set(key, value);
}

async function fetchGlobeCoverageTile(
  token: string,
  tile: SlippyTileCoord,
): Promise<Uint8Array | null> {
  const session = globeTileSession;
  const key = `${token}:${tile.z}/${tile.x}/${tile.y}`;
  if (globeTileCache.has(key)) {
    const cached = globeTileCache.get(key) ?? null;
    // Refresh LRU position.
    globeTileCache.delete(key);
    globeTileCache.set(key, cached);
    return cached;
  }
  const signal = globeTileAbortController?.signal;
  try {
    const response = await fetch(coverageTileUrl(token, tile), signal ? { signal } : undefined);
    if (session !== globeTileSession || !map) return null;
    if (response.status === 204 || response.status === 404) {
      setCachedGlobeTile(key, null);
      return null;
    }
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (session !== globeTileSession || !map) return null;
    setCachedGlobeTile(key, bytes);
    return bytes;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Coverage layers
// ---------------------------------------------------------------------------

function emptyCollection(): GeoJSON.FeatureCollection {
  return { type: "FeatureCollection", features: [] };
}

function addCoverage(activeMap: MapLibreMap): void {
  const token = activeToken();
  if (!token) return; // Nothing to request until a token exists.

  const tileUrl = coverageTileUrl(token);

  if (!activeMap.getSource(SOURCE_ID)) {
    activeMap.addSource(SOURCE_ID, {
      type: "vector",
      tiles: [tileUrl],
      // No `minzoom` floor: the coverage renders at every zoom level (the tile
      // server serves the sequence overview at low zooms), instead of vanishing
      // below z6.
      maxzoom: COVERAGE_MAX_ZOOM,
      attribution: ATTRIBUTION,
    });
  }

  if (!activeMap.getLayer(SEQUENCE_LAYER_ID)) {
    activeMap.addLayer({
      id: SEQUENCE_LAYER_ID,
      type: "line",
      source: SOURCE_ID,
      "source-layer": "sequence",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": COVERAGE_COLOR,
        "line-width": ["interpolate", ["linear"], ["zoom"], 6, 1, 14, 2.5],
        "line-opacity": 0.85,
      },
    });
  }

  // A wider magenta line drawn over the base sequence, filtered to the selected
  // image's sequence so the whole track lights up when a point is viewed,
  // mirroring mapillary.com/app. Starts filtered to nothing.
  if (!activeMap.getLayer(SEQUENCE_HIGHLIGHT_LAYER_ID)) {
    activeMap.addLayer({
      id: SEQUENCE_HIGHLIGHT_LAYER_ID,
      type: "line",
      source: SOURCE_ID,
      "source-layer": "sequence",
      filter: ["==", ["get", "id"], "__none__"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": SEQUENCE_HIGHLIGHT_COLOR,
        "line-width": ["interpolate", ["linear"], ["zoom"], 6, 2, 14, 4],
        "line-opacity": 0.95,
      },
    });
  }

  // Low-zoom sampled points so coverage shows as points even where Mapillary
  // serves no sequence lines (below z6). Handed off to the full-resolution image
  // layer at POINT_MIN_ZOOM.
  if (!activeMap.getLayer(OVERVIEW_LAYER_ID)) {
    activeMap.addLayer({
      id: OVERVIEW_LAYER_ID,
      type: "circle",
      source: SOURCE_ID,
      "source-layer": "overview",
      maxzoom: POINT_MIN_ZOOM,
      paint: {
        "circle-color": COVERAGE_COLOR,
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 1.5, 13, 3],
        "circle-opacity": 0.85,
      },
    });
  }

  // Full-resolution image points once zoomed in.
  if (!activeMap.getLayer(IMAGE_LAYER_ID)) {
    activeMap.addLayer({
      id: IMAGE_LAYER_ID,
      type: "circle",
      source: SOURCE_ID,
      "source-layer": "image",
      minzoom: POINT_MIN_ZOOM,
      paint: {
        "circle-color": COVERAGE_COLOR,
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 14, 4, 20, 7],
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 1,
      },
    });
  }

  if (isGlobeMode) {
    if (!activeMap.getSource(SELECTED_SEQUENCE_SOURCE_ID)) {
      activeMap.addSource(SELECTED_SEQUENCE_SOURCE_ID, {
        type: "geojson",
        data: emptyCollection(),
      });
    }
    if (!activeMap.getLayer(SELECTED_SEQUENCE_LAYER_ID)) {
      activeMap.addLayer({
        id: SELECTED_SEQUENCE_LAYER_ID,
        type: "line",
        source: SELECTED_SEQUENCE_SOURCE_ID,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": SEQUENCE_HIGHLIGHT_COLOR,
          "line-width": 4,
          "line-opacity": 0.95,
        },
      });
    }
  }

  if (!activeMap.getSource(SELECTED_SOURCE_ID)) {
    activeMap.addSource(SELECTED_SOURCE_ID, {
      type: "geojson",
      data: emptyCollection(),
    });
  }
  if (!activeMap.getLayer(SELECTED_LAYER_ID)) {
    activeMap.addLayer({
      id: SELECTED_LAYER_ID,
      type: "circle",
      source: SELECTED_SOURCE_ID,
      paint: {
        "circle-color": SELECTED_COLOR,
        "circle-radius": 8,
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 2,
      },
    });
  }

  // Surface the coverage as two first-class Layers-panel entries (sequence lines
  // and image points) so each can be shown/hidden, reordered, and restyled on
  // its own. The layer-sync drives the paint from these store styles (no
  // controlOwnsPaint), so the Style panel's controls apply. The points sit above
  // the lines, matching the on-map draw order.
  appRef?.registerExternalNativeLayer?.({
    id: LINES_STORE_LAYER_ID,
    name: labels.coverageLines,
    type: "vector-tiles",
    source: {
      type: "vector",
      tiles: [tileUrl],
      maxzoom: COVERAGE_MAX_ZOOM,
      sourceLayer: "sequence",
    },
    nativeLayerIds: [SEQUENCE_LAYER_ID],
    sourceIds: [SOURCE_ID],
    opacity: 0.9,
    // Lines take their colour/width from the stroke (outline) style.
    style: { strokeColor: COVERAGE_COLOR, strokeWidth: 2 },
    metadata: { [DRAPE_AS_VECTOR_TILES]: true },
  });
  appRef?.registerExternalNativeLayer?.({
    id: POINTS_STORE_LAYER_ID,
    name: labels.coveragePoints,
    type: "vector-tiles",
    source: {
      type: "vector",
      tiles: [tileUrl],
      maxzoom: COVERAGE_MAX_ZOOM,
      sourceLayers: ["overview", "image"],
    },
    // Overview (low zoom) + image (high zoom) so the points span every zoom.
    nativeLayerIds: [OVERVIEW_LAYER_ID, IMAGE_LAYER_ID],
    sourceIds: [SOURCE_ID],
    opacity: 0.9,
    // Points: green fill with a thin white outline. A small radius keeps the
    // dense low-zoom overview points from smothering the map (the radius is
    // shared with the high-zoom image points, which read fine at this size).
    style: {
      fillColor: COVERAGE_COLOR,
      circleRadius: 3,
      strokeColor: "#ffffff",
      strokeWidth: 1,
      fillOpacity: 0.9,
    },
    metadata: { [DRAPE_AS_VECTOR_TILES]: true },
  });
}

function removeCoverage(activeMap: MapLibreMap): void {
  globePickToken += 1;
  globeSequenceToken += 1;
  highlightedSequenceId = null;
  highlightedSequenceKey = null;
  pendingGlobeSequenceKey = null;
  resetGlobeTileSession();
  appRef?.unregisterExternalNativeLayer?.(LINES_STORE_LAYER_ID);
  appRef?.unregisterExternalNativeLayer?.(POINTS_STORE_LAYER_ID);
  for (const id of [
    SELECTED_LAYER_ID,
    SELECTED_SEQUENCE_LAYER_ID,
    SEQUENCE_HIGHLIGHT_LAYER_ID,
    IMAGE_LAYER_ID,
    OVERVIEW_LAYER_ID,
    SEQUENCE_LAYER_ID,
  ]) {
    if (activeMap.getLayer(id)) activeMap.removeLayer(id);
  }
  if (activeMap.getSource(SELECTED_SOURCE_ID)) activeMap.removeSource(SELECTED_SOURCE_ID);
  if (activeMap.getSource(SELECTED_SEQUENCE_SOURCE_ID)) {
    activeMap.removeSource(SELECTED_SEQUENCE_SOURCE_ID);
  }
  if (activeMap.getSource(SOURCE_ID)) activeMap.removeSource(SOURCE_ID);
}

/** Re-add the coverage source with a fresh token (the token is baked into the
 * tile URL, so a token change means a source rebuild). */
function refreshCoverage(): void {
  if (!map) return;
  removeCoverage(map);
  if (isGlobeMode) beginGlobeTileSession();
  addCoverage(map);
}

function setSelectedMarker(lngLat: { lng: number; lat: number } | null): void {
  if (!map) return;
  const source = map.getSource(SELECTED_SOURCE_ID) as GeoJSONSource | undefined;
  if (!source) return;
  updateGeoJsonSourceData(
    source,
    lngLat
      ? {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: {
                type: "Point",
                coordinates: [lngLat.lng, lngLat.lat],
              },
              properties: {},
            },
          ],
        }
      : emptyCollection(),
  );
  raiseSelectionLayers();
}

function setSelectedSequenceOverlay(features: GeoJSON.Feature[]): void {
  if (!map) return;
  const source = map.getSource(SELECTED_SEQUENCE_SOURCE_ID) as GeoJSONSource | undefined;
  if (!source) return;
  updateGeoJsonSourceData(
    source,
    features.length > 0 ? { type: "FeatureCollection", features } : emptyCollection(),
  );
  raiseSelectionLayers();
}

/** Compute the slippy tile and pending-fetch key for a globe sequence highlight. */
function globeSequenceTileTarget(
  activeMap: MapLibreMap,
  sequenceId: string,
  lngLat: { lng: number; lat: number },
): { tile: SlippyTileCoord; key: string } {
  const zoom = Math.min(
    COVERAGE_MAX_ZOOM,
    Math.max(SEQUENCE_MIN_ZOOM, Math.floor(activeMap.getZoom())),
  );
  const tile = lngLatToSlippyTile(lngLat.lng, lngLat.lat, zoom);
  return { tile, key: `${sequenceId}|${tile.z}/${tile.x}/${tile.y}` };
}

/** Fetch `tile` on the globe and highlight `sequenceId` if still current. */
function resolveGlobeSequenceHighlight(
  activeMap: MapLibreMap,
  sequenceId: string,
  tile: SlippyTileCoord,
  pendingKey: string,
): void {
  const token = activeToken();
  if (!token) return;
  const seqToken = ++globeSequenceToken;
  pendingGlobeSequenceKey = pendingKey;
  void fetchGlobeCoverageTile(token, tile).then((tileData) => {
    if (seqToken !== globeSequenceToken || map !== activeMap || !isGlobeMode) {
      return;
    }
    pendingGlobeSequenceKey = null;
    if (!tileData) return;
    const features = extractMapillarySequenceFeatures(tileData, tile, sequenceId);
    if (features.length > 0) {
      highlightedSequenceId = sequenceId;
      highlightedSequenceKey = pendingKey;
      setSelectedSequenceOverlay(features);
    }
  });
}

/** Light up the selected image's whole sequence (or clear it with null). */
function highlightSequence(
  sequenceId: string | null,
  sequenceFeatures?: GeoJSON.Feature[],
  lngLat?: { lng: number; lat: number },
): void {
  if (!map) return;
  if (isGlobeMode) {
    if (sequenceFeatures !== undefined) {
      const target =
        sequenceId && lngLat ? globeSequenceTileTarget(map, sequenceId, lngLat) : null;
      globeSequenceToken += 1;
      pendingGlobeSequenceKey = null;
      highlightedSequenceId = sequenceFeatures.length > 0 ? sequenceId : null;
      highlightedSequenceKey =
        sequenceFeatures.length > 0 ? (target?.key ?? sequenceId) : null;
      setSelectedSequenceOverlay(sequenceFeatures);
    } else if (!sequenceId) {
      globeSequenceToken += 1;
      pendingGlobeSequenceKey = null;
      highlightedSequenceId = null;
      highlightedSequenceKey = null;
      setSelectedSequenceOverlay([]);
    } else {
      const target = lngLat ? globeSequenceTileTarget(map, sequenceId, lngLat) : null;
      const alreadyDisplayed = target
        ? highlightedSequenceKey === target.key
        : highlightedSequenceId === sequenceId;
      if (!alreadyDisplayed) {
        const alreadyPending = target
          ? pendingGlobeSequenceKey === target.key
          : pendingGlobeSequenceKey !== null && pendingGlobeSequenceKey.startsWith(`${sequenceId}|`);
        if (!alreadyPending) {
          globeSequenceToken += 1;
          pendingGlobeSequenceKey = null;
          highlightedSequenceId = null;
          highlightedSequenceKey = null;
          setSelectedSequenceOverlay([]);
          if (target) resolveGlobeSequenceHighlight(map, sequenceId, target.tile, target.key);
        }
      }
    }
    return;
  }
  if (!map.getLayer(SEQUENCE_HIGHLIGHT_LAYER_ID)) return;
  map.setFilter(SEQUENCE_HIGHLIGHT_LAYER_ID, ["==", ["get", "id"], sequenceId ?? "__none__"]);
  raiseSelectionLayers();
}

/**
 * Keep the highlight and orange marker above the coverage layers. Reordering the
 * coverage entry from the Layers panel can otherwise slip a coverage layer above
 * them and bury the selection.
 */
function raiseSelectionLayers(): void {
  if (!map) return;
  if (map.getLayer(SEQUENCE_HIGHLIGHT_LAYER_ID)) map.moveLayer(SEQUENCE_HIGHLIGHT_LAYER_ID);
  if (map.getLayer(SELECTED_SEQUENCE_LAYER_ID)) map.moveLayer(SELECTED_SEQUENCE_LAYER_ID);
  if (map.getLayer(SELECTED_LAYER_ID)) map.moveLayer(SELECTED_LAYER_ID);
}

// ---------------------------------------------------------------------------
// Click handling
// ---------------------------------------------------------------------------

function imageIdFromFeature(
  feature: MapGeoJSONFeature | GeoJSON.Feature | undefined,
): string | null {
  const raw = feature?.properties?.id ?? feature?.properties?.image_id;
  return raw == null ? null : String(raw);
}

/** The point geometry of a clicked coverage feature, so the marker lands on it. */
function pointFromFeature(
  feature: MapGeoJSONFeature | GeoJSON.Feature | undefined,
): { lng: number; lat: number } | null {
  if (feature?.geometry?.type !== "Point") return null;
  const [lng, lat] = feature.geometry.coordinates;
  return typeof lng === "number" && typeof lat === "number" ? { lng, lat } : null;
}

/** The sequence id a clicked coverage feature belongs to (vector-tile property). */
function sequenceIdFromFeature(
  feature: MapGeoJSONFeature | GeoJSON.Feature | undefined,
): string | null {
  const raw = feature?.properties?.sequence_id ?? feature?.properties?.sequenceId;
  return raw == null ? null : String(raw);
}

/** Select the coverage feature under the pointer: mark it and open the viewer. */
function selectFeature(
  feature: MapGeoJSONFeature | GeoJSON.Feature | undefined,
  sequenceFeatures?: GeoJSON.Feature[],
): void {
  const id = imageIdFromFeature(feature);
  if (!id) return;
  // Drop the orange marker on the exact clicked point immediately (the viewer's
  // `image` event later refines it to the image's computed location), so a click
  // visibly selects the point the user aimed at instead of a nearby one.
  const point = pointFromFeature(feature);
  if (point) setSelectedMarker(point);
  // Highlight the clicked point's sequence straight from the vector data, so
  // switching to a new track clears the old highlight and lights the new one
  // even if the viewer's image event is slow or the navigation is superseded.
  highlightSequence(sequenceIdFromFeature(feature), sequenceFeatures, point ?? undefined);
  showImage(id);
}

function isPointsLayerVisible(): boolean {
  const pointsLayer = useAppStore
    .getState()
    .layers.find((layer) => layer.id === POINTS_STORE_LAYER_ID);
  return !pointsLayer || pointsLayer.visible;
}

async function handleGlobeClick(activeMap: MapLibreMap, event: MapMouseEvent): Promise<void> {
  const token = activeToken();
  if (!token || !event.lngLat || !event.point) return;
  if (!isPointsLayerVisible()) return;

  const zoom = Math.min(COVERAGE_MAX_ZOOM, Math.max(0, Math.floor(activeMap.getZoom())));
  const clickLngLat: [number, number] = [event.lngLat.lng, event.lngLat.lat];
  const clickProjected = activeMap.project(clickLngLat);
  const tile = lngLatToSlippyTile(event.lngLat.lng, event.lngLat.lat, zoom);
  const pickToken = ++globePickToken;
  const tileData = await fetchGlobeCoverageTile(token, tile);
  if (!tileData || pickToken !== globePickToken || map !== activeMap) return;
  if (!isPointsLayerVisible()) return;

  const afterProjected = activeMap.project(clickLngLat);
  if (
    !Number.isFinite(clickProjected.x) ||
    !Number.isFinite(clickProjected.y) ||
    !Number.isFinite(afterProjected.x) ||
    !Number.isFinite(afterProjected.y) ||
    Math.hypot(afterProjected.x - clickProjected.x, afterProjected.y - clickProjected.y) >
      GLOBE_CAMERA_DRIFT_TOLERANCE_PX
  ) {
    return;
  }

  const picked = pickMapillaryTileFeature(tileData, tile, event.point, (lngLat) =>
    activeMap.project(lngLat),
  );
  if (!picked) return;
  selectFeature(picked.feature, picked.sequenceFeatures);
}

function attachInteractions(activeMap: MapLibreMap): void {
  if (isGlobeMode) {
    globeClickHandler = (event: MapMouseEvent) => {
      void handleGlobeClick(activeMap, event);
    };
    globeDblclickHandler = (event: MapMouseEvent) => {
      event.preventDefault();
      void handleGlobeClick(activeMap, event);
    };
    globeMoveHandler = () => {
      globePickToken += 1;
    };
    activeMap.on("click", globeClickHandler);
    activeMap.on("dblclick", globeDblclickHandler);
    activeMap.on("movestart", globeMoveHandler);
    activeMap.on("move", globeMoveHandler);
    return;
  }

  clickHandler = (event: MapLayerMouseEvent) => {
    selectFeature(event.features?.[0]);
  };
  // Double-clicking a coverage point should select it, not zoom the map. Without
  // this, the default double-click zoom recenters the map between the two clicks
  // so the second one lands on a neighbouring point — the "orange point appears
  // nearby" bug. preventDefault() suppresses the zoom and we select explicitly.
  dblclickHandler = (event: MapLayerMouseEvent) => {
    event.preventDefault();
    selectFeature(event.features?.[0]);
  };
  enterHandler = () => {
    activeMap.getCanvas().style.cursor = "pointer";
  };
  leaveHandler = () => {
    activeMap.getCanvas().style.cursor = "";
  };
  for (const layerId of CLICKABLE_LAYER_IDS) {
    activeMap.on("click", layerId, clickHandler);
    activeMap.on("dblclick", layerId, dblclickHandler);
    activeMap.on("mouseenter", layerId, enterHandler);
    activeMap.on("mouseleave", layerId, leaveHandler);
  }
}

function detachInteractions(activeMap: MapLibreMap): void {
  if (globeClickHandler) activeMap.off("click", globeClickHandler);
  if (globeDblclickHandler) activeMap.off("dblclick", globeDblclickHandler);
  if (globeMoveHandler) {
    activeMap.off("movestart", globeMoveHandler);
    activeMap.off("move", globeMoveHandler);
  }
  globeClickHandler = null;
  globeDblclickHandler = null;
  globeMoveHandler = null;
  globePickToken += 1;

  for (const layerId of CLICKABLE_LAYER_IDS) {
    if (clickHandler) activeMap.off("click", layerId, clickHandler);
    if (dblclickHandler) activeMap.off("dblclick", layerId, dblclickHandler);
    if (enterHandler) activeMap.off("mouseenter", layerId, enterHandler);
    if (leaveHandler) activeMap.off("mouseleave", layerId, leaveHandler);
  }
  const canvas = activeMap.getCanvas?.();
  if (canvas) canvas.style.cursor = "";
  clickHandler = null;
  dblclickHandler = null;
  enterHandler = null;
  leaveHandler = null;
}

/** Open the viewer panel (mounting it if needed) and navigate to an image. */
function showImage(imageId: string): void {
  pendingImageId = imageId;
  if (viewer) {
    // Drive the photo/marker/highlight off the resolved image so a cross-track
    // jump updates even if the `image` event is missed; ignore the result when a
    // newer click has superseded this navigation.
    void viewer
      .moveTo(imageId)
      .then((image) => {
        if (pendingImageId === imageId) applyCurrentImage(image);
      })
      .catch(() => {
        /* navigation to a removed/blocked image can reject; ignore */
      });
    return;
  }
  // The panel's render callback mounts the viewer and consumes pendingImageId.
  appRef?.openFloatingPanel?.(PANEL_ID);
}

// ---------------------------------------------------------------------------
// Panel + viewer
// ---------------------------------------------------------------------------

function styleButton(button: HTMLButtonElement): void {
  // The theme tokens are HSL channel triplets (shadcn convention), so they must
  // be wrapped in hsl(); using them bare (var(--primary)) yields an invalid value
  // that drops the border/background entirely.
  button.style.cssText =
    "padding:6px 10px;border-radius:6px;border:1px solid hsl(var(--primary));" +
    "background:hsl(var(--primary));color:hsl(var(--primary-foreground));" +
    "font-size:12px;cursor:pointer;white-space:nowrap;";
}

function buildPanel(container: HTMLElement): void {
  // Dispose any viewer bound to the DOM we are about to replace so a rebuild
  // (e.g. a language change) does not strand a live Viewer on a detached node.
  destroyViewer();
  container.innerHTML = "";
  // Fill the (resizable) card height so the viewer grows/shrinks with the panel.
  container.style.cssText =
    "display:flex;flex-direction:column;gap:8px;padding:8px;font-size:12px;" +
    "height:100%;box-sizing:border-box;background:transparent;" +
    "color:hsl(var(--popover-foreground));";

  const hint = document.createElement("div");
  hint.textContent = labels.hint;
  hint.style.cssText = "opacity:0.8;line-height:1.4;flex:0 0 auto;";
  hintEl = hint;
  container.appendChild(hint);

  // The mapillary-js viewer mounts into this element. It flexes to fill the
  // space between the hint and footer so a taller panel yields a taller viewer.
  const view = document.createElement("div");
  view.style.cssText =
    "position:relative;width:100%;flex:1 1 auto;min-height:160px;" +
    "border-radius:8px;overflow:hidden;background:#000;";
  viewerContainer = view;
  container.appendChild(view);

  if (activeToken()) {
    void mountViewer();
  } else {
    renderTokenPrompt(view);
  }

  container.appendChild(buildFooter());
}

function renderTokenPrompt(host: HTMLElement): void {
  host.style.background = "hsl(var(--muted))";
  const wrap = document.createElement("div");
  wrap.style.cssText =
    "display:flex;flex-direction:column;gap:8px;padding:16px;height:100%;" +
    "box-sizing:border-box;justify-content:center;color:hsl(var(--popover-foreground));";

  const msg = document.createElement("div");
  msg.textContent = labels.noToken;
  msg.style.cssText = "line-height:1.4;";
  wrap.appendChild(msg);

  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:6px;";
  const input = document.createElement("input");
  // A token is a secret: mask it (so a previously saved token opened from the
  // settings link shows as dots, and typing a new one is masked too).
  input.type = "password";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = labels.tokenPlaceholder;
  input.value = readUserToken() ?? "";
  input.style.cssText =
    "flex:1;min-width:0;padding:6px 8px;border-radius:6px;font-size:12px;" +
    "border:1px solid hsl(var(--border));background:hsl(var(--background));" +
    "color:hsl(var(--foreground));";
  const save = document.createElement("button");
  save.type = "button";
  save.textContent = labels.tokenSave;
  styleButton(save);
  const commit = () => {
    const token = input.value.trim();
    if (!token) return;
    saveUserToken(token);
    refreshCoverage();
    if (panelContainer) buildPanel(panelContainer);
  };
  save.addEventListener("click", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") commit();
  });
  row.appendChild(input);
  row.appendChild(save);
  wrap.appendChild(row);

  const help = document.createElement("a");
  help.href = "https://www.mapillary.com/dashboard/developers";
  help.target = "_blank";
  help.rel = "noopener noreferrer";
  help.textContent = labels.tokenHelp;
  help.style.cssText = "font-size:11px;color:hsl(var(--primary));";
  wrap.appendChild(help);

  host.appendChild(wrap);
}

function buildFooter(): HTMLElement {
  const footer = document.createElement("div");
  footer.style.cssText =
    "display:flex;align-items:center;justify-content:space-between;gap:8px;" +
    "flex:0 0 auto;font-size:11px;opacity:0.75;";

  const attribution = document.createElement("div");
  // Required by the Mapillary developer terms: visible logo/name linking back.
  attribution.innerHTML = ATTRIBUTION + " · CC BY-SA";
  footer.appendChild(attribution);

  // Let the user swap in their own token even after one is already active.
  const settings = document.createElement("button");
  settings.type = "button";
  settings.textContent = labels.tokenLabel;
  settingsButtonEl = settings;
  settings.style.cssText =
    "background:transparent;border:1px solid hsl(var(--border));border-radius:6px;" +
    "color:hsl(var(--primary));cursor:pointer;font-size:11px;padding:3px 8px;" +
    "white-space:nowrap;";
  settings.addEventListener("click", () => {
    if (viewerContainer) {
      destroyViewer();
      viewerContainer.innerHTML = "";
      renderTokenPrompt(viewerContainer);
    }
  });
  footer.appendChild(settings);

  return footer;
}

function mountViewer(): Promise<void> {
  if (viewer) return Promise.resolve();
  // Coalesce overlapping calls: a rapid rebuild (e.g. two buildPanel runs)
  // could otherwise both pass the `viewer` guard before the dynamic import
  // resolves and construct two Viewers, leaking the first.
  if (viewerMounting) return viewerMounting;
  viewerMounting = doMountViewer().finally(() => {
    viewerMounting = null;
  });
  return viewerMounting;
}

async function doMountViewer(): Promise<void> {
  const token = activeToken();
  if (!token || !viewerContainer) return;
  try {
    const { Viewer } = await import("mapillary-js");
    // The panel may have been torn down (or a viewer already mounted) while the
    // dynamic import was in flight.
    if (!viewerContainer || !activeToken() || viewer) return;
    viewer = new Viewer({
      accessToken: token,
      container: viewerContainer,
      imageId: pendingImageId ?? undefined,
    });
    // In-viewer navigation (playback, arrow keys, clicking within the photo)
    // reports the new image here; keep the map marker/highlight/centre in sync.
    viewer.on("image", (event) => applyCurrentImage(event.image));
    // Re-fit the WebGL viewer whenever its container resizes (the panel is
    // resizable), since mapillary-js does not observe container size itself.
    if (typeof ResizeObserver !== "undefined") {
      viewerResizeObserver = new ResizeObserver(() => {
        try {
          viewer?.resize();
        } catch {
          /* viewer torn down between the resize and this callback */
        }
      });
      viewerResizeObserver.observe(viewerContainer);
    }
    if (pendingImageId) {
      void viewer
        .moveTo(pendingImageId)
        .then((image) => applyCurrentImage(image))
        .catch(() => {});
    }
  } catch {
    if (viewerContainer) {
      viewerContainer.innerHTML = "";
      const err = document.createElement("div");
      err.textContent = labels.loadError;
      err.style.cssText = "color:#fff;padding:16px;font-size:12px;text-align:center;";
      viewerContainer.appendChild(err);
    }
  }
}

/** Sync the map marker, sequence highlight, and centre to the shown image. */
function applyCurrentImage(image: MapillaryImage): void {
  setSelectedMarker(image.lngLat);
  // Highlight the whole sequence the current image belongs to (#9).
  highlightSequence(image.sequenceId ?? null, undefined, image.lngLat);
  // Keep the map centred on the image as the user plays/steps through the
  // sequence, so the orange marker does not walk off-screen (#7).
  if (map && image.lngLat) {
    map.easeTo({
      center: [image.lngLat.lng, image.lngLat.lat],
      duration: 500,
    });
  }
}

/** Test seam for viewer-driven image transitions on the globe. */
export function __applyCurrentImageForTests(image: {
  lngLat: { lng: number; lat: number };
  sequenceId?: string | null;
}): void {
  applyCurrentImage(image as MapillaryImage);
}

function destroyViewer(): void {
  if (viewerResizeObserver) {
    viewerResizeObserver.disconnect();
    viewerResizeObserver = null;
  }
  if (viewer) {
    try {
      viewer.remove();
    } catch {
      /* already disposed */
    }
    viewer = null;
  }
}

let pendingIdleMap: MapLibreMap | null = null;
let pendingIdleHandler: (() => void) | null = null;

function clearPendingIdleCoverage(): void {
  if (pendingIdleMap && pendingIdleHandler) {
    pendingIdleMap.off("idle", pendingIdleHandler);
  }
  pendingIdleMap = null;
  pendingIdleHandler = null;
}

function scheduleCoverageOnIdle(activeMap: MapLibreMap): void {
  clearPendingIdleCoverage();
  const handler = () => {
    if (pendingIdleHandler === handler) {
      pendingIdleMap = null;
      pendingIdleHandler = null;
    }
    if (map !== activeMap) return;
    addCoverage(activeMap);
  };
  pendingIdleMap = activeMap;
  pendingIdleHandler = handler;
  activeMap.once("idle", handler);
}

/**
 * Add the coverage layers, deferring to the next idle if the style is still
 * loading. Calling addSource/addLayer before the style is ready throws
 * ("Style is not done loading"), which can happen when the plugin is
 * (re)activated right after a basemap swap during project restore.
 */
function ensureCoverageWhenReady(activeMap: MapLibreMap): void {
  if (activeMap.isStyleLoaded()) addCoverage(activeMap);
  else scheduleCoverageOnIdle(activeMap);
}

// A single registration object reused across re-registrations, so changing the
// dock position (which re-registers to move the card) keeps the object identity
// and does not tear down the live viewer. See setMapControlPosition.
const floatingPanelRegistration: GeoLibreFloatingPanelRegistration = {
  id: PANEL_ID,
  title: () => labels.getTitle?.() ?? labels.title,
  defaultWidth: 460,
  defaultHeight: 460,
  position: panelPosition,
  render: (container: HTMLElement) => {
    panelContainer = container;
    buildPanel(container);
    return () => {
      destroyViewer();
      viewerContainer = null;
      hintEl = null;
      settingsButtonEl = null;
      if (panelContainer === container) panelContainer = null;
    };
  },
};

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

export const maplibreMapillaryPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-mapillary"),

  // Coverage is a vector-tile source with style layers and the viewer is a
  // floating panel: nothing MapLibre-specific.

  activate: (app: GeoLibreAppAPI) => {
    const activeMap = getControlMap(app);
    if (!activeMap) return false;
    isGlobeMode = !getStyleMap(app);
    map = activeMap;
    appRef = app;
    if (isGlobeMode) beginGlobeTileSession();

    ensureCoverageWhenReady(activeMap);
    attachInteractions(activeMap);

    // A basemap switch calls setStyle on 2D style maps, which drops our
    // sources/layers; re-add them once the new style settles. On Cesium the
    // globe keeps our draped store rows across basemap swaps, so skip
    // scheduling an idle listener that would linger or re-register unnecessarily.
    unsubscribeBasemap = app.onBasemapChange(() => {
      if (!map || isGlobeMode) return;
      scheduleCoverageOnIdle(map);
    });

    floatingPanelRegistration.position = panelPosition;
    unregisterPanel = app.registerFloatingPanel?.(floatingPanelRegistration) ?? null;

    app.openFloatingPanel?.(PANEL_ID);
  },
  getMapControlPosition: () => panelPosition,
  setMapControlPosition: (app: GeoLibreAppAPI, position: GeoLibreMapControlPosition) => {
    panelPosition = position;
    floatingPanelRegistration.position = position;
    // Re-register the same object so the host re-reads its position and moves the
    // card. Identity is preserved, so the open panel's viewer is not rebuilt.
    if (unregisterPanel) {
      unregisterPanel = app.registerFloatingPanel?.(floatingPanelRegistration) ?? null;
    }
  },
  deactivate: (app: GeoLibreAppAPI) => {
    clearPendingIdleCoverage();
    unsubscribeBasemap?.();
    unsubscribeBasemap = null;
    destroyViewer();
    unregisterPanel?.();
    unregisterPanel = null;
    panelContainer = null;
    viewerContainer = null;
    hintEl = null;
    settingsButtonEl = null;
    pendingImageId = null;
    highlightedSequenceId = null;
    highlightedSequenceKey = null;
    pendingGlobeSequenceKey = null;
    globeSequenceToken += 1;
    resetGlobeTileSession();
    const activeMap = map ?? getControlMap(app);
    if (activeMap) {
      detachInteractions(activeMap);
      removeCoverage(activeMap);
    }
    map = null;
    appRef = null;
    isGlobeMode = false;
  },
};
