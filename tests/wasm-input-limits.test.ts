import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import type { GeoLibreLayer } from "@geolibre/core";
import {
  MAX_WASM_BINARY_INPUT_BYTES,
  MAX_WASM_RASTER_INPUT_BYTES,
  MAX_WASM_RASTER_SAMPLES,
  WasmInputTooLargeError,
  inspectTiffDimensions,
  readBoundedResponseBytes,
  validateWasmBinaryInput,
} from "@geolibre/processing/wasm-input-limits";
import { fetchLayerBytes, layerPath } from "../apps/geolibre-desktop/src/lib/whitebox-layer-inputs";
import { resolveRunInputs } from "../apps/geolibre-desktop/src/lib/processing-dialog-model";
import { LAYER_TOKEN_PREFIX } from "../apps/geolibre-desktop/src/lib/processing-params";

/** Build a minimal classic TIFF header with ImageWidth, ImageLength, and optional SamplesPerPixel. */
function buildClassicTiffHeader(
  width: number,
  height: number,
  options: { littleEndian?: boolean; samplesPerPixel?: number } = {},
): Uint8Array {
  const le = options.littleEndian ?? true;
  const tags: Array<[number, number, number]> = [
    [256, 4, width],
    [257, 4, height],
  ];
  if (options.samplesPerPixel !== undefined) {
    tags.push([277, 3, options.samplesPerPixel]);
  }
  const bytes = new Uint8Array(8 + 2 + tags.length * 12 + 4);
  const view = new DataView(bytes.buffer);
  bytes[0] = le ? 0x49 : 0x4d;
  bytes[1] = le ? 0x49 : 0x4d;
  view.setUint16(2, 42, le);
  view.setUint32(4, 8, le);
  view.setUint16(8, tags.length, le);
  tags.forEach(([tag, type, value], i) => {
    const off = 10 + i * 12;
    view.setUint16(off, tag, le);
    view.setUint16(off + 2, type, le);
    view.setUint32(off + 4, 1, le);
    if (type === 3) view.setUint16(off + 8, value, le);
    else view.setUint32(off + 8, value, le);
  });
  return bytes;
}

/** Build a minimal BigTIFF (version 43) header with ImageWidth, ImageLength, and SamplesPerPixel. */
function buildBigTiffHeader(width: number, height: number, samplesPerPixel = 1): Uint8Array {
  const tags: Array<[number, number, number]> = [
    [256, 4, width],
    [257, 4, height],
    [277, 3, samplesPerPixel],
  ];
  const bytes = new Uint8Array(16 + 8 + tags.length * 20 + 8);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x49;
  bytes[1] = 0x49;
  view.setUint16(2, 43, true);
  view.setUint16(4, 8, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, 16, true);
  view.setUint32(16, tags.length, true);
  tags.forEach(([tag, type, value], i) => {
    const off = 24 + i * 20;
    view.setUint16(off, tag, true);
    view.setUint16(off + 2, type, true);
    view.setUint32(off + 4, 1, true);
    if (type === 3) view.setUint16(off + 12, value, true);
    else view.setUint32(off + 12, value, true);
  });
  return bytes;
}

function rasterLayer(overrides: Partial<GeoLibreLayer> = {}): GeoLibreLayer {
  return {
    id: "dem-1",
    name: "Swiss DEM",
    type: "cog",
    visible: true,
    opacity: 1,
    source: { url: "https://example.com/dem.tif" },
    metadata: {},
    ...overrides,
  } as GeoLibreLayer;
}

describe("inspectTiffDimensions", () => {
  it("reads classic little-endian and big-endian TIFF headers", () => {
    assert.deepEqual(inspectTiffDimensions(buildClassicTiffHeader(4096, 2048)), {
      width: 4096,
      height: 2048,
      samplesPerPixel: 1,
    });
    assert.deepEqual(
      inspectTiffDimensions(
        buildClassicTiffHeader(1000, 500, { littleEndian: false, samplesPerPixel: 3 }),
      ),
      { width: 1000, height: 500, samplesPerPixel: 3 },
    );
  });

  it("reads BigTIFF headers", () => {
    assert.deepEqual(inspectTiffDimensions(buildBigTiffHeader(50_000, 40_000, 1)), {
      width: 50_000,
      height: 40_000,
      samplesPerPixel: 1,
    });
  });

  it("returns null for non-TIFF or truncated bytes", () => {
    assert.equal(inspectTiffDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null);
    assert.equal(inspectTiffDimensions(new Uint8Array(4)), null);
  });
});

describe("validateWasmBinaryInput", () => {
  it("allows small valid GeoTIFF inputs", () => {
    const smallTiff = buildClassicTiffHeader(2048, 2048, { samplesPerPixel: 1 });
    assert.doesNotThrow(() => validateWasmBinaryInput(smallTiff, "raster_in", "input"));
  });

  it("rejects compressed GeoTIFFs whose decoded sample count exceeds MAX_WASM_RASTER_SAMPLES", () => {
    const hugeDimsTiff = buildBigTiffHeader(20_000, 20_000, 1); // 400M samples in a tiny buffer
    assert.throws(
      () => validateWasmBinaryInput(hugeDimsTiff, "raster_in", "dem"),
      (error: unknown) => {
        assert.ok(error instanceof WasmInputTooLargeError);
        assert.equal(error.limitSamples, MAX_WASM_RASTER_SAMPLES);
        assert.equal(error.actualSamples, 400_000_000);
        assert.match(error.message, /Python sidecar/i);
        return true;
      },
    );
  });

  it("rejects binary inputs exceeding the byte limit", () => {
    // Simulate an oversized byteLength via a lightweight Proxy view without allocating >1 GiB.
    const fakeHuge = new Proxy(new Uint8Array(16), {
      get(target, prop, receiver) {
        if (prop === "byteLength") return MAX_WASM_RASTER_INPUT_BYTES + 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.throws(
      () => validateWasmBinaryInput(fakeHuge, "raster_in", "dem"),
      (error: unknown) => {
        assert.ok(error instanceof WasmInputTooLargeError);
        assert.equal(error.limitBytes, MAX_WASM_RASTER_INPUT_BYTES);
        return true;
      },
    );

    const fakeHugeLidar = new Proxy(new Uint8Array(16), {
      get(target, prop, receiver) {
        if (prop === "byteLength") return MAX_WASM_BINARY_INPUT_BYTES + 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.throws(
      () => validateWasmBinaryInput(fakeHugeLidar, "lidar_in", "cloud"),
      WasmInputTooLargeError,
    );
  });
});

describe("readBoundedResponseBytes", () => {
  it("rejects upfront when Content-Length exceeds maxBytes without reading body", async () => {
    let bodyRead = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          bodyRead = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(stream, {
      status: 200,
      headers: { "content-length": String(2 * 1024 * 1024 * 1024) },
    });
    await assert.rejects(
      () => readBoundedResponseBytes(response, 1024, "dem"),
      WasmInputTooLargeError,
    );
    assert.equal(bodyRead, false);
  });

  it("aborts streaming when chunks exceed maxBytes without Content-Length", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls <= 10) controller.enqueue(new Uint8Array(512));
        else controller.close();
      },
    });
    const response = new Response(stream, { status: 200 });
    await assert.rejects(
      () => readBoundedResponseBytes(response, 1024, "dem"),
      WasmInputTooLargeError,
    );
    assert.ok(pulls <= 3);
  });
});

describe("whitebox-layer-inputs (#3987)", () => {
  it("prefers metadata.localFilePath over bare sourcePath in layerPath", () => {
    const desktopRaster = rasterLayer({
      sourcePath: "dem.tif",
      source: { url: "http://asset.localhost/C:/data/dem.tif" },
      metadata: { localFilePath: "C:\\data\\dem.tif" },
    });
    assert.equal(layerPath(desktopRaster), "C:\\data\\dem.tif");
  });

  it("propagates WasmInputTooLargeError from fetchLayerBytes and resolveRunInputs", async (t: TestContext) => {
    t.mock.method(globalThis, "fetch", async () => {
      return new Response(null, {
        status: 200,
        headers: { "content-length": String(1_500_000_000) },
      });
    });

    const layer = rasterLayer({
      metadata: { localBytesUrl: "blob:https://geolibre.app/large-dem" },
    });

    await assert.rejects(
      () => fetchLayerBytes(layer, { maxBytes: MAX_WASM_RASTER_INPUT_BYTES, inputName: "input" }),
      WasmInputTooLargeError,
    );

    const resolved = await resolveRunInputs({
      tool: {
        id: "viewshed",
        display_name: "Viewshed",
        category: "Terrain Analysis",
        summary: "Compute viewshed",
        params: [
          {
            name: "input",
            description: "Input DEM",
            kind: "raster_in",
            required: true,
          },
        ],
      },
      values: { input: `${LAYER_TOKEN_PREFIX}${layer.id}` },
      layers: [layer],
      runLocal: true,
      browsedInputs: new Map(),
      parameterLabel: (param) => param.name,
      fetchLayerBytes,
      t: ((key: string) => key) as never,
    });

    assert.equal(resolved.ok, false);
    if (!resolved.ok) {
      assert.match(resolved.error, /exceeds the 256 MiB limit/i);
      assert.match(resolved.error, /Python sidecar/i);
    }
  });
});
