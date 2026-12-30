/**
 * The host's own processing provider: the existing vector buffer published
 * as a typed provider tool with full provenance.
 *
 * Upstream GeoLibre buffers either on the client (JSTS ellipsoidal buffer,
 * `@geolibre/processing` `bufferTool`) or on the Python sidecar (GeoPandas in
 * the estimated UTM zone, `POST /vector/run`), chosen in the Vector tools
 * dialog, and records a light history entry. This module wraps both engines
 * in one {@link ProcessingToolProvider}, so the provider tools dialog, the
 * Model Builder, the batch runner and the assistant get the same descriptor,
 * and the history keeps the engine that actually ran, its version, the
 * parameters and the input hash.
 *
 * Engine choice (`engine` parameter): `auto` prefers the sidecar when it is
 * reachable, allowed by the deployment policy and reports GeoPandas, and
 * otherwise falls back to the client with a recorded warning; `client` and
 * `sidecar` are explicit, and an explicit `sidecar` that is unavailable fails
 * with a clear message rather than silently running elsewhere.
 */
import {
  useAppStore,
  type ProcessingToolProvider,
  type ProviderJobHandle,
  type ProviderJobProgress,
  type ProviderJobResult,
  type ProviderRunContext,
  type ProviderToolDescriptor,
} from "@geolibre/core";
import type { VectorStatus, VectorToolRequest, VectorToolResult } from "@geolibre/processing";
import { registerProcessingProvider } from "@geolibre/plugins/processing-provider-registry";
import type { FeatureCollection } from "geojson";
import { IS_MAS_BUILD } from "../build-flags";
import { APP_VERSION } from "../updates";

export const VECTOR_BUFFER_PROVIDER_ID = "geolibre-vector";
export const VECTOR_BUFFER_TOOL_ID = "vector.buffer";
export const VECTOR_BUFFER_PROVIDER_VERSION = "0.1.0";

/** The upstream vector-tool id both engines dispatch on. */
const UPSTREAM_BUFFER_TOOL_ID = "buffer";

export type VectorBufferEngineChoice = "auto" | "client" | "sidecar";
export type VectorBufferEngineId = "client" | "sidecar";

/** Hooks a test or another host supplies; every one has a production default. */
export interface VectorBufferProviderDeps {
  fetchVectorStatus?: () => Promise<VectorStatus>;
  runVectorTool?: (
    request: VectorToolRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<VectorToolResult>;
  /** Whether the deployment policy lets this host reach the sidecar at all. */
  sidecarAllowed?: () => boolean;
  /** Version recorded for client runs; defaults to the app bundle version. */
  clientEngineVersion?: string;
  now?: () => Date;
}

/**
 * The processing library is loaded on first use, not at startup: this module
 * is imported by the plugin host, which sits in the first-view graph, and the
 * engines (JSTS, Turf, the sidecar client) belong to the lazy processing chunk
 * (see `tests/feature-lazy-import-graph.test.ts`).
 */
const loadProcessing = () => import("@geolibre/processing");

/** The parameters the tool forwards to either engine, validated there. */
const BUFFER_PARAMETER_IDS = ["distance", "units", "side", "dissolve"] as const;

export const VECTOR_BUFFER_TOOL: ProviderToolDescriptor = {
  id: VECTOR_BUFFER_TOOL_ID,
  name: "Buffer (provider)",
  description:
    "Buffer each feature by a distance in real-world units, on the client (ellipsoidal) or the Python sidecar (GeoPandas in the local UTM zone), with the engine, its version and the input hash recorded in the processing history.",
  group: "Vector",
  parameters: [
    { id: "layer", label: "Input layer", type: "layer", required: true },
    {
      id: "distance",
      label: "Distance",
      type: "number",
      required: true,
      default: 500,
      min: 0,
      step: 1,
    },
    {
      id: "units",
      label: "Units",
      type: "select",
      default: "meters",
      options: [
        { value: "meters", label: "Meters" },
        { value: "kilometers", label: "Kilometers" },
        { value: "miles", label: "Miles" },
      ],
    },
    {
      id: "side",
      label: "Buffer side",
      type: "select",
      default: "outside",
      description:
        "Outside grows each feature, Inside shrinks it, Both keeps the band within the distance of its boundary.",
      options: [
        { value: "outside", label: "Outside (grow)" },
        { value: "inside", label: "Inside (shrink)" },
        { value: "both", label: "Both sides" },
      ],
    },
    {
      id: "dissolve",
      label: "Dissolve result",
      type: "boolean",
      default: false,
      description: "Merge the buffers into one attribute-less feature.",
    },
    {
      id: "engine",
      label: "Engine",
      type: "select",
      default: "auto",
      description:
        "Auto uses the Python sidecar (GeoPandas) when it is available and falls back to the client otherwise; the engine that ran is recorded in the history.",
      options: [
        { value: "auto", label: "Auto (sidecar when available)" },
        { value: "client", label: "Client (ellipsoidal, in the browser)" },
        { value: "sidecar", label: "Sidecar (GeoPandas, UTM zone)" },
      ],
    },
  ],
  inputs: [{ id: "layer", label: "Input layer", kind: "vector", required: true }],
  outputs: [{ id: "out", label: "Buffer", kind: "vector" }],
  crsPolicy: "geographic",
  unitPolicy:
    "distance in meters/kilometers/miles; client buffers ellipsoidally on WGS84, sidecar buffers in the estimated UTM zone and reprojects back",
  executionMode: "inline",
  supportsCancel: true,
  permissions: ["write-project"],
};

/** Where the host stands on using the sidecar for this run. */
export interface SidecarAvailability {
  available: boolean;
  reason?: string;
  engineVersion?: string;
}

function defaultSidecarAllowed(): boolean {
  if (IS_MAS_BUILD) return false;
  const state = useAppStore.getState();
  return (
    state.deploymentCapabilities.has("processing:run") &&
    state.hasAppPrivilege("processing:sidecar")
  );
}

/** Probe the sidecar's vector engine without throwing. */
export async function probeSidecarVectorEngine(
  deps: Pick<VectorBufferProviderDeps, "fetchVectorStatus" | "sidecarAllowed">,
): Promise<SidecarAvailability> {
  const allowed = deps.sidecarAllowed ?? defaultSidecarAllowed;
  if (!allowed()) {
    return { available: false, reason: "the processing sidecar is disabled by deployment policy" };
  }
  try {
    const fetchStatus = deps.fetchVectorStatus ?? (await loadProcessing()).fetchVectorStatus;
    const status = await fetchStatus();
    if (!status.available) return { available: false, reason: status.message };
    return {
      available: true,
      ...(status.engine_version ? { engineVersion: status.engine_version } : {}),
    };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function engineChoiceOf(raw: unknown): VectorBufferEngineChoice {
  return raw === "client" || raw === "sidecar" ? raw : "auto";
}

function isFeatureCollection(value: unknown): value is FeatureCollection {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { type?: unknown }).type === "FeatureCollection" &&
    Array.isArray((value as { features?: unknown }).features)
  );
}

/** Build the host's vector provider. */
export function createVectorBufferProvider(
  deps: VectorBufferProviderDeps = {},
): ProcessingToolProvider {
  const now = deps.now ?? (() => new Date());
  const clientVersion = deps.clientEngineVersion ?? `geolibre ${APP_VERSION}`;

  const run = async (
    toolId: string,
    parameters: Record<string, unknown>,
    ctx: ProviderRunContext,
  ): Promise<ProviderJobHandle> => {
    if (toolId !== VECTOR_BUFFER_TOOL_ID) throw new Error(`Unknown provider tool: ${toolId}`);
    const listeners = new Set<(progress: ProviderJobProgress) => void>();
    const emit = (progress: ProviderJobProgress) => {
      for (const listener of listeners) listener(progress);
    };
    const diagnostics: string[] = [];
    const log = (message: string) => {
      diagnostics.push(message);
      ctx.log?.(message);
    };
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (ctx.signal?.aborted) abort();
    else ctx.signal?.addEventListener("abort", abort, { once: true });
    const startedAt = now().toISOString();

    const result = (async (): Promise<ProviderJobResult> => {
      emit({ phase: "queued" });
      const layerId = parameters.layer;
      const layer =
        typeof layerId === "string" ? ctx.layers.find((l) => l.id === layerId) : undefined;
      if (!layer) throw new Error('Parameter "Input layer" needs a layer.');
      if (!layer.geojson) throw new Error(`Layer "${layer.name}" has no vector features.`);
      const engineParameters: Record<string, unknown> = {};
      for (const id of BUFFER_PARAMETER_IDS) {
        if (parameters[id] !== undefined) engineParameters[id] = parameters[id];
      }
      const warnings: string[] = [];
      const requested = engineChoiceOf(parameters.engine);
      let engine: VectorBufferEngineId;
      let sidecarVersion: string | undefined;
      if (requested === "client") {
        engine = "client";
      } else {
        const probe = await probeSidecarVectorEngine(deps);
        if (probe.available) {
          engine = "sidecar";
          sidecarVersion = probe.engineVersion;
        } else if (requested === "sidecar") {
          throw new Error(
            `The sidecar vector engine is unavailable: ${probe.reason ?? "unknown reason"}. ` +
              'Choose engine "auto" or "client" to buffer in the browser.',
          );
        } else {
          engine = "client";
          const warning = `Sidecar vector engine unavailable (${probe.reason ?? "unknown reason"}); buffered on the client engine instead.`;
          warnings.push(warning);
          log(warning);
        }
      }
      if (controller.signal.aborted) throw new Error("Cancelled");
      emit({ phase: "running", message: `Buffering on the ${engine} engine` });

      let geojson: FeatureCollection | null = null;
      if (engine === "sidecar") {
        log(`Running "Buffer" on the Python sidecar...`);
        const runVectorTool =
          deps.runVectorTool ??
          (async (request: VectorToolRequest, options?: { signal?: AbortSignal }) =>
            (await loadProcessing()).runVectorTool(request, undefined, options));
        let response: VectorToolResult;
        try {
          response = await runVectorTool(
            {
              tool_id: UPSTREAM_BUFFER_TOOL_ID,
              geojson: layer.geojson,
              parameters: engineParameters,
            },
            { signal: controller.signal },
          );
        } catch (error) {
          // An aborted request surfaces as a connection error; name the cause.
          if (controller.signal.aborted) throw new Error("Cancelled");
          throw error;
        }
        // The sidecar does not stop a job that is already running, so a cancel
        // that lands while it works must still discard the result.
        if (controller.signal.aborted) throw new Error("Cancelled");
        for (const message of response.messages ?? []) log(message);
        if (!isFeatureCollection(response.geojson)) {
          throw new Error("The sidecar engine returned invalid GeoJSON.");
        }
        geojson = response.geojson;
      } else {
        const { getVectorTool, runAlgorithmCapture } = await loadProcessing();
        const tool = getVectorTool(UPSTREAM_BUFFER_TOOL_ID);
        if (!tool) throw new Error("The client buffer tool is not registered.");
        const errors: string[] = [];
        geojson = await runAlgorithmCapture(
          tool,
          { ...engineParameters, layer: layer.id },
          {
            layers: ctx.layers,
            log: (message) => {
              if (/^Error:/i.test(message)) errors.push(message.replace(/^Error:\s*/i, ""));
              log(message);
            },
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) throw new Error("Cancelled");
        if (!geojson) {
          throw new Error(errors[0] ?? "The client buffer produced no result.");
        }
      }
      emit({ phase: "complete", percent: 100 });
      return {
        outputs: [{ id: "out", kind: "vector", name: `${layer.name} buffer`, geojson }],
        diagnostics,
        provenance: {
          providerId: VECTOR_BUFFER_PROVIDER_ID,
          toolId: VECTOR_BUFFER_TOOL_ID,
          engine:
            engine === "sidecar"
              ? {
                  id: "sidecar",
                  ...(sidecarVersion ? { version: sidecarVersion } : {}),
                  platform: "sidecar",
                }
              : { id: "client", version: clientVersion, platform: "browser" },
          // The engine that ran replaces the request so a re-run reproduces it.
          parameters: { ...parameters, engine, requestedEngine: requested },
          crs:
            engine === "sidecar"
              ? "EPSG:4326 (buffered in the estimated UTM zone)"
              : "EPSG:4326 (ellipsoidal distance)",
          startedAt,
          finishedAt: now().toISOString(),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      };
    })();
    result.catch(() => undefined);
    result.finally(() => ctx.signal?.removeEventListener("abort", abort)).catch(() => undefined);
    return {
      id: `${VECTOR_BUFFER_TOOL_ID}:${startedAt}`,
      onProgress: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      cancel: abort,
      result,
    };
  };

  return {
    id: VECTOR_BUFFER_PROVIDER_ID,
    name: "GeoLibre vector tools",
    version: VECTOR_BUFFER_PROVIDER_VERSION,
    // The registration names the default engine; each run's provenance names
    // the one that actually ran, and the history record follows it.
    engine: { id: "client", version: clientVersion, platform: "browser" },
    tools: [VECTOR_BUFFER_TOOL],
    run,
    health: async () => {
      const probe = await probeSidecarVectorEngine(deps);
      return {
        available: true,
        message: probe.available
          ? `Client engine ready; sidecar engine available${probe.engineVersion ? ` (${probe.engineVersion})` : ""}.`
          : `Client engine ready; sidecar engine unavailable: ${probe.reason ?? "unknown reason"}.`,
        ...(probe.engineVersion ? { engineVersion: probe.engineVersion } : {}),
      };
    },
  };
}

let hostProvidersDisposer: (() => void) | null = null;

/**
 * Register the host's own processing providers once (idempotent). Called at
 * startup beside the other plugin-host initialisers; a second call is a no-op.
 */
export function registerHostProcessingProviders(deps?: VectorBufferProviderDeps): () => void {
  if (!hostProvidersDisposer) {
    const dispose = registerProcessingProvider(createVectorBufferProvider(deps));
    hostProvidersDisposer = () => {
      dispose();
      hostProvidersDisposer = null;
    };
  }
  return hostProvidersDisposer;
}
