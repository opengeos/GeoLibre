import { useAppStore, type GeoLibreLayer, type ProcessingActor } from "@geolibre/core";
import type { ProviderJobProgress, ProviderJobResult } from "@geolibre/core";
import { getProviderTool } from "@geolibre/plugins/processing-provider-registry";
import { beginProcessingRun } from "../processing-history";
import { markLayerAsProcessingOutput } from "../processing-output";
import { uniqueLayerName } from "../unique-layer-name";
import { sha256Json } from "./hash";

/** Why a provider run did not start. */
export class ProviderRunRefused extends Error {
  constructor(
    readonly reason: "unknown-tool" | "declined",
    message: string,
  ) {
    super(message);
    this.name = "ProviderRunRefused";
  }
}

export interface RunProviderToolOptions {
  providerId: string;
  toolId: string;
  parameters: Record<string, unknown>;
  actor: ProcessingActor;
  /**
   * Called before a tool that declares `permissions` (file system, network,
   * subprocess) runs for an actor other than the user; resolve true to
   * proceed. Without it such a run is declined, so a headless caller has to
   * opt in explicitly.
   */
  confirm?: (rationale: string) => Promise<boolean> | boolean;
  onProgress?: (progress: ProviderJobProgress) => void;
  onLog?: (message: string) => void;
  signal?: AbortSignal;
  /** Attach a cancel function once the job has started. */
  onStarted?: (cancel: () => void) => void;
  /** Layer name for the first vector output; defaults to the tool name. */
  outputName?: string;
}

export interface RunProviderToolOutcome {
  result: ProviderJobResult;
  /** Ids of layers added to the map, in output order. */
  layerIds: string[];
  historyRunId: string;
}

/**
 * Run one provider tool end to end: confirmation → input hashing → job →
 * result layers → processing history with provenance. Shared by the provider
 * tools dialog and by any scripting surface, so every actor gets the same
 * provenance record.
 */
export async function runProviderTool(
  options: RunProviderToolOptions,
): Promise<RunProviderToolOutcome> {
  const entry = getProviderTool(options.providerId, options.toolId);
  if (!entry) {
    throw new ProviderRunRefused(
      "unknown-tool",
      `Provider tool ${options.providerId}:${options.toolId} is not registered.`,
    );
  }
  const { provider, tool } = entry;
  // The user who clicks Run has already decided, except for a tool that
  // declares itself destructive; a plugin or script that starts any tool
  // declaring permissions asks first.
  const permissions = tool.permissions ?? [];
  const mustConfirm =
    permissions.includes("destructive") || (options.actor !== "user" && permissions.length > 0);
  if (mustConfirm) {
    const approved = options.confirm
      ? await options.confirm(`${provider.name}: ${tool.name}`)
      : false;
    if (!approved) throw new ProviderRunRefused("declined", `Running ${tool.name} was declined.`);
  }

  const state = useAppStore.getState();
  const layers: GeoLibreLayer[] = state.layers;
  const inputHashes: Record<string, string> = {};
  for (const param of tool.parameters) {
    if (param.type !== "layer") continue;
    const layerId = options.parameters[param.id];
    const layer = typeof layerId === "string" ? layers.find((l) => l.id === layerId) : undefined;
    if (layer?.geojson) {
      const hash = await sha256Json(layer.geojson);
      if (hash) inputHashes[param.id] = hash;
    }
  }

  const tracker = beginProcessingRun({
    kind: "provider",
    toolId: tool.id,
    toolName: tool.name,
    engine: provider.engine.id,
    parameters: options.parameters,
    provider: provider.id,
    engineVersion: provider.engine.version,
    inputHashes,
    actor: options.actor,
  });

  try {
    const handle = await provider.run(tool.id, options.parameters, {
      layers,
      signal: options.signal,
      log: options.onLog,
      actor: options.actor,
    });
    options.onStarted?.(() => void handle.cancel());
    const unsubscribe = options.onProgress ? handle.onProgress(options.onProgress) : () => {};
    let result: ProviderJobResult;
    try {
      result = await handle.result;
    } finally {
      unsubscribe();
    }
    // A provider whose engine cannot be interrupted may still resolve after a
    // cancel; the result is then discarded rather than recorded as a success.
    if (options.signal?.aborted) throw new Error("Cancelled");
    if (
      result.provenance.engine.version &&
      result.provenance.engine.version !== provider.engine.version
    ) {
      // The engine reported a more specific version than the registration did.
      useAppStore.getState().updateProcessingRun(tracker.id, {
        engineVersion: result.provenance.engine.version,
      });
    }
    const layerIds: string[] = [];
    let first = true;
    for (const output of result.outputs) {
      if (output.kind !== "vector") continue;
      const base =
        output.name ?? (first ? (options.outputName ?? tool.name) : `${tool.name} ${output.id}`);
      first = false;
      const name = uniqueLayerName(base, useAppStore.getState().layers);
      const layerId = useAppStore.getState().addGeoJsonLayer(name, output.geojson);
      markLayerAsProcessingOutput(layerId);
      layerIds.push(layerId);
      tracker.addOutputLayer(name, layerId);
    }
    tracker.finish("success");
    // `finish` writes the record from the tracker's own snapshot, so the
    // engine facts the result reported are applied after it.
    const reported = result.provenance.engine;
    const enginePatch = {
      ...(reported.version ? { engineVersion: reported.version } : {}),
      // A provider that picks its engine per run (client or sidecar) reports
      // the one that actually ran, and the history keeps it.
      ...(reported.id && reported.id !== provider.engine.id ? { engine: reported.id } : {}),
    };
    if (Object.keys(enginePatch).length > 0) {
      useAppStore.getState().updateProcessingRun(tracker.id, enginePatch);
    }
    return { result, layerIds, historyRunId: tracker.id };
  } catch (error) {
    const cancelled = options.signal?.aborted === true;
    const message = error instanceof Error ? error.message : String(error);
    tracker.finish("error", cancelled ? "Cancelled" : message);
    throw error;
  }
}
