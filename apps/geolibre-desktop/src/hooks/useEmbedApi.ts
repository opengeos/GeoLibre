import { unionLonLatExtents, useAppStore } from "@geolibre/core";
import { type RefObject, useEffect, useRef } from "react";
import { getLayerBounds, type MapEngine } from "@geolibre/map";
import { imageBlobToDataUrl } from "@geolibre/map";
import {
  assertEmbedCapability,
  buildEmbedEvent,
  createFeaturesChangeTracker,
  diffEmbedStreamingState,
  embedEventTargets,
  embedEventVersions,
  embedLayerSummaries,
  embedRequestVersion,
  isEmbedOriginAllowed,
  parseEmbedRequest,
  readEmbedOrigins,
  requireEmbedLayer,
  resolveHighlightIds,
  type EmbedCommand,
  type EmbedEventType,
  type EmbedStreamingState,
} from "../lib/embed-api";
import { readDrawnFeatures, readLayerFeatures } from "../lib/plugin-layer-queries";
import { fetchProjectFromUrl, projectUrlFromLocation } from "../lib/project-url";
import { resolveProjectXyzLayers } from "../lib/xyz-url";
import { queueDataLoad } from "../lib/data-load-queue";
import { addEmbedLayer } from "../lib/restore-remote-geojson-layers";
import { loadDataUrl } from "./useDataUrlLoader";
import type { createAppAPI } from "./usePlugins";

// Runtime `postMessage` API for a host page that frames GeoLibre (issue #1462).
// Where `?url=`, `?maponly`, and `?tool=` configure the app once at load time,
// this lets the host keep talking to a live map: fly to a record the user just
// clicked in the host UI, highlight it, open a processing tool, and learn when
// the user selects a feature, moves the map, or finishes a tool — all without
// reloading the iframe and throwing away the session.
//
// Trust: unlike the Jupyter bridges (which trust the page that embeds them), the
// host here is a third party, so the API stays off until the deployment names
// the origins it trusts via GEOLIBRE_EMBED_ORIGINS. Every inbound message is
// checked against that list and every outbound message is scoped to a listed
// origin, never "*" (unless the operator configured the "*" wildcard).

/** Minimum gap between `viewChanged` events while the user drags the map. */
const VIEW_THROTTLE_MS = 250;

/**
 * Stable identifier for the current iframe document instance so `@geolibre/embed`
 * can distinguish same-document `ready` re-emissions (renderer hand-offs, ping
 * replies) from a newly loaded document after an iframe reload.
 */
const EMBED_INSTANCE_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `embed-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function readyPayload(): {
  version: string;
  instanceId: string;
  documentReadyState?: DocumentReadyState;
} {
  return {
    version: __GEOLIBRE_VERSION__,
    instanceId: EMBED_INSTANCE_ID,
    ...(typeof document !== "undefined" ? { documentReadyState: document.readyState } : {}),
  };
}

/**
 * Bridges a framed GeoLibre with an arbitrary host page over a versioned
 * `postMessage` protocol.
 *
 * Host → app: `loadProject`, `setView`, `highlightFeature`, `openTool`,
 * `getLayerFeatures`, `getDrawnFeatures`.
 * App → host: `ready`, `ack`, `projectLoaded`, `selectionChanged`,
 * `viewChanged`, `toolCompleted`, `serverFileWritten`, `featuresChanged`,
 * `streamingStatusChanged`, `geofenceAlert`.
 *
 * The hook is an inert no-op unless the app is framed AND the deployment
 * configured an origin allowlist (see {@link readEmbedOrigins}); a public build
 * with no allowlist can never be driven by the page that frames it.
 *
 * @param mapControllerRef - Ref to the live map controller (shared with
 *   MapCanvas and the other bridges), used to drive and read the camera.
 */
export function useEmbedApi(
  mapControllerRef: RefObject<MapEngine | null>,
  mapAppAPI: ReturnType<typeof createAppAPI> | null,
  /**
   * Bumped whenever a canvas publishes an engine, so the view-listener attach
   * re-arms on a hand-off — the ref itself is stable (#2268 review).
   */
  mapReadyGeneration: number,
): void {
  // Persisted across `mapReadyGeneration` renderer swaps so a renderer hand-off
  // never forgets the host's pinned origin/version.
  const hostOriginRef = useRef<string | null>(null);
  const hostVersionRef = useRef<1 | 2 | null>(null);
  // What the host was last told about live streams, so a re-run of the effect
  // does not send old alerts again.
  const streamingToldRef = useRef<EmbedStreamingState>({ layers: {}, alerts: [] });
  const emitRef = useRef<
    ((type: EmbedEventType, payload: Record<string, unknown>, version?: 1 | 2) => void) | null
  >(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    // `ready` promises that every command is usable. Plugin-backed data loaders
    // join the API only after the map has initialized, so do not advertise the
    // bridge during the earlier render where that API is still absent.
    if (!mapAppAPI) return;
    const allowedOrigins = readEmbedOrigins();
    if (allowedOrigins.length === 0) return;
    const host = window.parent;
    // Not framed: there is no host to talk to (the app is the top-level page).
    if (!host || host === window) return;

    let disposed = false;

    const emit = (type: EmbedEventType, payload: Record<string, unknown>, version?: 1 | 2) => {
      if (disposed) return;
      const targets = embedEventTargets(hostOriginRef.current, allowedOrigins);
      const versions = embedEventVersions(version, hostVersionRef.current);
      for (const eventVersion of versions) {
        const message = buildEmbedEvent(type, payload, eventVersion);
        for (const target of targets) {
          try {
            host.postMessage(message, target);
          } catch (error) {
            console.error("[GeoLibre] Failed to post embed event", error);
          }
        }
      }
    };
    emitRef.current = emit;

    const ack = (
      requestId: string | null,
      version: 1 | 2,
      ok: boolean,
      error?: string,
      result?: unknown,
    ) => {
      if (!requestId) return;
      emit(
        "ack",
        {
          requestId,
          ok,
          ...(error ? { error } : {}),
          ...(result === undefined ? {} : { result }),
        },
        version,
      );
    };

    const controller = () => mapControllerRef.current;

    // -- verbs ---------------------------------------------------------------

    // The URL the current project came from, echoed in `projectLoaded` so the
    // host can tell its own load from one the user triggered.
    let projectSourceUrl: string | null = projectUrlFromLocation();
    let loadAbort: AbortController | null = null;
    const dataLoadAborts = new Set<AbortController>();

    const loadProjectFromUrl = async (url: string) => {
      // A second load supersedes the first; otherwise a slow fetch could land
      // after a newer one and leave the map showing the wrong project.
      loadAbort?.abort();
      const abort = new AbortController();
      loadAbort = abort;
      const project = await fetchProjectFromUrl(url, { signal: abort.signal });
      const resolved = await resolveProjectXyzLayers(project, abort.signal);
      if (abort.signal.aborted) return;
      projectSourceUrl = url;
      // Host-driven loads are transient deep links, like `?url=`: they are not
      // added to the recent-projects list. The embedding page (an origin the
      // deployment allowlisted) picked this project for its own viewers, so its
      // basemap is the host's choice and skips the regional-basemap prompt. A
      // deployment block still applies.
      useAppStore
        .getState()
        .loadProject(resolved, null, { rememberRecent: false, trustBasemap: true });
    };

    const applySetView = (command: Extract<EmbedCommand, { type: "setView" }>) => {
      const map = controller();
      if (!map) throw new Error("The map is not ready yet");
      if (command.target.kind === "bbox") map.fitBounds(command.target.bbox);
      else {
        const { kind: _kind, ...camera } = command.target;
        map.flyTo(camera);
      }
    };

    const applyHighlight = (command: Extract<EmbedCommand, { type: "highlightFeature" }>) => {
      const { target } = command;
      const state = useAppStore.getState();
      const layer = state.layers.find((item) => item.id === target.layerId);
      if (!layer) throw new Error(`No layer with id "${target.layerId}"`);
      const ids = resolveHighlightIds(layer.geojson?.features ?? [], target);
      // A request that names nothing is the documented "clear the highlight"
      // form. A request that DOES name features but resolves to none is a
      // failure, not a clear: the id may be a typo, or the layer may keep its
      // features in its MapLibre source rather than `geojson` (vector tiles,
      // source-owned layers), where nothing can be resolved here. Report that
      // instead of wiping the user's selection behind an `ok` ack.
      const askedForFeatures = target.featureIds.length > 0 || target.filter !== null;
      if (askedForFeatures && ids.length === 0) {
        throw new Error(
          `highlightFeature matched no features in layer "${target.layerId}"` +
            (layer.geojson ? "" : " (the layer's features are not readable from the store)"),
        );
      }
      // Drive the store as well as the map so the Attribute table and Layers
      // panel agree with what the host highlighted, exactly as a map click does.
      state.selectLayer(target.layerId);
      state.selectFeatures(ids);
      controller()?.highlightFeature(layer, ids, { fit: target.fit });
      return ids;
    };

    const applyOpenTool = async (command: Extract<EmbedCommand, { type: "openTool" }>) => {
      // The tool catalog behind the check is too large for the first view.
      const { isKnownWhiteboxToolId } = await import("../lib/whitebox-tool-url");
      if (disposed) return;
      const state = useAppStore.getState();
      // Re-check after awaiting the catalog chunk in case a sign-out or policy
      // update revoked processing:run while the import was in flight.
      if (!state.deploymentCapabilities.has("processing:run")) {
        throw new Error("Missing processing:run capability");
      }
      if (!isKnownWhiteboxToolId(command.id)) {
        // Mirror `?tool=<unknown>`: open Processing without a preselection
        // rather than silently doing nothing.
        state.setProcessingInitialTool(null);
        state.setProcessingOpen(true);
        throw new Error(`Unknown tool "${command.id}"`);
      }
      if (Object.keys(command.params).length > 0) {
        state.setProcessingRerun({
          kind: "whitebox",
          toolId: command.id,
          parameters: command.params,
        });
      }
      state.setProcessingInitialTool(command.id);
      state.setProcessingOpen(true);
    };

    const requireLayer = (layerId: string) =>
      requireEmbedLayer(useAppStore.getState().layers, layerId);

    const runCommand = async (command: EmbedCommand): Promise<unknown> => {
      switch (command.type) {
        case "loadProject":
          if (!useAppStore.getState().deploymentCapabilities.has("project:edit"))
            throw new Error("Missing project:edit capability");
          await loadProjectFromUrl(command.url);
          return;
        case "getRenderer":
          return useAppStore.getState().primaryRenderer;
        case "setRenderer":
          useAppStore.getState().setPrimaryRenderer(command.renderer);
          return;
        case "setView":
          applySetView(command);
          return;
        case "highlightFeature":
          applyHighlight(command);
          return;
        case "openTool":
          if (!useAppStore.getState().deploymentCapabilities.has("processing:run"))
            throw new Error("Missing processing:run capability");
          await applyOpenTool(command);
          return;
        case "setLayerVisibility":
          requireLayer(command.layerId);
          useAppStore.getState().setLayerVisibility(command.layerId, command.visible);
          return;
        case "listLayers":
          return embedLayerSummaries(useAppStore.getState().layers);
        case "setFilter":
          requireLayer(command.layerId);
          useAppStore.getState().updateLayer(command.layerId, {
            embedFilter: command.expression ?? undefined,
          });
          return;
        case "getViewport": {
          const view = controller()?.readView();
          if (!view) throw new Error("The map is not ready yet");
          return view;
        }
        case "addLayer": {
          // Registered like addData's loads, so teardown aborts a pending fetch.
          const abort = new AbortController();
          dataLoadAborts.add(abort);
          try {
            return await addEmbedLayer(command.spec, abort.signal);
          } finally {
            dataLoadAborts.delete(abort);
          }
        }
        case "addData": {
          if (!useAppStore.getState().deploymentCapabilities.has("data:add"))
            throw new Error("Missing data:add capability");
          const abort = new AbortController();
          dataLoadAborts.add(abort);
          const result = await queueDataLoad(() =>
            loadDataUrl(mapAppAPI, command.url, {
              styleUrl: command.styleUrl,
              dataType: command.dataType,
              signal: abort.signal,
              fit: command.fit,
            }),
          ).finally(() => dataLoadAborts.delete(abort));
          if (command.fit) {
            const bounds = useAppStore
              .getState()
              .layers.filter((layer) => result.fitLayerIds.includes(layer.id))
              .map(getLayerBounds)
              .filter((value) => value !== null);
            if (bounds.length) {
              // Short way round the antimeridian, not a plain min/max (GeoLibre#3469).
              const combined = unionLonLatExtents(bounds);
              if (combined) controller()?.fitBounds(combined);
            }
          }
          return result.layerIds;
        }
        case "exportImage": {
          if (!useAppStore.getState().deploymentCapabilities.has("export:data"))
            throw new Error("Missing export:data capability");
          const engine = controller();
          if (!engine) throw new Error("The map is not ready yet");
          return imageBlobToDataUrl(await engine.captureImage());
        }
        case "getLayerFeatures":
          assertEmbedCapability(useAppStore.getState().deploymentCapabilities, "export:data");
          return readLayerFeatures(useAppStore.getState().layers, command.layerId);
        case "getDrawnFeatures":
          assertEmbedCapability(useAppStore.getState().deploymentCapabilities, "export:data");
          return readDrawnFeatures(useAppStore.getState().layers);
        case "ping": {
          const engine = controller();
          const ready = Boolean(engine && engine.kind === useAppStore.getState().primaryRenderer);
          if (ready) emit("ready", readyPayload());
          return { ready, ...readyPayload() };
        }
      }
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== host) return;
      if (!isEmbedOriginAllowed(event.origin, allowedOrigins)) return;
      const request = parseEmbedRequest(event.data);
      if (!request) return;
      // A valid, allowed message identifies the host: scope every later event to
      // exactly this origin. ("null" is an opaque origin, only reachable under
      // the wildcard, and cannot be used as a postMessage target.)
      if (!hostOriginRef.current && event.origin && event.origin !== "null") {
        hostOriginRef.current = event.origin;
      }
      const requestVersion = embedRequestVersion(event.data);
      hostVersionRef.current ??= requestVersion;
      if ("error" in request) {
        ack(request.requestId, requestVersion, false, request.error);
        return;
      }
      void runCommand(request.command).then(
        (result) => ack(request.requestId, requestVersion, true, undefined, result),
        (error: unknown) => {
          ack(
            request.requestId,
            requestVersion,
            false,
            error instanceof Error ? error.message : String(error),
          );
        },
      );
    };

    window.addEventListener("message", handleMessage);

    // -- events --------------------------------------------------------------

    const store = useAppStore.getState();
    let prevRenderer = store.primaryRenderer;
    let prevGeneration = store.projectGeneration;
    let prevSelectedLayer = store.selectedLayerId;
    let prevSelection = store.selectedFeatureIds.join(" ");
    const emittedRuns = new Set(store.processingHistory.map((run) => run.id));
    // Debounced per layer so a vertex drag is one event, not one per mouse move.
    // Emits through `emit`, so it shares the allowlist and version handling.
    const featuresTracker = createFeaturesChangeTracker(
      (change) => {
        // Feature data is what `getLayerFeatures` and `getDrawnFeatures` return, so a deployment that
        // denies `export:data` must not get the change feed either.
        if (!useAppStore.getState().deploymentCapabilities.has("export:data")) return;
        emit("featuresChanged", { ...change });
      },
      () => useAppStore.getState().layers,
    );
    featuresTracker.reset(store.layers);
    let prevLayers = store.layers;

    const unsubscribe = useAppStore.subscribe((state) => {
      if (state.primaryRenderer !== prevRenderer) {
        prevRenderer = state.primaryRenderer;
        emit("rendererchange", { renderer: prevRenderer });
      }
      if (state.projectGeneration !== prevGeneration) {
        prevGeneration = state.projectGeneration;
        // A loaded project replaces every layer; `projectLoaded` covers that,
        // so re-baseline instead of reporting each replaced layer as an edit.
        featuresTracker.reset(state.layers);
        prevLayers = state.layers;
        emit("projectLoaded", {
          url: projectSourceUrl,
          name: state.projectName,
          layerIds: state.layers.map((layer) => layer.id),
        });
      }
      if (state.layers !== prevLayers) {
        prevLayers = state.layers;
        featuresTracker.update(state.layers);
      }
      const selection = state.selectedFeatureIds.join(" ");
      if (selection !== prevSelection || state.selectedLayerId !== prevSelectedLayer) {
        prevSelection = selection;
        prevSelectedLayer = state.selectedLayerId;
        emit("selectionChanged", {
          layerId: state.selectedLayerId,
          featureIds: [...state.selectedFeatureIds],
        });
      }
      for (const run of state.processingHistory) {
        if (emittedRuns.has(run.id)) continue;
        emittedRuns.add(run.id);
        emit("toolCompleted", {
          id: run.toolId,
          name: run.toolName,
          status: run.status,
          engine: run.engine,
          durationMs: run.durationMs,
          outputLayerNames: run.outputLayerNames ?? [],
          ...(run.error ? { error: run.error } : {}),
        });
        // File-based tools (the sidecar's conversion/Whitebox jobs) record where
        // they wrote; surface that as its own event so a host can pick the file
        // up server-side.
        if (run.status === "success" && run.outputPath) {
          emit("serverFileWritten", { path: run.outputPath, toolId: run.toolId });
        }
      }
    });

    // Loaded on demand: only a framed app needs it here, and the first view
    // leaves the streaming code out. Comparing with the last told state also
    // reports whatever happened while it loaded.
    let unsubscribeStreaming: (() => void) | null = null;
    void import("../lib/streaming-runtime").then(
      ({ useStreamingRuntimeStore }) => {
        if (disposed) return;
        const tell = (state: EmbedStreamingState) => {
          const { statuses, alerts } = diffEmbedStreamingState(state, streamingToldRef.current);
          streamingToldRef.current = { layers: state.layers, alerts: state.alerts };
          for (const status of statuses) emit("streamingStatusChanged", status);
          // An alert carries a position from the layer's data.
          if (!useAppStore.getState().deploymentCapabilities.has("export:data")) return;
          for (const alert of alerts) emit("geofenceAlert", alert);
        };
        unsubscribeStreaming = useStreamingRuntimeStore.subscribe(tell);
        tell(useStreamingRuntimeStore.getState());
      },
      (error: unknown) => console.error("[GeoLibre] Failed to load streaming events", error),
    );

    return () => {
      disposed = true;
      unsubscribeStreaming?.();
      if (emitRef.current === emit) emitRef.current = null;
      window.removeEventListener("message", handleMessage);
      unsubscribe();
      featuresTracker.reset();
      loadAbort?.abort();
      for (const abort of dataLoadAborts) abort.abort();
      dataLoadAborts.clear();
    };
  }, [mapControllerRef, mapAppAPI]);

  // Camera events and `ready` emission re-arm whenever a renderer hand-off
  // bumps `mapReadyGeneration`, without tearing down the message bridge or
  // dropping in-flight command acknowledgements.
  useEffect(() => {
    if (typeof window === "undefined" || !mapAppAPI) return;
    const emit = emitRef.current;
    if (!emit) return;

    let unsubscribeMove: (() => void) | null = null;
    let unsubscribeIdle: (() => void) | null = null;
    let lastViewAt = 0;
    let trailingTimer: number | null = null;
    const postView = () => {
      const view = mapControllerRef.current?.readView();
      if (!view) return;
      lastViewAt = Date.now();
      emitRef.current?.("viewChanged", {
        bbox: view.bbox ?? null,
        center: view.center,
        zoom: view.zoom,
        bearing: view.bearing,
        pitch: view.pitch,
      });
    };
    const onMapMove = () => {
      const elapsed = Date.now() - lastViewAt;
      if (elapsed >= VIEW_THROTTLE_MS) {
        if (trailingTimer !== null) {
          window.clearTimeout(trailingTimer);
          trailingTimer = null;
        }
        postView();
        return;
      }
      if (trailingTimer !== null) return;
      trailingTimer = window.setTimeout(() => {
        trailingTimer = null;
        postView();
      }, VIEW_THROTTLE_MS - elapsed);
    };
    let rafId: number | null = null;
    const attach = () => {
      const engine = mapControllerRef.current;
      if (!engine) {
        rafId = requestAnimationFrame(attach);
        return;
      }
      unsubscribeMove = engine.onCameraMove(onMapMove);
      unsubscribeIdle = engine.onCameraIdle(onMapMove);
    };
    rafId = requestAnimationFrame(attach);

    const engine = mapControllerRef.current;
    if (engine && engine.kind === useAppStore.getState().primaryRenderer) {
      emit("ready", readyPayload());
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (trailingTimer !== null) window.clearTimeout(trailingTimer);
      unsubscribeMove?.();
      unsubscribeIdle?.();
    };
  }, [mapControllerRef, mapAppAPI, mapReadyGeneration]);
}
