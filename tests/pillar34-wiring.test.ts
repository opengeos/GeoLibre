import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Feature, Geometry } from "geojson";
import {
  createEmptyProject,
  DEFAULT_LEGEND_CONFIG,
  type CollaborationPresence,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import {
  applyValueByAlphaToFeatures,
  buildBivariateStyleApplication,
  buildOdFlowArcsFromFeatures,
  buildValueByAlphaSummary,
  compileLayerSymbolStackPreset,
  readPersistedBivariate,
} from "../apps/geolibre-desktop/src/components/panels/style-panel/bivariate-helpers";
import { buildAutoLegend, serializeLegend } from "../apps/geolibre-desktop/src/lib/auto-legend";
import {
  extractNumericFields,
  rasterizeFeatureFieldToGrid,
  runClassTransitionAnalysis,
  runContinuousChangeDetection,
} from "../apps/geolibre-desktop/src/lib/change-detection-workflow";
import {
  detectEmbeddingSources,
  runFewShotBinaryWorkflow,
  runMultiClassPrototypeWorkflow,
  runSimilaritySearch,
} from "../apps/geolibre-desktop/src/lib/embedding-analytics-workflow";
import {
  appendCursorTrailPoint,
  computeProjectPeerDiff,
  renderCursorTrail,
  resolvePresenterCameraSync,
} from "../apps/geolibre-desktop/src/lib/collab-presence";

describe("Pillar 3 & 4 wiring", () => {
  it("wires bivariate choropleth, per-feature value-by-alpha, symbol stacks, OD flows, and auto-legend SVG", () => {
    const features: Feature<Geometry>[] = [
      {
        type: "Feature",
        id: "a",
        geometry: { type: "Point", coordinates: [-122, 37] },
        properties: {
          income: 10,
          density: 100,
          oLng: -122,
          oLat: 37,
          dLng: -74,
          dLat: 40,
          vol: 50,
        },
      },
      {
        type: "Feature",
        id: "b",
        geometry: { type: "Point", coordinates: [-120, 38] },
        properties: {
          income: 50,
          density: 200,
          oLng: -120,
          oLat: 38,
          dLng: -87,
          dLat: 41,
          vol: 120,
        },
      },
      {
        type: "Feature",
        id: "c",
        geometry: { type: "Point", coordinates: [-118, 34] },
        properties: {
          income: 90,
          density: 500,
          oLng: -118,
          oLat: 34,
          dLng: -95,
          dLat: 29,
          vol: 300,
        },
      },
    ];

    const app = buildBivariateStyleApplication(features, {
      xField: "income",
      yField: "density",
      gridSize: 3,
      method: "quantile",
      palette: "viridian-gold",
    });
    assert.equal(app.validCount, 3);
    assert.equal(app.stylePatch.vectorStyleMode, "expression");
    assert.match(app.stylePatch.vectorStyleExpression ?? "", /^\["case"/);
    assert.match(app.legendSvg, /<svg/);
    assert.match(app.legendSvg, /income/);
    assert.match(app.legendSvg, /density/);

    const layer = {
      id: "l-biv",
      name: "Demographics",
      type: "geojson",
      visible: true,
      opacity: 1,
      style: app.stylePatch,
      metadata: { bivariateChoropleth: app.metadata },
      source: {},
      geojson: { type: "FeatureCollection", features },
    } as unknown as GeoLibreLayer;

    assert.deepEqual(readPersistedBivariate(layer)?.xField, "income");
    // Inherited Object prototype keys must never pass the palette allowlist
    const poisonedLayer = {
      metadata: {
        bivariateChoropleth: {
          ...app.metadata,
          palette: "constructor",
        },
      },
    } as unknown as GeoLibreLayer;
    assert.equal(readPersistedBivariate(poisonedLayer)?.palette, "stevens-pink-blue");
    const legendEntries = buildAutoLegend([layer], DEFAULT_LEGEND_CONFIG);
    assert.equal(legendEntries.length, 1);
    assert.match(legendEntries[0].bivariateLegendSvg ?? "", /<svg/);
    assert.match(serializeLegend(legendEntries, "Legend"), /bivariateLegendSvg/);

    const vba = buildValueByAlphaSummary(features, "income", "density");
    assert.equal(vba.validCount, 3);
    assert.ok(vba.maxOpacity > vba.minOpacity);

    const perFeatureVba = applyValueByAlphaToFeatures(features, "income", "density");
    assert.equal(perFeatureVba.validCount, 3);
    const op0 = Number(perFeatureVba.geojson.features[0].properties?.["fill-opacity"]);
    const op2 = Number(perFeatureVba.geojson.features[2].properties?.["fill-opacity"]);
    assert.ok(op2 > op0, `Expected feature 2 opacity (${op2}) > feature 0 opacity (${op0})`);
    assert.equal(
      perFeatureVba.geojson.features[0].properties?.["marker-opacity"],
      perFeatureVba.geojson.features[0].properties?.["fill-opacity"],
    );

    const stack = compileLayerSymbolStackPreset("l-biv", "src", "glow-stroke", "#2563eb");
    assert.equal(stack.layers.length, 2);

    const od = buildOdFlowArcsFromFeatures(
      [
        ...features,
        {
          type: "Feature",
          id: "null-island",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { oLng: null, oLat: "", dLng: -74, dLat: 40, vol: 10 },
        },
      ],
      {
        originLng: "oLng",
        originLat: "oLat",
        destLng: "dLng",
        destLat: "dLat",
        weightField: "vol",
      },
    );
    assert.equal(od.features.length, 3);
    assert.equal(od.features[0].geometry.type, "LineString");
    assert.equal(typeof od.features[0].properties?.["stroke-width"], "number");
  });

  it("wires continuous change detection stats, change polygons, class transitions, and polygon-accurate rasterization", () => {
    // Two non-overlapping diagonal triangles sharing the exact same bounding box [0,0,2,2]:
    // Lower-right triangle has value 10, upper-left triangle has value 90.
    // Point-in-polygon rasterization must keep their cells distinct rather than
    // bleeding both values across the shared bounding box.
    const triangles: Feature<Geometry>[] = [
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [2, 0],
              [2, 2],
              [0, 0],
            ],
          ],
        },
        properties: { v: 10 },
      },
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [0, 2],
              [2, 2],
              [0, 0],
            ],
          ],
        },
        properties: { v: 90 },
      },
    ];
    const triGrid = rasterizeFeatureFieldToGrid(triangles, "v", 4, 4, [0, 0, 2, 2], "continuous");
    // Top-left cell (row=0, col=0) is inside upper-left triangle (90),
    // bottom-right cell (row=3, col=3) is inside lower-right triangle (10).
    assert.equal(triGrid[0], 90);
    assert.equal(triGrid[3 * 4 + 3], 10);

    const features: Feature<Geometry>[] = [
      {
        type: "Feature",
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
        properties: { ndvi_before: 0.2, ndvi_after: 0.75, lc_before: 1, lc_after: 2 },
      },
      {
        type: "Feature",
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
        properties: { ndvi_before: 0.8, ndvi_after: 0.1, lc_before: 2, lc_after: 3 },
      },
    ];

    assert.deepEqual(extractNumericFields(features), [
      "lc_after",
      "lc_before",
      "ndvi_after",
      "ndvi_before",
    ]);

    const continuous = runContinuousChangeDetection({
      beforeFeatures: features,
      afterFeatures: features,
      beforeField: "ndvi_before",
      afterField: "ndvi_after",
      gridSize: 16,
      threshold: 0.2,
      minClusterPixels: 1,
    });
    assert.ok(continuous.stats.gainPixels > 0);
    assert.ok(continuous.stats.lossPixels > 0);
    assert.ok(continuous.polygons.features.length >= 2);
    const directions = new Set(continuous.polygons.features.map((f) => f.properties?.direction));
    assert.ok(directions.has("gain"));
    assert.ok(directions.has("loss"));

    const transition = runClassTransitionAnalysis({
      beforeFeatures: features,
      afterFeatures: features,
      beforeField: "lc_before",
      afterField: "lc_after",
      gridSize: 16,
    });
    assert.equal(transition.matrix.percentChanged, 100);
    assert.ok(transition.matrix.transitions.some((t) => t.fromClass === 1 && t.toClass === 2));
    assert.ok(transition.matrix.transitions.some((t) => t.fromClass === 2 && t.toClass === 3));
  });

  it("wires embedding similarity search, few-shot binary, and multi-class prototype workflows", () => {
    const features: Feature<Geometry>[] = [
      {
        type: "Feature",
        id: "forest-1",
        geometry: { type: "Point", coordinates: [-120, 45] },
        properties: { name: "Forest A", emb: [0.95, 0.05, 0.0], landcover: "forest" },
      },
      {
        type: "Feature",
        id: "forest-2",
        geometry: { type: "Point", coordinates: [-120.1, 45.1] },
        properties: { name: "Forest B", emb: [0.92, 0.08, 0.01], landcover: "forest" },
      },
      {
        type: "Feature",
        id: "water-1",
        geometry: { type: "Point", coordinates: [-121, 44] },
        properties: { name: "Lake A", emb: [0.02, 0.98, 0.0], landcover: "water" },
      },
      {
        type: "Feature",
        id: "urban-1",
        geometry: { type: "Point", coordinates: [-122, 43] },
        properties: { name: "City A", emb: [0.01, 0.02, 0.99], landcover: "urban" },
      },
    ];

    const sources = detectEmbeddingSources(features);
    assert.deepEqual(sources.arrayFields, ["emb"]);
    assert.ok(sources.labelFields.includes("landcover"));

    const src = { kind: "array-field" as const, field: "emb" };
    const featuresWithNullGeom: Feature<Geometry | null>[] = [
      ...features,
      {
        type: "Feature",
        id: "null-geom-twin",
        geometry: null,
        properties: { name: "Null Geom Twin", emb: [0.95, 0.05, 0.0], landcover: "forest" },
      },
    ];
    const sim = runSimilaritySearch(featuresWithNullGeom, src, 0, { topK: 2 });
    assert.equal(sim.matches.length, 2);
    assert.equal(sim.matches[0].metadata?.displayLabel, "Forest B");
    assert.equal(sim.outputLayer.features.length, 2);
    assert.equal(sim.outputLayer.features[0].properties?.similarity_rank, 1);
    assert.equal(sim.outputLayer.features[1].properties?.similarity_rank, 2);

    const fewShot = runFewShotBinaryWorkflow(features, src, new Set([0, 1]), new Set([2, 3]));
    assert.equal(fewShot.totalScored, 4);
    assert.equal(fewShot.predictedPositives, 2);
    assert.equal(fewShot.predictedNegatives, 2);

    const multi = runMultiClassPrototypeWorkflow(features, src, "landcover");
    assert.equal(multi.totalScored, 4);
    assert.equal(multi.classCounts.forest, 2);
    assert.equal(multi.classCounts.water, 1);
    assert.equal(multi.classCounts.urban, 1);
    assert.ok(multi.meanConfidence > 0.7);
  });

  it("wires collaboration cursor trails, presenter camera sync, and structured peer diffs", () => {
    let trails = appendCursorTrailPoint({}, "host-1", { lng: -100, lat: 40 }, 1000);
    trails = appendCursorTrailPoint(trails, "host-1", { lng: -99.5, lat: 40.2 }, 1500);
    const rendered = renderCursorTrail(trails, "host-1", 1800, { maxAgeMs: 2200 });
    assert.equal(rendered.length, 2);
    assert.ok(rendered[1].opacity > rendered[0].opacity);

    const presence: Record<string, CollaborationPresence> = {
      "host-1": {
        displayName: "Alice",
        color: "#3b82f6",
        view: { center: [-100, 40], zoom: 6, bearing: 0, pitch: 0 },
      },
    };
    const sync = resolvePresenterCameraSync("host-1", presence, "guest-1");
    assert.equal(sync?.presenterName, "Alice");
    assert.equal(resolvePresenterCameraSync("host-1", presence, "host-1"), null);

    const base = {
      ...createEmptyProject("Shared"),
      layers: [{ id: "l1", name: "Roads", type: "geojson", visible: true, opacity: 1, order: 0 }],
    } as unknown as GeoLibreProject;
    const incoming = {
      ...base,
      basemapStyleUrl: "https://example.com/dark.json",
      layers: [
        { id: "l1", name: "Roads", type: "geojson", visible: true, opacity: 0.4, order: 0 },
        { id: "l2", name: "Parcels", type: "geojson", visible: true, opacity: 1, order: 1 },
      ],
    } as unknown as GeoLibreProject;
    const diff = computeProjectPeerDiff(base, incoming);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.basemapChanged, true);
    assert.equal(diff.layers.length, 2);
  });
});
