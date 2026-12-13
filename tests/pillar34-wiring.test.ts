import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { Feature, Geometry } from "geojson";
import {
  createEmptyProject,
  DEFAULT_LEGEND_CONFIG,
  serializeProject,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import {
  buildBivariateStyleApplication,
  buildOdFlowArcsFromFeatures,
  buildValueByAlphaSummary,
  compileLayerSymbolStackPreset,
  readPersistedBivariate,
} from "../apps/geolibre-desktop/src/components/panels/style-panel/bivariate-helpers";
import { buildAutoLegend } from "../apps/geolibre-desktop/src/lib/auto-legend";
import {
  extractNumericFields,
  runClassTransitionAnalysis,
  runContinuousChangeDetection,
} from "../apps/geolibre-desktop/src/lib/change-detection-workflow";
import {
  detectEmbeddingSources,
  runFewShotBinaryWorkflow,
  runMultiClassPrototypeWorkflow,
  runSimilaritySearch,
} from "../apps/geolibre-desktop/src/lib/embedding-analytics-workflow";
import { computeProjectPeerDiff } from "../apps/geolibre-desktop/src/lib/collab-presence";

const { CollaborationStatusBadge } =
  await import("../apps/geolibre-desktop/src/components/layout/CollaborationStatusBadge");
const { ShareProjectDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/ShareProjectDialog");

describe("Pillar 3 & 4 wiring", () => {
  it("wires bivariate choropleth, value-by-alpha, symbol stacks, OD flows, and auto-legend SVG", () => {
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
    const legendEntries = buildAutoLegend([layer], DEFAULT_LEGEND_CONFIG);
    assert.equal(legendEntries.length, 1);
    assert.match(legendEntries[0].bivariateLegendSvg ?? "", /<svg/);

    const vba = buildValueByAlphaSummary(features, "income", "density");
    assert.equal(vba.validCount, 3);
    assert.ok(vba.maxOpacity > vba.minOpacity);

    const stack = compileLayerSymbolStackPreset("l-biv", "src", "glow-stroke", "#2563eb");
    assert.equal(stack.layers.length, 2);

    const od = buildOdFlowArcsFromFeatures(features, {
      originLng: "oLng",
      originLat: "oLat",
      destLng: "dLng",
      destLat: "dLat",
      weightField: "vol",
    });
    assert.equal(od.features.length, 3);
    assert.equal(od.features[0].geometry.type, "LineString");
  });

  it("wires continuous change detection stats, change polygons, and class transition matrix", () => {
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
    const sim = runSimilaritySearch(features, src, 0, { topK: 2 });
    assert.equal(sim.matches.length, 2);
    assert.equal(sim.matches[0].metadata?.displayLabel, "Forest B");
    assert.equal(sim.outputLayer.features.length, 2);
    assert.equal(sim.outputLayer.features[0].properties?.similarity_rank, 1);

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

  it("renders presenter sync indicator and peer diff drawer inside CollaborationStatusBadge", () => {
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

    act(() => {
      useAppStore.getState().setCollaboration({
        isActive: true,
        connecting: false,
        clientId: "guest-1",
        role: "guest",
        followHost: true,
        participants: [
          {
            clientId: "host-1",
            displayName: "Alice",
            color: "#3b82f6",
            role: "host",
            editOverride: null,
          },
          {
            clientId: "guest-1",
            displayName: "Bob",
            color: "#10b981",
            role: "guest",
            editOverride: null,
          },
        ],
        presence: {
          "host-1": {
            displayName: "Alice",
            color: "#3b82f6",
            view: { center: [-100, 40], zoom: 6, bearing: 0, pitch: 0 },
          },
        },
      });
    });

    let dismissed = false;
    const noop = () => {};
    render(
      createElement(CollaborationStatusBadge, {
        mapControllerRef: { current: null },
        api: {
          enabled: true,
          canEdit: () => true,
          canEditLayer: () => true,
          start: async () => "ABC",
          join: async () => {},
          leave: noop,
          setMode: noop,
          setParticipantMode: noop,
          mintInvite: noop,
          revokeInvite: noop,
          setSessionConfig: noop,
          setLayerLocks: noop,
          kickParticipant: noop,
          blockParticipant: noop,
          setFollowHost: noop,
          sendChat: () => true,
          sendCommentMutation: () => true,
          lastPeerDiff: diff,
          clearPeerDiff: () => {
            dismissed = true;
          },
        },
      }),
    );

    // Expand the collaboration status badge
    fireEvent.click(screen.getByRole("button"));
    assert.match(screen.getByTestId("collab-following-presenter").textContent ?? "", /Alice/);
    const diffEl = screen.getByTestId("collab-peer-diff");
    assert.match(diffEl.textContent ?? "", /Roads/);
    assert.match(diffEl.textContent ?? "", /Parcels/);
    assert.match(diffEl.textContent ?? "", /Basemap/);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    assert.equal(dismissed, true);
  });

  it("exposes the Publish App tab inside ShareProjectDialog even without a share token and renders live HTML preview", async () => {
    render(
      createElement(ShareProjectDialog, {
        open: true,
        onOpenChange: () => {},
        currentTitle: "Wildfire Dashboard",
        getProject: async (title: string) => ({
          content: serializeProject(createEmptyProject(title)),
          filename: "wildfire-dashboard.geolibre.json",
        }),
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Publish App" }));
    assert.ok(screen.getByTestId("publish-app-tab"));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    await waitFor(() => {
      const iframe = document.querySelector("iframe[title='Published app preview']");
      assert.ok(iframe, "Expected sandboxed preview iframe");
      assert.match(iframe.getAttribute("srcdoc") ?? "", /geolibre-map-svg/);
    });
  });
});
