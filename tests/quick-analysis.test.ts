import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  clearVectorDatasets,
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  addClickedPointLayer,
  bufferPresetsFor,
  clearQuickAnalysisStatus,
  clickedPointLayer,
  formatBufferDistance,
  getQuickAnalysisStatus,
  openQuickBufferInProcessing,
  openQuickTravelTimeInProcessing,
  QUICK_BUFFER_PRESETS,
  QUICK_TRAVEL_CONTOURS,
  resolveQuickTool,
  runQuickAnalysis,
} from "../apps/geolibre-desktop/src/lib/quick-analysis";

/** A map-controller ref stub; quick analysis only calls fitLayer/getMap on it. */
function controllerRef(): { current: { fitLayer: () => void; getMap: () => null } } {
  return { current: { fitLayer: () => {}, getMap: () => null } };
}

function pointsLayer(id: string, coords: [number, number][]): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    geojson: {
      type: "FeatureCollection",
      features: coords.map((coordinates) => ({
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates },
        properties: {},
      })),
    },
  };
}

beforeEach(() => {
  useAppStore.setState({ layers: [], processingHistory: [] });
  useAppStore.getState().setVectorToolOpen(null);
  useAppStore.getState().setNetworkToolOpen(null);
  useAppStore.getState().setProcessingRerun(null);
  clearQuickAnalysisStatus();
});

describe("bufferPresetsFor", () => {
  it("offers metric distances for a metric scale bar", () => {
    assert.deepEqual(bufferPresetsFor("metric"), QUICK_BUFFER_PRESETS.metric);
    assert.equal(bufferPresetsFor("metric")[0].units, "meters");
  });

  it("offers miles for an imperial scale bar", () => {
    assert.ok(bufferPresetsFor("imperial").every((preset) => preset.units === "miles"));
  });

  it("falls back to the metric ladder for the nautical scale bar", () => {
    // The buffer tool declares meters/kilometers/miles only, and a preset has
    // to stay inside that set for "Open in Processing…" to reproduce the run.
    assert.deepEqual(bufferPresetsFor("nautical"), QUICK_BUFFER_PRESETS.metric);
  });

  it("only offers units the buffer tool declares", () => {
    const declared = new Set(["meters", "kilometers", "miles"]);
    for (const presets of Object.values(QUICK_BUFFER_PRESETS)) {
      for (const preset of presets) assert.ok(declared.has(preset.units), preset.units);
    }
  });
});

describe("clickedPointLayer", () => {
  it("wraps a coordinate as a one-feature, hidden layer", () => {
    const layer = clickedPointLayer(-95.7, 37.1);
    assert.equal(layer.geojson?.features.length, 1);
    assert.deepEqual(layer.geojson?.features[0].geometry, {
      type: "Point",
      coordinates: [-95.7, 37.1],
    });
    // Never rendered: it exists only so a point-input tool can resolve it by id.
    assert.equal(layer.visible, false);
  });
});

describe("resolveQuickTool", () => {
  it("resolves tools from the vector registry", async () => {
    assert.equal((await resolveQuickTool("buffer"))?.id, "buffer");
    assert.equal((await resolveQuickTool("centroids"))?.id, "centroids");
  });

  it("resolves tools from the network registry", async () => {
    assert.equal((await resolveQuickTool("isochrone"))?.id, "isochrone");
  });

  it("returns undefined for an unknown id", async () => {
    assert.equal(await resolveQuickTool("not-a-tool"), undefined);
  });
});

describe("runQuickAnalysis", () => {
  it("buffers the clicked point and adds the result as a layer", async () => {
    const point = clickedPointLayer(0, 0);
    const layerId = await runQuickAnalysis({
      toolId: "buffer",
      parameters: { layer: point.id, distance: 1, units: "kilometers" },
      extraLayers: [point],
      resultName: "Buffer 1 km",
      mapControllerRef: controllerRef() as never,
    });

    assert.ok(layerId);
    const layers = useAppStore.getState().layers;
    assert.equal(layers.length, 1);
    assert.equal(layers[0].name, "Buffer 1 km");
    assert.equal(layers[0].geojson?.features[0].geometry.type, "Polygon");
    assert.deepEqual(getQuickAnalysisStatus(), { phase: "idle" });
  });

  it("runs a whole-layer tool against a project layer", async () => {
    const input = pointsLayer("pts", [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ]);
    useAppStore.setState({ layers: [input] });

    const layerId = await runQuickAnalysis({
      toolId: "convex-hull",
      parameters: { layer: "pts" },
      resultName: "pts convex hull",
      mapControllerRef: controllerRef() as never,
    });

    assert.ok(layerId);
    const added = useAppStore.getState().layers.find((item) => item.id === layerId);
    assert.equal(added?.geojson?.features[0].geometry.type, "Polygon");
  });

  it("records the run in the Processing History", async () => {
    const point = clickedPointLayer(0, 0);
    await runQuickAnalysis({
      toolId: "buffer",
      parameters: { layer: point.id, distance: 1, units: "kilometers" },
      extraLayers: [point],
      resultName: "Buffer 1 km",
      mapControllerRef: controllerRef() as never,
    });

    const history = useAppStore.getState().processingHistory;
    assert.equal(history.length, 1);
    assert.equal(history[0].toolId, "buffer");
    assert.equal(history[0].status, "success");
    assert.deepEqual(history[0].outputLayerNames, ["Buffer 1 km"]);
  });

  it("reports an unknown tool without touching the map", async () => {
    const layerId = await runQuickAnalysis({
      toolId: "not-a-tool",
      parameters: {},
      resultName: "nope",
      mapControllerRef: controllerRef() as never,
    });

    assert.equal(layerId, null);
    assert.equal(useAppStore.getState().layers.length, 0);
    assert.equal(getQuickAnalysisStatus().phase, "error");
  });

  it("shows progress and records the run when the tools cannot load, then tries again", async () => {
    const point = clickedPointLayer(0, 0);
    const run = (load?: () => Promise<never>) =>
      runQuickAnalysis(
        {
          toolId: "buffer",
          parameters: { layer: point.id, distance: 1, units: "kilometers" },
          extraLayers: [point],
          resultName: "Buffer 1 km",
          mapControllerRef: controllerRef() as never,
        },
        load,
      );

    const failing = run(() => Promise.reject(new Error("chunk fetch failed")));
    assert.deepEqual(getQuickAnalysisStatus(), { phase: "running", toolName: "buffer" });
    assert.equal(await failing, null);
    assert.deepEqual(getQuickAnalysisStatus(), {
      phase: "error",
      toolName: "buffer",
      message: "chunk fetch failed",
    });
    const recorded = useAppStore.getState().processingHistory.at(-1);
    assert.equal(recorded?.status, "error");
    assert.equal(recorded?.error, "chunk fetch failed");

    assert.ok(await run());
    assert.deepEqual(getQuickAnalysisStatus(), { phase: "idle" });
  });

  it("uses the layers of the request when the project changes while the tools load", async () => {
    useAppStore.setState({ layers: [pointsLayer("picked", [[0, 0]])] });
    const running = runQuickAnalysis({
      toolId: "centroids",
      parameters: { layer: "picked" },
      resultName: "Centroids",
      mapControllerRef: controllerRef() as never,
    });
    useAppStore.setState({ layers: [pointsLayer("picked", [])] });
    assert.ok(await running);
  });

  it("keeps the features of a layer whose dataset is dropped while the tools load", async () => {
    const { geojson, ...layer } = pointsLayer("picked", [[0, 0]]);
    const datasetId = registerVectorDataset(featureCollectionToGeoArrow(geojson!)!);
    useAppStore.setState({ layers: [{ ...layer, datasetId }] });
    const running = runQuickAnalysis({
      toolId: "centroids",
      parameters: { layer: "picked" },
      resultName: "Centroids",
      mapControllerRef: controllerRef() as never,
    });
    clearVectorDatasets();
    assert.ok(await running);
  });

  it("surfaces a tool's soft failure as an error and records it as failed", async () => {
    // The client tools log "Error: ..." instead of throwing; an empty input
    // layer takes that path rather than silently adding nothing.
    useAppStore.setState({ layers: [pointsLayer("empty", [])] });

    const layerId = await runQuickAnalysis({
      toolId: "buffer",
      parameters: { layer: "empty", distance: 1, units: "kilometers" },
      resultName: "Buffer 1 km",
      mapControllerRef: controllerRef() as never,
    });

    assert.equal(layerId, null);
    // The input layer is still the only layer: no empty result was added.
    assert.equal(useAppStore.getState().layers.length, 1);
    assert.equal(getQuickAnalysisStatus().phase, "error");
    const history = useAppStore.getState().processingHistory;
    assert.equal(history.at(-1)?.status, "error");
  });

  it("clears a reported failure on demand", async () => {
    await runQuickAnalysis({
      toolId: "not-a-tool",
      parameters: {},
      resultName: "nope",
      mapControllerRef: controllerRef() as never,
    });
    assert.equal(getQuickAnalysisStatus().phase, "error");
    clearQuickAnalysisStatus();
    assert.deepEqual(getQuickAnalysisStatus(), { phase: "idle" });
  });
});

describe("formatBufferDistance", () => {
  const unit = (key: string) => key.split(".").at(-1)?.slice(0, 2) ?? "";

  it("localizes the number and appends the translated unit", () => {
    assert.equal(
      formatBufferDistance({ distance: 1000, units: "meters" }, "en", unit as never),
      "1,000 me",
    );
    assert.equal(
      formatBufferDistance({ distance: 1000, units: "meters" }, "de", unit as never),
      "1.000 me",
    );
  });

  it("renders a fractional imperial preset without rounding it away", () => {
    assert.equal(
      formatBufferDistance({ distance: 0.25, units: "miles" }, "en", unit as never),
      "0.25 mi",
    );
  });
});

describe("the quick-analysis banner under concurrent runs", () => {
  it("lets only the newest run write status", async () => {
    useAppStore.setState({ layers: [pointsLayer("empty", [])] });
    const point = clickedPointLayer(0, 0);

    // A failing run started first, then a successful one: the older run must not
    // repaint the banner after the newer one has finished.
    const failing = runQuickAnalysis({
      toolId: "buffer",
      parameters: { layer: "empty", distance: 1, units: "kilometers" },
      resultName: "never",
      mapControllerRef: controllerRef() as never,
    });
    const succeeding = runQuickAnalysis({
      toolId: "buffer",
      parameters: { layer: point.id, distance: 1, units: "kilometers" },
      extraLayers: [point],
      resultName: "Buffer 1 km",
      mapControllerRef: controllerRef() as never,
    });
    await Promise.all([failing, succeeding]);

    assert.deepEqual(getQuickAnalysisStatus(), { phase: "idle" });
    // The superseded run still leaves its durable record.
    const history = useAppStore.getState().processingHistory;
    assert.equal(history.filter((run) => run.status === "error").length, 1);
  });
});

describe("custom Quick Analysis Processing launchers (#3975)", () => {
  it("addClickedPointLayer adds a visible 1-feature Point layer with unique names", () => {
    const firstId = addClickedPointLayer(21.43, 41.99, "Clicked point");
    const secondId = addClickedPointLayer(21.44, 42.0, "Clicked point");
    const layers = useAppStore.getState().layers;
    assert.equal(layers.length, 2);

    const first = layers.find((l) => l.id === firstId);
    const second = layers.find((l) => l.id === secondId);
    assert.ok(first && second);
    assert.equal(first.name, "Clicked point");
    assert.equal(second.name, "Clicked point (2)");
    assert.equal(first.visible, true);
    assert.deepEqual(first.geojson?.features[0].geometry, {
      type: "Point",
      coordinates: [21.43, 41.99],
    });
  });

  it("openQuickBufferInProcessing seeds Buffer with the clicked point and scale-bar units", () => {
    const pointId = openQuickBufferInProcessing(-83.92, 35.96, {
      scaleUnit: "imperial",
      pointLayerName: "Clicked point",
    });
    const state = useAppStore.getState();
    assert.equal(state.ui.vectorToolOpen, "buffer");
    assert.equal(state.ui.processingRerun?.kind, "vector");
    assert.equal(state.ui.processingRerun?.toolId, "buffer");
    assert.equal(state.ui.processingRerun?.autoRun, false);
    assert.equal(state.ui.processingRerun?.carryLayerAcrossTools, true);
    assert.equal(state.ui.processingRerun?.parameters.layer, pointId);
    assert.equal(state.ui.processingRerun?.parameters.units, "miles");
    assert.equal(state.ui.processingRerun?.parameters.distance, 0.25);
  });

  it("openQuickTravelTimeInProcessing seeds Isochrone with the clicked point", () => {
    const pointId = openQuickTravelTimeInProcessing(-83.92, 35.96, {
      pointLayerName: "Clicked point",
    });
    const state = useAppStore.getState();
    assert.equal(state.ui.networkToolOpen, "isochrone");
    assert.equal(state.ui.processingRerun?.kind, "network");
    assert.equal(state.ui.processingRerun?.toolId, "isochrone");
    assert.equal(state.ui.processingRerun?.autoRun, false);
    assert.equal(state.ui.processingRerun?.carryLayerAcrossTools, true);
    assert.equal(state.ui.processingRerun?.parameters.layer, pointId);
    assert.equal(state.ui.processingRerun?.parameters.contours, QUICK_TRAVEL_CONTOURS);
  });
});
