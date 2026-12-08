import { createStyleLayerEvaluator, type StyleGeometryKind } from "@geolibre/core";
import type { Feature, Geometry } from "geojson";
import type {
  AddLayerObject,
  CustomLayerInterface,
  FilterSpecification,
  LayerSpecification,
  SourceSpecification,
  StyleSpecification,
} from "maplibre-gl";
import { nativeLayerIdPrefix, sourceId as storeSourceId } from "./style-layer-ids";

/**
 * What `addLayer` accepts: MapLibre's own `AddLayerObject` (a layer whose
 * `source` is a source id or an inline source spec) minus custom layers, which
 * a style without a renderer cannot record.
 */
export type ShadowLayerInput = Exclude<AddLayerObject, CustomLayerInterface>;

/**
 * A source as a control reads it back through `map.getSource(id)`: the spec's
 * fields, plus the mutators MapLibre's source classes carry. Mutators update
 * the recorded spec and nothing more.
 */
export type ShadowSource = Record<string, unknown> & {
  id: string;
  type: string;
  serialize: () => SourceSpecification;
  setData: (data: unknown) => ShadowSource;
  setTiles: (tiles: string[]) => ShadowSource;
  setUrl: (url: string) => ShadowSource;
  setCoordinates: (coordinates: unknown) => ShadowSource;
};

/** The Style Spec half of MapLibre's `Map`, as a shadow style implements it. */
export interface ShadowStyleMethods {
  addSource: (id: string, spec: SourceSpecification) => unknown;
  getSource: (id: string) => ShadowSource | undefined;
  removeSource: (id: string) => unknown;
  isSourceLoaded: (id: string) => boolean;
  areTilesLoaded: () => boolean;
  addLayer: (layer: ShadowLayerInput, beforeId?: string) => unknown;
  getLayer: (id: string) => LayerSpecification | undefined;
  removeLayer: (id: string) => unknown;
  moveLayer: (id: string, beforeId?: string) => unknown;
  setLayerZoomRange: (layerId: string, minzoom: number, maxzoom: number) => unknown;
  getLayersOrder: () => string[];
  setPaintProperty: (layerId: string, name: string, value: unknown) => unknown;
  getPaintProperty: (layerId: string, name: string) => unknown;
  setLayoutProperty: (layerId: string, name: string, value: unknown) => unknown;
  getLayoutProperty: (layerId: string, name: string) => unknown;
  setFilter: (layerId: string, filter?: FilterSpecification | null) => unknown;
  getFilter: (layerId: string) => FilterSpecification | undefined;
  getStyle: () => StyleSpecification;
  isStyleLoaded: () => boolean;
  querySourceFeatures: (
    sourceId: string,
    params?: { sourceLayer?: string; filter?: FilterSpecification },
  ) => Array<{
    type: "Feature";
    id: string | number | undefined;
    properties: Record<string, unknown>;
    geometry: Geometry;
    source: string;
    state: Record<string, never>;
  }>;
}

/**
 * Where the shadow style reports what it did: `fire` receives MapLibre's event
 * names (`error`, `styledata`, `sourcedata`, `data`) so a control listening on
 * the map hears the same events it would on MapLibre, and `self` is what the
 * chainable methods return (the map facade the methods are installed on).
 */
export interface ShadowStyleHost {
  fire: (type: string, data?: Record<string, unknown>) => void;
  self: () => unknown;
  /** Called synchronously when a source is added, removed, or has `setData` invoked. */
  onSourceDataChange?: (sourceId: string) => void;
  /** Optional resolver for externally loaded source data (such as cached URL-backed GeoJSON). */
  resolveSourceData?: (sourceId: string, spec: Record<string, unknown>) => unknown;
}

/**
 * Record a map's style without drawing it.
 *
 * A renderer with no MapLibre style (the ArcGIS Maps SDK) hands plugin
 * controls a map facade. A control that adds its sources and layers to the map
 * and mirrors them into the GeoLibre store - the Web Services catalogs do this
 * - only needs those calls to succeed and read back consistently: the store
 * record is what the renderer draws. This keeps the style the control built,
 * with MapLibre's contract for each call (a duplicate id or unknown layer
 * reports an `error` event rather than throwing, as MapLibre does), so the
 * control's own bookkeeping (`getLayer` before `addLayer`, `getStyle().sources`
 * to read tile URLs back) works. Nothing here is rendered.
 */
export function createShadowStyle(host: ShadowStyleHost): ShadowStyleMethods & {
  /**
   * The recorded style itself, uncopied, for a host-side reader that draws
   * it; unlike `getStyle`, which a control may mutate, the caller must not
   * edit it. Not a MapLibre method: keep it off the map facade.
   */
  peek: () => {
    sources: Record<string, Record<string, unknown>>;
    layers: LayerSpecification[];
  };
} {
  const sources = new Map<string, Record<string, unknown>>();
  const layers: LayerSpecification[] = [];
  let changeQueued = false;

  // MapLibre fires `styledata` after a style edit, asynchronously; so does
  // this, once per burst of edits, so a listener never re-enters mid-call.
  const changed = (sourceId?: string) => {
    if (sourceId !== undefined)
      queueMicrotask(() =>
        host.fire("sourcedata", {
          dataType: "source",
          sourceId,
          isSourceLoaded: true,
        }),
      );
    if (changeQueued) return;
    changeQueued = true;
    queueMicrotask(() => {
      changeQueued = false;
      host.fire("styledata", { dataType: "style" });
      host.fire("data", { dataType: "style" });
    });
  };
  const fail = (message: string) => {
    host.fire("error", { error: new Error(message) });
    return host.self();
  };
  const layerIndex = (id: string) => layers.findIndex((layer) => layer.id === id);
  /** Where a layer goes: before `beforeId`, at the top without one, or null when it is unknown. */
  const insertAt = (beforeId?: string): number | null => {
    if (beforeId === undefined) return layers.length;
    const index = layerIndex(beforeId);
    return index < 0 ? null : index;
  };

  const sourceView = (id: string, spec: Record<string, unknown>): ShadowSource => {
    const update = (patch: Record<string, unknown>, dataChanged = false) => {
      // Merge into the recorded spec, not the one this view was built from; a
      // view of a removed source is detached, as a removed MapLibre source is.
      const current = sources.get(id);
      if (!current) return sourceView(id, spec);
      sources.set(id, { ...current, ...patch });
      if (dataChanged) host.onSourceDataChange?.(id);
      changed(id);
      return sourceView(id, sources.get(id)!);
    };
    return {
      ...spec,
      id,
      type: String(spec.type),
      // The live entry, as a held MapLibre source reflects later edits.
      serialize: () => structuredClone(sources.get(id) ?? spec) as unknown as SourceSpecification,
      setData: (data) => update({ data }, true),
      setTiles: (tiles) => update({ tiles: [...tiles] }),
      setUrl: (url) => update({ url }),
      setCoordinates: (coordinates) => update({ coordinates }),
    };
  };

  const updateLayer = (
    layerId: string,
    edit: (layer: LayerSpecification) => LayerSpecification,
  ): unknown => {
    const index = layerIndex(layerId);
    if (index < 0) return fail(`Cannot style non-existing layer "${layerId}".`);
    layers[index] = edit(layers[index]);
    changed();
    return host.self();
  };
  const cloneValue = (value: unknown): unknown =>
    value !== null && typeof value === "object" ? structuredClone(value) : value;
  const readProperty = (layerId: string, group: "paint" | "layout", name: string) => {
    const layer = layers[layerIndex(layerId)] as
      | (LayerSpecification & Record<"paint" | "layout", Record<string, unknown> | undefined>)
      | undefined;
    return cloneValue(layer?.[group]?.[name]);
  };
  const writeProperty =
    (group: "paint" | "layout") => (layerId: string, name: string, value: unknown) => {
      const index = layerIndex(layerId);
      if (index < 0) return fail(`Cannot style non-existing layer "${layerId}".`);
      const layer = layers[index];
      const current = (layer as unknown as Record<string, Record<string, unknown> | undefined>)[
        group
      ];
      const deleting = value === undefined || value === null;
      const hadKey = Boolean(current && Object.hasOwn(current, name));
      if (deleting && !hadKey) return host.self();
      const prev = hadKey ? current![name] : undefined;
      if (
        !deleting &&
        hadKey &&
        (prev === value ||
          (value !== null &&
            prev !== null &&
            typeof value === "object" &&
            typeof prev === "object" &&
            JSON.stringify(prev) === JSON.stringify(value)))
      ) {
        return host.self();
      }
      const next = { ...current };
      if (deleting) delete next[name];
      else next[name] = cloneValue(value);
      layers[index] = { ...layer, [group]: next } as LayerSpecification;
      changed();
      return host.self();
    };

  return {
    addSource: (id, spec) => {
      if (sources.has(id)) return fail(`Source "${id}" already exists.`);
      sources.set(id, { ...(spec as unknown as Record<string, unknown>) });
      host.onSourceDataChange?.(id);
      changed(id);
      return host.self();
    },
    getSource: (id) => {
      const spec = sources.get(id);
      return spec ? sourceView(id, spec) : undefined;
    },
    removeSource: (id) => {
      if (!sources.has(id)) return fail(`There is no source with ID "${id}".`);
      const user = layers.find((layer) => "source" in layer && layer.source === id);
      if (user)
        return fail(`Source "${id}" cannot be removed while layer "${user.id}" is using it.`);
      sources.delete(id);
      host.onSourceDataChange?.(id);
      changed();
      return host.self();
    },
    isSourceLoaded: (id) => sources.has(id),
    areTilesLoaded: () => true,
    addLayer: (layer, beforeId) => {
      if (layerIndex(layer.id) >= 0) return fail(`Layer "${layer.id}" already exists.`);
      const source = "source" in layer ? layer.source : undefined;
      let recorded: LayerSpecification;
      const inlineSource = Boolean(source && typeof source === "object");
      if (inlineSource) {
        // MapLibre accepts an inline source spec and registers it under the
        // layer's id.
        if (sources.has(layer.id)) return fail(`Source "${layer.id}" already exists.`);
        sources.set(layer.id, { ...(source as Record<string, unknown>) });
        recorded = { ...layer, source: layer.id } as LayerSpecification;
      } else {
        if (typeof source === "string" && !sources.has(source)) {
          return fail(`Source "${source}" not found.`);
        }
        recorded = layer as LayerSpecification;
      }
      const at = insertAt(beforeId);
      if (at === null) {
        if (inlineSource) sources.delete(layer.id);
        return fail(`Cannot add layer "${layer.id}" before non-existing layer "${beforeId}".`);
      }
      layers.splice(at, 0, structuredClone(recorded));
      if (inlineSource) host.onSourceDataChange?.(layer.id);
      changed(inlineSource ? layer.id : undefined);
      return host.self();
    },
    getLayer: (id) => {
      const layer = layers[layerIndex(id)];
      return layer ? structuredClone(layer) : undefined;
    },
    removeLayer: (id) => {
      const index = layerIndex(id);
      if (index < 0) return fail(`Cannot remove non-existing layer "${id}".`);
      layers.splice(index, 1);
      changed();
      return host.self();
    },
    moveLayer: (id, beforeId) => {
      const index = layerIndex(id);
      if (index < 0) return fail(`The layer "${id}" does not exist in the map's style.`);
      if (id === beforeId) return host.self();
      if (beforeId !== undefined && layerIndex(beforeId) < 0)
        return fail(`Layer "${beforeId}" does not exist in the map's style.`);
      const [layer] = layers.splice(index, 1);
      const targetIndex = insertAt(beforeId)!;
      layers.splice(targetIndex, 0, layer);
      if (targetIndex !== index) changed();
      return host.self();
    },
    getLayersOrder: () => layers.map((layer) => layer.id),
    setLayerZoomRange: (layerId, minzoom, maxzoom) =>
      updateLayer(layerId, (layer) => ({ ...layer, minzoom, maxzoom })),
    setPaintProperty: writeProperty("paint"),
    getPaintProperty: (layerId, name) => readProperty(layerId, "paint", name),
    setLayoutProperty: writeProperty("layout"),
    getLayoutProperty: (layerId, name) => readProperty(layerId, "layout", name),
    setFilter: (layerId, filter) =>
      updateLayer(layerId, (layer) => {
        const next = { ...layer } as LayerSpecification & {
          filter?: FilterSpecification;
        };
        if (filter === undefined || filter === null) delete next.filter;
        else next.filter = filter;
        return next;
      }),
    getFilter: (layerId) =>
      (layers[layerIndex(layerId)] as { filter?: FilterSpecification } | undefined)?.filter,
    getStyle: () =>
      structuredClone({
        version: 8,
        sources: Object.fromEntries(sources) as unknown as StyleSpecification["sources"],
        layers,
      }),
    isStyleLoaded: () => true,
    querySourceFeatures: (sourceId, params) => {
      const spec = sources.get(sourceId);
      if (!spec || spec.type !== "geojson") return [];
      const resolvedData =
        typeof spec.data === "string" && host.resolveSourceData
          ? host.resolveSourceData(sourceId, spec)
          : spec.data;
      const raw = resolvedData as { type?: string; features?: Feature[] } | undefined;
      if (!raw || typeof raw !== "object") return [];
      const list: Feature[] =
        raw.type === "FeatureCollection"
          ? Array.isArray(raw.features)
            ? raw.features.filter(Boolean)
            : []
          : raw.type === "Feature"
            ? [raw as Feature]
            : typeof raw.type === "string"
              ? [{ type: "Feature", properties: {}, geometry: raw as Geometry }]
              : [];
      const evaluator = params?.filter
        ? createStyleLayerEvaluator({
            id: "__query__",
            type: "fill",
            source: sourceId,
            filter: params.filter,
          } as never)
        : null;
      const results: Array<{
        type: "Feature";
        id: string | number | undefined;
        properties: Record<string, unknown>;
        geometry: Geometry;
        source: string;
        state: Record<string, never>;
      }> = [];
      for (const feature of list) {
        if (!feature.geometry) continue;
        if (evaluator) {
          const kind: StyleGeometryKind | null =
            feature.geometry.type === "Point" || feature.geometry.type === "MultiPoint"
              ? "Point"
              : feature.geometry.type === "LineString" ||
                  feature.geometry.type === "MultiLineString"
                ? "LineString"
                : feature.geometry.type === "Polygon" || feature.geometry.type === "MultiPolygon"
                  ? "Polygon"
                  : null;
          if (!kind) continue;
          if (
            !evaluator.passes(0, {
              id: feature.id,
              properties: feature.properties,
              kind,
            })
          )
            continue;
        }
        results.push({
          type: "Feature",
          id: feature.id,
          properties: structuredClone((feature.properties ?? {}) as Record<string, unknown>),
          geometry: structuredClone(feature.geometry),
          source: sourceId,
          state: {},
        });
      }
      return results;
    },
    peek: () => ({ sources: Object.fromEntries(sources), layers }),
  };
}

/**
 * The store layers that mirror a plugin control's native style layer: the
 * record whose id is that layer's id, that lists it in `nativeLayerIds`, that
 * reads `sourceId` (`metadata.sourceId` / `sourceIds`), or whose own derived
 * MapLibre style layer it names (`layer-<id>-fill`, see {@link storeStyleLayer}). On a renderer
 * that only records a control's style, the mirror is what is drawn and
 * picked, so a hit on it is a hit on the control's layer.
 *
 * @param layers - The store layers to search, in any order.
 * @param nativeLayerId - The control's style layer id.
 * @param sourceId - The source that style layer reads, if known.
 * @returns The mirroring layers, in the order given.
 */
export function controlLayerMirrors<L extends { id: string; metadata: Record<string, unknown> }>(
  layers: readonly L[],
  nativeLayerId: string,
  sourceId: string | undefined,
): L[] {
  return layers.filter((layer) => {
    if (layer.metadata.renderViaControlOverlay === true) return false;
    const { nativeLayerIds, sourceIds } = layer.metadata as {
      nativeLayerIds?: unknown;
      sourceIds?: unknown;
    };
    return (
      layer.id === nativeLayerId ||
      storeStyleLayerType(layer.id, nativeLayerId) !== undefined ||
      (Array.isArray(nativeLayerIds) && nativeLayerIds.includes(nativeLayerId)) ||
      (sourceId !== undefined &&
        (layer.metadata.sourceId === sourceId ||
          (Array.isArray(sourceIds) && sourceIds.includes(sourceId))))
    );
  });
}

/** The style layer type behind each suffix `syncLayers` gives a store layer's style layers. */
const STORE_STYLE_LAYER_TYPES: Record<string, LayerSpecification["type"]> = {
  fill: "fill",
  extrusion: "fill-extrusion",
  line: "line",
  circle: "circle",
  heatmap: "heatmap",
  cluster: "circle",
  "cluster-count": "symbol",
  text: "symbol",
  marker: "symbol",
  label: "symbol",
};

/**
 * A store layer's MapLibre style layer as a recording facade answers
 * `getLayer` for it: just its id, type and source.
 *
 * On MapLibre a plugin can name the style layers `syncLayers` derives for a
 * store layer it added (`layer-<id>-fill`, ...) - the STAC browser picks its
 * footprints that way. A renderer that records the plugin's style has no such
 * layers, so without this the plugin finds nothing to pick; with it, the pick
 * reaches the store layer through {@link controlLayerMirrors}.
 *
 * @param layers - The store layers.
 * @param id - The style layer id asked for.
 * @returns The layer, or undefined when no store layer derives that id.
 */
export function storeStyleLayer(
  layers: readonly { id: string }[],
  id: string,
): LayerSpecification | undefined {
  for (const layer of layers) {
    const type = storeStyleLayerType(layer.id, id);
    if (type)
      return {
        id,
        type,
        source: storeSourceId(layer.id),
      } as LayerSpecification;
  }
  return undefined;
}

/**
 * The type of the style layer `id` when `syncLayers` derives it for the store
 * layer `layerId`, else undefined. The whole remainder after the prefix must
 * be a known suffix: with store layers `a` and `a-b`, `layer-a-b-fill` is
 * `a-b`'s fill, not something of `a`'s.
 */
function storeStyleLayerType(layerId: string, id: string): LayerSpecification["type"] | undefined {
  const prefix = nativeLayerIdPrefix(layerId);
  if (!id.startsWith(prefix)) return undefined;
  const suffix = id.slice(prefix.length);
  return Object.hasOwn(STORE_STYLE_LAYER_TYPES, suffix)
    ? STORE_STYLE_LAYER_TYPES[suffix]
    : undefined;
}
