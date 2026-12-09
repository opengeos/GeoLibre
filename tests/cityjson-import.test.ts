import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TFunction } from "i18next";
import { parseCityJson } from "../apps/geolibre-desktop/src/lib/cityjson";
import { CITY_TEXTURE_MAX_BYTES } from "../apps/geolibre-desktop/src/lib/city-model-zip";
import { buildCityJsonLayers } from "../apps/geolibre-desktop/src/components/layout/add-data/cityjson-add";
import {
  buildCityJsonImport,
  cityJsonNotices,
} from "../apps/geolibre-desktop/src/lib/cityjson-import";

/** A box from z 0 to 10: a ground face and a roof face of one building. */
const model = (metadata?: Record<string, unknown>, offset = 0) =>
  parseCityJson(
    JSON.stringify({
      type: "CityJSON",
      version: "2.0",
      transform: { scale: [1, 1, 1], translate: [offset, offset, 0] },
      metadata,
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [1, 1, 0],
        [0, 0, 10],
        [1, 0, 10],
        [1, 1, 10],
      ],
      CityObjects: {
        b: {
          type: "Building",
          geometry: [
            {
              type: "MultiSurface",
              lod: "2",
              boundaries: [[[0, 2, 1]], [[3, 4, 5]]],
              semantics: {
                surfaces: [{ type: "GroundSurface" }, { type: "RoofSurface" }],
                values: [0, 1],
              },
            },
          ],
        },
      },
    }),
  );

describe("buildCityJsonImport", () => {
  it("builds 3D surface layers, assuming longitude/latitude", async () => {
    const built = await buildCityJsonImport(model(), { display: "surfaces" });
    assert.equal(built.code, 4326);
    assert.equal(built.assumedLongitudeLatitude, true);
    assert.deepEqual(
      built.layers.map((layer) => layer.kind),
      ["ground", "roof"],
    );
    assert.ok(built.layers.every((layer) => layer.style.elevation3dEnabled));
    assert.ok(built.layers.every((layer) => layer.metadata.shadeFaces === true));
  });

  it("adds line and point layers, in 3D only beside the surfaces", async () => {
    const wired = parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
        vertices: [
          [0, 0, 0],
          [1, 1, 1],
        ],
        CityObjects: {
          a: {
            type: "GenericCityObject",
            geometry: [
              { type: "MultiLineString", boundaries: [[0, 1]] },
              { type: "MultiPoint", boundaries: [1] },
            ],
          },
        },
      }),
    );
    for (const display of ["surfaces", "footprints"] as const) {
      const built = await buildCityJsonImport(wired, { display });
      assert.deepEqual(
        built.layers.map((layer) => [layer.kind, layer.style.elevation3dEnabled]),
        [
          ["lines", display === "surfaces"],
          ["points", display === "surfaces"],
        ],
      );
    }
  });

  it("draws the chosen level of detail and records it", async () => {
    const triangle = (lod: string) => ({
      type: "MultiSurface",
      lod,
      boundaries: [[[0, 1, 2]]],
    });
    const leveled = parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [0.001, 0.001, 0.001], translate: [0, 0, 0] },
        vertices: [
          [0, 0, 0],
          [1000, 0, 0],
          [0, 1000, 1000],
        ],
        CityObjects: { a: { type: "Building", geometry: [triangle("1"), triangle("2")] } },
      }),
    );
    const built = await buildCityJsonImport(leveled, { display: "surfaces", lod: "1" });
    assert.ok(built.layers.length > 0);
    for (const layer of built.layers) {
      assert.equal(layer.metadata.cityJsonLod, "1");
      assert.ok(layer.geojson.features.every((feature) => feature.properties?.lod === "1"));
    }
  });

  it("converts the heights of lines and points to metres too", async () => {
    const wired = parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        metadata: { referenceSystem: "EPSG:2263" },
        transform: { scale: [1, 1, 1], translate: [1000000, 200000, 0] },
        vertices: [
          [0, 0, 0],
          [1, 1, 3937],
        ],
        CityObjects: {
          a: {
            type: "GenericCityObject",
            geometry: [
              { type: "MultiLineString", boundaries: [[0, 1]] },
              { type: "MultiPoint", boundaries: [1] },
            ],
          },
        },
      }),
    );
    const { layers } = await buildCityJsonImport(wired, { display: "surfaces" });
    assert.deepEqual(
      layers.map((layer) => layer.kind),
      ["lines", "points"],
    );
    // 3937 US survey feet are 1200 m.
    for (const layer of layers) {
      const height = layer.geojson.features[0].properties?.height;
      assert.ok(Math.abs(height - 1200) < 1e-6, `${layer.kind}: ${height}`);
    }
  });

  it("builds extruded footprints", async () => {
    const built = await buildCityJsonImport(model(), { display: "footprints" });
    const [layer] = built.layers;
    assert.equal(layer.kind, "volumes");
    assert.equal(layer.style.extrusionHeightProperty, "roof_height");
  });

  it("prefers the coordinate system the user gives, in its height unit", async () => {
    const named = model({ referenceSystem: "https://www.opengis.net/def/crs/EPSG/0/28992" });
    const built = await buildCityJsonImport(named, { display: "footprints", crs: "EPSG:2263" });
    assert.equal(built.code, 2263);
    assert.equal(built.assumedLongitudeLatitude, false);
    const height = built.layers[0].geojson.features[0].properties?.height;
    assert.ok(Math.abs(height - 12000 / 3937) < 1e-9);
  });

  it("says why a model can't be placed", async () => {
    await assert.rejects(buildCityJsonImport(model(undefined, 100_000), { display: "surfaces" }), {
      code: "missingCrs",
    });
    await assert.rejects(buildCityJsonImport(model(), { display: "surfaces", crs: "nowhere" }), {
      code: "unknownCrs",
      crs: "nowhere",
    });
  });

  for (const display of ["surfaces", "footprints"] as const) {
    it(`sees a cancel made while converting ${display}`, async () => {
      const controller = new AbortController();
      // The last progress call comes right before the conversion.
      const onProgress = (done: number, total: number) => {
        if (done === total) setTimeout(() => controller.abort(), 0);
      };
      await assert.rejects(
        buildCityJsonImport(model(), { display, signal: controller.signal, onProgress }),
        { name: "AbortError" },
      );
    });
  }

  it("builds nothing once cancelled", async () => {
    await assert.rejects(
      buildCityJsonImport(model(), { display: "surfaces", signal: AbortSignal.abort() }),
      { name: "AbortError" },
    );
  });
});

describe("textured surfaces", () => {
  /** A wall and a roof, each with the texture its place in `uses` names. */
  const textured = (uses = [0, 1]) =>
    parseCityJson(
      JSON.stringify({
        type: "CityJSON",
        version: "2.0",
        transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
        vertices: [
          [0, 0, 0],
          [1, 0, 0],
          [1, 1, 0],
          [0, 1, 0],
        ],
        appearance: {
          textures: [
            { type: "PNG", image: "a.png", wrapMode: "wrap" },
            { type: "PNG", image: "b.png" },
          ],
          "vertices-texture": [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
          ],
        },
        CityObjects: {
          b: {
            type: "Building",
            geometry: [
              {
                type: "MultiSurface",
                lod: "2",
                boundaries: [[[0, 1, 2, 3]], [[0, 1, 2, 3]]],
                semantics: {
                  surfaces: [{ type: "WallSurface" }, { type: "RoofSurface" }],
                  values: [0, 1],
                },
                texture: { visual: { values: uses.map((use) => [[use, 0, 1, 2, 3]]) } },
              },
            ],
          },
        },
      }),
    );
  const t = ((key: string, options?: { count?: number }) =>
    `${key}:${options?.count ?? ""}`) as unknown as TFunction;

  it("records the images each layer's faces use, by texture", async () => {
    const urls = { 0: "data:image/png;base64,AQ==" };
    const built = await buildCityJsonImport(textured(), {
      display: "surfaces",
      crs: "EPSG:3857",
      images: { urls, missing: 1, omitted: 0 },
    });
    const byKind = Object.fromEntries(built.layers.map((layer) => [layer.kind, layer.metadata]));
    // Only the wall's image is at hand: the roof's has none, so it records nothing.
    assert.deepEqual(byKind.wall.cityTextures, { 0: { url: urls[0], wrap: "wrap" } });
    assert.equal(byKind.roof.cityTextures, undefined);
  });

  it("bounds the image data the layers hold together, not one by one", async () => {
    // A wall and a roof use one image, and each layer keeps its own copy of it.
    const url = "x".repeat(Math.floor(CITY_TEXTURE_MAX_BYTES * 0.6));
    const images = { urls: { 0: url }, missing: 0, omitted: 0 };
    const options = { display: "surfaces" as const, crs: "EPSG:3857", images };
    const built = await buildCityJsonImport(textured([0, 0]), options);
    const holding = built.layers.filter((layer) => layer.metadata.cityTextures);
    // Two copies would be 120% of the limit: the second layer goes without.
    assert.equal(holding.length, 1);
    assert.equal(built.texturesOmitted, 1);
    assert.ok(JSON.stringify(built.layers).length <= CITY_TEXTURE_MAX_BYTES + 100_000);
    // Its faces keep nothing of an image the layer doesn't carry.
    const bare = built.layers.find((layer) => !layer.metadata.cityTextures)!;
    for (const feature of bare.geojson.features) {
      assert.equal((feature.geometry as { faceTextures?: unknown }).faceTextures, undefined);
    }
    const layers = await buildCityJsonLayers(
      textured([0, 0]),
      { path: "a.zip", name: "a", t },
      options,
    );
    assert.ok(layers.warnings.includes("addData.cityjson.warning.omittedTextures:1"));
  });

  it("tells textures need their images unless a ZIP gave them", async () => {
    const source = { path: "a.json", name: "a", t };
    const surfaces = { display: "surfaces" as const, crs: "EPSG:3857" };
    const without = await buildCityJsonLayers(textured(), source, surfaces);
    assert.ok(without.warnings.includes("addData.cityjson.warning.textures:1"));
    // From a ZIP the images are counted instead, drawn or not.
    for (const draw of [true, false]) {
      const images = { urls: { 0: "data:image/png;base64,AQ==" }, missing: 0, omitted: 0 };
      const withImages = await buildCityJsonLayers(textured(), source, {
        ...surfaces,
        images,
        textures: draw,
      });
      assert.ok(!withImages.warnings.some((warning) => warning.includes("warning.textures")));
    }
  });

  it("leaves the textures out when they are turned off, and says nothing of their images", async () => {
    const images = { urls: { 0: "data:image/png;base64,AQ==" }, missing: 2, omitted: 1 };
    const options = { display: "surfaces" as const, crs: "EPSG:3857", images, textures: false };
    const built = await buildCityJsonImport(textured(), options);
    assert.ok(built.layers.every((layer) => layer.metadata.cityTextures === undefined));
    const layers = await buildCityJsonLayers(textured(), { path: "a.zip", name: "a", t }, options);
    assert.ok(!layers.warnings.some((warning) => warning.includes("Textures:")));
    for (const layer of layers.layers) {
      for (const feature of layer.geojson?.features ?? []) {
        assert.equal((feature.geometry as { faceTextures?: unknown }).faceTextures, undefined);
      }
    }
  });

  it("records no textures without images, or for footprints", async () => {
    for (const options of [
      { display: "surfaces" as const },
      { display: "footprints" as const, images: { urls: { 0: "data:x" }, missing: 0, omitted: 0 } },
    ]) {
      const built = await buildCityJsonImport(textured(), { ...options, crs: "EPSG:3857" });
      assert.ok(built.layers.every((layer) => layer.metadata.cityTextures === undefined));
    }
  });

  it("tells the images that are missing or left out, only for surfaces", async () => {
    const images = { urls: {}, missing: 2, omitted: 1 };
    const source = { path: "a.zip", name: "a", t };
    const surfaces = await buildCityJsonLayers(textured(), source, {
      display: "surfaces",
      crs: "EPSG:3857",
      images,
    });
    assert.ok(surfaces.warnings.includes("addData.cityjson.warning.missingTextures:2"));
    assert.ok(surfaces.warnings.includes("addData.cityjson.warning.omittedTextures:1"));
    const footprints = await buildCityJsonLayers(textured(), source, {
      display: "footprints",
      crs: "EPSG:3857",
      images,
    });
    assert.ok(!footprints.warnings.some((warning) => warning.includes("Textures")));
  });
});

describe("cityJsonNotices", () => {
  const nothing = { hulls: 0, partials: 0, terrainLeftOut: 0, assumedLongitudeLatitude: false };

  it("lists only what was left out or assumed", async () => {
    assert.deepEqual(cityJsonNotices(model().skipped, nothing), []);
    const built = await buildCityJsonImport(model(), { display: "surfaces" });
    assert.deepEqual(cityJsonNotices(model().skipped, built), [{ kind: "assumedCrs", count: 1 }]);
    assert.deepEqual(
      cityJsonNotices(
        { ...model().skipped, instances: 2, textures: true },
        { ...nothing, terrainLeftOut: 3 },
      ),
      [
        { kind: "instances", count: 2 },
        { kind: "terrain", count: 3 },
        { kind: "textures", count: 1 },
      ],
    );
  });
});
