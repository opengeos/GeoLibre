import { act, fireEvent, i18n, render, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { geojsonLayer } from "./helpers/layer-fixtures";

const { NetcdfCubeWindow } =
  await import("../apps/geolibre-desktop/src/components/layout/NetcdfCubeWindow");
const { getNetcdfCubeState, openNetcdfCubeSetup, resumeNetcdfCube, startNetcdfCube } =
  await import("../apps/geolibre-desktop/src/lib/netcdf-cube-store");

it("opens when a read starts, says when the layer has no cube, and closes", async () => {
  useAppStore.setState({ layers: [geojsonLayer({ id: "scene", name: "Scene" })] });
  render(createElement(NetcdfCubeWindow, { mapControllerRef: { current: null } }));
  act(() => openNetcdfCubeSetup("scene"));
  assert.equal(screen.queryByTestId("netcdf-cube-window"), null);

  act(() => startNetcdfCube(getNetcdfCubeState().settings));
  assert.ok(screen.getByText("Scene"));
  assert.ok(await screen.findByText(i18n.t("netcdfCube.errorNoCube")));

  // A trip to the settings and back keeps the window.
  fireEvent.click(screen.getByRole("button", { name: i18n.t("netcdfCube.settings") }));
  assert.equal(getNetcdfCubeState().phase, "setup");
  act(() => resumeNetcdfCube());
  assert.ok(screen.getByTestId("netcdf-cube-window"));

  fireEvent.click(screen.getByRole("button", { name: i18n.t("netcdfCube.close") }));
  assert.equal(getNetcdfCubeState().layerId, null);
  assert.equal(screen.queryByTestId("netcdf-cube-window"), null);
});
