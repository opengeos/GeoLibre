import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import * as viteHooks from "./helpers/vite-hooks";

registerHooks(viteHooks);

import {
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  type ProcessingModel,
} from "../packages/core/src/index";
import {
  availableProviders,
  configForProvider,
  createModel,
  resolveProviderConfig,
} from "../apps/geolibre-desktop/src/lib/assistant/provider";
import {
  createWebGpuLocalModel,
  detectWebGpuCapabilities,
  parseLocalToolCalls,
  WEBGPU_LOCAL_MODELS,
} from "../apps/geolibre-desktop/src/lib/assistant/webgpu-local";
import {
  attachWorkflowProvenance,
  generateWorkflowNotebook,
  inspectLayerSanity,
} from "../apps/geolibre-desktop/src/lib/assistant/workflow-verifier";
import {
  encodeSamPrompts,
  maskToGeoJsonPolygons,
  preprocessSamImagePatch,
  WebGpuSamSession,
} from "../apps/geolibre-desktop/src/lib/webgpu-sam";

function makeLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: overrides.id ?? "layer-1",
    name: overrides.name ?? "Test Layer",
    type: overrides.type ?? "geojson",
    source: overrides.source ?? { type: "geojson" },
    visible: overrides.visible ?? true,
    opacity: overrides.opacity ?? 1,
    style: { ...DEFAULT_LAYER_STYLE, ...(overrides.style ?? {}) },
    metadata: overrides.metadata ?? {},
    geojson: overrides.geojson,
  };
}

describe("Pillar 3.1: Visual cartography and QA feedback loop (capture_map_view)", () => {
  it("detects low contrast, clipped/off-screen extents, label crowding, CRS mismatch, and occlusion", async () => {
    const {
      captureMapViewWithDiagnostics,
      hexContrastRatio,
      inferBasemapTone,
      runCartographyQaAudit,
    } = await import("../apps/geolibre-desktop/src/lib/assistant/map-vision-qa");

    assert.equal(
      inferBasemapTone("https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png"),
      "dark",
    );
    assert.equal(inferBasemapTone("https://tiles.openfreemap.org/styles/positron"), "light");
    assert.ok((hexContrastRatio("#000000", "#ffffff") ?? 0) > 20);
    assert.ok((hexContrastRatio("#1f2937", "#1a1f2e") ?? 99) < 1.5);

    const crowdedPoints: FeatureCollection = {
      type: "FeatureCollection",
      features: Array.from({ length: 120 }, (_, i) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [-122 + i * 0.01, 37 + i * 0.005] },
        properties: { name: `Site ${i}` },
      })),
    };
    const darkOnDark = makeLayer({
      id: "pts",
      name: "Dark Points",
      style: {
        ...DEFAULT_LAYER_STYLE,
        fillColor: "#1e2433",
        strokeColor: "#1b202e",
        labels: { ...DEFAULT_LAYER_STYLE.labels, enabled: true, field: "name", minZoom: 0 },
      },
      geojson: crowdedPoints,
    });
    const opaquePolygon = makeLayer({
      id: "poly",
      name: "Opaque Cover",
      style: { ...DEFAULT_LAYER_STYLE, fillColor: "#f59e0b", fillOpacity: 0.95 },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-123, 36],
                  [-120, 36],
                  [-120, 39],
                  [-123, 39],
                  [-123, 36],
                ],
              ],
            },
            properties: {},
          },
        ],
      },
    });
    const offScreen = makeLayer({
      id: "far",
      name: "Tokyo",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [139.7, 35.7] },
            properties: {},
          },
        ],
      },
    });
    const projectedCrs = makeLayer({
      id: "bad-crs",
      name: "WebMercatorRaw",
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [550_000, 4_180_000] },
            properties: {},
          },
        ],
      },
    });

    const report = runCartographyQaAudit({
      layers: [darkOnDark, opaquePolygon, offScreen, projectedCrs],
      basemapStyleUrl: "https://basemaps.cartocdn.com/dark_matter",
      viewport: [-122.5, 36.8, -121.0, 38.0],
      zoom: 6,
    });

    assert.equal(report.status, "warnings");
    assert.equal(report.basemapTone, "dark");
    const codes = new Set(report.issues.map((i) => i.code));
    assert.ok(codes.has("low-contrast"), "should flag dark-on-dark low contrast");
    assert.ok(codes.has("label-crowding"), "should flag crowded labels at low zoom");
    assert.ok(codes.has("layer-occlusion"), "should flag opaque polygon above points");
    assert.ok(codes.has("off-screen"), "should flag Tokyo outside California viewport");
    assert.ok(codes.has("crs-misaligned"), "should flag non-geographic coordinates");

    // Canvas capture mock
    const fakeController = {
      getMap: () => ({
        getBounds: () => ({
          getWest: () => -123,
          getSouth: () => 36,
          getEast: () => -120,
          getNorth: () => 39,
        }),
        getZoom: () => 10,
        getCanvas: () => ({
          width: 640,
          height: 480,
          toDataURL: () => "data:image/png;base64,iVBORw0KGgo=",
        }),
      }),
    };
    const captured = captureMapViewWithDiagnostics({
      controller: fakeController as never,
      layers: [opaquePolygon],
      basemapStyleUrl: "https://tiles.openfreemap.org/styles/positron",
      includeImage: true,
    });
    assert.equal(captured.imageDataUrl, "data:image/png;base64,iVBORw0KGgo=");
    assert.equal(captured.width, 640);
    assert.equal(captured.height, 480);
    assert.equal(captured.qa.status, "pass");
  });
});

describe("Pillar 3.2: Reproducible Plan-Execute-Verify workflows & Notebook generation", () => {
  it("inspects CRS, feature counts, null geometries, mixed geometries, and high-null fields", () => {
    const clean = inspectLayerSanity(
      makeLayer({
        name: "Airports",
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-122.4, 37.6] },
              properties: { code: "SFO", elev: 13 },
            },
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-73.8, 40.6] },
              properties: { code: "JFK", elev: 13 },
            },
          ],
        },
      }),
    );
    assert.equal(clean.passed, true);
    assert.equal(clean.severity, "ok");
    assert.equal(clean.featureCount, 2);
    assert.deepEqual(clean.geometryTypes, ["Point"]);

    const noisy = inspectLayerSanity({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: null as never,
          properties: { a: "ok", sparse: null },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [500_000, 4_000_000] },
          properties: { a: "ok", sparse: null },
        },
        {
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
          properties: { a: "ok", sparse: "present" },
        },
      ],
    });
    assert.equal(noisy.passed, false);
    assert.equal(noisy.severity, "error");
    assert.equal(noisy.nonGeographicCrs, true);
    assert.equal(noisy.nullGeometryCount, 1);
    assert.deepEqual(noisy.geometryTypes, ["LineString", "Point"]);
    assert.ok(noisy.highNullFields.some((f) => f.field === "sparse"));
  });

  it("attaches workflow provenance and generates a valid Jupyter Notebook v4.5", () => {
    const meta = attachWorkflowProvenance(
      { sourceKind: "derived" },
      {
        workflowName: "Airport Buffer Analysis",
        modelId: "model-1",
        executedAt: "2026-12-02T00:00:00Z",
        inputLayerIds: ["airports"],
        inputLayerNames: ["US Airports"],
        steps: [
          {
            stepKey: "s1",
            algorithmId: "buffer",
            parameters: { distance: 50, units: "kilometers" },
            outputFeatureCount: 90,
            sanityPassed: true,
          },
        ],
        outputSanity: { passed: true, featureCount: 90, warnings: [] },
        notebookIncluded: true,
      },
    );
    assert.equal((meta.provenance as { modelId: string }).modelId, "model-1");

    const model: ProcessingModel = {
      id: "model-1",
      name: "Airport Buffer Analysis",
      steps: [
        {
          id: "step-1",
          toolId: "buffer",
          parameters: { distance: 50, units: "kilometers", dissolve: true, optional: null },
        },
      ],
      createdAt: "2026-12-02T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
    };
    const nb = generateWorkflowNotebook(model, {
      inputLayerNames: { airports: "US Airports\n# injected" },
      generatedAt: "2026-12-02T00:00:00Z",
    });
    assert.equal(nb.nbformat, 4);
    assert.equal(nb.nbformat_minor, 5);
    assert.equal(nb.metadata.geolibre.modelId, "model-1");
    assert.ok(nb.cells.length >= 4);
    assert.ok(nb.cells.every((c) => typeof c.id === "string" && c.id.length > 0));
    const codeText = nb.cells
      .filter((c) => c.cell_type === "code")
      .flatMap((c) => c.source)
      .join("");
    assert.ok(codeText.includes("buffer"));
    assert.ok(codeText.includes("True"));
    assert.ok(codeText.includes("None"));
    assert.ok(!codeText.includes("\n# injected"));
    assert.ok(codeText.includes("US Airports"));
  });
});

describe("Pillar 3.3: Zero-key in-browser WebGPU AI & browser-native SAM", () => {
  it("probes WebGPU capabilities, parses local tool calls, and streams from opt-in webgpu provider", async () => {
    const unavailable = await detectWebGpuCapabilities({});
    assert.equal(unavailable.available, false);

    const capable = await detectWebGpuCapabilities({
      gpu: {
        requestAdapter: async () => ({
          features: { has: (f) => f === "shader-f16" },
          limits: { maxBufferSize: 2 * 1024 * 1024 * 1024 },
        }),
      },
    });
    assert.equal(capable.available, true);
    assert.equal(capable.shaderF16, true);
    // 2 GiB adapter selects the highest-capability model that fits (Phi-3.5 Mini)
    assert.equal(capable.recommendedModelId, "Phi-3.5-mini-instruct-q4f16_1-MLC");

    const tinyAdapter = await detectWebGpuCapabilities({
      gpu: {
        requestAdapter: async () => ({
          features: { has: () => false },
          limits: { maxBufferSize: 256 * 1024 * 1024 },
        }),
      },
    });
    assert.equal(tinyAdapter.available, true);
    assert.equal(tinyAdapter.recommendedModelId, null);

    const parsed = parseLocalToolCalls(
      'Checking the map.\n<tool_call>{"name":"capture_map_view","arguments":{"maxWidth":512}}</tool_call>',
    );
    assert.equal(parsed.text, "Checking the map.");
    assert.deepEqual(parsed.toolCalls, [
      { name: "capture_map_view", arguments: { maxWidth: 512 } },
    ]);

    // Provider resolution: opt-in only, zero API keys required
    assert.equal(resolveProviderConfig({}), null);
    assert.equal(availableProviders({}).includes("webgpu"), false);
    const optedIn = resolveProviderConfig({ GEOLIBRE_ASSISTANT_PROVIDER: "webgpu" });
    assert.equal(optedIn?.provider, "webgpu");
    assert.equal(optedIn?.modelId, WEBGPU_LOCAL_MODELS[0].id);
    assert.ok(configForProvider("webgpu", undefined, { GEOLIBRE_WEBGPU_AI_ENABLED: "true" }));

    // Streaming Strands-compatible local model
    const localModel = createWebGpuLocalModel({
      modelId: WEBGPU_LOCAL_MODELS[0].id,
      engineLoader: async () => ({
        chat: {
          completions: {
            create: async () => ({
              choices: [
                {
                  message: {
                    content:
                      'Auditing contrast.<tool_call>{"name":"capture_map_view","arguments":{}}</tool_call>',
                  },
                },
              ],
            }),
          },
        },
      }),
    });
    const events: unknown[] = [];
    for await (const ev of (
      localModel as unknown as { stream: (m: unknown[]) => AsyncIterable<unknown> }
    ).stream([{ role: "user", content: [{ text: "Check my map" }] }])) {
      events.push(ev);
    }
    assert.ok(events.some((e) => (e as { type?: string }).type === "modelMessageStopEvent"));
    assert.ok(
      events.some(
        (e) =>
          (e as { start?: { type?: string; name?: string } }).start?.type === "toolUseStart" &&
          (e as { start?: { name?: string } }).start?.name === "capture_map_view",
      ),
    );
    const createdViaProvider = await createModel(optedIn!);
    assert.ok(createdViaProvider);
  });

  it("runs browser-native SAM preprocessing, prompt encoding, and mask-to-GeoJSON polygonization", async () => {
    // 8x8 RGBA patch with a 4x4 foreground square at [2..5, 2..5]
    const w = 8;
    const h = 8;
    const rgba = new Uint8Array(w * h * 4).fill(200);
    const pre = preprocessSamImagePatch(rgba, w, h, 16);
    assert.deepEqual(pre.dims, [1, 3, 16, 16]);
    assert.equal(pre.tensor.length, 3 * 16 * 16);

    const prompts = encodeSamPrompts({
      points: [{ x: 4, y: 4, label: 1 }],
      scaleX: pre.scaleX,
      scaleY: pre.scaleY,
    });
    assert.equal(prompts.count, 2); // 1 point + 1 padding point
    assert.equal(prompts.labels[0], 1);
    assert.equal(prompts.labels[1], -1);

    const mask = new Uint8Array(w * h);
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 6; x++) mask[y * w + x] = 1;
    }
    const fc = maskToGeoJsonPolygons(mask, w, h, { west: 0, south: 0, east: 8, north: 8 });
    assert.equal(fc.features.length, 1);
    const ring = fc.features[0].geometry.coordinates[0];
    assert.equal(ring.length, 5); // simplified rectangle (4 corners + closing point)
    assert.equal(fc.features[0].properties?.pixelCount, 16);

    // End-to-end WebGpuSamSession with mock ONNX encoder & decoder
    const session = new WebGpuSamSession({
      executionProvider: "webgpu",
      targetSize: 16,
      encoder: {
        run: async () => ({
          image_embeddings: { dims: [1, 4, 4, 4], data: new Float32Array(64) },
        }),
      },
      decoder: {
        run: async () => {
          const logits = new Float32Array(w * h).fill(-2.0);
          for (let y = 2; y < 6; y++) {
            for (let x = 2; x < 6; x++) logits[y * w + x] = 3.5;
          }
          return {
            masks: { dims: [1, 1, h, w], data: logits },
            iou_predictions: { dims: [1, 1], data: new Float32Array([0.94]) },
          };
        },
      },
    });
    const seg = await session.segmentPatch({
      rgba,
      width: w,
      height: h,
      bounds: { west: -122.5, south: 37.5, east: -122.0, north: 38.0 },
      points: [{ x: 4, y: 4, label: 1 }],
    });
    assert.equal(seg.executionProvider, "webgpu");
    assert.ok(Math.abs(seg.score - 0.94) < 1e-4);
    assert.equal(seg.geojson.features.length, 1);
  });
});
