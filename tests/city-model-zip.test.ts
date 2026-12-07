import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import type { TFunction } from "i18next";
import { readCityArchive } from "../apps/geolibre-desktop/src/components/layout/add-data/cityjson-add";
import {
  archiveImagePath,
  CITY_TEXTURE_MAX_BYTES,
  CITY_TEXTURE_MAX_IMAGES,
  isCityModelArchive,
  isZipData,
  isZipName,
  readArchiveImages,
  readArchiveModel,
} from "../apps/geolibre-desktop/src/lib/city-model-zip";
import {
  CityJsonError,
  CITYJSON_MAX_BYTES,
  parseCityJson,
} from "../apps/geolibre-desktop/src/lib/cityjson";
import { cityJsonSurfaces } from "../apps/geolibre-desktop/src/lib/cityjson-surfaces";

const t = ((key: string) => key) as unknown as TFunction;

const model = JSON.stringify({
  type: "CityJSON",
  version: "2.0",
  transform: { scale: [1, 1, 1], translate: [0, 0, 0] },
  vertices: [
    [0, 0, 0],
    [1, 0, 0],
    [1, 1, 0],
  ],
  CityObjects: {
    b: {
      type: "Building",
      geometry: [{ type: "MultiSurface", lod: "2", boundaries: [[[0, 1, 2]]] }],
    },
  },
});

const zip = (files: Record<string, string>) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));

/** Two archives as one, keeping every entry, so a name can be there twice. */
function mergeZips(first: Uint8Array, second: Uint8Array): Uint8Array {
  const parts = (bytes: Uint8Array) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = bytes.length - 22;
    const offset = view.getUint32(end + 16, true);
    return {
      local: bytes.slice(0, offset),
      directory: bytes.slice(offset, offset + view.getUint32(end + 12, true)),
      count: view.getUint16(end + 10, true),
    };
  };
  const [a, b] = [parts(first), parts(second)];
  const directory = new Uint8Array(a.directory.length + b.directory.length);
  directory.set(a.directory);
  directory.set(b.directory, a.directory.length);
  // The second archive's entries now start after the first one's.
  const view = new DataView(directory.buffer);
  for (let at = a.directory.length; at < directory.length;) {
    view.setUint32(at + 42, view.getUint32(at + 42, true) + a.local.length, true);
    at +=
      46 +
      view.getUint16(at + 28, true) +
      view.getUint16(at + 30, true) +
      view.getUint16(at + 32, true);
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, a.count + b.count, true);
  end.setUint16(10, a.count + b.count, true);
  end.setUint32(12, directory.length, true);
  end.setUint32(16, a.local.length + b.local.length, true);
  return Uint8Array.from([...a.local, ...b.local, ...directory, ...new Uint8Array(end.buffer)]);
}

/** The archive with an entry marked as compressed by BZIP2 (method 12), which can't be unpacked. */
function asBzip2(archive: Uint8Array, entry: string): Uint8Array {
  const marked = archive.slice();
  const view = new DataView(marked.buffer);
  for (let at = 0; at + 46 < marked.length; at += 1) {
    const signature = view.getUint32(at, true);
    // The method, the name's length and the name sit at other places in each header.
    const [method, length, nameAt] =
      signature === 0x04034b50 ? [8, 26, 30] : signature === 0x02014b50 ? [10, 28, 46] : [0, 0, 0];
    const name = new TextDecoder().decode(
      marked.subarray(at + nameAt, at + nameAt + view.getUint16(at + length, true)),
    );
    if (nameAt && name === entry) view.setUint16(at + method, 12, true);
  }
  return marked;
}

/** The archive with the compressed data of an entry damaged, so that unpacking it fails. */
function damaged(archive: Uint8Array, entry: string): Uint8Array {
  const marked = archive.slice();
  const view = new DataView(marked.buffer);
  for (let at = 0; at + 30 < marked.length; at += 1) {
    if (view.getUint32(at, true) !== 0x04034b50) continue;
    const length = view.getUint16(at + 26, true);
    const name = new TextDecoder().decode(marked.subarray(at + 30, at + 30 + length));
    // A block type no deflate stream may use.
    if (name === entry) marked[at + 30 + length + view.getUint16(at + 28, true)] = 0x07;
  }
  return marked;
}

/** A reader of byte ranges over an archive, as a dropped file offers it. */
const ranges = (bytes: Uint8Array) => async (offset: number, length: number) =>
  bytes.slice(offset, offset + length);

const isArchive = (name: string, bytes: Uint8Array, size = bytes.byteLength) =>
  isCityModelArchive(name, () => size, ranges(bytes), CITYJSON_MAX_BYTES);

describe("isZipData", () => {
  it("recognizes the start of an archive", () => {
    assert.equal(isZipData(zip({ "a.txt": "x" })), true);
    assert.equal(isZipData(zipSync({})), true);
    assert.equal(isZipData(strToU8("{}")), false);
    assert.equal(isZipData(new Uint8Array()), false);
  });
});

describe("readArchiveModel", () => {
  const read = (files: Record<string, string>) => readArchiveModel(zip(files), CITYJSON_MAX_BYTES);

  it("takes a model by its name before one it has to look into", () => {
    const found = read({ "a/other.json": model, "b/town.city.json": model, "c/notes.txt": "x" });
    assert.equal(found.entry, "b/town.city.json");
    assert.equal(found.text, model);
  });

  it("takes the file nearest the root, then the first by name", () => {
    assert.equal(read({ "deep/er/z.city.json": model, "y.city.json": model }).entry, "y.city.json");
    assert.equal(read({ "b.city.json": model, "a.city.json": model }).entry, "a.city.json");
  });

  it("looks into a plain .json for the type it declares", () => {
    assert.equal(read({ "plain.json": '{"a":1}', "town.json": model }).entry, "town.json");
    const gml = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0"/>`;
    assert.equal(read({ "scene.xml": gml }).entry, "scene.xml");
  });

  it("takes a .gml only when it declares CityGML", () => {
    const gml = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0"/>`;
    assert.equal(read({ "notes.gml": "<notes/>", "town.json": model }).entry, "town.json");
    assert.equal(read({ "notes.gml": "<notes/>", "scene.gml": gml }).entry, "scene.gml");
  });

  it("leaves GeoJSON alone even when it quotes a CityJSON type", () => {
    const geojson = '{"type":"FeatureCollection","features":[],"note":{"type":"CityJSON"}}';
    assert.equal(read({ "a.json": geojson, "town.json": model }).entry, "town.json");
  });

  it("looks into the first sixteen candidates only", () => {
    const others = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `a${String(index).padStart(2, "0")}.json`,
          "{}",
        ]),
      );
    assert.equal(read({ ...others(15), "z.json": model }).entry, "z.json");
    assert.throws(
      () => read({ ...others(16), "z.json": model }),
      (error) => error instanceof CityJsonError && error.code === "zipNoModel",
    );
  });

  it("leaves out the metadata macOS adds", () => {
    assert.equal(read({ "__MACOSX/a.city.json": "x", "b.city.json": model }).entry, "b.city.json");
  });

  it("refuses an archive without a model, or one that isn't an archive", () => {
    const code = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error instanceof CityJsonError ? error.code : String(error);
      }
      return "none";
    };
    assert.equal(
      code(() => read({ "readme.txt": "x", "data.json": '{"a":1}' })),
      "zipNoModel",
    );
    assert.equal(
      code(() => readArchiveModel(strToU8("not a zip"), CITYJSON_MAX_BYTES)),
      "zip",
    );
  });

  it("takes a .city.json before a .gml, wherever they lie", () => {
    const gml = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0"/>`;
    assert.equal(read({ "a.gml": gml, "deep/b.city.json": model }).entry, "deep/b.city.json");
  });

  it("reads a large .gml, looking only at its start", () => {
    const head = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0">`;
    const large = `${head}<!--${"x".repeat(40 * 1024 * 1024)}--></core:CityModel>`;
    const bytes = zip({ "scene.gml": large });
    assert.equal(readArchiveModel(bytes, CITYJSON_MAX_BYTES).entry, "scene.gml");
  });

  it("does not let unrelated files use up what a model needs", () => {
    const notes = `<notes>${"x".repeat(1000)}</notes>`;
    // The notes use the whole limit, which leaves no room for another file to be looked into.
    assert.equal(
      readArchiveModel(zip({ "notes.gml": notes, "nested/town.city.json": model }), notes.length)
        .entry,
      "nested/town.city.json",
    );
  });

  it("says a .gml past the limit is too large, unless a .city.json is there", () => {
    const code = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error instanceof CityJsonError ? error.code : String(error);
      }
      return "none";
    };
    const head = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0">`;
    const gml = `${head}<!--${"x".repeat(model.length * 2)}--></core:CityModel>`;
    const limit = model.length + 10;
    assert.equal(
      code(() => readArchiveModel(zip({ "a.gml": gml }), limit)),
      "tooLarge",
    );
    assert.equal(
      readArchiveModel(zip({ "a.gml": gml, "z.city.json": model }), limit).entry,
      "z.city.json",
    );
  });

  it("uses the first of two entries with one name, within the limit", () => {
    const twice = mergeZips(
      zip({ "a.city.json": model }),
      zip({ "a.city.json": "x".repeat(model.length * 3) }),
    );
    assert.equal(readArchiveModel(twice, model.length + 10).text, model);
    const others = mergeZips(zip({ "b.json": model }), zip({ "b.json": "x".repeat(10_000) }));
    assert.equal(readArchiveModel(others, model.length + 10).entry, "b.json");
  });

  it("counts the entry it unpacks when a name repeats", () => {
    const size = model.length;
    const twice = mergeZips(
      zip({
        "a.json": "x".repeat(size + 5),
        "b.json": `${model}${" ".repeat(10)}`,
        "z.json": model,
      }),
      zip({ "b.json": "{}" }),
    );
    // The first b.json and a.json together use the budget, so z.json is the model the budget allows.
    assert.equal(readArchiveModel(twice, 2 * size + 10).entry, "z.json");
  });

  it("never unpacks more than an archive declares, whatever it holds", () => {
    const bytes = zip({ "a.city.json": "x".repeat(5000) });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The local header and the central directory both give the size.
    view.setUint32(22, 100, true);
    for (let at = 0; at < bytes.length - 4; at += 1) {
      if (view.getUint32(at, true) === 0x02014b50) view.setUint32(at + 24, 100, true);
    }
    assert.ok(readArchiveModel(bytes, CITYJSON_MAX_BYTES).text.length <= 100);
  });

  it("refuses a named model that unpacks past the limit", () => {
    assert.throws(
      () => readArchiveModel(zip({ "a.city.json": model }), model.length - 1),
      (error) => error instanceof CityJsonError && error.code === "tooLarge",
    );
  });
});

describe("isCityModelArchive", () => {
  it("accepts an archive holding a model", async () => {
    assert.equal(await isArchive("a.zip", zip({ "a.city.json": model })), true);
    assert.equal(await isArchive("a.zip", zip({ "data.json": model })), true);
  });

  it("leaves other archives to their own loaders", async () => {
    assert.equal(await isArchive("a.zip", zip({ "a.city.json": model, "a.shp": "x" })), false);
    assert.equal(await isArchive("a.zip", zip({ "data.json": '{"a":1}' })), false);
    assert.equal(await isArchive("a.zip", zip({ "readme.txt": "x" })), false);
    assert.equal(await isArchive("a.geojson", zip({ "a.city.json": model })), false);
  });

  it("finds a model in a large .gml, as reading it does", async () => {
    const head = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0">`;
    const large = `${head}<!--${"x".repeat(40 * 1024 * 1024)}--></core:CityModel>`;
    assert.equal(await isArchive("a.zip", zip({ "scene.gml": large })), true);
  });

  it("agrees with reading about a model past the first sixteen candidates", async () => {
    const others = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`a${String(index).padStart(2, "0")}.json`, "{}"]),
    );
    assert.equal(await isArchive("a.zip", zip({ ...others, "z.json": model })), false);
    assert.equal(await isArchive("a.zip", zip({ ...others, "z.city.json": model })), true);
  });

  it("takes a .gml that declares CityGML and leaves GeoJSON alone", async () => {
    const gml = `<?xml version="1.0"?><core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0"/>`;
    const geojson = '{"type":"FeatureCollection","features":[],"note":{"type":"CityJSON"}}';
    assert.equal(await isArchive("a.zip", zip({ "scene.gml": gml })), true);
    assert.equal(await isArchive("a.zip", zip({ "notes.gml": "<notes/>" })), false);
    assert.equal(await isArchive("a.zip", zip({ "a.json": geojson })), false);
  });

  it("is false when the size is unknown or the file can't be read", async () => {
    const bytes = zip({ "a.city.json": model });
    assert.equal(
      await isCityModelArchive("a.zip", () => undefined, ranges(bytes), CITYJSON_MAX_BYTES),
      false,
    );
    assert.equal(await isArchive("a.zip", strToU8("not a zip")), false);
  });
});

describe("readCityArchive", () => {
  it("reads the model in an archive", async () => {
    const read = await readCityArchive(zip({ "town.city.json": model }), t);
    assert.equal(read.model.objects.length, 1);
    assert.deepEqual(read.images, { urls: {}, missing: 0, omitted: 0 });
  });

  it("says an empty archive holds no model", async () => {
    await assert.rejects(readCityArchive(zipSync({}), t), {
      message: "addData.cityjson.error.zipNoModel",
    });
  });

  it("translates what is wrong with the archive or the model", async () => {
    await assert.rejects(readCityArchive(zip({ "readme.txt": "x" }), t), {
      message: "addData.cityjson.error.zipNoModel",
    });
    await assert.rejects(readCityArchive(zip({ "bad.city.json": "{" }), t), {
      message: "addData.cityjson.error.invalidJson",
    });
  });
});

/** A model with one textured square for each image named. */
const texturedModel = (...images: string[]) =>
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
      textures: images.map((image) => ({ type: "PNG", image, wrapMode: "wrap" })),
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
            boundaries: images.map(() => [[0, 1, 2, 3]]),
            texture: { visual: { values: images.map((_, index) => [[index, 0, 1, 2, 3]]) } },
          },
        ],
      },
    },
  });

describe("archiveImagePath", () => {
  it("is relative to the model's folder and stays in the archive", () => {
    assert.equal(archiveImagePath("a/b.gml", "tex/x.jpg"), "a/tex/x.jpg");
    assert.equal(archiveImagePath("a/b.gml", "../tex/x.jpg"), "tex/x.jpg");
    assert.equal(archiveImagePath("b.gml", "./x.jpg"), "x.jpg");
    assert.equal(archiveImagePath("a/b.gml", "tex\\x.jpg"), "a/tex/x.jpg");
  });

  it("reads the escapes of the address before resolving it", () => {
    assert.equal(archiveImagePath("a/b.gml", "tex/roof%20tile.png"), "a/tex/roof tile.png");
    assert.equal(archiveImagePath("a/b.gml", "%2e%2e/tex/x.jpg"), "tex/x.jpg");
    // An escape that climbs out, names an absolute path or a URL is refused like its plain form.
    assert.equal(archiveImagePath("b.gml", "%2e%2e/x.jpg"), null);
    assert.equal(archiveImagePath("a/b.gml", "%2Fetc%2Fx.jpg"), null);
    assert.equal(archiveImagePath("a/b.gml", "https%3A%2F%2Fexample.com%2Fx.jpg"), null);
    // A `%` that is no escape stays in the name.
    assert.equal(archiveImagePath("a/b.gml", "100%.png"), "a/100%.png");
  });

  it("never names a file outside the archive", () => {
    for (const image of [
      "https://example.com/x.jpg",
      "file:///x.jpg",
      "/etc/x.jpg",
      "../../x.jpg",
      "",
    ]) {
      assert.equal(archiveImagePath("a/b.gml", image), null);
    }
  });
});

describe("readArchiveImages", () => {
  const bytes = (...values: number[]) => new Uint8Array(values);
  // Bytes that start as an image of each kind, then `values`.
  const png = (...values: number[]) =>
    bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...values);
  const jpg = (...values: number[]) => bytes(0xff, 0xd8, 0xff, ...values);
  const gif = (...values: number[]) => bytes(0x47, 0x49, 0x46, 0x38, ...values);
  const bmp = (...values: number[]) => bytes(0x42, 0x4d, ...values);
  const webp = (...values: number[]) =>
    bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, ...values);
  /** A PNG of `size` bytes: its start, then `fill`. */
  const bigPng = (size: number, fill: number) => {
    const data = new Uint8Array(size).fill(fill);
    data.set(png(), 0);
    return data;
  };
  /** The data URL of a PNG's bytes. */
  const pngUrl = (data: Uint8Array) =>
    `data:image/png;base64,${Buffer.from(data).toString("base64")}`;
  const read = (files: Record<string, Uint8Array>, ...images: string[]) => {
    const archive = zipSync({
      "city/model.city.json": strToU8(texturedModel(...images)),
      ...files,
    });
    const { entry, text } = readArchiveModel(archive, CITYJSON_MAX_BYTES);
    return readArchiveImages(archive, entry, parseCityJson(text));
  };

  it("reads the images the faces use as data URLs, by texture", () => {
    assert.deepEqual(read({ "city/appearance/roof.png": png(1, 2, 3) }, "appearance/roof.png"), {
      urls: { 0: pngUrl(png(1, 2, 3)) },
      missing: 0,
      omitted: 0,
    });
  });

  it("finds an image whatever its case, and takes its type from the extension", () => {
    const found = read({ "city/Appearance/ROOF.JPG": jpg(1) }, "appearance/roof.jpg");
    assert.deepEqual(Object.keys(found.urls), ["0"]);
    assert.ok(found.urls[0].startsWith("data:image/jpeg;base64,"));
  });

  it("counts an image that is missing, of another kind or outside the archive", () => {
    const found = read(
      { "city/a.txt": bytes(1), "city/ok.png": png(1) },
      "ok.png",
      "gone.png",
      "a.txt",
      "https://example.com/x.png",
    );
    assert.deepEqual(Object.keys(found.urls), ["0"]);
    assert.equal(found.missing, 3);
  });

  it("keeps an image whose bytes start as its kind, and counts any other as missing", () => {
    const found = read(
      {
        "city/a.png": png(1),
        "city/b.jpg": jpg(1),
        "city/c.gif": gif(1),
        "city/d.bmp": bmp(1),
        "city/e.webp": webp(1),
        // Bytes that are no image, a kind that is not the name's, and an empty file.
        "city/f.png": bytes(1, 2, 3),
        "city/g.png": jpg(1),
        "city/h.webp": new Uint8Array(0),
        // "RIFF" without "WEBP" is a WAV, say.
        "city/i.webp": bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45),
      },
      "a.png",
      "b.jpg",
      "c.gif",
      "d.bmp",
      "e.webp",
      "f.png",
      "g.png",
      "h.webp",
      "i.webp",
    );
    assert.deepEqual(Object.keys(found.urls), ["0", "1", "2", "3", "4"]);
    assert.equal(found.missing, 4);
    assert.equal(found.omitted, 0);
  });

  it("counts a texture no face uses for nothing", () => {
    const archive = zipSync({
      "m.city.json": strToU8(texturedModel("a.png")),
      "a.png": png(1),
      "unused.png": png(2),
    });
    const model = parseCityJson(texturedModel("a.png"));
    assert.deepEqual(readArchiveImages(archive, "m.city.json", model).urls, {
      0: pngUrl(png(1)),
    });
  });

  it("opens the model whose image is compressed in a way that can't be unpacked", () => {
    const archive = asBzip2(
      zipSync({
        "city/model.city.json": [strToU8(texturedModel("a.png", "b.png")), { level: 0 }],
        "city/a.png": [png(1), { level: 0 }],
        "city/b.png": png(2),
      }),
      "city/a.png",
    );
    const { entry, text } = readArchiveModel(archive, CITYJSON_MAX_BYTES);
    const found = readArchiveImages(archive, entry, parseCityJson(text));
    assert.deepEqual(Object.keys(found.urls), ["1"]);
    assert.equal(found.missing, 1);
  });

  it("takes an extension that is a property of every object for no kind of image", () => {
    const found = read(
      { "city/a.constructor": bytes(1), "city/b.toString": bytes(2) },
      "a.constructor",
      "b.toString",
    );
    assert.deepEqual(found.urls, {});
    assert.equal(found.missing, 2);
  });

  it("finds an image whose address is escaped", () => {
    const found = read({ "city/appearance/roof tile.png": png(1) }, "appearance/roof%20tile.png");
    assert.deepEqual(Object.keys(found.urls), ["0"]);
    assert.equal(found.missing, 0);
  });

  it("does not give a texture the image of another spelling when its own entry fails", () => {
    for (const spoil of [damaged, asBzip2]) {
      const archive = spoil(
        zipSync({
          "city/model.city.json": [strToU8(texturedModel("roof.png", "ROOF.PNG")), { level: 0 }],
          "city/roof.png": bigPng(500, 3),
          "city/ROOF.PNG": bigPng(500, 4),
        }),
        "city/roof.png",
      );
      const { entry, text } = readArchiveModel(archive, CITYJSON_MAX_BYTES);
      const found = readArchiveImages(archive, entry, parseCityJson(text));
      assert.deepEqual(Object.keys(found.urls), ["1"]);
      assert.equal(found.missing, 1);
    }
  });

  it("loses only the image of an entry that is damaged", () => {
    const archive = damaged(
      zipSync({
        "city/model.city.json": [strToU8(texturedModel("a.png", "b.png")), { level: 0 }],
        "city/a.png": bigPng(500, 3),
        "city/b.png": bigPng(500, 4),
      }),
      "city/a.png",
    );
    const { entry, text } = readArchiveModel(archive, CITYJSON_MAX_BYTES);
    const found = readArchiveImages(archive, entry, parseCityJson(text));
    assert.deepEqual(Object.keys(found.urls), ["1"]);
    assert.equal(found.missing, 1);
  });

  it("takes only the first entry of a name, even when it can't be unpacked", () => {
    const first = asBzip2(
      zipSync({
        "city/model.city.json": strToU8(texturedModel("roof.png")),
        "city/roof.png": png(1),
      }),
      "city/roof.png",
    );
    const archive = mergeZips(first, zipSync({ "city/roof.png": png(2) }));
    const { entry, text } = readArchiveModel(archive, CITYJSON_MAX_BYTES);
    const found = readArchiveImages(archive, entry, parseCityJson(text));
    assert.deepEqual(found.urls, {});
    assert.equal(found.missing, 1);
  });

  it("gives each texture its own entry when names differ only in case", () => {
    const found = read(
      { "city/roof.png": png(1), "city/ROOF.PNG": png(2) },
      "roof.png",
      "ROOF.PNG",
    );
    assert.equal(found.urls[0], pngUrl(png(1)));
    assert.equal(found.urls[1], pngUrl(png(2)));
  });

  it("does not count another kind of file toward the limit of images", () => {
    const refs = Array.from({ length: CITY_TEXTURE_MAX_IMAGES }, (_, index) => `n${index}.txt`);
    const files = Object.fromEntries(refs.map((name) => [`city/${name}`, png(1)]));
    const found = read({ ...files, "city/roof.png": png(1) }, ...refs, "roof.png");
    assert.deepEqual(Object.keys(found.urls), [String(CITY_TEXTURE_MAX_IMAGES)]);
    assert.equal(found.missing, CITY_TEXTURE_MAX_IMAGES);
    assert.equal(found.omitted, 0);
  });

  it("keeps an image found when another entry of the name differs in case", () => {
    const names = Array.from(
      { length: CITY_TEXTURE_MAX_IMAGES - 1 },
      (_, index) => `t${index}.png`,
    );
    const files = Object.fromEntries(names.map((name) => [`city/${name}`, png(1)]));
    // roof.png takes the last place; ROOF.PNG, after it, finds none.
    const found = read(
      { ...files, "city/roof.png": png(1), "city/ROOF.PNG": png(2) },
      ...names,
      "roof.png",
    );
    assert.equal(Object.keys(found.urls).length, CITY_TEXTURE_MAX_IMAGES);
    assert.equal(found.omitted, 0);
  });

  it("keeps one copy of an image many textures name, within the limit of data", () => {
    const image = bigPng(8 * 1024 * 1024, 7);
    const names = Array.from({ length: 12 }, () => "big.png");
    const found = read({ "city/big.png": image }, ...names);
    const urls = Object.values(found.urls);
    assert.ok(urls.length > 0 && urls.length < names.length);
    assert.equal(new Set(urls).size, 1);
    assert.equal(found.omitted, names.length - urls.length);
    assert.ok(urls.length * urls[0].length <= CITY_TEXTURE_MAX_BYTES);
  });

  it("gives a texture the first of the entries whose names differ only in case", () => {
    const found = read({ "city/roof.png": png(1), "city/ROOF.png": png(2) }, "Roof.png");
    assert.equal(found.urls[0], pngUrl(png(1)));
  });

  it("leaves out the images past the limit", () => {
    const names = Array.from(
      { length: CITY_TEXTURE_MAX_IMAGES + 2 },
      (_, index) => `t${index}.png`,
    );
    const files = Object.fromEntries(names.map((name) => [`city/${name}`, png(1)]));
    const found = read(files, ...names);
    assert.equal(Object.keys(found.urls).length, CITY_TEXTURE_MAX_IMAGES);
    assert.equal(found.omitted, 2);
  });
});

describe("textured city surfaces", () => {
  const model = parseCityJson(texturedModel("roof.png"));

  it("keeps the triangles and coordinates of a face whose image is at hand", () => {
    const [feature] = cityJsonSurfaces(model, undefined, true, new Set([0])).other.features;
    const [texture] = feature.geometry.faceTextures ?? [];
    assert.equal(texture?.image, 0);
    assert.equal(texture?.uv.length, 4);
    assert.equal(texture?.triangles.length, 6);
    assert.ok(texture?.triangles.every((place) => place >= 0 && place < 4));
  });

  it("leaves a face untextured without its image", () => {
    const [feature] = cityJsonSurfaces(model).other.features;
    assert.equal(feature.geometry.faceTextures, undefined);
    const other = cityJsonSurfaces(model, undefined, true, new Set([1])).other.features[0];
    assert.equal(other.geometry.faceTextures, undefined);
  });

  it("triangulates a face whatever its size and its place", () => {
    const triangles = (scale: number, shift: number) => {
      const small = parseCityJson(
        JSON.stringify({
          ...JSON.parse(texturedModel("roof.png")),
          transform: { scale: [scale, scale, scale], translate: [shift, shift, 0] },
        }),
      );
      return cityJsonSurfaces(small, undefined, true, new Set([0])).other.features[0].geometry
        .faceTextures?.[0]?.triangles.length;
    };
    for (const [scale, shift] of [
      [0.001, 0],
      [1000, 0],
      [0.001, 5_700_000],
      [1, -5_700_000],
    ]) {
      assert.equal(triangles(scale, shift), 6);
    }
  });

  it("knows a ZIP by its name, whatever its case", () => {
    assert.equal(isZipName("a/town.zip"), true);
    assert.equal(isZipName("TOWN.ZIP"), true);
    assert.equal(isZipName("town.zip.json"), false);
  });
});
