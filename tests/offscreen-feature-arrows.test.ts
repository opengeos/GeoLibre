import { act, fireEvent, screen, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { render } from "@testing-library/react";
import {
  createEmptyProject,
  DEFAULT_PROJECT_PREFERENCES,
  parseProject,
  serializeProject,
} from "@geolibre/core";
import type { MapEngine, MapExtent, MapRenderSurface } from "@geolibre/map";
import type { Feature } from "geojson";

const {
  cardinalDirectionForAngle,
  clampRayToViewportEdge,
  collectLayerRelationFields,
  collectTargetFeatures,
  computeOffscreenIndicators,
  featureRepresentativeLocation,
  isBehindGlobeHorizon,
  nearestWrappedLongitude,
  selectActiveOffscreenLayer,
} = await import("../apps/geolibre-desktop/src/lib/offscreen-indicators");
const { normalizePreferences } =
  await import("../apps/geolibre-desktop/src/components/layout/settings/settings-draft");
const { OffscreenFeatureArrows } =
  await import("../apps/geolibre-desktop/src/components/map/OffscreenFeatureArrows");

function pointFeature(
  id: string,
  lng: number,
  lat: number,
  properties: Record<string, unknown> = {},
): Feature {
  return {
    type: "Feature",
    id,
    properties,
    geometry: { type: "Point", coordinates: [lng, lat] },
  };
}

function polygonFeature(
  id: string,
  west: number,
  south: number,
  east: number,
  north: number,
  properties: Record<string, unknown> = {},
): Feature {
  return {
    type: "Feature",
    id,
    properties,
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [west, south],
          [east, south],
          [east, north],
          [west, north],
          [west, south],
        ],
      ],
    },
  };
}

/** Simple linear equirectangular projector centered on `center` for deterministic unit tests. */
function linearProjector(
  center: [number, number],
  viewport: { width: number; height: number },
  pxPerDeg = 50,
): (lngLat: [number, number]) => { x: number; y: number } {
  return ([lng, lat]) => ({
    x: viewport.width / 2 + (lng - center[0]) * pxPerDeg,
    y: viewport.height / 2 - (lat - center[1]) * pxPerDeg,
  });
}

describe("offscreen-indicators pure math", () => {
  it("clamps rays cleanly onto all 4 viewport edges with accurate angles", () => {
    const viewport = { width: 800, height: 600 };
    const pad = 28;

    const east = clampRayToViewportEdge(100, 0, viewport, pad);
    assert.ok(east);
    assert.equal(east.edge, "right");
    assert.equal(east.x, 800 - pad);
    assert.equal(east.y, 300);
    assert.equal(east.angleDeg, 0);

    const west = clampRayToViewportEdge(-100, 0, viewport, pad);
    assert.ok(west);
    assert.equal(west.edge, "left");
    assert.equal(west.x, pad);
    assert.equal(west.y, 300);
    assert.equal(Math.abs(west.angleDeg), 180);

    const north = clampRayToViewportEdge(0, -100, viewport, pad);
    assert.ok(north);
    assert.equal(north.edge, "top");
    assert.equal(north.x, 400);
    assert.equal(north.y, pad);
    assert.equal(north.angleDeg, -90);

    const south = clampRayToViewportEdge(0, 100, viewport, pad);
    assert.ok(south);
    assert.equal(south.edge, "bottom");
    assert.equal(south.x, 400);
    assert.equal(south.y, 600 - pad);
    assert.equal(south.angleDeg, 90);

    // 45-degree northeast ray on a landscape 800x600 viewport hits the top edge first.
    const ne = clampRayToViewportEdge(400, -400, viewport, 20);
    assert.ok(ne);
    assert.equal(ne.edge, "top");
    assert.equal(ne.y, 20);
    assert.equal(ne.x, 680);
    assert.equal(Math.round(ne.angleDeg), -45);

    // Invalid / zero inputs return null.
    assert.equal(clampRayToViewportEdge(0, 0, viewport, pad), null);
    assert.equal(clampRayToViewportEdge(Number.NaN, 1, viewport, pad), null);
    assert.equal(clampRayToViewportEdge(1, 0, { width: 0, height: 600 }, pad), null);
  });

  it("maps angles to 8 cardinal directions", () => {
    assert.equal(cardinalDirectionForAngle(0), "e");
    assert.equal(cardinalDirectionForAngle(45), "se");
    assert.equal(cardinalDirectionForAngle(90), "s");
    assert.equal(cardinalDirectionForAngle(135), "sw");
    assert.equal(cardinalDirectionForAngle(180), "w");
    assert.equal(cardinalDirectionForAngle(-180), "w");
    assert.equal(cardinalDirectionForAngle(-135), "nw");
    assert.equal(cardinalDirectionForAngle(-90), "n");
    assert.equal(cardinalDirectionForAngle(-45), "ne");
  });

  it("excludes on-screen points and large polygons intersecting the viewport", () => {
    const viewport = { width: 800, height: 600 };
    const center: [number, number] = [0, 0];
    const features = [
      pointFeature("on-screen", 1, 1),
      pointFeature("off-east", 20, 0),
      // Polygon spanning across the viewport (covers [-10, -10] to [10, 10])
      polygonFeature("huge-poly", -10, -10, 10, 10),
      // Off-screen polygon far to the north
      polygonFeature("off-north-poly", -1, 12, 1, 14),
    ];

    const targets = collectTargetFeatures(features, [
      "on-screen",
      "off-east",
      "huge-poly",
      "off-north-poly",
    ]);
    const indicators = computeOffscreenIndicators(targets, {
      viewport,
      viewCenter: center,
      project: linearProjector(center, viewport),
    });

    assert.equal(indicators.length, 2);
    const byEdge = new Map(indicators.map((item) => [item.edge, item]));
    assert.deepEqual(byEdge.get("right")?.featureIds, ["off-east"]);
    assert.deepEqual(byEdge.get("top")?.featureIds, ["off-north-poly"]);
  });

  it("clusters nearby edge indicators, combines counts and bboxes, and wraps across the west seam", () => {
    const viewport = { width: 800, height: 600 };
    const center: [number, number] = [0, 0];
    const features = [
      // Three nearby points off to the east
      pointFeature("e1", 20, 0.1),
      pointFeature("e2", 22, 0.2),
      pointFeature("e3", 25, -0.1),
      // Two points straddling the -180/+180 angle seam due west
      pointFeature("w1", -20, 0.1),
      pointFeature("w2", -20, -0.1),
      // One distant point due south
      pointFeature("s1", 0, -20),
    ];

    const targets = collectTargetFeatures(
      features,
      features.map((f) => String(f.id)),
    );
    const indicators = computeOffscreenIndicators(targets, {
      viewport,
      viewCenter: center,
      project: linearProjector(center, viewport),
      clusterRadiusPx: 48,
    });

    assert.equal(indicators.length, 3);
    const byEdge = new Map(indicators.map((item) => [item.edge, item]));

    const eastCluster = byEdge.get("right");
    assert.ok(eastCluster);
    assert.equal(eastCluster.count, 3);
    assert.equal(eastCluster.selectedCount, 3);
    assert.equal(eastCluster.relatedCount, 0);
    assert.deepEqual(eastCluster.featureIds, ["e1", "e2", "e3"]);
    assert.deepEqual(eastCluster.bbox, [20, -0.1, 25, 0.2]);

    const westCluster = byEdge.get("left");
    assert.ok(westCluster);
    assert.equal(westCluster.count, 2);
    assert.deepEqual(westCluster.featureIds, ["w1", "w2"]);

    const southCluster = byEdge.get("bottom");
    assert.ok(southCluster);
    assert.equal(southCluster.count, 1);
    assert.deepEqual(southCluster.featureIds, ["s1"]);
  });

  it("matches related features by relationField without including blank values", () => {
    const features = [
      pointFeature("p1", 0, 0, { owner: "Alice", parcel: 1 }),
      pointFeature("p2", 20, 0, { owner: "Alice", parcel: 2 }),
      pointFeature("p3", -20, 0, { owner: "Bob", parcel: 3 }),
      pointFeature("p4", 0, 20, { owner: "   ", parcel: 4 }),
      pointFeature("p5", 0, -20, { parcel: 5 }),
    ];

    // Without relationField, only selected features are returned.
    const selectedOnly = collectTargetFeatures(features, ["p1"]);
    assert.deepEqual(
      selectedOnly.map((t) => [t.id, t.kind]),
      [["p1", "selected"]],
    );

    // With relationField="owner", Alice's other parcel is included as "related".
    const withRelated = collectTargetFeatures(features, ["p1"], { relationField: "owner" });
    assert.deepEqual(
      withRelated.map((t) => [t.id, t.kind]),
      [
        ["p1", "selected"],
        ["p2", "related"],
      ],
    );

    // Selecting a feature with a blank owner does not match other blank owners.
    const blankMatch = collectTargetFeatures(features, ["p4"], { relationField: "owner" });
    assert.deepEqual(
      blankMatch.map((t) => [t.id, t.kind]),
      [["p4", "selected"]],
    );

    assert.deepEqual(collectLayerRelationFields(features), ["owner", "parcel"]);
  });

  it("handles antimeridian wrapping, globe horizon occlusion, and non-finite projections", () => {
    const viewport = { width: 800, height: 600 };

    // 1. Antimeridian: center at +175, feature at -175 is 10 degrees EAST (+185), not west.
    assert.equal(nearestWrappedLongitude(-175, 175), 185);
    const antiTarget = collectTargetFeatures([pointFeature("fiji", -175, 0)], ["fiji"]);
    const antiIndicators = computeOffscreenIndicators(antiTarget, {
      viewport,
      viewCenter: [175, 0],
      project: linearProjector([175, 0], viewport),
    });
    assert.equal(antiIndicators.length, 1);
    assert.equal(antiIndicators[0].edge, "right");
    assert.equal(Math.round(antiIndicators[0].angleDeg), 0);

    // 2. Globe far-side occlusion: point behind the Earth should still show an arrow
    //    even if the projector back-projects it into the center of the viewport.
    assert.equal(isBehindGlobeHorizon([0, 0], [170, 0]), true);
    assert.equal(isBehindGlobeHorizon([0, 0], [10, 0]), false);
    const farTarget = collectTargetFeatures([pointFeature("far", 140, 0)], ["far"]);
    const globeIndicators = computeOffscreenIndicators(farTarget, {
      viewport,
      viewCenter: [0, 0],
      isGlobe: true,
      // Malicious back-projection inside viewport must be ignored for far-side points.
      project: () => ({ x: 400, y: 300 }),
    });
    assert.equal(globeIndicators.length, 1);
    assert.equal(globeIndicators[0].edge, "right");

    // 3. Non-finite or throwing projector falls back to spherical azimuth when viewCenter is given.
    const nanIndicators = computeOffscreenIndicators(
      collectTargetFeatures([pointFeature("north", 0, 45)], ["north"]),
      {
        viewport,
        viewCenter: [0, 0],
        project: () => ({ x: Number.NaN, y: Number.POSITIVE_INFINITY }),
      },
    );
    assert.equal(nanIndicators.length, 1);
    assert.equal(nanIndicators[0].edge, "top");

    const throwWithoutCenter = computeOffscreenIndicators(
      collectTargetFeatures([pointFeature("north", 0, 45)], ["north"]),
      {
        viewport,
        project: () => {
          throw new Error("projection unavailable");
        },
      },
    );
    assert.deepEqual(throwWithoutCenter, []);

    // Null or non-finite feature geometry returns null cleanly.
    assert.equal(
      featureRepresentativeLocation({
        type: "Feature",
        properties: {},
        geometry: null as unknown as Feature["geometry"],
      }),
      null,
    );
  });

  it("confirms geometry visibility rather than suppressing off-screen diagonal lines whose bbox overlaps", () => {
    // Square 100x100 viewport covering [-45, -50] to [55, 50] at 1 px/deg.
    // Offset center [5, 0] so the donut's bbox center [0, 0] projects left of viewport center.
    const viewport = { width: 100, height: 100 };
    const center: [number, number] = [5, 0];
    const project = linearProjector(center, viewport, 1);

    const diagonalOffscreen: Feature = {
      type: "Feature",
      id: "diag-off",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [40, 80],
          [80, 40],
        ],
      },
    };
    const crossingLine: Feature = {
      type: "Feature",
      id: "line-on",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [40, 80],
          [40, -80],
        ],
      },
    };
    // Donut polygon whose outer ring encloses the viewport, while the viewport lies entirely inside its hole.
    const donutHoleCoversViewport: Feature = {
      type: "Feature",
      id: "donut-hole",
      properties: {},
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-80, -80],
            [80, -80],
            [80, 80],
            [-80, 80],
            [-80, -80],
          ],
          [
            [-60, -60],
            [60, -60],
            [60, 60],
            [-60, 60],
            [-60, -60],
          ],
        ],
      },
    };

    const targets = collectTargetFeatures(
      [diagonalOffscreen, crossingLine, donutHoleCoversViewport],
      ["diag-off", "line-on", "donut-hole"],
    );
    const indicators = computeOffscreenIndicators(targets, {
      viewport,
      viewCenter: center,
      project,
    });

    // Crossing line is suppressed; off-screen diagonal line and donut whose hole contains the viewport keep arrows.
    const ids = indicators.flatMap((ind) => ind.featureIds);
    assert.ok(ids.includes("diag-off"), "off-screen diagonal line should keep its indicator");
    assert.ok(!ids.includes("line-on"), "crossing line should be suppressed");
    assert.ok(ids.includes("donut-hole"), "viewport inside a hole should not count as visible");
  });

  it("checks geometry visibility on globe far-side centers and when bbox corners fail to project", () => {
    const viewport = { width: 800, height: 600 };
    const center: [number, number] = [0, 0];
    const baseProject = linearProjector(center, viewport, 50);

    // 1. Globe mode: bbox center is at lng 93 (strictly behind the 90-degree horizon),
    //    while the first endpoint [7, 0] projects inside the viewport at x = 750.
    const transHemisphereLine: Feature = {
      type: "Feature",
      id: "globe-line",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [7, 0],
          [179, 0],
        ],
      },
    };
    const globeIndicators = computeOffscreenIndicators(
      collectTargetFeatures([transHemisphereLine], ["globe-line"]),
      {
        viewport,
        viewCenter: center,
        isGlobe: true,
        project: baseProject,
      },
    );
    assert.equal(globeIndicators.length, 0);

    // 2. Failed bbox-corner projection (e.g. north pole past Mercator limits) defers to geometry check.
    const polarLine: Feature = {
      type: "Feature",
      id: "polar-line",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [0, 89],
        ],
      },
    };
    const polarIndicators = computeOffscreenIndicators(
      collectTargetFeatures([polarLine], ["polar-line"]),
      {
        viewport,
        viewCenter: center,
        project: ([lng, lat]) => (lat > 85 ? null : baseProject([lng, lat])),
      },
    );
    assert.equal(polarIndicators.length, 0);

    // 3. GeometryCollection whose MultiPoint consumes the entire vertex budget before a Point member
    //    does not throw and treats the exhausted check conservatively.
    const denseOffscreenPositions: Array<[number, number]> = Array.from({ length: 2000 }, () => [
      20, 0,
    ]);
    const collectionFeature: Feature = {
      type: "Feature",
      id: "dense-collection",
      properties: {},
      geometry: {
        type: "GeometryCollection",
        geometries: [
          { type: "MultiPoint", coordinates: denseOffscreenPositions },
          { type: "Point", coordinates: [-20, 0] },
        ],
      },
    };
    const collectionIndicators = computeOffscreenIndicators(
      collectTargetFeatures([collectionFeature], ["dense-collection"]),
      {
        viewport,
        viewCenter: center,
        project: baseProject,
      },
    );
    assert.equal(collectionIndicators.length, 0);
  });

  it("caps related features via maxRelatedFeatures and shares the active layer selector", () => {
    const features: Feature[] = [pointFeature("sel", 0, 0, { group: "A" })];
    for (let i = 0; i < 20; i++) {
      features.push(pointFeature(`rel-${i}`, 20 + i * 0.1, 0, { group: "A" }));
    }
    const capped = collectTargetFeatures(features, ["sel"], {
      relationField: "group",
      maxRelatedFeatures: 5,
    });
    assert.equal(capped.length, 6);
    assert.equal(capped.filter((t) => t.kind === "selected").length, 1);
    assert.equal(capped.filter((t) => t.kind === "related").length, 5);

    const visibleLayer = { id: "a", visible: true };
    const hiddenLayer = { id: "b", visible: false };
    assert.equal(
      selectActiveOffscreenLayer({ selectedLayerId: "a", layers: [visibleLayer, hiddenLayer] })?.id,
      "a",
    );
    assert.equal(
      selectActiveOffscreenLayer({ selectedLayerId: "b", layers: [visibleLayer, hiddenLayer] }),
      null,
    );
    assert.equal(
      selectActiveOffscreenLayer({ selectedLayerId: null, layers: [visibleLayer, hiddenLayer] }),
      null,
    );
  });

  it("computes geographic compassDirection independently of rotated screen bearing", () => {
    const viewport = { width: 800, height: 600 };
    // Map rotated 90 degrees clockwise (east is up, north is to the left).
    const bearingDeg = 90;
    const rotatedProject = ([lng, lat]: [number, number]) => ({
      // At bearing 90: +lat maps to -x (left), +lng maps to -y (up).
      x: viewport.width / 2 - lat * 50,
      y: viewport.height / 2 - lng * 50,
    });
    const targets = collectTargetFeatures([pointFeature("north-pt", 0, 20)], ["north-pt"]);
    const indicators = computeOffscreenIndicators(targets, {
      viewport,
      viewCenter: [0, 0],
      bearingDeg,
      project: rotatedProject,
    });

    assert.equal(indicators.length, 1);
    assert.equal(indicators[0].edge, "left");
    assert.equal(Math.abs(Math.round(indicators[0].angleDeg)), 180);
    assert.equal(indicators[0].compassDirection, "n");
  });
});

describe("offscreenFeatureArrows preference defaults and normalization", () => {
  it("defaults off, round-trips through project serialization, and normalizes legacy files", () => {
    assert.equal(DEFAULT_PROJECT_PREFERENCES.map.offscreenFeatureArrows, false);

    const base = createEmptyProject("Offscreen Arrows");
    assert.equal(base.preferences.map.offscreenFeatureArrows, false);
    assert.equal(base.preferences.map.offscreenFeatureRelationField, undefined);

    const enabled = {
      ...base,
      preferences: {
        ...base.preferences,
        map: {
          ...base.preferences.map,
          offscreenFeatureArrows: true,
          offscreenFeatureRelationField: "  owner_id  ",
        },
      },
    };
    const parsed = parseProject(serializeProject(enabled));
    assert.equal(parsed.preferences.map.offscreenFeatureArrows, true);
    assert.equal(parsed.preferences.map.offscreenFeatureRelationField, "owner_id");

    // Legacy projects without the fields default off with no relation field.
    const legacy = structuredClone(base) as unknown as {
      preferences: { map: Record<string, unknown> };
    };
    delete legacy.preferences.map.offscreenFeatureArrows;
    delete legacy.preferences.map.offscreenFeatureRelationField;
    const parsedLegacy = parseProject(JSON.stringify(legacy));
    assert.equal(parsedLegacy.preferences.map.offscreenFeatureArrows, false);
    assert.equal(parsedLegacy.preferences.map.offscreenFeatureRelationField, undefined);

    // Settings draft normalizer trims/drops whitespace-only relation fields.
    const draftNormalized = normalizePreferences({
      ...base.preferences,
      map: {
        ...base.preferences.map,
        offscreenFeatureArrows: true,
        offscreenFeatureRelationField: "   ",
      },
    });
    assert.equal(draftNormalized.map.offscreenFeatureArrows, true);
    assert.equal(draftNormalized.map.offscreenFeatureRelationField, undefined);
  });
});

describe("OffscreenFeatureArrows component", () => {
  function createMockEngine(initialCenter: [number, number] = [0, 0]) {
    let center: [number, number] = initialCenter;
    const moveListeners = new Set<() => void>();
    const idleListeners = new Set<() => void>();
    const fitBoundsCalls: MapExtent[] = [];

    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 600, configurable: true });
    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "clientWidth", { value: 800, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 600, configurable: true });

    const surface: MapRenderSurface = {
      getCanvas: () => canvas,
      getContainer: () => container,
      getBearing: () => 0,
      project: (lngLat) => linearProjector(center, { width: 800, height: 600 })(lngLat),
      unproject: () => null,
      redraw: () => {},
    };

    const engine = {
      getRenderSurface: () => surface,
      readView: () => ({ center, zoom: 6, pitch: 0, bearing: 0 }),
      readProjection: () => "mercator" as const,
      onCameraMove: (listener: () => void) => {
        moveListeners.add(listener);
        return () => moveListeners.delete(listener);
      },
      onCameraIdle: (listener: () => void) => {
        idleListeners.add(listener);
        return () => idleListeners.delete(listener);
      },
      fitBounds: (bounds: MapExtent) => {
        fitBoundsCalls.push(bounds);
      },
    } as unknown as MapEngine;

    return {
      engine,
      fitBoundsCalls,
      getListenerCount: () => moveListeners.size + idleListeners.size,
      panTo: (next: [number, number]) => {
        center = next;
        for (const listener of moveListeners) listener();
        for (const listener of idleListeners) listener();
      },
    };
  }

  function seedParcelLayer() {
    const store = useAppStore.getState();
    store.addGeoJsonLayer("Parcels", {
      type: "FeatureCollection",
      features: [
        pointFeature("p1", 0, 0, { owner: "Alice" }),
        pointFeature("p2", 20, 0, { owner: "Alice" }),
        pointFeature("p3", 21, 0.1, { owner: "Bob" }),
        pointFeature("p4", -20, 0, { owner: "Alice" }),
      ],
    });
    const layer = useAppStore.getState().layers[0];
    assert.ok(layer);
    return layer.id;
  }

  it("renders nothing and attaches no listeners when disabled or with no selection", () => {
    const mock = createMockEngine([0, 0]);
    const mapControllerRef = { current: mock.engine };
    const layerId = seedParcelLayer();
    useAppStore.getState().selectLayer(layerId);
    useAppStore.getState().selectFeatures(["p2"]);

    // Off by default -> renders nothing and attaches zero listeners.
    render(createElement(OffscreenFeatureArrows, { mapControllerRef, mapReadyGeneration: 1 }));
    assert.equal(screen.queryByTestId("offscreen-feature-arrows"), null);
    assert.equal(mock.getListenerCount(), 0);

    // Enable setting, but clear selection -> still zero listeners and nothing rendered.
    act(() => {
      const store = useAppStore.getState();
      store.selectFeatures([]);
      store.setPreferences({
        ...store.preferences,
        map: { ...store.preferences.map, offscreenFeatureArrows: true },
      });
    });
    assert.equal(screen.queryByTestId("offscreen-feature-arrows"), null);
    assert.equal(mock.getListenerCount(), 0);
  });

  it("renders edge indicators with counts, updates on pan, and fits bounds on click", () => {
    const mock = createMockEngine([0, 0]);
    const mapControllerRef = { current: mock.engine };
    const layerId = seedParcelLayer();

    const store = useAppStore.getState();
    store.selectLayer(layerId);
    store.selectFeatures(["p1", "p2", "p3"]);
    store.setPreferences({
      ...store.preferences,
      map: { ...store.preferences.map, offscreenFeatureArrows: true },
    });

    render(createElement(OffscreenFeatureArrows, { mapControllerRef, mapReadyGeneration: 1 }));

    // p1 is on-screen; p2 and p3 cluster on the right edge with count 2.
    assert.ok(mock.getListenerCount() > 0);
    const buttons = screen.getAllByRole("button");
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].getAttribute("data-edge"), "right");
    assert.equal(buttons[0].getAttribute("data-count"), "2");
    assert.equal(buttons[0].textContent?.trim(), "2");

    // Clicking the pill fits the combined bounding box of p2 and p3.
    fireEvent.click(buttons[0]);
    assert.equal(mock.fitBoundsCalls.length, 1);
    assert.deepEqual(mock.fitBoundsCalls[0], [20, 0, 21, 0.1]);

    // Panning over to [20, 0] brings p2 & p3 on-screen and moves p1 off to the left.
    act(() => {
      mock.panTo([20, 0]);
    });
    const afterPan = screen.getAllByRole("button");
    assert.equal(afterPan.length, 1);
    assert.equal(afterPan[0].getAttribute("data-edge"), "left");
    assert.equal(afterPan[0].getAttribute("data-count"), "1");

    // Turning the setting off removes the overlay and detaches all listeners.
    act(() => {
      const current = useAppStore.getState();
      current.setPreferences({
        ...current.preferences,
        map: { ...current.preferences.map, offscreenFeatureArrows: false },
      });
    });
    assert.equal(screen.queryByTestId("offscreen-feature-arrows"), null);
    assert.equal(mock.getListenerCount(), 0);
  });

  it("shows related off-screen features when a relation field is configured", () => {
    const mock = createMockEngine([0, 0]);
    const mapControllerRef = { current: mock.engine };
    const layerId = seedParcelLayer();

    const store = useAppStore.getState();
    store.selectLayer(layerId);
    // Select only on-screen p1 (owner: Alice). Off-screen p2 (east) and p4 (west) share owner Alice.
    store.selectFeatures(["p1"]);
    store.setPreferences({
      ...store.preferences,
      map: {
        ...store.preferences.map,
        offscreenFeatureArrows: true,
        offscreenFeatureRelationField: "owner",
      },
    });

    render(createElement(OffscreenFeatureArrows, { mapControllerRef, mapReadyGeneration: 1 }));

    const buttons = screen.getAllByRole("button");
    assert.equal(buttons.length, 2);
    const edges = buttons.map((button) => button.getAttribute("data-edge")).sort();
    assert.deepEqual(edges, ["left", "right"]);
    for (const button of buttons) {
      assert.equal(button.getAttribute("data-related-only"), "true");
      assert.equal(button.getAttribute("data-count"), "1");
    }
  });

  it("updates click bounds when a selected feature moves along the same ray", () => {
    const mock = createMockEngine([0, 0]);
    const mapControllerRef = { current: mock.engine };
    const layerId = seedParcelLayer();

    const store = useAppStore.getState();
    store.selectLayer(layerId);
    store.selectFeatures(["p2"]);
    store.setPreferences({
      ...store.preferences,
      map: { ...store.preferences.map, offscreenFeatureArrows: true },
    });

    render(createElement(OffscreenFeatureArrows, { mapControllerRef, mapReadyGeneration: 1 }));

    const initialBtn = screen.getByRole("button");
    fireEvent.click(initialBtn);
    assert.deepEqual(mock.fitBoundsCalls[0], [20, 0, 20, 0]);

    // Move p2 farther east along the exact same ray (same id, edge, x, y, and angle).
    act(() => {
      useAppStore.getState().updateLayer(layerId, {
        geojson: {
          type: "FeatureCollection",
          features: [pointFeature("p2", 45, 0, { owner: "Alice" })],
        },
      });
    });

    const updatedBtn = screen.getByRole("button");
    fireEvent.click(updatedBtn);
    assert.deepEqual(mock.fitBoundsCalls[1], [45, 0, 45, 0]);
  });
});
