import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";

const { NetcdfSymbologySection } =
  await import("../apps/geolibre-desktop/src/components/panels/NetcdfSymbologySection");
const { registerNetcdfLayer } =
  await import("../apps/geolibre-desktop/src/lib/netcdf-layer-registry");

describe("NetcdfSymbologySection", () => {
  for (const [kind, recorded, mercatorRows, north] of [
    ["on the default map", { mercatorRows: true }, true, 85.0511287798066],
    ["saved before its rows were recorded", {}, true, 85.0511287798066],
    ["added to a map in another CRS", { mercatorRows: false }, false, 90],
  ] as const) {
    it(`re-bakes a layer ${kind} with its rows spaced for that map`, async (t) => {
      // happy-dom has no 2-D canvas, which the layer's image is encoded with.
      t.mock.method(HTMLCanvasElement.prototype, "getContext", () => ({ putImageData() {} }));
      const id = useAppStore
        .getState()
        .addImageOverlayLayer(
          "sst",
          { url: "data:image/png;base64,AAAA", coordinates: [] },
          { sourceKind: "netcdf-image", metadata: recorded },
        );
      registerNetcdfLayer(id, {
        variable: "sst",
        grid: {
          ny: 2,
          nx: 2,
          values: new Float32Array([1, 2, 3, 4]),
          lat: new Float32Array([45, -45]),
          lon: new Float32Array([-90, 90]),
          dataClim: [1, 4],
        },
      });
      const layer = () => useAppStore.getState().layers.find((item) => item.id === id)!;
      render(createElement(NetcdfSymbologySection, { layer: layer() }));
      fireEvent.click(screen.getByLabelText("Reverse colormap"));
      await waitFor(() => assert.ok(layer().metadata.netcdfSymbology));
      assert.equal(layer().metadata.mercatorRows, mercatorRows);
      assert.deepEqual((layer().source.coordinates as number[][])[0], [-180, north]);
    });
  }
});
