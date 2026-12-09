import assert from "node:assert/strict";
import test from "node:test";
import { useAppStore } from "@geolibre/core";
import type { RasterLayerInfo } from "maplibre-gl-raster";
import {
  RASTER_MOSAIC_METADATA_KEY,
  rasterMosaicFile,
  rasterMosaicOf,
} from "../packages/plugins/src/plugins/raster-mosaic-manifest";
import {
  isUnsavableLocalRaster,
  syncRasterLayersToStore,
  type RasterSyncableControl,
} from "../packages/plugins/src/plugins/raster-layer-sync";
import type { StacItem } from "../packages/plugins/src/plugins/stac-api";
import {
  joinRanges,
  sampleExtrema,
  valueRange,
  virtualMosaicKeys,
  virtualMosaicManifest,
} from "../packages/plugins/src/plugins/stac-virtual-mosaic";

const COG = "image/tiff; application=geotiff; profile=cloud-optimized";
const BOX: [number, number, number, number] = [-85, 38, -84, 39];

function item(id: string, assets: Record<string, { href: string; type?: string }>): StacItem {
  return { type: "Feature", id, properties: {}, geometry: null, assets } as unknown as StacItem;
}

const tiles = [
  item("a", {
    data: { href: "https://x.test/a.tif", type: COG },
    thumbnail: { href: "https://x.test/a.png", type: "image/png" },
    lone: { href: "https://x.test/lone.tif", type: COG },
  }),
  item("b", {
    data: { href: "https://x.test/b.tif", type: COG },
    thumbnail: { href: "https://x.test/b.png", type: "image/png" },
  }),
];

test("a file mosaic is offered for a GeoTIFF asset two results share", () => {
  const box = () => BOX;
  assert.deepEqual(virtualMosaicKeys(tiles, box), ["data"]);
  assert.deepEqual(virtualMosaicKeys(tiles.slice(0, 1), box), []);
  assert.deepEqual(
    virtualMosaicKeys(tiles, box, () => false),
    [],
  );
  // The same file twice, or a result with no footprint, is not a second file.
  assert.deepEqual(virtualMosaicKeys([tiles[0], tiles[0]], box), []);
  assert.deepEqual(
    virtualMosaicKeys(tiles, (entry) => (entry.id === "b" ? null : BOX)),
    [],
  );
});

test("the tile list takes one asset of each result that has a box", () => {
  const manifest = virtualMosaicManifest([...tiles, tiles[0]], "data", (entry) =>
    entry.id === "b" ? null : BOX,
  );
  assert.deepEqual(manifest.features, [
    { type: "Feature", id: "a", bbox: BOX, assets: { data: { href: "https://x.test/a.tif" } } },
  ]);
});

test("antimeridian items widen to full longitude so single-bbox readers cover both sides", () => {
  const crossing: [number, number, number, number] = [177, -20, -178, -16];
  const unwrapped: [number, number, number, number] = [177, -20, 182, -16];
  const manifest = virtualMosaicManifest(tiles, "data", (entry) =>
    entry.id === "a" ? crossing : unwrapped,
  );
  assert.deepEqual(
    manifest.features.map((feature) => ({ id: feature.id, bbox: feature.bbox })),
    [
      { id: "a", bbox: [-180, -20, 180, -16] },
      { id: "b", bbox: [-180, -20, 180, -16] },
    ],
  );
});

test("a saved tile list is read back, and an unusable one is not", async () => {
  const manifest = virtualMosaicManifest(tiles, "data", () => BOX);
  const metadata = { [RASTER_MOSAIC_METADATA_KEY]: manifest };
  assert.deepEqual(rasterMosaicOf(JSON.parse(JSON.stringify(metadata))), manifest);
  const file = rasterMosaicFile(manifest);
  assert.match(file.name, /\.json$/);
  assert.deepEqual(JSON.parse(await file.text()), manifest);

  assert.equal(rasterMosaicOf({}), null);
  const local = structuredClone(manifest);
  local.features[0].assets.data.href = "file:///etc/passwd";
  assert.equal(rasterMosaicOf({ [RASTER_MOSAIC_METADATA_KEY]: local }), null);

  // Only the checked fields come back: the raster control reads `visual` before `data`.
  const extra = structuredClone(manifest) as unknown as {
    features: { assets: Record<string, unknown>; extra?: unknown }[];
  };
  extra.features[0].assets.visual = { href: "blob:http://localhost/other" };
  extra.features[0].extra = "ignored";
  assert.deepEqual(rasterMosaicOf({ [RASTER_MOSAIC_METADATA_KEY]: extra }), manifest);
});

test("the value range skips empty cells", () => {
  assert.deepEqual(
    valueRange(
      [
        [5, -9999, 7],
        [Number.NaN, 3],
      ],
      -9999,
    ),
    [3, 7],
  );
  assert.equal(valueRange([[4, 4]]), null);
  assert.equal(valueRange([]), null);
});

test("the ranges of several files are joined", () => {
  assert.deepEqual(joinRanges([[3, 7], null, [1, 5]]), [1, 7]);
  assert.equal(joinRanges([null]), null);
  assert.equal(
    joinRanges([
      [10, 10],
      [10, 10],
    ]),
    null,
    "constant across all files is still null",
  );
  // A sentinel is dropped file by file, so one file's -32768 cannot lower another's range.
  const first = sampleExtrema([[100, 200, -9999]], -9999);
  const second = sampleExtrema([[150, 250, -32768]], -32768);
  assert.deepEqual(joinRanges([first, second]), [100, 250]);
  // A flat/constant DEM tile still contributes its elevation to the combined range.
  const flat = sampleExtrema([[10, 10, -9999]], -9999);
  assert.deepEqual(flat, [10, 10]);
  assert.deepEqual(joinRanges([flat, first]), [10, 200]);
});

test("a mosaic layer can be saved and does not offer its tile list as raster bytes", () => {
  useAppStore.getState().newProject();
  const info = {
    id: "mosaic-1",
    name: "Mosaic",
    source: { kind: "file", fileName: "mosaic.json", objectUrl: "blob:test/1" },
    memberUrls: null,
    attribution: null,
    bandCount: 1,
    bandNames: null,
    beforeId: null,
    bounds: null,
    loading: false,
    error: null,
    state: { mode: "single", bands: [1], rescale: null, visible: true, opacity: 1 },
  } as unknown as RasterLayerInfo;
  const control = {
    getState: () => ({ collapsed: true }),
    getRasters: () => [info],
  } as unknown as RasterSyncableControl;
  const layer = () => useAppStore.getState().layers.find((entry) => entry.id === "mosaic-1")!;

  syncRasterLayersToStore(control);
  assert.equal(isUnsavableLocalRaster(layer(), false), true);

  const manifest = virtualMosaicManifest(tiles, "data", () => BOX);
  useAppStore.getState().updateLayer("mosaic-1", {
    metadata: { ...layer().metadata, [RASTER_MOSAIC_METADATA_KEY]: manifest },
  });
  syncRasterLayersToStore(control);
  assert.deepEqual(rasterMosaicOf(layer().metadata), manifest);
  assert.equal(layer().metadata.localBytesUrl, undefined);
  assert.equal(isUnsavableLocalRaster(layer(), false), false);
  useAppStore.getState().newProject();
});
