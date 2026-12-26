import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import {
  createEmptyProject,
  getHistoryCoalesceMs,
  setHistoryCoalesceMs,
  undo,
} from "@geolibre/core";
import { act, render, screen, useAppStore, waitFor } from "./helpers/dom";
import { geojsonLayer } from "./helpers/layer-fixtures";
import type { FeatureCollection } from "geojson";

const originalFetch = globalThis.fetch;
const originalCoalesceMs = getHistoryCoalesceMs();
afterEach(() => {
  globalThis.fetch = originalFetch;
  setHistoryCoalesceMs(originalCoalesceMs);
});

const { useLayerRefresh } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/useLayerRefresh");

const LAYER_ID = "wfs-hydration";

let refresh: ReturnType<typeof useLayerRefresh>;

function RefreshHost() {
  refresh = useLayerRefresh({ isCollapsed: true });
  return createElement(
    "output",
    { "data-testid": "refresh-status" },
    refresh.refreshStatuses[LAYER_ID]?.type ?? "idle",
  );
}

function collection(label: string): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { label },
        geometry: { type: "Point", coordinates: [11, 41] },
      },
    ],
  };
}

describe("WFS hydration lifecycle", () => {
  it("hydrates without a LayerPanel and retries a changed URL without accepting stale data", async () => {
    useAppStore.getState().newProject({ name: "Hidden-panel WFS" });
    const firstUrl = "https://example.test/wfs?service=WFS&request=GetFeature&typeNames=roads";
    const secondUrl = "https://example.test/wfs?service=WFS&request=GetFeature&typeNames=bridges";
    const layerId = LAYER_ID;
    useAppStore.getState().addLayer(
      geojsonLayer({
        id: layerId,
        name: "Reference WFS",
        source: { type: "geojson", url: firstUrl },
        metadata: { sourceKind: "wfs-getfeature" },
        geojson: undefined,
      }),
    );
    const pendingResponses: Array<(response: Response) => void> = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => pendingResponses.push(resolve))) as typeof fetch;

    render(createElement(RefreshHost));
    await waitFor(() => assert.equal(pendingResponses.length, 1));
    assert.equal(screen.getByTestId("refresh-status").textContent, "refreshing");

    const currentLayer = useAppStore.getState().layers.find((layer) => layer.id === layerId);
    assert.ok(currentLayer);
    act(() => {
      useAppStore.getState().updateLayer(layerId, {
        source: { ...currentLayer.source, url: secondUrl },
      });
    });
    await waitFor(() => assert.equal(pendingResponses.length, 2));

    await act(async () => {
      pendingResponses[1](
        new Response(JSON.stringify(collection("new URL")), {
          headers: { "content-type": "application/json" },
        }),
      );
    });
    await waitFor(() => {
      assert.equal(
        useAppStore.getState().layers.find((layer) => layer.id === layerId)?.geojson?.features[0]
          ?.properties?.label,
        "new URL",
      );
    });

    await act(async () => {
      pendingResponses[0](
        new Response(JSON.stringify(collection("stale URL")), {
          headers: { "content-type": "application/json" },
        }),
      );
    });
    assert.equal(
      useAppStore.getState().layers.find((layer) => layer.id === layerId)?.geojson?.features[0]
        ?.properties?.label,
      "new URL",
    );
    assert.equal(screen.getByTestId("refresh-status").textContent, "success");

    act(() => useAppStore.getState().newProject({ name: "Next project" }));
    await waitFor(() => assert.equal(screen.getByTestId("refresh-status").textContent, "idle"));
  });
  it("ignores hydration responses from a replaced project with a reused layer id", async () => {
    const firstUrl = "https://example.test/first/wfs";
    const secondUrl = "https://example.test/second/wfs";
    const pendingResponses: Array<(response: Response) => void> = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => pendingResponses.push(resolve))) as typeof fetch;
    useAppStore.getState().newProject({ name: "Original project" });
    useAppStore.getState().addLayer(
      geojsonLayer({
        id: LAYER_ID,
        source: { type: "geojson", url: firstUrl },
        metadata: { sourceKind: "wfs-getfeature" },
        geojson: undefined,
      }),
    );
    render(createElement(RefreshHost));
    await waitFor(() => assert.equal(pendingResponses.length, 1));

    act(() => {
      useAppStore.getState().newProject({ name: "Replacement project" });
      useAppStore.getState().addLayer(
        geojsonLayer({
          id: LAYER_ID,
          source: { type: "geojson", url: secondUrl },
          metadata: { sourceKind: "wfs-getfeature" },
          geojson: undefined,
        }),
      );
    });
    await waitFor(() => assert.equal(pendingResponses.length, 2));

    await act(async () => {
      pendingResponses[0](
        new Response(JSON.stringify(collection("old project")), {
          headers: { "content-type": "application/json" },
        }),
      );
    });
    assert.equal(useAppStore.getState().layers[0]?.geojson, undefined);

    await act(async () => {
      pendingResponses[1](
        new Response(JSON.stringify(collection("new project")), {
          headers: { "content-type": "application/json" },
        }),
      );
    });
    await waitFor(() => {
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "new project",
      );
    });
  });
  it("refreshes an already-hydrated WFS layer when its URL changes", async () => {
    const firstUrl = "https://example.test/wfs?typeNames=roads";
    const secondUrl = "https://example.test/wfs?typeNames=bridges";
    const layerId = LAYER_ID;
    const pendingResponses: Array<(response: Response) => void> = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => pendingResponses.push(resolve))) as typeof fetch;
    useAppStore.getState().newProject({ name: "Hydrated WFS URL change" });
    useAppStore.getState().addLayer(
      geojsonLayer({
        id: layerId,
        source: { type: "geojson", url: firstUrl },
        metadata: { sourceKind: "wfs-getfeature" },
        geojson: collection("first URL"),
      }),
    );

    render(createElement(RefreshHost));
    assert.equal(pendingResponses.length, 0, "first observation of hydrated data does not refetch");

    const currentLayer = useAppStore.getState().layers.find((layer) => layer.id === layerId);
    assert.ok(currentLayer);
    act(() => {
      useAppStore.getState().updateLayer(layerId, {
        source: { ...currentLayer.source, url: secondUrl },
      });
    });
    await waitFor(() => assert.equal(pendingResponses.length, 1));
    await act(async () => {
      pendingResponses[0](
        new Response(JSON.stringify(collection("second URL")), {
          headers: { "content-type": "application/json" },
        }),
      );
    });
    await waitFor(() => {
      assert.equal(
        useAppStore.getState().layers[0]?.geojson?.features[0]?.properties?.label,
        "second URL",
      );
    });
  });
});

describe("undo history of a WFS layer", () => {
  let answers: ((response: Response) => void)[];

  /** Open a saved project. A WFS layer is saved without its features. */
  beforeEach(async () => {
    setHistoryCoalesceMs(0);
    answers = [];
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => answers.push(resolve))) as typeof fetch;
    const wfs = geojsonLayer({
      id: LAYER_ID,
      source: { type: "geojson", url: "https://example.test/wfs?typeNames=roads" },
      metadata: { sourceKind: "wfs-getfeature" },
      geojson: undefined,
    });
    const layers = [wfs, geojsonLayer({ id: "other" })];
    useAppStore.getState().loadProject({ ...createEmptyProject(), layers });
    render(createElement(RefreshHost));
    await waitFor(() => assert.equal(answers.length, 1));
  });

  /** Let the service answer the request it got last. */
  async function answer(response: Response): Promise<void> {
    await act(async () => answers[answers.length - 1](response));
    await waitFor(() =>
      assert.match(screen.getByTestId("refresh-status").textContent ?? "", /success|error/),
    );
  }

  const wfsLayer = () => useAppStore.getState().layers[0];
  const label = () => wfsLayer().geojson?.features[0]?.properties?.label;
  const assertHistory = (steps: number, unsavedChanges: boolean) => {
    assert.equal(useAppStore.temporal.getState().pastStates.length, steps);
    assert.equal(useAppStore.getState().isDirty, unsavedChanges);
  };

  it("leaves out the first load, but not a refresh the user asks for", async () => {
    await answer(Response.json(collection("first load")));
    assert.equal(label(), "first load");
    assertHistory(0, false);

    act(() => void refresh.handleRefreshLayer(wfsLayer()));
    await waitFor(() => assert.equal(answers.length, 2));
    await answer(Response.json(collection("refreshed")));
    assert.equal(label(), "refreshed");
    assertHistory(1, true);
    act(() => undo());
    assert.equal(label(), "first load");
  });

  it("leaves out a first load that fails, but not the retry the user asks for", async () => {
    await answer(new Response("", { status: 404 }));
    assert.ok(wfsLayer().connection?.lastError);
    assertHistory(0, false);

    act(() => void refresh.handleRefreshLayer(wfsLayer()));
    await waitFor(() => assert.equal(answers.length, 2));
    await answer(Response.json(collection("roads")));
    assertHistory(1, true);
  });

  it("keeps the features when an edit made during the first load is undone", async () => {
    act(() => useAppStore.getState().setLayerVisibility("other", false));
    await answer(Response.json(collection("first load")));
    assertHistory(1, true);
    act(() => undo());
    assert.equal(useAppStore.getState().layers[1].visible, true);
    assert.equal(label(), "first load");
  });

  for (const [firstLoad, response, before] of [
    ["works", () => Response.json(collection("roads")), "roads"],
    ["fails", () => new Response("", { status: 404 }), undefined],
  ] as const) {
    it(`holds the features of a changed URL if the first load ${firstLoad}`, async () => {
      await answer(response());
      const url = "https://example.test/wfs?typeNames=bridges";
      act(() => useAppStore.getState().updateLayer(LAYER_ID, { source: { type: "geojson", url } }));
      await waitFor(() => assert.equal(answers.length, 2));
      await answer(Response.json(collection("bridges")));
      assertHistory(2, true);
      act(() => undo());
      assert.equal(label(), before);
    });
  }

  it("holds a first load that replaces features the layer got meanwhile", async () => {
    // As a plugin does with `updateGeoJsonLayer`.
    act(() => useAppStore.getState().updateLayer(LAYER_ID, { geojson: collection("meanwhile") }));
    await answer(Response.json(collection("first load")));
    assert.equal(label(), "first load");
    act(() => undo());
    assert.equal(label(), "meanwhile");
  });
});
