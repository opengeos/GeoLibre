import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  normalizeProcessingHistory,
  parseProject,
  projectFromStore,
  serializeProject,
  useAppStore,
  type ProcessingRun,
} from "@geolibre/core";
import { beginProcessingRun } from "../apps/geolibre-desktop/src/lib/processing-history";
import {
  canonicalJson,
  sha256Hex,
  sha256Json,
} from "../apps/geolibre-desktop/src/lib/processing/hash";

const HASH_A = "a".repeat(64);
const HASH_B = "0123456789abcdef".repeat(4);

function providerRun(patch: Partial<ProcessingRun> = {}): ProcessingRun {
  return {
    id: "run-p1",
    kind: "provider",
    toolId: "native_buffer",
    toolName: "Buffer (QGIS native)",
    engine: "qgis-process",
    parameters: { layer: "layer-a", distance: 500, unit: "meters" },
    startedAt: "2026-12-26T10:00:00.000Z",
    durationMs: 1400,
    status: "success",
    provider: "qgis-process",
    engineVersion: "3.42.1",
    inputHashes: { layer: HASH_A },
    outputLayerIds: ["layer-out"],
    actor: "user",
    ...patch,
  };
}

describe("processing history provenance", () => {
  beforeEach(() => {
    useAppStore.getState().newProject();
  });

  it("round-trips provider runs with provenance through the project file", () => {
    useAppStore.getState().addProcessingRun(providerRun());
    const state = useAppStore.getState();
    const project = projectFromStore({
      projectName: state.projectName,
      mapView: state.mapView,
      basemapStyleUrl: state.basemapStyleUrl,
      basemapVisible: state.basemapVisible,
      basemapOpacity: state.basemapOpacity,
      layers: state.layers,
      preferences: state.preferences,
      processingHistory: state.processingHistory,
      metadata: state.metadata,
    });
    const reloaded = parseProject(serializeProject(project));
    assert.deepEqual(reloaded.processingHistory?.[0], providerRun());
  });

  it("normalizes provenance fields: keeps valid hashes, drops malformed ones, accepts the provider kind", () => {
    const normalized = normalizeProcessingHistory([
      providerRun({
        inputHashes: { layer: HASH_A, mask: "not-a-hash", other: HASH_B.toUpperCase() } as Record<
          string,
          string
        >,
        outputLayerIds: ["ok", "", 3 as unknown as string],
      }),
      providerRun({
        id: "run-p2",
        provider: "   ",
        engineVersion: 7 as unknown as string,
        actor: "",
      }),
    ]);
    assert.ok(normalized);
    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].kind, "provider");
    assert.deepEqual(normalized[0].inputHashes, { layer: HASH_A, other: HASH_B });
    assert.deepEqual(normalized[0].outputLayerIds, ["ok"]);
    assert.equal(normalized[1].provider, undefined);
    assert.equal(normalized[1].engineVersion, undefined);
    assert.equal(normalized[1].actor, undefined);
  });

  it("beginProcessingRun records provider provenance and output layer ids", () => {
    const tracker = beginProcessingRun({
      kind: "provider",
      toolId: "native_buffer",
      toolName: "Buffer (QGIS native)",
      engine: "qgis-process",
      parameters: { layer: "layer-a", distance: 500 },
      provider: "qgis-process",
      engineVersion: "3.42.1",
      inputHashes: { layer: HASH_A },
      actor: "plugin",
    });
    tracker.addOutputLayer("Buffer output", "layer-out-1");
    tracker.finish("success");
    const [run] = useAppStore.getState().processingHistory;
    assert.equal(run.kind, "provider");
    assert.equal(run.provider, "qgis-process");
    assert.equal(run.engineVersion, "3.42.1");
    assert.deepEqual(run.inputHashes, { layer: HASH_A });
    assert.deepEqual(run.outputLayerIds, ["layer-out-1"]);
    assert.deepEqual(run.outputLayerNames, ["Buffer output"]);
    assert.equal(run.actor, "plugin");
    assert.equal(run.status, "success");
  });
});

describe("content hashing for provenance", () => {
  it("produces stable SHA-256 hex digests over canonical JSON", async () => {
    assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
    const one = await sha256Json({ type: "FeatureCollection", features: [], name: "x" });
    const two = await sha256Json({ features: [], name: "x", type: "FeatureCollection" });
    assert.equal(one, two);
    assert.match(one ?? "", /^[0-9a-f]{64}$/);
    assert.equal(
      await sha256Hex(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(
      await sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
