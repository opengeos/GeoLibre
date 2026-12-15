import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  buildInlineZarrRefs,
  buildInlineZarrStore,
  composeColormappedImage,
  composeRgbImage,
  crossesAntimeridian,
  gridBounds,
  gridPixelAt,
  gridValueAt,
  openLocalNetcdf,
  openRemoteNetcdf,
  percentileClim,
  probeRemoteNetcdf,
  type InlineZarrGrid,
} from "../packages/plugins/src/plugins/local-netcdf";
import { KerchunkReferenceStore } from "../packages/plugins/src/plugins/kerchunk-reference-store";

/** Read a test fixture file as an ArrayBuffer. */
function fixture(name: string): ArrayBuffer {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const buf = readFileSync(path);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/** Decode a JSON metadata value from the store. */
async function readJson(
  store: KerchunkReferenceStore,
  key: string,
): Promise<Record<string, unknown>> {
  const bytes = await store.get(key);
  assert.ok(bytes, `missing key ${key}`);
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Decode a store chunk as a little-endian float32 array. */
async function readFloat32(store: KerchunkReferenceStore, key: string): Promise<number[]> {
  const chunk = await store.get(key);
  assert.ok(chunk, `missing key ${key}`);
  return Array.from(new Float32Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 4));
}

/** A small 2x3 float32 grid with 2 lat rows and 3 lon columns. */
function sampleGrid(): InlineZarrGrid {
  return {
    variable: "air",
    ny: 2,
    nx: 3,
    // Row-major: row 0 = [1,2,3], row 1 = [4,5,6].
    data: new Float32Array([1, 2, 3, 4, 5, 6]),
    dtype: "<f4",
    lat: new Float64Array([10, 20]),
    latDtype: "<f8",
    lon: new Float64Array([0, 1, 2]),
    lonDtype: "<f8",
    fillValue: -9999,
    scaleFactor: 0.1,
    addOffset: 5,
  };
}

describe("buildInlineZarrRefs", () => {
  it("emits a valid Zarr v2 group with data + coordinate arrays", async () => {
    const refs = buildInlineZarrRefs(sampleGrid());
    const store = new KerchunkReferenceStore(refs);

    const group = await readJson(store, ".zgroup");
    assert.equal(group.zarr_format, 2);

    const zarray = await readJson(store, "air/.zarray");
    assert.deepEqual(zarray.shape, [2, 3]);
    assert.deepEqual(zarray.chunks, [2, 3]);
    assert.equal(zarray.dtype, "<f4");
    assert.equal(zarray.compressor, null);
    assert.equal(zarray.fill_value, -9999);

    const zattrs = await readJson(store, "air/.zattrs");
    assert.deepEqual(zattrs._ARRAY_DIMENSIONS, ["lat", "lon"]);
    assert.equal(zattrs.scale_factor, 0.1);
    assert.equal(zattrs.add_offset, 5);
  });

  it("round-trips the data chunk bytes", async () => {
    const refs = buildInlineZarrRefs(sampleGrid());
    const store = new KerchunkReferenceStore(refs);

    // Single chunk for a 2-D array is keyed "0.0".
    const chunk = await store.get("air/0.0");
    assert.ok(chunk);
    const values = new Float32Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 4);
    assert.deepEqual(Array.from(values), [1, 2, 3, 4, 5, 6]);
  });

  it("round-trips the lat/lon coordinate arrays", async () => {
    const refs = buildInlineZarrRefs(sampleGrid());
    const store = new KerchunkReferenceStore(refs);

    const latAttrs = await readJson(store, "lat/.zattrs");
    assert.deepEqual(latAttrs._ARRAY_DIMENSIONS, ["lat"]);
    const latChunk = await store.get("lat/0");
    assert.ok(latChunk);
    const lat = new Float64Array(latChunk.buffer, latChunk.byteOffset, latChunk.byteLength / 8);
    assert.deepEqual(Array.from(lat), [10, 20]);

    const lonChunk = await store.get("lon/0");
    assert.ok(lonChunk);
    const lon = new Float64Array(lonChunk.buffer, lonChunk.byteOffset, lonChunk.byteLength / 8);
    assert.deepEqual(Array.from(lon), [0, 1, 2]);
  });

  it("omits scale_factor/add_offset when not provided and defaults fill_value", async () => {
    const grid = sampleGrid();
    delete grid.scaleFactor;
    delete grid.addOffset;
    delete grid.fillValue;
    const refs = buildInlineZarrRefs(grid);
    const store = new KerchunkReferenceStore(refs);

    const zattrs = await readJson(store, "air/.zattrs");
    assert.equal("scale_factor" in zattrs, false);
    assert.equal("add_offset" in zattrs, false);
    const zarray = await readJson(store, "air/.zarray");
    assert.equal(zarray.fill_value, null);
  });

  it("rolls a 0-360 longitude grid to -180..180, reordering data columns", async () => {
    // 1 row, 4 columns at lon 0, 90, 180, 270. Values tag their column.
    const grid: InlineZarrGrid = {
      variable: "air",
      ny: 1,
      nx: 4,
      data: new Float32Array([10, 20, 30, 40]),
      dtype: "<f4",
      lat: new Float64Array([0]),
      latDtype: "<f8",
      lon: new Float64Array([0, 90, 180, 270]),
      lonDtype: "<f8",
    };
    const store = new KerchunkReferenceStore(buildInlineZarrRefs(grid));

    // Split at lon >= 180: columns [180,270] move to the front as [-180,-90].
    const lonChunk = await store.get("lon/0");
    assert.ok(lonChunk);
    const lon = new Float64Array(lonChunk.buffer, lonChunk.byteOffset, lonChunk.byteLength / 8);
    assert.deepEqual(Array.from(lon), [-180, -90, 0, 90]);

    // Data columns follow the same permutation: [30,40,10,20].
    const dataChunk = await store.get("air/0.0");
    assert.ok(dataChunk);
    const values = new Float32Array(
      dataChunk.buffer,
      dataChunk.byteOffset,
      dataChunk.byteLength / 4,
    );
    assert.deepEqual(Array.from(values), [30, 40, 10, 20]);
  });

  it("leaves a -180..180 longitude grid unchanged", async () => {
    const grid: InlineZarrGrid = {
      variable: "air",
      ny: 1,
      nx: 4,
      data: new Float32Array([10, 20, 30, 40]),
      dtype: "<f4",
      lat: new Float64Array([0]),
      latDtype: "<f8",
      lon: new Float64Array([-135, -45, 45, 135]),
      lonDtype: "<f8",
    };
    const store = new KerchunkReferenceStore(buildInlineZarrRefs(grid));
    const lonChunk = await store.get("lon/0");
    assert.ok(lonChunk);
    const lon = new Float64Array(lonChunk.buffer, lonChunk.byteOffset, lonChunk.byteLength / 8);
    assert.deepEqual(Array.from(lon), [-135, -45, 45, 135]);
    const dataChunk = await store.get("air/0.0");
    assert.ok(dataChunk);
    const values = new Float32Array(
      dataChunk.buffer,
      dataChunk.byteOffset,
      dataChunk.byteLength / 4,
    );
    assert.deepEqual(Array.from(values), [10, 20, 30, 40]);
  });

  it("does not roll when the longitude axis contains a non-finite value", async () => {
    const grid: InlineZarrGrid = {
      variable: "air",
      ny: 1,
      nx: 4,
      data: new Float32Array([10, 20, 30, 40]),
      dtype: "<f4",
      lat: new Float64Array([0]),
      latDtype: "<f8",
      // Looks like a 0-360 axis but has a NaN: must be left untouched, not
      // mis-split by the roll.
      lon: new Float64Array([0, 90, NaN, 270]),
      lonDtype: "<f8",
    };
    const store = new KerchunkReferenceStore(buildInlineZarrRefs(grid));
    const dataChunk = await store.get("air/0.0");
    assert.ok(dataChunk);
    const values = new Float32Array(
      dataChunk.buffer,
      dataChunk.byteOffset,
      dataChunk.byteLength / 4,
    );
    assert.deepEqual(Array.from(values), [10, 20, 30, 40]);

    // The longitude coordinate must also be left untouched (no roll).
    const lonChunk = await store.get("lon/0");
    assert.ok(lonChunk);
    const lon = new Float64Array(lonChunk.buffer, lonChunk.byteOffset, lonChunk.byteLength / 8);
    assert.deepEqual(Array.from(lon), [0, 90, NaN, 270]);
  });

  it("emits an integer dtype for integer grids", async () => {
    const grid: InlineZarrGrid = {
      ...sampleGrid(),
      data: new Int16Array([1, 2, 3, 4, 5, 6]),
      dtype: "<i2",
    };
    const refs = buildInlineZarrRefs(grid);
    const store = new KerchunkReferenceStore(refs);
    const chunk = await store.get("air/0.0");
    assert.ok(chunk);
    const values = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 2);
    assert.deepEqual(Array.from(values), [1, 2, 3, 4, 5, 6]);
  });
});

describe("openLocalNetcdf (NetCDF-3)", () => {
  it("lists renderable variables from a classic NetCDF-3 file", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const vars = file.listVariables();
      assert.equal(vars.length, 1);
      assert.equal(vars[0].name, "temp");
      assert.deepEqual(vars[0].dims, ["time", "lat", "lon"]);
      assert.deepEqual(vars[0].shape, [2, 2, 3]);
    } finally {
      file.close();
    }
  });

  it("builds a Zarr store for a selected time slice", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      // time index 1 -> the +10 plane.
      const { refs } = file.buildLayerRefs("temp", { time: 1 });
      const store = new KerchunkReferenceStore(refs);

      const zarray = await readJson(store, "temp/.zarray");
      assert.deepEqual(zarray.shape, [2, 3]);
      assert.equal(zarray.dtype, "<f4");
      assert.equal(zarray.fill_value, -9999);

      assert.deepEqual(await readFloat32(store, "temp/0.0"), [11, 12, 13, 14, 15, 16]);
      assert.deepEqual(await readFloat32(store, "lat/0"), [10, 20]);
    } finally {
      file.close();
    }
  });

  it("defaults the time slice to index 0", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const { refs } = file.buildLayerRefs("temp");
      const store = new KerchunkReferenceStore(refs);
      assert.deepEqual(await readFloat32(store, "temp/0.0"), [1, 2, 3, 4, 5, 6]);
    } finally {
      file.close();
    }
  });

  it("reads every number type the format has", async () => {
    // Written by the netCDF C library's `ncgen`, with each integer type's extremes.
    const file = await openLocalNetcdf(fixture("sample-nc3-types.nc"));
    const expected = {
      b: [-128, -1, 0, 127],
      s: [-32768, -1, 1, 32767],
      i: [-2147483648, -1, 1, 2147483647],
      f: [-1.5, 0.25, 1024.5, -3e8],
      d: [-1.5, 0.1, 1e-300, 1e300],
    };
    try {
      for (const [name, values] of Object.entries(expected)) {
        assert.deepEqual(Array.from(file.readGrid(name).values), values, name);
      }
    } finally {
      file.close();
    }
  });

  it("rejects generic x/y axes without geographic units", async () => {
    // data(y, x) with x/y pixel-index coords and no CF units: must not be
    // mis-read as WGS84 degrees.
    const file = await openLocalNetcdf(fixture("sample-nc3-xy.nc"));
    try {
      assert.throws(() => file.buildLayerRefs("data"), /latitude\/longitude coordinate/i);
    } finally {
      file.close();
    }
  });
});

// Both fixtures come from the netCDF C library (`ncgen -k classic`), so how their
// records are laid out is its reading of the format rather than ours. Both hold
// `short temp(time, lat, lon)` = 100 * step + 1..9 on a 3x3 grid, an odd number
// of shorts, with `time` unlimited. `sample-nc3-record.nc` has two more variables
// over time, `short time(time)` and `byte flag(time, lat, lon)`, so its records
// are padded; in `sample-nc3-lone-record.nc` temp is the only one, so they aren't.
describe("openLocalNetcdf (NetCDF-3 with an unlimited dimension)", () => {
  /** The 3x3 plane holding 1..9 above `base`. */
  const plane = (base: number) => Array.from({ length: 9 }, (_, i) => base + i + 1);

  it("reads every record of each variable", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3-record.nc"));
    try {
      for (const time of [0, 1, 2]) {
        const temp = file.readGrid("temp", { time });
        assert.deepEqual(Array.from(temp.values), plane(100 * time), `temp at ${time}`);
        const flag = file.readGrid("flag", { time });
        assert.deepEqual(Array.from(flag.values), plane(10 * time), `flag at ${time}`);
      }
      assert.deepEqual(
        file.readProfile("temp", { axis: "time", row: 1, column: 2 }).values,
        [6, 106, 206],
      );
    } finally {
      file.close();
    }
  });

  it("reads the unlimited dimension's own coordinate values", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3-record.nc"));
    try {
      assert.deepEqual(file.listAxes("temp"), [{ name: "time", size: 3, values: [5, 6, 7] }]);
    } finally {
      file.close();
    }
  });

  it("reads unpadded records when one variable has all of them", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3-lone-record.nc"));
    try {
      for (const time of [0, 1]) {
        const temp = file.readGrid("temp", { time });
        assert.deepEqual(Array.from(temp.values), plane(100 * time), `temp at ${time}`);
      }
    } finally {
      file.close();
    }
  });

  it("leaves the padding out of a variable with an odd number of shorts", async () => {
    // `short lat(lat)` is three values and two bytes of padding. Read as a fourth
    // value, they made it too long for its dimension, so the grid was refused as
    // having no latitude.
    const file = await openLocalNetcdf(fixture("sample-nc3-lone-record.nc"));
    try {
      assert.deepEqual(Array.from(file.readGrid("temp").lat), [37, 38, 39]);
    } finally {
      file.close();
    }
  });
});

describe("gridBounds", () => {
  it("expands cell centres by half a cell on every side", () => {
    // 3 columns spaced 1 degree apart -> half a cell is 0.5 degrees.
    assert.deepEqual(gridBounds([10, 20], [0, 1, 2]), [-0.5, 5, 2.5, 25]);
  });

  it("reads a descending axis the same as an ascending one", () => {
    assert.deepEqual(gridBounds([20, 10], [2, 1, 0]), [-0.5, 5, 2.5, 25]);
  });

  it("leaves a single-cell axis as a point rather than inventing a width", () => {
    assert.deepEqual(gridBounds([10], [0]), [0, 10, 0, 10]);
  });

  it("clamps to the valid WGS84 ranges", () => {
    const [west, south, east, north] = gridBounds([-89.5, 89.5], [-179.5, 179.5]);
    assert.equal(west, -180);
    assert.equal(south, -90);
    assert.equal(east, 180);
    assert.equal(north, 90);
  });
});

describe("buildInlineZarrStore", () => {
  it("reports the grid's extent alongside the references", () => {
    const { bounds } = buildInlineZarrStore(sampleGrid());
    assert.deepEqual(bounds, [-0.5, 5, 2.5, 25]);
  });

  it("reports the *rolled* extent for a 0-360 longitude grid", () => {
    // Rolling moves the data into -180..180, so the pre-roll 45..315 extent
    // would fly the camera to the wrong place.
    const { bounds } = buildInlineZarrStore({
      ...sampleGrid(),
      nx: 4,
      data: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]),
      lon: new Float64Array([45, 135, 225, 315]),
    });
    assert.deepEqual(bounds, [-180, 5, 180, 25]);
  });
});

describe("percentileClim", () => {
  it("trims outliers off both ends", () => {
    // 0..100 with a single wild outlier: the 2/98 percentiles stay near the bulk.
    const values = new Float32Array([...Array.from({ length: 101 }, (_, i) => i), 1e6]);
    const clim = percentileClim(values);
    assert.ok(clim);
    assert.ok(clim[1] < 1000, `expected the outlier to be trimmed, got ${clim[1]}`);
  });

  it("skips the fill value and applies scale_factor/add_offset", () => {
    const clim = percentileClim(new Float32Array([-9999, 0, 10, -9999]), {
      fillValue: -9999,
      scale: 2,
      offset: 1,
    });
    // Only 0 and 10 survive the fill filter; scaled they span 1..21, and the
    // 2/98 trim pulls each end 2% of the way in.
    assert.deepEqual(clim, [1.4, 20.6]);
  });

  it("returns null for a grid with no spread", () => {
    assert.equal(percentileClim(new Float32Array([7, 7, 7, 7])), null);
    assert.equal(percentileClim(new Float32Array([-9999, -9999]), { fillValue: -9999 }), null);
  });
});

describe("composeRgbImage", () => {
  /** A 2x2 grid whose three channels each run 0..3, on an ascending lat axis. */
  function composition() {
    return {
      ny: 2,
      nx: 2,
      channels: [
        new Float32Array([0, 1, 2, 3]),
        new Float32Array([0, 1, 2, 3]),
        new Float32Array([0, 1, 2, 3]),
      ],
      lat: new Float64Array([10, 20]),
      lon: new Float64Array([0, 1]),
      stretchPercent: 0,
    };
  }

  it("flips an ascending latitude axis so the image is north-up", () => {
    const image = composeRgbImage(composition());
    assert.equal(image.width, 2);
    assert.equal(image.height, 2);
    // Source row 1 (lat 20, the northern one) must be output row 0, so the
    // top-left pixel is the value 2 -> full scale over a 0..3 range is 170.
    assert.equal(image.pixels[0], Math.round((2 / 3) * 255));
    // Output row 1 is source row 0 (lat 10), starting at value 0.
    assert.equal(image.pixels[2 * 4], 0);
  });

  it("leaves a descending latitude axis in place", () => {
    const image = composeRgbImage({
      ...composition(),
      lat: new Float64Array([20, 10]),
    });
    assert.equal(image.pixels[0], 0);
  });

  it("emits image-source corners in NW, NE, SE, SW order", () => {
    const image = composeRgbImage(composition());
    assert.deepEqual(image.bounds, [-0.5, 5, 1.5, 25]);
    assert.deepEqual(image.coordinates, [
      [-0.5, 25],
      [1.5, 25],
      [1.5, 5],
      [-0.5, 5],
    ]);
  });

  it("makes fill and non-finite cells fully transparent", () => {
    const image = composeRgbImage({
      ...composition(),
      channels: [
        new Float32Array([-9999, 1, 2, Number.NaN]),
        new Float32Array([0, 1, 2, 3]),
        new Float32Array([0, 1, 2, 3]),
      ],
      fillValue: -9999,
      // Descending so output rows match source rows and the assertions read
      // straight off the input.
      lat: new Float64Array([20, 10]),
    });
    const alpha = [0, 1, 2, 3].map((i) => image.pixels[i * 4 + 3]);
    assert.deepEqual(alpha, [0, 255, 255, 0]);
  });

  it("stretches each channel over its own range", () => {
    const image = composeRgbImage({
      ...composition(),
      channels: [
        new Float32Array([0, 0, 0, 10]), // red spans 0..10
        new Float32Array([0, 0, 0, 1]), // green spans 0..1
        new Float32Array([5, 5, 5, 5]), // blue is constant
      ],
      lat: new Float64Array([20, 10]),
    });
    assert.deepEqual(image.channelRanges[0], [0, 10]);
    assert.deepEqual(image.channelRanges[1], [0, 1]);
    // The last pixel is each channel's own maximum, so both stretched channels
    // saturate despite their very different native ranges.
    assert.equal(image.pixels[3 * 4], 255);
    assert.equal(image.pixels[3 * 4 + 1], 255);
  });

  it("decimates a grid past maxSize", () => {
    const big = new Float32Array(8 * 8).map((_, i) => i);
    const image = composeRgbImage({
      ny: 8,
      nx: 8,
      channels: [big, big, big],
      lat: new Float64Array(Array.from({ length: 8 }, (_, i) => 20 - i)),
      lon: new Float64Array(Array.from({ length: 8 }, (_, i) => i)),
      maxSize: 4,
    });
    assert.equal(image.width, 4);
    assert.equal(image.height, 4);
  });

  it("rejects anything other than three channels", () => {
    assert.throws(
      () =>
        composeRgbImage({
          ...composition(),
          channels: [new Float32Array([0, 1, 2, 3])],
        }),
      /exactly three channels/i,
    );
  });
});

describe("openLocalNetcdf axes, bounds, and RGB (NetCDF-3)", () => {
  it("reports the leading axes of a cube", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      // The fixture has no `time` coordinate variable, so the axis is reported
      // without values and the picker falls back to a plain index box.
      assert.deepEqual(file.listAxes("temp"), [{ name: "time", size: 2 }]);
      // lat/lon are the spatial pair, never a leading axis.
      assert.deepEqual(
        file.listAxes("temp").map((axis) => axis.name),
        ["time"],
      );
    } finally {
      file.close();
    }
  });

  it("returns the slice's extent and robust color limits", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const { bounds, clim } = file.buildLayerRefs("temp", { time: 1 });
      assert.deepEqual(bounds, [-0.5, 5, 2.5, 25]);
      // The +10 plane runs 11..16; a 2% trim off 6 samples stays inside it.
      assert.ok(clim);
      assert.ok(clim[0] >= 11 && clim[1] <= 16, `unexpected clim ${clim}`);
    } finally {
      file.close();
    }
  });

  it("composes an RGB image from three indices of a leading axis", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const image = file.buildRgbImage("temp", {
        axis: "time",
        indices: [1, 0, 0],
        stretchPercent: 0,
      });
      assert.equal(image.width, 3);
      assert.equal(image.height, 2);
      assert.deepEqual(image.bounds, [-0.5, 5, 2.5, 25]);
      // Red reads the +10 plane (11..16), green and blue the base plane (1..6).
      assert.deepEqual(image.channelRanges[0], [11, 16]);
      assert.deepEqual(image.channelRanges[1], [1, 6]);
      // Every cell is valid data, so nothing is masked out.
      assert.ok(
        Array.from({ length: 6 }, (_, i) => image.pixels[i * 4 + 3]).every((a) => a === 255),
      );
    } finally {
      file.close();
    }
  });

  it("rejects an axis that is not one of the variable's leading dimensions", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      assert.throws(
        () => file.buildRgbImage("temp", { axis: "lat", indices: [0, 1, 0] }),
        /not one of this variable's non-spatial dimensions/i,
      );
    } finally {
      file.close();
    }
  });
});

describe("composeColormappedImage", () => {
  /** A 2x2 grid running 0..3 on a descending (north-first) latitude axis. */
  function composition() {
    return {
      ny: 2,
      nx: 2,
      values: new Float32Array([0, 1, 2, 3]),
      lat: new Float64Array([20, 10]),
      lon: new Float64Array([0, 1]),
      colors: ["#000000", "#ff0000"],
      clim: [0, 3] as [number, number],
    };
  }

  it("maps values across the ramp", () => {
    const image = composeColormappedImage(composition());
    // Two stops with no interpolation: the bottom half picks black, the top red.
    assert.deepEqual([image.pixels[0], image.pixels[1], image.pixels[2]], [0, 0, 0]);
    assert.deepEqual(
      [image.pixels[3 * 4], image.pixels[3 * 4 + 1], image.pixels[3 * 4 + 2]],
      [255, 0, 0],
    );
    assert.deepEqual(image.clim, [0, 3]);
  });

  it("makes fill and non-finite cells transparent, others opaque", () => {
    const image = composeColormappedImage({
      ...composition(),
      values: new Float32Array([-9999, 1, 2, Number.NaN]),
      fillValue: -9999,
    });
    assert.deepEqual(
      [0, 1, 2, 3].map((i) => image.pixels[i * 4 + 3]),
      [0, 255, 255, 0],
    );
  });

  it("derives color limits from the data when none are given", () => {
    const image = composeColormappedImage({
      ...composition(),
      clim: undefined,
      stretchPercent: 0,
      values: new Float32Array([-9999, 4, 8, -9999]),
      fillValue: -9999,
    });
    assert.deepEqual(image.clim, [4, 8]);
  });

  it("applies scale_factor/add_offset before mapping", () => {
    const image = composeColormappedImage({
      ...composition(),
      values: new Float32Array([0, 0, 0, 10]),
      scaleFactor: 2,
      addOffset: 1,
      clim: [1, 21],
    });
    // 0 -> 1 (ramp bottom), 10 -> 21 (ramp top).
    assert.equal(image.pixels[0], 0);
    assert.equal(image.pixels[3 * 4], 255);
  });

  it("flips an ascending latitude axis so the image is north-up", () => {
    const image = composeColormappedImage({
      ...composition(),
      lat: new Float64Array([10, 20]),
    });
    // Source row 1 (lat 20) becomes output row 0, so the top-left value is 2.
    assert.equal(image.pixels[0], 255);
    assert.equal(image.pixels[2 * 4], 0);
  });

  it("reads axis orientation from the finite endpoints, not the raw first and last", () => {
    // A swath-edge artifact leaves NaN in the first latitude centre. Every
    // comparison against NaN is false, so a naive `lat[0] > lat[ny-1]` reads this
    // descending axis as ascending and mirrors the rows — over a `gridBounds`
    // extent computed from the same array, which still comes out right, so the
    // result looks plausible and is upside down.
    const image = composeColormappedImage({
      ...composition(),
      ny: 3,
      values: new Float32Array([0, 1, 2, 3, 4, 5]),
      lat: new Float64Array([Number.NaN, 20, 10]),
      clim: [0, 5],
    });
    // Still north-first: output row 0 must be the source's own first row (0, 1),
    // which sits at the ramp bottom, not the last row (4, 5) at the top.
    assert.equal(image.pixels[0], 0);
    assert.equal(image.pixels[2 * 2 * 4], 255);
  });

  it("emits the same extent and corners as the RGB composer", () => {
    const image = composeColormappedImage(composition());
    assert.deepEqual(image.bounds, [-0.5, 5, 1.5, 25]);
    assert.deepEqual(image.coordinates, [
      [-0.5, 25],
      [1.5, 25],
      [1.5, 5],
      [-0.5, 5],
    ]);
  });

  it("spaces rows evenly in Web Mercator, so each value lands at its own latitude", () => {
    // A 15-75 degree grid of one-degree rows, each row's value its own latitude.
    const ny = 60;
    const lat = new Float64Array(Array.from({ length: ny }, (_, i) => 74.5 - i));
    const image = composeColormappedImage({
      ny,
      nx: 2,
      values: Float32Array.from(Array.from(lat).flatMap((latitude) => [latitude, latitude])),
      lat,
      lon: new Float64Array([0, 1]),
      // One color per value, so a pixel's red channel names its row.
      colors: Array.from({ length: 256 }, (_, i) => `#${i.toString(16).padStart(2, "0")}0000`),
      clim: [0, 255],
    });
    assert.deepEqual(image.coordinates[0], [-0.5, 75]);
    assert.deepEqual(image.coordinates[2], [1.5, 15]);
    // Mercator stretches the northern rows, so the image needs more rows than the grid.
    assert.ok(image.height > ny, `height ${image.height}`);
    const y = (degrees: number) => Math.log(Math.tan(Math.PI / 4 + (degrees * Math.PI) / 360));
    const top = y(75);
    const bottom = y(15);
    for (let row = 0; row < image.height; row++) {
      const centre = top - ((row + 0.5) * (top - bottom)) / image.height;
      const latitude = (Math.atan(Math.sinh(centre)) * 180) / Math.PI;
      // The cell holding this latitude has its centre at floor(latitude) + 0.5,
      // which the ramp rounds to the nearest whole red value.
      const red = image.pixels[row * image.width * 4];
      assert.ok(
        Math.abs(red - (Math.floor(latitude) + 0.5)) <= 0.5,
        `row ${row} at ${latitude.toFixed(2)} drew ${red}`,
      );
    }
  });

  it("gives every grid row a pixel where rounding the Mercator row count would skip one", () => {
    // Mercator needs about 4.1 rows here; four would map the rows as [0, 0, 2, 2]
    // and lose the equator row's distinct value altogether.
    const image = composeColormappedImage({
      ny: 3,
      nx: 2,
      values: new Float32Array([0, 0, 1, 1, 2, 2]),
      lat: new Float64Array([45, 0, -45]),
      lon: new Float64Array([0, 1]),
      colors: ["#000000", "#808080", "#ffffff"],
      clim: [0, 2],
    });
    const reds = Array.from({ length: image.height }, (_, row) => image.pixels[row * 2 * 4]);
    assert.ok(reds.includes(128), `rows drew ${reds}`);
  });

  it("keeps the grid's own rows and extent for a map drawn in another CRS", () => {
    // South first, with a row centred on each pole, which the extent cuts in half.
    const compose = (maxSize?: number) =>
      composeColormappedImage({
        ny: 6,
        nx: 2,
        values: Float32Array.from([0, 1, 2, 3, 4, 5].flatMap((row) => [row, row])),
        lat: new Float64Array([-90, -54, -18, 18, 54, 90]),
        lon: new Float64Array([-90, 90]),
        colors: ["#000000", "#333333", "#666666", "#999999", "#cccccc", "#ffffff"],
        clim: [0, 5],
        maxSize,
        mercatorRows: false,
      });
    const reds = ({ pixels, width, height }: ReturnType<typeof compose>) =>
      Array.from({ length: height }, (_, row) => pixels[row * width * 4]);
    assert.deepEqual(reds(compose()), [0xff, 0xcc, 0x99, 0x66, 0x33, 0]);
    assert.deepEqual(compose().coordinates, [
      [-180, 90],
      [180, 90],
      [180, -90],
      [-180, -90],
    ]);
    // Decimated to two rows, centred on 45 and -45, which are in the 54 degree rows.
    assert.deepEqual(reds(compose(2)), [0xcc, 0x33]);
  });

  it("keeps a thin row cut off at the map's edge on a map in another CRS", () => {
    // The 80 degree row spans 70 to 90 once the extent clips it at the pole. Sized
    // by whole rows alone, three output rows land in the 60, 60 and -60 degree rows
    // and the 80 degree row never draws.
    for (const south of [true, false]) {
      const lat = south ? [-60, 60, 80] : [80, 60, -60];
      const value = (latitude: number) => (latitude === 80 ? 2 : latitude === 60 ? 1 : 0);
      const image = composeColormappedImage({
        ny: 3,
        nx: 2,
        values: Float32Array.from(lat.flatMap((latitude) => [value(latitude), value(latitude)])),
        lat: new Float64Array(lat),
        lon: new Float64Array([-90, 90]),
        colors: ["#000000", "#808080", "#ffffff"],
        clim: [0, 2],
        mercatorRows: false,
      });
      const reds = Array.from({ length: image.height }, (_, row) => image.pixels[row * 2 * 4]);
      assert.equal(reds[0], 0xff, `rows drew ${reds}`);
      assert.ok(reds.includes(0x80) && reds.includes(0), `rows drew ${reds}`);
    }
  });

  for (const [map, mercatorRows] of [
    ["the default map", undefined],
    ["a map in another CRS", false],
  ] as const) {
    it(`draws unevenly spaced rows at their own latitudes on ${map}`, () => {
      // Four degrees apart up to 40 and two past it, as HYCOM's are twice as fine there.
      const half = Array.from({ length: 25 }, (_, i) => (i < 10 ? 4 * (i + 1) : 2 * (i + 11)));
      const northward = [...half.map((latitude) => -latitude).reverse(), 0, ...half];
      for (const lat of [northward, [...northward].reverse()]) {
        const image = composeColormappedImage({
          ny: lat.length,
          nx: 2,
          values: Float32Array.from(lat.flatMap((_, row) => [row, row])),
          lat: new Float64Array(lat),
          lon: new Float64Array([0, 1]),
          // One color per value, so a pixel's red channel names its row.
          colors: Array.from({ length: 256 }, (_, i) => `#${i.toString(16).padStart(2, "0")}0000`),
          clim: [0, 255],
          mercatorRows,
        });
        const radians = Math.PI / 180;
        const y = (latitude: number) =>
          mercatorRows === false ? latitude : Math.asinh(Math.tan(latitude * radians));
        const latitudeAt = (at: number) =>
          mercatorRows === false ? at : Math.atan(Math.sinh(at)) / radians;
        const top = y(image.coordinates[0][1]);
        const bottom = y(image.coordinates[2][1]);
        const drawn = new Set<number>();
        for (let row = 0; row < image.height; row++) {
          const latitude = latitudeAt(top - ((row + 0.5) * (top - bottom)) / image.height);
          const source = image.pixels[row * image.width * 4];
          const distance = Math.abs(lat[source] - latitude);
          const nearest = Math.min(...lat.map((centre) => Math.abs(centre - latitude)));
          assert.equal(distance, nearest, `${latitude.toFixed(2)} drew the ${lat[source]} row`);
          drawn.add(source);
        }
        assert.equal(drawn.size, lat.length, "every grid row is drawn");
      }
    });
  }

  it("stops the corners at Web Mercator's limit for a grid reaching the poles", () => {
    const lat = new Float64Array([90, 0, -90]);
    const image = composeColormappedImage({
      ny: 3,
      nx: 2,
      values: new Float32Array([1, 1, 2, 2, 3, 3]),
      lat,
      lon: new Float64Array([-90, 90]),
      colors: ["#000000", "#ffffff"],
      clim: [1, 3],
    });
    // The extent still covers the whole grid, for zooming to it.
    assert.deepEqual(image.bounds, [-180, -90, 180, 90]);
    for (const [, latitude] of image.coordinates) {
      assert.ok(Number.isFinite(latitude) && Math.abs(latitude) < 85.06, `corner at ${latitude}`);
    }
    // North-first still: the top row is the north pole's value, the bottom the south's.
    assert.equal(image.pixels[0], 0);
    assert.equal(image.pixels[(image.height - 1) * 2 * 4], 255);
  });

  it("rejects an empty ramp", () => {
    assert.throws(
      () => composeColormappedImage({ ...composition(), colors: [] }),
      /at least one color/i,
    );
  });
});

describe("readGrid (NetCDF-3)", () => {
  it("returns a slice ready to hand straight to composeColormappedImage", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const grid = file.readGrid("temp", { time: 1 });
      assert.equal(grid.ny, 2);
      assert.equal(grid.nx, 3);
      assert.deepEqual(Array.from(grid.values), [11, 12, 13, 14, 15, 16]);
      assert.deepEqual(Array.from(grid.lat), [10, 20]);
      assert.deepEqual(Array.from(grid.lon), [0, 1, 2]);
      assert.equal(grid.fillValue, -9999);
      // The +10 plane runs 11..16, so a 2% trim stays inside it.
      assert.ok(grid.dataClim[0] >= 11 && grid.dataClim[1] <= 16);

      const image = composeColormappedImage({ ...grid, colors: ["#000000", "#ffffff"] });
      assert.equal(image.width, 3);
      assert.equal(image.height, 2);
      assert.deepEqual(image.bounds, [-0.5, 5, 2.5, 25]);
      // Every cell is valid data, so nothing is masked out.
      assert.ok(
        Array.from({ length: 6 }, (_, i) => image.pixels[i * 4 + 3]).every((a) => a === 255),
      );
    } finally {
      file.close();
    }
  });

  it("defaults the leading dimension to index 0", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      assert.deepEqual(Array.from(file.readGrid("temp").values), [1, 2, 3, 4, 5, 6]);
    } finally {
      file.close();
    }
  });

  it("crops to a window, and moves its coordinates with it", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      // The 2x3 plane is [[1,2,3],[4,5,6]]; take the last two columns of it.
      const grid = file.readGrid("temp", {}, { row: 0, column: 1, rows: 2, columns: 2 });
      assert.equal(grid.ny, 2);
      assert.equal(grid.nx, 2);
      assert.deepEqual(Array.from(grid.values), [2, 3, 5, 6]);
      // Coordinates have to follow the crop, or the cropped grid would claim
      // the full extent and land in the wrong place on the map.
      assert.deepEqual(Array.from(grid.lat), [10, 20]);
      assert.deepEqual(Array.from(grid.lon), [1, 2]);
    } finally {
      file.close();
    }
  });

  it("decimates a window past maxSize by a whole-number stride", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      // 3 columns capped to 2 gives a stride of 2: columns 0 and 2, rows 0 only.
      const grid = file.readGrid(
        "temp",
        {},
        { row: 0, column: 0, rows: 2, columns: 3, maxSize: 2 },
      );
      assert.equal(grid.nx, 2);
      assert.equal(grid.ny, 1);
      // Cells the file actually holds, not an average of neighbours: these may
      // be packed integers or a fill value, and averaging either invents data.
      assert.deepEqual(Array.from(grid.values), [1, 3]);
      assert.deepEqual(Array.from(grid.lon), [0, 2]);
      assert.deepEqual(Array.from(grid.lat), [10]);
    } finally {
      file.close();
    }
  });

  it("clamps a window that runs past the grid", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      // The map's view usually overhangs the scene, so an oversized window is
      // the normal case rather than a caller error.
      const grid = file.readGrid("temp", {}, { row: 1, column: 2, rows: 99, columns: 99 });
      assert.equal(grid.ny, 1);
      assert.equal(grid.nx, 1);
      assert.deepEqual(Array.from(grid.values), [6]);
    } finally {
      file.close();
    }
  });

  it("reads the whole plane when no window is given", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const grid = file.readGrid("temp");
      assert.equal(grid.ny, 2);
      assert.equal(grid.nx, 3);
      assert.deepEqual(Array.from(grid.lon), [0, 1, 2]);
    } finally {
      file.close();
    }
  });

  it("returns a grid whose buffers can be transferred without emptying the file", async () => {
    // The remote reader's worker transfers a grid's buffers to the page. A grid
    // sharing the decoded variable's buffer would take that along, and every
    // later read of the variable would come back empty.
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const grid = file.readGrid("temp");
      const buffers = [grid.values.buffer, grid.lat.buffer, grid.lon.buffer].filter(
        (buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer,
      );
      structuredClone(grid, { transfer: buffers });
      assert.deepEqual(
        Array.from(file.readGrid("temp", { time: 1 }).values),
        [11, 12, 13, 14, 15, 16],
      );
      assert.deepEqual(
        file.readProfile("temp", { axis: "time", row: 1, column: 2 }).values,
        [6, 16],
      );
      assert.deepEqual(Array.from(file.readGrid("temp").lat), [10, 20]);
    } finally {
      file.close();
    }
  });
});

/**
 * The same windowing contract against the *other* backend.
 *
 * These matter more than the NetCDF-3 cases above, not less: NetCDF-3 crops an
 * already-decoded array in JS, while HDF5 turns the window into a hyperslab and
 * hands it to h5wasm — a separate implementation, and the one every real
 * hyperspectral file (EMIT and friends, all NetCDF-4) actually takes. An
 * off-by-one in those ranges would never be caught by a NetCDF-3 test.
 *
 * `sample-hdf5.h5` is a miniature cube: `reflectance(bands=2, lat=3, lon=4)`
 * packed as int16 with `scale_factor` 0.5 and `add_offset` 1, band 0 holding
 * 0..11 (with a fill at row 1, column 1) and band 1 holding 100..111.
 */
describe("readGrid windows (HDF5/NetCDF-4)", () => {
  it("reads a whole plane, with its coordinates and packing", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      const grid = file.readGrid("reflectance");
      assert.equal(grid.ny, 3);
      assert.equal(grid.nx, 4);
      assert.deepEqual(Array.from(grid.values), [0, 1, 2, 3, 4, -9999, 6, 7, 8, 9, 10, 11]);
      assert.deepEqual(Array.from(grid.lat), [30, 20, 10]);
      assert.deepEqual(Array.from(grid.lon), [0, 1, 2, 3]);
      assert.equal(grid.fillValue, -9999);
      assert.equal(grid.scaleFactor, 0.5);
      assert.equal(grid.addOffset, 1);
    } finally {
      file.close();
    }
  });

  it("selects a band from the leading axis", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      const grid = file.readGrid("reflectance", { bands: 1 });
      assert.deepEqual(Array.from(grid.values.slice(0, 4)), [100, 101, 102, 103]);
    } finally {
      file.close();
    }
  });

  it("crops to a window, and moves its coordinates with it", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      // Rows 1-2, columns 2-3 of band 1: the hyperslab has to be offset on both
      // spatial axes at once, which a full-plane read never exercises.
      const grid = file.readGrid(
        "reflectance",
        { bands: 1 },
        { row: 1, column: 2, rows: 2, columns: 2 },
      );
      assert.equal(grid.ny, 2);
      assert.equal(grid.nx, 2);
      assert.deepEqual(Array.from(grid.values), [106, 107, 110, 111]);
      assert.deepEqual(Array.from(grid.lat), [20, 10]);
      assert.deepEqual(Array.from(grid.lon), [2, 3]);
    } finally {
      file.close();
    }
  });

  it("decimates a window past maxSize by a whole-number stride", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      // 4 columns capped to 2 gives a stride of 2: columns 0 and 2, rows 0 and 2.
      const grid = file.readGrid(
        "reflectance",
        { bands: 0 },
        { row: 0, column: 0, rows: 3, columns: 4, maxSize: 2 },
      );
      assert.equal(grid.ny, 2);
      assert.equal(grid.nx, 2);
      assert.deepEqual(Array.from(grid.values), [0, 2, 8, 10]);
      assert.deepEqual(Array.from(grid.lat), [30, 10]);
      assert.deepEqual(Array.from(grid.lon), [0, 2]);
    } finally {
      file.close();
    }
  });

  it("clamps a window that runs past the grid", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      // An oversized window is the normal case: a map view usually overhangs
      // the scene. A hyperslab past the end would throw in h5wasm rather than
      // clamp, so this is the case that most needs pinning down.
      const grid = file.readGrid(
        "reflectance",
        { bands: 0 },
        { row: 2, column: 3, rows: 99, columns: 99 },
      );
      assert.equal(grid.ny, 1);
      assert.equal(grid.nx, 1);
      assert.deepEqual(Array.from(grid.values), [11]);
      assert.deepEqual(Array.from(grid.lat), [10]);
      assert.deepEqual(Array.from(grid.lon), [3]);
    } finally {
      file.close();
    }
  });

  it("keeps the fill value inside a window, rather than reading past it", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      const grid = file.readGrid(
        "reflectance",
        { bands: 0 },
        { row: 1, column: 1, rows: 1, columns: 2 },
      );
      assert.deepEqual(Array.from(grid.values), [-9999, 6]);
    } finally {
      file.close();
    }
  });

  it("reports the band axis with its wavelengths", async () => {
    const file = await openLocalNetcdf(fixture("sample-hdf5.h5"));
    try {
      const [axis] = file.listAxes("reflectance");
      assert.equal(axis.name, "bands");
      assert.equal(axis.size, 2);
      assert.deepEqual(axis.values, [450, 550]);
      assert.equal(axis.units, "nm");
    } finally {
      file.close();
    }
  });
});

describe("gridPixelAt", () => {
  /** A 2x3 grid on a descending latitude axis, values tagging their cell. */
  function grid() {
    return {
      ny: 2,
      nx: 3,
      values: new Float32Array([1, 2, 3, 4, 5, 6]),
      lat: new Float64Array([20, 10]),
      lon: new Float64Array([0, 1, 2]),
      fillValue: -9999 as number | string | null,
      dataClim: [1, 6] as [number, number],
    };
  }

  it("finds the cell under a click and reports its value", () => {
    const pixel = gridPixelAt(grid(), 1.1, 19.6);
    assert.deepEqual(pixel, { row: 0, column: 1, lng: 1, lat: 20, value: 2 });
  });

  it("reads the southern row of a descending latitude axis", () => {
    assert.equal(gridPixelAt(grid(), 2, 10)?.value, 6);
  });

  it("reads a column at 360 on both sides of the prime meridian", () => {
    const reaching = { ...grid(), lon: new Float64Array([340, 350, 360]) };
    assert.equal(gridPixelAt(reaching, -4, 20)?.column, 2);
    assert.equal(gridPixelAt(reaching, 4, 20)?.column, 2);
  });

  it("applies scale_factor and add_offset to the readout", () => {
    const pixel = gridPixelAt({ ...grid(), scaleFactor: 2, addOffset: 1 }, 0, 20);
    assert.equal(pixel?.value, 3);
  });

  it("reports a fill cell as no data rather than as its sentinel", () => {
    const values = new Float32Array([-9999, 2, 3, 4, 5, 6]);
    assert.equal(gridPixelAt({ ...grid(), values }, 0, 20)?.value, null);
  });

  it("returns null for a click outside the grid", () => {
    assert.equal(gridPixelAt(grid(), 40, 20), null);
    assert.equal(gridPixelAt(grid(), 1, -40), null);
  });

  it("still reads the outermost cell half a cell past the edge", () => {
    // The extent runs half a cell past the last centre, so the very edge of the
    // drawn image must still resolve rather than reporting a miss.
    assert.equal(gridPixelAt(grid(), 2.4, 20)?.column, 2);
  });

  it("finds the cell anywhere inside unevenly spaced rows, and nothing past their edges", () => {
    // The southern cell reaches 5 degrees from its centre; the rows average 4 apart.
    const uneven = {
      ...grid(),
      ny: 4,
      values: new Float32Array([1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4]),
      lat: new Float64Array([0, 10, 11, 12]),
    };
    const rowsAt = [-2.1, -1.9, 4.9, 5.1, 11.4, 13.9, 14.1].map(
      (lat) => gridPixelAt(uneven, 1, lat)?.row ?? null,
    );
    assert.deepEqual(rowsAt, [null, 0, 0, 1, 2, 3, null]);
  });

  it("reads the same cell from a second grid without searching again", () => {
    // What an RGB composite's identify does: the click locates the cell on one
    // channel, and the other two are read straight off those indices.
    const pixel = gridPixelAt(grid(), 1.1, 19.6);
    assert.ok(pixel);
    const green = { ...grid(), values: new Float32Array([10, 20, 30, 40, 50, 60]) };
    assert.equal(gridValueAt(green, pixel.row, pixel.column), 20);
  });

  it("unpacks and masks the same way gridPixelAt does", () => {
    assert.equal(gridValueAt({ ...grid(), scaleFactor: 2, addOffset: 1 }, 0, 0), 3);
    const values = new Float32Array([-9999, 2, 3, 4, 5, 6]);
    assert.equal(gridValueAt({ ...grid(), values }, 0, 0), null);
  });

  it("reports a miss rather than folding an out-of-range column into the next row", () => {
    // `column === nx` would index the first cell of the following row, which
    // reads as a perfectly ordinary value from the wrong place.
    assert.equal(gridValueAt(grid(), 0, 3), null);
    assert.equal(gridValueAt(grid(), 0, -1), null);
    assert.equal(gridValueAt(grid(), 2, 0), null);
    assert.equal(gridValueAt(grid(), -1, 0), null);
    assert.equal(gridValueAt(grid(), 0.5, 1), null);
  });
});

describe("readProfile (NetCDF-3)", () => {
  it("walks a leading axis at one pixel", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      // temp is (time=2, lat=2, lon=3); row 1 / column 2 is 6 then 16.
      const profile = file.readProfile("temp", { axis: "time", row: 1, column: 2 });
      assert.equal(profile.axis.name, "time");
      assert.equal(profile.axis.size, 2);
      assert.deepEqual(profile.values, [6, 16]);
    } finally {
      file.close();
    }
  });

  it("clamps a pixel outside the grid onto the nearest edge cell", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      assert.deepEqual(
        file.readProfile("temp", { axis: "time", row: 99, column: 99 }).values,
        [6, 16],
      );
    } finally {
      file.close();
    }
  });

  it("rejects an axis that is not one of the variable's leading dimensions", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      assert.throws(
        () => file.readProfile("temp", { axis: "lat", row: 0, column: 0 }),
        /not one of this variable's non-spatial dimensions/i,
      );
    } finally {
      file.close();
    }
  });
});

const H5_URL = "https://example.com/scene.h5";
const NC_URL = "https://example.com/sst.nc";
/** The first bytes of an HDF5 file: `\x89HDF`. */
const HDF5_HEAD = new Uint8Array([0x89, 0x48, 0x44, 0x46]);
/** `sample-nc3.nc`, a classic CDF-1 file, as served over HTTP. */
const CLASSIC = new Uint8Array(fixture("sample-nc3.nc"));

/** A request the stubbed `fetch` received. */
interface SentRequest {
  url: string;
  init: RequestInit | undefined;
}

/**
 * Swap in a stub `fetch` that answers each request with the next of `answers`,
 * for the length of `body`.
 *
 * @param answers - What each request resolves to, in order, or a thrower.
 * @param body - Receives the requests sent so far.
 */
async function withFetch(
  answers: Array<Response | (() => never)>,
  body: (sent: SentRequest[]) => Promise<void>,
): Promise<void> {
  const previous = globalThis.fetch;
  const sent: SentRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), init });
    const answer = answers[sent.length - 1];
    if (answer === undefined) throw new Error(`unexpected request ${sent.length}`);
    return typeof answer === "function" ? answer() : answer;
  }) as typeof fetch;
  try {
    await body(sent);
  } finally {
    globalThis.fetch = previous;
  }
}

/** A response carrying the given status, body and headers. */
function reply(
  status: number,
  body: ConstructorParameters<typeof Response>[0] = null,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers });
}

/** A body that delivers `chunks` one read at a time, then ends. */
function chunked(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++]);
      else controller.close();
    },
  });
}

/**
 * A body that starts with `head` and never ends, as a huge file's would within
 * a test, recording whether its reader cancelled it.
 */
function endless(head: Uint8Array): {
  stream: ReadableStream<Uint8Array>;
  cancelled: () => boolean;
} {
  let started = false;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(started ? new Uint8Array(64 * 1024) : head);
      started = true;
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

describe("probeRemoteNetcdf", () => {
  it("reports an error status rather than reading the body", async () => {
    await withFetch([reply(404, "not found")], async () => {
      await assert.rejects(probeRemoteNetcdf("https://example.com/missing.h5"), /answered 404/);
    });
  });

  it("reports an unreachable URL as a CORS/network failure", async () => {
    await withFetch(
      [
        () => {
          throw new TypeError("Failed to fetch");
        },
      ],
      async () => {
        await assert.rejects(probeRemoteNetcdf(H5_URL), /cross-origin requests/i);
      },
    );
  });

  describe("an HDF5/NetCDF-4 file", () => {
    it("asks for the signature's four bytes, then leaves the rest to range reads", async () => {
      await withFetch(
        [reply(206, HDF5_HEAD, { "content-range": "bytes 0-3/1048576" })],
        async (sent) => {
          assert.deepEqual(await probeRemoteNetcdf(H5_URL), { format: "hdf5" });
          assert.equal(sent.length, 1);
          assert.deepEqual(sent[0].init?.headers, { Range: "bytes=0-3" });
        },
      );
    });

    it("rejects a server that ignored the range and answered whole", async () => {
      // The failure this guards: emscripten accepts the full entity, so the mount
      // silently becomes a blocking download of the entire file.
      const body = endless(HDF5_HEAD);
      await withFetch([reply(200, body.stream)], async () => {
        await assert.rejects(probeRemoteNetcdf(H5_URL), /ignored a byte-range request/i);
        assert.ok(body.cancelled(), "the rest of the file was left streaming");
      });
    });

    it("accepts a 206 whose Content-Range CORS did not expose", async () => {
      // A cross-origin response only exposes Content-Range when the server lists it
      // in Access-Control-Expose-Headers; the status alone must be enough to pass.
      await withFetch([reply(206, HDF5_HEAD)], async () => {
        assert.deepEqual(await probeRemoteNetcdf(H5_URL), { format: "hdf5" });
      });
    });

    it("rejects a 206 that answered a different range than asked for", async () => {
      await withFetch(
        [reply(206, HDF5_HEAD, { "content-range": "bytes 500-999/1048576" })],
        async () => {
          await assert.rejects(probeRemoteNetcdf(H5_URL), /unexpected range/i);
        },
      );
    });
  });

  describe("a classic NetCDF-3 file", () => {
    it("downloads it whole once the server answered the signature's range", async () => {
      await withFetch(
        [
          reply(206, CLASSIC.slice(0, 4), { "content-range": `bytes 0-3/${CLASSIC.length}` }),
          reply(200, CLASSIC.slice()),
        ],
        async (sent) => {
          const probe = await probeRemoteNetcdf(NC_URL);
          assert.ok(probe.format === "netcdf3", `read as ${probe.format}`);
          assert.deepEqual(new Uint8Array(probe.buffer), CLASSIC);
          assert.equal(sent.length, 2);
          // The download is of the whole file, so it must not repeat the range.
          assert.equal(sent[1].init?.headers, undefined);
        },
      );
    });

    it("reports the running byte count, and the size the server declared", async () => {
      const seen: Array<[number, number | null]> = [];
      const body = chunked([CLASSIC.slice(0, 4), CLASSIC.slice(4, 100), CLASSIC.slice(100)]);
      await withFetch(
        [reply(200, body, { "content-length": String(CLASSIC.length) })],
        async () => {
          await probeRemoteNetcdf(NC_URL, undefined, (received, total) =>
            seen.push([received, total]),
          );
        },
      );
      assert.deepEqual(seen, [
        [100, CLASSIC.length],
        [CLASSIC.length, CLASSIC.length],
      ]);
    });

    it("reports no size for a compressed body, whose declared length is the encoded one", async () => {
      const seen: Array<[number, number | null]> = [];
      const body = chunked([CLASSIC.slice(0, 4), CLASSIC.slice(4)]);
      await withFetch(
        [
          reply(200, body, {
            "content-length": String(CLASSIC.length),
            "content-encoding": "gzip",
          }),
        ],
        async () => {
          await probeRemoteNetcdf(NC_URL, undefined, (received, total) =>
            seen.push([received, total]),
          );
        },
      );
      assert.deepEqual(seen, [[CLASSIC.length, null]]);
    });

    it("reports no size when the body runs past the declared length", async () => {
      const seen: Array<[number, number | null]> = [];
      const body = chunked([CLASSIC.slice(0, 60), CLASSIC.slice(60)]);
      await withFetch([reply(200, body, { "content-length": "100" })], async () => {
        await probeRemoteNetcdf(NC_URL, undefined, (received, total) =>
          seen.push([received, total]),
        );
      });
      assert.deepEqual(seen, [[CLASSIC.length, null]]);
    });

    it("keeps a whole answer to the signature's range rather than fetching again", async () => {
      // A server that ignores Range sends the entire file, the signature included,
      // here split across reads so it spans two of them.
      await withFetch(
        [reply(200, chunked([CLASSIC.slice(0, 2), CLASSIC.slice(2, 100), CLASSIC.slice(100)]))],
        async (sent) => {
          const probe = await probeRemoteNetcdf(NC_URL);
          assert.ok(probe.format === "netcdf3", `read as ${probe.format}`);
          assert.deepEqual(new Uint8Array(probe.buffer), CLASSIC);
          assert.equal(sent.length, 1);
        },
      );
    });

    it("keeps every byte whether or not the declared length is the body's", async () => {
      // A compressed body declares its compressed length, which is usually short
      // of what arrives, and the second read here straddles one such length.
      for (const declared of [CLASSIC.length, 100, CLASSIC.length + 100]) {
        const body = chunked([CLASSIC.slice(0, 60), CLASSIC.slice(60, 150), CLASSIC.slice(150)]);
        await withFetch(
          [
            reply(206, CLASSIC.slice(0, 4)),
            reply(200, body, { "content-length": String(declared) }),
          ],
          async () => {
            const probe = await probeRemoteNetcdf(NC_URL);
            assert.ok(probe.format === "netcdf3", `read as ${probe.format}`);
            assert.deepEqual(new Uint8Array(probe.buffer), CLASSIC, `declared ${declared}`);
          },
        );
      }
    });

    it("refuses a CDF-5 file before downloading it", async () => {
      // netcdfjs reads only CDF-1 and CDF-2, so a CDF-5 file would download in
      // full only to fail to open.
      const body = endless(new Uint8Array([0x43, 0x44, 0x46, 0x05]));
      await withFetch([reply(200, body.stream)], async (sent) => {
        await assert.rejects(probeRemoteNetcdf(NC_URL), /CDF-5 \(64-bit data\)/);
        assert.equal(sent.length, 1);
        assert.ok(body.cancelled(), "the rest of the file was left streaming");
      });
    });

    it("refuses a file whose declared length is over the limit", async () => {
      // The body itself is short, so only the declared length can refuse it.
      await withFetch(
        [
          reply(206, CLASSIC.slice(0, 4), { "content-range": "bytes 0-3/300000000" }),
          reply(200, CLASSIC.slice(), { "content-length": "300000000" }),
        ],
        async () => {
          await assert.rejects(probeRemoteNetcdf(NC_URL), /larger than 256 MB/);
        },
      );
    });

    it("stops a download that runs past the limit without declaring its length", async () => {
      // A body may declare no length, or understate it as a compressed one does,
      // so the bytes are counted as they arrive.
      const body = endless(CLASSIC.slice(0, 4));
      await withFetch([reply(200, body.stream)], async () => {
        await assert.rejects(probeRemoteNetcdf(NC_URL, 1024 * 1024), /larger than 1 MB/);
        assert.ok(body.cancelled(), "the download went on past the limit");
      });
    });

    it("reports a download that breaks off partway", async () => {
      let reads = 0;
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (reads++ === 0) controller.enqueue(CLASSIC.slice(0, 100));
          else controller.error(new TypeError("terminated"));
        },
      });
      await withFetch([reply(206, CLASSIC.slice(0, 4)), reply(200, broken)], async () => {
        await assert.rejects(probeRemoteNetcdf(NC_URL), /stopped partway through\. \(terminated\)/);
      });
    });

    it("reports an error status on the download", async () => {
      await withFetch([reply(206, CLASSIC.slice(0, 4)), reply(403, "denied")], async () => {
        await assert.rejects(probeRemoteNetcdf(NC_URL), /answered 403/);
      });
    });
  });
});

describe("openRemoteNetcdf", () => {
  it("opens a classic file from a URL as it opens a local copy", async () => {
    await withFetch([reply(206, CLASSIC.slice(0, 4)), reply(200, CLASSIC.slice())], async () => {
      const remote = await openRemoteNetcdf(NC_URL);
      const local = await openLocalNetcdf(fixture("sample-nc3.nc"));
      try {
        assert.deepEqual(remote.listVariables(), local.listVariables());
        const grid = remote.readGrid("temp", { time: 1 });
        assert.deepEqual(Array.from(grid.values), [11, 12, 13, 14, 15, 16]);
        assert.deepEqual(Array.from(grid.lat), [10, 20]);
        assert.deepEqual(
          remote.readProfile("temp", { axis: "time", row: 1, column: 2 }).values,
          [6, 16],
        );
      } finally {
        remote.close();
        local.close();
      }
    });
  });

  it("still reads an HDF5 file only in a worker", async () => {
    // Node has no WorkerGlobalScope, like a page's main thread, where the lazy
    // mount's synchronous range requests would abort the WASM module.
    await withFetch([reply(206, HDF5_HEAD)], async () => {
      await assert.rejects(openRemoteNetcdf(H5_URL), /needs a Web Worker/);
    });
  });
});

/** Read a store chunk as little-endian float64 values. */
async function readFloat64(store: KerchunkReferenceStore, key: string): Promise<number[]> {
  const chunk = await store.get(key);
  assert.ok(chunk, `missing key ${key}`);
  return Array.from(new Float64Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 8));
}

/** Round to a few decimals, so float32 fixture values compare exactly. */
function rounded(values: number[]): number[] {
  return values.map((value) => Math.round(value * 1000) / 1000);
}

/** A five-step grey image of a fixture's whole `air` plane, one stop per column. */
async function fixtureImage(name: string) {
  const file = await openLocalNetcdf(fixture(name));
  try {
    const grid = file.readGrid("air", {});
    return composeColormappedImage({
      ...grid,
      colors: ["#000000", "#404040", "#808080", "#c0c0c0", "#ffffff"],
      // The fixtures encode column c as +0.1c, so a 0..0.4 range over row 0
      // makes the red channel a direct readout of which column landed where.
      clim: [250, 250.4],
    });
  } finally {
    file.close();
  }
}

// The fixtures are written by netCDF4 in the NETCDF4 (HDF5) format, like the
// NCEP air temperature file the bugs were reported against: `air` holds
// 250 + 10*step + row + 0.1*column on lat [60, 40, 20].
describe("0..360 and antimeridian-crossing longitudes", () => {
  it("shifts a 0..360 grid wholly east of 180 into the western hemisphere", async () => {
    // lon 200..300E. The extent used to read [187.5, ..., 180] — west past
    // east — and the layer drew nothing.
    const file = await openLocalNetcdf(fixture("netcdf-lon360.nc"));
    try {
      const { refs, bounds } = file.buildLayerRefs("air");
      assert.deepEqual(bounds, [-172.5, 10, -47.5, 70]);
      const store = new KerchunkReferenceStore(refs);
      assert.deepEqual(await readFloat64(store, "lon/0"), [-160, -135, -110, -85, -60]);
      // A shift, not a roll: the data columns keep their order.
      assert.deepEqual(
        rounded((await readFloat32(store, "air/0.0")).slice(0, 5)),
        [250, 250.1, 250.2, 250.3, 250.4],
      );
    } finally {
      file.close();
    }
  });

  it("places the image of a 0..360 grid at the same western-hemisphere extent", async () => {
    const image = await fixtureImage("netcdf-lon360.nc");
    assert.deepEqual(image.bounds, [-172.5, 10, -47.5, 70]);
    assert.deepEqual(image.coordinates, [
      [-172.5, 70],
      [-47.5, 70],
      [-47.5, 10],
      [-172.5, 10],
    ]);
    assert.equal(crossesAntimeridian(image.bounds), false);
  });

  it("keeps a regional grid across the antimeridian contiguous, centred on the map", async () => {
    // lon 150E..250E. Rolling it about 180 used to split it into two halves at
    // opposite edges of the map, stretched over the whole world. It is written
    // as 210W..110W, not 150E..250E: MapLibre never draws an image source whose
    // centre (here 200E) lies past 180.
    const image = await fixtureImage("netcdf-antimeridian.nc");
    assert.deepEqual(image.bounds, [-222.5, 10, -97.5, 70]);
    assert.equal(crossesAntimeridian(image.bounds), true);
    // Row 0 (north) still runs west to east: column 0 darkest, column 4 white.
    const reds = [0, 1, 2, 3, 4].map((column) => image.pixels[column * 4]);
    assert.deepEqual(reds, [0, 64, 128, 192, 255]);
  });

  it("reports the same crossing extent from the Zarr path", async () => {
    const file = await openLocalNetcdf(fixture("netcdf-antimeridian.nc"));
    try {
      const { refs, bounds } = file.buildLayerRefs("air");
      assert.deepEqual(bounds, [-222.5, 10, -97.5, 70]);
      const store = new KerchunkReferenceStore(refs);
      assert.deepEqual(await readFloat64(store, "lon/0"), [-210, -185, -160, -135, -110]);
    } finally {
      file.close();
    }
  });

  it("unwraps a -180..180 axis that jumps across the antimeridian", () => {
    // 165E, 175E, 175W, 165W: contiguous once the western half gets +360.
    const image = composeColormappedImage({
      ny: 1,
      nx: 4,
      values: new Float32Array([0, 1, 2, 3]),
      lat: new Float64Array([0]),
      lon: new Float64Array([165, 175, -175, -165]),
      colors: ["#000000", "#555555", "#aaaaaa", "#ffffff"],
      clim: [0, 3],
    });
    assert.deepEqual(image.bounds, [160, 0, 200, 0]);
    const reds = [0, 1, 2, 3].map((column) => image.pixels[column * 4]);
    assert.deepEqual(reds, [0, 85, 170, 255]);
  });

  it("still rolls a global 0..360 grid about 180", () => {
    const { bounds } = buildInlineZarrStore({
      ...sampleGrid(),
      nx: 4,
      data: new Float32Array(8),
      lon: new Float64Array([0, 90, 180, 270]),
    });
    assert.deepEqual(bounds, [-180, 5, 135, 25]);
  });

  it("leaves out a column repeated at 360, in every step of a time cube", () => {
    /** Two steps of two rows, each value naming its step, row and longitude. */
    const cube = (longitudes: number[]): InlineZarrGrid => ({
      ...sampleGrid(),
      nx: longitudes.length,
      data: Float32Array.from(
        [0, 1000, 2000, 3000].flatMap((row) => longitudes.map((lng) => row + (lng % 360))),
      ),
      lon: Float64Array.from(longitudes),
      leadingAxis: { name: "time", values: [0, 1] },
    });
    assert.deepEqual(
      buildInlineZarrStore(cube([0, 90, 180, 270, 360])),
      buildInlineZarrStore(cube([0, 90, 180, 270])),
    );
  });

  // A grid that started west of 180 and reached 360 used to be left as it was: a
  // global one was squeezed into 0..180, and a regional one never drew.
  for (const [layout, first, last, step] of [
    ["0..360, its first column repeated", 0, 360, 4],
    ["0..360, its first column repeated and none on 180", 0, 360, 8],
    ["0..361, two columns repeated", 0, 361, 1],
    ["4..360, nothing repeated", 4, 360, 4],
    ["100..360, regional", 100, 360, 4],
    ["-180..180, its first column repeated", -180, 180, 4],
  ] as const) {
    it(`draws each column at its own longitude, where Identify reads it: ${layout}`, () => {
      const nx = (last - first) / step + 1;
      const lon = Float64Array.from({ length: nx }, (_, column) => first + column * step);
      const grid = {
        ny: 1,
        nx,
        values: Float32Array.from(lon.keys()),
        lat: new Float64Array([0]),
        lon,
        fillValue: null,
        dataClim: [0, nx - 1] as [number, number],
      };
      const image = composeColormappedImage({
        ...grid,
        // One color per column, so a pixel names the column it came from.
        colors: Array.from(lon.keys(), (column) => `#${column.toString(16).padStart(6, "0")}`),
        clim: grid.dataClim,
        // Every layout fits once its repeated columns are left out.
        maxSize: 360,
      });
      const [west, , east] = image.bounds;
      // MapLibre never draws an image whose centre is off the map.
      assert.ok(Math.abs(west + east) / 2 <= 180, `extent ${west}..${east}`);
      for (let pixel = 0; pixel < image.width; pixel++) {
        const centre = west + ((pixel + 0.5) * (east - west)) / image.width;
        const lng = ((centre + 540) % 360) - 180;
        const drawn = image.pixels[pixel * 4 + 1] * 256 + image.pixels[pixel * 4 + 2];
        const off = Math.abs(((lon[drawn] - lng + 540) % 360) - 180);
        assert.ok(off <= step / 2, `${lng.toFixed(2)} drew the column at ${lon[drawn]}`);
        assert.equal(gridPixelAt(grid, lng, 0)?.column, drawn, `Identify at ${lng.toFixed(2)}`);
      }
    });
  }
});

describe("buildLayerRefs with a kept time axis", () => {
  it("names time, lat and lon as the variable's dimensions", async () => {
    const file = await openLocalNetcdf(fixture("netcdf-time-cube.nc"));
    try {
      const [air] = file.listVariables();
      assert.deepEqual(air.dims, ["time", "lat", "lon"]);
      const [time] = file.listAxes("air");
      assert.equal(time.name, "time");
      assert.equal(time.units, "hours since 1800-01-01");
      assert.equal(time.calendar, "standard");
    } finally {
      file.close();
    }
  });

  it("keeps the whole time axis selectable, one chunk per step", async () => {
    const file = await openLocalNetcdf(fixture("netcdf-time-cube.nc"));
    try {
      const built = file.buildLayerRefs("air", { time: 2 }, { keepAxis: "time" });
      // The renderer is told to show the requested step on the kept axis.
      assert.deepEqual(built.selector, { time: 2 });
      const store = new KerchunkReferenceStore(built.refs);

      const zarray = await readJson(store, "air/.zarray");
      assert.deepEqual(zarray.shape, [3, 3, 5]);
      assert.deepEqual(zarray.chunks, [1, 3, 5]);
      const zattrs = await readJson(store, "air/.zattrs");
      // Without `time` here the renderer reported "Selectable dimensions: []".
      assert.deepEqual(zattrs._ARRAY_DIMENSIONS, ["time", "lat", "lon"]);

      // The CF attributes the Time Slider decodes the raw values with.
      const timeAttrs = await readJson(store, "time/.zattrs");
      assert.equal(timeAttrs.units, "hours since 1800-01-01");
      assert.equal(timeAttrs.calendar, "standard");
      assert.deepEqual(timeAttrs._ARRAY_DIMENSIONS, ["time"]);
      assert.deepEqual(await readFloat64(store, "time/0"), [1866744, 1866750, 1866756]);

      for (const step of [0, 1, 2]) {
        const plane = await readFloat32(store, `air/${step}.0.0`);
        assert.equal(plane.length, 15);
        assert.equal(rounded(plane)[0], 250 + 10 * step);
      }
      // Color limits come from the step shown, not the whole cube.
      assert.ok(built.clim);
      assert.ok(built.clim[0] >= 270 && built.clim[1] <= 272.4);
      // The cube's longitudes are shifted like a single plane's.
      assert.deepEqual(built.bounds, [-172.5, 10, -47.5, 70]);
    } finally {
      file.close();
    }
  });

  it("builds a plain 2-D store with an empty selector when no axis is kept", async () => {
    const file = await openLocalNetcdf(fixture("netcdf-time-cube.nc"));
    try {
      const built = file.buildLayerRefs("air", { time: 1 });
      assert.deepEqual(built.selector, {});
      const store = new KerchunkReferenceStore(built.refs);
      assert.deepEqual((await readJson(store, "air/.zarray")).shape, [3, 5]);
      assert.equal(rounded(await readFloat32(store, "air/0.0"))[0], 260);
      assert.equal(await store.get("time/.zarray"), undefined);
    } finally {
      file.close();
    }
  });

  it("ignores a kept axis the variable does not have", async () => {
    const file = await openLocalNetcdf(fixture("netcdf-lon360.nc"));
    try {
      const built = file.buildLayerRefs("air", {}, { keepAxis: "time" });
      assert.deepEqual(built.selector, {});
      const store = new KerchunkReferenceStore(built.refs);
      assert.deepEqual((await readJson(store, "air/.zarray")).shape, [3, 5]);
    } finally {
      file.close();
    }
  });

  it("keeps a NetCDF-3 time axis the same way", async () => {
    const file = await openLocalNetcdf(fixture("sample-nc3.nc"));
    try {
      const built = file.buildLayerRefs("temp", {}, { keepAxis: "time" });
      assert.deepEqual(built.selector, { time: 0 });
      const store = new KerchunkReferenceStore(built.refs);
      assert.deepEqual((await readJson(store, "temp/.zarray")).shape, [2, 2, 3]);
      assert.deepEqual(await readFloat32(store, "temp/0.0.0"), [1, 2, 3, 4, 5, 6]);
      assert.deepEqual(await readFloat32(store, "temp/1.0.0"), [11, 12, 13, 14, 15, 16]);
    } finally {
      file.close();
    }
  });
});
