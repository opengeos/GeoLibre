import {
  BaseDomMarker,
  BasePopup,
  FEATURE_ID_PROPERTY,
  type AnchorPosition,
  type BaseDomMarkerOptions,
  type BasePopupOptions,
  type FeatureSourceName,
  type GeoJsonFeatureData,
  type GeoJsonImportFeature,
  type Geoman,
  type LngLatTuple,
  type ScreenPoint,
} from "@geoman-io/maplibre-geoman-free";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { Geometry } from "geojson";
import * as maplibregl from "maplibre-gl";
import type {
  GeoEditorPopup,
  GeoEditorPopupOptions,
} from "maplibre-gl-geo-editor";
import {
  mirrorGeomanSource,
  type GeomanSetDataSource,
} from "./geo-editor-mapbox";
import { createMapPopup } from "./map-popup";

/** Options for {@link CesiumGeomanDomMarker}, extending Geoman's marker options with offset and cursor. */
export interface CesiumGeomanDomMarkerOptions
  extends Partial<BaseDomMarkerOptions> {
  element?: HTMLElement;
  anchor?: AnchorPosition;
  offset?: [number, number] | { x: number; y: number };
  draggable?: boolean;
  cursor?: string;
}

/** Popup surface returned by {@link cesiumGeoEditorPopupFactory}. */
export interface CesiumGeoEditorPopup extends GeoEditorPopup {
  setMaxWidth(maxWidth: string): this;
  on(type: "close", listener: () => void): this;
  isOpen(): boolean;
}

/** Subset of the Cesium control map facade that {@link CesiumGeomanDomMarker} forwards pointer events to. */
interface CesiumPointerEventMap {
  fire?: (...args: never[]) => unknown;
  unproject?: (
    point: [number, number]
  ) => { lng: number; lat: number } | null | undefined;
}

/** Subset of the Cesium control map facade that {@link adaptGeomanToCesium} drives. */
export type CesiumGeomanMap = maplibregl.Map;

const FORWARDED_MARKER_EVENTS = [
  "click",
  "dblclick",
  "mousedown",
  "mouseup",
  "mousemove",
  "contextmenu",
] as const;

function normalizeOffset(
  offset: CesiumGeomanDomMarkerOptions["offset"]
): readonly [number, number] {
  if (!offset) return [0, 0];
  if (Array.isArray(offset))
    return [Number(offset[0]) || 0, Number(offset[1]) || 0];
  return [Number(offset.x) || 0, Number(offset.y) || 0];
}

function anchorShift(
  anchor: AnchorPosition,
  width: number,
  height: number
): readonly [number, number] {
  const dx = anchor.includes("left")
    ? 0
    : anchor.includes("right")
    ? -width
    : -width / 2;
  const dy = anchor.includes("top")
    ? 0
    : anchor.includes("bottom")
    ? -height
    : -height / 2;
  return [dx, dy];
}

/**
 * Interactive DOM marker anchored to the Cesium globe for Geoman's draw and
 * edit handles.
 *
 * Unlike the passive pin in `cesium-dom-marker.ts`, this keeps interactive
 * pointer events enabled (`pointerEvents: "auto"` unless the caller explicitly
 * requested `"none"`, as Geoman does for its cursor follower), supports
 * `anchor` and `offset`, hides itself past the 3D horizon or off-canvas, and
 * forwards pointer events on interactive markers to the control map facade so
 * Geoman's vertex click and drag handlers receive the original DOM target.
 */
export class CesiumGeomanDomMarker extends BaseDomMarker<HTMLElement> {
  markerInstance: HTMLElement | null;

  private readonly getScene: () => CesiumSceneHandle | null;
  private readonly element: HTMLElement;
  private readonly anchor: AnchorPosition;
  private readonly offset: readonly [number, number];
  private readonly draggable: boolean;
  private readonly cursor: string | undefined;
  private lngLat: LngLatTuple;
  private scene: CesiumSceneHandle | null = null;
  private map: CesiumPointerEventMap | null;
  private unsubscribePostRender: (() => void) | null = null;
  private pointerCleanups: Array<() => void> = [];

  constructor(
    getScene: () => CesiumSceneHandle | null,
    options: CesiumGeomanDomMarkerOptions = {},
    lngLat: LngLatTuple = [0, 0],
    map?: CesiumPointerEventMap | null
  ) {
    super();
    this.getScene = getScene;
    this.element = options.element ?? globalThis.document.createElement("div");
    this.markerInstance = this.element;
    this.anchor = options.anchor ?? "center";
    this.offset = normalizeOffset(options.offset);
    this.draggable = Boolean(options.draggable);
    this.cursor = options.cursor;
    this.lngLat = [Number(lngLat[0]), Number(lngLat[1])];
    this.map = map ?? null;
  }

  getElement(): HTMLElement | null {
    return this.markerInstance;
  }

  setLngLat(lngLat: LngLatTuple): void {
    this.lngLat = [Number(lngLat[0]), Number(lngLat[1])];
    this.update();
    this.scene?.requestRender();
  }

  getLngLat(): LngLatTuple {
    return this.markerInstance ? [this.lngLat[0], this.lngLat[1]] : [0, 0];
  }

  addTo(map?: unknown): this {
    if (map && typeof map === "object") {
      this.map = map as CesiumPointerEventMap;
    }
    this.detachScene();
    const nextScene = this.getScene();
    const parent = nextScene?.canvas.parentElement;
    if (!nextScene || !parent) return this;

    this.scene = nextScene;
    this.markerInstance = this.element;
    this.element.style.position = "absolute";
    this.element.style.zIndex = this.element.style.zIndex || "1";
    // Preserve explicit `pointer-events: none` (e.g. Geoman's cursor follower)
    // so passive markers do not swallow canvas clicks; interactive handles get
    // `auto` and a pointer/grab cursor so clicks and drags hit them.
    if (this.element.style.pointerEvents !== "none") {
      this.element.style.pointerEvents = "auto";
    }
    if (this.cursor) {
      this.element.style.cursor = this.cursor;
    } else if (this.draggable && !this.element.style.cursor) {
      this.element.style.cursor = "grab";
    } else if (
      this.element.style.pointerEvents === "auto" &&
      !this.element.style.cursor
    ) {
      this.element.style.cursor = "pointer";
    }

    if (this.element.parentElement !== parent) {
      parent.appendChild(this.element);
    }
    this.unsubscribePostRender = nextScene.scene.postRender.addEventListener(
      this.update
    );
    this.bindPointerForwarding();
    this.update();
    nextScene.requestRender();
    return this;
  }

  remove(): void {
    this.detachScene();
    this.element.remove();
    this.markerInstance = null;
  }

  private detachScene(): void {
    this.unsubscribePostRender?.();
    this.unsubscribePostRender = null;
    for (const cleanup of this.pointerCleanups.splice(0)) cleanup();
    this.scene = null;
  }

  private bindPointerForwarding(): void {
    if (this.element.style.pointerEvents === "none") return;
    const map = this.map;
    const scene = this.scene;
    if (!map?.fire || !scene) return;

    for (const name of FORWARDED_MARKER_EVENTS) {
      const listener = (originalEvent: Event) => {
        const mouse = originalEvent as MouseEvent;
        const rect = scene.canvas.getBoundingClientRect?.() ?? {
          left: 0,
          top: 0,
        };
        const x = (mouse.clientX ?? 0) - rect.left;
        const y = (mouse.clientY ?? 0) - rect.top;
        const point = new maplibregl.Point(x, y);
        const picked = map.unproject?.([x, y]);
        const lngLat =
          picked && Number.isFinite(picked.lng) && Number.isFinite(picked.lat)
            ? new maplibregl.LngLat(picked.lng, picked.lat)
            : new maplibregl.LngLat(this.lngLat[0], this.lngLat[1]);
        (map.fire as ((event: unknown) => unknown) | undefined)?.(
          new maplibregl.Event(name, {
            point,
            lngLat,
            originalEvent: mouse,
            preventDefault: () => originalEvent.preventDefault(),
          })
        );
      };
      this.element.addEventListener(name, listener);
      this.pointerCleanups.push(() =>
        this.element.removeEventListener(name, listener)
      );
    }
  }

  private readonly update = (): void => {
    const scene = this.scene;
    if (!scene) {
      this.element.style.display = "none";
      return;
    }
    const C = scene.Cesium;
    const [lng, lat] = this.lngLat;
    const height =
      scene.scene.globe?.getHeight?.(C.Cartographic.fromDegrees(lng, lat)) ?? 0;
    const world = C.Cartesian3.fromDegrees(lng, lat, height);
    // Past the horizon in 3D, worldToWindowCoordinates still lands on the visible disc.
    if (
      C.SceneMode &&
      scene.scene.mode === C.SceneMode.SCENE3D &&
      scene.camera?.positionWC &&
      typeof C.Cartesian3?.subtract === "function" &&
      typeof C.Cartesian3?.dot === "function"
    ) {
      const toEye = C.Cartesian3.subtract(
        scene.camera.positionWC,
        world,
        new C.Cartesian3()
      );
      if (C.Cartesian3.dot(world, toEye) < 0) {
        this.element.style.display = "none";
        return;
      }
    }
    const point = C.SceneTransforms.worldToWindowCoordinates(
      scene.scene,
      world
    );
    const { clientWidth, clientHeight } = scene.canvas;
    if (
      !point ||
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      point.x < 0 ||
      point.y < 0 ||
      (clientWidth > 0 && point.x > clientWidth) ||
      (clientHeight > 0 && point.y > clientHeight)
    ) {
      this.element.style.display = "none";
      return;
    }
    const [anchorDx, anchorDy] = anchorShift(
      this.anchor,
      this.element.offsetWidth || 0,
      this.element.offsetHeight || 0
    );
    this.element.style.display = "";
    this.element.style.left = `${point.x + this.offset[0] + anchorDx}px`;
    this.element.style.top = `${point.y + this.offset[1] + anchorDy}px`;
  };
}

/**
 * `maplibre-gl-geo-editor`'s `createPopup` option for the Cesium globe: builds
 * a {@link GeoEditorPopup}-compatible popup backed by `createMapPopup(map, ...)`
 * so the numerical-rotation form and feature-properties popup track the globe
 * camera via `ProjectedPopup` without duplicating projection code.
 *
 * @param map - The Cesium control map facade.
 * @returns The factory to pass as `createPopup`.
 */
export function cesiumGeoEditorPopupFactory(
  map: maplibregl.Map
): (
  options?: Partial<GeoEditorPopupOptions> & { offset?: number }
) => CesiumGeoEditorPopup {
  return (options = {}) => {
    const inner = createMapPopup(map, {
      closeButton: options.closeButton,
      closeOnClick: options.closeOnClick,
      className: options.className,
      maxWidth: options.maxWidth,
      offset: options.offset,
    });
    const wrapper: CesiumGeoEditorPopup = {
      setLngLat(lngLat) {
        inner.setLngLat(lngLat);
        return wrapper;
      },
      setHTML(html) {
        inner.setHTML(html);
        return wrapper;
      },
      setDOMContent(node) {
        inner.setDOMContent(node);
        return wrapper;
      },
      setMaxWidth(maxWidth) {
        inner.setMaxWidth(maxWidth);
        return wrapper;
      },
      addTo(targetMap) {
        inner.addTo((targetMap as maplibregl.Map) || map);
        return wrapper;
      },
      remove() {
        inner.remove();
        return wrapper;
      },
      isOpen() {
        return inner.isOpen();
      },
      on(type, listener) {
        inner.on(type, listener);
        return wrapper;
      },
    };
    return wrapper;
  };
}

/** Geoman's `BasePopup` wrapper backed by {@link cesiumGeoEditorPopupFactory}. */
class CesiumGeomanPopup extends BasePopup<CesiumGeoEditorPopup> {
  popupInstance: CesiumGeoEditorPopup | null;
  private lngLat: LngLatTuple = [0, 0];

  constructor(
    createPopup: ReturnType<typeof cesiumGeoEditorPopupFactory>,
    map: maplibregl.Map,
    options: BasePopupOptions,
    lngLat?: LngLatTuple
  ) {
    super();
    this.popupInstance = createPopup({
      closeButton: options?.closeButton,
      closeOnClick: options?.closeOnClick,
      className: options?.className,
      offset: options?.offset,
    }).addTo(map);
    if (lngLat) this.setLngLat(lngLat);
  }

  setLngLat(lngLat: LngLatTuple): void {
    this.lngLat = [Number(lngLat[0]), Number(lngLat[1])];
    this.popupInstance?.setLngLat(this.lngLat);
  }

  getLngLat(): LngLatTuple {
    return this.popupInstance ? [this.lngLat[0], this.lngLat[1]] : [0, 0];
  }

  setHtml(htmlContent: string): void {
    this.popupInstance?.setHTML(htmlContent);
  }

  remove(): void {
    this.popupInstance?.remove();
    this.popupInstance = null;
  }
}

interface QueriedOverlayFeature {
  source?: string;
  properties?: Record<string, unknown> | null;
  geometry?: Geometry;
}

/** Layer ids in `map`'s shadow style whose `source` belongs to `sourceNames`. */
function styleLayerIdsForSources(
  map: maplibregl.Map,
  sourceNames: readonly string[]
): string[] {
  const layers = map.getStyle?.()?.layers;
  if (!Array.isArray(layers) || layers.length === 0) return [];
  const allowed = new Set<string>(sourceNames);
  const ids: string[] = [];
  for (const layer of layers) {
    if (
      "source" in layer &&
      typeof layer.source === "string" &&
      allowed.has(layer.source)
    ) {
      ids.push(layer.id);
    }
  }
  return ids;
}

/** Query rendered features (point or screen box) or full source features when coordinates are omitted. */
function queryCesiumGeomanFeatures(
  map: maplibregl.Map,
  queryCoordinates: ScreenPoint | [ScreenPoint, ScreenPoint] | undefined,
  sourceNames: readonly FeatureSourceName[]
): QueriedOverlayFeature[] {
  const allowed = new Set<string>(sourceNames);
  if (queryCoordinates === undefined) {
    const out: QueriedOverlayFeature[] = [];
    for (const sourceName of sourceNames) {
      const features = map.querySourceFeatures?.(sourceName) ?? [];
      for (const feature of features) {
        out.push({
          source: sourceName,
          properties: (feature.properties ?? {}) as Record<string, unknown>,
          geometry: feature.geometry,
        });
      }
    }
    return out;
  }

  const layerIds = styleLayerIdsForSources(map, sourceNames);
  const hits = (layerIds.length > 0
    ? map.queryRenderedFeatures(queryCoordinates as never, { layers: layerIds })
    : map.queryRenderedFeatures(
        queryCoordinates as never
      )) as unknown as QueriedOverlayFeature[];
  return hits.filter(
    (hit) => typeof hit.source === "string" && allowed.has(hit.source)
  );
}

/**
 * Run `@geoman-io/maplibre-geoman-free` on the Cesium globe's control map
 * facade.
 *
 * Mirrors `adaptGeomanToMapbox`, replacing the MapLibre-specific adapter
 * members that cannot run on `CesiumMapFacade`:
 *
 * - `addSource`: applies Geoman's MapLibre-style `updateData(diff)` in-memory
 *   and pushes the full `FeatureCollection` via `ShadowSource.setData`.
 * - `createDomMarker`: uses {@link CesiumGeomanDomMarker} with 3D horizon
 *   occlusion and interactive pointer handling.
 * - `createPopup`: uses {@link cesiumGeoEditorPopupFactory} backed by
 *   `createMapPopup`.
 * - `loadImage`: records the image id without attempting to decode/upload
 *   MapLibre sprite textures (missing sprites never throw).
 * - `coordBoundsToScreenBounds`, `queryFeaturesByScreenCoordinates`, and
 *   `queryGeoJsonFeatures`: project all four corners on the 3D globe and query
 *   `CesiumMapFacade.queryRenderedFeatures` (point and screen box) cleanly.
 *
 * Call synchronously right after constructing `Geoman`, before its deferred
 * microtask `init()` runs.
 *
 * @param geoman - The Geoman instance built on the Cesium control map facade.
 * @param getScene - Accessor for the primary globe's scene handle.
 * @param map - The Cesium control map facade (`getControlMap(app)`).
 */
export function adaptGeomanToCesium(
  geoman: Geoman,
  getScene: () => CesiumSceneHandle | null,
  map: CesiumGeomanMap
): void {
  const adapter = geoman.mapAdapter;

  const addSource = adapter.addSource.bind(adapter);
  adapter.addSource = (sourceId, geoJson) => {
    const wrapper = addSource(sourceId, geoJson);
    mirrorGeomanSource(
      wrapper,
      geoJson,
      () => map.getSource(sourceId) as GeomanSetDataSource
    );
    return wrapper;
  };

  adapter.createDomMarker = (options, lngLat) =>
    new CesiumGeomanDomMarker(getScene, options, lngLat, map).addTo(map);

  const createPopup = cesiumGeoEditorPopupFactory(map);
  adapter.createPopup = ((options: BasePopupOptions, lngLat?: LngLatTuple) =>
    new CesiumGeomanPopup(
      createPopup,
      map,
      options,
      lngLat
    )) as typeof adapter.createPopup;

  adapter.loadImage = async ({ id }) => {
    try {
      if (!map.hasImage?.(id)) {
        map.addImage?.(id, null as never);
      }
    } catch {
      // Cesium has no MapLibre sprite atlas; marker points render via the circle fallback layer.
    }
  };

  adapter.coordBoundsToScreenBounds = (bounds) => {
    const [[w, s], [e, n]] = bounds;
    const corners: LngLatTuple[] = [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
    ];
    const projected = corners
      .map((corner) => adapter.project(corner))
      .filter(
        ([x, y]) =>
          Number.isFinite(x) && Number.isFinite(y) && x > -1e5 && y > -1e5
      );
    if (projected.length === 0) {
      return [adapter.project([w, s]), adapter.project([e, n])];
    }
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const [x, y] of projected) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return [
      [minX, minY],
      [maxX, maxY],
    ];
  };

  adapter.queryFeaturesByScreenCoordinates = ({
    queryCoordinates,
    sourceNames,
  }) => {
    const hits = queryCesiumGeomanFeatures(map, queryCoordinates, sourceNames);
    const seen = new Set<string>();
    const results = [];
    for (const hit of hits) {
      const featureId = hit.properties?.[FEATURE_ID_PROPERTY];
      const sourceName = hit.source as FeatureSourceName | undefined;
      if (
        (typeof featureId !== "string" && typeof featureId !== "number") ||
        !sourceName ||
        !sourceNames.includes(sourceName)
      ) {
        continue;
      }
      const key = `${sourceName}\u0000${featureId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const feature = geoman.features.get(sourceName, featureId);
      if (feature) results.push(feature);
    }
    return results;
  };

  adapter.queryGeoJsonFeatures = ({ queryCoordinates, sourceNames }) => {
    const hits = queryCesiumGeomanFeatures(map, queryCoordinates, sourceNames);
    const seen = new Set<string | number>();
    const results: GeoJsonFeatureData[] = [];
    for (const hit of hits) {
      const featureId = hit.properties?.[FEATURE_ID_PROPERTY];
      const sourceName = hit.source as FeatureSourceName | undefined;
      if (
        (typeof featureId !== "string" && typeof featureId !== "number") ||
        !sourceName ||
        !sourceNames.includes(sourceName) ||
        !hit.geometry ||
        hit.geometry.type === "GeometryCollection"
      ) {
        continue;
      }
      if (seen.has(featureId)) continue;
      seen.add(featureId);
      const geoJson: GeoJsonImportFeature = {
        id: featureId,
        type: "Feature",
        properties: (hit.properties ??
          {}) as GeoJsonImportFeature["properties"],
        geometry: hit.geometry as GeoJsonImportFeature["geometry"],
      };
      results.push({ id: featureId, sourceName, geoJson });
    }
    return results;
  };
}
