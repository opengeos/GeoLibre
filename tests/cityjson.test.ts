import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CityJsonError, parseCityJson } from "../apps/geolibre-desktop/src/lib/cityjson";
import { cityJsonEpsgCode, convertCollection } from "../apps/geolibre-desktop/src/lib/cityjson-crs";
import { cityJsonFeatures } from "../apps/geolibre-desktop/src/lib/cityjson-layers";

/** A 10 x 10 box from z 0 to 5: vertices 0-3 on the ground, 4-7 on top. */
const VERTICES = [
  [0, 0, 0],
  [10, 0, 0],
  [10, 10, 0],
  [0, 10, 0],
  [0, 0, 5],
  [10, 0, 5],
  [10, 10, 5],
  [0, 10, 5],
];
const GROUND = [[0, 3, 2, 1]];
const ROOF = [[4, 5, 6, 7]];
const WALL = [[0, 1, 5, 4]];

function doc(objects: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "CityJSON",
    version: "2.0",
    transform: { scale: [1, 1, 1], translate: [1000, 2000, 10] },
    vertices: VERTICES,
    CityObjects: objects,
    ...extra,
  });
}

const solid = {
  type: "Solid",
  lod: "2",
  boundaries: [[GROUND, ROOF, WALL]],
  semantics: { surfaces: [{ type: "GroundSurface" }], values: [[0, null, null]] },
};

describe("parseCityJson", () => {
  it("applies the transform and keeps faces with their semantics", () => {
    const model = parseCityJson(doc({ b: { type: "Building", geometry: [solid] } }));
    const [ground, roof] = model.objects[0].geometries[0].faces;
    assert.equal(ground.semantic, "GroundSurface");
    assert.equal(roof.semantic, null);
    assert.deepEqual(roof.rings[0][0], [1000, 2000, 15]);
    assert.equal(model.coordinatesLookGeographic, false);
  });

  it("rejects other documents and versions", () => {
    const code = (text: string) => {
      try {
        parseCityJson(text);
      } catch (error) {
        return (error as CityJsonError).code;
      }
      return null;
    };
    assert.equal(code("{"), "invalidJson");
    assert.equal(code('{"type":"FeatureCollection"}'), "notCityJson");
    assert.equal(code(doc({}, { version: "1.0" })), "version");
    assert.equal(code(doc({}, { transform: null })), "transform");
  });

  it("counts what it leaves out and bad indexes", () => {
    const model = parseCityJson(
      doc({
        t: { type: "TINRelief" },
        o: {
          type: "Building",
          geometry: [
            { type: "GeometryInstance", boundaries: [0] },
            { type: "MultiPoint", boundaries: [0] },
            { type: "MultiSurface", boundaries: [[[0, 1, 99]]] },
          ],
        },
      }),
    );
    assert.deepEqual(model.skipped, {
      instances: 1,
      pointsAndLines: 1,
      terrain: 1,
      invalidGeometries: 1,
      appearance: false,
    });
  });
});

describe("cityJsonFeatures", () => {
  it("takes the ground footprint and extrusion heights", () => {
    const built = cityJsonFeatures(
      parseCityJson(
        doc({ b: { type: "Building", attributes: { height: "tall" }, geometry: [solid] } }),
      ),
    );
    const [feature] = built.volumes.features;
    assert.equal(feature.geometry?.type, "Polygon");
    assert.equal(feature.properties?.height, 5);
    assert.equal(feature.properties?.height_1, "tall");
    assert.equal(feature.properties?.base_height, 0);
    assert.equal(feature.properties?.z_min, 10);
    assert.equal(built.hulls, 0);
  });

  it("merges faces when there is no ground, ignoring walls", () => {
    const surfaces = { type: "MultiSurface", lod: "2", boundaries: [ROOF, GROUND, WALL] };
    const built = cityJsonFeatures(
      parseCityJson(doc({ b: { type: "Building", geometry: [surfaces] } })),
    );
    assert.equal(built.volumes.features[0].geometry?.type, "Polygon");
    assert.equal(built.hulls, 0);
  });

  it("draws an outline flat when its parts stand, and passes heights up", () => {
    const part = { type: "MultiSurface", lod: "2", boundaries: [ROOF] };
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          b: { type: "Building", children: ["p"], geometry: [] },
          p: { type: "BuildingPart", parents: ["b"], geometry: [part] },
        }),
      ),
    );
    const outline = built.flat.features[0];
    assert.equal(outline.geometry, null);
    assert.equal(outline.properties?.z_max, 15);
    assert.equal(built.volumes.features[0].properties?.parent, "b");
  });
});

describe("CityJSON coordinate systems", () => {
  it("reads EPSG names by their horizontal part", () => {
    assert.equal(cityJsonEpsgCode("https://www.opengis.net/def/crs/EPSG/0/7415"), 28992);
    assert.equal(cityJsonEpsgCode("urn:ogc:def:crs:EPSG::25832"), 25832);
    assert.equal(cityJsonEpsgCode("urn:ogc:def:crs,crs:EPSG::25832,crs:EPSG::5783"), 25832);
    assert.equal(cityJsonEpsgCode("3116"), 3116);
    assert.equal(cityJsonEpsgCode("local"), null);
  });

  it("converts positions and keeps null geometries", () => {
    const converted = convertCollection(
      {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 2] } },
          { type: "Feature", properties: {}, geometry: null },
        ],
      },
      ([x, y]) => [x + 1, y + 1],
    );
    assert.deepEqual(converted.features[0].geometry, { type: "Point", coordinates: [2, 3] });
    assert.equal(converted.features[1].geometry, null);
  });
});
