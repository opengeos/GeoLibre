import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import { parseCityJson } from "../apps/geolibre-desktop/src/lib/cityjson";
import { cityJsonSurfaces } from "../apps/geolibre-desktop/src/lib/cityjson-surfaces";
import { buildElevation3dLayers } from "../packages/plugins/src/plugins/deckgl-viz/elevation";
import { shadeFaces } from "../packages/plugins/src/plugins/deckgl-viz/face-shading";
import {
  textureMeshLayers,
  texturedFaces,
} from "../packages/plugins/src/plugins/deckgl-viz/face-textures";

const URL = "data:image/png;base64,AQID";

/** A wall and a roof, each with the texture its place in `uses` names (null for none). */
const SQUARE_UV = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];
const textured = (
  uses: (number | null)[] = [0, null],
  wrapMode: string | undefined = "wrap",
  uvs: number[][] = SQUARE_UV,
) =>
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
          { type: "PNG", image: "a.png", wrapMode },
          { type: "PNG", image: "b.png", wrapMode },
        ],
        "vertices-texture": uvs,
      },
      CityObjects: {
        a: {
          type: "Building",
          geometry: [
            {
              type: "MultiSurface",
              lod: "2",
              boundaries: uses.map(() => [[0, 1, 2, 3]]),
              semantics: {
                surfaces: [{ type: "WallSurface" }],
                values: uses.map(() => 0),
              },
              texture: {
                visual: {
                  values: uses.map((use) => (use === null ? [null] : [[use, 0, 1, 2, 3]])),
                },
              },
            },
          ],
        },
      },
    }),
  );

const wallsOf = (uses?: (number | null)[], images = new Set([0, 1]), uvs?: number[][]) =>
  cityJsonSurfaces(textured(uses, "wrap", uvs), undefined, true, images).wall as FeatureCollection;

describe("shadeFaces with textures", () => {
  it("gives a face its own texture, and a face without one none", () => {
    const faces = shadeFaces(wallsOf([0, null])).features as { texture?: { image: number } }[];
    assert.equal(faces.length, 2);
    assert.equal(faces[0].texture?.image, 0);
    assert.equal(faces[1].texture, undefined);
  });
});

describe("texturedFaces", () => {
  it("builds a mesh per image from the faces that have one", () => {
    const faces = shadeFaces(wallsOf([0, 0, 1]));
    const { meshes, drawn } = texturedFaces(faces, {
      0: { url: URL, wrap: "wrap" },
      1: { url: URL, wrap: null },
    });
    assert.equal(drawn.size, 3);
    assert.deepEqual(
      meshes.map((mesh) => mesh.image),
      [0, 1],
    );
    // Two squares are four triangles of three corners; one square is two.
    assert.equal(meshes[0].mesh.attributes.positions.value.length, 6 * 3 * 2);
    assert.equal(meshes[0].mesh.attributes.texCoords.value.length, 6 * 2 * 2);
    assert.equal(meshes[1].mesh.attributes.positions.value.length, 6 * 3);
  });

  it("flips the vertical coordinate, as image rows run downwards", () => {
    // V is 0 or 0.25 in the model: drawn as 1 or 0.75.
    const faces = shadeFaces(
      wallsOf([0], undefined, [
        [0, 0],
        [1, 0],
        [1, 0.25],
        [0, 0.25],
      ]),
    );
    const { meshes } = texturedFaces(faces, { 0: { url: URL, wrap: null } });
    const coords = [...meshes[0].mesh.attributes.texCoords.value];
    const verticals = new Set(coords.filter((_, index) => index % 2 === 1));
    assert.deepEqual([...verticals].sort(), [0.75, 1]);
  });

  it("draws only images the layer carries, and only as data URLs", () => {
    const faces = shadeFaces(wallsOf([0, 1]));
    for (const metadata of [
      undefined,
      null,
      {},
      { 0: { url: "https://example.com/x.png" } },
      { 0: { url: 5 } },
      { 0: null },
      // Only the kinds of image the importer emits.
      { 0: { url: "data:image/svg+xml;base64,PHN2Zy8+" } },
      { 0: { url: "data:image/png,not-base64" } },
    ]) {
      const { meshes, drawn } = texturedFaces(shadeFaces(wallsOf([0, 1])), metadata as unknown);
      assert.equal(meshes.length, 0);
      assert.equal(drawn.size, 0);
    }
    const some = texturedFaces(faces, { 1: { url: URL, wrap: null } });
    assert.deepEqual(
      some.meshes.map((mesh) => mesh.image),
      [1],
    );
    assert.equal(some.drawn.size, 1);
  });

  it("leaves out a face whose texture data does not fit its points", () => {
    const faces = shadeFaces(wallsOf([0]));
    const [face] = faces.features as { texture?: { uv: unknown[] } }[];
    face.texture!.uv = face.texture!.uv.slice(1);
    assert.equal(texturedFaces(faces, { 0: { url: URL, wrap: null } }).meshes.length, 0);
  });

  it("leaves out a face with a texture coordinate that has fewer than two numbers", () => {
    for (const pair of [[], [0], [0, "1"], [0, null]]) {
      const faces = shadeFaces(wallsOf([0]));
      const [face] = faces.features as { texture?: { uv: unknown[] } }[];
      face.texture!.uv = face.texture!.uv.map(() => pair);
      const built = texturedFaces(faces, { 0: { url: URL, wrap: null } });
      assert.equal(built.meshes.length, 0);
      assert.equal(built.drawn.size, 0);
    }
  });

  it("builds the meshes again for the same faces with other images", () => {
    const faces = shadeFaces(wallsOf([0, 1]));
    const both = texturedFaces(faces, { 0: { url: URL, wrap: null }, 1: { url: URL, wrap: null } });
    const one = texturedFaces(faces, { 1: { url: URL, wrap: null } });
    assert.equal(both.meshes.length, 2);
    assert.equal(one.meshes.length, 1);
    assert.notEqual(both, one);
  });

  it("keeps the same buffers for the same faces", () => {
    const faces = shadeFaces(wallsOf([0]));
    const metadata = { 0: { url: URL, wrap: null } };
    assert.equal(texturedFaces(faces, metadata), texturedFaces(faces, metadata));
  });
});

describe("textureMeshLayers", () => {
  const props: Record<string, unknown>[] = [];
  class FakeMesh {
    constructor(given: Record<string, unknown>) {
      props.push(given);
    }
  }
  const deck = { meshLayers: { SimpleMeshLayer: FakeMesh } };

  it("draws a layer per image, not pickable, wrapped as its model says", () => {
    props.length = 0;
    for (const [wrap, mode] of [
      ["wrap", "repeat"],
      [null, "repeat"],
      ["mirror", "mirror-repeat"],
      ["clamp", "clamp-to-edge"],
      ["none", "clamp-to-edge"],
    ] as const) {
      props.length = 0;
      const faces = shadeFaces(wallsOf([0]));
      const { meshes } = texturedFaces(faces, { 0: { url: URL, wrap } });
      textureMeshLayers(deck as never, "l", meshes, 0.5);
      assert.equal(props.length, 1);
      assert.equal(props[0].pickable, false);
      assert.equal(props[0].opacity, 0.5);
      assert.deepEqual(props[0].textureParameters, { addressModeU: mode, addressModeV: mode });
      assert.equal(props[0].id, "l-texture-0");
    }
  });
});

describe("a city layer with textures", () => {
  const props: Record<string, unknown>[] = [];
  class FakeLayer {
    constructor(given: Record<string, unknown>) {
      props.push({ ...given, kind: "geojson" });
    }
  }
  class FakeMesh {
    constructor(given: Record<string, unknown>) {
      props.push({ ...given, kind: "mesh" });
    }
  }
  const build = (metadata: Record<string, unknown>) => {
    props.length = 0;
    const layer = {
      id: "l",
      type: "geojson",
      opacity: 1,
      metadata: { shadeFaces: true, ...metadata },
      geojson: wallsOf([0, null]),
      style: { fillColor: "#ff0000", fillOpacity: 1, strokeColor: "#000000", strokeWidth: 0 },
    };
    buildElevation3dLayers(
      {
        layers: { GeoJsonLayer: FakeLayer, IconLayer: FakeLayer },
        meshLayers: { SimpleMeshLayer: FakeMesh },
      } as never,
      layer as never,
    );
    return props.map((entry) => entry.kind);
  };

  it("draws the meshes after the GeoJSON layer, which overlays draw in reverse", () => {
    assert.deepEqual(build({ cityTextures: { 0: { url: URL, wrap: null } } }), ["geojson", "mesh"]);
  });

  it("keeps a textured face invisible, and a plain one filled", () => {
    build({ cityTextures: { 0: { url: URL, wrap: null } } });
    const { data, getFillColor } = props[0] as {
      data: { features: { texture?: unknown }[] };
      getFillColor: (face: unknown) => number[];
    };
    const [withTexture, plain] = data.features;
    assert.equal(withTexture.texture !== undefined, true);
    assert.equal(getFillColor(withTexture)[3], 0);
    assert.ok(getFillColor(plain)[3] > 0);
  });

  it("draws no mesh without the images in the metadata", () => {
    assert.deepEqual(build({}), ["geojson"]);
    assert.deepEqual(build({ cityTextures: "nothing" }), ["geojson"]);
  });
});
