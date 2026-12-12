import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreLayer } from "@geolibre/core";
import {
  buildAreaBriefing,
  extractWorkflowDraftFromAssistantTools,
  radiusToBounds,
} from "../apps/geolibre-desktop/src/lib/spatial-briefing";

describe("spatial-briefing", () => {
  it("builds an Explain This Area briefing with nearby feature stats and preview cards", () => {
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
    assert.equal(briefing.layers[0].numericSummaries[0].field, "mag");
    assert.equal(briefing.layers[0].numericSummaries[0].mean, 4.0);
    assert.equal(briefing.previewCards.length, 2);
    assert.equal(briefing.previewCards[0].kind, "kpi-row");
    assert.equal(briefing.previewCards[1].kind, "feature-table");
    assert.match(briefing.promptMarkdown, /Earthquakes.*2 of 3/);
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
