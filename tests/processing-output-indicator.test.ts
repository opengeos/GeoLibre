import { act, cleanup, render, resetStores, screen, useAppStore, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import {
  captureLayerLibraryEntry,
  DEFAULT_LAYER_STYLE,
  layerPersistedInProjectSave,
  parseProject,
  processingOutputStatus,
  projectFromStore,
  serializeProject,
  withProcessingOutputMetadata,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  clearLayerProcessingOutputFlag,
  clearPersistedProcessingOutputFlags,
  markLayerAsProcessingOutput,
  snapshotPersistedProcessingOutputs,
} from "../apps/geolibre-desktop/src/lib/processing-output";

const { LayerPanel } = await import("../apps/geolibre-desktop/src/components/panels/LayerPanel");
const { useLayerRefresh } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/useLayerRefresh");

const noop = () => {};

function LayerPanelHarness() {
  const refresh = useLayerRefresh({ isCollapsed: false });
  return createElement(LayerPanel, {
    themeMode: "light",
    mapControllerRef: { current: null },
    refresh,
    onResizeStart: noop,
    geometryEditLayerId: null,
    onToggleGeometryEdit: noop,
    onCancelGeometryEdit: noop,
    onMaterializeDuckDBLayer: noop,
    onOpenRasterStylePanel: noop,
    onOpenRasterSubset: noop,
  });
}

function makeLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: overrides.id ?? "l-1",
    name: overrides.name ?? "Result",
    type: overrides.type ?? "geojson",
    visible: true,
    opacity: 1,
    source: overrides.source ?? { type: "geojson" },
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: overrides.metadata ?? {},
    geojson: overrides.geojson ?? {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: { type: "Point", coordinates: [0, 0] },
        },
      ],
    },
    ...overrides,
  };
}

describe("processing output unsaved indicator (#3984)", () => {
  afterEach(() => {
    cleanup();
    resetStores();
  });

  it("classifies in-memory vector/image vs non-project raster/lidar processing outputs accurately", () => {
    const ordinary = makeLayer({ id: "ordinary" });
    assert.equal(processingOutputStatus(ordinary), null);

    const vectorOutput = makeLayer({
      id: "vec",
      type: "geojson",
      metadata: withProcessingOutputMetadata(),
    });
    assert.equal(processingOutputStatus(vectorOutput), "unsaved-in-memory");
    assert.equal(layerPersistedInProjectSave(vectorOutput), true);

    const diskVector = makeLayer({
      id: "disk-vec",
      type: "geojson",
      metadata: withProcessingOutputMetadata({ localFilePath: "/tmp/out.geojson" }),
    });
    assert.equal(processingOutputStatus(diskVector), null);

    const inMemoryRaster = makeLayer({
      id: "ras",
      type: "cog",
      geojson: undefined,
      source: { type: "raster" },
      metadata: withProcessingOutputMetadata({ localBytesUrl: "blob:https://geolibre.app/1" }),
    });
    assert.equal(processingOutputStatus(inMemoryRaster), "unsaved-not-in-project");
    assert.equal(layerPersistedInProjectSave(inMemoryRaster), false);

    const inMemoryLidar = makeLayer({
      id: "lid",
      type: "lidar",
      geojson: undefined,
      source: { type: "lidar" },
      metadata: withProcessingOutputMetadata({ localBytesUrl: "blob:https://geolibre.app/2" }),
    });
    assert.equal(processingOutputStatus(inMemoryLidar), "unsaved-not-in-project");
    assert.equal(layerPersistedInProjectSave(inMemoryLidar), false);
  });

  it("strips the unsaved marker on embedded processing outputs during project serialization", () => {
    const vectorOutput = makeLayer({
      id: "vec",
      type: "geojson",
      metadata: withProcessingOutputMetadata(),
    });
    useAppStore.setState({ layers: [vectorOutput] });
    const serialized = serializeProject(projectFromStore(useAppStore.getState()));
    const reopened = parseProject(serialized);
    assert.equal(reopened.layers[0]?.metadata.processingOutput, undefined);
    assert.equal(processingOutputStatus(reopened.layers[0]!), null);

    // Capturing into the Layer Library also strips the transient unsaved flag.
    const captured = captureLayerLibraryEntry(vectorOutput, {
      id: "lib-1",
      addedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.equal(captured.ok, true);
    if (captured.ok) {
      assert.equal(captured.entry.metadata.processingOutput, undefined);
    }
  });

  it("keeps the badge if a linked output recomputed while a project save was in flight", () => {
    const initial = makeLayer({
      id: "linked",
      name: "Linked buffer",
      metadata: withProcessingOutputMetadata(),
    });
    const snapshot = snapshotPersistedProcessingOutputs([initial]);
    const recomputed = {
      ...initial,
      geojson: { type: "FeatureCollection" as const, features: [] },
    };
    useAppStore.setState({ layers: [recomputed] });
    clearPersistedProcessingOutputFlags({ expectedDataByLayerId: snapshot });
    assert.equal(processingOutputStatus(useAppStore.getState().layers[0]!), "unsaved-in-memory");
  });

  it("marks and clears processing output flags via store helpers without affecting non-persisted rasters", () => {
    const vec = makeLayer({ id: "vec", name: "Buffered" });
    const ras = makeLayer({
      id: "ras",
      name: "Slope",
      type: "cog",
      geojson: undefined,
      source: { type: "raster" },
      metadata: { localBytesUrl: "blob:https://geolibre.app/slope" },
    });
    useAppStore.setState({ layers: [vec, ras], isDirty: false });

    markLayerAsProcessingOutput("vec");
    markLayerAsProcessingOutput("ras");
    const marked = useAppStore.getState().layers;
    assert.equal(processingOutputStatus(marked[0]!), "unsaved-in-memory");
    assert.equal(processingOutputStatus(marked[1]!), "unsaved-not-in-project");

    // Saving a project clears embedded vector output but keeps the non-project raster flagged.
    clearPersistedProcessingOutputFlags();
    const afterProjectSave = useAppStore.getState().layers;
    assert.equal(processingOutputStatus(afterProjectSave[0]!), null);
    assert.equal(processingOutputStatus(afterProjectSave[1]!), "unsaved-not-in-project");
    assert.equal(useAppStore.getState().isDirty, false);

    // Exporting the raster clears its badge.
    clearLayerProcessingOutputFlag("ras");
    assert.equal(processingOutputStatus(useAppStore.getState().layers[1]!), null);
  });

  it("renders the Unsaved indicator badge with storage-status tooltip in LayerPanel and clears it on save", () => {
    const vec = makeLayer({
      id: "vec",
      name: "Buffered roads",
      metadata: withProcessingOutputMetadata(),
    });
    const ras = makeLayer({
      id: "ras",
      name: "Viewshed raster",
      type: "cog",
      geojson: undefined,
      source: { type: "raster" },
      metadata: withProcessingOutputMetadata({ localBytesUrl: "blob:https://geolibre.app/ras" }),
    });
    useAppStore.setState({ layers: [vec, ras] });

    render(createElement(LayerPanelHarness));

    const vecRow = document.querySelector<HTMLElement>(
      '[data-testid="layer-row"][data-layer-name="Buffered roads"]',
    );
    const rasRow = document.querySelector<HTMLElement>(
      '[data-testid="layer-row"][data-layer-name="Viewshed raster"]',
    );
    assert.ok(vecRow);
    assert.ok(rasRow);

    const vecBadge = within(vecRow).getByLabelText(/Save the project or export/i);
    assert.equal(vecBadge.getAttribute("data-output-status"), "unsaved-in-memory");
    assert.equal(vecBadge.getAttribute("role"), "note");

    const rasBadge = within(rasRow).getByLabelText(/not saved inside the project file/i);
    assert.equal(rasBadge.getAttribute("data-output-status"), "unsaved-not-in-project");
    assert.equal(rasBadge.getAttribute("role"), "note");

    // Project save snapshots persisted outputs before writing, then clears only
    // layers whose in-memory data still matches the saved snapshot.
    const savedSnapshot = snapshotPersistedProcessingOutputs(useAppStore.getState().layers);
    act(() =>
      clearPersistedProcessingOutputFlags({
        expectedDataByLayerId: savedSnapshot,
      }),
    );
    assert.equal(within(vecRow).queryByLabelText(/Save the project or export/i), null);
    assert.ok(within(rasRow).getByLabelText(/not saved inside the project file/i));

    // Exporting the raster clears its badge too.
    act(() => clearLayerProcessingOutputFlag("ras"));
    assert.equal(screen.queryByLabelText(/not saved inside the project file/i), null);
  });

  it("keeps the Unsaved badge if a layer mutates between snapshot capture and save completion", () => {
    const untouched = makeLayer({
      id: "vec-clean",
      name: "Clean buffer",
      metadata: withProcessingOutputMetadata(),
    });
    const edited = makeLayer({
      id: "vec-edited",
      name: "Edited buffer",
      metadata: withProcessingOutputMetadata(),
    });
    useAppStore.setState({ layers: [untouched, edited] });

    const savedSnapshot = snapshotPersistedProcessingOutputs(useAppStore.getState().layers);

    // Simulate an edit to vec-edited arriving while the save write is still in flight.
    useAppStore.getState().updateLayer("vec-edited", {
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [1, 2] },
            properties: { updated: true },
          },
        ],
      },
    });

    clearPersistedProcessingOutputFlags({ expectedDataByLayerId: savedSnapshot });

    const layersAfter = useAppStore.getState().layers;
    assert.equal(processingOutputStatus(layersAfter[0]!), null);
    assert.equal(processingOutputStatus(layersAfter[1]!), "unsaved-in-memory");
  });
});
