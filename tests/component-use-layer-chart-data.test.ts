import { act, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import type { FeatureCollection } from "geojson";
import { createBaseLayer } from "../apps/geolibre-desktop/src/components/layout/add-data/helpers";

const { useLayerChartData } = await import("../apps/geolibre-desktop/src/hooks/useLayerChartData");

function makeGeoJson(values: number[]): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: values.map((val, index) => ({
      type: "Feature",
      id: index + 1,
      properties: { label: `row-${index}`, score: String(val) },
      geometry: { type: "Point", coordinates: [index, index] },
    })),
  };
}

describe("useLayerChartData", () => {
  it("keeps rows and columns stable across non-data layer updates (opacity, visible, style)", () => {
    const store = useAppStore.getState();
    store.newProject({ name: "Chart Stability" });
    const layerId = "chart-layer-1";
    store.addLayer({
      ...createBaseLayer(layerId, "geojson", { type: "geojson" }),
      id: layerId,
      name: "Parcels",
      geojson: makeGeoJson([10, 20, 30]),
    });

    let renders = 0;
    const hook = renderHook(() => {
      renders += 1;
      return useLayerChartData(layerId);
    });

    const initialResult = hook.result.current;
    assert.equal(initialResult.hasData, true);
    assert.equal(initialResult.layerName, "Parcels");
    assert.equal(initialResult.rows.length, 3);
    assert.deepEqual(initialResult.columns, ["label", "score"]);
    assert.equal(renders, 1);

    act(() => {
      useAppStore.getState().updateLayer(layerId, { opacity: 0.4 });
    });
    act(() => {
      useAppStore.getState().updateLayer(layerId, { visible: false });
    });
    act(() => {
      useAppStore.getState().updateLayer(layerId, {
        style: { ...useAppStore.getState().layers[0].style, fillColor: "#2563eb" },
      });
    });

    assert.equal(renders, 1, "non-data updates should not re-render useLayerChartData");
    assert.strictEqual(hook.result.current.rows, initialResult.rows);
    assert.strictEqual(hook.result.current.columns, initialResult.columns);
    assert.strictEqual(hook.result.current, initialResult);

    hook.unmount();
  });

  it("updates layerName reactively without rebuilding rows or columns", () => {
    const store = useAppStore.getState();
    store.newProject({ name: "Chart Rename" });
    const layerId = "chart-layer-rename";
    store.addLayer({
      ...createBaseLayer(layerId, "geojson", { type: "geojson" }),
      id: layerId,
      name: "Original Name",
      geojson: makeGeoJson([1, 2]),
    });

    const hook = renderHook(() => useLayerChartData(layerId));
    const initialRows = hook.result.current.rows;
    const initialColumns = hook.result.current.columns;
    assert.equal(hook.result.current.layerName, "Original Name");

    act(() => {
      useAppStore.getState().updateLayer(layerId, { name: "Renamed Layer" });
    });

    assert.equal(hook.result.current.layerName, "Renamed Layer");
    assert.strictEqual(hook.result.current.rows, initialRows);
    assert.strictEqual(hook.result.current.columns, initialColumns);

    hook.unmount();
  });

  it("recomputes rows when layer geojson changes and returns empty when missing", () => {
    const store = useAppStore.getState();
    store.newProject({ name: "Chart Data Update" });
    const layerId = "chart-layer-data";
    store.addLayer({
      ...createBaseLayer(layerId, "geojson", { type: "geojson" }),
      id: layerId,
      name: "Sites",
      geojson: makeGeoJson([5, 10]),
    });

    const hook = renderHook(({ id }: { id: string | null }) => useLayerChartData(id), {
      initialProps: { id: layerId as string | null },
    });
    const initialRows = hook.result.current.rows;
    assert.equal(initialRows.length, 2);
    assert.equal(initialRows[0].properties.score, 5);

    act(() => {
      useAppStore.getState().updateLayer(layerId, { geojson: makeGeoJson([99, 100, 101]) });
    });

    assert.notStrictEqual(hook.result.current.rows, initialRows);
    assert.equal(hook.result.current.rows.length, 3);
    assert.equal(hook.result.current.rows[0].properties.score, 99);

    hook.rerender({ id: null });
    assert.equal(hook.result.current.hasData, false);
    assert.equal(hook.result.current.rows.length, 0);
    assert.equal(hook.result.current.layerName, "");

    hook.unmount();
  });

  it("refreshes DuckDB query layer rows on duckdb-layer-updated while ignoring style updates", () => {
    const store = useAppStore.getState();
    store.newProject({ name: "DuckDB Chart Refresh" });
    const layerId = "duckdb-layer-1";
    const base = createBaseLayer("DuckDB Query", "duckdb-query", { type: "geojson" });
    store.addLayer({
      ...base,
      id: layerId,
      metadata: {
        ...base.metadata,
        sourceKind: "duckdb-query",
        externalDeckLayer: true,
      },
    });

    let renders = 0;
    const hook = renderHook(() => {
      renders += 1;
      return useLayerChartData(layerId);
    });
    const initialRows = hook.result.current.rows;
    assert.equal(renders, 1);

    // Non-data style/opacity changes must not re-render or rebuild rows.
    act(() => {
      useAppStore.getState().updateLayer(layerId, { opacity: 0.5 });
    });
    assert.equal(renders, 1);
    assert.strictEqual(hook.result.current.rows, initialRows);

    // Update events for a different DuckDB layer must be ignored.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("geolibre:duckdb-layer-updated", { detail: { layerId: "other-layer" } }),
      );
    });
    assert.equal(renders, 1);
    assert.strictEqual(hook.result.current.rows, initialRows);

    // Update events for this DuckDB layer must invalidate and rebuild rows.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("geolibre:duckdb-layer-updated", { detail: { layerId } }),
      );
    });
    assert.equal(renders, 2);
    assert.notStrictEqual(hook.result.current.rows, initialRows);

    hook.unmount();
  });
});
