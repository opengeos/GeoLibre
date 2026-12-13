import { fireEvent, render, screen, useAppStore, within } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { FeatureCollection } from "geojson";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer } from "@geolibre/core";

const { MapControllerBase } = await import("../packages/map/src/map-controller-base");
const { isPointOnlyGeoJsonLayer, supportsExtrusionControls, supportsPointRendererFor } =
  await import("../apps/geolibre-desktop/src/components/panels/style-panel/layer-capabilities");
const { getLayerStyleEditMode } = await import("../apps/geolibre-mcp-app/src/style-editor");
const { classifyPreviewLayer } = await import("../apps/geolibre-mcp-app/src/unsupported-content");
const { resolveStoreLayerViewSource } =
  await import("../packages/plugins/src/plugins/geo-editor-view-import");
const { StylePanel } = await import("../apps/geolibre-desktop/src/components/panels/StylePanel");
const { LayerPanel } = await import("../apps/geolibre-desktop/src/components/panels/LayerPanel");
const { useLayerRefresh } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/useLayerRefresh");

const pointFc: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "v1",
      properties: { vessel_id: "V-1", speed: 12 },
      geometry: { type: "Point", coordinates: [-122.4, 37.8] },
    },
  ],
};

function makeStreamingLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: "stream-1",
    name: "Live Vessels",
    type: "streaming",
    visible: true,
    opacity: 1,
    source: { type: "geojson" },
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: { sourceKind: "streaming" },
    streaming: {
      protocol: "websocket",
      url: "wss://stream.example.com/live",
    },
    geojson: pointFc,
    ...overrides,
  };
}

class TestMapController extends MapControllerBase {
  candidateIds(layer: GeoLibreLayer): string[] {
    return this.getCandidateStyleLayers(layer).map((entry) => entry.id);
  }
}

describe("first-class streaming layer parity", () => {
  it("exposes GeoJSON style layer candidates for streaming layers in MapControllerBase", () => {
    const controller = new TestMapController();
    const ids = controller.candidateIds(makeStreamingLayer());
    assert.ok(ids.some((id) => id.includes("stream-1") && id.includes("fill")));
    assert.ok(ids.some((id) => id.includes("stream-1") && id.includes("circle")));
    assert.ok(ids.some((id) => id.includes("stream-1") && id.includes("label")));
  });

  it("enables vector style capabilities for streaming layers alongside geojson", () => {
    const layer = makeStreamingLayer();
    assert.equal(supportsExtrusionControls(layer), true);
    assert.equal(isPointOnlyGeoJsonLayer(layer), true);
    assert.equal(supportsPointRendererFor(layer, true), true);
  });

  it("renders vector paint controls in StylePanel for streaming layers", () => {
    const layer = makeStreamingLayer();
    useAppStore.setState({ layers: [layer], selectedLayerId: layer.id });
    render(
      createElement(StylePanel, {
        mapControllerRef: { current: null },
        onResizeStart: () => {},
        collapsed: false,
        onCollapsedChange: () => {},
      }),
    );

    assert.equal(screen.getByText(/^Style - /).textContent, "Style - Live Vessels");
    assert.ok(screen.getByLabelText("Fill color"));
    assert.ok(screen.getByLabelText("Outline color"));
  });

  it("enables Identify on LayerRow for streaming layers", () => {
    const layer = makeStreamingLayer();
    useAppStore.setState({ layers: [layer], selectedLayerId: layer.id });
    const noop = () => {};
    function Harness() {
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
    render(createElement(Harness));
    const row = screen.getByTestId("layer-row");
    const identifyBtn = within(row).getByRole("button", { name: "Identify features" });
    assert.equal((identifyBtn as HTMLButtonElement).disabled, false);

    // Open LayerActionsMenu and verify vector export, editor load, and time-slider bind appear
    const actionsBtn = within(row).getByRole("button", { name: "Layer actions" });
    fireEvent.pointerDown(actionsBtn, { button: 0, ctrlKey: false });
    assert.ok(screen.getByText("Export"));
    assert.ok(screen.getByText("Load features into editor…"));
    assert.ok(screen.getByText("Bind to time slider…"));
  });

  it("supports vector style editing and missing-data classification for streaming layers in MCP App", () => {
    const withData = makeStreamingLayer();
    assert.equal(getLayerStyleEditMode(withData, "native"), "vector");
    assert.equal(classifyPreviewLayer(withData).kind, "native");

    const withoutData = makeStreamingLayer({ geojson: undefined });
    const classified = classifyPreviewLayer(withoutData);
    assert.equal(classified.kind, null);
    assert.equal(classified.unsupportedReason, "missing inline GeoJSON data");
  });

  it("resolves marker-rendered streaming layers in geo-editor view import", () => {
    const layer = makeStreamingLayer();
    const resolved = resolveStoreLayerViewSource(layer, {
      sources: { "layer-stream-1-source": { type: "geojson" } },
      layers: [{ id: "layer-stream-1-marker", type: "symbol", source: "layer-stream-1-source" }],
    });
    assert.ok(resolved);
    assert.equal(resolved.sourceId, "layer-stream-1-source");
  });
});
