import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  featureCollectionToGeoArrow,
  registerVectorDataset,
  type GeoArrowBatch,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  briefingRadiusForViewport,
  buildAreaBriefing,
  extractWorkflowDraftFromAssistantTools,
  radiusToBounds,
} from "../apps/geolibre-desktop/src/lib/spatial-briefing";

describe("spatial-briefing", () => {
  it("builds an Explain This Area briefing with numeric summaries in previewCards and promptMarkdown", () => {
    const bounds = radiusToBounds([-122.4, 37.78], 1000);
    assert.ok(bounds[0] < -122.4 && bounds[2] > -122.4);
    assert.ok(bounds[1] < 37.78 && bounds[3] > 37.78);

    const layers: GeoLibreLayer[] = [
      {
        id: "quakes",
        name: "Earthquakes",
        type: "geojson",
        visible: true,
        opacity: 1,
        order: 0,
        geojson: {
          type: "FeatureCollection",
          features: [
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-122.401, 37.781] },
              properties: { mag: 3.5, place: "Downtown SF" },
            },
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-122.399, 37.779] },
              properties: { mag: 4.5, place: "SoMa" },
            },
            {
              type: "Feature",
              geometry: { type: "Point", coordinates: [-73.9, 40.7] },
              properties: { mag: 5.0, place: "NYC" },
            },
          ],
        },
      } as unknown as GeoLibreLayer,
      {
        id: "hidden",
        name: "Hidden Layer",
        type: "geojson",
        visible: false,
        opacity: 1,
        order: 1,
        geojson: { type: "FeatureCollection", features: [] },
      } as unknown as GeoLibreLayer,
    ];

    const briefing = buildAreaBriefing([-122.4, 37.78], 1500, layers);
    assert.equal(briefing.totalIntersectingFeatures, 2);
    assert.equal(briefing.layers.length, 1);
    assert.deepEqual(briefing.layers[0].numericSummaries[0], {
      field: "mag",
      min: 3.5,
      max: 4.5,
      mean: 4.0,
      sum: 8.0,
      count: 2,
    });
    assert.equal(briefing.previewCards.length, 3);
    assert.equal(briefing.previewCards[0].kind, "kpi-row");
    assert.equal(briefing.previewCards[1].kind, "feature-table");
    const numericCard = briefing.previewCards[2];
    assert.equal(numericCard.kind, "feature-table");
    assert.equal(numericCard.title, "Numeric Summaries");
    assert.deepEqual(numericCard.columns, ["Layer", "Field", "Count", "Min", "Mean", "Max", "Sum"]);
    assert.deepEqual(numericCard.rows, [["Earthquakes", "mag", "2", "3.5", "4", "4.5", "8"]]);
    assert.match(briefing.promptMarkdown, /Earthquakes.*2 of 3/);
    assert.match(briefing.promptMarkdown, /mag: count=2, min=3\.5, mean=4, max=4\.5, sum=8/);

    // Scientific-notation values keep their exponent intact, and localized labels apply to previewCards
    const tinyBriefing = buildAreaBriefing(
      [-122.4, 37.78],
      1500,
      [
        {
          id: "trace",
          name: "Trace",
          type: "geojson",
          visible: true,
          opacity: 1,
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [-122.4, 37.78] },
                properties: { conc: 1e-10 },
              },
            ],
          },
        } as unknown as GeoLibreLayer,
      ],
      {
        labels: {
          numericSummaries: "Résumés numériques",
          columnLayer: "Couche",
        },
      },
    );
    const localizedNumericCard = tinyBriefing.previewCards[2];
    assert.equal(localizedNumericCard.kind, "feature-table");
    assert.equal(localizedNumericCard.title, "Résumés numériques");
    assert.equal(localizedNumericCard.columns[0], "Couche");
    assert.equal(localizedNumericCard.rows[0][3], "1e-10");
    assert.match(tinyBriefing.promptMarkdown, /conc: count=1, min=1e-10/);
  });

  it("scans GeoArrow coordinate & columnar attribute buffers directly without GeoJSON materialization", () => {
    const polygonBatch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-122.405, 37.775],
                  [-122.395, 37.775],
                  [-122.395, 37.785],
                  [-122.405, 37.785],
                  [-122.405, 37.775],
                ],
              ],
            },
            properties: { parcel: "A", value: 100 },
          },
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-122.402, 37.778],
                  [-122.398, 37.778],
                  [-122.398, 37.782],
                  [-122.402, 37.782],
                  [-122.402, 37.778],
                ],
              ],
            },
            properties: { parcel: "B", value: 300 },
          },
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [-74.0, 40.7],
                  [-73.99, 40.7],
                  [-73.99, 40.71],
                  [-74.0, 40.71],
                  [-74.0, 40.7],
                ],
              ],
            },
            properties: { parcel: "C", value: 9999 },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(polygonBatch);
    assert.ok(polygonBatch.columns);

    const datasetId = registerVectorDataset(polygonBatch);

    // Also verify MultiPolygon & LineString direct buffer scanning
    const lineBatch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [-122.401, 37.779],
                [-122.399, 37.781],
              ],
            },
            properties: { name: "Market St", speed: 25 },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(lineBatch);

    // Ensure no GeoJSON is materialized on either layer
    const layers: GeoLibreLayer[] = [
      {
        id: "parcels",
        name: "Parcels",
        type: "geojson",
        visible: true,
        opacity: 1,
        datasetId,
      } as unknown as GeoLibreLayer,
      {
        id: "roads",
        name: "Roads",
        type: "geojson",
        visible: true,
        opacity: 1,
        geoarrow: lineBatch as GeoArrowBatch,
      } as unknown as GeoLibreLayer,
    ];

    const briefing = buildAreaBriefing([-122.4, 37.78], 1500, layers);
    assert.equal(briefing.totalIntersectingFeatures, 3);
    const parcelSummary = briefing.layers.find((l) => l.layerId === "parcels");
    assert.ok(parcelSummary);
    assert.equal(parcelSummary.intersectingCount, 2);
    assert.equal(parcelSummary.totalCount, 3);
    assert.deepEqual(parcelSummary.numericSummaries, [
      { field: "value", min: 100, max: 300, mean: 200, sum: 400, count: 2 },
    ]);
    assert.equal(parcelSummary.sampleProperties.length, 2);
    assert.equal(parcelSummary.sampleProperties[0].parcel, "A");

    const roadSummary = briefing.layers.find((l) => l.layerId === "roads");
    assert.ok(roadSummary);
    assert.equal(roadSummary.intersectingCount, 1);
    assert.deepEqual(roadSummary.numericSummaries, [
      { field: "speed", min: 25, max: 25, mean: 25, sum: 25, count: 1 },
    ]);
  });

  it("preserves polar latitude bounds and antimeridian GeoArrow seam matches", () => {
    const [, south, , north] = radiusToBounds([0, 89.95], 250);
    assert.ok(south <= 89.95 && 89.95 <= north);
    assert.ok(south >= -90 && north <= 90);

    const seamBatch = featureCollectionToGeoArrow(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [179, 0] },
            properties: { n: 1 },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [180, 0] },
            properties: { n: 2 },
          },
        ],
      },
      { columnar: true },
    );
    assert.ok(seamBatch);
    const seamLayer = {
      id: "seam",
      name: "Seam Points",
      type: "geojson",
      visible: true,
      opacity: 1,
      geoarrow: seamBatch as GeoArrowBatch,
    } as unknown as GeoLibreLayer;

    const briefing = buildAreaBriefing([-179.99775422206253, 0], 250, [seamLayer]);
    assert.equal(briefing.totalIntersectingFeatures, 1);
    assert.equal(briefing.layers[0].intersectingCount, 1);

    // Identifier-like numeric columns (id, fid, objectid, *_id) are excluded from numeric summaries
    const idLayer = {
      id: "ids",
      name: "IDs",
      type: "geojson",
      visible: true,
      opacity: 1,
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-122.4, 37.78] },
            properties: { id: 101, parcel_id: 9001, area_m2: 250 },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [-122.4005, 37.7805] },
            properties: { id: 102, parcel_id: 9002, area_m2: 350 },
          },
        ],
      },
    } as unknown as GeoLibreLayer;
    const idBriefing = buildAreaBriefing([-122.4, 37.78], 500, [idLayer]);
    assert.deepEqual(
      idBriefing.layers[0].numericSummaries.map((s) => s.field),
      ["area_m2"],
    );
  });

  it("derives clamped briefing radii from viewport bounds or zoom", () => {
    assert.equal(briefingRadiusForViewport(null), 1500);
    const cityRadius = briefingRadiusForViewport([-122.5, 37.7, -122.3, 37.85]);
    assert.ok(cityRadius >= 250 && cityRadius <= 50_000);
    const zoomRadius = briefingRadiusForViewport(null, 14);
    assert.ok(zoomRadius >= 250 && zoomRadius <= 50_000);
  });

  it("extracts a Model Builder workflow and numeric AppParameters from AI tool calls", () => {
    const draft = extractWorkflowDraftFromAssistantTools(
      [
        { toolName: "buffer", args: { layerId: "roads", distance: 250 } },
        { toolName: "buffer", args: { layerId: "rivers", distance: 0.15 } },
        { toolName: "clip", args: { inputLayer: "step_1", maskLayer: "parks" } },
      ],
      { name: "Road Proximity" },
    );

    assert.equal(draft.model.name, "Road Proximity");
    assert.equal(draft.model.steps.length, 3);
    assert.equal(draft.parameters.length, 2);
    assert.equal(draft.parameters[0].id, "buffer_distance");
    assert.equal(draft.parameters[1].id, "buffer_distance_2");
    assert.equal(draft.parameters[1].type === "number" && draft.parameters[1].step, 0.01);
    assert.equal(draft.parameterBindings.length, 2);
    assert.equal(draft.model.steps[0].parameters.distance, 250);
    assert.equal(draft.parameterBindings[0].parameterId, "buffer_distance");
  });
});
