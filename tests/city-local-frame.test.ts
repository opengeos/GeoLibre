import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as core from "@deck.gl/core";
import type { Feature, FeatureCollection, Polygon } from "geojson";
import {
  buildElevation3dLayers,
  identifyElevation3dObject,
} from "../packages/plugins/src/plugins/deckgl-viz/elevation";
import {
  LOCAL_FRAME_MAX_METERS,
  localFaces,
} from "../packages/plugins/src/plugins/deckgl-viz/local-frame";

/**
 * Small faces of the railway scene (a model 12 m across, in Berlin), in
 * longitude, latitude and height. deck.gl, given them as they are, finds no
 * triangles in the first.
 */
const FACES: number[][][] = [
  [
    [13.03250171785329, 52.33142135316287, 25.32],
    [13.032500433780687, 52.33141865061274, 25.32],
    [13.032500866620621, 52.33141919200785, 25.32],
  ],
  [
    [13.034410445503939, 52.33009987392095, 25.32],
    [13.034410885554502, 52.33009987612654, 25.32],
    [13.034410434703846, 52.33010068269496, 25.32],
    [13.03440956180278, 52.330100139101084, 25.32],
  ],
];

/** A closed ring of copies of the points, so that no test changes another's. */
const polygon = (points: number[][]): Polygon => {
  const ring = points.map((point) => [...point]);
  return { type: "Polygon", coordinates: [[...ring, [...ring[0]]]] };
};

/** A collection of one polygon feature per face. */
const collection = (faces: number[][][] = FACES): FeatureCollection => ({
  type: "FeatureCollection",
  features: faces.map((points, index) => ({
    type: "Feature",
    properties: { index },
    geometry: polygon(points),
  })),
});

describe("localFaces", () => {
  it("measures positions in meters from the middle of the layer, keeping heights", () => {
    const faces = collection([
      [
        [4, 52, 3],
        [4.001, 52, 3],
        [4.001, 52.001, 5],
      ],
    ]);
    const local = localFaces(faces, core);
    assert.ok(local);
    assert.ok(
      Math.abs(local.origin[0] - 4.0005) < 1e-9 && Math.abs(local.origin[1] - 52.0005) < 1e-9,
    );
    const [ring] = (local.faces.features[0].geometry as Polygon).coordinates;
    const [west, , north] = ring;
    assert.equal(west[2], 3);
    assert.equal(north[2], 5);
    // About 0.0005 degrees of longitude and of latitude, east of the middle and north of it.
    assert.ok(west[0] < -30 && west[0] > -40 && west[1] < -50 && west[1] > -60);
    assert.ok(north[0] > 30 && north[0] < 40 && north[1] > 50 && north[1] < 60);
    // The ring stays closed, and the face keeps what it carried.
    assert.deepEqual(ring[0], ring[ring.length - 1]);
    assert.deepEqual(local.faces.features[0].properties, faces.features[0].properties);
  });

  it("puts a face where deck.gl puts it in longitude and latitude, at any size it is used", () => {
    // Faces a few meters wide, and a model of a few kilometers.
    const cases = [52.33, 70, -10].flatMap((lat) =>
      [0.00001, 0.0002, 0.02].map((spread) => [lat, spread]),
    );
    for (const [lat, spread] of cases) {
      const faces = collection([
        [
          [13.03, lat, 1],
          [13.03 + spread, lat, 1],
          [13.03 + spread, lat + spread / 2, 4],
        ],
        [
          [13.03 + spread / 3, lat + spread / 3, 0],
          [13.03 + spread / 2, lat + spread / 3, 2],
          [13.03 + spread / 2, lat + spread / 2, 2],
        ],
      ]);
      const local = localFaces(faces, core);
      assert.ok(local, `a layer of ${spread} degrees was left in longitude and latitude at ${lat}`);
      const viewport = new core.WebMercatorViewport({
        longitude: local.origin[0],
        latitude: local.origin[1],
        zoom: 12,
        width: 1,
        height: 1,
      });
      const { unitsPerMeter } = viewport.getDistanceScales(local.origin);
      local.faces.features.forEach((feature, index) => {
        const [as] = (faces.features[index].geometry as Polygon).coordinates;
        (feature.geometry as Polygon).coordinates[0].forEach(([x, y], at) => {
          const placed = viewport.projectFlat(
            viewport.addMetersToLngLat(local.origin, [x, y]).slice(0, 2),
          );
          const wanted = viewport.projectFlat([as[at][0], as[at][1]]);
          const error = Math.hypot(placed[0] - wanted[0], placed[1] - wanted[1]) / unitsPerMeter[0];
          assert.ok(error < 0.001, `${error} m off at ${spread} degrees, latitude ${lat}`);
        });
      });
    }
  });

  it("is left in longitude and latitude when deck.gl can't tell its scales", () => {
    assert.equal(localFaces(collection(), undefined), null);
    assert.equal(localFaces(collection(), {} as never), null);
    // Neither answer is kept for a later call that can ask.
    const faces = collection();
    assert.equal(localFaces(faces, undefined), null);
    assert.ok(localFaces(faces, core));
  });

  it("gives each local face the face it was made from", () => {
    const faces = collection();
    const local = localFaces(faces, core);
    assert.ok(local);
    assert.equal(local.faces.features.length, faces.features.length);
    local.faces.features.forEach((feature, index) => {
      assert.notEqual(feature, faces.features[index]);
      assert.equal(local.sourceOf.get(feature), faces.features[index]);
    });
  });

  it("is the same for the same faces, so redraws keep their buffers", () => {
    const faces = collection();
    assert.equal(localFaces(faces, core), localFaces(faces, core));
    assert.notEqual(localFaces(faces, core), localFaces(collection(), core));
  });

  it("leaves a layer as it is when it is wider than the limit", () => {
    // About 11 km of latitude.
    const wide = collection([
      [
        [4, 52, 0],
        [4, 52.1, 0],
        [4.0001, 52.1, 0],
      ],
    ]);
    assert.ok(LOCAL_FRAME_MAX_METERS < 11_000);
    assert.equal(localFaces(wide, core), null);
  });

  it("leaves a layer as it is when something is not a finite polygon", () => {
    const line: Feature = {
      type: "Feature",
      properties: null,
      geometry: {
        type: "LineString",
        coordinates: [
          [4, 52],
          [4.001, 52],
        ],
      },
    };
    assert.equal(localFaces({ type: "FeatureCollection", features: [line] }, core), null);
    const bad = collection();
    (bad.features[0].geometry as Polygon).coordinates[0][1][0] = Number.NaN;
    assert.equal(localFaces(bad, core), null);
    assert.equal(localFaces({ type: "FeatureCollection", features: [] }, core), null);
  });

  it("gives deck.gl triangles for a face it loses in longitude and latitude", async () => {
    // Not a public entry of deck.gl: found beside its main file. A move fails the test.
    const url = new URL("./solid-polygon-layer/polygon.js", import.meta.resolve("@deck.gl/layers"));
    const { getSurfaceIndices } = (await import(url.href)) as {
      getSurfaceIndices: (
        polygon: { positions: number[]; holeIndices: null },
        positionSize: number,
        preproject: ((position: number[]) => number[]) | undefined,
        full3d: boolean,
      ) => number[];
    };
    const faces = collection();
    const local = localFaces(faces, core);
    assert.ok(local);
    // As SolidPolygonLayer does: it projects before triangulating in longitude
    // and latitude, and not in meters.
    const viewport = new core.WebMercatorViewport({
      longitude: local.origin[0],
      latitude: local.origin[1],
      zoom: 12,
      width: 1,
      height: 1,
    });
    const open = (face: Feature) => (face.geometry as Polygon).coordinates[0].slice(0, -1);
    const asIs = getSurfaceIndices(
      { positions: open(faces.features[0]).flat(), holeIndices: null },
      3,
      (position) => viewport.projectPosition(position),
      true,
    );
    assert.equal(asIs.length, 0, "the face was triangulated in longitude and latitude");
    local.faces.features.forEach((feature, index) => {
      const positions = open(feature);
      const inMeters = getSurfaceIndices(
        { positions: positions.flat(), holeIndices: null },
        3,
        undefined,
        true,
      );
      assert.equal(inMeters.length, (positions.length - 2) * 3, `face ${index} lacks triangles`);
    });
  });
});

describe("a small city layer", () => {
  const props: Record<string, unknown>[] = [];
  class FakeLayer {
    constructor(given: Record<string, unknown>) {
      props.push(given);
    }
  }
  const layerOf = (faces: number[][][]) => ({
    id: "l",
    type: "geojson",
    opacity: 1,
    metadata: { shadeFaces: true, sourceKind: "cityjson" },
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { name: "a" },
          geometry: {
            type: "MultiPolygon",
            coordinates: faces.map((points) => polygon(points).coordinates),
          },
        },
      ],
    },
    style: { fillColor: "#ff0000", fillOpacity: 1, strokeColor: "#000000", strokeWidth: 0 },
  });
  const build = (layer: ReturnType<typeof layerOf>, selected: string[] = []) => {
    props.length = 0;
    buildElevation3dLayers(
      { core, layers: { GeoJsonLayer: FakeLayer, IconLayer: FakeLayer } } as never,
      layer as never,
      selected,
    );
    return props[0] as {
      id: string;
      data: FeatureCollection;
      coordinateSystem?: string;
      coordinateOrigin?: number[];
      getFillColor: (face: unknown) => number[];
    };
  };

  it("is drawn in meters from its middle", () => {
    const drawn = build(layerOf(FACES));
    assert.equal(drawn.coordinateSystem, "meter-offsets");
    assert.ok(drawn.coordinateOrigin && Math.abs(drawn.coordinateOrigin[0] - 13.0335) < 0.01);
    assert.equal(drawn.data.features.length, FACES.length);
    for (const feature of drawn.data.features) {
      for (const [x, y] of (feature.geometry as Polygon).coordinates[0]) {
        assert.ok(Math.abs(x) < 100 && Math.abs(y) < 100);
      }
    }
  });

  it("is another deck.gl layer when it changes to or from meters", () => {
    const far = [
      [13.2, 52.33, 20],
      [13.2001, 52.33, 20],
      [13.2001, 52.3301, 20],
    ];
    const wide = build(layerOf([...FACES, far]));
    const narrowed = build(layerOf(FACES));
    assert.equal(wide.id, "l");
    assert.equal(narrowed.id, "l#local");
  });

  it("is drawn in longitude and latitude when it is wide", () => {
    const wide = layerOf([
      ...FACES,
      [
        [13.2, 52.33, 20],
        [13.2001, 52.33, 20],
        [13.2001, 52.3301, 20],
      ],
    ]);
    const drawn = build(wide);
    assert.equal(drawn.coordinateSystem, undefined);
    assert.equal(drawn.coordinateOrigin, undefined);
    assert.ok((drawn.data.features[0].geometry as Polygon).coordinates[0][0][0] > 13);
  });

  it("identifies a picked face as the feature it came from", () => {
    const layer = layerOf(FACES);
    const drawn = build(layer);
    const picked = drawn.data.features[1];
    const found = identifyElevation3dObject(layer as never, picked);
    assert.ok(found);
    assert.equal(found.feature, (layer.geojson as FeatureCollection).features[0]);
    assert.deepEqual(found.properties, { name: "a" });
  });

  it("highlights a selected face, and shades the others", () => {
    const layer = layerOf(FACES);
    const selected = build(layer, ["0"]);
    const [first] = selected.data.features;
    assert.deepEqual(selected.getFillColor(first).slice(0, 3), [250, 204, 21]);
    const plain = build(layer);
    assert.notDeepEqual(plain.getFillColor(plain.data.features[0]).slice(0, 3), [250, 204, 21]);
  });
});
