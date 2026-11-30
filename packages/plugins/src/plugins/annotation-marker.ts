import * as maplibregl from "maplibre-gl";

/**
 * The subset of MapLibre's `Marker` the Elements panel drives: pins, sticky
 * notes and image cards are DOM elements pinned to a coordinate.
 */
export interface AnnotationMarker {
  setLngLat(lngLat: [number, number]): AnnotationMarker;
  getElement(): HTMLElement;
  remove(): void;
}

export interface AnnotationMarkerOptions {
  element: HTMLElement;
  /** Where the element sits relative to the coordinate. Defaults to `center`. */
  anchor?: "bottom" | "center";
}

/**
 * Pin a DOM element to a coordinate on whichever engine draws the map.
 *
 * On a MapLibre map this is MapLibre's own `Marker`. Any other map (Mapbox,
 * ArcGIS, or Cesium control facade) cannot take a MapLibre `Marker` because
 * its `_update` reads `map._camera.transform`, which those maps do not have.
 * They get a plain element in the canvas container repositioned through
 * `project()` on every camera move and render frame.
 *
 * @param map - The primary map or control facade (see `getControlMap`).
 * @param options - The element to pin and its anchor.
 * @returns A marker; call `setLngLat` to place it and `remove` to tear it down.
 */
export function createAnnotationMarker(
  map: maplibregl.Map,
  options: AnnotationMarkerOptions
): AnnotationMarker {
  if (map instanceof maplibregl.Map) {
    const marker = new maplibregl.Marker({
      element: options.element,
      anchor: options.anchor,
    });
    // MapLibre's marker projects its coordinate the moment it is added, so it
    // joins the map on the first `setLngLat`, never before.
    let added = false;
    const wrapper: AnnotationMarker = {
      setLngLat(lngLat) {
        marker.setLngLat(lngLat);
        if (!added) {
          marker.addTo(map);
          added = true;
        }
        return wrapper;
      },
      getElement: () => marker.getElement(),
      remove: () => marker.remove(),
    };
    return wrapper;
  }
  return new ProjectedMarker(map, options);
}

/** Camera and frame events that reposition a projected marker. */
const FOLLOW_EVENTS = ["move", "moveend", "resize", "render"] as const;

/** Sentinel threshold below which a projected point is treated as off-screen (e.g. Cesium horizon occlusion). */
const OFF_SCREEN_THRESHOLD_PX = -1e5;

/** A DOM marker positioned by `project()`, for maps that are not MapLibre's. */
class ProjectedMarker implements AnnotationMarker {
  private lngLat: [number, number] | null = null;
  private readonly element: HTMLElement;
  private readonly anchor: "bottom" | "center";
  private readonly visibleDisplay: string;
  private removed = false;

  constructor(
    private readonly map: maplibregl.Map,
    options: AnnotationMarkerOptions
  ) {
    this.element = options.element;
    this.anchor = options.anchor ?? "center";
    this.visibleDisplay =
      this.element.style.display === "none" ? "" : this.element.style.display;
    // Both libraries' marker stylesheets give these classes the absolute
    // placement and `will-change: transform`; set the essentials inline too so
    // the element is placed even where neither stylesheet is loaded.
    this.element.classList.add("maplibregl-marker", "mapboxgl-marker");
    this.element.style.position = "absolute";
    this.element.style.top = "0";
    this.element.style.left = "0";
    this.element.style.willChange = "transform";
    map.getCanvasContainer().appendChild(this.element);
    for (const type of FOLLOW_EVENTS) map.on(type, this.update);
  }

  setLngLat(lngLat: [number, number]): AnnotationMarker {
    this.lngLat = lngLat;
    this.update();
    return this;
  }

  getElement(): HTMLElement {
    return this.element;
  }

  remove(): void {
    if (this.removed) return;
    this.removed = true;
    for (const type of FOLLOW_EVENTS) this.map.off(type, this.update);
    this.element.remove();
  }

  private readonly update = (): void => {
    if (this.removed || !this.lngLat) return;
    const point = this.map.project(this.lngLat);
    const container = this.map.getCanvasContainer();
    const width = container.clientWidth;
    const height = container.clientHeight;
    const visible =
      Number.isFinite(point.x) &&
      Number.isFinite(point.y) &&
      point.x > OFF_SCREEN_THRESHOLD_PX &&
      point.y > OFF_SCREEN_THRESHOLD_PX &&
      (!width || (point.x >= 0 && point.x <= width)) &&
      (!height || (point.y >= 0 && point.y <= height));
    if (!visible) {
      this.element.style.display = "none";
      return;
    }
    this.element.style.display = this.visibleDisplay;
    const offset =
      this.anchor === "bottom"
        ? "translate(-50%, -100%)"
        : "translate(-50%, -50%)";
    this.element.style.transform = `${offset} translate(${point.x}px, ${point.y}px)`;
  };
}
