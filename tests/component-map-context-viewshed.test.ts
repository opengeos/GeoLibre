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

const LNG = -83.92;
const LAT = 35.96;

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
      unproject: () => ({ lng: LNG, lat: LAT }),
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
    const tiles = requests.flatMap((url) => {
      const match = url.match(/\/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/);
      return match ? [match.slice(1).map(Number)] : [];
    });
    assert.ok(tiles.length > 0, "the viewshed never asked for terrain");
    // The requested tiles cover the clicked point.
    const [z] = tiles[0];
    const latitude = (LAT * Math.PI) / 180;
    const x = Math.floor(((LNG + 180) / 360) * 2 ** z);
    const y = Math.floor(((1 - Math.asinh(Math.tan(latitude)) / Math.PI) / 2) * 2 ** z);
    assert.ok(
      tiles.some((tile) => tile[0] === z && tile[1] === x && tile[2] === y),
      `no request for the tile ${z}/${x}/${y} of the clicked point`,
    );
  } finally {
    view.unmount();
    canvas.remove();
    act(() => clearQuickAnalysisStatus());
  }
});
