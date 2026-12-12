import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeLayoutSnapGuides, resolvePrintLayoutTokens } from "@geolibre/core";

describe("print-layout-tokens", () => {
  it("resolves built-in atlas, scale, CRS, extent, and safe feature attribute tokens", () => {
    const output = resolvePrintLayoutTokens(
      "{{@project_title}} | {{@atlas_pagename}} ({{@atlas_pagenumber}}/{{@atlas_totalpages}}) | {{@map_scale}} | {{@crs}} | {{@attr.county}} | {{@unknown}}",
      {
        projectTitle: "Watershed Atlas",
        atlasPageName: "Upper Basin",
        atlasPageNumber: 3,
        atlasTotalPages: 12,
        mapScaleDenominator: 25000,
        crsCode: "EPSG:3857",
        atlasFeatureAttributes: { county: "Knox" },
      },
    );

    assert.equal(
      output,
      "Watershed Atlas | Upper Basin (3/12) | 1:25,000 | EPSG:3857 | Knox | {{@unknown}}",
    );

    // Prototype properties must never resolve via @attr.*
    assert.equal(
      resolvePrintLayoutTokens("{{@attr.toString}}", { atlasFeatureAttributes: {} }),
      "",
    );
    // Missing scale produces empty string rather than inventing 1:1; sub-1 denominators stay positive
    assert.equal(resolvePrintLayoutTokens("{{@map_scale}}", {}), "");
    assert.equal(
      resolvePrintLayoutTokens("{{@map_scale}}", { mapScaleDenominator: 0.25 }),
      "1:0.25",
    );
  });

  it("computes page-center, sibling-edge, and grid snap guides in millimetres", () => {
    const result = computeLayoutSnapGuides(
      { id: "legend", x: 211.5, y: 19.2, width: 40, height: 30 },
      [{ id: "map", x: 10, y: 20, width: 180, height: 120 }],
      { pageWidthMm: 297, pageHeightMm: 210, marginMm: 10, gridMm: 5, toleranceMm: 3 },
    );

    // y = 19.2 snaps to sibling "map" top edge y = 20
    assert.equal(result.y, 20);
    // x = 211.5 snaps to 5 mm grid line at 210
    assert.equal(result.x, 210);
    assert.equal(result.guides.length, 2);
    assert.equal(result.guides.find((g) => g.orientation === "horizontal")?.targetId, "map");
    assert.equal(result.guides.find((g) => g.orientation === "vertical")?.source, "grid");
  });
});
