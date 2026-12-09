import assert from "node:assert/strict";
import test from "node:test";
import {
  boxesTouch,
  fillGaps,
  mosaicFitBounds,
  mosaicLayerBounds,
  normalizeBbox,
  paintRender,
  parseRenderTileUrl,
  pickOverview,
  renderTileUrl,
  specFromTileUrl,
  stretchFor,
  tileLonLatBounds,
  withRenderStyle,
  type RenderBand,
  type RenderStyle,
  type StacRenderSpec,
} from "../packages/plugins/src/plugins/stac-render";

const band = (name: string, extra: Partial<RenderBand> = {}): RenderBand => ({
  href: `https://x.test/${name}.tif`,
  index: 1,
  scale: 1,
  offset: 0,
  ...extra,
});

const rgb: StacRenderSpec = { kind: "rgb", bands: [band("r"), band("g"), band("b")] };
const ndvi: StacRenderSpec = {
  kind: "index",
  formula: "(nir - red) / (nir + red)",
  bands: [band("nir"), band("red")],
};

const tile = (spec: StacRenderSpec) =>
  renderTileUrl(spec).replace("{z}", "10").replace("{x}", "3").replace("{y}", "4");

test("a rendering's tile URL round-trips through the parser", () => {
  for (const spec of [rgb, ndvi]) {
    assert.deepEqual(parseRenderTileUrl(tile(spec)), { z: 10, x: 3, y: 4, spec });
  }
});

test("the parser refuses a recipe that is not safe to fetch or evaluate", () => {
  const url = (spec: unknown) =>
    `stacrender://tile/1/0/0?s=${encodeURIComponent(JSON.stringify(spec))}`;
  const http = { ...rgb, bands: rgb.bands.map((b) => ({ ...b, href: "http://x.test/a.tif" })) };
  assert.equal(parseRenderTileUrl(url(http)), null, "plain http");
  const file = { ...rgb, bands: rgb.bands.map((b) => ({ ...b, href: "file:///etc/passwd" })) };
  assert.equal(parseRenderTileUrl(url(file)), null, "file URL");
  assert.equal(
    parseRenderTileUrl(url({ ...rgb, bands: rgb.bands.slice(0, 2) })),
    null,
    "two bands",
  );
  assert.equal(parseRenderTileUrl(url({ ...ndvi, formula: "alert(nir)" })), null, "code");
  assert.equal(
    parseRenderTileUrl(url({ ...ndvi, formula: "nir / red / green" })),
    null,
    "band count",
  );
  assert.equal(
    parseRenderTileUrl(url({ ...rgb, bands: rgb.bands.map((b) => ({ ...b, scale: 0 })) })),
    null,
    "zero scale",
  );
  assert.equal(parseRenderTileUrl("stacrender://tile/1/0/0?s=not-json"), null);
  assert.equal(parseRenderTileUrl("https://x.test/1/0/0"), null);
});

test("stretchFor reads a scaled band as reflectance and an unscaled one by its sample size", () => {
  assert.deepEqual(stretchFor(band("a", { scale: 0.0001, offset: -0.1 }), 16), {
    low: 0,
    high: 0.3,
  });
  assert.deepEqual(stretchFor(band("a"), 8), { low: 0, high: 255 });
  assert.deepEqual(stretchFor(band("a"), 16), { low: 0, high: 3000 });
});

test("paintRender stretches colour channels and clears pixels with no data", () => {
  const stretch = { low: 0, high: 100 };
  const out = new Uint8ClampedArray(8);
  paintRender(
    rgb,
    [
      [40, NaN],
      [100, 0],
      [0, 0],
    ],
    [stretch, stretch, stretch],
    out,
  );
  assert.deepEqual([...out.slice(0, 4)], [102, 255, 0, 255]);
  assert.equal(out[7], 0, "a NaN band leaves the pixel transparent");
});

test("paintRender draws an index on its ramp, clamped to -1..1", () => {
  const out = new Uint8ClampedArray(12);
  // NDVI of (nir, red): 1 (all nir), 0 (equal), and 0/0 which is not a number.
  paintRender(
    ndvi,
    [
      [1, 1, 0],
      [0, 1, 0],
    ],
    [],
    out,
  );
  assert.deepEqual([...out.slice(0, 4)], [0x01, 0x66, 0x5e, 255], "full vegetation end");
  assert.deepEqual([...out.slice(4, 8)], [0xf5, 0xf5, 0xf5, 255], "zero is the pale middle");
  assert.equal(out[11], 0, "a result that is not a number is transparent");
});

test("pickOverview takes the coarsest image still fine enough for the tile", () => {
  assert.equal(pickOverview([10, 20, 40, 80], 50), 2);
  assert.equal(pickOverview([10, 20, 40, 80], 5), 0);
  assert.equal(pickOverview([10, 20, 40, 80], 1000), 3);
});

test("a style round-trips through the tile URL, and a reset gives back the plain URL", () => {
  const styled = withRenderStyle(ndvi, { ramp: "RdYlGn", min: -0.2, max: 0.8 });
  assert.deepEqual(styled.style, { ramp: "RdYlGn", min: -0.2, max: 0.8 });
  assert.deepEqual(specFromTileUrl(renderTileUrl(styled)), styled);
  // Defaults are left out, so resetting is the original recipe and the original URL.
  const reset = withRenderStyle(styled, { gain: 1, gamma: 1, ramp: "BrBG", min: -1, max: 1 });
  assert.equal(reset.style, undefined);
  assert.equal(renderTileUrl(reset), renderTileUrl(ndvi));
});

test("the parser refuses a style that could not be drawn", () => {
  const url = (style: unknown) =>
    `stacrender://tile/1/0/0?s=${encodeURIComponent(JSON.stringify({ ...ndvi, style }))}`;
  assert.notEqual(parseRenderTileUrl(url({ ramp: "Spectral", min: 0, max: 1 })), null);
  assert.equal(parseRenderTileUrl(url({ ramp: "nonsense" })), null, "unknown ramp");
  assert.equal(parseRenderTileUrl(url({ min: 1, max: 1 })), null, "empty window");
  assert.equal(parseRenderTileUrl(url({ min: 2, max: 1 })), null, "backwards window");
  assert.equal(parseRenderTileUrl(url({ gain: 0 })), null, "zero gain");
  assert.equal(parseRenderTileUrl(url({ gamma: Infinity })), null, "infinite gamma");
  assert.equal(parseRenderTileUrl(url("bright")), null, "not an object");
});

test("brightness and gamma change a colour composite, and the default leaves it alone", () => {
  const stretch = { low: 0, high: 100 };
  const paint = (style?: RenderStyle) => {
    const out = new Uint8ClampedArray(4);
    paintRender(
      { ...rgb, ...(style ? { style } : {}) },
      [[20], [20], [20]],
      [stretch, stretch, stretch],
      out,
    );
    return out[0];
  };
  assert.equal(paint(), 51, "20 of 100 is a fifth of the way");
  assert.equal(paint({ gain: 2 }), 102, "double the gain doubles it");
  assert.ok(paint({ gamma: 2 }) > paint(), "a higher gamma lifts mid-tones");
  assert.ok(paint({ gamma: 0.5 }) < paint(), "a lower gamma deepens them");
});

test("an index follows its ramp and value window", () => {
  const paint = (value: number, style?: RenderStyle) => {
    const out = new Uint8ClampedArray(4);
    // nir = value, red = 0, so NDVI is 1 for any positive value; use a formula-free pair instead.
    paintRender(
      {
        kind: "index",
        formula: "a - b",
        bands: [band("a"), band("b")],
        ...(style ? { style } : {}),
      },
      [[value], [0]],
      [],
      out,
    );
    return [...out];
  };
  // The window's middle is the pale stop whatever its ends are.
  assert.deepEqual(paint(0.5, { min: 0, max: 1 }).slice(0, 3), [0xf5, 0xf5, 0xf5]);
  // The low end of the window is the low colour, the high end the high one.
  assert.deepEqual(paint(0, { min: 0, max: 1 }).slice(0, 3), [0x8c, 0x51, 0x0a]);
  assert.deepEqual(paint(1, { min: 0, max: 1 }).slice(0, 3), [0x01, 0x66, 0x5e]);
  // Another ramp changes the colours, not where they fall.
  assert.deepEqual(paint(1, { ramp: "Greys" }).slice(0, 3), [255, 255, 255]);
  // Past the window is clamped to its end.
  assert.deepEqual(paint(5, { min: 0, max: 1 }).slice(0, 3), [0x01, 0x66, 0x5e]);
});

const access = (href: string) => ({
  catalogUrl: "https://planetarycomputer.microsoft.com/api/stac/v1",
  collectionId: "sentinel-2-l2a",
  href,
});

test("a band keeps its own address and how to sign it, and a recipe never carries a signature", () => {
  const href = "https://acct.blob.core.windows.net/c/B04.tif";
  const private4 = { ...band("r"), href, access: access(href), nodata: 0 };
  const spec: StacRenderSpec = {
    kind: "rgb",
    bands: [private4, { ...private4 }, { ...private4 }],
  };
  const url = renderTileUrl(spec);
  assert.doesNotMatch(decodeURIComponent(url), /sig=|sv=|se=/);
  assert.deepEqual(
    parseRenderTileUrl(url.replace("{z}", "1").replace("{x}", "0").replace("{y}", "0"))?.spec,
    spec,
  );
});

test("access info for a different file than the band reads is refused", () => {
  const href = "https://acct.blob.core.windows.net/c/B04.tif";
  const wrong = {
    ...band("r"),
    href,
    access: access("https://acct.blob.core.windows.net/c/OTHER.tif"),
  };
  const url = `stacrender://tile/1/0/0?s=${encodeURIComponent(
    JSON.stringify({ kind: "rgb", bands: [wrong, wrong, wrong] }),
  )}`;
  assert.equal(parseRenderTileUrl(url), null);
  const plain = { ...band("r"), nodata: "none" };
  const bad = `stacrender://tile/1/0/0?s=${encodeURIComponent(
    JSON.stringify({ kind: "rgb", bands: [plain, plain, plain] }),
  )}`;
  assert.equal(parseRenderTileUrl(bad), null, "a no-data value must be a number");
});

test("the index window is judged as it will be drawn, with the default end for one not given", () => {
  const url = (style: unknown) =>
    `stacrender://tile/1/0/0?s=${encodeURIComponent(JSON.stringify({ ...ndvi, style }))}`;
  // A minimum of 1 or 2 leaves the default maximum of 1: no window.
  assert.equal(parseRenderTileUrl(url({ min: 1 })), null);
  assert.equal(parseRenderTileUrl(url({ min: 2 })), null);
  // Likewise a maximum at or below the default minimum of -1.
  assert.equal(parseRenderTileUrl(url({ max: -1 })), null);
  assert.notEqual(parseRenderTileUrl(url({ min: 0 })), null);
  assert.notEqual(parseRenderTileUrl(url({ max: 0.5 })), null);
});

test("missing data in any band is transparent even when the formula would give a number", () => {
  const out = new Uint8ClampedArray(4);
  // a ^ 0 is 1 whatever a is, including a missing value.
  paintRender(
    { kind: "index", formula: "a ^ 0 + b", bands: [band("a"), band("b")] },
    [[NaN], [0.5]],
    [],
    out,
  );
  assert.equal(out[3], 0);
});

const scene = (name: string, count = 3) => ({
  bbox: [4, 51, 5, 52] as [number, number, number, number],
  bands: Array.from({ length: count }, (_, i) => band(`${name}${i}`)),
});

test("a mosaic recipe round-trips, and one scene alone carries no list", () => {
  const mosaic: StacRenderSpec = { ...rgb, under: [scene("u1"), scene("u2")] };
  assert.deepEqual(parseRenderTileUrl(tile(mosaic))?.spec, mosaic);
  assert.deepEqual(parseRenderTileUrl(tile({ ...rgb, under: [] }))?.spec, rgb);
  const index: StacRenderSpec = { ...ndvi, under: [scene("n", 2)] };
  assert.deepEqual(parseRenderTileUrl(tile(index))?.spec, index);
  // A style edit keeps the scenes.
  assert.deepEqual(withRenderStyle(mosaic, { gain: 2 }).under, mosaic.under);
});

test("the parser refuses a mosaic whose scenes are not valid", () => {
  const bad = (under: unknown) =>
    parseRenderTileUrl(tile({ ...rgb, under } as unknown as StacRenderSpec));
  assert.equal(bad([scene("u", 2)]), null, "a scene must have as many bands as the recipe");
  assert.equal(bad([{ ...scene("u"), bbox: [4, 52, 5, 51] }]), null, "south past north");
  assert.equal(bad([{ ...scene("u"), bbox: [4, 51, 5] }]), null, "a box has four numbers");
  assert.equal(bad([{ ...scene("u"), bbox: [4, 51, 5, 95] }]), null, "latitude out of range");
  assert.equal(
    bad([{ ...scene("u"), bbox: [200, -10, 100, 10] }]),
    null,
    "unwrapped box with east before west",
  );
  assert.equal(
    bad([{ bbox: [4, 51, 5, 52], bands: [band("a"), band("b"), band("c", { href: "http://x" })] }]),
    null,
    "every band of every scene must be https",
  );
  assert.equal(bad("nope"), null);
  assert.equal(
    bad(Array.from({ length: 25 }, (_, i) => scene(`m${i}`))),
    null,
    "no more than 24 scenes under the top one",
  );
  assert.ok(bad(Array.from({ length: 24 }, (_, i) => scene(`m${i}`))));
});

test("fillGaps keeps what the base has and takes only the empty pixels", () => {
  const base = new Uint8ClampedArray([1, 2, 3, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
  const over = new Uint8ClampedArray([9, 9, 9, 255, 7, 8, 9, 255, 5, 5, 5, 0]);
  fillGaps(base, over);
  assert.deepEqual([...base], [1, 2, 3, 255, 7, 8, 9, 255, 0, 0, 0, 0]);
});

test("a tile's degree bounds and the box test", () => {
  const [west, south, east, north] = tileLonLatBounds(1, 1, 0);
  assert.equal(west, 0);
  assert.equal(east, 180);
  assert.equal(south, 0);
  assert.ok(Math.abs(north - 85.0511287798) < 1e-6);
  assert.equal(boxesTouch([0, 0, 1, 1], [1, 1, 2, 2]), true, "shared corner touches");
  assert.equal(boxesTouch([0, 0, 1, 1], [1.1, 0, 2, 1]), false);
});

test("antimeridian boxes parse, normalize, match tiles on both sides, and keep valid bounds", () => {
  const crossing: [number, number, number, number] = [177, -20, -178, -16];
  const unwrapped: [number, number, number, number] = [177, -20, 182, -16];
  assert.deepEqual(normalizeBbox(crossing), crossing);
  assert.deepEqual(normalizeBbox(unwrapped), crossing);
  assert.deepEqual(normalizeBbox([180, -20, 185, -16]), [-180, -20, -175, -16]);
  assert.deepEqual(normalizeBbox([0, -10, 360, 10]), [-180, -10, 180, 10]);

  const fromCrossing = parseRenderTileUrl(
    tile({ ...rgb, under: [{ bbox: crossing, bands: scene("u").bands }] }),
  );
  assert.deepEqual(fromCrossing?.spec.under?.[0]?.bbox, crossing);
  const fromUnwrapped = parseRenderTileUrl(
    tile({ ...rgb, under: [{ bbox: unwrapped, bands: scene("u").bands }] }),
  );
  assert.deepEqual(fromUnwrapped?.spec.under?.[0]?.bbox, crossing);

  // Tiles on either side of 180 degrees match; tiles far away or in the middle do not.
  assert.equal(boxesTouch([175, -21, 180, -15], crossing), true, "east of antimeridian");
  assert.equal(boxesTouch([-180, -21, -175, -15], crossing), true, "west of antimeridian");
  assert.equal(boxesTouch([-180, -21, -175, -15], unwrapped), true, "west side vs unwrapped");
  assert.equal(boxesTouch([0, -21, 10, -15], crossing), false, "middle of world");
  assert.equal(boxesTouch([170, -21, 176, -15], crossing), false, "just west of east half");
  assert.equal(boxesTouch([-177, -21, -170, -15], crossing), false, "just east of west half");

  // MapLibre tile bounds widen across [-180, 180] when crossing, while fitBounds stays contiguous.
  assert.deepEqual(mosaicLayerBounds([crossing, [-179, -19, -175, -15]]), [-180, -20, 180, -15]);
  assert.deepEqual(mosaicFitBounds([crossing, [-179, -19, -175, -15]]), [177, -20, 185, -15]);
  assert.deepEqual(
    mosaicLayerBounds([
      [4, 51, 5, 52],
      [5, 50, 6, 53],
    ]),
    [4, 50, 6, 53],
  );
  assert.deepEqual(
    mosaicFitBounds([
      [4, 51, 5, 52],
      [5, 50, 6, 53],
    ]),
    [4, 50, 6, 53],
  );
});
