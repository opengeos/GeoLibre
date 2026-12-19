import { i18n, render, screen } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { ViewshedTerrainMetadata } from "../apps/geolibre-desktop/src/components/panels/layer-panel/layer-panel-utils";

const { ViewshedTerrainMetadataSection } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/LayerMetadataDialog");

const COMPLETE_TERRAIN: ViewshedTerrainMetadata = {
  elevationSourceIdentifier: "terrarium",
  elevationSourceUrlTemplate: "https://terrain.example/{z}/{x}/{y}.png",
  terrainZoom: 14,
  terrainTiles: { loaded: 4, requested: 4 },
  samplingResolutionMeters: { x: 10, y: 10 },
};

function terrainTilesValue(): HTMLElement {
  const label = screen.getByText(i18n.t("layers.metadataEdit.terrainTiles"));
  const value = label.nextElementSibling;
  assert.ok(value instanceof HTMLElement, "terrain tile label is followed by its value");
  return value;
}

describe("ViewshedTerrainMetadataSection", () => {
  it("renders complete tile coverage without amber emphasis", () => {
    render(createElement(ViewshedTerrainMetadataSection, { viewshedTerrain: COMPLETE_TERRAIN }));

    const value = terrainTilesValue();
    assert.equal(value.textContent, "4 of 4 loaded");
    assert.equal(value.classList.contains("text-amber-600"), false);
    assert.equal(value.classList.contains("dark:text-amber-400"), false);
  });

  it("renders partial tile coverage with amber emphasis", () => {
    render(
      createElement(ViewshedTerrainMetadataSection, {
        viewshedTerrain: { ...COMPLETE_TERRAIN, terrainTiles: { loaded: 3, requested: 4 } },
      }),
    );

    const value = terrainTilesValue();
    assert.equal(value.textContent, "3 of 4 loaded");
    assert.equal(value.classList.contains("text-amber-600"), true);
    assert.equal(value.classList.contains("dark:text-amber-400"), true);
  });

  it("renders missing tile coverage as not recorded", () => {
    render(
      createElement(ViewshedTerrainMetadataSection, {
        viewshedTerrain: { ...COMPLETE_TERRAIN, terrainTiles: null },
      }),
    );

    const value = terrainTilesValue();
    assert.equal(value.textContent, i18n.t("layers.metadataEdit.notRecorded"));
    assert.equal(value.classList.contains("text-amber-600"), false);
  });

  it("formats tile counts with the active locale", () => {
    render(
      createElement(ViewshedTerrainMetadataSection, {
        viewshedTerrain: { ...COMPLETE_TERRAIN, terrainTiles: { loaded: 1200, requested: 1500 } },
      }),
    );

    const value = terrainTilesValue();
    assert.equal(value.textContent, "1,200 of 1,500 loaded");
    assert.equal(value.classList.contains("text-amber-600"), true);
  });
});
