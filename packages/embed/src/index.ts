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

/** A polygon geometry, the value of an `"aoi"` app parameter. */
export type AreaOfInterest =
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] };

interface AppParameterBase {
  id: string;
  label: string;
  description?: string;
}

/** A control the project declares, as returned by `getAppParameters`. */
export type AppParameter =
  | (AppParameterBase & {
      type: "number";
      value: number;
      defaultValue: number;
      min: number;
      max: number;
      step?: number;
      unit?: string;
    })
  | (AppParameterBase & {
      type: "select";
      value: string;
      defaultValue: string;
      options: Array<{ value: string; label?: string }>;
    })
  | (AppParameterBase & { type: "boolean"; value: boolean; defaultValue: boolean })
  | (AppParameterBase & {
      type: "date-range";
      /** Inclusive `[start, end]` pair of ISO 8601 dates. */
      value: [string, string];
      defaultValue: [string, string];
      minDate?: string;
      maxDate?: string;
    })
  | (AppParameterBase & {
      type: "aoi";
      /** `null` means no area is set. */
      value: AreaOfInterest | null;
      defaultValue: AreaOfInterest | null;
    });

export type AppParameterValue = AppParameter["value"];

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

export interface RequestOptions {
  /** Optional signal to cancel waiting for this operation. */
  signal?: AbortSignal;
  /** Override the client's default `requestTimeoutMs` for this call. */
  timeoutMs?: number;
}

export interface AddDataOptions extends RequestOptions {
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
  ready: {
    version: string;
    instanceId?: string;
    documentReadyState?: "loading" | "interactive" | "complete";
  };
  /**
   * Fired after an already-connected iframe reloads and completes a fresh
   * handshake. All existing `on(...)` subscriptions stay attached.
   */
  reloaded: { version?: string; instanceId?: string };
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
  /** Optional signal to abort waiting for the initial connection handshake. */
  signal?: AbortSignal;
}

export interface GeoLibreEmbedClient {
  /**
   * Resolves immediately when the iframe is ready, or waits for an in-progress
   * iframe reload to finish its handshake.
   */
  ready(options?: RequestOptions): Promise<void>;
  loadProject(url: string, options?: RequestOptions): Promise<void>;
  setView(target: ViewTarget, options?: RequestOptions): Promise<void>;
  highlightFeature(
    payload: {
      layerId: string;
      featureId?: string | number;
      featureIds?: Array<string | number>;
      filter?: Record<string, unknown>;
      fit?: boolean;
    },
    options?: RequestOptions,
  ): Promise<void>;
  openTool(
    id: string,
    params?: Record<string, string | number | boolean>,
    options?: RequestOptions,
  ): Promise<void>;
  setLayerVisibility(layerId: string, visible: boolean, options?: RequestOptions): Promise<void>;
  listLayers(options?: RequestOptions): Promise<LayerSummary[]>;
  setFilter(layerId: string, expression: unknown[] | null, options?: RequestOptions): Promise<void>;
  setRenderer(renderer: MapRenderer, options?: RequestOptions): Promise<void>;
  getRenderer(options?: RequestOptions): Promise<MapRenderer>;
  getViewport(options?: RequestOptions): Promise<Viewport>;
  addLayer(spec: AddLayerSpec, options?: RequestOptions): Promise<string>;
  addData(url: string, options?: AddDataOptions): Promise<string[]>;
  exportImage(options?: RequestOptions): Promise<string>;
  /**
   * Read a layer's features (WGS84, ids exactly as stored), the same as the
   * plugin API's `getLayerFeatures`. Rejects for an unknown layer. A layer
   * that holds no in-memory features (raster, tiles, remote vector sources)
   * resolves to an empty array. An empty array therefore means "no in-memory
   * features" (an empty layer, or a raster, tile or remote source); the layer
   * `type` from `listLayers` cannot tell these apart. Removed layers reject.
   */
  getLayerFeatures(layerId: string, options?: RequestOptions): Promise<EmbedFeature[]>;
  /**
   * Read the user's free drawings (all Sketches layers, combined), the same as
   * the plugin API's `getDrawnFeatures`. Resolves to an empty array when
   * nothing is drawn yet.
   */
  getDrawnFeatures(options?: RequestOptions): Promise<EmbedFeature[]>;
  /**
   * Read the project's app parameters with their current values. Resolves to an
   * empty array when the project declares none.
   */
  getAppParameters(options?: RequestOptions): Promise<AppParameter[]>;
  /**
   * Set one app parameter, as moving its control does. Resolves once the value
   * is stored; derived layers recompute afterwards. Rejects for an unknown id
   * and for a value the parameter cannot hold (wrong type, out of range, not
   * one of the options).
   */
  setAppParameter(id: string, value: AppParameterValue, options?: RequestOptions): Promise<void>;
  /** Set every app parameter back to its default value. */
  resetAppParameters(options?: RequestOptions): Promise<void>;
  on<K extends EventName>(type: K, listener: Listener<K>): () => void;
  disconnect(): void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

interface ReadyWaiter {
  resolve: () => void;
  reject: (reason: Error) => void;
}

function toAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const message =
    typeof reason === "string" && reason.length > 0 ? reason : "The operation was aborted";
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function validOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("origin must be an http(s) origin");
  }
  return url.origin;
}

/** Connect to a framed GeoLibre app and wait until its embed API is ready. */
export function connect(
  iframe: HTMLIFrameElement,
  options: ConnectOptions,
): Promise<GeoLibreEmbedClient> {
  if (options.signal?.aborted) {
    return Promise.reject(toAbortError(options.signal.reason));
  }
  // Every failure leaves through the returned promise, including this one:
  // `validOrigin` throws synchronously, and a caller writing
  // `connect(iframe, opts).catch(...)` - the shape the `Promise` return type
  // invites - would never see it, because the throw happens before `.catch` is
  // attached.
  let origin: string;
  try {
    origin = validOrigin(options.origin);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  if (!iframe.contentWindow) return Promise.reject(new Error("The iframe has no contentWindow"));

  let sequence = 0;
  let disconnected = false;
  let hasConnectedOnce = false;
  let isReady = false;
  let reloadingFromLoad = false;
  let lastReadySource: MessageEventSource | null = null;
  let lastInstanceId: string | null = null;
  let awaitingLoadAfterReady = false;
  const pending = new Map<string, Pending>();
  const readyWaiters = new Set<ReadyWaiter>();
  const listeners = new Map<EventName, Set<(payload: never) => void>>();

  const sendPing = () => {
    const currentTarget = iframe.contentWindow;
    if (!currentTarget) return;
    try {
      currentTarget.postMessage(
        { v: EMBED_API_VERSION, type: "ping", payload: {}, requestId: null },
        origin,
      );
    } catch {
      // Ignore transient postMessage failures; ready listener still waits until timeout.
    }
  };

  const failPending = (error: Error) => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };

  const waitForReady = (reqOptions?: RequestOptions): Promise<void> => {
    if (disconnected) return Promise.reject(new Error("The GeoLibre client is disconnected"));
    const signal = reqOptions?.signal;
    if (signal?.aborted) return Promise.reject(toAbortError(signal.reason));
    if (isReady) return Promise.resolve();
    const timeoutMs = reqOptions?.timeoutMs ?? options.requestTimeoutMs ?? 15_000;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        readyWaiters.delete(waiter);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toAbortError(signal?.reason));
      };
      const waiter: ReadyWaiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        reject: (reason) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(reason);
        },
      };
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Timed out waiting for GeoLibre to reload"));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      readyWaiters.add(waiter);
    });
  };

  const sendImmediate = <T>(
    type: string,
    payload: Record<string, unknown>,
    reqOptions?: RequestOptions,
  ): Promise<T> => {
    if (disconnected) return Promise.reject(new Error("The GeoLibre client is disconnected"));
    const signal = reqOptions?.signal;
    if (signal?.aborted) return Promise.reject(toAbortError(signal.reason));
    const currentTarget = iframe.contentWindow;
    if (!currentTarget) return Promise.reject(new Error("The iframe has no contentWindow"));
    const requestId = `geolibre-${Date.now()}-${++sequence}`;
    try {
      currentTarget.postMessage({ v: EMBED_API_VERSION, type, payload, requestId }, origin);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const timeoutMs = reqOptions?.timeoutMs ?? options.requestTimeoutMs ?? 15_000;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        window.clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        pending.delete(requestId);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toAbortError(signal?.reason));
      };
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Timed out waiting for a response to "${type}"`));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(requestId, {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value as T);
        },
        reject: (reason) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(reason);
        },
      });
    });
  };

  const send = <T>(
    type: string,
    payload: Record<string, unknown> = {},
    reqOptions?: RequestOptions,
  ): Promise<T> => {
    if (disconnected) return Promise.reject(new Error("The GeoLibre client is disconnected"));
    if (reqOptions?.signal?.aborted) {
      return Promise.reject(toAbortError(reqOptions.signal.reason));
    }
    if (!isReady && hasConnectedOnce) {
      return waitForReady(reqOptions).then(() => sendImmediate<T>(type, payload, reqOptions));
    }
    return sendImmediate<T>(type, payload, reqOptions);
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

  const emit = <K extends EventName>(type: K, payload: EmbedEventMap[K]) => {
    for (const listener of listeners.get(type) ?? []) listener(payload as never);
  };

  const handleIframeLoad = () => {
    if (disconnected) return;
    const currentTarget = iframe.contentWindow;
    if (!hasConnectedOnce) {
      sendPing();
      return;
    }
    // Only skip reset when the frame explicitly reported via `documentReadyState`
    // that its document was still loading/interactive when `ready` arrived on
    // this same window. Already-loaded and legacy frames keep
    // `awaitingLoadAfterReady` false so a genuine reload on an unchanged
    // WindowProxy always resets readiness and re-handshakes.
    if (awaitingLoadAfterReady && currentTarget !== null && currentTarget === lastReadySource) {
      awaitingLoadAfterReady = false;
      return;
    }
    isReady = false;
    reloadingFromLoad = true;
    awaitingLoadAfterReady = false;
    failPending(new Error("The GeoLibre iframe reloaded"));
    sendPing();
  };

  const receive = (event: MessageEvent) => {
    const currentTarget = iframe.contentWindow;
    if (!currentTarget || event.source !== currentTarget || event.origin !== origin) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || data.source !== EMBED_API_SOURCE || data.v !== EMBED_API_VERSION) return;
    const type = data.type as EventName;
    const payload = (data.payload ?? {}) as Record<string, unknown>;
    if (type === "ack") {
      // Settling the command promise is the ack's job, but it stays an event
      // too: `ack` is a key of `EmbedEventMap`, so `on("ack", ...)` type-checks
      // and has to fire, including for an ack with no pending request, which
      // is exactly the case a host would subscribe to see.
      const requestId = typeof payload.requestId === "string" ? payload.requestId : null;
      const request = requestId ? pending.get(requestId) : undefined;
      if (requestId && request) {
        pending.delete(requestId);
        if (payload.ok === true) request.resolve(payload.result);
        else request.reject(new Error(String(payload.error ?? "GeoLibre request failed")));
      }
    } else if (type === "ready") {
      const instanceId = typeof payload.instanceId === "string" ? payload.instanceId : null;
      const docReadyState =
        payload.documentReadyState === "loading" ||
        payload.documentReadyState === "interactive" ||
        payload.documentReadyState === "complete"
          ? payload.documentReadyState
          : undefined;
      const isInitial = !hasConnectedOnce;
      const windowReplaced =
        hasConnectedOnce && lastReadySource !== null && event.source !== lastReadySource;
      const instanceChanged =
        hasConnectedOnce &&
        instanceId !== null &&
        lastInstanceId !== null &&
        instanceId !== lastInstanceId;
      const isReload = !isInitial && (reloadingFromLoad || windowReplaced || instanceChanged);

      hasConnectedOnce = true;
      isReady = true;
      reloadingFromLoad = false;
      lastReadySource = event.source;
      if (instanceId !== null) lastInstanceId = instanceId;
      // Only expect a trailing `load` when the iframe explicitly reported that
      // its document was not yet complete when `ready` fired.
      awaitingLoadAfterReady = docReadyState === "loading" || docReadyState === "interactive";

      if (isInitial) {
        resolveReady();
      } else if (isReload) {
        if (pending.size > 0) {
          failPending(new Error("The GeoLibre iframe reloaded"));
        }
        for (const waiter of [...readyWaiters]) waiter.resolve();
        emit("reloaded", {
          ...(typeof payload.version === "string" ? { version: payload.version } : {}),
          ...(instanceId !== null ? { instanceId } : {}),
        });
      } else {
        // Repeated `ready` from the same document (for example, a renderer
        // hand-off or ping reply): keep in-flight commands intact while waking
        // any ready() waiters.
        for (const waiter of [...readyWaiters]) waiter.resolve();
      }
    }
    emit(type, payload as never);
  };

  const client: GeoLibreEmbedClient = {
    ready: (reqOptions) => waitForReady(reqOptions),
    loadProject: (url, reqOptions) => send("loadProject", { url }, reqOptions),
    setView: (target, reqOptions) =>
      send("setView", target as unknown as Record<string, unknown>, reqOptions),
    highlightFeature: (payload, reqOptions) =>
      send("highlightFeature", payload as unknown as Record<string, unknown>, reqOptions),
    openTool: (id, params = {}, reqOptions) => send("openTool", { id, params }, reqOptions),
    setLayerVisibility: (layerId, visible, reqOptions) =>
      send("setLayerVisibility", { layerId, visible }, reqOptions),
    listLayers: (reqOptions) => send<LayerSummary[]>("listLayers", {}, reqOptions),
    setFilter: (layerId, expression, reqOptions) =>
      send("setFilter", { layerId, expression }, reqOptions),
    setRenderer: (renderer, reqOptions) => send("setRenderer", { renderer }, reqOptions),
    getRenderer: (reqOptions) => send<MapRenderer>("getRenderer", {}, reqOptions),
    getViewport: (reqOptions) => send<Viewport>("getViewport", {}, reqOptions),
    addLayer: (spec, reqOptions) => send<string>("addLayer", { spec }, reqOptions),
    addData: (url, addOptions = {}) => {
      const { signal, timeoutMs, ...wireOptions } = addOptions;
      return send<string[]>("addData", { url, ...wireOptions }, { signal, timeoutMs });
    },
    exportImage: (reqOptions) => send<string>("exportImage", {}, reqOptions),
    getLayerFeatures: (layerId, reqOptions) =>
      send<EmbedFeature[]>("getLayerFeatures", { layerId }, reqOptions),
    getDrawnFeatures: (reqOptions) => send<EmbedFeature[]>("getDrawnFeatures", {}, reqOptions),
    getAppParameters: (reqOptions) => send<AppParameter[]>("getAppParameters", {}, reqOptions),
    setAppParameter: (id, value, reqOptions) => send("setAppParameter", { id, value }, reqOptions),
    resetAppParameters: (reqOptions) => send("resetAppParameters", {}, reqOptions),
    on: (type, listener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener as (payload: never) => void);
      listeners.set(type, set);
      return () => set.delete(listener as (payload: never) => void);
    },
    disconnect: () => {
      if (disconnected) return;
      disconnected = true;
      isReady = false;
      window.removeEventListener("message", receive);
      if (typeof iframe.removeEventListener === "function") {
        iframe.removeEventListener("load", handleIframeLoad);
      }
      const error = new Error("Client disconnected");
      failPending(error);
      for (const waiter of [...readyWaiters]) waiter.reject(error);
      readyWaiters.clear();
      listeners.clear();
    },
  };

  window.addEventListener("message", receive);
  if (typeof iframe.addEventListener === "function") {
    iframe.addEventListener("load", handleIframeLoad);
  }

  // If the iframe already finished booting (e.g. connect() called from
  // iframe.onload), send a readiness ping so the app replies immediately with
  // `ready` instead of letting connect() wait until timeout.
  sendPing();

  const onConnectAbort = () => {
    client.disconnect();
    rejectReady(toAbortError(options.signal?.reason));
  };
  options.signal?.addEventListener("abort", onConnectAbort, { once: true });

  const timer = window.setTimeout(() => {
    client.disconnect();
    rejectReady(new Error("Timed out waiting for GeoLibre"));
  }, options.timeoutMs ?? 15_000);
  return ready.finally(() => {
    window.clearTimeout(timer);
    options.signal?.removeEventListener("abort", onConnectAbort);
  });
}
