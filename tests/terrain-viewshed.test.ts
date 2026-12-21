/**
 * Tests for the interactive viewshed (issue #1815).
 *
 * A viewshed is easy to get plausibly wrong: a ridge that should block a view
 * still produces a green blob, just the wrong shape, and nobody notices without
 * ground truth. So the cases here are ones with an analytically known answer —
 * a flat plane, a single wall, a pit — rather than a real DEM.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fromArrayBuffer } from "geotiff";
import { initCogWasm } from "../packages/processing/src/cog-convert-engine";
import {
  assembleTerrainDem,
  computeViewshed,
  computeViewshedAsync,
  decodeTerrariumElevation,
  decodeTerrariumRgba,
  metersToLatDegrees,
  tileForLngLat,
  viewshedToCogBytes,
  viewshedToRasterData,
  viewshedToRgba,
  zoomForRadius,
  type TerrainDem,
} from "../packages/processing/src/terrain-viewshed";

/** A DEM over a small square around (0, 0), with elevations from a callback. */
function demOf(
  width: number,
  height: number,
  elevation: (col: number, row: number) => number,
): TerrainDem {
  const values = new Float32Array(width * height);
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      values[row * width + col] = elevation(col, row);
    }
  }
  // ~1 km square, so cells are a few metres across at these grid sizes.
  const d = metersToLatDegrees(500);
  return { width, height, values, bbox: [-d, -d, d, d] };
}

const CENTRE = { lng: 0, lat: 0, heightMeters: 2 };

async function withMockTerrariumTiles(
  responseForRequest: (requestIndex: number) => { ok: boolean; size?: number },
  run: () => Promise<void>,
): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const original = {
    fetch: globalThis.fetch,
    createImageBitmap: globals.createImageBitmap,
    OffscreenCanvas: globals.OffscreenCanvas,
  };
  const pixels = new Uint8ClampedArray(256 * 256 * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 128;
    pixels[i + 3] = 255;
  }
  let requestIndex = 0;

  try {
    globalThis.fetch = (async () => {
      const response = responseForRequest(requestIndex);
      requestIndex += 1;
      const size = response.size ?? 256;
      return new Response(String(size), {
        status: response.ok ? 200 : 500,
      });
    }) as typeof fetch;
    globals.createImageBitmap = async (blob: Blob) => {
      const size = Number(await blob.text());
      return { width: size, height: size, close() {} };
    };
    globals.OffscreenCanvas = class {
      getContext() {
        return {
          drawImage() {},
          getImageData: () => ({ data: pixels }),
        };
      }
    };
    await run();
  } finally {
    globalThis.fetch = original.fetch;
    if (original.createImageBitmap === undefined) delete globals.createImageBitmap;
    else globals.createImageBitmap = original.createImageBitmap;
    if (original.OffscreenCanvas === undefined) delete globals.OffscreenCanvas;
    else globals.OffscreenCanvas = original.OffscreenCanvas;
  }
}

describe("decodeTerrariumElevation", () => {
  it("decodes sea level and known offsets", () => {
    // Terrarium stores elevation + 32768, so 128,0,0 is exactly 0 m.
    assert.equal(decodeTerrariumElevation(128, 0, 0), 0);
    assert.equal(decodeTerrariumElevation(128, 100, 0), 100);
    assert.equal(decodeTerrariumElevation(127, 0, 0), -256);
  });

  it("uses the blue channel for sub-metre precision", () => {
    assert.equal(decodeTerrariumElevation(128, 0, 128), 0.5);
  });
});

describe("decodeTerrariumRgba", () => {
  it("decodes every pixel of a tile", () => {
    // Two pixels: sea level, then 100m. RGBA, so 4 bytes each.
    const data = new Uint8ClampedArray([128, 0, 0, 255, 128, 100, 0, 255]);
    assert.deepEqual(Array.from(decodeTerrariumRgba(data, 2, 1)), [0, 100]);
  });

  it("sizes the output from the dimensions it is given", () => {
    // Regression for a real failure: decodeTile read bitmap.width *after*
    // bitmap.close(), which zeroes it, so every tile decoded to 0x0 and was
    // then silently discarded by the assembly loop as the wrong size -- the
    // viewshed reported "no visible area" for every click. Taking the
    // dimensions as arguments is what makes that ordering hazard impossible.
    const data = new Uint8ClampedArray(4 * 4);
    data.fill(0);
    assert.equal(decodeTerrariumRgba(data, 0, 0).length, 0);
    assert.equal(decodeTerrariumRgba(data, 2, 2).length, 4);
  });
});

describe("zoomForRadius", () => {
  it("picks a deeper zoom for a smaller radius", () => {
    assert.ok(zoomForRadius(500, 0) > zoomForRadius(20000, 0));
  });

  it("never exceeds the Terrarium maximum", () => {
    assert.ok(zoomForRadius(10, 0) <= 15);
  });
});

describe("tileForLngLat", () => {
  it("puts the origin at the middle of the world at zoom 1", () => {
    assert.deepEqual(tileForLngLat(0.0001, 0.0001, 1), { x: 1, y: 0 });
  });

  it("puts the north-west corner at tile 0,0", () => {
    assert.deepEqual(tileForLngLat(-179.9, 85, 2), { x: 0, y: 0 });
  });
});

describe("computeViewshed", () => {
  it("sees everything from a flat plane", () => {
    const dem = demOf(21, 21, () => 100);
    const result = computeViewshed(dem, CENTRE);
    assert.equal(result.visibleCells, 21 * 21, "a flat plane hides nothing");
  });

  it("reports the ground elevation under the observer", () => {
    const dem = demOf(11, 11, () => 250);
    assert.equal(computeViewshed(dem, CENTRE).observerGroundMeters, 250);
  });

  it("hides the ground behind a wall", () => {
    // A tall north-south wall two cells east of centre. Everything beyond it on
    // that row must be hidden; the wall itself is visible.
    const mid = 10;
    const dem = demOf(21, 21, (col) => (col === mid + 2 ? 500 : 0));
    const result = computeViewshed(dem, CENTRE);
    const at = (col: number, row: number) => result.visible[row * 21 + col];

    assert.equal(at(mid + 2, mid), 1, "the wall itself is in view");
    assert.equal(at(mid + 5, mid), 0, "ground directly behind the wall is hidden");
    assert.equal(at(20, mid), 0, "ground at the far edge behind the wall is hidden");
    assert.equal(at(mid - 5, mid), 1, "ground on the observer's side stays visible");
  });

  it("sees over a wall from high enough up", () => {
    const mid = 10;
    const dem = demOf(21, 21, (col) => (col === mid + 2 ? 50 : 0));
    const low = computeViewshed(dem, { ...CENTRE, heightMeters: 2 });
    const high = computeViewshed(dem, { ...CENTRE, heightMeters: 2000 });
    assert.ok(
      high.visibleCells > low.visibleCells,
      "raising the observer must reveal ground the wall was hiding",
    );
  });

  it("hides the floor of a pit but not its rim", () => {
    // Observer on a peak; a depression beyond a raised lip.
    const mid = 10;
    const dem = demOf(21, 21, (col, row) => {
      if (col === mid && row === mid) return 100; // observer's peak
      if (col === mid + 3) return 60; // lip
      if (col > mid + 3) return 0; // pit floor beyond it
      return 0;
    });
    const result = computeViewshed(dem, { ...CENTRE, heightMeters: 1 });
    assert.equal(result.visible[mid * 21 + (mid + 3)], 1, "the lip is visible");
    assert.equal(result.visible[mid * 21 + (mid + 6)], 0, "the floor beyond it is not");
  });

  it("honours the radius limit", () => {
    const dem = demOf(41, 41, () => 0);
    const unlimited = computeViewshed(dem, CENTRE);
    const limited = computeViewshed(dem, CENTRE, 100);
    assert.ok(limited.visibleCells < unlimited.visibleCells, "a radius must exclude distant cells");
    assert.ok(limited.visibleCells > 0, "but not exclude everything");
  });

  it("always sees the observer's own cell", () => {
    const dem = demOf(11, 11, (col, row) => (col === 5 && row === 5 ? 0 : 900));
    const result = computeViewshed(dem, CENTRE);
    assert.equal(result.visible[5 * 11 + 5], 1);
  });
});

describe("assembleTerrainDem bounds", () => {
  it("reports the source, zoom, and effective cropped-grid resolution", async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const original = {
      fetch: globalThis.fetch,
      createImageBitmap: globals.createImageBitmap,
      OffscreenCanvas: globals.OffscreenCanvas,
    };
    const pixels = new Uint8ClampedArray(256 * 256 * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = 128;
      pixels[i + 3] = 255;
    }
    const requestedUrls: string[] = [];
    const tileUrl = "https://terrain.example/{z}/{x}/{y}.png";

    try {
      globalThis.fetch = (async (url: string | URL | Request) => {
        requestedUrls.push(String(url));
        return new Response(new Uint8Array([1]), { status: 200 });
      }) as typeof fetch;
      globals.createImageBitmap = async () => ({
        width: 256,
        height: 256,
        close() {},
      });
      globals.OffscreenCanvas = class {
        getContext() {
          return {
            drawImage() {},
            getImageData: () => ({ data: pixels }),
          };
        }
      };

      const radiusMeters = 2_000;
      const dem = await assembleTerrainDem({
        lng: 0,
        lat: 0,
        radiusMeters,
        tileUrl,
      });

      assert.ok(dem);
      assert.deepEqual(dem.elevationSource, {
        identifier: "terrarium",
        urlTemplate: tileUrl,
      });
      assert.equal(dem.terrainZoom, zoomForRadius(radiusMeters, 0));
      const terrainTiles = dem.terrainTiles;
      assert.ok(terrainTiles);
      assert.deepEqual(terrainTiles, {
        loaded: requestedUrls.length,
        requested: requestedUrls.length,
      });
      assert.deepEqual(dem.samplingResolutionMeters, {
        x: (radiusMeters * 2) / (dem.width - 1),
        y: (radiusMeters * 2) / (dem.height - 1),
      });
      assert.ok(dem.samplingResolutionMeters.x > 0);
      assert.ok(dem.samplingResolutionMeters.y > 0);
      assert.ok(requestedUrls.length > 0);
      assert.ok(requestedUrls.every((url) => !url.includes("{") && !url.includes("}")));
    } finally {
      globalThis.fetch = original.fetch;
      if (original.createImageBitmap === undefined) delete globals.createImageBitmap;
      else globals.createImageBitmap = original.createImageBitmap;
      if (original.OffscreenCanvas === undefined) delete globals.OffscreenCanvas;
      else globals.OffscreenCanvas = original.OffscreenCanvas;
    }
  });

  it("rejects positions beyond the Web Mercator limit", async () => {
    // The tile grid is undefined past ~85 degrees; a request there would
    // otherwise be left to fail as 404s partway through the assembly.
    assert.equal(
      await assembleTerrainDem({ lng: 0, lat: 89, radiusMeters: 2000, tileUrl: "x/{z}/{x}/{y}" }),
      null,
    );
    assert.equal(
      await assembleTerrainDem({ lng: 0, lat: -89, radiusMeters: 2000, tileUrl: "x/{z}/{x}/{y}" }),
      null,
    );
  });

  it("rejects a square straddling the antimeridian", async () => {
    // Wrapping would produce a negative tile x.
    assert.equal(
      await assembleTerrainDem({
        lng: 179.99,
        lat: 0,
        radiusMeters: 50000,
        tileUrl: "x/{z}/{x}/{y}",
      }),
      null,
    );
  });

  it("records partial default Terrarium tile coverage when some requests fail", async () => {
    await withMockTerrariumTiles(
      (requestIndex) => ({ ok: requestIndex !== 0 }),
      async () => {
        const dem = await assembleTerrainDem({ lng: 0, lat: 0, radiusMeters: 2_000 });
        assert.ok(dem);
        const terrainTiles = dem.terrainTiles;
        assert.ok(terrainTiles);
        assert.ok(terrainTiles.requested > 1);
        assert.deepEqual(terrainTiles, {
          loaded: terrainTiles.requested - 1,
          requested: terrainTiles.requested,
        });
      },
    );
  });

  it("records complete default Terrarium tile coverage when every request succeeds", async () => {
    await withMockTerrariumTiles(
      () => ({ ok: true }),
      async () => {
        const dem = await assembleTerrainDem({ lng: 0, lat: 0, radiusMeters: 2_000 });
        assert.ok(dem);
        const terrainTiles = dem.terrainTiles;
        assert.ok(terrainTiles);
        assert.ok(terrainTiles.requested > 0);
        assert.equal(terrainTiles.loaded, terrainTiles.requested);
      },
    );
  });

  it("does not count a decoded tile whose dimensions do not match the mosaic", async () => {
    await withMockTerrariumTiles(
      (requestIndex) => ({ ok: true, size: requestIndex === 0 ? 255 : 256 }),
      async () => {
        const dem = await assembleTerrainDem({ lng: 0, lat: 0, radiusMeters: 2_000 });
        assert.ok(dem);
        const terrainTiles = dem.terrainTiles;
        assert.ok(terrainTiles);
        assert.deepEqual(terrainTiles, {
          loaded: terrainTiles.requested - 1,
          requested: terrainTiles.requested,
        });
      },
    );
  });

  it("records missing tiles returned as null by a custom provider", async () => {
    let requestIndex = 0;
    const dem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 2_000,
      terrainSource: {
        tileSize: 256,
        maxZoom: 15,
        metadata: { identifier: "custom", urlTemplate: "custom://terrain" },
        fetchTile: async () => {
          const missing = requestIndex === 0;
          requestIndex += 1;
          return missing
            ? null
            : { width: 256, height: 256, values: new Float32Array(256 * 256).fill(10) };
        },
      },
    });

    assert.ok(dem);
    const terrainTiles = dem.terrainTiles;
    assert.ok(terrainTiles);
    assert.deepEqual(terrainTiles, {
      loaded: terrainTiles.requested - 1,
      requested: terrainTiles.requested,
    });
  });

  it("does not count all-NaN full-size custom tiles but still returns the DEM", async () => {
    let requestIndex = 0;
    const dem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 2_000,
      terrainSource: {
        tileSize: 256,
        maxZoom: 15,
        metadata: { identifier: "custom", urlTemplate: "custom://terrain" },
        fetchTile: async () => {
          const values = new Float32Array(256 * 256);
          values.fill(requestIndex++ === 0 ? Number.NaN : 10);
          return { width: 256, height: 256, values };
        },
      },
    });

    assert.ok(dem);
    const terrainTiles = dem.terrainTiles;
    assert.ok(terrainTiles);
    assert.ok(terrainTiles.requested > 1);
    assert.deepEqual(terrainTiles, {
      loaded: terrainTiles.requested - 1,
      requested: terrainTiles.requested,
    });
  });

  it("counts a custom tile containing both NaN and finite elevations", async () => {
    const dem = await assembleTerrainDem({
      lng: 0,
      lat: 0,
      radiusMeters: 2_000,
      terrainSource: {
        tileSize: 256,
        maxZoom: 15,
        metadata: { identifier: "custom", urlTemplate: "custom://terrain" },
        fetchTile: async () => {
          const values = new Float32Array(256 * 256).fill(Number.NaN);
          values[values.length - 1] = 10;
          return { width: 256, height: 256, values };
        },
      },
    });

    assert.ok(dem);
    const terrainTiles = dem.terrainTiles;
    assert.ok(terrainTiles);
    assert.equal(terrainTiles.loaded, terrainTiles.requested);
  });
});

describe("computeViewshedAsync", () => {
  it("falls back to this thread where Workers are unavailable", async () => {
    // node:test has no Worker global, which is also the SSR / locked-down
    // webview case: the fallback must produce a real viewshed, not an error.
    const dem = demOf(11, 11, () => 0);
    const [sync, viaAsync] = [
      computeViewshed(dem, CENTRE),
      await computeViewshedAsync(dem, CENTRE),
    ];
    assert.equal(viaAsync.visibleCells, sync.visibleCells);
    assert.deepEqual(Array.from(viaAsync.visible), Array.from(sync.visible));
    assert.equal(viaAsync.observerGroundMeters, sync.observerGroundMeters);
  });

  it("honours the radius through the async path", async () => {
    const dem = demOf(41, 41, () => 0);
    const limited = await computeViewshedAsync(dem, CENTRE, 100);
    const unlimited = await computeViewshedAsync(dem, CENTRE);
    assert.ok(limited.visibleCells < unlimited.visibleCells);
  });

  it("rejects with AbortError when the AbortSignal is already aborted", async () => {
    const dem = demOf(11, 11, () => 0);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      computeViewshedAsync(dem, CENTRE, 0, controller.signal),
      (err: Error) => err.name === "AbortError",
    );
  });
});

describe("viewshedToRgba", () => {
  it("paints visible cells and leaves the rest transparent", () => {
    const dem = demOf(3, 3, () => 0);
    const result = computeViewshed(dem, CENTRE);
    result.visible.fill(0);
    result.visible[4] = 1; // centre cell only
    const rgba = viewshedToRgba(result);
    assert.equal(rgba[4 * 4 + 3], 110, "visible cell carries the wash alpha");
    assert.equal(rgba[0 * 4 + 3], 0, "hidden cell stays fully transparent");
  });

  it("does not mark NaN DEM cells or NaN observer grids as visible", () => {
    const demWithNan = demOf(5, 5, (row, col) => (row === 0 && col === 0 ? Number.NaN : 100));
    const res = computeViewshed(demWithNan, CENTRE);
    assert.equal(res.visible[0], 0, "NaN target cell must not be marked visible");

    const demNanObserver = demOf(5, 5, (row, col) => (row === 2 && col === 2 ? Number.NaN : 100));
    const resObs = computeViewshed(demNanObserver, CENTRE);
    assert.equal(resObs.visibleCells, 0, "NaN observer elevation must yield 0 visible cells");
  });

  it("visits every cell of a large 257x257 grid quickly with perimeter ray casting", () => {
    const size = 257;
    const flat = demOf(size, size, () => 100);
    const t0 = performance.now();
    const flatRes = computeViewshed(flat, CENTRE, 0, { curvature: false });
    const elapsedMs = performance.now() - t0;
    assert.equal(flatRes.visibleCells, size * size, "every interior cell must be visited");
    assert.ok(elapsedMs < 1500, `expected fast O(n^2) viewshed on 257x257, took ${elapsedMs}ms`);

    // Off-center observer near corner also visits all flat cells.
    const cornerObserver = {
      lng: flat.bbox[0] + (flat.bbox[2] - flat.bbox[0]) * 0.1,
      lat: flat.bbox[3] - (flat.bbox[3] - flat.bbox[1]) * 0.15,
      heightMeters: 5,
    };
    const cornerRes = computeViewshed(flat, cornerObserver, 0, { curvature: false });
    assert.equal(cornerRes.visibleCells, size * size);

    // Ridge blocking eastern half on a 257x257 grid.
    const mid = 128;
    const ridge = demOf(size, size, (col) => (col === mid + 10 ? 600 : 0));
    const ridgeRes = computeViewshed(ridge, CENTRE, 0, { curvature: false });
    assert.equal(ridgeRes.visible[mid * size + (mid + 10)], 1, "ridge crest is visible");
    assert.equal(ridgeRes.visible[mid * size + (mid + 40)], 0, "ground behind ridge is hidden");
    assert.equal(
      ridgeRes.visible[mid * size + (mid - 40)],
      1,
      "ground on observer side is visible",
    );
  });

  it("handles multi-peak and valley terrain and agrees closely with direct sightlines", () => {
    const size = 61;
    const mid = 30;
    // Synthetic multi-peak / valley DEM:
    // - Observer sits on a central hill (col=30, row=30, ~120 m)
    // - Near intervening peak to the east-northeast (col=40, row=26, ~280 m)
    // - Shadowed valley behind that peak (col=48, row=23, ~10 m)
    // - Taller distant mountain beyond the valley (col=56, row=20, ~700 m)
    // - Secondary ridge to the south-west (col=20, row=42, ~240 m) with a valley behind (col=12, row=50)
    const gaussian = (c: number, r: number, cx: number, cy: number, amp: number, sigma: number) =>
      amp * Math.exp(-(((c - cx) ** 2 + (r - cy) ** 2) / (2 * sigma * sigma)));

    const dem = demOf(size, size, (col, row) => {
      const base = 20 + 5 * Math.sin(col * 0.25) * Math.cos(row * 0.25);
      return (
        base +
        gaussian(col, row, mid, mid, 100, 3.2) +
        gaussian(col, row, 40, 26, 260, 2.5) +
        gaussian(col, row, 56, 20, 680, 3.0) +
        gaussian(col, row, 20, 42, 220, 2.8) -
        gaussian(col, row, 48, 23, 15, 2.2) -
        gaussian(col, row, 12, 50, 15, 2.2)
      );
    });

    const observer = { ...CENTRE, heightMeters: 2 };
    const result = computeViewshed(dem, observer, 0, { curvature: false });
    const at = (col: number, row: number) => result.visible[row * size + col];

    assert.equal(at(mid, mid), 1, "observer hilltop is visible");
    assert.equal(at(40, 26), 1, "intervening ENE peak is visible");
    assert.equal(at(48, 23), 0, "valley shadowed behind ENE peak is hidden");
    assert.equal(at(56, 20), 1, "taller distant peak behind valley rises into view");
    assert.equal(at(20, 42), 1, "intervening SW ridge is visible");
    assert.equal(at(12, 50), 0, "valley shadowed behind SW ridge is hidden");

    // Reference direct per-target O(n^3) sightline march on the same DEM.
    const [west, south, east, north] = dem.bbox;
    const cellLat = ((north - south) / (size - 1)) * 111320;
    const cellLon =
      ((east - west) / (size - 1)) * 111320 * Math.cos((((north + south) / 2) * Math.PI) / 180);
    const eyeMeters = dem.values[mid * size + mid] + observer.heightMeters;

    let matches = 0;
    const total = size * size;
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        let directVisible = 1;
        if (r !== mid || c !== mid) {
          const dc = c - mid;
          const dr = r - mid;
          const dist = Math.hypot(dc * cellLon, dr * cellLat);
          const steps = Math.max(Math.abs(dc), Math.abs(dr));
          let maxSlope = -Infinity;
          for (let s = 1; s < steps; s += 1) {
            const t = s / steps;
            const sc = Math.round(mid + dc * t);
            const sr = Math.round(mid + dr * t);
            const sd = Math.hypot((sc - mid) * cellLon, (sr - mid) * cellLat);
            if (sd <= 0) continue;
            const sl = (dem.values[sr * size + sc] - eyeMeters) / sd;
            if (sl > maxSlope) maxSlope = sl;
          }
          const targetSlope = (dem.values[r * size + c] - eyeMeters) / dist;
          directVisible = targetSlope > maxSlope ? 1 : 0;
        }
        if (at(c, r) === directVisible) matches += 1;
      }
    }
    const agreement = matches / total;
    assert.ok(
      agreement >= 0.95,
      `expected >= 95% cell-for-cell agreement with direct O(n^3) sightlines, got ${(agreement * 100).toFixed(2)}%`,
    );
  });
});

describe("viewshedToRasterData and viewshedToCogBytes (#4236)", () => {
  it("converts a viewshed result into EPSG:4326 RasterData with 1/0/NaN values", () => {
    const dem = demOf(4, 3, (col, row) => (col === 0 && row === 0 ? Number.NaN : 100));
    const result = computeViewshed(dem, CENTRE, 0, { curvature: false });
    result.visible.fill(0);
    result.visible[5] = 1;

    const raster = viewshedToRasterData(result, dem);
    assert.equal(raster.width, 4);
    assert.equal(raster.height, 3);
    assert.equal(raster.originX, dem.bbox[0]);
    assert.equal(raster.originY, dem.bbox[3]);
    assert.ok(Math.abs(raster.resX - (dem.bbox[2] - dem.bbox[0]) / 4) < 1e-12);
    assert.ok(Math.abs(raster.resY - (dem.bbox[3] - dem.bbox[1]) / 3) < 1e-12);
    assert.equal(raster.geoKeys.GeographicTypeGeoKey, 4326);
    assert.ok(Number.isNaN(raster.bands[0][0]), "NoData DEM cell stays NaN");
    assert.equal(raster.bands[0][1], 0, "hidden valid DEM cell is 0");
    assert.equal(raster.bands[0][5], 1, "visible cell is 1");
  });

  it("encodes a georeferenced Cloud Optimized GeoTIFF readable by geotiff.js", async () => {
    await initCogWasm(
      fs.readFileSync(path.resolve("node_modules/geolibre-wasm/geolibre_wasm_bg.wasm")),
    );
    const dem = demOf(16, 12, (col, row) => (col === 0 && row === 0 ? Number.NaN : 120));
    const result = computeViewshed(dem, CENTRE, 0, { curvature: false });

    const cogBytes = await viewshedToCogBytes(result, dem);
    assert.ok(cogBytes.length > 0);
    const tiff = await fromArrayBuffer(new Uint8Array(cogBytes).buffer);
    const image = await tiff.getImage();
    assert.equal(image.getWidth(), 16);
    assert.equal(image.getHeight(), 12);
    assert.equal((image.getGeoKeys() as Record<string, unknown>).GeographicTypeGeoKey, 4326);
    const bbox = image.getBoundingBox();
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs(bbox[i] - dem.bbox[i]) < 1e-6, `bbox[${i}] mismatch`);
    }
    const rasters = await image.readRasters();
    const band = rasters[0] as Float32Array;
    assert.ok(Number.isNaN(band[0]), "NaN DEM cell is preserved as NaN in COG");
    assert.equal(band[6 * 16 + 8], 1, "observer cell is 1");
  });
});
