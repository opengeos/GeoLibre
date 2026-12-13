import { fireEvent, render, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { FeatureCollection } from "geojson";

const { BivariateCartographySection } =
  await import("../apps/geolibre-desktop/src/components/panels/style-panel/BivariateCartographySection");

describe("BivariateCartographySection", () => {
  it("applies bivariate choropleth and preserves newer non-bivariate style on Clear", () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "p1",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
                [0, 0],
              ],
            ],
          },
          properties: { x: 10, y: 100 },
        },
        {
          type: "Feature",
          id: "p2",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [1, 0],
                [2, 0],
                [2, 1],
                [1, 1],
                [1, 0],
              ],
            ],
          },
          properties: { x: 50, y: 200 },
        },
        {
          type: "Feature",
          id: "p3",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [2, 0],
                [3, 0],
                [3, 1],
                [2, 1],
                [2, 0],
              ],
            ],
          },
          properties: { x: 90, y: 500 },
        },
      ],
    };

    const store = useAppStore.getState();
    const id = store.addGeoJsonLayer("Polygons", fc);
    const layer = useAppStore.getState().layers.find((l) => l.id === id)!;

    const { rerender } = render(
      createElement(BivariateCartographySection, {
        layer,
        numericPropertyOptions: ["x", "y"],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: /apply bivariate/i }));
    const styled = useAppStore.getState().layers.find((l) => l.id === id)!;
    assert.ok(styled.metadata.bivariateChoropleth);
    assert.equal(styled.style.vectorStyleMode, "expression");

    // Simulate switching to a different style mode, then clearing stale bivariate metadata
    useAppStore.getState().setLayerStyle(id, { vectorStyleMode: "graduated" });
    const updated = useAppStore.getState().layers.find((l) => l.id === id)!;
    rerender(
      createElement(BivariateCartographySection, {
        layer: updated,
        numericPropertyOptions: ["x", "y"],
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^clear$/i }));

    const afterClear = useAppStore.getState().layers.find((l) => l.id === id)!;
    assert.equal(afterClear.metadata.bivariateChoropleth, undefined);
    assert.equal(afterClear.style.vectorStyleMode, "graduated");
  });
});
