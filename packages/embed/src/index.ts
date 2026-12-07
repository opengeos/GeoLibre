/** Current GeoLibre iframe protocol version. Version 1 requests remain supported by the app. */
export const EMBED_API_VERSION = 2 as const;
export const EMBED_API_SOURCE = "geolibre" as const;

export type MapRenderer = "maplibre" | "cesium" | "mapbox" | "arcgis";

export interface Viewport {
  bbox?: [number, number, number, number] | null;
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
}

export type ViewTarget =
  | { bbox: [number, number, number, number] }
  | {
      center?: [number, number];
      zoom?: number;
      bearing?: number;
      pitch?: number;
      duration?: number;
    };

/** A GeoJSON feature as returned by `getLayerFeatures` and `getDrawnFeatures`; `id` is exactly as stored. */
export interface EmbedFeature {
  type: "Feature";
  id?: string | number;
  geometry: { type: string; coordinates?: unknown; geometries?: unknown[] } | null;
  properties: Record<string, unknown> | null;
}

export interface LayerSummary {
  id: string;
  name: string;
  type: string;
  visible: boolean;
  opacity: number;
}

export interface AddLayerSpec {
  id: string;
  name: string;
  type: string;
  source: Record<string, unknown>;
  visible?: boolean;
  opacity?: number;
  style?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  geojson?: unknown;
  beforeId?: string;
}

export interface AddDataOptions {
  styleUrl?: string;
  /**
   * Names the format of a `url` whose path cannot say, like the `dataType` URL
   * parameter: `"lidar"`, or a name an installed plugin's file handler declares.
   */
  dataType?: string | null;
  /** Fit the map to the newly added data. Defaults to true. */
  fit?: boolean;
}

export type EmbedEventMap = {
  ready: { version: string };
  /**
   * Every command already returns a promise the client settles from this ack,
   * so subscribing is only worth it to observe the traffic (logging, or an ack
   * that arrives with no request waiting for it).
   */
  ack: { requestId: string; ok: boolean; error?: string; result?: unknown };
  projectLoaded: { url: string | null; name: string; layerIds: string[] };
  selectionChanged: { layerId: string | null; featureIds: string[] };
  rendererchange: { renderer: MapRenderer };
  viewChanged: Viewport;
  toolCompleted: Record<string, unknown>;
  serverFileWritten: { path: string; toolId: string };
  /**
   * A layer's in-memory feature collection was replaced: drawings, edits,
   * attribute edits, refreshes, late-loaded data. It may fire without a content
   * change. Debounced per layer (about 250 ms). A layer appearing with features
   * counts; a layer's removal is sent at once with `removed: true`. Not sent for
   * whole project loads (use `projectLoaded`), and only when the deployment
   * grants `export:data`. Read the features with `getLayerFeatures(layerId)`.
   */
  featuresChanged: { layerId: string; featureCount: number; removed?: boolean };
};

type EventName = keyof EmbedEventMap;
type Listener<K extends EventName> = (payload: EmbedEventMap[K]) => void;

export interface ConnectOptions {
  /** Exact origin hosting the GeoLibre iframe. */
  origin: string;
  /** Time allowed for the initial ready event. Defaults to 15 seconds. */
  timeoutMs?: number;
  /** Time allowed for each command acknowledgement. Defaults to 15 seconds. */
  requestTimeoutMs?: number;
}

export interface GeoLibreEmbedClient {
  loadProject(url: string): Promise<void>;
  setView(target: ViewTarget): Promise<void>;
  highlightFeature(payload: {
    layerId: string;
    featureId?: string | number;
    featureIds?: Array<string | number>;
    filter?: Record<string, unknown>;
    fit?: boolean;
  }): Promise<void>;
  openTool(id: string, params?: Record<string, string | number | boolean>): Promise<void>;
  setLayerVisibility(layerId: string, visible: boolean): Promise<void>;
  listLayers(): Promise<LayerSummary[]>;
  setFilter(layerId: string, expression: unknown[] | null): Promise<void>;
  setRenderer(renderer: MapRenderer): Promise<void>;
  getRenderer(): Promise<MapRenderer>;
  getViewport(): Promise<Viewport>;
  addLayer(spec: AddLayerSpec): Promise<string>;
  addData(url: string, options?: AddDataOptions): Promise<string[]>;
  exportImage(): Promise<string>;
  /**
   * Read a layer's features (WGS84, ids exactly as stored), the same as the
   * plugin API's `getLayerFeatures`. Rejects for an unknown layer. A layer
   * that holds no in-memory features (raster, tiles, remote vector sources)
   * resolves to an empty array. An empty array therefore means "no in-memory
   * features" (an empty layer, or a raster, tile or remote source); the layer
   * `type` from `listLayers` cannot tell these apart. Removed layers reject.
   */
  getLayerFeatures(layerId: string): Promise<EmbedFeature[]>;
  /**
   * Read the user's free drawings (all Sketches layers, combined), the same as
   * the plugin API's `getDrawnFeatures`. Resolves to an empty array when
   * nothing is drawn yet.
   */
  getDrawnFeatures(): Promise<EmbedFeature[]>;
  on<K extends EventName>(type: K, listener: Listener<K>): () => void;
  disconnect(): void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

function validOrigin(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin === "null") {
    throw new Error("origin must be an http(s) origin");
  }
  return url.origin;
}

/** Connect to a framed GeoLibre app and wait until its embed API is ready. */
export function connect(
  iframe: HTMLIFrameElement,
  options: ConnectOptions,
): Promise<GeoLibreEmbedClient> {
  // Every failure leaves through the returned promise, including this one:
  // `validOrigin` throws synchronously, and a caller writing
  // `connect(iframe, opts).catch(...)` — the shape the `Promise` return type
  // invites — would never see it, because the throw happens before `.catch` is
  // attached.
  let origin: string;
  try {
    origin = validOrigin(options.origin);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  const target = iframe.contentWindow;
  if (!target) return Promise.reject(new Error("The iframe has no contentWindow"));

  let sequence = 0;
  let disconnected = false;
  const pending = new Map<string, Pending>();
  const listeners = new Map<EventName, Set<(payload: never) => void>>();

  const send = <T>(type: string, payload: Record<string, unknown> = {}): Promise<T> => {
    if (disconnected) return Promise.reject(new Error("The GeoLibre client is disconnected"));
    const requestId = `geolibre-${Date.now()}-${++sequence}`;
    try {
      target.postMessage({ v: EMBED_API_VERSION, type, payload, requestId }, origin);
    } catch (error) {
      let reason: Error;
      if (error instanceof Error) {
        reason = error;
      } else {
        try {
          reason = new Error(String(error));
        } catch {
          reason = new Error("postMessage failed");
        }
      }
      return Promise.reject(reason);
    }
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Timed out waiting for a response to "${type}"`));
      }, options.requestTimeoutMs ?? 15_000);
      pending.set(requestId, {
        resolve: (value) => {
          window.clearTimeout(timer);
          resolve(value as T);
        },
        reject: (reason) => {
          window.clearTimeout(timer);
          reject(reason);
        },
      });
    });
  };

  let readyResolve: ((client: GeoLibreEmbedClient) => void) | null = null;
  let readyReject: ((error: Error) => void) | null = null;
  let readySettled = false;
  const resolveReady = () => {
    if (readySettled) return;
    readySettled = true;
    readyResolve?.(client);
  };
  const rejectReady = (error: Error) => {
    if (readySettled) return;
    readySettled = true;
    readyReject?.(error);
  };
  const ready = new Promise<GeoLibreEmbedClient>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const client: GeoLibreEmbedClient = {
    loadProject: (url) => send("loadProject", { url }),
    setView: (target) => send("setView", target as unknown as Record<string, unknown>),
    highlightFeature: (payload) =>
      send("highlightFeature", payload as unknown as Record<string, unknown>),
    openTool: (id, params = {}) => send("openTool", { id, params }),
    setLayerVisibility: (layerId, visible) => send("setLayerVisibility", { layerId, visible }),
    listLayers: () => send<LayerSummary[]>("listLayers"),
    setFilter: (layerId, expression) => send("setFilter", { layerId, expression }),
    setRenderer: (renderer) => send("setRenderer", { renderer }),
    getRenderer: () => send<MapRenderer>("getRenderer"),
    getViewport: () => send<Viewport>("getViewport"),
    addLayer: (spec) => send<string>("addLayer", { spec }),
    addData: (url, options = {}) => send<string[]>("addData", { url, ...options }),
    exportImage: () => send<string>("exportImage"),
    getLayerFeatures: (layerId) => send<EmbedFeature[]>("getLayerFeatures", { layerId }),
    getDrawnFeatures: () => send<EmbedFeature[]>("getDrawnFeatures", {}),
    on: (type, listener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener as (payload: never) => void);
      listeners.set(type, set);
      return () => set.delete(listener as (payload: never) => void);
    },
    disconnect: () => {
      if (disconnected) return;
      disconnected = true;
      window.removeEventListener("message", receive);
      for (const request of pending.values()) request.reject(new Error("Client disconnected"));
      pending.clear();
      listeners.clear();
    },
  };

  const receive = (event: MessageEvent) => {
    if (event.source !== target || event.origin !== origin) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || data.source !== EMBED_API_SOURCE || data.v !== EMBED_API_VERSION) return;
    const type = data.type as EventName;
    const payload = (data.payload ?? {}) as Record<string, unknown>;
    if (type === "ack") {
      // Settling the command promise is the ack's job, but it stays an event
      // too: `ack` is a key of `EmbedEventMap`, so `on("ack", …)` type-checks
      // and has to fire — including for an ack with no pending request, which
      // is exactly the case a host would subscribe to see.
      const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
      const request = requestId ? pending.get(requestId) : undefined;
      if (requestId && request) {
        pending.delete(requestId);
        if (payload.ok === true) request.resolve(payload.result);
        else request.reject(new Error(String(payload.error ?? "GeoLibre request failed")));
      }
    } else if (type === "ready") {
      resolveReady();
    }
    for (const listener of listeners.get(type) ?? []) listener(payload as never);
  };
  window.addEventListener("message", receive);

  // If the iframe already finished booting (e.g. connect() called from
  // iframe.onload), send a readiness ping so the app replies immediately with
  // `ready` instead of letting connect() wait until timeout.
  try {
    target.postMessage(
      { v: EMBED_API_VERSION, type: "ping", payload: {}, requestId: null },
      origin,
    );
  } catch {
    // Ignore transient postMessage failures; ready listener still waits until timeout.
  }

  const timer = window.setTimeout(() => {
    client.disconnect();
    rejectReady(new Error("Timed out waiting for GeoLibre"));
  }, options.timeoutMs ?? 15_000);
  return ready.finally(() => window.clearTimeout(timer));
}
