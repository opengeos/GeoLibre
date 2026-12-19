import {
  materializeLayerGeoJson,
  normalizeModelGraph,
  parseSpatialCodeOrCoords,
  terrainSourceUrl,
  useAppStore,
} from "@geolibre/core";
import {
  ALGORITHMS,
  VECTOR_TOOLS,
  STATISTICS_TOOLS,
  fetchRemoteWhiteboxCatalogSnapshot,
  listWasmToolManifests,
  mergeWasmToolManifests,
  runAlgorithmInBackground,
  runWhiteboxToolWasm,
  topologicalOrder,
  validateModelGraph,
  evaluateCondition,
  switchSourceLayerId,
  portsFor,
  type ProcessingAlgorithm,
  type ProcessingContext,
  type WhiteboxLayerInput,
  type WhiteboxTool,
} from "@geolibre/processing";
import { SKETCHES_SOURCE_KIND } from "@geolibre/plugins/geo-editor-state";
import { addRasterToMap } from "@geolibre/plugins/maplibre-raster";
import type { Feature, FeatureCollection, Point, Polygon } from "geojson";
import type { RefObject } from "react";
import {
  boundsCenter,
  focusSearchResult,
  imageBlobToDataUrl,
  searchBounds,
  type MapEngine,
} from "@geolibre/map";
import { isTiff } from "./binary-output";
import { beginProcessingRun } from "../processing-history";
import { styleParamPatch } from "./style-params";
import {
  base64ToBytes,
  cogOptionsFromParams,
  requireHttpUrl,
  tileOptionsFromParams,
} from "./raster-params";
import { parameterKind } from "../whitebox-param-kind";
import { wasmByteLimitForKind } from "@geolibre/processing/wasm-input-limits";
import { canUseLayerForParameter, fetchLayerBytes } from "../whitebox-layer-inputs";
import { createAppAPI } from "../../hooks/usePlugins";
import { buildModelToolCatalog } from "../model-tool-catalog";
import { buildProjectSnapshot } from "../build-project-snapshot";
import { withIdentifyTarget } from "../lightweight-html-export";
import { buildProjectLightweightHtml } from "../lightweight-html-project";
import { buildSelfContainedLayers } from "../self-contained-layers";
import {
  SCRIPT_MAP_CONTROL_EVENT,
  SCRIPTABLE_MAP_CONTROLS,
  SCRIPTABLE_PANELS,
  getScriptIdentify,
  isScriptableMapControl,
  isScriptablePanel,
  recordScriptMapControl,
  setScriptIdentify,
  type ScriptMapControlDetail,
} from "./ui-controls";

// The scripting command surface, shared by every programmatic entry point: the
// Jupyter widget's postMessage bridge (useCommandBridge) and the in-app Python
// console (pyodide-console). Each handler maps a params object to a (possibly
// async) value. Keeping one implementation here means the notebook API and the
// console expose identical behaviour.

/** A single command handler: params object in, value (or promise) out. */
export type ScriptingHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

export type ScriptingHandlers = Record<string, ScriptingHandler>;

export interface ScriptingDeps {
  /** Lazily resolve the live map controller (it is created asynchronously). */
  getController: () => MapEngine | null;
}

/**
 * Adapt a lazy controller accessor into the ref `createAppAPI` expects.
 *
 * The controller is created asynchronously and can be replaced, so the app API
 * has to read it on each access rather than capture it once.
 *
 * @param getController - Lazy accessor for the live map controller.
 * @returns A ref whose `current` resolves the controller on every read.
 */
function controllerRefFrom(getController: () => MapEngine | null): RefObject<MapEngine | null> {
  return {
    get current() {
      return getController();
    },
  } as RefObject<MapEngine | null>;
}

/**
 * Add a Whitebox raster result to the map and return the created layer id.
 *
 * Built from `getController` rather than injected by a transport, so every
 * scripting host (the widget bridge, the Notebook panel, the Jupyter relay, the
 * in-app console, the assistant) can add raster outputs identically — the
 * "one implementation, no drift between transports" invariant above.
 *
 * @param getController - Lazy accessor for the live map controller.
 * @param bytes - The GeoTIFF the WASM runner produced.
 * @param name - Display name for the new layer.
 * @param fileName - File name the raster is registered under.
 * @returns The id of the added layer.
 */
function addWhiteboxRasterOutput(
  getController: () => MapEngine | null,
  bytes: Uint8Array,
  name: string,
  fileName: string,
): Promise<string> {
  const file = new File([bytes as BlobPart], fileName, { type: "image/tiff" });
  return addRasterToMap(createAppAPI(controllerRefFrom(getController)), file, {
    name,
  });
}

function whiteboxToolName(tool: WhiteboxTool): string {
  return tool.display_name || tool.id.replace(/_/g, " ");
}

async function whiteboxTools(): Promise<WhiteboxTool[]> {
  // Settled, not all: the catalog snapshot is an HTTP fetch, so an offline or
  // blocked deployment must not take down the locally bundled WASM manifests
  // (the GeoLibre-authored tools) with it. Mirrors ProcessingDialog's local mode.
  const [catalogResult, manifestResult] = await Promise.allSettled([
    fetchRemoteWhiteboxCatalogSnapshot(),
    listWasmToolManifests(),
  ]);
  if (catalogResult.status === "rejected") {
    console.warn("[GeoLibre] Could not load Whitebox catalog snapshot:", catalogResult.reason);
  }
  if (manifestResult.status === "rejected") {
    console.warn("[GeoLibre] Could not enumerate WASM tool manifests:", manifestResult.reason);
  }
  // Hide locked ("pro"-tier) tools: they cannot run in the browser.
  const catalog =
    catalogResult.status === "fulfilled" ? catalogResult.value.filter((tool) => !tool.locked) : [];
  const manifests = manifestResult.status === "fulfilled" ? manifestResult.value : [];
  return mergeWasmToolManifests(catalog, manifests);
}

/**
 * Combined client-side algorithm registry, matching the in-app dialogs. This
 * is the list `runAlgorithm` (and thus the Python API's `m.run_algorithm`)
 * resolves tool ids against; the Processing History panel imports it so its
 * "Copy as Python" eligibility can never drift from what actually runs.
 */
export function allAlgorithms(): ProcessingAlgorithm[] {
  return [...ALGORITHMS, ...VECTOR_TOOLS, ...STATISTICS_TOOLS];
}

/** Validate a required string `layerId` param, with a clear error if missing. */
function requireLayerId(params: Record<string, unknown>): string {
  const id = params.layerId;
  if (typeof id !== "string" || !id) {
    throw new Error("layerId must be a non-empty string");
  }
  return id;
}

function extractFocusGeometry(raw: unknown): Point | Polygon | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
    return obj.features.length > 0 ? extractFocusGeometry(obj.features[0]) : null;
  }
  if (obj.type === "Feature") {
    return extractFocusGeometry(obj.geometry);
  }
  if (
    obj.type === "Point" &&
    Array.isArray(obj.coordinates) &&
    obj.coordinates.length >= 2 &&
    Number.isFinite(obj.coordinates[0]) &&
    Number.isFinite(obj.coordinates[1])
  ) {
    return {
      type: "Point",
      coordinates: [Number(obj.coordinates[0]), Number(obj.coordinates[1])],
    };
  }
  if (obj.type === "Polygon" && Array.isArray(obj.coordinates) && obj.coordinates.length > 0) {
    for (const ring of obj.coordinates) {
      if (
        !Array.isArray(ring) ||
        ring.length < 4 ||
        !ring.every(
          (pt) =>
            Array.isArray(pt) &&
            Number.isFinite(pt[0]) &&
            Number.isFinite(pt[1]) &&
            Math.abs(pt[0]) <= 180 &&
            Math.abs(pt[1]) <= 90,
        )
      )
        return null;
      const last = ring.at(-1) as unknown[];
      if (ring[0][0] !== last[0] || ring[0][1] !== last[1]) return null;
    }
    return obj as unknown as Polygon;
  }
  if (obj.type === "MultiPolygon" && Array.isArray(obj.coordinates) && obj.coordinates.length > 0) {
    const firstPoly = obj.coordinates[0];
    if (Array.isArray(firstPoly) && firstPoly.length > 0) {
      return extractFocusGeometry({ type: "Polygon", coordinates: firstPoly });
    }
  }
  return null;
}

function polygonBbox(polygon: Polygon): [number, number, number, number] | null {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const ring of polygon.coordinates) {
    if (!Array.isArray(ring) || ring.length < 4) return null;
    for (const pt of ring) {
      if (!Array.isArray(pt)) return null;
      const [lon, lat] = pt;
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
      if (lon < minLon) minLon = lon;
      if (lat < minLat) minLat = lat;
      if (lon > maxLon) maxLon = lon;
      if (lat > maxLat) maxLat = lat;
    }
  }
  if (!Number.isFinite(minLon) || !Number.isFinite(minLat)) return null;
  return searchBounds([minLon, minLat, maxLon, maxLat]);
}

/**
 * Build the scripting command handlers over the live store + map controller.
 *
 * @param deps - Accessors for the runtime dependencies (the map controller).
 * @returns A map of command name to handler.
 */
export function createScriptingHandlers(deps: ScriptingDeps): ScriptingHandlers {
  const { getController } = deps;
  let disposeFocusHighlight: (() => void) | null = null;

  const handlers: ScriptingHandlers = {
    // -- view / camera ------------------------------------------------------
    getView: () => getController()?.readView() ?? null,
    getCenter: () => getController()?.readView().center ?? null,
    getBounds: () => getController()?.readView().bbox ?? null,
    flyTo: (params) => {
      getController()?.flyTo(params as Parameters<MapEngine["flyTo"]>[0]);
      return null;
    },
    fitBounds: (params) => {
      getController()?.fitBounds(params.bounds as [number, number, number, number]);
      return null;
    },
    setView: (params) => {
      useAppStore
        .getState()
        .setMapView(params as Parameters<ReturnType<typeof useAppStore.getState>["setMapView"]>[0]);
      return null;
    },
    setTerrainCogSource: async (params) => {
      const engine = getController();
      if (!engine || typeof params.url !== "string")
        throw new Error("A map and DEM URL are required");
      const { preferences } = useAppStore.getState();
      const url = terrainSourceUrl(
        params.url,
        params.localOnly === true || preferences.map.localOnly || preferences.geocoding.localOnly,
      );
      if (!(await engine.setTerrainCogSource(url))) return false;
      return engine.setTerrainEnabled(true);
    },
    focusLocation: (params) => {
      if (params.clear === true) {
        disposeFocusHighlight?.();
        disposeFocusHighlight = null;
        return { cleared: true };
      }

      const engine = getController();
      let lat = typeof params.lat === "number" && Number.isFinite(params.lat) ? params.lat : null;
      let lon = typeof params.lon === "number" && Number.isFinite(params.lon) ? params.lon : null;
      let bbox = searchBounds(params.bbox);
      let geometry = extractFocusGeometry(params.geojson);
      let label = typeof params.label === "string" ? params.label : undefined;

      if (!geometry && !bbox && (lat === null || lon === null) && typeof params.code === "string") {
        const refCenter = engine?.readView()?.center ?? useAppStore.getState().mapView.center;
        const parsed = parseSpatialCodeOrCoords(params.code, {
          referenceLon: Number.isFinite(refCenter?.[0]) ? refCenter[0] : undefined,
          referenceLat: Number.isFinite(refCenter?.[1]) ? refCenter[1] : undefined,
        });
        if (parsed) {
          lat = parsed.lat;
          lon = parsed.lon;
          bbox = parsed.bbox;
          geometry =
            parsed.kind === "coords"
              ? { type: "Point", coordinates: [parsed.lon, parsed.lat] }
              : parsed.polygon;
          label ??= parsed.label;
        }
      }

      if (geometry?.type === "Polygon") {
        const extent = polygonBbox(geometry);
        if (!extent) throw new Error("Invalid focusLocation polygon");
        bbox ??= extent;
      }
      if (geometry?.type === "Point") {
        [lon, lat] = geometry.coordinates;
      } else if (bbox && (lat === null || lon === null)) {
        [lon, lat] = boundsCenter(bbox);
      }
      if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        throw new Error("focusLocation requires valid coordinates, bbox, geojson, or code");
      }
      disposeFocusHighlight?.();
      disposeFocusHighlight = focusSearchResult(
        engine,
        [lon, lat],
        bbox,
        geometry?.type === "Polygon" ? geometry : undefined,
        typeof params.zoom === "number" ? params.zoom : undefined,
        13,
        typeof params.pitch === "number" ? params.pitch : undefined,
      );

      return {
        focused: true,
        ...(label ? { label } : {}),
        center: [lon, lat] as [number, number],
        ...(bbox ? { bbox } : {}),
      };
    },

    // -- queries ------------------------------------------------------------
    identify: (params) => {
      const lngLat = params.lngLat as [number, number];
      const layerId = typeof params.layerId === "string" ? params.layerId : undefined;
      return getController()?.identifyFeatures(lngLat, layerId) ?? [];
    },
    getLayerFeatures: (params) => {
      const layerId = requireLayerId(params);
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (!layer) throw new Error(`No layer with id "${layerId}"`);
      return materializeLayerGeoJson(layer)?.features ?? [];
    },
    getSelectedFeatures: () => {
      // Selection is a single layer+feature pair in the store; return it as a
      // (0-or-1 element) list so the shape is forward-compatible with
      // multi-select and matches getLayerFeatures/getDrawnFeatures.
      const state = useAppStore.getState();
      const { selectedLayerId, selectedFeatureId } = state;
      if (!selectedLayerId || !selectedFeatureId) return [];
      const layer = state.layers.find((item) => item.id === selectedLayerId);
      const features = materializeLayerGeoJson(layer)?.features ?? [];
      // Mirror the controller's id convention (String(feature.id ?? index)) so a
      // selectedFeatureId derived from an index still resolves.
      const match = features.find(
        (feature, index) => String(feature.id ?? index) === selectedFeatureId,
      );
      return match ? [match] : [];
    },
    getDrawnFeatures: () => {
      // Features the user drew with the Geo Editor land in store layers tagged
      // with the Sketches source kind; gather every such layer's features.
      const features: Feature[] = [];
      for (const layer of useAppStore.getState().layers) {
        if (layer.metadata.sourceKind === SKETCHES_SOURCE_KIND) {
          features.push(...(layer.geojson?.features ?? []));
        }
      }
      return features;
    },
    listLayers: () =>
      useAppStore.getState().layers.map((layer) => ({
        id: layer.id,
        name: layer.name,
        type: layer.type,
        visible: layer.visible,
        opacity: layer.opacity,
      })),

    // -- mutations ----------------------------------------------------------
    addGeoJsonLayer: (params) => {
      const name = String(params.name ?? "GeoJSON");
      const geojson = params.geojson as FeatureCollection;
      const layerId = useAppStore.getState().addGeoJsonLayer(name, geojson);
      const style = styleParamPatch(params.style);
      if (style) {
        useAppStore.getState().setLayerStyle(layerId, style);
      }
      return layerId;
    },
    addTileLayer: (params) => {
      const url = requireHttpUrl("addTileLayer", params.url);
      const app = createAppAPI(controllerRefFrom(getController));
      if (!app.addTileLayer) throw new Error("addTileLayer: not available in this app");
      return app.addTileLayer(
        String(params.name ?? "Tile layer"),
        url,
        tileOptionsFromParams(params.options),
      );
    },
    addCogLayer: async (params) => {
      const url = requireHttpUrl("addCogLayer", params.url);
      const app = createAppAPI(controllerRefFrom(getController));
      if (!app.addCogLayer) throw new Error("addCogLayer: not available in this app");
      return app.addCogLayer(
        String(params.name ?? "COG"),
        url,
        cogOptionsFromParams(params.options),
      );
    },
    addRasterBytes: async (params) => {
      if (typeof params.data !== "string" || !params.data) {
        throw new Error("addRasterBytes: data must be a base64-encoded GeoTIFF");
      }
      const name = String(params.name ?? "Raster");
      const file = new File([base64ToBytes(params.data) as BlobPart], `${name}.tif`, {
        type: "image/tiff",
      });
      const { colormap, rescaleMin, rescaleMax, nodata, opacity, beforeLayerId, zoomTo } =
        cogOptionsFromParams(params.options);
      return addRasterToMap(createAppAPI(controllerRefFrom(getController)), file, {
        name,
        ...(beforeLayerId ? { beforeId: beforeLayerId } : {}),
        ...(zoomTo !== undefined ? { zoomTo } : {}),
        state: {
          ...(colormap !== undefined ? { colormap } : {}),
          ...(rescaleMin !== undefined && rescaleMax !== undefined
            ? { rescale: [[rescaleMin, rescaleMax]] }
            : {}),
          ...(nodata !== undefined ? { nodata } : {}),
          ...(opacity !== undefined ? { opacity } : {}),
        },
      });
    },
    removeLayer: (params) => {
      useAppStore.getState().removeLayer(requireLayerId(params));
      return null;
    },
    setVisibility: (params) => {
      useAppStore.getState().setLayerVisibility(requireLayerId(params), Boolean(params.visible));
      return null;
    },
    setOpacity: (params) => {
      const layerId = requireLayerId(params);
      const raw = Number(params.opacity);
      if (!Number.isFinite(raw)) {
        throw new Error("setOpacity: opacity must be a finite number");
      }
      useAppStore.getState().setLayerOpacity(layerId, Math.min(1, Math.max(0, raw)));
      return null;
    },
    setStyle: (params) => {
      useAppStore
        .getState()
        .setLayerStyle(requireLayerId(params), params.style as Record<string, unknown>);
      return null;
    },
    setLabels: (params) => {
      const layerId = requireLayerId(params);
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (!layer) throw new Error(`No layer with id "${layerId}"`);
      const patch = params.labels;
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new Error("setLabels: labels must be an object");
      }
      const merged = {
        ...layer.style.labels,
        ...(patch as Partial<typeof layer.style.labels>),
      };
      if (
        typeof merged.minZoom === "number" &&
        typeof merged.maxZoom === "number" &&
        merged.minZoom > merged.maxZoom
      ) {
        throw new Error(
          `setLabels: merged minZoom (${merged.minZoom}) must be <= maxZoom (${merged.maxZoom})`,
        );
      }
      useAppStore.getState().setLayerStyle(layerId, { labels: merged });
      return merged;
    },
    setFilter: (params) => {
      const layerId = requireLayerId(params);
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (!layer) throw new Error(`No layer with id "${layerId}"`);
      let expression = params.expression;
      if (typeof expression === "string") {
        const trimmed = expression.trim();
        if (!trimmed) {
          expression = null;
        } else {
          try {
            expression = JSON.parse(trimmed);
          } catch {
            throw new Error("setFilter: expression string is not valid JSON");
          }
        }
      }
      if (expression === undefined || expression === null) {
        useAppStore.getState().setLayerFilterExpression(layerId, null);
        return null;
      }
      if (!Array.isArray(expression)) {
        throw new Error("setFilter: expression must be a MapLibre expression array or null");
      }
      if (expression.length === 0) {
        useAppStore.getState().setLayerFilterExpression(layerId, null);
        return null;
      }
      if (typeof expression[0] !== "string" || !expression[0].trim()) {
        throw new Error("setFilter: expression must start with an operator string");
      }
      useAppStore.getState().setLayerFilterExpression(layerId, expression);
      return expression;
    },
    setRenderer: (params) => {
      const renderer = params.renderer;
      /* eslint-disable local/no-renderer-kind-checks -- validating the setRenderer command argument itself */
      if (
        renderer !== "maplibre" &&
        renderer !== "cesium" &&
        renderer !== "mapbox" &&
        renderer !== "arcgis"
      ) {
        /* eslint-enable local/no-renderer-kind-checks */
        throw new Error(
          `setRenderer: renderer must be "maplibre", "cesium", "mapbox", or "arcgis", got ${JSON.stringify(
            renderer,
          )}`,
        );
      }
      useAppStore.getState().setPrimaryRenderer(renderer);
      return renderer;
    },
    setBasemap: (params) => {
      // Validate the scheme: reject undefined/non-string (would store the literal
      // "undefined") and non-http(s) schemes like javascript:/data: that would
      // be persisted into project state and snapshots.
      const url = params.url;
      if (typeof url !== "string" || (!/^https?:\/\//i.test(url) && !url.startsWith("/"))) {
        throw new Error("setBasemap: url must be an http(s) or root-relative URL string");
      }
      useAppStore.getState().setBasemapStyleUrl(url);
      return null;
    },
    // -- UI state (not saved in the project) ---------------------------------
    setIdentify: (params) => setScriptIdentify(params.layerId),
    getIdentify: () => getScriptIdentify(),
    setControlVisible: (params) => {
      const control = params.control;
      const visible = Boolean(params.visible);
      const options = params.options;
      if (
        options !== undefined &&
        (options === null || typeof options !== "object" || Array.isArray(options))
      ) {
        throw new Error("setControlVisible: options must be an object");
      }
      if (isScriptablePanel(control)) {
        // The shared helpers make opens idempotent. Always forward a close
        // so it can cancel initialization before a panel becomes visible.
        // Options (Measure's collapsed state and units, Minimap's size) are
        // validated by the panel itself (GeoLibre#3241).
        const app = createAppAPI(controllerRefFrom(getController));
        if (!visible) app.closeControlPanel(control);
        else if (options === undefined) app.openControlPanel(control);
        else app.openControlPanel(control, options);
        return visible;
      }
      if (options !== undefined) {
        throw new Error("setControlVisible: options are only supported for measure and minimap");
      }
      if (isScriptableMapControl(control)) {
        // Record before applying. The controller is created asynchronously, so a
        // command flushed right after `geolibre:ready` can find none, and a
        // renderer swap or project load drops what the old one had mounted.
        // `useScriptControlRestore` replays this record onto each new
        // controller, which is also what makes this work in `?maponly` embeds
        // where no toolbar is mounted to re-apply anything.
        recordScriptMapControl(control, visible);
        // The boolean this returns is deliberately not gated on. It is not a
        // clean success flag: on the MapLibre engine `addNavigationControl` and
        // friends return false when the control is *already* mounted, so an
        // idempotent `show_control` on a shown control -- normal for an API that
        // sets absolute state rather than toggling -- would report failure.
        // `toggleMapControl` can check it only because it always flips, so it
        // never asks for a state that already holds. Telling a real refusal
        // (Mapbox declines to hide attribution) from that benign case needs a
        // visibility getter on MapEngine, which does not exist yet.
        getController()?.setBuiltInControlVisible(control, visible);
        // The toolbar, when mounted, owns the checkmark state and re-applies it
        // on a renderer swap, so it has to hear about the change or it would
        // undo it.
        window.dispatchEvent(
          new CustomEvent<ScriptMapControlDetail>(SCRIPT_MAP_CONTROL_EVENT, {
            detail: { control, visible },
          }),
        );
        return visible;
      }
      throw new Error(
        `setControlVisible: unknown control ${JSON.stringify(control)}; expected one of ${[
          ...SCRIPTABLE_PANELS,
          ...SCRIPTABLE_MAP_CONTROLS,
        ].join(", ")}`,
      );
    },
    zoomToLayer: (params) => {
      const layerId = requireLayerId(params);
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (!layer) throw new Error(`No layer with id "${layerId}"`);
      getController()?.fitLayer(layer);
      return null;
    },

    // -- processing ---------------------------------------------------------
    listAlgorithms: () =>
      allAlgorithms().map((algo) => ({
        id: algo.id,
        name: algo.name,
        group: algo.group,
        description: algo.description,
        parameters: algo.parameters,
      })),
    runAlgorithm: async (params) => {
      const id = params.id as string;
      const algo = allAlgorithms().find((item) => item.id === id);
      if (!algo) throw new Error(`Unknown algorithm "${id}"`);
      const logs: string[] = [];
      const resultLayerIds: string[] = [];
      // Track the run for the Processing History panel (#1292), so notebook /
      // console runs document themselves alongside dialog runs.
      const tracker = beginProcessingRun({
        kind: "algorithm",
        toolId: algo.id,
        toolName: algo.name,
        engine: "client",
        parameters: (params.params as Record<string, unknown>) ?? {},
      });
      // Registry tools report validation failures via ctx.log("Error: ...")
      // plus a plain return rather than throwing; capture the last such line
      // so the run is recorded as failed in the Processing History.
      let softError: string | null = null;
      // Everything after beginProcessingRun runs inside one try so setup
      // failures (the lazy import, DuckDB capability) are recorded too.
      try {
        // duckdb-wasm is browser-only and heavy; import it only when an
        // algorithm actually runs (also keeps this module importable in plain
        // Node tests).
        const { createDuckDbCapability } = await import("../duckdb-processing");
        const ctx: ProcessingContext = {
          layers: useAppStore.getState().layers,
          parameters: (params.params as Record<string, unknown>) ?? {},
          log: (message) => {
            if (message.startsWith("Error:")) {
              softError = message.slice("Error:".length).trim();
            }
            logs.push(message);
          },
          fitBounds: (bounds) => getController()?.fitBounds(bounds),
          addResultLayer: (name: string, fc: FeatureCollection) => {
            if (!fc.features.length) {
              logs.push(`No features produced for "${name}"`);
              return;
            }
            const layerId = useAppStore.getState().addGeoJsonLayer(name, fc);
            tracker.addOutputLayer(name);
            resultLayerIds.push(layerId);
            const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
            if (layer) getController()?.fitLayer(layer);
          },
          duckdb: createDuckDbCapability(),
          viewportBounds: () => {
            // `readView().bbox`, not `map.getBounds()`: the extent is a camera
            // fact every engine reports, and the MapLibre escape hatch is null
            // on the globe — which would have made every bounds-aware algorithm
            // silently see "no viewport" there (#2268 review).
            const view = getController()?.readView();
            return view?.bbox ?? null;
          },
        };
        // Off the main thread for the Turf vector tools (#2858).
        await runAlgorithmInBackground(algo, ctx);
      } catch (error) {
        tracker.finish("error", error instanceof Error ? error.message : String(error));
        throw error;
      }
      if (softError) tracker.finish("error", softError);
      else tracker.finish("success");
      return { logs, resultLayerIds };
    },
    listWhiteboxTools: async () =>
      (await whiteboxTools()).map((tool) => ({
        id: tool.id,
        name: whiteboxToolName(tool),
        category: tool.category ?? tool.taxonomy_category ?? "General",
        description: tool.summary ?? "",
        parameters: tool.params ?? [],
      })),
    runWhiteboxTool: async (params) => {
      const id = String(params.id ?? "");
      const tool = (await whiteboxTools()).find((item) => item.id === id);
      if (!tool) throw new Error(`Unknown Whitebox tool "${id}"`);
      const supplied = (params.params as Record<string, unknown>) ?? {};
      const parameters: Record<string, unknown> = { ...supplied };
      const layerInputs: Record<string, WhiteboxLayerInput | WhiteboxLayerInput[]> = {};
      const layers = useAppStore.getState().layers;

      for (const param of tool.params ?? []) {
        const kind = parameterKind(param);
        if (!kind.endsWith("_in")) continue;
        const value = supplied[param.name];
        const values = Array.isArray(value) ? value : [value];
        const resolvedLayers = values.map((item) =>
          typeof item === "string" ? layers.find((layer) => layer.id === item) : undefined,
        );
        if (resolvedLayers.every((layer) => !layer)) continue;
        if (resolvedLayers.some((layer) => !layer)) {
          throw new Error(`Not every layer supplied for "${param.name}" could be resolved`);
        }
        const resolved = resolvedLayers.filter((layer) => layer !== undefined);
        const inputs: WhiteboxLayerInput[] = [];
        for (const layer of resolved) {
          // Same eligibility rule the Processing dialog filters its layer picker
          // by, so a wrong-type layer reports that rather than failing later with
          // a vaguer "not fetchable".
          if (!canUseLayerForParameter(layer, param)) {
            throw new Error(
              `Layer "${layer.name}" (${layer.type}) cannot be used as ${kind} for "${param.name}"`,
            );
          }
          if (kind === "vector_in") {
            const materialized = materializeLayerGeoJson(layer);
            if (!materialized) {
              throw new Error(`Layer "${layer.name}" has no in-memory GeoJSON for "${param.name}"`);
            }
            inputs.push({ name: layer.name, kind, geojson: materialized });
          } else {
            const bytes = await fetchLayerBytes(layer, {
              maxBytes: wasmByteLimitForKind(
                kind === "raster_in" || kind === "lidar_in" ? kind : "file_in",
              ),
              inputName: param.name,
            });
            if (!bytes) {
              throw new Error(`Layer "${layer.name}" is not fetchable for "${param.name}"`);
            }
            inputs.push({ name: layer.name, kind, bytes });
          }
        }
        delete parameters[param.name];
        layerInputs[param.name] = inputs.length === 1 ? inputs[0] : inputs;
      }

      const tracker = beginProcessingRun({
        kind: "whitebox",
        toolId: tool.id,
        toolName: whiteboxToolName(tool),
        engine: "wasm",
        parameters: supplied,
      });
      try {
        const job = await runWhiteboxToolWasm({
          tool_id: tool.id,
          parameters,
          tool,
          layer_inputs: layerInputs,
          include_pro: false,
          tier: "open",
        });
        if (job.status !== "succeeded") {
          throw new Error(job.error || job.messages.join("\n") || `Whitebox tool ${id} failed`);
        }
        const resultLayerIds: string[] = [];
        // Byte outputs this API cannot surface as a layer. Reported back in
        // `logs` rather than dropped, so a caller can tell the tool produced
        // data it did not receive.
        const unretrievable: string[] = [];
        for (const [outputName, value] of Object.entries(job.outputs)) {
          const displayName = `${whiteboxToolName(tool)} ${outputName.replace(/_/g, " ")}`;
          if (
            value &&
            typeof value === "object" &&
            (value as { type?: unknown }).type === "FeatureCollection"
          ) {
            const layerId = useAppStore
              .getState()
              .addGeoJsonLayer(displayName, value as FeatureCollection);
            resultLayerIds.push(layerId);
            tracker.addOutputLayer(displayName);
          } else if (value instanceof Uint8Array) {
            const outputParam = tool.params?.find((item) => item.name === outputName);
            const outKind = outputParam ? parameterKind(outputParam) : "";
            // Mirror ProcessingDialog's rule: any binary output is a raster
            // unless it is explicitly file_out/vector_out (which the dialog
            // downloads). Accepting only "raster_out" would drop the
            // GeoLibre-authored subset extractors, whose produced COG comes back
            // under a key with no typed param at all (SUBSET_OUTPUT_TOOL_IDS in
            // wasm-client), so parameterKind falls through to "string".
            if ((outKind === "file_out" || outKind === "vector_out") && !isTiff(value)) {
              unretrievable.push(
                `Output "${outputName}" (${outKind}, ${value.length} bytes) is a file, not a map layer; run this tool from Processing to download it.`,
              );
            } else {
              const layerId = await addWhiteboxRasterOutput(
                getController,
                value,
                displayName,
                `${tool.id}_${outputName}.tif`,
              );
              resultLayerIds.push(layerId);
              tracker.addOutputLayer(displayName);
            }
          }
        }
        tracker.finish("success");
        return { logs: [...job.messages, ...unretrievable], resultLayerIds };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        tracker.finish("error", message);
        throw error;
      }
    },
    runModelBuilder: async (params) => {
      const graph = normalizeModelGraph(params.graph);
      if (!graph) throw new Error("runModelBuilder: graph is invalid");
      const catalog = buildModelToolCatalog(VECTOR_TOOLS, await whiteboxTools());
      const byKey = new Map(catalog.map((descriptor) => [descriptor.key, descriptor]));
      const resolve = (provider: string | undefined, toolId: string | undefined) =>
        provider && toolId ? byKey.get(`${provider}:${toolId}`) : undefined;
      for (const node of graph.nodes) {
        if (
          node.kind === "iterate-features" ||
          node.kind === "iterate-rasters" ||
          node.kind === "collect-results"
        ) {
          throw new Error(
            `runModelBuilder: Iteration nodes ("${node.kind}") are not supported via scripting API execution; run this model in Model Builder to execute iterators.`,
          );
        }
      }
      const issues = validateModelGraph(graph, resolve);
      if (issues.length) throw new Error(issues.map((issue) => issue.message).join("\n"));
      const ordered = topologicalOrder(graph);
      if (!ordered) throw new Error("The model contains a loop.");

      const incoming = new Map<string, typeof graph.edges>();
      for (const edge of graph.edges) {
        const list = incoming.get(edge.to) ?? [];
        list.push(edge);
        incoming.set(edge.to, list);
      }
      const SKIPPED = "__SKIPPED__";
      const produced = new Map<string, Map<string, string>>();
      const outputLayerIds: string[] = [];
      for (const node of ordered) {
        const incomingEdges = incoming.get(node.id) ?? [];
        let anyReal = false;
        let anySkipped = false;
        let allSkipped = incomingEdges.length > 0;
        for (const edge of incomingEdges) {
          const lId = produced.get(edge.from)?.get(edge.fromPort);
          if (lId === SKIPPED) {
            anySkipped = true;
          } else if (lId !== undefined) {
            anyReal = true;
            allSkipped = false;
          } else {
            allSkipped = false;
          }
        }
        // Any input from an unselected branch puts the node on that branch
        // (as in runModelGraph); only a merge takes one live branch of two.
        if (node.kind === "conditional-merge") {
          if (anyReal) allSkipped = false;
        } else if (anySkipped) {
          allSkipped = true;
        }
        if (allSkipped) {
          const desc = node.kind === "tool" ? resolve(node.provider, node.toolId) : undefined;
          const nodePorts = portsFor(node, desc);
          const skippedOutputs = new Map<string, string>();
          for (const outPort of nodePorts.outputs) {
            skippedOutputs.set(outPort.id, SKIPPED);
          }
          produced.set(node.id, skippedOutputs);
          continue;
        }

        if (node.kind === "input") {
          const layerId = node.layerId ?? "";
          if (!useAppStore.getState().layers.some((layer) => layer.id === layerId)) {
            throw new Error(`No layer with id "${layerId}"`);
          }
          produced.set(node.id, new Map([["out", layerId]]));
          continue;
        }
        if (node.kind === "output") {
          const edge = incoming.get(node.id)?.[0];
          const layerId = edge ? produced.get(edge.from)?.get(edge.fromPort) : undefined;
          if (layerId === SKIPPED) continue;
          if (!layerId) throw new Error(`No result reached output "${node.name ?? node.id}"`);
          if (node.name?.trim()) useAppStore.getState().updateLayer(layerId, { name: node.name });
          outputLayerIds.push(layerId);
          continue;
        }

        if (node.kind === "conditional-switch") {
          const edge =
            incoming.get(node.id)?.find((e) => e.toPort === "input") ?? incoming.get(node.id)?.[0];
          // Like runModelGraph: an unwired switch routes the layer it names.
          const layerId = edge
            ? produced.get(edge.from)?.get(edge.fromPort)
            : switchSourceLayerId(node);
          if (!layerId || layerId === SKIPPED) {
            produced.set(
              node.id,
              new Map([
                ["true", SKIPPED],
                ["false", SKIPPED],
              ]),
            );
            continue;
          }
          const layer = useAppStore.getState().layers.find((l) => l.id === layerId);
          const isVector = layer?.type === "geojson" && layer.geojson;
          const cond = evaluateCondition({
            // A raster condition reads only the name (and metadata), so the
            // layer's bytes are not fetched here.
            inputValue: isVector
              ? { kind: "vector", geojson: layer.geojson as FeatureCollection }
              : layer
                ? { kind: "raster", bytes: new Uint8Array(), name: layer.name }
                : undefined,
            parameters: node.parameters,
          });
          if (cond) {
            produced.set(
              node.id,
              new Map([
                ["true", layerId],
                ["false", SKIPPED],
              ]),
            );
          } else {
            produced.set(
              node.id,
              new Map([
                ["true", SKIPPED],
                ["false", layerId],
              ]),
            );
          }
          continue;
        }

        if (node.kind === "conditional-merge") {
          const trueEdge = incoming.get(node.id)?.find((e) => e.toPort === "true");
          const falseEdge = incoming.get(node.id)?.find((e) => e.toPort === "false");
          const trueId = trueEdge ? produced.get(trueEdge.from)?.get(trueEdge.fromPort) : undefined;
          const falseId = falseEdge
            ? produced.get(falseEdge.from)?.get(falseEdge.fromPort)
            : undefined;
          const activeId =
            trueId && trueId !== SKIPPED
              ? trueId
              : falseId && falseId !== SKIPPED
                ? falseId
                : undefined;
          if (!activeId) {
            produced.set(node.id, new Map([["out", SKIPPED]]));
          } else {
            produced.set(node.id, new Map([["out", activeId]]));
          }
          continue;
        }

        const descriptor = resolve(node.provider, node.toolId);
        if (!descriptor || !node.provider || !node.toolId) {
          throw new Error(`Unknown Model Builder tool "${node.toolId ?? ""}"`);
        }
        const toolParams: Record<string, unknown> = {
          ...(node.parameters ?? {}),
        };
        for (const edge of incoming.get(node.id) ?? []) {
          const layerId = produced.get(edge.from)?.get(edge.fromPort);
          if (!layerId) throw new Error(`No result reached "${descriptor.name}"`);
          toolParams[edge.toPort] = layerId;
        }
        const handler =
          node.provider === "whitebox" ? handlers.runWhiteboxTool : handlers.runAlgorithm;
        const result = (await handler({
          id: node.toolId,
          params: toolParams,
        })) as {
          resultLayerIds?: unknown;
        };
        const resultLayerIds = result?.resultLayerIds;
        if (!Array.isArray(resultLayerIds) || resultLayerIds.length < descriptor.outputs.length) {
          throw new Error(`"${descriptor.name}" did not produce its expected map outputs.`);
        }
        produced.set(
          node.id,
          new Map(
            descriptor.outputs.map((port, index) => [port.id, String(resultLayerIds[index])]),
          ),
        );
      }
      return { outputLayerIds };
    },

    // -- export -------------------------------------------------------------
    toImage: async () => {
      const engine = getController();
      if (!engine) throw new Error("The map is not ready yet");
      return imageBlobToDataUrl(await engine.captureImage());
    },
    // The lightweight HTML page of the current project (Project > Export >
    // Export as lightweight HTML), for Python's `to_html(mode="maplibre")`.
    toLightweightHtml: async (params) => {
      // The same self-contained layers the menu exports: a plain snapshot
      // leaves out fetched URL GeoJSON and desktop file references, as a save
      // does, and the page would then skip layers the map shows.
      const { layers: liveLayers, projectGeneration } = useAppStore.getState();
      const layers = await buildSelfContainedLayers(liveLayers);
      // Reading a layer's data can take a while; a project opened meanwhile
      // would mix its view and groups with the old project's layers.
      if (useAppStore.getState().projectGeneration !== projectGeneration) {
        throw new Error("The project changed while the page was being built; export again.");
      }
      // `setIdentify` is session state, which the snapshot does not carry, so
      // the caller passes its Identify target for the page's click popups.
      const project = withIdentifyTarget(
        buildProjectSnapshot(controllerRefFrom(getController), { layers }),
        params.identify,
      );
      const title =
        typeof params.title === "string" && params.title.trim() ? params.title : project.name;
      return buildProjectLightweightHtml(project, title, liveLayers);
    },
  };
  return handlers;
}
