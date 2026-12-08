import assert from "node:assert/strict";
import { buildElevation3dLayers } from "../packages/plugins/src/plugins/deckgl-viz/elevation";
import { describe, it } from "node:test";
import {
  CityJsonError,
  CITYJSON_SNIFF_BYTES,
  exceedsByteLimit,
  isCityModelFile,
  isCityJsonFileName,
  isCityModelPath,
  parseCityJson,
} from "../apps/geolibre-desktop/src/lib/cityjson";
import {
  cityJsonConverter,
  cityJsonEpsgCode,
  cityJsonHeightUnit,
  cityJsonInMetres,
  convertCollection,
} from "../apps/geolibre-desktop/src/lib/cityjson-crs";
import {
  CITYJSON_VOLUME_STYLE,
  cityJsonFeatures,
  cityJsonFeaturesInSlices,
  mergeFootprints,
} from "../apps/geolibre-desktop/src/lib/cityjson-layers";
import { extrusionBaseValue, extrusionHeightValue, type LayerStyle } from "../packages/core/src";
import {
  cityJsonHasMaterials,
  cityJsonLods,
  type CityMultiPolygon,
  cityJsonSurfaces,
  cityJsonSurfacesInSlices,
  cityJsonWires,
} from "../apps/geolibre-desktop/src/lib/cityjson-surfaces";
import { faceShade, shadeFaces } from "../packages/plugins/src/plugins/deckgl-viz/face-shading";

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
    const transform = { scale: [2, 3, 4], translate: [1000, 2000, 10] };
    const scaled = parseCityJson(
      doc({ b: { type: "Building", geometry: [solid] } }, { transform }),
    );
    assert.deepEqual(scaled.objects[0].geometries[0].faces[1].rings[0][2], [1020, 2030, 30]);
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
        o: {
          type: "Building",
          geometry: [
            { type: "GeometryInstance", template: 0, boundaries: [0] },
            { type: "MultiSurface", boundaries: [[[0, 1, 99]]] },
          ],
        },
      }),
    );
    assert.deepEqual(model.skipped, {
      instances: 1,
      invalidObjects: 0,
      invalidGeometries: 1,
      textures: false,
    });
  });
});

describe("parseCityJson input checks", () => {
  it("rejects a version with a non-numeric suffix", () => {
    assert.throws(() => parseCityJson(doc({}, { version: "2.0.preview" })), CityJsonError);
    assert.equal(parseCityJson(doc({}, { version: "2.0.1" })).version, "2.0.1");
  });

  it("drops a geometry that uses a vertex the transform overflows", () => {
    const transform = { scale: [1, 1, 1e308], translate: [0, 0, 0] };
    const model = parseCityJson(doc({ b: { type: "Building", geometry: [solid] } }, { transform }));
    assert.equal(model.skipped.invalidGeometries, 1);
    assert.deepEqual(model.objects[0].geometries, []);
  });

  it("counts a geometry with an empty face", () => {
    const surfaces = { type: "MultiSurface", lod: "2", boundaries: [[], ROOF] };
    const model = parseCityJson(doc({ b: { type: "Building", geometry: [surfaces] } }));
    assert.equal(model.skipped.invalidGeometries, 1);
    assert.equal(model.objects[0].geometries[0].faces.length, 1);
  });

  it("does not call a document without vertices geographic", () => {
    assert.equal(parseCityJson(doc({}, { vertices: [] })).coordinatesLookGeographic, false);
  });

  it("counts a geometry with short rings and keeps its other faces", () => {
    const surfaces = { type: "MultiSurface", lod: "2", boundaries: [[[0, 1]], [...ROOF, [4, 5]]] };
    const model = parseCityJson(doc({ b: { type: "Building", geometry: [surfaces] } }));
    assert.equal(model.skipped.invalidGeometries, 1);
    assert.equal(model.objects[0].geometries[0].faces.length, 1);
    assert.equal(model.objects[0].geometries[0].faces[0].rings.length, 1);
  });
});

describe("cityJsonFeaturesInSlices", () => {
  const model = () =>
    parseCityJson(
      doc({
        a: { type: "Building", geometry: [solid] },
        b: { type: "Building", geometry: [solid] },
      }),
    );

  it("builds the same features, reporting progress", async () => {
    const steps: string[] = [];
    const built = await cityJsonFeaturesInSlices(model(), {
      sliceMs: 0,
      onProgress: (done, total) => steps.push(`${done}/${total}`),
    });
    assert.deepEqual(built, cityJsonFeatures(model()));
    assert.deepEqual(steps, ["0/2", "1/2", "2/2", "2/2"]);
  });

  it("stops between two objects when cancelled", async () => {
    const controller = new AbortController();
    const steps: number[] = [];
    await assert.rejects(
      cityJsonFeaturesInSlices(model(), {
        signal: controller.signal,
        sliceMs: 0,
        onProgress: (done) => {
          steps.push(done);
          if (done === 1) controller.abort();
        },
      }),
      { name: "AbortError" },
    );
    assert.deepEqual(steps, [0, 1]);
  });
});

describe("CityJSON late cancel and crowded parents", () => {
  it("sees a cancel made during the last slice", async () => {
    const controller = new AbortController();
    const model = parseCityJson(doc({ a: { type: "Building", geometry: [solid] } }));
    // Two timers deep, so the abort lands after the first pause, while the
    // objects are being built.
    const onProgress = (done: number) => {
      if (done === 0) setTimeout(() => setTimeout(() => controller.abort(), 0), 0);
    };
    await assert.rejects(
      cityJsonFeaturesInSlices(model, { signal: controller.signal, onProgress, sliceMs: 60_000 }),
      { name: "AbortError" },
    );
  });

  it("reaches a building listed after many missing parents", () => {
    const missing = Array.from({ length: 300 }, (_, index) => `missing${index}`);
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          b: { type: "Building" },
          p: { type: "BuildingPart", parents: [...missing, "b"], geometry: [solid] },
        }),
      ),
    );
    const building = built.flat.features.find((feature) => feature.id === "b");
    assert.equal(building?.properties?.z_max, 15);
  });
});

describe("CityJSON height units", () => {
  it("reads the foot of a US system and the metre of others", async () => {
    assert.ok(Math.abs((await cityJsonHeightUnit(2263)) - 1200 / 3937) < 1e-9);
    assert.ok(Math.abs((await cityJsonHeightUnit(2222)) - 0.3048) < 1e-9);
    assert.equal(await cityJsonHeightUnit(28992), 1);
    assert.equal(await cityJsonHeightUnit(4326), 1);
    assert.equal(await cityJsonHeightUnit(4979), 1);
  });

  it("scales heights without changing the model it was given", () => {
    const model = parseCityJson(doc({ b: { type: "Building", geometry: [solid] } }));
    const scaled = cityJsonInMetres(model, 0.5);
    assert.equal(cityJsonFeatures(scaled).volumes.features[0].properties?.height, 2.5);
    assert.equal(cityJsonFeatures(model).volumes.features[0].properties?.height, 5);
    assert.equal(cityJsonInMetres(model, 1), model);
  });
});

describe("exceedsByteLimit", () => {
  it("measures a text as UTF-8", () => {
    assert.equal(exceedsByteLimit("abcd", 4), false);
    assert.equal(exceedsByteLimit("abcde", 4), true);
    assert.equal(exceedsByteLimit("ñññ", 5), true);
    assert.equal(exceedsByteLimit("ñññ", 6), false);
  });
});

describe("CityJSON extrusion", () => {
  it("draws volumes from their base up to their roof", () => {
    const style = { ...CITYJSON_VOLUME_STYLE } as LayerStyle;
    assert.match(JSON.stringify(extrusionHeightValue(style)), /"roof_height"/);
    assert.match(JSON.stringify(extrusionBaseValue(style)), /"base_height"/);
  });

  it("reads the 3D form of OGC CRS84", () => {
    assert.equal(cityJsonEpsgCode("http://www.opengis.net/def/crs/OGC/0/CRS84h"), 4326);
  });

  it("reaches a grandparent building past many groups", () => {
    const groups = Array.from({ length: 300 }, (_, index) => `g${index}`);
    const objects: Record<string, unknown> = {
      b: { type: "Building" },
      q: { type: "BuildingPart", parents: ["b"] },
      p: { type: "BuildingPart", parents: ["q", ...groups], geometry: [solid] },
    };
    for (const id of groups) objects[id] = { type: "CityObjectGroup" };
    const built = cityJsonFeatures(parseCityJson(doc(objects)));
    const building = built.flat.features.find((feature) => feature.id === "b");
    assert.equal(building?.properties?.z_max, 15);
  });
});

describe("cityJsonSurfacesInSlices", () => {
  const model = () => parseCityJson(doc({ a: { type: "Building", geometry: [solid] } }));

  it("builds the same surfaces, and stops when cancelled", async () => {
    assert.deepEqual(await cityJsonSurfacesInSlices(model()), cityJsonSurfaces(model()));
    await assert.rejects(cityJsonSurfacesInSlices(model(), { signal: AbortSignal.abort() }), {
      name: "AbortError",
    });
  });
});

describe("CityJSON structure", () => {
  it("counts geometries without faces and entries that aren't objects", () => {
    const empty = { type: "Solid", lod: "2", boundaries: [[]] };
    const model = parseCityJson(doc({ a: 5, b: { type: "Building", geometry: [empty] } }));
    assert.equal(model.skipped.invalidObjects, 1);
    assert.equal(model.skipped.invalidGeometries, 1);
    assert.deepEqual(model.objects[0].geometries, []);
  });

  it("reads a MultiSolid with its semantics, version 1.1 and a numeric lod", () => {
    const solids = {
      type: "MultiSolid",
      lod: 2,
      boundaries: [[[GROUND, ROOF]]],
      semantics: { surfaces: [{ type: "RoofSurface" }], values: [[[null, 0]]] },
    };
    const model = parseCityJson(
      doc(
        { b: { type: "Building", geometry: [solids] } },
        { version: "1.1", appearance: { textures: [{ type: "PNG", image: "a.png" }] } },
      ),
    );
    const [geometry] = model.objects[0].geometries;
    assert.equal(geometry.lod, "2");
    assert.deepEqual(
      geometry.faces.map((face) => face.semantic),
      [null, "RoofSurface"],
    );
    assert.equal(model.skipped.textures, true);
  });

  it("calls small coordinates geographic", () => {
    const transform = { scale: [1, 1, 1], translate: [0, 0, 0] };
    assert.equal(parseCityJson(doc({}, { transform })).coordinatesLookGeographic, true);
  });
});

describe("CityJSON object hierarchy", () => {
  const surface = (face: number[][], lod: string) => ({
    type: "MultiSurface",
    lod,
    boundaries: [face],
  });

  it("measures a part's base from the lowest point of its building", () => {
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          b: { type: "Building", children: ["low", "high"] },
          low: { type: "BuildingPart", parents: ["b"], geometry: [surface(GROUND, "2")] },
          high: { type: "BuildingPart", parents: ["b"], geometry: [surface(ROOF, "2")] },
        }),
      ),
    );
    const high = built.volumes.features.find((feature) => feature.id === "high");
    assert.equal(high?.properties?.base_height, 5);
    // The extrusion reaches the roof's altitude, not the part's thickness.
    assert.equal(high?.properties?.height, 0);
    assert.equal(high?.properties?.roof_height, 5);
  });

  it("takes the most refined LoD 0 outline", () => {
    const triangle = surface([[0, 2, 1]], "0.1");
    const built = cityJsonFeatures(
      parseCityJson(doc({ b: { type: "Building", geometry: [triangle, surface(GROUND, "0.2")] } })),
    );
    const [feature] = built.volumes.features;
    assert.equal(feature.properties?.lod, "0.2");
    assert.equal((feature.geometry as { coordinates: number[][][] }).coordinates[0].length, 5);
  });

  it("does not read an empty LoD as LoD 0", () => {
    const geometry = [surface(ROOF, ""), surface(GROUND, "1")];
    const built = cityJsonFeatures(parseCityJson(doc({ b: { type: "Building", geometry } })));
    assert.equal(built.volumes.features[0].properties?.lod, "1");
  });

  it("survives parent cycles and very long parent lists", () => {
    const many = Array.from({ length: 200_000 }, (_, index) => `missing${index}`);
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          p: { type: "BuildingPart", parents: ["q"], geometry: [solid] },
          q: { type: "BuildingPart", parents: ["p", ...many] },
        }),
      ),
    );
    assert.equal(built.volumes.features.length + built.flat.features.length, 2);
  });

  it("reaches a building listed after more groups than the link limit", () => {
    const groups = Array.from({ length: 300 }, (_, index) => `g${index}`);
    const objects: Record<string, unknown> = {
      b: { type: "Building" },
      p: { type: "BuildingPart", parents: [...groups, "b"], geometry: [solid] },
    };
    for (const id of groups) objects[id] = { type: "CityObjectGroup" };
    const built = cityJsonFeatures(parseCityJson(doc(objects)));
    const building = built.flat.features.find((feature) => feature.id === "b");
    assert.equal(building?.properties?.z_max, 15);
  });
});

describe("CityJSON geometry instances", () => {
  const templates = {
    templates: [{ type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] }],
    "vertices-templates": [
      [0, 0, 0],
      [1, 0, 0],
      [0, 0, 1],
    ],
  };
  const instance = (transformationMatrix: number[]) => ({
    type: "SolitaryVegetationObject",
    geometry: [{ type: "GeometryInstance", template: 0, boundaries: [1], transformationMatrix }],
  });

  it("places a template by its matrix at the reference point", () => {
    const matrix = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1];
    const model = parseCityJson(doc({ t: instance(matrix) }, { "geometry-templates": templates }));
    const [geometry] = model.objects[0].geometries;
    assert.equal(geometry.lod, "2");
    assert.deepEqual(geometry.faces[0].rings[0], [
      [1010, 2000, 10],
      [1012, 2000, 10],
      [1010, 2000, 13],
    ]);
    assert.equal(cityJsonSurfaces(model).vegetation.features.length, 1);
    assert.equal(model.skipped.instances, 0);
  });

  it("counts an instance with a bad matrix", () => {
    const model = parseCityJson(
      doc({ t: instance([1, 0, 0]) }, { "geometry-templates": templates }),
    );
    assert.equal(model.skipped.instances, 1);
    assert.equal(model.objects[0].geometries.length, 0);
  });
});

describe("cityJsonFeatures", () => {
  it("prefers a refined LoD 0 footprint over higher levels", () => {
    const outline = { type: "MultiSurface", lod: "0.1", boundaries: [GROUND] };
    const roof = { type: "MultiSurface", lod: "2", boundaries: [ROOF] };
    const built = cityJsonFeatures(
      parseCityJson(doc({ b: { type: "Building", geometry: [roof, outline] } })),
    );
    assert.equal(built.volumes.features[0].properties?.lod, "0.1");
  });

  it("keeps an attribute named __proto__", () => {
    const text = doc({ b: { type: "Building", attributes: { name: "x" }, geometry: [solid] } });
    const built = cityJsonFeatures(parseCityJson(text.replace('"name":', '"__proto__":')));
    const attributes = built.volumes.features[0].properties!;
    assert.equal(Object.getOwnPropertyDescriptor(attributes, "__proto__")?.value, "x");
    assert.equal(Object.getPrototypeOf(attributes), Object.prototype);
  });

  it("keeps a parent's volume when its part has none", () => {
    const wall = { type: "MultiSurface", lod: "2", boundaries: [[[0, 4, 0]]] };
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          b: { type: "Building", children: ["p"], geometry: [solid] },
          p: { type: "BuildingPart", parents: ["b"], geometry: [wall] },
        }),
      ),
    );
    assert.ok(built.volumes.features.some((feature) => feature.id === "b"));
  });

  it("keeps a building flat over a part nested under an empty part", () => {
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          b: { type: "Building", children: ["p"], geometry: [solid] },
          p: { type: "BuildingPart", parents: ["b"], children: ["q"], geometry: [] },
          q: { type: "BuildingPart", parents: ["p"], geometry: [solid] },
        }),
      ),
    );
    assert.ok(built.flat.features.some((feature) => feature.id === "b"));
    assert.ok(built.volumes.features.some((feature) => feature.id === "q"));
  });

  it("leaves out only the polygon that can't be merged", () => {
    const square = (x: number) => ({
      type: "Polygon" as const,
      coordinates: [
        [
          [x, 0],
          [x + 1, 0],
          [x + 1, 1],
          [x, 0],
        ],
      ],
    });
    const bad = square(99);
    const merged = mergeFootprints([square(0), bad, square(2)], (items) => {
      if (items.includes(bad)) throw new Error("cannot merge");
      return {
        type: "MultiPolygon",
        coordinates: items.flatMap((item) =>
          item.type === "Polygon" ? [item.coordinates] : item.coordinates,
        ),
      };
    });
    assert.equal(merged.partial, true);
    assert.equal(merged.geometry?.type, "MultiPolygon");
    const xs = JSON.stringify(merged.geometry?.coordinates);
    assert.ok(xs.includes("[0,0]") && xs.includes("[2,0]"), "the good polygons stay");
    assert.ok(!xs.includes("[99,0]"), "the bad one is left out");
  });

  it("keeps both halves when they can't be joined", () => {
    const square = (x: number) => ({
      type: "Polygon" as const,
      coordinates: [
        [
          [x, 0],
          [x + 1, 0],
          [x + 1, 1],
          [x, 0],
        ],
      ],
    });
    const polygons = [square(0), square(2)];
    const merged = mergeFootprints(polygons, (items) => {
      if (items[0] !== items[1]) throw new Error("cannot join");
      return items[0];
    });
    assert.equal(merged.partial, true);
    assert.deepEqual(merged.geometry, {
      type: "MultiPolygon",
      coordinates: polygons.map((item) => item.coordinates),
    });
  });

  it("falls back to a convex hull when no face covers ground", () => {
    const walls = { type: "MultiSurface", lod: "2", boundaries: [WALL, [[1, 2, 6, 5]]] };
    const built = cityJsonFeatures(
      parseCityJson(doc({ b: { type: "Building", geometry: [walls] } })),
    );
    assert.equal(built.hulls, 1);
    assert.equal(built.volumes.features[0].geometry?.type, "Polygon");
  });

  it("does not measure a member's base from its group", () => {
    const roof = { type: "MultiSurface", lod: "2", boundaries: [ROOF] };
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          g: { type: "CityObjectGroup", children: ["b"], geometry: [solid] },
          b: { type: "Building", parents: ["g"], geometry: [roof] },
        }),
      ),
    );
    assert.equal(built.volumes.features[0].properties?.base_height, 0);
  });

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
    const built = cityJsonFeatures(
      parseCityJson(
        doc({
          b: { type: "Building", children: ["p"], geometry: [] },
          p: { type: "BuildingPart", parents: ["b"], geometry: [solid] },
        }),
      ),
    );
    const outline = built.flat.features[0];
    assert.equal(outline.geometry, null);
    assert.equal(outline.properties?.z_max, 15);
    assert.equal(built.volumes.features[0].properties?.parent, "b");
  });
});

describe("cityJsonSurfaces", () => {
  it("splits faces by semantics, measured from the model's lowest point", () => {
    const geometry = {
      type: "MultiSurface",
      lod: "2",
      boundaries: [GROUND, ROOF, WALL],
      semantics: {
        surfaces: [{ type: "GroundSurface" }, { type: "RoofSurface" }, { type: "WallSurface" }],
        values: [0, 1, 2],
      },
    };
    const surfaces = cityJsonSurfaces(
      parseCityJson(doc({ b: { type: "Building", geometry: [geometry] } })),
    );
    const heights = (kind: "roof" | "wall" | "ground") => {
      const shape = surfaces[kind].features[0].geometry;
      assert.equal(shape?.type, "MultiPolygon");
      return (shape as { coordinates: number[][][][] }).coordinates[0][0].map((p) => p[2]);
    };
    assert.deepEqual(heights("ground"), [0, 0, 0, 0, 0]);
    assert.deepEqual(heights("roof"), [5, 5, 5, 5, 5]);
    assert.deepEqual(heights("wall"), [0, 0, 5, 5, 0]);
    assert.equal(surfaces.other.features.length, 0);
  });

  it("draws only the highest level of detail", () => {
    const low = { type: "MultiSurface", lod: "1", boundaries: [GROUND, WALL] };
    const high = { type: "MultiSurface", lod: "2.2", boundaries: [ROOF] };
    const surfaces = cityJsonSurfaces(
      parseCityJson(doc({ b: { type: "Building", geometry: [low, high] } })),
    );
    const shape = surfaces.other.features[0].geometry as { coordinates: unknown[] };
    assert.equal(shape.coordinates.length, 1);
    assert.equal(surfaces.other.features[0].properties?.lod, "2.2");
  });
});

describe("cityJsonSurfaces scene heights", () => {
  it("keeps the height differences between objects, terrain and water", () => {
    const low = { type: "MultiSurface", lod: "1", boundaries: [GROUND] };
    const high = { type: "CompositeSurface", lod: "1", boundaries: [ROOF] };
    const model = parseCityJson(
      doc({
        w: { type: "WaterBody", geometry: [low] },
        t: { type: "TINRelief", geometry: [high] },
      }),
    );
    const surfaces = cityJsonSurfaces(model);
    const first = (kind: "water" | "terrain") =>
      (surfaces[kind].features[0].geometry as { coordinates: number[][][][] }).coordinates[0][0][0];
    assert.equal(first("water")[2], 0);
    assert.equal(first("terrain")[2], 5);
    const built = cityJsonFeatures(model);
    assert.equal(built.volumes.features.length + built.flat.features.length, 1);
  });
});

describe("cityJsonSurfaces groups", () => {
  it("groups by object type before surface semantics", () => {
    const roof = {
      type: "MultiSurface",
      lod: "2",
      boundaries: [ROOF],
      semantics: { surfaces: [{ type: "RoofSurface" }], values: [0] },
    };
    const surfaces = cityJsonSurfaces(
      parseCityJson(doc({ t: { type: "Tunnel", geometry: [roof] } })),
    );
    assert.equal(surfaces.tunnel.features.length, 1);
    assert.equal(surfaces.roof.features.length, 0);
  });
});

describe("face shading", () => {
  const roof = [
    [0, 0, 5],
    [0.0001, 0, 5],
    [0.0001, 0.0001, 5],
    [0, 0.0001, 5],
  ];

  it("lights a roof more than a face turned down", () => {
    assert.ok(faceShade(roof) > faceShade([...roof].reverse()));
  });

  it("splits polygons into faces without touching the source", () => {
    const data = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          properties: { id: "a" },
          geometry: { type: "MultiPolygon" as const, coordinates: [[roof], [roof]] },
        },
      ],
    };
    const shaded = shadeFaces(data);
    assert.equal(shaded.features.length, 2);
    assert.equal(shaded.features[1].properties?.id, "a");
    assert.equal(data.features.length, 1);
    assert.equal(shadeFaces(data), shaded);
  });
});

describe("CityJSON levels of detail", () => {
  const surface = (lod: string, index: number) => ({
    type: "MultiSurface",
    lod,
    boundaries: [[[0, 1, index]]],
  });
  const model = parseCityJson(
    JSON.stringify({
      type: "CityJSON",
      version: "2.0",
      transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 1],
        [0, 1, 2],
      ],
      CityObjects: {
        a: { type: "Building", geometry: [surface("2.2", 2), surface("1", 3)] },
        b: { type: "Building", geometry: [surface("3", 2)] },
      },
    }),
  );
  const drawn = (lod?: string) =>
    Object.fromEntries(
      cityJsonSurfaces(model, lod).other.features.map((feature) => [
        feature.properties!.id,
        feature.properties!.lod,
      ]),
    );

  it("lists the levels lowest first", () => {
    assert.deepEqual(cityJsonLods(model), ["1", "2.2", "3"]);
  });

  it("builds the chosen level in slices too", async () => {
    const sliced = await cityJsonSurfacesInSlices(model, { lod: "1", sliceMs: 0 });
    assert.deepEqual(sliced, cityJsonSurfaces(model, "1"));
  });

  it("draws the chosen level, or the closest an object has", () => {
    assert.deepEqual(drawn(), { a: "2.2", b: "3" });
    assert.deepEqual(drawn("1"), { a: "1", b: "3" });
    assert.deepEqual(drawn("3"), { a: "2.2", b: "3" });
  });
});

describe("CityJSON drops and notices", () => {
  it("knows a CityJSON file by its name", () => {
    assert.ok(isCityJsonFileName("a/Rotterdam.City.JSON"));
    assert.ok(isCityJsonFileName("model.cityjson"));
    assert.equal(isCityJsonFileName("city.json.geojson"), false);
    assert.equal(isCityJsonFileName("data.json"), false);
  });

  it("knows a plain .json CityJSON by what it declares", async () => {
    const check = (name: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      return isCityModelFile(
        name,
        () => bytes.length,
        async (offset, length) => bytes.slice(offset, offset + length),
      );
    };
    const padding = " ".repeat(CITYJSON_SNIFF_BYTES * 2);
    assert.ok(await check("a.json", `{"type": "CityJSON"${padding}}`));
    assert.ok(await check("a.json", `{${padding}"type":"CityJSON"}`));
    assert.equal(await check("a.json", '{"type":"FeatureCollection"}'), false);
    assert.equal(await check("a.geojson", '{"type":"CityJSON"}'), false);
  });

  it("leaves an unreadable file to the usual loader, asking its size only for .json", async () => {
    const fail = async (): Promise<Uint8Array> => {
      throw new Error("unreadable");
    };
    assert.equal(await isCityModelFile("a.json", () => 10, fail), false);
    assert.equal(await isCityModelFile("a.json", () => undefined, fail), false);
    const never = () => assert.fail("no size needed");
    assert.equal(await isCityModelFile("a.geojson", never, fail), false);
    assert.equal(await isCityModelFile("a.city.json", never, fail), true);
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

  it("reads the Belgian compound system by its horizontal part", () => {
    assert.equal(cityJsonEpsgCode("https://www.opengis.net/def/crs/EPSG/0/6190"), 31370);
  });

  it("has no converter for geocentric coordinates", async () => {
    assert.equal(await cityJsonConverter(4978), null);
    assert.deepEqual((await cityJsonConverter(4326))!([1, 2, 3]), [1, 2, 3]);
  });

  it("drops a geometry that doesn't convert to finite numbers", () => {
    const converted = convertCollection(
      {
        type: "FeatureCollection",
        features: [
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [1, 2] } },
          { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [9, 9] } },
        ],
      },
      ([x, y]) => (x === 1 ? [Infinity, y] : [x, y]),
    );
    assert.equal(converted.features[0].geometry, null);
    assert.deepEqual(converted.features[1].geometry, { type: "Point", coordinates: [9, 9] });
  });

  it("reads OGC CRS84 as longitude/latitude", () => {
    assert.equal(cityJsonEpsgCode("urn:ogc:def:crs:OGC:1.3:CRS84"), 4326);
    assert.equal(cityJsonEpsgCode("http://www.opengis.net/def/crs/OGC/1.3/CRS84"), 4326);
  });

  it("reads other compound systems by their horizontal part", () => {
    assert.equal(cityJsonEpsgCode("EPSG:5555"), 25832);
    assert.equal(cityJsonEpsgCode("EPSG:7405"), 27700);
    assert.equal(cityJsonEpsgCode("EPSG:6697"), 6668);
  });

  it("keeps heights when reprojecting", async () => {
    const convert = await cityJsonConverter(25832);
    const [longitude, latitude, height] = convert!([500000, 5300000, 37]);
    assert.ok(Math.abs(longitude - 9) < 1e-6);
    assert.ok(latitude > 47 && latitude < 49);
    assert.equal(height, 37);
  });

  it("converts the members of a geometry collection", () => {
    const point = { type: "Point" as const, coordinates: [1, 2] };
    const converted = convertCollection(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: {},
            geometry: { type: "GeometryCollection", geometries: [point] },
          },
        ],
      },
      ([x, y]) => [x + 1, y + 1],
    );
    assert.deepEqual(converted.features[0].geometry, {
      type: "GeometryCollection",
      geometries: [{ type: "Point", coordinates: [2, 3] }],
    });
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

describe("CityJSON refined outlines", () => {
  it("leaves out a LoD 0.2 outline when parts carry the volume", () => {
    const outline = { type: "MultiSurface", lod: "0.2", boundaries: [[[0, 1, 2, 3]]] };
    const surfaces = cityJsonSurfaces(
      parseCityJson(
        doc({
          b: { type: "Building", children: ["p"], geometry: [outline] },
          p: { type: "BuildingPart", parents: ["b"], geometry: [solid] },
        }),
      ),
    );
    const ids = Object.values(surfaces).flatMap((layer) =>
      layer.features.map((item) => item.properties?.id),
    );
    assert.deepEqual([...new Set(ids)], ["p"]);
  });
});

describe("CityJSON unreadable instances", () => {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const triangle = { type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] };
  const read = (objects: Record<string, [number, number[]]>, shapes: unknown[]) =>
    parseCityJson(
      doc(
        Object.fromEntries(
          Object.entries(objects).map(([id, [template, transformationMatrix]]) => [
            id,
            {
              type: "SolitaryVegetationObject",
              geometry: [
                { type: "GeometryInstance", template, boundaries: [1], transformationMatrix },
              ],
            },
          ]),
        ),
        {
          "geometry-templates": {
            templates: shapes,
            "vertices-templates": [
              [0, 0, 0],
              [10, 0, 0],
              [0, 0, 10],
            ],
          },
        },
      ),
    );

  it("counts instances whose template or placement can't be read", () => {
    const overflow = [1e308, ...identity.slice(1)];
    const model = read({ a: [0, overflow], b: [7, identity], c: [1, identity] }, [
      triangle,
      { type: "MultiSurface", boundaries: [] },
    ]);
    assert.equal(model.skipped.instances, 3);
    assert.ok(model.objects.every((object) => object.geometries.length === 0));
  });

  it("does not assume longitude/latitude when a placed template leaves its bounds", () => {
    const place = (size: number) =>
      parseCityJson(
        doc(
          {
            t: {
              type: "SolitaryVegetationObject",
              geometry: [
                {
                  type: "GeometryInstance",
                  template: 0,
                  boundaries: [0],
                  transformationMatrix: identity,
                },
              ],
            },
          },
          {
            transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
            vertices: [[0, 0, 0]],
            "geometry-templates": {
              templates: [triangle],
              "vertices-templates": [
                [0, 0, 0],
                [size, 0, 0],
                [0, size, 0],
              ],
            },
          },
        ),
      ).coordinatesLookGeographic;
    assert.equal(place(1), true);
    assert.equal(place(1000), false);
  });

  it("reports a template with a ring too short to draw on each instance", () => {
    const short = { type: "MultiSurface", boundaries: [[[0, 1, 2]], [[0, 1]]] };
    const model = read({ a: [0, identity], b: [0, identity] }, [short]);
    assert.equal(model.skipped.invalidGeometries, 2);
    assert.equal(model.objects[1].geometries[0].faces.length, 1);
  });
});

describe("CityJSON bridge and tunnel types", () => {
  it("groups every type of the two modules", () => {
    const surface = { type: "MultiSurface", lod: "2", boundaries: [ROOF] };
    const types = ["Bridge", "Tunnel"].flatMap((module) =>
      ["", "Part", "Installation", "ConstructiveElement", "Furniture"].map(
        (suffix) => module + suffix,
      ),
    );
    types.push("BridgeRoom", "TunnelHollowSpace");
    const surfaces = cityJsonSurfaces(
      parseCityJson(
        doc(Object.fromEntries(types.map((type) => [type, { type, geometry: [surface] }]))),
      ),
    );
    assert.equal(surfaces.bridge.features.length, 6);
    assert.equal(surfaces.tunnel.features.length, 6);
  });
});

describe("isCityJsonPath", () => {
  const content = new TextEncoder().encode('{"type":"CityJSON"}');
  const denied = async (): Promise<never> => {
    throw new Error("forbidden path");
  };
  const range = async (offset: number, length: number) => content.subarray(offset, offset + length);
  const counted = () => {
    const reads = { whole: 0 };
    const bytes = async () => {
      reads.whole += 1;
      return content;
    };
    return { reads, bytes };
  };

  it("reads only ranges when it can", async () => {
    const size = async () => content.length;
    assert.ok(await isCityModelPath("a.json", { size, range, bytes: denied }, 100));
  });

  it("never reads a whole XML file to find out what it is", async () => {
    const { reads, bytes } = counted();
    assert.equal(
      await isCityModelPath("a.gml", { size: async () => undefined, range: denied, bytes }, 100),
      false,
    );
    assert.equal(
      await isCityModelPath("a.xml", { size: denied, range: denied, bytes }, 100),
      false,
    );
    assert.equal(reads.whole, 0);
  });

  it("still reads a known-size XML file whole when a range is denied", async () => {
    const gml = new TextEncoder().encode(
      '<core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0"/>',
    );
    const reads = { whole: 0 };
    const bytes = async () => {
      reads.whole += 1;
      return gml;
    };
    const access = { size: async () => gml.length, range: denied, bytes };
    assert.ok(await isCityModelPath("a.gml", access, 1000));
    assert.equal(reads.whole, 1);
  });

  it("reads the whole file once when the size or a range is denied", async () => {
    for (const access of [
      { size: async () => undefined, range: denied },
      { size: async () => content.length, range: denied },
    ]) {
      const { reads, bytes } = counted();
      assert.ok(await isCityModelPath("a.json", { ...access, bytes }, 100));
      assert.equal(reads.whole, 1);
    }
  });

  it("does not read whole a file known to be too large", async () => {
    const { reads, bytes } = counted();
    const access = { size: async () => 101, range: denied, bytes };
    assert.equal(await isCityModelPath("a.json", access, 100), false);
    assert.equal(reads.whole, 0);
  });

  it("leaves other files unread", async () => {
    const access = { size: denied, range: denied, bytes: denied };
    assert.equal(await isCityModelPath("a.geojson", access, 100), false);
    assert.ok(await isCityModelPath("a.city.json", access, 100));
  });
});

describe("CityJSON sniffing of plain .json", () => {
  const check = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    return isCityModelFile(
      "a.json",
      () => bytes.length,
      async (offset, length) => bytes.subarray(offset, offset + length),
    );
  };

  it("leaves a GeoJSON collection that quotes a CityJSON type", async () => {
    const quoted = '"properties":{"type":"CityJSON"}';
    assert.equal(await check(`{"type":"FeatureCollection","features":[{${quoted}}]}`), false);
    assert.equal(await check('{"type":"CityJSON","note":{"type":"FeatureCollection"}}'), true);
  });
});

describe("CityJSON points and lines", () => {
  const wires = {
    type: "GenericCityObject",
    geometry: [
      { type: "MultiLineString", lod: "1", boundaries: [[0, 1], [0]] },
      { type: "MultiPoint", lod: "1", boundaries: [1] },
    ],
  };
  const extra = {
    transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
    vertices: [
      [0, 0, 5],
      [1, 0, 7],
    ],
  };

  it("draws them above the model's lowest point", () => {
    const model = parseCityJson(doc({ a: wires }, extra));
    const { lines, points } = cityJsonWires(model);
    assert.deepEqual(lines.features[0].geometry.coordinates, [
      [
        [0, 0, 0],
        [1, 0, 2],
      ],
    ]);
    assert.deepEqual(points.features[0].geometry.coordinates, [[1, 0, 2]]);
    assert.equal(points.features[0].properties!.id, "a");
    assert.equal(points.features[0].properties!.roof_height, 2);
    // The line of a single point.
    assert.equal(model.skipped.invalidGeometries, 1);
  });

  it("offers the levels of lines and points only where they give a choice", () => {
    const surface = { type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] };
    const dot = (lod: string) => ({ type: "MultiPoint", lod, boundaries: [0] });
    const triangle = { ...extra, vertices: [...extra.vertices, [0, 1, 5]] };
    const levels = (geometry: unknown[]) =>
      cityJsonLods(parseCityJson(doc({ a: { type: "GenericCityObject", geometry } }, triangle)));
    assert.deepEqual(levels([surface, dot("1")]), ["2"]);
    assert.deepEqual(levels([surface, dot("1"), dot("3")]), ["1", "2", "3"]);
  });

  it("doesn't let a point above a roof make its object taller", () => {
    const model = parseCityJson(
      doc(
        {
          a: {
            type: "Building",
            geometry: [
              { type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] },
              { type: "MultiPoint", lod: "2", boundaries: [3, 4] },
            ],
          },
        },
        {
          ...extra,
          vertices: [
            [0, 0, 5],
            [1, 0, 5],
            [0, 1, 15],
            [0, 0, 20],
            [0, 0, 3],
          ],
        },
      ),
    );
    const [surface] = cityJsonSurfaces(model).other.features;
    assert.equal(surface.properties!.height, 10);
    // Still drawn from the lowest point of the model, here the one below the faces.
    assert.deepEqual(cityJsonWires(model).points.features[0].geometry.coordinates, [
      [0, 0, 17],
      [0, 0, 0],
    ]);
    assert.equal(surface.geometry.coordinates[0][0][0][2], 2);
  });

  it("counts the ones that draw nothing", () => {
    const empty = {
      type: "GenericCityObject",
      geometry: [
        { type: "MultiPoint", boundaries: [] },
        { type: "MultiPoint", boundaries: [999] },
        { type: "MultiLineString", boundaries: [[0]] },
      ],
    };
    const model = parseCityJson(doc({ a: empty }, extra));
    assert.equal(model.skipped.invalidGeometries, 3);
    assert.deepEqual(model.objects[0].geometries, []);
  });

  it("places the points and lines of a template", () => {
    const tree = {
      type: "SolitaryVegetationObject",
      geometry: [
        {
          type: "GeometryInstance",
          template: 0,
          boundaries: [0],
          transformationMatrix: [1, 0, 0, 10, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        },
      ],
    };
    const model = parseCityJson(
      doc(
        { t: tree },
        {
          ...extra,
          "geometry-templates": {
            templates: [{ type: "MultiPoint", boundaries: [0] }],
            "vertices-templates": [[1, 2, 3]],
          },
        },
      ),
    );
    assert.deepEqual(model.objects[0].geometries[0].points, [[11, 2, 8]]);
  });
});

describe("CityJSON materials", () => {
  const model = parseCityJson(
    JSON.stringify({
      type: "CityJSON",
      version: "2.0",
      transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 1],
      ],
      appearance: {
        "default-theme-material": "summer",
        materials: [{ diffuseColor: [1, 0, 0], transparency: 0.5 }, { diffuseColor: [0, 0, 1] }],
      },
      "geometry-templates": {
        templates: [
          { type: "MultiSurface", boundaries: [[[0, 1, 2]]], material: { summer: { value: 1 } } },
        ],
        "vertices-templates": [
          [0, 0, 0],
          [1, 0, 0],
          [0, 1, 1],
        ],
      },
      CityObjects: {
        a: {
          type: "Building",
          geometry: [
            {
              type: "Solid",
              lod: "2",
              boundaries: [[[[0, 1, 2]], [[0, 2, 1]]]],
              material: { winter: { value: 1 }, summer: { values: [[0, null]] } },
            },
          ],
        },
        tree: {
          type: "SolitaryVegetationObject",
          geometry: [
            {
              type: "GeometryInstance",
              template: 0,
              boundaries: [0],
              transformationMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            },
          ],
        },
      },
    }),
  );
  const faceColors = (materials?: boolean) =>
    (cityJsonSurfaces(model, undefined, materials).other.features[0].geometry as CityMultiPolygon)
      .faceColors;

  it("colors faces from the default theme, templates included", () => {
    const colors = model.objects.map((object) =>
      object.geometries[0].faces.map((face) => face.color),
    );
    assert.deepEqual(colors, [[[255, 0, 0, 128], null], [[0, 0, 255, 255]]]);
    assert.equal(cityJsonHasMaterials(model), true);
    assert.equal(model.skipped.textures, false);
  });

  it("honors a default material theme named with an empty string", () => {
    const read = (theme: string | null) =>
      parseCityJson(
        JSON.stringify({
          type: "CityJSON",
          version: "2.0",
          transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
          vertices: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 1, 1],
          ],
          appearance: {
            ...(theme === null ? {} : { "default-theme-material": theme }),
            materials: [{ diffuseColor: [1, 0, 0] }, { diffuseColor: [0, 0, 1] }],
          },
          CityObjects: {
            a: {
              type: "Building",
              geometry: [
                {
                  type: "MultiSurface",
                  lod: "2",
                  boundaries: [[[0, 1, 2]]],
                  material: { other: { values: [0] }, "": { values: [1] } },
                },
              ],
            },
          },
        }),
      ).objects[0].geometries[0].faces[0].color;
    // The theme named "" is the one chosen; without a default, the first one is.
    assert.deepEqual(read(""), [0, 0, 255, 255]);
    assert.deepEqual(read(null), [255, 0, 0, 255]);
  });

  it("carries the colors beside the faces, only when wanted", () => {
    assert.deepEqual(faceColors(), [[255, 0, 0, 128], null]);
    assert.equal(faceColors(false), undefined);
  });

  it("ignores a saved face color outside 0 to 255", () => {
    const square = [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
    ];
    const data = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "MultiPolygon",
            coordinates: [square, square, square],
            faceColors: [
              [10, 20, 30, 255],
              [300, 0, 0, 255],
              [0, 0, 0, -1],
            ],
          },
        },
      ],
    } as unknown as Parameters<typeof shadeFaces>[0];
    const colors = shadeFaces(data).features.map((face) => (face as { color?: number[] }).color);
    assert.deepEqual(colors, [[10, 20, 30, 255], undefined, undefined]);
  });

  it("fills a face with its color, shaded, under the layer's opacity", () => {
    const props: Record<string, unknown>[] = [];
    class FakeLayer {
      constructor(given: Record<string, unknown>) {
        props.push(given);
      }
    }
    const deck = { layers: { GeoJsonLayer: FakeLayer, IconLayer: FakeLayer } };
    const layer = {
      id: "l",
      type: "geojson",
      opacity: 1,
      metadata: { shadeFaces: true },
      geojson: cityJsonSurfaces(model).other,
      style: { fillColor: "#000000", fillOpacity: 0.5, strokeColor: "#000000", strokeWidth: 0 },
    };
    buildElevation3dLayers(
      deck as unknown as Parameters<typeof buildElevation3dLayers>[0],
      layer as unknown as Parameters<typeof buildElevation3dLayers>[1],
    );
    const { data, getFillColor } = props[0] as {
      data: { features: { shade: number }[] };
      getFillColor: (face: unknown) => number[];
    };
    const [red, plain] = data.features;
    const [r, g, b, a] = getFillColor(red);
    assert.deepEqual([r, g, b], [255 * red.shade, 0, 0]);
    assert.ok(Math.abs(a - 64) < 1);
    assert.deepEqual(getFillColor(plain).slice(0, 3), [0, 0, 0]);
  });
});

describe("CityJSON textures", () => {
  const square = [
    [0, 0, 0],
    [1, 0, 0],
    [1, 1, 0],
    [0, 1, 0],
  ];
  const read = (values: unknown) =>
    parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
        vertices: square,
        appearance: {
          textures: [{ type: "JPG", image: "appearance/wall.jpg", wrapMode: "wrap" }],
          "vertices-texture": [
            [0, 0],
            [2, 0],
            [2, 2],
            [0, 2],
          ],
        },
        CityObjects: {
          a: {
            type: "Building",
            geometry: [
              {
                type: "MultiSurface",
                lod: "2",
                boundaries: [[[0, 1, 2, 3]]],
                texture: { visual: { values } },
              },
            ],
          },
        },
      }),
    );

  it("keeps each point's texture coordinates", () => {
    const model = read([[[0, 0, 1, 2, 3]]]);
    assert.deepEqual(model.textures, [{ image: "appearance/wall.jpg", wrap: "wrap" }]);
    assert.deepEqual(model.objects[0].geometries[0].faces[0].texture, {
      index: 0,
      uv: [
        [
          [0, 0],
          [2, 0],
          [2, 2],
          [0, 2],
        ],
      ],
    });
  });

  it("keeps only the two numbers of a texture coordinate, not the array it was read from", () => {
    const document = {
      type: "CityJSON",
      version: "2.0",
      transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
      vertices: square,
      appearance: {
        textures: [{ type: "JPG", image: "a.jpg" }],
        "vertices-texture": [
          [0, 0, 9],
          [1, 0, 9],
          [1, 1, 9],
          [0, 1, 9],
        ],
      },
      CityObjects: {
        a: {
          type: "Building",
          geometry: [
            {
              type: "MultiSurface",
              lod: "2",
              boundaries: [[[0, 1, 2, 3]]],
              texture: { visual: { values: [[[0, 0, 1, 2, 3]]] } },
            },
          ],
        },
      },
    };
    const face = parseCityJson(JSON.stringify(document)).objects[0].geometries[0].faces[0];
    assert.deepEqual(face.texture?.uv[0], [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ]);
  });

  it("reads an empty wrap mode as none, so the image keeps its default", () => {
    const document = JSON.parse(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
        vertices: square,
        appearance: { textures: [{ type: "JPG", image: "a.jpg", wrapMode: "" }] },
        CityObjects: {},
      }),
    );
    assert.deepEqual(parseCityJson(JSON.stringify(document)).textures, [
      { image: "a.jpg", wrap: null },
    ]);
  });

  it("leaves a face untextured when its coordinates are incomplete", () => {
    for (const values of [[[[null]]], [[[0, 0, 1, 2]]], [[[0, 0, 1, 2, 9]]], [[[5, 0, 1, 2, 3]]]]) {
      const face = read(values).objects[0].geometries[0].faces[0];
      assert.equal(face.texture, undefined);
    }
  });

  it("keeps an entry without an image as null so indices still line up", () => {
    const document = JSON.parse(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
        vertices: square,
        appearance: { textures: [{ type: "JPG" }, { type: "JPG", image: "a.jpg" }] },
        CityObjects: {},
      }),
    );
    assert.deepEqual(parseCityJson(JSON.stringify(document)).textures, [
      null,
      { image: "a.jpg", wrap: null },
    ]);
    document.appearance.textures = [{ type: "JPG" }];
    assert.equal(parseCityJson(JSON.stringify(document)).textures, undefined);
  });

  it("honors a default texture theme named with an empty string", () => {
    const model = parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
        vertices: square,
        appearance: {
          textures: [
            { type: "JPG", image: "other.jpg" },
            { type: "JPG", image: "chosen.jpg" },
          ],
          "default-theme-texture": "",
          "vertices-texture": [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
          ],
        },
        CityObjects: {
          a: {
            type: "Building",
            geometry: [
              {
                type: "MultiSurface",
                lod: "2",
                boundaries: [[[0, 1, 2, 3]]],
                texture: {
                  other: { values: [[[0, 0, 1, 2, 3]]] },
                  "": { values: [[[1, 0, 1, 2, 3]]] },
                },
              },
            ],
          },
        },
      }),
    );
    assert.equal(model.objects[0].geometries[0].faces[0].texture?.index, 1);
  });
});
