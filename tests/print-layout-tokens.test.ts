import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeLayoutSnapGuides,
  createDefaultPrintLayout,
  resolvePrintLayoutTokens,
} from "@geolibre/core";
import {
  extractCaptureExtentWgs84,
  resolveLayoutOptionTokens,
  snapArrangeDragBox,
  stripDynamicLayoutTokens,
} from "../apps/geolibre-desktop/src/lib/print-layout-token-helpers";
import { stripAtlasTokens } from "../apps/geolibre-desktop/src/lib/print-atlas";
import { WEB_MERCATOR } from "../apps/geolibre-desktop/src/lib/geopdf";
import type {
  LayoutElementBoxes,
  LayoutOptions,
} from "../apps/geolibre-desktop/src/lib/print-layout";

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

    // Friendly dot/short aliases also resolve while unknown tokens stay verbatim
    assert.equal(
      resolvePrintLayoutTokens(
        "{{project.name}} · {{map.scale}} · {{date}} · {{crs}} · {{unknown.token}}",
        {
          projectTitle: "Demo Project",
          mapScaleDenominator: 50000,
          currentDate: "2026-04-01",
          crsCode: "EPSG:4326",
        },
      ),
      "Demo Project · 1:50,000 · 2026-04-01 · EPSG:4326 · {{unknown.token}}",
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

  it("resolves dynamic and atlas tokens across Print Layout option text fields", () => {
    const baseOptions = {
      title: "{{@project_title}} - {atlas.name}",
      subtitle: "Scale {{@map_scale}} ({{map.extent}})",
      footerText: "Printed {{date}} | {{@crs}} | {{@attr.region}}",
      dateText: "{{@current_date}}",
      author: "GIS Team ({{project.name}})",
      projectNumber: "P-{{@atlas_pagenumber}}/{{@atlas_totalpages}}",
      crs: "EPSG:3857",
      revision: "Rev {{@attr.rev}}",
    } as LayoutOptions;

    const resolved = resolveLayoutOptionTokens(baseOptions, {
      projectName: "River Basin",
      mapScaleDenominator: 10000,
      extentWgs84: [-84.1, 35.9, -83.8, 36.1],
      currentDate: "2026-05-10",
      atlasTokenCtx: {
        name: "Sheet A",
        pageNumber: 2,
        total: 8,
        properties: { region: "East", rev: "03" },
      },
    });

    assert.equal(resolved.title, "River Basin - Sheet A");
    assert.equal(resolved.subtitle, "Scale 1:10,000 (-84.1000, 35.9000, -83.8000, 36.1000)");
    assert.equal(resolved.footerText, "Printed 2026-05-10 | EPSG:3857 | East");
    assert.equal(resolved.dateText, "2026-05-10");
    assert.equal(resolved.author, "GIS Team (River Basin)");
    assert.equal(resolved.projectNumber, "P-2/8");
    assert.equal(resolved.revision, "Rev 03");
    assert.equal(stripDynamicLayoutTokens("Atlas {{@atlas_pagename}} {{date}}"), "Atlas");
    assert.equal(stripAtlasTokens(stripDynamicLayoutTokens("{{atlas.name}}")), "");

    // Double-brace atlas aliases must not be partially consumed by legacy {atlas.*} matching,
    // and blank info-block CRS should fall back to the capture's georef EPSG (e.g. EPSG:3857).
    const doubleBraceResolved = resolveLayoutOptionTokens(
      {
        title: "{{atlas.name}} (#{{atlas.pagenumber}}) | {atlas.name}",
        subtitle: "{{@crs}}",
        footerText: "",
        crs: "",
        mapGeoref: { transform: [0, 1, 0, 0, 0, -1] as const, projection: WEB_MERCATOR },
      } as unknown as LayoutOptions,
      {
        atlasTokenCtx: { name: "Sheet A", pageNumber: 2, total: 5, properties: {} },
      },
    );
    assert.equal(doubleBraceResolved.title, "Sheet A (#2) | Sheet A");
    assert.equal(doubleBraceResolved.subtitle, "EPSG:3857");
  });

  it("accepts the same attribute field names as the legacy {atlas.attr:FIELD} token", () => {
    const properties = {
      "Name of site": "Mill Pond",
      Straße: "Hauptweg",
      名称: "湖",
      "Area (km²)": 12,
    };
    const atlasTokenCtx = { name: "Sheet A", pageNumber: 1, total: 2, properties };
    const resolveTitle = (title: string, withAtlas = true): string =>
      resolveLayoutOptionTokens({ title, subtitle: "", footerText: "" } as LayoutOptions, {
        atlasTokenCtx: withAtlas ? atlasTokenCtx : null,
      }).title;

    for (const [field, value] of Object.entries(properties)) {
      const expected = String(value);
      assert.equal(resolveTitle(`{atlas.attr:${field}}`), expected);
      for (const token of [`{{@attr.${field}}}`, `{{attr.${field}}}`]) {
        assert.equal(resolveTitle(token), expected, token);
        assert.equal(
          resolvePrintLayoutTokens(token, { atlasFeatureAttributes: properties }),
          expected,
          token,
        );
        assert.equal(stripDynamicLayoutTokens(`Atlas ${token}`), "Atlas", token);
        // Without atlas attributes the token stays as written, like any other field.
        assert.equal(resolveTitle(token, false), token);
      }
    }

    // Spaces around the name are ignored, as in the legacy form.
    assert.equal(resolveTitle("{{@attr. Name of site }}"), "Mill Pond");
    assert.equal(resolveTitle("[{{@attr.no such field}}]"), "[]");
    assert.equal(resolveTitle("[{{@attr. toString }}]"), "[]");
    assert.equal(
      resolveTitle("{{@attr.Straße}}, {{@attr.名称}} {{@crs}}"),
      "Hauptweg, 湖 EPSG:4326",
    );
    // Only attribute tokens take the wider set of characters.
    assert.equal(resolveTitle("{{not a token}}"), "{{not a token}}");
    assert.equal(stripDynamicLayoutTokens("{{not a token}}"), "{{not a token}}");
    assert.equal(resolveTitle("{{ATTR.name}}"), "{{ATTR.name}}");
  });

  it("fills the date tokens with the local day rather than the UTC one", (t) => {
    // No caller passes currentDate, so every printed layout takes this path.
    // Node re-reads TZ when it is assigned, so the day is checked in New York
    // whatever zone the suite runs in.
    const previousTz = process.env.TZ;
    t.after(() => {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    });
    process.env.TZ = "America/New_York";
    // 8:30 p.m. on 13 December in New York is already 14 December in UTC.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T01:30:00Z") });

    assert.equal(
      resolvePrintLayoutTokens("{{@current_date}} | {{date}}", {}),
      "2026-12-13 | 2026-12-13",
    );
    const resolved = resolveLayoutOptionTokens(
      { title: "Printed {{date}}", subtitle: "", footerText: "" } as LayoutOptions,
      {},
    );
    assert.equal(resolved.title, "Printed 2026-12-13");
  });

  it("extracts WGS84 capture extent from custom extent, atlas bounds, or lngLatGrid", () => {
    assert.deepEqual(
      extractCaptureExtentWgs84({
        captureMode: "extent",
        extentBbox: [-10, 20, -5, 25],
        captured: null,
      }),
      [-10, 20, -5, 25],
    );

    const gridExtent = extractCaptureExtentWgs84({
      captureMode: "viewport",
      extentBbox: null,
      captured: {
        width: 100,
        height: 100,
        georef: null,
        lngLatGrid: {
          cols: 1,
          rows: 1,
          width: 100,
          height: 100,
          lngs: [-122.5, -122.3, -122.5, -122.3],
          lats: [37.8, 37.8, 37.7, 37.7],
        },
      },
    });
    assert.ok(gridExtent);
    const expectedGridExtent = [-122.5, 37.7, -122.3, 37.8];
    for (let i = 0; i < 4; i++) {
      assert.ok(Math.abs(gridExtent[i] - expectedGridExtent[i]) < 1e-9);
    }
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

  it("snaps Print Layout arrange drags against siblings and bypasses when disabled", () => {
    const layout = createDefaultPrintLayout(); // A4 landscape: 297 x 210 mm
    const boxes = {
      map: { box: { x: 100, y: 200, w: 400, h: 300 } },
      legend: { box: { x: 600, y: 210, w: 150, h: 110 } },
    };
    // Moving legend up by 8 page-px places its top at y = 202 (within 3 mm of map top y = 200)
    const snapped = snapArrangeDragBox({
      id: "legend",
      boxes,
      pageW: 1000,
      pageH: 707,
      dxPage: 0,
      dyPage: -8,
      layout,
      snapEnabled: true,
    });
    assert.ok(Math.abs(snapped.dyPage - -10) < 1e-6);
    assert.ok(snapped.guides.some((g) => g.orientation === "horizontal" && g.targetId === "map"));

    const unsnapped = snapArrangeDragBox({
      id: "legend",
      boxes,
      pageW: 1000,
      pageH: 707,
      dxPage: 0,
      dyPage: -8,
      layout,
      snapEnabled: false,
    });
    assert.equal(unsnapped.dyPage, -8);
    assert.equal(unsnapped.guides.length, 0);

    // Dragging the map frame ignores map-dependent furniture (legend) as a snap target
    const mapDrag = snapArrangeDragBox({
      id: "map",
      boxes: {
        map: { box: { x: 100, y: 200, w: 400, h: 300 } },
        legend: { box: { x: 104, y: 200, w: 120, h: 80 } },
      },
      pageW: 1000,
      pageH: 707,
      dxPage: 2,
      dyPage: 0,
      layout,
      snapEnabled: true,
    });
    assert.equal(
      mapDrag.guides.some((g) => g.targetId === "legend"),
      false,
    );

    // Clamping a wide map frame against x=0 drops center guides no longer met after clamping
    const clampedDrag = snapArrangeDragBox({
      id: "map",
      boxes: {
        map: { box: { x: 100, y: 100, w: 800, h: 400 } },
      },
      pageW: 1000,
      pageH: 707,
      dxPage: -400,
      dyPage: 0,
      layout,
      snapEnabled: true,
    });
    assert.equal(
      clampedDrag.guides.some((g) => g.orientation === "vertical" && g.source === "page-center"),
      false,
    );

    // Narrow saved frames (w = 0.02 < MIN_FRAME_SIZE 0.05) normalize to 0.05 before snapping/guides
    const narrowBoxes: LayoutElementBoxes = {
      inset: { box: { x: 480, y: 100, w: 20, h: 100 } },
    };
    const narrowDrag = snapArrangeDragBox({
      id: "inset",
      boxes: narrowBoxes,
      pageW: 1000,
      pageH: 707,
      dxPage: -5, // x = 475, normalized w = 50 => center = 500 (page center)
      dyPage: 0,
      layout,
      snapEnabled: true,
    });
    assert.equal(
      narrowDrag.guides.some((g) => g.orientation === "vertical" && g.source === "page-center"),
      true,
    );

    // Oversized scaled furniture whose snapped offset would exceed movedOffset's [-1, 1]
    // limit drops guides that do not match the clamped applied position.
    const scaledFooterBoxes: LayoutElementBoxes = {
      footer: {
        box: { x: 35.35, y: 650, w: 3717.2, h: 40 },
        natural: { x: 35.35, y: 650, w: 929.3, h: 10 },
        anchor: { x: 35.35, y: 650 },
      },
    };
    const clampedFurniture = snapArrangeDragBox({
      id: "footer",
      boxes: scaledFooterBoxes,
      pageW: 1000,
      pageH: 707,
      dxPage: -1393.95,
      dyPage: 0,
      layout: { ...layout, elementOffsets: { footer: { dx: 0, dy: 0, scale: 4 } } },
      snapEnabled: true,
    });
    assert.equal(
      clampedFurniture.guides.some(
        (g) => g.orientation === "vertical" && g.source === "page-center",
      ),
      false,
    );
  });
});
