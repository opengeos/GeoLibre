import * as maplibregl from "maplibre-gl";
import type { CesiumSceneHandle } from "@geolibre/map";
import type {
  GeoAgentMapEngine,
  GeoAgentMarker,
  GeoAgentPopup,
} from "maplibre-gl-geoagent";
import type { GeoLibreAppAPI } from "../types";
import {
  createCesiumDomMarker,
  type CesiumDomMarker,
} from "./cesium-dom-marker";
import { createMapPopup, type MapPopup } from "./map-popup";
import { getControlMap, getStyleMap } from "./style-map";

/** A longitude/latitude in any of the forms MapLibre's `LngLatLike` accepts. */
export type CesiumGeoAgentLngLatInput =
  | [number, number]
  | { lng: number; lat: number }
  | { lon: number; lat: number };

export interface CesiumGeoAgentMarkerOptions {
  color?: string;
  element?: HTMLElement;
  [key: string]: unknown;
}

export interface CesiumGeoAgentPopupOptions {
  closeButton?: boolean;
  closeButtonLabel?: string;
  className?: string;
  offset?: number;
  [key: string]: unknown;
}

interface CesiumGeoAgentPopupLike extends GeoAgentPopup {
  setLngLat?: (lngLat: CesiumGeoAgentLngLatInput) => unknown;
  addTo?: (map?: unknown) => unknown;
  remove?: () => unknown;
  isOpen?: () => boolean;
}

type GeoAgentEngineApp = Pick<
  GeoLibreAppAPI,
  "getMapboxGl" | "getMapRenderer"
> &
  Partial<
    Pick<
      GeoLibreAppAPI,
      | "getMap"
      | "getMapboxMap"
      | "getArcgisControlMap"
      | "getCesiumControlMap"
      | "getCesiumScene"
    >
  >;

function normalizeLngLat(value: CesiumGeoAgentLngLatInput): [number, number] {
  if (Array.isArray(value)) return [Number(value[0]), Number(value[1])];
  const lng = "lng" in value ? value.lng : value.lon;
  return [Number(lng), Number(value.lat)];
}

function createGeoAgentPinElement(color: string): HTMLButtonElement {
  const doc = globalThis.document;
  const el = doc.createElement("button");
  el.type = "button";
  el.className = "geolibre-cesium-geoagent-marker maplibregl-marker";
  el.setAttribute("aria-label", "Map marker");
  el.dataset.color = color;
  Object.assign(el.style, {
    display: "block",
    width: "24px",
    height: "24px",
    padding: "0",
    margin: "0",
    borderRadius: "50% 50% 50% 0",
    transform: "rotate(-45deg)",
    backgroundColor: color,
    border: "2px solid #ffffff",
    boxShadow: "0 2px 6px rgba(0, 0, 0, 0.35)",
    boxSizing: "border-box",
    cursor: "pointer",
    pointerEvents: "auto",
  });
  const dot = doc.createElement("span");
  dot.setAttribute("aria-hidden", "true");
  Object.assign(dot.style, {
    display: "block",
    width: "8px",
    height: "8px",
    borderRadius: "50%",
    backgroundColor: "#ffffff",
    margin: "6px auto 0",
  });
  el.appendChild(dot);
  return el;
}

/**
 * MapLibre-shaped Popup backed by {@link createMapPopup} for the Cesium globe.
 *
 * MapLibre's own `Popup` reads `map._camera.transform`, which the Cesium
 * control facade does not have; wrapping `createMapPopup` projects the popup
 * on every render frame and hides it cleanly behind the horizon or off-screen.
 */
export class CesiumGeoAgentPopup implements GeoAgentPopup {
  private readonly popup: MapPopup;
  private readonly getMap: () => maplibregl.Map | null;

  constructor(
    options: CesiumGeoAgentPopupOptions = {},
    getMap: () => maplibregl.Map | null = () => null
  ) {
    this.getMap = getMap;
    this.popup = createMapPopup((getMap() ?? {}) as maplibregl.Map, {
      closeButton:
        typeof options.closeButton === "boolean" ? options.closeButton : true,
      closeButtonLabel:
        typeof options.closeButtonLabel === "string"
          ? options.closeButtonLabel
          : undefined,
      className:
        typeof options.className === "string" ? options.className : undefined,
      offset: typeof options.offset === "number" ? options.offset : 18,
    });
  }

  setLngLat(lngLat: CesiumGeoAgentLngLatInput): this {
    this.popup.setLngLat(normalizeLngLat(lngLat));
    return this;
  }

  setText(text: string): this {
    this.popup.setText(text);
    return this;
  }

  setHTML(html: string): this {
    const wrapper = globalThis.document.createElement("div");
    wrapper.innerHTML = html;
    this.popup.setDOMContent(wrapper);
    return this;
  }

  setDOMContent(content: Node): this {
    this.popup.setDOMContent(content);
    return this;
  }

  addTo(map?: unknown): this {
    const target = (map as maplibregl.Map | null | undefined) ?? this.getMap();
    if (target) this.popup.addTo(target);
    return this;
  }

  remove(): this {
    this.popup.remove();
    return this;
  }

  isOpen(): boolean {
    return this.popup.isOpen();
  }
}

/**
 * MapLibre-shaped Marker backed by {@link createCesiumDomMarker} for the
 * Cesium globe, with click-to-toggle popup support.
 */
export class CesiumGeoAgentMarker implements GeoAgentMarker {
  private readonly element: HTMLElement;
  private readonly domMarker: CesiumDomMarker;
  private readonly getMap: () => maplibregl.Map | null;
  private lngLat: [number, number] | null = null;
  private map: maplibregl.Map | null = null;
  private popup: CesiumGeoAgentPopupLike | null = null;
  private clickBound = false;

  private readonly onClick = (event: Event): void => {
    event.stopPropagation?.();
    this.togglePopup();
  };

  constructor(
    options: CesiumGeoAgentMarkerOptions = {},
    getScene: () => CesiumSceneHandle | null = () => null,
    getMap: () => maplibregl.Map | null = () => null
  ) {
    this.getMap = getMap;
    const color =
      typeof options.color === "string" && options.color.trim()
        ? options.color.trim()
        : "#3388ff";
    this.element = options.element ?? createGeoAgentPinElement(color);
    this.domMarker = createCesiumDomMarker(getScene, this.element);
  }

  setLngLat(lngLat: CesiumGeoAgentLngLatInput): this {
    this.lngLat = normalizeLngLat(lngLat);
    this.domMarker.setLngLat(this.lngLat);
    this.popup?.setLngLat?.(this.lngLat);
    return this;
  }

  addTo(map: unknown): this {
    this.map = (map as maplibregl.Map | null | undefined) ?? this.getMap();
    this.domMarker.addTo(map);
    // createCesiumDomMarker disables pointer events by default; restore them
    // so clicking the marker toggles its attached popup.
    this.element.style.pointerEvents = "auto";
    this.element.style.cursor = "pointer";
    if (!this.clickBound) {
      this.element.addEventListener("click", this.onClick);
      this.clickBound = true;
    }
    return this;
  }

  setPopup(popup?: unknown): this {
    const next = (popup as CesiumGeoAgentPopupLike | null | undefined) ?? null;
    if (this.popup && this.popup !== next && this.popup.isOpen?.()) {
      this.popup.remove?.();
    }
    this.popup = next;
    if (this.popup && this.lngLat) {
      this.popup.setLngLat?.(this.lngLat);
    }
    return this;
  }

  getPopup(): CesiumGeoAgentPopupLike | null {
    return this.popup;
  }

  togglePopup(): this {
    if (!this.popup) return this;
    if (this.popup.isOpen?.()) {
      this.popup.remove?.();
      return this;
    }
    if (this.lngLat) {
      this.popup.setLngLat?.(this.lngLat);
    }
    const target = this.map ?? this.getMap();
    if (target) {
      this.popup.addTo?.(target);
    }
    return this;
  }

  getElement(): HTMLElement {
    return this.element;
  }

  remove(): this {
    if (this.popup?.isOpen?.()) {
      this.popup.remove?.();
    }
    if (this.clickBound) {
      this.element.removeEventListener("click", this.onClick);
      this.clickBound = false;
    }
    this.domMarker.remove();
    this.map = null;
    return this;
  }
}

/**
 * Whether `app` is currently hosting GeoAgent on the Cesium globe.
 *
 * Follows the same renderer-first rule as {@link geoAgentMapEngine} so a
 * mid-swap window cannot misclassify an outgoing scene handle.
 */
export function isCesiumGeoAgentHost(
  app: GeoAgentEngineApp | null | undefined
): boolean {
  if (!app) return false;
  const renderer = app.getMapRenderer?.();
  // eslint-disable-next-line local/no-renderer-kind-checks -- identifies Cesium for the GeoAgent engine descriptor and prompt
  if (renderer) return renderer === "cesium";
  return (
    !getStyleMap(app) &&
    Boolean(app.getCesiumScene?.() || app.getCesiumControlMap?.())
  );
}

/**
 * Which map library the GeoAgent tools should speak.
 *
 * Almost every tool already stays on the Style Spec surface both 2D engines
 * share. Four cannot, and each breaks differently on a mapbox-gl map:
 * `add_marker` builds MapLibre's `Marker`/`Popup` (whose position update reads
 * `map._camera.transform` and throws), `set_projection` writes `{ type }`
 * (Mapbox takes a name string), `get_map_state` reads `projection.type` (which
 * is `undefined` there), and `run_maplibre_script` hands user-authored code the
 * wrong namespace. `maplibre-gl-geoagent` 0.6.0 takes the engine as one option
 * and all four follow it — which matters more here than in a control that
 * simply fails to mount: an agent run that breaks does so mid-way, after it has
 * already changed the map.
 *
 * On the Cesium globe, the control facade speaks the MapLibre Style Spec
 * surface (including `{ type }` projection), so `kind` stays `"maplibre"` while
 * `Marker` and `Popup` are replaced by {@link CesiumGeoAgentMarker} and
 * {@link CesiumGeoAgentPopup}, which project through Cesium rather than reading
 * MapLibre's internal camera transform.
 *
 * Lives in its own module so it can be unit-tested: the plugin's entry module
 * pulls the Earth Engine browser client in at import time.
 *
 * Two deliberate choices about *when* things are read. The engine is decided
 * from the renderer, which the store flips synchronously, rather than from the
 * namespace, which only appears once `MapboxEngine` has mounted — and GeoAgent
 * is built behind a dynamic import, so that window is wide. The renderer is
 * authoritative when the host reports one; the namespace only answers for a
 * host that does not. And the namespace itself is resolved on access rather
 * than now, so a control constructed while the engine was still mounting still
 * hands its tools the right library.
 *
 * @param app - The plugin host API, read for the renderer and the namespace.
 * @returns The Mapbox engine descriptor on a Mapbox host, a Cesium-backed
 *   MapLibre descriptor on a Cesium host, else `undefined`, which leaves the
 *   upstream default of this package's own `maplibre-gl`.
 */
export function geoAgentMapEngine(
  app: GeoAgentEngineApp | null | undefined
): GeoAgentMapEngine | undefined {
  const renderer = app?.getMapRenderer?.();
  // The renderer decides, and the namespace only stands in for a host that has
  // no renderer to report. They disagree during a swap: the store flips
  // `primaryRenderer` first and the outgoing engine is cleared after, so a
  // `getMapboxGl()` that still answers would otherwise hand a MapLibre host a
  // Mapbox descriptor — the same wrong-engine failure, in the other direction.
  // eslint-disable-next-line local/no-renderer-kind-checks -- builds the Mapbox engine descriptor
  const mapbox = renderer ? renderer === "mapbox" : !!app?.getMapboxGl?.();
  if (mapbox) {
    return {
      kind: "mapbox",
      // The whole namespace, not a narrowed subset: `run_maplibre_script` passes
      // it straight to the script it runs, so a script reaching for
      // `LngLatBounds` must find the engine's own. Read on access: the control
      // stores this descriptor and its tools only dereference `namespace` when a
      // tool actually runs, long after the map exists.
      get namespace(): GeoAgentMapEngine["namespace"] {
        const mapboxgl = app?.getMapboxGl?.();
        if (!mapboxgl) {
          // Unreachable once a tool can run (see above); loud rather than
          // silently handing the agent MapLibre's classes, which throw later.
          throw new Error(
            "GeoAgent needs the mapbox-gl namespace to drive a Mapbox map."
          );
        }
        return mapboxgl as unknown as GeoAgentMapEngine["namespace"];
      },
    };
  }

  if (!isCesiumGeoAgentHost(app)) return undefined;

  const getScene = () => app?.getCesiumScene?.() ?? null;
  const getMap = () => getControlMap(app);

  class BoundCesiumGeoAgentMarker extends CesiumGeoAgentMarker {
    constructor(options?: CesiumGeoAgentMarkerOptions) {
      super(options, getScene, getMap);
    }
  }

  class BoundCesiumGeoAgentPopup extends CesiumGeoAgentPopup {
    constructor(options?: CesiumGeoAgentPopupOptions) {
      super(options, getMap);
    }
  }

  const namespace: GeoAgentMapEngine["namespace"] = {
    ...maplibregl,
    Marker:
      BoundCesiumGeoAgentMarker as unknown as GeoAgentMapEngine["namespace"]["Marker"],
    Popup:
      BoundCesiumGeoAgentPopup as unknown as GeoAgentMapEngine["namespace"]["Popup"],
  };

  return {
    kind: "maplibre",
    namespace,
  };
}
