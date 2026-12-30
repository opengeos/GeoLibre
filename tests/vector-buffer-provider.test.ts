/**
 * The host's `vector.buffer` provider tool over the client and sidecar engines.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Polygon } from "geojson";
import proj4 from "proj4";
import { useAppStore, type ProcessingToolProvider } from "@geolibre/core";
import type { VectorStatus, VectorToolRequest, VectorToolResult } from "@geolibre/processing";
import {
  __resetProcessingProviderRegistryForTests,
  listProcessingProviders,
  listProviderTools,
  registerProcessingProvider,
} from "@geolibre/plugins/processing-provider-registry";
import { runProviderTool } from "../apps/geolibre-desktop/src/lib/processing/run-provider-tool";
import {
  createVectorBufferProvider,
  probeSidecarVectorEngine,
  registerHostProcessingProviders,
  VECTOR_BUFFER_PROVIDER_ID,
  VECTOR_BUFFER_TOOL,
  VECTOR_BUFFER_TOOL_ID,
  type VectorBufferProviderDeps,
} from "../apps/geolibre-desktop/src/lib/processing/vector-buffer-provider";

/** One point at a low latitude (16.9°N), buffered by 500 m. */
const SITE = {
  type: "FeatureCollection" as const,
  features: [
    {
      type: "Feature" as const,
      properties: { name: "Site A" },
      geometry: { type: "Point" as const, coordinates: [42.5511, 16.8892] },
    },
  ],
};
const UTM38 = "+proj=utm +zone=38 +datum=WGS84 +units=m +no_defs";

/** Planar area of a WGS84 polygon's outer ring measured in EPSG:32638 metres. */
function areaInUtm38(polygon: Polygon): number {
  const toGrid = proj4("EPSG:4326", UTM38);
  const ring = polygon.coordinates[0].map((c) => toGrid.forward(c) as [number, number]);
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum) / 2;
}

const SIDECAR_UP: VectorStatus = {
  available: true,
  message: "Vector runtime (GeoPandas) is available.",
  engine_version: "geopandas 1.2.1, shapely 2.1.1",
};

function fakeSidecar(status: VectorStatus | Error, calls: VectorToolRequest[] = []) {
  const deps: VectorBufferProviderDeps = {
    sidecarAllowed: () => true,
    fetchVectorStatus: async () => {
      if (status instanceof Error) throw status;
      return status;
    },
    runVectorTool: async (request): Promise<VectorToolResult> => {
      calls.push(request);
      // A stand-in for GeoPandas: a square around the point, with its messages.
      const [lon, lat] = SITE.features[0].geometry.coordinates;
      return {
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              properties: { name: "Site A" },
              geometry: {
                type: "Polygon",
                coordinates: [
                  [
                    [lon - 0.0047, lat - 0.0045],
                    [lon + 0.0047, lat - 0.0045],
                    [lon + 0.0047, lat + 0.0045],
                    [lon - 0.0047, lat + 0.0045],
                    [lon - 0.0047, lat - 0.0045],
                  ],
                ],
              },
            },
          ],
        },
        messages: ["Buffered 1 feature(s) by 500.0 meters (outside)"],
      };
    },
    clientEngineVersion: "geolibre test",
  };
  return { deps, calls };
}

function register(provider: ProcessingToolProvider) {
  registerProcessingProvider(provider);
}

describe("vector.buffer provider", () => {
  beforeEach(() => {
    useAppStore.getState().newProject();
    __resetProcessingProviderRegistryForTests();
  });
  afterEach(() => {
    __resetProcessingProviderRegistryForTests();
  });

  it("publishes one valid descriptor that the registry accepts", () => {
    register(createVectorBufferProvider({ sidecarAllowed: () => false }));
    const tools = listProviderTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].key, `${VECTOR_BUFFER_PROVIDER_ID}:${VECTOR_BUFFER_TOOL_ID}`);
    assert.deepEqual(
      VECTOR_BUFFER_TOOL.parameters.map((p) => p.id),
      ["layer", "distance", "units", "side", "dissolve", "engine"],
    );
    assert.equal(VECTOR_BUFFER_TOOL.crsPolicy, "geographic");
    assert.deepEqual(VECTOR_BUFFER_TOOL.permissions, ["write-project"]);
  });

  it("registers the host providers once (idempotent) and disposes them", () => {
    const first = registerHostProcessingProviders({ sidecarAllowed: () => false });
    const second = registerHostProcessingProviders({ sidecarAllowed: () => false });
    assert.equal(first, second);
    assert.equal(listProcessingProviders().length, 1);
    first();
    assert.equal(listProcessingProviders().length, 0);
    const third = registerHostProcessingProviders({ sidecarAllowed: () => false });
    assert.notEqual(third, first);
    assert.equal(listProcessingProviders().length, 1);
    third();
  });

  it("buffers 500 m on the client engine within tolerance and records engine `client` with provenance", async () => {
    register(
      createVectorBufferProvider({
        sidecarAllowed: () => false,
        clientEngineVersion: "geolibre test",
      }),
    );
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    const logs: string[] = [];
    const outcome = await runProviderTool({
      providerId: VECTOR_BUFFER_PROVIDER_ID,
      toolId: VECTOR_BUFFER_TOOL_ID,
      parameters: { layer: layerId, distance: 500, units: "meters", engine: "client" },
      actor: "user",
      onLog: (m) => logs.push(m),
    });
    assert.equal(outcome.layerIds.length, 1);
    const output = useAppStore.getState().layers.find((l) => l.id === outcome.layerIds[0]);
    assert.ok(output?.geojson);
    assert.equal(output.name, "Site A buffer");
    assert.equal(output.geojson.features.length, 1);
    const polygon = output.geojson.features[0].geometry as Polygon;
    assert.equal(polygon.type, "Polygon");
    const area = areaInUtm38(polygon);
    // The engine draws an inscribed n-gon; its planar area is n/2·r²·sin(2π/n).
    const n = polygon.coordinates[0].length - 1;
    const expectedPolygon = (n / 2) * 500 ** 2 * Math.sin((2 * Math.PI) / n);
    assert.ok(
      Math.abs(area - expectedPolygon) / expectedPolygon < 0.001,
      `area ${area} vs ${n}-gon ${expectedPolygon}`,
    );
    assert.ok(Math.abs(area - Math.PI * 500 ** 2) / (Math.PI * 500 ** 2) < 0.01, `area ${area}`);

    const run = useAppStore.getState().processingHistory.find((r) => r.id === outcome.historyRunId);
    assert.ok(run);
    assert.equal(run.kind, "provider");
    assert.equal(run.toolId, VECTOR_BUFFER_TOOL_ID);
    assert.equal(run.provider, VECTOR_BUFFER_PROVIDER_ID);
    assert.equal(run.engine, "client");
    assert.equal(run.engineVersion, "geolibre test");
    assert.equal(run.actor, "user");
    assert.equal(run.status, "success");
    assert.deepEqual(run.parameters, {
      layer: layerId,
      distance: 500,
      units: "meters",
      engine: "client",
    });
    assert.deepEqual(run.inputLayerNames, { [layerId]: "Site A" });
    assert.deepEqual(run.outputLayerNames, ["Site A buffer"]);
    assert.deepEqual(run.outputLayerIds, outcome.layerIds);
    assert.match(run.inputHashes?.layer ?? "", /^[0-9a-f]{64}$/);
    assert.ok(typeof run.durationMs === "number");
    assert.equal(outcome.result.provenance.engine.platform, "browser");
    assert.equal(outcome.result.provenance.crs, "EPSG:4326 (ellipsoidal distance)");
    assert.equal(outcome.result.provenance.parameters.engine, "client");
    assert.equal(outcome.result.provenance.warnings, undefined);
    assert.ok(
      logs.some((m) => /Buffered 1 feature/.test(m)),
      logs.join("\n"),
    );
  });

  it("`auto` prefers the sidecar, forwards the upstream request and records engine `sidecar` with its version", async () => {
    const { deps, calls } = fakeSidecar(SIDECAR_UP);
    register(createVectorBufferProvider(deps));
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    const outcome = await runProviderTool({
      providerId: VECTOR_BUFFER_PROVIDER_ID,
      toolId: VECTOR_BUFFER_TOOL_ID,
      parameters: { layer: layerId, distance: 500, units: "meters", side: "outside" },
      actor: "user",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tool_id, "buffer");
    assert.deepEqual(calls[0].parameters, { distance: 500, units: "meters", side: "outside" });
    assert.deepEqual(calls[0].geojson, SITE);
    const run = useAppStore.getState().processingHistory.find((r) => r.id === outcome.historyRunId);
    assert.ok(run);
    assert.equal(run.engine, "sidecar");
    assert.equal(run.engineVersion, "geopandas 1.2.1, shapely 2.1.1");
    assert.equal(run.status, "success");
    assert.equal(outcome.result.provenance.engine.platform, "sidecar");
    assert.equal(outcome.result.provenance.parameters.engine, "sidecar");
    assert.equal(outcome.result.provenance.parameters.requestedEngine, "auto");
    assert.match(outcome.result.provenance.crs ?? "", /UTM/);
    assert.ok(outcome.result.diagnostics.some((m) => /Buffered 1 feature/.test(m)));
    assert.equal(outcome.layerIds.length, 1);
  });

  it("sidecar unavailable → `auto` falls back to the client with a recorded warning", async () => {
    const { deps, calls } = fakeSidecar(new Error("Could not reach the sidecar at 127.0.0.1:8765"));
    register(createVectorBufferProvider({ ...deps, clientEngineVersion: "geolibre test" }));
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    const outcome = await runProviderTool({
      providerId: VECTOR_BUFFER_PROVIDER_ID,
      toolId: VECTOR_BUFFER_TOOL_ID,
      parameters: { layer: layerId, distance: 500, units: "meters" },
      actor: "user",
    });
    assert.equal(calls.length, 0);
    const run = useAppStore.getState().processingHistory.find((r) => r.id === outcome.historyRunId);
    assert.equal(run?.engine, "client");
    assert.equal(run?.status, "success");
    assert.equal(outcome.result.provenance.warnings?.length, 1);
    assert.match(
      outcome.result.provenance.warnings![0],
      /unavailable.*Could not reach.*client engine instead/,
    );
    assert.equal(outcome.result.provenance.parameters.requestedEngine, "auto");
    assert.equal(outcome.layerIds.length, 1);
  });

  it("an explicit `sidecar` that is unavailable reports it, records the failure, and leaves the core usable", async () => {
    const { deps } = fakeSidecar({
      available: false,
      message: "Vector runtime (GeoPandas) is not installed.",
    });
    register(createVectorBufferProvider({ ...deps, clientEngineVersion: "geolibre test" }));
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    await assert.rejects(
      runProviderTool({
        providerId: VECTOR_BUFFER_PROVIDER_ID,
        toolId: VECTOR_BUFFER_TOOL_ID,
        parameters: { layer: layerId, distance: 500, units: "meters", engine: "sidecar" },
        actor: "user",
      }),
      /sidecar vector engine is unavailable: Vector runtime \(GeoPandas\) is not installed\..*"client"/,
    );
    const failed = useAppStore.getState().processingHistory[0];
    assert.equal(failed.status, "error");
    assert.match(failed.error ?? "", /unavailable/);
    assert.equal(useAppStore.getState().layers.length, 1, "no output layer was added");

    // The core stays usable: the same tool runs on the client right after.
    const outcome = await runProviderTool({
      providerId: VECTOR_BUFFER_PROVIDER_ID,
      toolId: VECTOR_BUFFER_TOOL_ID,
      parameters: { layer: layerId, distance: 500, units: "meters", engine: "client" },
      actor: "user",
    });
    assert.equal(outcome.layerIds.length, 1);
    assert.equal(useAppStore.getState().layers.length, 2);
  });

  it("treats a sidecar the deployment policy forbids as unavailable", async () => {
    const probe = await probeSidecarVectorEngine({
      sidecarAllowed: () => false,
      fetchVectorStatus: async () => SIDECAR_UP,
    });
    assert.equal(probe.available, false);
    assert.match(probe.reason ?? "", /deployment policy/);
    const up = await probeSidecarVectorEngine({
      sidecarAllowed: () => true,
      fetchVectorStatus: async () => SIDECAR_UP,
    });
    assert.deepEqual(up, { available: true, engineVersion: "geopandas 1.2.1, shapely 2.1.1" });
  });

  it("rejects engine errors (negative distance) the way the upstream tool does, with the history marked failed", async () => {
    register(createVectorBufferProvider({ sidecarAllowed: () => false }));
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    await assert.rejects(
      runProviderTool({
        providerId: VECTOR_BUFFER_PROVIDER_ID,
        toolId: VECTOR_BUFFER_TOOL_ID,
        parameters: { layer: layerId, distance: -5, units: "meters", engine: "client" },
        actor: "user",
      }),
      /distance/i,
    );
    assert.equal(useAppStore.getState().processingHistory[0].status, "error");
    assert.equal(useAppStore.getState().layers.length, 1);
  });

  it("honours cancellation through the run signal", async () => {
    register(createVectorBufferProvider({ sidecarAllowed: () => false }));
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      runProviderTool({
        providerId: VECTOR_BUFFER_PROVIDER_ID,
        toolId: VECTOR_BUFFER_TOOL_ID,
        parameters: { layer: layerId, distance: 500, units: "meters", engine: "client" },
        actor: "user",
        signal: controller.signal,
      }),
      /Cancelled/,
    );
    const run = useAppStore.getState().processingHistory[0];
    assert.equal(run.status, "error");
    assert.equal(run.error, "Cancelled");
  });

  it("a cancel that lands while the sidecar works discards its result", async () => {
    const { deps } = fakeSidecar(SIDECAR_UP);
    const controller = new AbortController();
    const sidecarRun = deps.runVectorTool!;
    let signalSeen: AbortSignal | undefined;
    register(
      createVectorBufferProvider({
        ...deps,
        runVectorTool: async (request, options) => {
          signalSeen = options?.signal;
          controller.abort(); // the user presses Cancel while GeoPandas buffers
          return sidecarRun(request); // ...and the sidecar still answers
        },
      }),
    );
    const layerId = useAppStore.getState().addGeoJsonLayer("Site A", SITE);
    await assert.rejects(
      runProviderTool({
        providerId: VECTOR_BUFFER_PROVIDER_ID,
        toolId: VECTOR_BUFFER_TOOL_ID,
        parameters: { layer: layerId, distance: 500, units: "meters", engine: "sidecar" },
        actor: "user",
        signal: controller.signal,
      }),
      /Cancelled/,
    );
    assert.ok(signalSeen, "the provider passes its abort signal to the sidecar request");
    assert.equal(useAppStore.getState().layers.length, 1, "no output layer is added");
    const run = useAppStore.getState().processingHistory[0];
    assert.equal(run.status, "error");
    assert.equal(run.error, "Cancelled");
  });

  it("reports health for both engines", async () => {
    const { deps } = fakeSidecar(SIDECAR_UP);
    const provider = createVectorBufferProvider(deps);
    const health = await provider.health!();
    assert.equal(health.available, true);
    assert.match(health.message ?? "", /sidecar engine available/);
    assert.equal(health.engineVersion, "geopandas 1.2.1, shapely 2.1.1");
    const down = await createVectorBufferProvider({ sidecarAllowed: () => false }).health!();
    assert.equal(down.available, true);
    assert.match(down.message ?? "", /sidecar engine unavailable/);
  });
});
