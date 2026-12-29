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
import { it } from "node:test";
import { createElement } from "react";

const { MapContextMenu } =
  await import("../apps/geolibre-desktop/src/components/layout/MapContextMenu");
const { clearQuickAnalysisStatus, getQuickAnalysisStatus } =
  await import("../apps/geolibre-desktop/src/lib/quick-analysis");

it("loads and runs the viewshed tool from the clicked map coordinate", async () => {
  // No terrain is served, so the run reaches the elevation request and then
  // reports that it has no result.
  const requests: string[] = [];
  mockFetch(async (input) => {
    requests.push(String(input instanceof Request ? input.url : input));
    return new Response(null, { status: 404 });
  });
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  const engine = {
    getRenderSurface: () => ({
      getCanvas: () => canvas,
      unproject: () => ({ lng: -83.92, lat: 35.96 }),
    }),
    getZoom: () => 12,
    hasCustomTerrainSource: () => false,
  };
  useAppStore.setState({ primaryRenderer: "maplibre" });
  const view = render(
    createElement(MapContextMenu, {
      mapControllerRef: { current: engine as never },
      mapReadyGeneration: 0,
    }),
  );
  try {
    fireEvent.contextMenu(canvas, { clientX: 100, clientY: 100 });
    const trigger = await screen.findByRole("menuitem", { name: i18n.t("quickAnalysis.menu") });
    await act(async () => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    const menu = await screen.findByRole("menu", { name: i18n.t("quickAnalysis.menu") });
    fireEvent.click((await within(menu).findAllByRole("menuitem", { name: /^Viewshed from/ }))[0]);
    assert.equal(getQuickAnalysisStatus().phase, "running");
    await waitFor(() => assert.equal(getQuickAnalysisStatus().phase, "error"));
    assert.ok(requests.length > 0, "the viewshed never asked for terrain");
  } finally {
    view.unmount();
    canvas.remove();
    act(() => clearQuickAnalysisStatus());
  }
});
