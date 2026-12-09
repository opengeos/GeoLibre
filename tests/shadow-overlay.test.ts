import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LayerSpecification } from "maplibre-gl";
import {
  pickOverlayGraphics,
  pickOverlayGraphicsInScreenBox,
  shadowOverlayGraphics,
  type OverlayStyle,
} from "../packages/map/src/shadow-overlay";

const square = {
  type: "Polygon" as const,
  coordinates: [
    [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
      [0, 0],
    ],
  ],
};

function style(layers: LayerSpecification[]): OverlayStyle {
  return {
    sources: {
      cells: {
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: [
            { type: "Feature", id: 1, properties: { res: 5, name: "a" }, geometry: square },
            {
              type: "Feature",
              id: 2,
              properties: { res: 9, name: "b" },
              geometry: { type: "Point", coordinates: [5, 5] },
            },
          ],
        },
      },
      remote: { type: "geojson", data: "https://example.com/cells.geojson" },
    },
    layers,
  };
}

const never = () => false;

describe("ArcGIS shadow overlay", () => {
  it("carries a label's anchor and em offset as text-symbol placement", () => {
    const [label] = shadowOverlayGraphics(
      style([
        {
          id: "edge",
          type: "symbol",
          source: "cells",
          layout: {
            "text-field": ["get", "name"],
            "text-size": 10,
            "text-anchor": "bottom-left",
            "text-offset": [0.5, -0.5],
          },
        },
      ]),
      4,
      never,
    );
    assert.equal(label.symbol.horizontalAlignment, "left");
    assert.equal(label.symbol.verticalAlignment, "bottom");
    // Ems times the text size; MapLibre's y runs down, the SDK's yoffset up.
    assert.equal(label.symbol.xoffset, 5);
    assert.equal(label.symbol.yoffset, 5);
  });

  it("draws fill, line, circle and text with per-feature paint", () => {
    const graphics = shadowOverlayGraphics(
      style([
        {
          id: "fill",
          type: "fill",
          source: "cells",
          paint: {
            "fill-color": ["case", [">", ["get", "res"], 6], "#ff0000", "#0000ff"],
            "fill-opacity": 0.5,
          },
        },
        {
          id: "line",
          type: "line",
          source: "cells",
          paint: { "line-color": "#00ff00", "line-width": 3, "line-dasharray": [2, 2] },
        },
        { id: "dots", type: "circle", source: "cells", paint: { "circle-radius": 4 } },
        {
          id: "labels",
          type: "symbol",
          source: "cells",
          layout: { "text-field": ["get", "name"], "text-size": 11 },
        },
      ]),
      4,
      never,
    );
    const byLayer = (id: string) => graphics.filter((graphic) => graphic.layerId === id);
    assert.deepEqual(byLayer("fill")[0].symbol, {
      type: "simple-fill",
      color: [0, 0, 255, 0.5],
      outline: { color: [0, 0, 0, 0], width: 0 },
    });
    assert.equal(byLayer("fill").length, 1, "a fill draws polygons only");
    const [line] = byLayer("line");
    assert.equal(line.geometry.type, "MultiLineString", "a line layer strokes the polygon rings");
    assert.equal(line.featureGeometry.type, "Polygon");
    assert.equal(line.symbol.width, "3px");
    assert.equal(line.symbol.style, "dash");
    assert.equal(byLayer("dots").length, 1, "a circle draws points only");
    assert.equal(byLayer("dots")[0].symbol.size, "8px");
    const labels = byLayer("labels");
    assert.deepEqual(
      labels.map((label) => [label.symbol.text, label.geometry]),
      [
        ["a", { type: "Point", coordinates: [1, 1] }],
        ["b", { type: "Point", coordinates: [5, 5] }],
      ],
      "a polygon is labelled at its centroid",
    );
    assert.equal((labels[0].symbol.font as { size: string }).size, "11px");
  });

  it("honours filters, visibility, zoom ranges and mirrored layers", () => {
    const layers: LayerSpecification[] = [
      { id: "filtered", type: "fill", source: "cells", filter: ["==", ["get", "res"], 9] },
      { id: "hidden", type: "fill", source: "cells", layout: { visibility: "none" } },
      { id: "zoomed", type: "fill", source: "cells", minzoom: 6 },
      { id: "mirrored", type: "fill", source: "cells" },
      { id: "remote", type: "fill", source: "remote" },
    ];
    const graphics = shadowOverlayGraphics(style(layers), 4, (id) => id === "mirrored");
    assert.deepEqual(graphics, []);
    assert.equal(
      shadowOverlayGraphics(style([layers[2]]), 6, never).length,
      1,
      "drawn once the zoom reaches the range",
    );
  });

  it("evaluates zoom expressions at the view's zoom", () => {
    const layer: LayerSpecification = {
      id: "line",
      type: "line",
      source: "cells",
      paint: { "line-width": ["interpolate", ["linear"], ["zoom"], 0, 1, 10, 11] },
    };
    assert.equal(shadowOverlayGraphics(style([layer]), 5, never)[0].symbol.width, "6px");
  });

  it("picks the topmost graphic of a layer and reports the feature's own geometry", () => {
    const graphics = shadowOverlayGraphics(
      style([{ id: "line", type: "line", source: "cells" }]),
      4,
      never,
    );
    const hits = pickOverlayGraphics(graphics, [2, 1], "line", 0.01);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].featureId, "1");
    assert.equal(hits[0].geometry?.type, "Polygon");
    assert.deepEqual(pickOverlayGraphics(graphics, [1, 1], "line", 0.01), [], "inside is a miss");
    assert.deepEqual(pickOverlayGraphics(graphics, [2, 1], "other", 0.01), []);
  });

  it("uses exact segment and polygon intersection for screen-box queries", () => {
    const box = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    const identity = ([x, y]: [number, number]) => ({ x, y });
    const geomStyle: OverlayStyle = {
      sources: {
        s: {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: [
              // Line whose bbox overlaps [0,0]-[10,10] but misses the box.
              {
                type: "Feature",
                id: "miss-line",
                properties: {},
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-10, 5],
                    [5, 20],
                  ],
                },
              },
              // Line that actually crosses the box with both endpoints outside.
              {
                type: "Feature",
                id: "hit-line",
                properties: {},
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [-5, 5],
                    [15, 5],
                  ],
                },
              },
              // Strip polygon that crosses the box without containing its center or having a vertex inside.
              {
                type: "Feature",
                id: "strip-poly",
                properties: {},
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [-10, -1],
                      [20, -1],
                      [20, 1],
                      [-10, 1],
                      [-10, -1],
                    ],
                  ],
                },
              },
            ],
          },
        },
      },
      layers: [
        {
          id: "lines",
          type: "line",
          source: "s",
          filter: ["==", ["geometry-type"], "LineString"],
          paint: { "line-color": "#f00", "line-width": 0 },
        },
        { id: "fills", type: "fill", source: "s", paint: { "fill-color": "#0f0" } },
      ],
    };
    const graphics = shadowOverlayGraphics(geomStyle, 4, never);
    const lineHits = pickOverlayGraphicsInScreenBox(graphics, identity, box, [5, 5], "lines");
    assert.deepEqual(
      lineHits.map((h) => h.featureId),
      ["hit-line"],
    );
    const fillHits = pickOverlayGraphicsInScreenBox(graphics, identity, box, [5, 5], "fills");
    assert.deepEqual(
      fillHits.map((h) => h.featureId),
      ["strip-poly"],
    );
  });

  it("does not invent a closing segment across unprojected polygon vertices in screen-box queries", () => {
    const box = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    // Ring starts/ends at hidden vertex [100, 100]; visible vertices go (-10, 5) -> (5, 30) -> (20, 5).
    // Connecting the last projected vertex (20, 5) back to (-10, 5) would falsely cross [0, 0]-[10, 10].
    const polyStyle: OverlayStyle = {
      sources: {
        s: {
          type: "geojson",
          data: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                id: "behind-horizon-poly",
                properties: {},
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [100, 100],
                      [-10, 5],
                      [5, 30],
                      [20, 5],
                      [100, 100],
                    ],
                  ],
                },
              },
            ],
          },
        },
      },
      layers: [{ id: "fills", type: "fill", source: "s", paint: { "fill-color": "#0f0" } }],
    };
    const project = ([x, y]: [number, number]) =>
      x === 100 && y === 100 ? { x: -1e6, y: -1e6 } : { x, y };
    const graphics = shadowOverlayGraphics(polyStyle, 4, never);
    assert.deepEqual(pickOverlayGraphicsInScreenBox(graphics, project, box, null, "fills"), []);
  });
});
