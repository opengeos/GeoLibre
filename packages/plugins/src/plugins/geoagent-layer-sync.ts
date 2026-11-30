import {
  DEFAULT_LAYER_STYLE,
  DRAPE_AS_VECTOR_TILES,
  type GeoLibreLayer,
  useAppStore,
} from "@geolibre/core";
import type { Feature, FeatureCollection } from "geojson";

/**
 * Mirrors the private `Overlay` record kept by MapLibreAgentTools in
 * maplibre-gl-geoagent (verified against v0.5.0). The tools instance exposes
 * these through its `overlays` Map; re-verify the shape — especially the
 * `kind` union, since a new value falls through to the raster branch in
 * `createGeoAgentStoreLayer` with no type error — when bumping the dependency.
 */
export type GeoAgentOverlayRecord = {
  kind: "geojson" | "raster" | "basemap" | "marker" | "native" | "gee";
  name: string;
  sourceIds: string[];
  layerIds: string[];
  data?: GeoJSON.GeoJSON;
  url?: string;
  style?: Record<string, unknown>;
  attribution?: string;
  sourceSpecs?: Record<string, Record<string, unknown>>;
  layerSpecs?: Array<{
    layer: {
      id: string;
      type: string;
      source?: string;
      "source-layer"?: string;
      paint?: Record<string, unknown>;
      [key: string]: unknown;
    };
    beforeId?: string;
  }>;
  geeLayerName?: string;
};

/**
 * The slice of the MapLibre map (or Cesium control facade) that GeoAgent layer
 * sync reads and updates. Structural so tests can pass lightweight fakes.
 *
 * Declared with method syntax, not function-typed properties: MapLibre v6 made
 * `set/getPaintProperty` generic over `keyof AllPaintProperties`, and under
 * `strictFunctionTypes` a function-typed property is checked contravariantly,
 * so a real `Map` stops satisfying a `(id: string, property: string, ...)`
 * slice. Methods are checked bivariantly, which accepts both a real map and a
 * test fake.
 */
export type GeoAgentSyncableMap = {
  getLayer(id: string): { type: string } | undefined;
  getSource?(
    id: string
  ): { data?: unknown; serialize?: () => unknown } | undefined;
  setLayoutProperty(id: string, property: string, value: unknown): unknown;
  setPaintProperty(id: string, property: string, value: unknown): unknown;
};

/**
 * The slice of the GeoAgent tools surface the store -> GeoAgent sync needs.
 */
export type GeoAgentSyncableTools = {
  map?: GeoAgentSyncableMap;
  removeOverlay?: (name: string) => boolean;
};

const GEOAGENT_SOURCE_KIND = "geoagent-overlay";

const NATIVE_OPACITY_PROPERTIES: Record<string, string[]> = {
  background: ["background-opacity"],
  circle: ["circle-opacity"],
  fill: ["fill-opacity"],
  "fill-extrusion": ["fill-extrusion-opacity"],
  heatmap: ["heatmap-opacity"],
  line: ["line-opacity"],
  raster: ["raster-opacity"],
  symbol: ["icon-opacity", "text-opacity"],
};

let syncedTools: GeoAgentSyncableTools | null = null;
let storeUnsubscribe: (() => void) | null = null;
// Guards the store subscriber against re-entrancy: store mutations made by
// syncGeoAgentOverlaysToStore or syncGeoAgentCommandLayerState fire the
// subscriber synchronously, which would otherwise echo removeOverlay or
// setLayoutProperty/setPaintProperty calls back at GeoAgent.
let syncingOverlaysToStore = false;
const lastSyncedSourceData = new Map<
  string,
  {
    sourceId: string;
    rawRef: unknown;
    geojson: FeatureCollection | undefined;
  }
>();

export function geoAgentStoreLayerId(overlayName: string): string {
  return `geoagent:${overlayName}`;
}

export function isGeoAgentStoreLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.metadata.sourceKind === GEOAGENT_SOURCE_KIND &&
    layer.metadata.externalNativeLayer === true
  );
}

export function geoAgentOverlayName(layer: GeoLibreLayer): string {
  return typeof layer.metadata.geoAgentOverlayName === "string"
    ? layer.metadata.geoAgentOverlayName
    : layer.name;
}

/**
 * Overlays the GeoAgent tools track that should appear in GeoLibre's layer
 * panel. Markers carry no style layers and internal records ("__terrain",
 * "__sky") are map state rather than layers, so both are excluded.
 */
function isSyncableOverlay(overlay: GeoAgentOverlayRecord): boolean {
  return (
    overlay.kind !== "marker" &&
    !overlay.name.startsWith("__") &&
    overlay.layerIds.length > 0
  );
}

export function createGeoAgentStoreLayer(
  overlay: GeoAgentOverlayRecord,
  map?: GeoAgentSyncableMap,
  reusedGeoJson?: FeatureCollection
): GeoLibreLayer {
  // Native overlays may only reference sources that already exist on the
  // map, so sourceIds can legitimately be empty; omit sourceId rather than
  // leaking `undefined` into the layer.
  const sourceId = overlay.sourceIds[0]
    ? { sourceId: overlay.sourceIds[0] }
    : {};
  const base: GeoLibreLayer = {
    id: geoAgentStoreLayerId(overlay.name),
    name: overlay.name,
    type: "raster",
    source: {
      type: "raster",
      ...sourceId,
      ...(overlay.url ? { tiles: [overlay.url] } : {}),
      ...(overlay.attribution ? { attribution: overlay.attribution } : {}),
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      externalNativeLayer: true,
      geoAgentOverlayKind: overlay.kind,
      geoAgentOverlayName: overlay.name,
      nativeLayerIds: [...overlay.layerIds],
      ...sourceId,
      sourceIds: [...overlay.sourceIds],
      sourceKind: GEOAGENT_SOURCE_KIND,
    },
    sourcePath: overlay.url ?? overlay.name,
  };

  if (overlay.kind === "geojson") {
    // URL-fetched GeoJSON overlays (`add_vector_data`) leave `overlay.data`
    // undefined while loading the fetched FeatureCollection into the map source;
    // read it back from `map.getSource(sourceId).serialize().data` so renderers
    // that draw from the store (CesiumLayerSync) get the features too.
    const sourceSpec =
      overlay.data || reusedGeoJson !== undefined
        ? undefined
        : readOverlaySourceSpec(overlay, map);
    const geojson =
      reusedGeoJson ??
      extractFeatureCollection(overlay.data) ??
      extractFeatureCollection(sourceSpec?.data);
    return {
      ...base,
      type: "geojson",
      source: {
        type: "geojson",
        ...sourceId,
        ...(overlay.url ? { url: overlay.url } : {}),
      },
      ...(geojson ? { geojson } : {}),
      style: geoJsonOverlayStyle(overlay.style ?? {}),
    };
  }

  if (overlay.kind === "native") {
    // Native overlays replay arbitrary layer specs (images, clusters,
    // choropleths, 3D buildings, ...) whose paint is agent-authored, often with
    // data-driven expressions. customLayerType makes 2D layer-sync manage
    // ordering only, so the store's generic style never clobbers that paint;
    // the GeoAgent plugin applies visibility/opacity itself. Beyond gating that
    // behavior, the value feeds map-controller's getLayerSymbolType fallback
    // for the layer control's symbol when no native layer is on the map.
    const customLayerType = overlay.layerSpecs?.[0]?.layer.type ?? "custom";
    const opacity = nativeOverlayOpacity(overlay);
    const sourceSpec = readOverlaySourceSpec(overlay, map);

    if (sourceSpec?.type === "image") {
      const url = stringValue(sourceSpec.url);
      const coordinates = parseImageCoordinates(sourceSpec.coordinates);
      if (url && coordinates) {
        return {
          ...base,
          type: "image",
          source: {
            type: "image",
            ...sourceId,
            url,
            coordinates,
          },
          opacity,
          metadata: {
            ...base.metadata,
            customLayerType,
            identifiable: false,
          },
          sourcePath: url,
        };
      }
    }

    if (sourceSpec?.type === "geojson") {
      if (sourceSpec.cluster === true) {
        const geojson = extractFeatureCollection(sourceSpec.data);
        const url =
          typeof sourceSpec.data === "string"
            ? stringValue(sourceSpec.data)
            : undefined;
        return {
          ...base,
          type: "geojson",
          source: {
            type: "geojson",
            ...sourceId,
            ...(url ? { url } : {}),
          },
          ...(geojson ? { geojson } : {}),
          opacity,
          style: clusterOverlayStyle(overlay, sourceSpec),
          metadata: {
            ...base.metadata,
            customLayerType,
            identifiable: false,
          },
          ...(url ? { sourcePath: url } : {}),
        };
      }

      // Non-clustered GeoJSON native overlays (e.g. choropleths or custom
      // fill/line/circle/symbol layers) carry agent-authored expressions. Let
      // CesiumControlHost draw them from the shadow style while the Layers
      // panel still lists them and controls their visibility and opacity.
      return {
        ...base,
        opacity,
        metadata: {
          ...base.metadata,
          customLayerType,
          identifiable: false,
          renderViaControlOverlay: true,
        },
      };
    }

    if (sourceSpec?.type === "vector") {
      const url = stringValue(sourceSpec.url);
      const tiles = stringArray(sourceSpec.tiles);
      if (url || tiles?.length) {
        const sourceLayers = distinctSourceLayers(overlay);
        const minzoom = numberValue(sourceSpec.minzoom);
        const maxzoom = numberValue(sourceSpec.maxzoom);
        return {
          ...base,
          type: "vector-tiles",
          source: {
            type: "vector",
            ...sourceId,
            ...(url ? { url } : {}),
            ...(tiles?.length ? { tiles } : {}),
            ...(sourceLayers.length === 1
              ? { sourceLayer: sourceLayers[0] }
              : sourceLayers.length > 1
              ? { sourceLayers }
              : {}),
            ...(minzoom !== undefined ? { minzoom } : {}),
            ...(maxzoom !== undefined ? { maxzoom } : {}),
          },
          opacity,
          style: vectorNativeOverlayStyle(overlay),
          metadata: {
            ...base.metadata,
            customLayerType,
            identifiable: false,
            [DRAPE_AS_VECTOR_TILES]: true,
          },
          sourcePath: url ?? tiles?.[0] ?? overlay.name,
        };
      }
    }

    return {
      ...base,
      opacity,
      metadata: {
        ...base.metadata,
        customLayerType,
        identifiable: false,
      },
    };
  }

  // raster, basemap, and gee overlays are all single raster tile layers.
  return {
    ...base,
    opacity: rasterOverlayOpacity(overlay),
    metadata: {
      ...base.metadata,
      identifiable: false,
      tileType: "raster",
      ...(overlay.url ? { tileUrl: overlay.url } : {}),
      ...(overlay.attribution ? { attribution: overlay.attribution } : {}),
    },
  };
}

/**
 * Diff the GeoAgent tools' overlay registry into the app store so the layer
 * panel lists agent-added layers. Adds new overlays, drops store layers whose
 * overlays are gone, and refreshes native ids when an overlay is re-added,
 * while leaving user-editable fields (name, visibility, opacity, style)
 * untouched on existing layers.
 */
export function syncGeoAgentOverlaysToStore(
  overlays: ReadonlyMap<string, GeoAgentOverlayRecord> | undefined,
  map?: GeoAgentSyncableMap
): void {
  if (!overlays) return;

  const activeMap = map ?? syncedTools?.map;
  const syncable = Array.from(overlays.values()).filter(isSyncableOverlay);
  const syncableIds = new Set(
    syncable.map((overlay) => geoAgentStoreLayerId(overlay.name))
  );

  syncingOverlaysToStore = true;
  try {
    for (const storeLayer of useAppStore.getState().layers) {
      if (!isGeoAgentStoreLayer(storeLayer)) continue;
      if (!syncableIds.has(storeLayer.id)) {
        lastSyncedSourceData.delete(storeLayer.id);
        useAppStore.getState().removeLayer(storeLayer.id);
      }
    }

    for (const overlay of syncable) {
      const layerId = geoAgentStoreLayerId(overlay.name);
      const existing = useAppStore
        .getState()
        .layers.find((current) => current.id === layerId);
      const primarySourceId = overlayPrimarySourceId(overlay);
      const liveDataRef =
        overlay.data === undefined
          ? readLiveSourceDataRef(primarySourceId, activeMap)
          : undefined;
      const cachedSource = lastSyncedSourceData.get(layerId);
      const sourceRefUnchanged = Boolean(
        existing &&
          primarySourceId &&
          liveDataRef !== undefined &&
          cachedSource &&
          cachedSource.sourceId === primarySourceId &&
          cachedSource.rawRef === liveDataRef &&
          existing.geojson === cachedSource.geojson
      );
      const layer = createGeoAgentStoreLayer(
        overlay,
        activeMap,
        overlay.kind === "geojson" && sourceRefUnchanged
          ? existing?.geojson
          : undefined
      );

      if (!existing) {
        if (
          overlay.data === undefined &&
          primarySourceId &&
          liveDataRef !== undefined
        ) {
          lastSyncedSourceData.set(layer.id, {
            sourceId: primarySourceId,
            rawRef: liveDataRef,
            geojson: layer.geojson,
          });
        } else {
          lastSyncedSourceData.delete(layer.id);
        }
        // addLayer selects the new layer; agent-driven adds happen in the
        // background and must not steal the user's panel selection.
        const selectedLayerId = useAppStore.getState().selectedLayerId;
        useAppStore.getState().addLayer(layer);
        if (useAppStore.getState().selectedLayerId !== selectedLayerId) {
          useAppStore.setState({ selectedLayerId });
        }
        continue;
      }

      // Only structural fields are refreshed here. Name, visibility, opacity,
      // and style are user-editable in the layer panel, so re-syncing them
      // would clobber edits on every agent command. When the payload came
      // directly from `overlay.data`, compare by reference (an unchanged
      // overlay keeps the same object); when read from `source.serialize()`,
      // skip re-stringifying while the live source data reference matches the
      // last synced snapshot, falling back to structural comparison otherwise.
      const typeChanged = existing.type !== layer.type;
      const isClusterOverlay =
        overlay.kind === "native" && layer.style.pointRenderer === "cluster";
      const clusterStyleChanged =
        isClusterOverlay &&
        (existing.style.pointRenderer !== layer.style.pointRenderer ||
          existing.style.clusterRadius !== layer.style.clusterRadius ||
          existing.style.clusterMaxZoom !== layer.style.clusterMaxZoom);
      const geojsonChanged =
        overlay.data !== undefined
          ? !sameDirectGeoJson(existing.geojson, layer.geojson, overlay.data)
          : sourceRefUnchanged
          ? false
          : !geojsonEqual(existing.geojson, layer.geojson);
      if (
        overlay.data === undefined &&
        primarySourceId &&
        liveDataRef !== undefined
      ) {
        lastSyncedSourceData.set(layer.id, {
          sourceId: primarySourceId,
          rawRef: liveDataRef,
          geojson: geojsonChanged ? layer.geojson : existing.geojson,
        });
      } else {
        lastSyncedSourceData.delete(layer.id);
      }
      if (
        typeChanged ||
        clusterStyleChanged ||
        JSON.stringify(existing.metadata.nativeLayerIds) !==
          JSON.stringify(layer.metadata.nativeLayerIds) ||
        JSON.stringify(existing.metadata.sourceIds) !==
          JSON.stringify(layer.metadata.sourceIds) ||
        JSON.stringify(existing.source) !== JSON.stringify(layer.source) ||
        existing.metadata.tileUrl !== layer.metadata.tileUrl ||
        existing.metadata.customLayerType !== layer.metadata.customLayerType ||
        existing.metadata.renderViaControlOverlay !==
          layer.metadata.renderViaControlOverlay ||
        existing.metadata[DRAPE_AS_VECTOR_TILES] !==
          layer.metadata[DRAPE_AS_VECTOR_TILES] ||
        existing.sourcePath !== layer.sourcePath ||
        geojsonChanged
      ) {
        useAppStore.getState().updateLayer(layer.id, {
          geojson: geojsonChanged ? layer.geojson : existing.geojson,
          // Replace metadata wholesale (like the Earth Engine plugin does):
          // merging would let kind-specific keys (customLayerType, tileUrl,
          // identifiable) survive a kind change and misroute layer-sync.
          metadata: layer.metadata,
          source: layer.source,
          sourcePath: layer.sourcePath,
          type: layer.type,
          // User style edits do not carry meaning across a kind switch;
          // reseed from the overlay so e.g. a geojson re-add paints with the
          // agent's style instead of the old kind's. For native cluster
          // overlays, also sync updated cluster parameters.
          ...(typeChanged
            ? { style: layer.style }
            : clusterStyleChanged
            ? {
                style: {
                  ...existing.style,
                  pointRenderer: layer.style.pointRenderer,
                  clusterRadius: layer.style.clusterRadius,
                  clusterMaxZoom: layer.style.clusterMaxZoom,
                },
              }
            : {}),
        });
      }
    }
  } finally {
    syncingOverlaysToStore = false;
  }
}

/**
 * Propagate agent-triggered `set_layer_visibility` / `set_layer_opacity` tool
 * calls onto the mirrored store layer so store-rendered layers (Cesium
 * `gee`, `raster`, `basemap`, `geojson`, `image`, draped `vector-tiles`) and
 * the Layers panel reflect the change immediately without echoing back to
 * GeoAgent.
 */
export function syncGeoAgentCommandLayerState(
  command: "set_layer_visibility" | "set_layer_opacity",
  args: Record<string, unknown>
): boolean {
  const name = stringValue(args.name);
  if (!name) return false;

  const layers = useAppStore.getState().layers;
  const target = findStoreLayerForGeoAgentCommand(layers, name);
  if (!target) return false;

  syncingOverlaysToStore = true;
  try {
    if (command === "set_layer_visibility") {
      const visible = Boolean(args.visible);
      if (target.visible !== visible) {
        useAppStore.getState().updateLayer(target.id, { visible });
      }
      return true;
    }

    const rawOpacity = numberValue(args.opacity);
    if (rawOpacity === undefined) return false;
    const opacity = clamp01(rawOpacity);
    if (target.opacity !== opacity) {
      useAppStore.getState().updateLayer(target.id, { opacity });
    }
    return true;
  } finally {
    syncingOverlaysToStore = false;
  }
}

function findStoreLayerForGeoAgentCommand(
  layers: readonly GeoLibreLayer[],
  name: string
): GeoLibreLayer | undefined {
  const exactGeoAgentId = geoAgentStoreLayerId(name);
  return (
    layers.find((layer) => layer.id === exactGeoAgentId) ??
    layers.find(
      (layer) =>
        isGeoAgentStoreLayer(layer) &&
        Array.isArray(layer.metadata.nativeLayerIds) &&
        layer.metadata.nativeLayerIds.includes(name)
    ) ??
    layers.find(
      (layer) =>
        layer.id === name ||
        (Array.isArray(layer.metadata.nativeLayerIds) &&
          layer.metadata.nativeLayerIds.includes(name))
    )
  );
}

/**
 * Remove every GeoAgent-registered layer from the store. Used when the plugin
 * deactivates, after the control's teardown has already cleared the overlays
 * from the map.
 */
export function removeGeoAgentStoreLayers(): void {
  lastSyncedSourceData.clear();
  syncingOverlaysToStore = true;
  try {
    for (const layer of useAppStore.getState().layers) {
      if (isGeoAgentStoreLayer(layer)) {
        useAppStore.getState().removeLayer(layer.id);
      }
    }
  } finally {
    syncingOverlaysToStore = false;
  }
}

/**
 * Watch the store for panel-side changes to GeoAgent layers. Removing a layer
 * in the panel drops GeoAgent's overlay record (the native layers and sources
 * are already torn down by removeLayerFromMap), so the overlay is not
 * resurrected on the agent's next basemap change and list_layers stays
 * accurate. Custom native layers (clusters, choropleths, 3D buildings) skip
 * the generic visibility/paint sync in layer-sync, so visibility and opacity
 * are applied here directly.
 *
 * Subscribes once; later calls just point the sync at the latest tools
 * instance (the control recreates tools on every onAdd).
 */
export function wireGeoAgentStoreSync(tools: GeoAgentSyncableTools): void {
  syncedTools = tools;
  storeUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    const activeTools = syncedTools;
    if (
      !activeTools ||
      syncingOverlaysToStore ||
      state.layers === previous.layers
    ) {
      return;
    }

    // The subscriber fires on every layers change; skip the per-layer scan
    // when the previous snapshot held no GeoAgent layers at all.
    if (!previous.layers.some(isGeoAgentStoreLayer)) return;

    const currentById = new Map(state.layers.map((layer) => [layer.id, layer]));
    for (const layer of previous.layers) {
      if (!isGeoAgentStoreLayer(layer)) continue;

      const current = currentById.get(layer.id);
      if (!current) {
        activeTools.removeOverlay?.(geoAgentOverlayName(layer));
        continue;
      }

      if (typeof current.metadata.customLayerType === "string") {
        applyGeoAgentCustomLayerState(activeTools.map, current, {
          opacity: current.opacity !== layer.opacity,
          visibility: current.visible !== layer.visible,
        });
      }
    }
  });
}

export function unwireGeoAgentStoreSync(): void {
  storeUnsubscribe?.();
  storeUnsubscribe = null;
  syncedTools = null;
  lastSyncedSourceData.clear();
}

function applyGeoAgentCustomLayerState(
  map: GeoAgentSyncableTools["map"],
  layer: GeoLibreLayer,
  changed: { opacity: boolean; visibility: boolean }
): void {
  if (!map || (!changed.opacity && !changed.visibility)) return;

  const nativeLayerIds = Array.isArray(layer.metadata.nativeLayerIds)
    ? layer.metadata.nativeLayerIds
    : [];
  for (const nativeLayerId of nativeLayerIds) {
    if (typeof nativeLayerId !== "string") continue;
    const nativeLayer = map.getLayer(nativeLayerId);
    if (!nativeLayer) continue;

    if (changed.visibility) {
      try {
        map.setLayoutProperty(
          nativeLayerId,
          "visibility",
          layer.visible ? "visible" : "none"
        );
      } catch {
        // Custom layers from external controls may not accept layout updates.
      }
    }
    if (!changed.opacity) continue;
    for (const property of NATIVE_OPACITY_PROPERTIES[nativeLayer.type] ?? []) {
      try {
        map.setPaintProperty(nativeLayerId, property, layer.opacity);
      } catch {
        // Ignore paint properties a heterogeneous native layer rejects.
      }
    }
  }
}

function overlayPrimarySourceId(
  overlay: GeoAgentOverlayRecord
): string | undefined {
  return (
    overlay.sourceIds[0] ?? stringValue(overlay.layerSpecs?.[0]?.layer.source)
  );
}

function readLiveSourceDataRef(
  sourceId: string | undefined,
  map?: GeoAgentSyncableMap
): unknown {
  if (!sourceId) return undefined;
  const source = map?.getSource?.(sourceId);
  return source && "data" in source ? source.data : undefined;
}

function readOverlaySourceSpec(
  overlay: GeoAgentOverlayRecord,
  map?: GeoAgentSyncableMap
): Record<string, unknown> | undefined {
  const sourceId = overlayPrimarySourceId(overlay);
  if (!sourceId) return undefined;

  const serialized = map?.getSource?.(sourceId)?.serialize?.();
  if (isSourceSpecRecord(serialized)) return serialized;

  const fallback = overlay.sourceSpecs?.[sourceId];
  return isSourceSpecRecord(fallback) ? fallback : undefined;
}

function isSourceSpecRecord(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).type === "string"
  );
}

function parseImageCoordinates(
  value: unknown
):
  | [[number, number], [number, number], [number, number], [number, number]]
  | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const corners: [number, number][] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length < 2) return undefined;
    const lng = numberValue(entry[0]);
    const lat = numberValue(entry[1]);
    if (lng === undefined || lat === undefined) return undefined;
    corners.push([lng, lat]);
  }
  return corners as [
    [number, number],
    [number, number],
    [number, number],
    [number, number]
  ];
}

function distinctSourceLayers(overlay: GeoAgentOverlayRecord): string[] {
  const seen = new Set<string>();
  for (const spec of overlay.layerSpecs ?? []) {
    const sourceLayer = stringValue(spec.layer["source-layer"]);
    if (sourceLayer) seen.add(sourceLayer);
  }
  return [...seen];
}

function clusterOverlayStyle(
  overlay: GeoAgentOverlayRecord,
  sourceSpec: Record<string, unknown>
): GeoLibreLayer["style"] {
  let fillColor = DEFAULT_LAYER_STYLE.fillColor;
  let circleRadius = DEFAULT_LAYER_STYLE.circleRadius;
  for (const spec of overlay.layerSpecs ?? []) {
    if (spec.layer.type !== "circle") continue;
    const paint = spec.layer.paint;
    const color = stringValue(paint?.["circle-color"]);
    const radius = numberValue(paint?.["circle-radius"]);
    if (color) fillColor = color;
    if (radius !== undefined) circleRadius = Math.max(0, radius);
  }

  return {
    ...DEFAULT_LAYER_STYLE,
    fillColor,
    circleRadius,
    pointRenderer: "cluster",
    clusterRadius: Math.max(
      1,
      numberValue(sourceSpec.clusterRadius) ?? DEFAULT_LAYER_STYLE.clusterRadius
    ),
    clusterMaxZoom:
      numberValue(sourceSpec.clusterMaxZoom) ??
      DEFAULT_LAYER_STYLE.clusterMaxZoom,
  };
}

function vectorNativeOverlayStyle(
  overlay: GeoAgentOverlayRecord
): GeoLibreLayer["style"] {
  let fillColor = DEFAULT_LAYER_STYLE.fillColor;
  let strokeColor = DEFAULT_LAYER_STYLE.strokeColor;
  for (const spec of overlay.layerSpecs ?? []) {
    const paint = spec.layer.paint;
    if (!paint) continue;
    const fill =
      stringValue(paint["fill-extrusion-color"]) ??
      stringValue(paint["fill-color"]) ??
      stringValue(paint["circle-color"]);
    const stroke = stringValue(paint["line-color"]);
    if (fill) fillColor = fill;
    if (stroke) strokeColor = stroke;
  }
  return {
    ...DEFAULT_LAYER_STYLE,
    fillColor,
    strokeColor,
  };
}

/**
 * Map a GeoAgent geojson overlay style onto GeoLibre's LayerStyle using the
 * same keys and defaults as geojsonLayerPaint in maplibre-gl-geoagent, so the
 * store-driven repaint reproduces what the agent drew.
 */
function geoJsonOverlayStyle(
  style: Record<string, unknown>
): GeoLibreLayer["style"] {
  const color =
    stringValue(style.color) ?? stringValue(style["line-color"]) ?? "#1c7ed6";
  const fillColor =
    stringValue(style["fill-color"]) ?? stringValue(style.fillColor) ?? color;
  const strokeColor =
    stringValue(style["line-color"]) ?? stringValue(style.lineColor) ?? color;
  // GeoAgent's geojsonLayerPaint uses `opacity` (not `fill-opacity`) as its
  // primary fill-opacity parameter; `fill-opacity` is an alternate key.
  const fillOpacity = clamp01(
    numberValue(style.opacity) ?? numberValue(style["fill-opacity"]) ?? 0.35
  );

  return {
    ...DEFAULT_LAYER_STYLE,
    fillColor,
    strokeColor,
    fillOpacity,
    strokeWidth: Math.max(
      0,
      numberValue(style["line-width"]) ?? numberValue(style.lineWidth) ?? 2
    ),
    circleRadius: Math.max(
      0,
      numberValue(style["circle-radius"]) ?? numberValue(style.radius) ?? 6
    ),
  };
}

function rasterOverlayOpacity(overlay: GeoAgentOverlayRecord): number {
  return clamp01(numberValue(overlay.style?.opacity) ?? 1);
}

// Uses the same NATIVE_OPACITY_PROPERTIES lookup (and no-op for unlisted
// types) as applyGeoAgentCustomLayerState, so the panel never seeds an
// opacity it cannot later apply back to the map. First match wins: the panel
// models a single opacity per layer, so a heterogeneous multi-spec overlay is
// seeded from its first recognised spec and homogenised on the first slider
// change — keep both functions on the same lookup and first-match contract.
function nativeOverlayOpacity(overlay: GeoAgentOverlayRecord): number {
  for (const spec of overlay.layerSpecs ?? []) {
    for (const property of NATIVE_OPACITY_PROPERTIES[spec.layer.type] ?? []) {
      const opacity = numberValue(spec.layer.paint?.[property]);
      if (opacity !== undefined) return clamp01(opacity);
    }
  }
  return 1;
}

function extractFeatureCollection(
  data: unknown
): FeatureCollection | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as {
    type?: unknown;
    features?: unknown;
    geometry?: unknown;
  };
  if (record.type === "FeatureCollection" && Array.isArray(record.features)) {
    return data as FeatureCollection;
  }
  if (
    record.type === "Feature" &&
    record.geometry &&
    typeof record.geometry === "object"
  ) {
    return {
      type: "FeatureCollection",
      features: [data as Feature],
    };
  }
  return undefined;
}

function sameDirectGeoJson(
  existing: FeatureCollection | undefined,
  next: FeatureCollection | undefined,
  rawData: GeoJSON.GeoJSON
): boolean {
  if (existing === next) return true;
  if (!existing || !next) return false;
  if (rawData.type === "Feature") {
    return (
      existing.features.length === 1 &&
      next.features.length === 1 &&
      existing.features[0] === rawData &&
      next.features[0] === rawData
    );
  }
  return false;
}

function geojsonEqual(
  a: FeatureCollection | undefined,
  b: FeatureCollection | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.features.length !== b.features.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((entry) => stringValue(entry))
    .filter((entry): entry is string => entry !== undefined);
  return items.length > 0 ? items : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  // Number("") is 0; treat blank strings as absent rather than zero.
  if (typeof value === "string" && !value.trim()) return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
