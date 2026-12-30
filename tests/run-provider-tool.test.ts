import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ProcessingToolProvider, ProviderJobHandle, ProviderRunContext } from "@geolibre/core";
import { useAppStore } from "@geolibre/core";
import {
  __resetProcessingProviderRegistryForTests,
  registerProcessingProvider,
} from "@geolibre/plugins/processing-provider-registry";
import {
  ProviderRunRefused,
  runProviderTool,
} from "../apps/geolibre-desktop/src/lib/processing/run-provider-tool";

const POINT = {
  type: "FeatureCollection" as const,
  features: [
    {
      type: "Feature" as const,
      properties: { name: "Site A" },
      geometry: { type: "Point" as const, coordinates: [42.55, 16.89] },
    },
  ],
};

function fakeProvider(
  onRun?: (toolId: string, params: Record<string, unknown>, ctx: ProviderRunContext) => void,
  permissions: ProcessingToolProvider["tools"][number]["permissions"] = ["write-project"],
): ProcessingToolProvider {
  return {
    id: "fake-engine",
    name: "Fake engine",
    version: "1.0.0",
    engine: { id: "fake", version: "9.9" },
    tools: [
      {
        id: "echo",
        name: "Echo",
        parameters: [{ id: "layer", label: "Layer", type: "layer", required: true }],
        inputs: [{ id: "layer", label: "Input", kind: "vector", required: true }],
        outputs: [{ id: "out", label: "Output", kind: "vector" }],
        executionMode: "sidecar-job",
        permissions,
      },
    ],
    run: async (toolId, params, ctx): Promise<ProviderJobHandle> => {
      onRun?.(toolId, params, ctx);
      const layer = ctx.layers.find((l) => l.id === params.layer);
      const startedAt = new Date().toISOString();
      return {
        id: "job-1",
        onProgress: () => () => {},
        cancel: async () => {},
        result: Promise.resolve({
          outputs: [{ id: "out", kind: "vector" as const, geojson: layer!.geojson! }],
          diagnostics: ["echoed"],
          provenance: {
            providerId: "fake-engine",
            toolId,
            engine: { id: "fake", version: "9.9" },
            parameters: params,
            startedAt,
            finishedAt: new Date().toISOString(),
          },
        }),
      };
    },
  };
}

describe("runProviderTool: confirmation → hashes → job → layers → history", () => {
  beforeEach(() => {
    useAppStore.getState().newProject();
  });
  afterEach(() => {
    __resetProcessingProviderRegistryForTests();
  });

  it("runs for the user without a prompt and records full provenance", async () => {
    registerProcessingProvider(fakeProvider(), "example-plugin");
    const layerId = useAppStore.getState().addGeoJsonLayer("Sites", POINT);
    const logs: string[] = [];
    const outcome = await runProviderTool({
      providerId: "fake-engine",
      toolId: "echo",
      parameters: { layer: layerId },
      actor: "user",
      onLog: (m) => logs.push(m),
    });
    assert.equal(outcome.layerIds.length, 1);
    const state = useAppStore.getState();
    const output = state.layers.find((l) => l.id === outcome.layerIds[0]);
    assert.ok(output, "output layer added");
    assert.notEqual(output.id, layerId);
    assert.equal(output.geojson?.features.length, 1);
    const run = state.processingHistory.find((r) => r.id === outcome.historyRunId);
    assert.ok(run);
    assert.equal(run.kind, "provider");
    assert.equal(run.provider, "fake-engine");
    assert.equal(run.engineVersion, "9.9");
    assert.equal(run.actor, "user");
    assert.equal(run.status, "success");
    assert.match(run.inputHashes?.layer ?? "", /^[0-9a-f]{64}$/);
    assert.deepEqual(run.outputLayerIds, outcome.layerIds);
  });

  it("asks before a plugin-initiated run and refuses when declined", async () => {
    registerProcessingProvider(fakeProvider());
    const layerId = useAppStore.getState().addGeoJsonLayer("Sites", POINT);
    let prompted = "";
    await assert.rejects(
      runProviderTool({
        providerId: "fake-engine",
        toolId: "echo",
        parameters: { layer: layerId },
        actor: "plugin",
        confirm: (rationale) => {
          prompted = rationale;
          return false;
        },
      }),
      (error: unknown) => error instanceof ProviderRunRefused && error.reason === "declined",
    );
    assert.ok(prompted.length > 0);
    assert.equal(useAppStore.getState().layers.length, 1);
    assert.equal(useAppStore.getState().processingHistory.length, 0);
  });

  it("always confirms a destructive tool, even for the user", async () => {
    registerProcessingProvider(fakeProvider(undefined, ["write-project", "destructive"]));
    const layerId = useAppStore.getState().addGeoJsonLayer("Sites", POINT);
    let prompted = 0;
    await assert.rejects(
      runProviderTool({
        providerId: "fake-engine",
        toolId: "echo",
        parameters: { layer: layerId },
        actor: "user",
        confirm: () => {
          prompted += 1;
          return false;
        },
      }),
      (error: unknown) => error instanceof ProviderRunRefused && error.reason === "declined",
    );
    assert.equal(prompted, 1);
    assert.equal(useAppStore.getState().processingHistory.length, 0);
    const outcome = await runProviderTool({
      providerId: "fake-engine",
      toolId: "echo",
      parameters: { layer: layerId },
      actor: "user",
      confirm: () => {
        prompted += 1;
        return true;
      },
    });
    assert.equal(prompted, 2);
    assert.equal(outcome.layerIds.length, 1);
  });

  it("declines a scripted run of a permissioned tool without a confirm hook, and rejects unknown tools", async () => {
    registerProcessingProvider(fakeProvider());
    await assert.rejects(
      runProviderTool({
        providerId: "fake-engine",
        toolId: "echo",
        parameters: {},
        actor: "assistant",
      }),
      (error: unknown) => error instanceof ProviderRunRefused && error.reason === "declined",
    );
    await assert.rejects(
      runProviderTool({ providerId: "fake-engine", toolId: "nope", parameters: {}, actor: "user" }),
      (error: unknown) => error instanceof ProviderRunRefused && error.reason === "unknown-tool",
    );
  });

  it("records a failed run when the engine fails", async () => {
    const failing: ProcessingToolProvider = {
      ...fakeProvider(),
      run: async () => ({
        id: "job-x",
        onProgress: () => () => {},
        cancel: async () => {},
        result: Promise.reject(new Error("engine exploded")),
      }),
    };
    registerProcessingProvider(failing);
    const layerId = useAppStore.getState().addGeoJsonLayer("Sites", POINT);
    await assert.rejects(
      runProviderTool({
        providerId: "fake-engine",
        toolId: "echo",
        parameters: { layer: layerId },
        actor: "user",
      }),
      /engine exploded/,
    );
    const [run] = useAppStore.getState().processingHistory;
    assert.equal(run.status, "error");
    assert.equal(run.error, "engine exploded");
  });
});
