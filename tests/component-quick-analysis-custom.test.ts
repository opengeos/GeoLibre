import {
  act,
  fireEvent,
  i18n,
  mockFetch,
  render,
  screen,
  useAppStore,
  waitFor,
  within,
} from "./helpers/dom";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createElement } from "react";

const { MapContextMenu } =
  await import("../apps/geolibre-desktop/src/components/layout/MapContextMenu");
const { VectorToolsDialog } =
  await import("../apps/geolibre-desktop/src/components/processing/VectorToolsDialog");
const { NetworkToolsDialog } =
  await import("../apps/geolibre-desktop/src/components/processing/NetworkToolsDialog");

function mountMapMenuAndDialogs() {
  mockFetch(async (input) => {
    if (String(input).endsWith("/vector/status")) {
      return Response.json({ available: false, message: "" });
    }
    return new Response("not found", { status: 404 });
  });
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  const engine = {
    getRenderSurface: () => ({
      getCanvas: () => canvas,
      unproject: () => ({ lng: 21.43, lat: 41.99 }),
    }),
    getZoom: () => 12,
    fitLayer: () => {},
  };
  const mapControllerRef = { current: engine as never };
  const view = render(
    createElement(
      "div",
      null,
      createElement(MapContextMenu, {
        mapControllerRef,
        mapReadyGeneration: 0,
      }),
      createElement(VectorToolsDialog, { mapControllerRef }),
      createElement(NetworkToolsDialog, { mapControllerRef }),
    ),
  );
  return {
    canvas,
    cleanup: () => {
      view.unmount();
      canvas.remove();
    },
  };
}

async function openQuickAnalysisMenu(canvas: HTMLCanvasElement): Promise<HTMLElement> {
  fireEvent.contextMenu(canvas, { clientX: 100, clientY: 100 });
  const trigger = await screen.findByRole("menuitem", { name: i18n.t("quickAnalysis.menu") });
  await act(async () => trigger.focus());
  fireEvent.keyDown(trigger, { key: "ArrowRight" });
  return screen.findByRole("menu", { name: i18n.t("quickAnalysis.menu") });
}

beforeEach(() => {
  window.localStorage.clear();
  useAppStore.setState({ layers: [], processingHistory: [], primaryRenderer: "maplibre" });
  useAppStore.getState().setVectorToolOpen(null);
  useAppStore.getState().setNetworkToolOpen(null);
  useAppStore.getState().setProcessingRerun(null);
});

describe("Quick analysis custom parameter workflows (#3975)", () => {
  it("Buffer here (custom)… preselects the clicked point and lets the user run with custom distance", async () => {
    const { canvas, cleanup } = mountMapMenuAndDialogs();
    try {
      const menu = await openQuickAnalysisMenu(canvas);
      fireEvent.click(
        await within(menu).findByRole("menuitem", {
          name: i18n.t("quickAnalysis.bufferCustomHere"),
        }),
      );

      const dialog = await screen.findByRole("dialog", { name: "Vector tools" });
      const pointLayer = useAppStore.getState().layers.find((l) => l.name === "Clicked point");
      assert.ok(pointLayer, "Clicked point layer should be added");

      const inputSelect = within(dialog).getByLabelText(/^Input layer/) as HTMLSelectElement;
      await waitFor(() => assert.equal(inputSelect.value, pointLayer.id));

      const distanceInput = within(dialog).getByLabelText(/^Distance/) as HTMLInputElement;
      const unitsSelect = within(dialog).getByLabelText(/^Units/) as HTMLSelectElement;
      fireEvent.change(unitsSelect, { target: { value: "meters" } });
      fireEvent.change(distanceInput, { target: { value: "50" } });
      assert.equal(distanceInput.value, "50");

      fireEvent.click(within(dialog).getByRole("button", { name: "Run" }));

      await waitFor(() => {
        const result = useAppStore
          .getState()
          .layers.find((l) => l.id !== pointLayer.id && l.geojson?.features.length);
        assert.ok(result, "Buffer run should produce a polygon layer");
        assert.equal(result.geojson?.features[0].geometry.type, "Polygon");
      });
    } finally {
      cleanup();
    }
  });

  it("Open in Processing… loads the clicked point and carries it across toolbox tools", async () => {
    const { canvas, cleanup } = mountMapMenuAndDialogs();
    try {
      const menu = await openQuickAnalysisMenu(canvas);
      fireEvent.click(
        await within(menu).findByRole("menuitem", {
          name: i18n.t("quickAnalysis.openInProcessing"),
        }),
      );

      const dialog = await screen.findByRole("dialog", { name: "Vector tools" });
      const pointLayer = useAppStore.getState().layers.find((l) => l.name === "Clicked point");
      assert.ok(pointLayer);

      const bufferInput = within(dialog).getByLabelText(/^Input layer/) as HTMLSelectElement;
      await waitFor(() => assert.equal(bufferInput.value, pointLayer.id));

      // Switch to another tool in the toolbox: the clicked point stays pre-selected.
      fireEvent.click(within(dialog).getByRole("button", { name: "Centroids" }));
      const centroidsInput = within(dialog).getByLabelText(/^Input layer/) as HTMLSelectElement;
      await waitFor(() => assert.equal(centroidsInput.value, pointLayer.id));

      // Closing and reopening normally clears the session seed so normal opens stay blank.
      act(() => useAppStore.getState().setVectorToolOpen(null));
      act(() => useAppStore.getState().setVectorToolOpen("buffer"));
      const reopenedDialog = await screen.findByRole("dialog", { name: "Vector tools" });
      const reopenedInput = within(reopenedDialog).getByLabelText(
        /^Input layer/,
      ) as HTMLSelectElement;
      await waitFor(() => assert.equal(reopenedInput.value, ""));
    } finally {
      cleanup();
    }
  });

  it("Travel time from here (custom)… gates on routing consent then preselects the clicked point in Isochrone", async () => {
    const { canvas, cleanup } = mountMapMenuAndDialogs();
    try {
      const menu = await openQuickAnalysisMenu(canvas);
      fireEvent.click(
        await within(menu).findByRole("menuitem", {
          name: i18n.t("quickAnalysis.travelTimeCustomHere"),
        }),
      );

      // Routing consent dialog appears before opening Network tools when consent is unset.
      const consentDialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(consentDialog).getByRole("button", {
          name: "Continue",
        }),
      );

      const dialog = await screen.findByRole("dialog", { name: "Network analysis" });
      const pointLayer = useAppStore.getState().layers.find((l) => l.name === "Clicked point");
      assert.ok(pointLayer, "Clicked point layer should be added after consent");

      const originSelect = within(dialog).getByLabelText(/^Origin points/) as HTMLSelectElement;
      await waitFor(() => assert.equal(originSelect.value, pointLayer.id));

      // User can switch metric to distance and customize contours.
      const metricSelect = within(dialog).getByLabelText(/^Metric/) as HTMLSelectElement;
      fireEvent.change(metricSelect, { target: { value: "distance" } });
      assert.equal(metricSelect.value, "distance");

      // Closing and reopening Isochrone normally clears the Quick Analysis seed
      // even when the same tool stays selected while the dialog remains mounted.
      act(() => useAppStore.getState().setNetworkToolOpen(null));
      act(() => useAppStore.getState().setNetworkToolOpen("isochrone"));
      const reopened = await screen.findByRole("dialog", { name: "Network analysis" });
      const reopenedOrigin = within(reopened).getByLabelText(/^Origin points/) as HTMLSelectElement;
      await waitFor(() => assert.equal(reopenedOrigin.value, ""));
    } finally {
      cleanup();
    }
  });

  it("clears the Quick Analysis seed on same-tool reopen and does not carry History replays", async () => {
    const { canvas, cleanup } = mountMapMenuAndDialogs();
    try {
      const menu = await openQuickAnalysisMenu(canvas);
      fireEvent.click(
        await within(menu).findByRole("menuitem", {
          name: i18n.t("quickAnalysis.bufferCustomHere"),
        }),
      );

      const dialog = await screen.findByRole("dialog", { name: "Vector tools" });
      const pointLayer = useAppStore.getState().layers.find((l) => l.name === "Clicked point");
      assert.ok(pointLayer);
      const input = within(dialog).getByLabelText(/^Input layer/) as HTMLSelectElement;
      await waitFor(() => assert.equal(input.value, pointLayer.id));

      // Close without switching tools, then reopen Buffer directly from Processing.
      act(() => useAppStore.getState().setVectorToolOpen(null));
      act(() => useAppStore.getState().setVectorToolOpen("buffer"));
      const reopened = await screen.findByRole("dialog", { name: "Vector tools" });
      const reopenedInput = within(reopened).getByLabelText(/^Input layer/) as HTMLSelectElement;
      await waitFor(() => assert.equal(reopenedInput.value, ""));

      // A Processing History replay (carryLayerAcrossTools unset) pre-fills its
      // own tool but must not carry that layer when switching to another tool.
      act(() => {
        useAppStore.getState().setProcessingRerun({
          kind: "vector",
          toolId: "buffer",
          parameters: { layer: pointLayer.id, distance: 2, units: "kilometers" },
          engine: "client",
          autoRun: false,
        });
      });
      await waitFor(() => assert.equal(reopenedInput.value, pointLayer.id));

      fireEvent.click(within(reopened).getByRole("button", { name: "Centroids" }));
      const centroidsInput = within(reopened).getByLabelText(/^Input layer/) as HTMLSelectElement;
      await waitFor(() => assert.equal(centroidsInput.value, ""));
    } finally {
      cleanup();
    }
  });
});
