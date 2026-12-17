import assert from "node:assert/strict";
import { it } from "node:test";
import { createArcgisZarrLayer, openArcgisZarrGrid } from "../packages/map/src/arcgis-zarr";
import { compileArcgisLayer } from "../packages/map/src/arcgis-layers";
import {
  registerZarrHeaders,
  registerZarrStore,
  readNativeZarrDimensions,
  repositoryKey,
  shareRepositoryOpen,
  __resetIcechunkRepositoriesForTests,
} from "../packages/map/src/zarr-source";
import type { ArcgisSdk } from "../packages/map/src/arcgis-sdk";
import { geojsonLayer } from "./helpers/layer-fixtures";

it("validates authenticated headers for an already-open Zarr store", async () => {
  const layer = geojsonLayer({
    type: "zarr",
    source: { url: "http://example.test/cube.zarr", variable: "air" },
  });
  registerZarrHeaders(layer.id, { Authorization: "Bearer token" });
  try {
    await assert.rejects(
      readNativeZarrDimensions(layer, {
        get: async () => {
          throw new Error("the insecure store must not be read");
        },
      }),
      /Authenticated Zarr requests require HTTPS/,
    );
  } finally {
    registerZarrHeaders(layer.id, undefined);
  }
});

it("compares kerchunk manifests by identity without serializing their contents", () => {
  const refs = {
    toJSON() {
      throw new Error("manifest must not be serialized");
    },
  };
  const layer = geojsonLayer({
    type: "zarr",
    source: { url: "https://example.test/data.json", variable: "air", kerchunkRefs: refs },
  });
  const signature = (source: typeof layer.source) => {
    const plan = compileArcgisLayer({ ...layer, source });
    if (plan.kind !== "zarr") throw new Error("Expected Zarr");
    return plan.renderSignature;
  };
  assert.equal(signature(layer.source), signature({ ...layer.source, selector: { time: 1 } }));
  assert.notEqual(
    signature(layer.source),
    signature({ ...layer.source, kerchunkRefs: { ...refs } }),
  );
  assert.equal(
    signature(layer.source),
    signature({ ...layer.source, clim: [-20, 40], colormap: "magma" }),
    "cosmetic restyles retain the prepared grid and byte cache",
  );
});

async function verifyCFSlice(backing: "session" | "saved-icechunk") {
  const bytes = new Map<string, Uint8Array>();
  const json = (path: string, value: unknown) =>
    bytes.set(path, new TextEncoder().encode(JSON.stringify(value)));
  function array(
    name: string,
    shape: number[],
    dims: string[],
    values: number[],
    attrs: object = {},
  ) {
    json(`/${name}/.zarray`, {
      zarr_format: 2,
      shape,
      chunks: shape,
      dtype: "<f8",
      fill_value: null,
      order: "C",
      filters: null,
      compressor: null,
    });
    json(`/${name}/.zattrs`, { _ARRAY_DIMENSIONS: dims, ...attrs });
    bytes.set(
      `/${name}/${shape.map(() => 0).join(".")}`,
      new Uint8Array(new Float64Array(values).buffer),
    );
  }
  array("lat", [2], ["lat"], [-45, 45]);
  array("lon", [2], ["lon"], [-90, 90]);
  array("time", [2], ["time"], [0, 1]);
  array("air", [2, 2, 2], ["time", "lat", "lon"], [1, 2, 3, 4, 10, 20, 30, -999], {
    scale_factor: 2,
    add_offset: 10,
    _FillValue: -999,
  });
  const layer = geojsonLayer({
    type: "zarr",
    source: {
      url: "local-zarr://test",
      variable: "air",
      selector: { time: 1 },
      clim: [0, 100],
      colormap: ["#000000", "#ffffff"],
    },
  });
  const reads: string[] = [];
  let failReads = false;
  const reader = {
    get: async (key: string) => {
      if (failReads) throw new Error("Temporary store failure");
      reads.push(key);
      return bytes.get(key);
    },
  };
  let dispose: () => void;
  if (backing === "session") {
    dispose = registerZarrStore(layer.id, reader);
  } else {
    __resetIcechunkRepositoriesForTests();
    layer.source.url = "https://example.org/native-grid#icechunk=release%2Fv1";
    await shareRepositoryOpen(
      repositoryKey("https://example.org/native-grid", "release/v1"),
      async () => reader,
    );
    dispose = __resetIcechunkRepositoriesForTests;
  }
  const abort = new AbortController();
  try {
    const grid = await openArcgisZarrGrid(layer, abort.signal);
    const rgba = await grid.renderTile(0, 0, 0, abort.signal);
    const pixel = (x: number, y: number) =>
      Array.from(rgba.slice((y * 256 + x) * 4, (y * 256 + x) * 4 + 4));
    assert.ok(Math.abs(pixel(64, 64)[0] - 179) <= 1);
    assert.equal(pixel(64, 64)[3], 255);
    assert.ok(Math.abs(pixel(64, 192)[0] - 77) <= 1);
    assert.equal(pixel(192, 64)[3], 0);
    const previousReads = reads.length;
    const earlier = await grid.renderTile(0, 0, 0, abort.signal, { time: 0 });
    assert.notDeepEqual(earlier, rgba);
    assert.equal(reads.length, previousReads, "time stepping reuses axes and cached chunks");
    assert.deepEqual(
      await grid.renderTile(0, 0, 0, abort.signal, { time: { selected: 0, type: "index" } }),
      earlier,
      "an explicit index reads the slice a bare one does",
    );
    await assert.rejects(grid.renderTile(0, 0, 0, abort.signal, { time: 2 }), /in-range/);
    await assert.rejects(
      grid.renderTile(0, 0, 0, abort.signal, { time: { selected: 1, type: "value" } }),
      /in-range/,
    );
    array("nj", [2], ["nj"], [-45, 45]);
    array("ni", [2], ["ni"], [-90, 90]);
    array("custom", [2, 2, 2], ["time", "nj", "ni"], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(
      await readNativeZarrDimensions({
        ...layer,
        source: {
          ...layer.source,
          variable: "custom",
          spatialDimensions: { lat: "nj", lon: "ni" },
        },
      }),
      { time: [0, 1] },
    );
    for (const latitudes of [
      [86, 89],
      [-89, -86],
    ]) {
      array("polarLat", [2], ["polarLat"], latitudes);
      array("polar", [2, 2], ["polarLat", "lon"], [1, 2, 3, 4]);
      const polar = await openArcgisZarrGrid(
        {
          ...layer,
          source: {
            ...layer.source,
            variable: "polar",
            selector: {},
            spatialDimensions: { lat: "polarLat", lon: "lon" },
            crs: "EPSG:4326",
          },
        },
        abort.signal,
      );
      assert.ok(polar.extent[1] <= polar.extent[3]);
      assert.ok(polar.extent[1] >= -85.05112878);
      assert.ok(polar.extent[3] <= 85.05112878);
    }
    array("crossLon", [2], ["crossLon"], [170, 190]);
    array("crossing", [2, 2], ["lat", "crossLon"], [1, 2, 3, 4]);
    const crossing = await openArcgisZarrGrid(
      {
        ...layer,
        source: {
          ...layer.source,
          variable: "crossing",
          selector: {},
          spatialDimensions: { lat: "lat", lon: "crossLon" },
          proj4: "+proj=longlat +datum=WGS84 +no_defs",
        },
      },
      abort.signal,
    );
    assert.equal(crossing.extent[2] - crossing.extent[0], 40);
    array("easting", [2], ["easting"], [500_000, 500_100]);
    array("northing", [2], ["northing"], [4_000_000, 4_000_100]);
    array("projected", [2, 2], ["northing", "easting"], [1, 2, 3, 4]);
    await assert.rejects(
      openArcgisZarrGrid(
        {
          ...layer,
          source: {
            ...layer.source,
            variable: "projected",
            selector: {},
            spatialDimensions: { lat: "northing", lon: "easting" },
          },
        },
        abort.signal,
      ),
      /Specify the CRS/,
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("EPSG resolution must remain offline");
    };
    try {
      const projected = await openArcgisZarrGrid(
        {
          ...layer,
          source: {
            ...layer.source,
            variable: "projected",
            selector: {},
            spatialDimensions: { lat: "northing", lon: "easting" },
            crs: "EPSG:26915",
          },
        },
        abort.signal,
      );
      assert.ok(projected.extent.every(Number.isFinite));
    } finally {
      globalThis.fetch = originalFetch;
    }
    for (const attribute of ["scale_factor", "add_offset"]) {
      array("invalidPacking", [2, 2], ["lat", "lon"], [1, 2, 3, 4], { [attribute]: "invalid" });
      await assert.rejects(
        openArcgisZarrGrid(
          {
            ...layer,
            source: { ...layer.source, variable: "invalidPacking", selector: {} },
          },
          abort.signal,
        ),
        /scale_factor and add_offset must be finite/,
      );
    }
    array("bounded", [2, 3], ["y", "x"], [1, 2, 3, 4, 5, 6]);
    const bounded = await openArcgisZarrGrid(
      {
        ...layer,
        source: {
          ...layer.source,
          variable: "bounded",
          selector: {},
          bounds: [-10, -20, 20, 40],
        },
      },
      abort.signal,
    );
    assert.deepEqual(bounded.extent, [-10, -20, 20, 40]);
    // Exercise the native preparation promise against the real Zarr metadata reader.
    class Native {
      pending?: Promise<unknown>;
      refreshes = 0;
      addResolvingPromise(promise: Promise<unknown>) {
        this.pending = promise;
      }
      refresh() {
        this.refreshes++;
      }
    }
    const sdk = {
      layers: {
        BaseTileLayer: {
          createSubclass(definition: object) {
            Object.assign(Native.prototype, definition);
            return Native;
          },
        },
      },
      Extent: class {
        constructor(props: object) {
          Object.assign(this, props);
        }
      },
      webMercatorUtils: { geographicToWebMercator: (extent: object) => extent },
    } as unknown as ArcgisSdk;
    const native = createArcgisZarrLayer(sdk, layer, {});
    const loading = native.layer as unknown as {
      load(): void;
      pending: Promise<unknown>;
      refreshes: number;
      setStyle(source: typeof layer.source): void;
    };
    try {
      failReads = true;
      loading.load();
      await assert.rejects(loading.pending);
      failReads = false;
      loading.load();
      await loading.pending;
      assert.ok(native.layer.fullExtent);
      loading.setStyle({ ...layer.source, clim: [0, 50] });
      assert.equal(loading.refreshes, 1);
    } finally {
      native.dispose();
    }
    abort.abort();
    await assert.rejects(grid.renderTile(0, 0, 0, abort.signal), { name: "AbortError" });
  } finally {
    dispose();
  }
}

it("renders the selected CF slice with north-up orientation, packing and fill masking", () =>
  verifyCFSlice("session"));
it("reopens a saved Icechunk grid and time axis without a session-registered store", () =>
  verifyCFSlice("saved-icechunk"));

it("reads an int64 CF time axis for the Time Slider", async () => {
  // NOAA OISST's `time` is `<i8` days since 1900, which zarrita reads as
  // BigInt; the reader used to skip it, so the cube offered no time binding.
  const bytes = new Map<string, Uint8Array>();
  const json = (path: string, value: unknown) =>
    bytes.set(path, new TextEncoder().encode(JSON.stringify(value)));
  const meta = (dtype: string, shape: number[]) => ({
    zarr_format: 2,
    shape,
    chunks: shape,
    dtype,
    fill_value: null,
    order: "C",
    filters: null,
    compressor: null,
  });
  json("/time/.zarray", meta("<i8", [2]));
  json("/time/.zattrs", { _ARRAY_DIMENSIONS: ["time"], units: "days since 1900-01-01" });
  bytes.set("/time/0", new Uint8Array(new BigInt64Array([66443n, 66474n]).buffer));
  json("/sst/.zarray", meta("<f8", [2, 1, 1]));
  json("/sst/.zattrs", { _ARRAY_DIMENSIONS: ["time", "lat", "lon"] });
  const layer = geojsonLayer({
    type: "zarr",
    source: { url: "local-zarr://int64-time", variable: "sst" },
  });
  const dispose = registerZarrStore(layer.id, { get: async (key) => bytes.get(key) });
  try {
    assert.deepEqual(await readNativeZarrDimensions(layer), { time: [66443, 66474] });
  } finally {
    dispose();
  }
});

it("leaves out an int64 axis whose values cannot survive Number()", async () => {
  // A datetime64[ns] axis (~1.7e18) would round adjacent timestamps together.
  const bytes = new Map<string, Uint8Array>();
  const json = (path: string, value: unknown) =>
    bytes.set(path, new TextEncoder().encode(JSON.stringify(value)));
  const meta = (dtype: string, shape: number[]) => ({
    zarr_format: 2,
    shape,
    chunks: shape,
    dtype,
    fill_value: null,
    order: "C",
    filters: null,
    compressor: null,
  });
  json("/time/.zarray", meta("<i8", [2]));
  json("/time/.zattrs", { _ARRAY_DIMENSIONS: ["time"] });
  bytes.set(
    "/time/0",
    new Uint8Array(new BigInt64Array([1700000000000000000n, 1700000000000000001n]).buffer),
  );
  json("/sst/.zarray", meta("<f8", [2, 1, 1]));
  json("/sst/.zattrs", { _ARRAY_DIMENSIONS: ["time", "lat", "lon"] });
  const layer = geojsonLayer({
    type: "zarr",
    source: { url: "local-zarr://ns-time", variable: "sst" },
  });
  const dispose = registerZarrStore(layer.id, { get: async (key) => bytes.get(key) });
  try {
    assert.equal(await readNativeZarrDimensions(layer), null);
  } finally {
    dispose();
  }
});

for (const [form, multiscales] of [
  ["ndpyramid datasets", [{ datasets: [{ path: "0" }, { path: "1" }] }]],
  ["a zarr-conventions layout", { layout: [{ asset: "0" }, { asset: "1" }] }],
] as const) {
  it(`reads a pyramid's coordinates from its first level: ${form} (#4108)`, async () => {
    const bytes = new Map<string, Uint8Array>();
    const json = (path: string, value: unknown) =>
      bytes.set(path, new TextEncoder().encode(JSON.stringify(value)));
    const meta = (dtype: string, shape: number[]) => ({
      zarr_format: 2,
      shape,
      chunks: shape,
      dtype,
      fill_value: null,
      order: "C",
      filters: null,
      compressor: null,
    });
    json("/.zgroup", { zarr_format: 2 });
    json("/.zattrs", { multiscales });
    json("/0/month/.zarray", meta("<i4", [2]));
    json("/0/month/.zattrs", { _ARRAY_DIMENSIONS: ["month"] });
    bytes.set("/0/month/0", new Uint8Array(new Int32Array([1, 2]).buffer));
    json("/0/band/.zarray", meta("<U4", [2]));
    json("/0/band/.zattrs", { _ARRAY_DIMENSIONS: ["band"] });
    const labels = ["tavg", "prec"].flatMap((label) => [...label].map((c) => c.charCodeAt(0)));
    bytes.set("/0/band/0", new Uint8Array(new Int32Array(labels).buffer));
    json("/0/climate/.zarray", meta("<f4", [2, 2, 1, 1]));
    json("/0/climate/.zattrs", { _ARRAY_DIMENSIONS: ["band", "month", "y", "x"] });
    const layer = geojsonLayer({
      type: "zarr",
      source: { url: "local-zarr://pyramid", variable: "climate" },
    });
    const dispose = registerZarrStore(layer.id, { get: async (key) => bytes.get(key) });
    try {
      assert.deepEqual(await readNativeZarrDimensions(layer), {
        band: ["tavg", "prec"],
        month: [1, 2],
      });
      await assert.rejects(
        readNativeZarrDimensions({ ...layer, source: { ...layer.source, variable: "missing" } }),
        /Not found/,
      );
    } finally {
      dispose();
    }
  });
}

/** Serve an authenticated pyramid whose metadata carries the given names, and record the requests. */
async function readHostilePyramid(level: string, dimension: string) {
  const documents: Record<string, unknown> = {
    ".zgroup": { zarr_format: 2 },
    ".zattrs": { multiscales: [{ datasets: [{ path: level }] }] },
  };
  const array = {
    zarr_format: 2,
    shape: [1, 1, 1],
    chunks: [1, 1, 1],
    dtype: "<f4",
    fill_value: null,
    order: "C",
    filters: null,
    compressor: null,
  };
  const prefix = level === "0" ? "0/" : "";
  if (level === "0" || level === "") {
    documents[`${prefix}climate/.zarray`] = array;
    documents[`${prefix}climate/.zattrs`] = { _ARRAY_DIMENSIONS: [dimension, "y", "x"] };
  }
  const base = "https://data.example/cube.zarr/";
  const requested: string[] = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    requested.push(url);
    const document = url.startsWith(base) ? documents[url.slice(base.length)] : undefined;
    return document
      ? new Response(JSON.stringify(document))
      : new Response("Not found", { status: 404 });
  }) as typeof fetch;
  const layer = geojsonLayer({
    id: "hostile-zarr",
    type: "zarr",
    source: { url: base.slice(0, -1), variable: "climate" },
  });
  registerZarrHeaders(layer.id, { Authorization: "Bearer token" });
  try {
    const error = await readNativeZarrDimensions(layer).then(
      () => null,
      (reason: unknown) => reason,
    );
    return { error, requested };
  } finally {
    registerZarrHeaders(layer.id, undefined);
    globalThis.fetch = previousFetch;
  }
}

for (const [name, level, dimension] of [
  ["an encoded authority as a level", "%2F%2Fattacker.example/level", "month"],
  ["a parent folder as a level", "../other", "month"],
  ["an encoded authority as a dimension", "", "%2F%2Fattacker.example%2Fmonth"],
  ["a doubly encoded parent folder as a dimension", "", "..%252Fother.zarr%252Fmonth"],
] as const) {
  it(`keeps authenticated reads inside the store given ${name} (#4136)`, async () => {
    const { error, requested } = await readHostilePyramid(level, dimension);
    assert.ok(error instanceof Error);
    assert.ok(requested.length > 0);
    assert.deepEqual(
      requested.filter((url) => !url.startsWith("https://data.example/cube.zarr/")),
      [],
    );
  });
}

it("still reads an ordinary authenticated pyramid (#4136)", async () => {
  const { error, requested } = await readHostilePyramid("0", "month");
  assert.equal(error, null);
  assert.ok(requested.includes("https://data.example/cube.zarr/0/month/.zarray"));
});
