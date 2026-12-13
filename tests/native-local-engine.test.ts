import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyNativeLocalStreamKind,
  nativeLocalCogProtocolUrl,
  nativeLocalLidarProtocolUrl,
  nativeLocalMediaExportUrl,
  nativeLocalVectorMetadataUrl,
  nativeLocalVectorTileUrl,
} from "../apps/geolibre-desktop/src/lib/local-media-url";
import {
  buildNativeLocalVectorTileLayer,
  cancelLocalVectorTiles,
  fetchNativeLocalVectorMetadata,
  hasNativeLocalVectorLayers,
  resolveNativeLocalStream,
} from "../apps/geolibre-desktop/src/lib/native-local-engine";
import {
  MAX_NATIVE_VECTOR_ARRAYBUFFER_BYTES,
  readLocalMediaStreamToArrayBuffer,
} from "../apps/geolibre-desktop/src/lib/file-io/vector-loader";

describe("Native Rust local data engine protocol URLs & layer builders", () => {
  it("builds platform-aware local-vector:// and local-lidar:// protocol URLs", () => {
    const linuxTile = nativeLocalVectorTileUrl("/data/buildings.parquet", {
      layer: "buildings",
      crs: "EPSG:3857",
      platform: "linux",
    });
    assert.equal(
      linuxTile,
      "local-vector://localhost/tile/{z}/{x}/{y}.pbf?path=%2Fdata%2Fbuildings.parquet&layer=buildings&crs=EPSG%3A3857",
    );

    const winTile = nativeLocalVectorTileUrl("C:\\geo\\roads.gpkg", { platform: "windows" });
    assert.equal(
      winTile,
      "http://local-vector.localhost/tile/{z}/{x}/{y}.pbf?path=C%3A%5Cgeo%5Croads.gpkg",
    );

    const spacedLayerTile = nativeLocalVectorTileUrl("/data/roads.gpkg", {
      layer: "roads ",
      platform: "linux",
    });
    assert.equal(
      spacedLayerTile,
      "local-vector://localhost/tile/{z}/{x}/{y}.pbf?path=%2Fdata%2Froads.gpkg&layer=roads+",
    );

    assert.equal(
      nativeLocalVectorMetadataUrl("/data/roads.gpkg", { platform: "macos" }),
      "local-vector://localhost/metadata?path=%2Fdata%2Froads.gpkg",
    );

    assert.equal(
      nativeLocalLidarProtocolUrl("/data/autzen.copc.laz", "linux"),
      "local-lidar://localhost/file?path=%2Fdata%2Fautzen.copc.laz",
    );
    assert.equal(
      nativeLocalLidarProtocolUrl("D:\\lidar\\scan.laz", "windows"),
      "http://local-lidar.localhost/file?path=D%3A%5Clidar%5Cscan.laz",
    );
    assert.equal(
      nativeLocalCogProtocolUrl("/data/dem.tif", "macos"),
      "local-cog://localhost/file?path=%2Fdata%2Fdem.tif",
    );
  });

  it("classifies GeoParquet, GeoPackage, COG, LiDAR, PMTiles, and MBTiles paths", () => {
    assert.equal(classifyNativeLocalStreamKind("/data/usa.parquet"), "vector");
    assert.equal(classifyNativeLocalStreamKind("/data/usa.geoparquet"), "vector");
    assert.equal(classifyNativeLocalStreamKind("/data/usa.gpq"), null);
    assert.equal(classifyNativeLocalStreamKind("/data/usa.gpkg"), "vector");
    assert.equal(classifyNativeLocalStreamKind("/data/usa.fgb"), "vector");
    assert.equal(classifyNativeLocalStreamKind("/data/usa.shp"), "vector");
    assert.equal(resolveNativeLocalStream("/data/usa.shp", { platform: "linux" }), null);
    assert.ok(
      resolveNativeLocalStream("/data/usa.shp", {
        platform: "linux",
        nativeDuckDbAvailable: true,
      }),
    );
    assert.equal(classifyNativeLocalStreamKind("/data/dem.tif"), "cog");
    assert.equal(classifyNativeLocalStreamKind("/data/autzen.copc.laz"), "lidar");
    assert.equal(classifyNativeLocalStreamKind("/data/cloud.las"), "lidar");
    assert.equal(classifyNativeLocalStreamKind("/data/scan/ept.json"), "lidar");
    assert.equal(classifyNativeLocalStreamKind("/data/scan/other.json"), null);
    assert.equal(classifyNativeLocalStreamKind("/data/world.pmtiles"), "pmtiles");
    assert.equal(classifyNativeLocalStreamKind("/data/base.mbtiles"), "mbtiles");
    assert.equal(classifyNativeLocalStreamKind("/data/notes.txt"), null);

    // Without nativeDuckDbAvailable, GeoParquet returns null so callers fall back cleanly;
    // GeoPackage remains supported in default builds.
    assert.equal(resolveNativeLocalStream("/data/usa.parquet", { platform: "linux" }), null);
    const gpkgStream = resolveNativeLocalStream("/data/usa.gpkg", { platform: "linux" });
    assert.ok(gpkgStream);
    assert.equal(gpkgStream.kind, "vector");

    const stream = resolveNativeLocalStream("/data/usa.parquet", {
      platform: "linux",
      nativeDuckDbAvailable: true,
    });
    assert.ok(stream);
    assert.equal(stream.kind, "vector");
    assert.ok(stream.url.startsWith("local-vector://localhost/tile/{z}/{x}/{y}.pbf?"));
    assert.ok(stream.metadataUrl?.startsWith("local-vector://localhost/metadata?"));
  });

  it("fetches TileJSON metadata and constructs a vector-tiles GeoLibreLayer", async () => {
    const fakeFetch = (async (input: RequestInfo | URL) => {
      assert.equal(
        String(input),
        "local-vector://localhost/metadata?path=%2Fdata%2Fparcels.gpkg&layer=parcels",
      );
      return new Response(
        JSON.stringify({
          layerName: "parcels",
          bounds: [-122.5, 37.7, -122.3, 37.9],
          featureCount: 250_000,
          geometryType: "MULTIPOLYGON",
          fields: ["fid", "apn", "acres"],
          minzoom: 0,
          maxzoom: 16,
          backend: "rust-gpkg-sqlite",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const meta = await fetchNativeLocalVectorMetadata(
      "/data/parcels.gpkg",
      { layer: "parcels", platform: "linux" },
      fakeFetch,
    );
    assert.equal(meta.layerName, "parcels");
    assert.equal(meta.featureCount, 250_000);
    assert.deepEqual(meta.bounds, [-122.5, 37.7, -122.3, 37.9]);

    // Even when options omits `layer`, tile URL binds to `metadata.layerName` and sets `source.sourceLayer`.
    const layer = buildNativeLocalVectorTileLayer("SF Parcels", "/data/parcels.gpkg", meta, {
      platform: "linux",
    });
    assert.equal(layer.type, "vector-tiles");
    assert.equal(layer.source.type, "vector");
    assert.equal(layer.source.sourceLayer, "parcels");
    assert.deepEqual(layer.source.tiles, [
      "local-vector://localhost/tile/{z}/{x}/{y}.pbf?path=%2Fdata%2Fparcels.gpkg&layer=parcels",
    ]);
    assert.equal(layer.metadata.sourceKind, "native-local-vector");
    assert.equal(layer.metadata.sourceLayer, "parcels");
    assert.deepEqual(layer.metadata.sourceLayers, ["parcels"]);
    assert.equal(layer.metadata.geometryType, "polygon");
    assert.equal(layer.metadata.featureCount, 250_000);
  });

  it("builds local-media:// export URLs, optional vector tile gen params, and streams Range chunks", async () => {
    const token = "a".repeat(64);
    assert.equal(
      nativeLocalMediaExportUrl(token, "export.fgb", "linux"),
      `local-media://localhost/export/${token}/export.fgb`,
    );
    assert.equal(
      nativeLocalMediaExportUrl(token, "export.fgb", "windows"),
      `http://local-media.localhost/export/${token}/export.fgb`,
    );
    assert.equal(
      nativeLocalMediaExportUrl(token, undefined, "macos"),
      `local-media://localhost/export/${token}`,
    );

    const genTileUrl = nativeLocalVectorTileUrl("/data/roads.gpkg", {
      gen: 7,
      platform: "linux",
    });
    assert.equal(
      genTileUrl,
      "local-vector://localhost/tile/{z}/{x}/{y}.pbf?path=%2Fdata%2Froads.gpkg&gen=7",
    );

    // Safe no-op outside Tauri webview, and rejects invalid supplied generations.
    assert.equal(await cancelLocalVectorTiles(7), 0);
    assert.equal(await cancelLocalVectorTiles(), 0);
    await assert.rejects(() => cancelLocalVectorTiles(-1), RangeError);
    await assert.rejects(() => cancelLocalVectorTiles(2 ** 53), RangeError);
    await assert.rejects(() => cancelLocalVectorTiles(1.5), RangeError);

    assert.equal(hasNativeLocalVectorLayers([]), false);
    const localLayer = buildNativeLocalVectorTileLayer(
      "Roads",
      "/data/roads.gpkg",
      {
        layerName: "roads",
        bounds: null,
        featureCount: 10,
        geometryType: "LINESTRING",
        fields: [],
        minzoom: 0,
        maxzoom: 16,
        backend: "rust-gpkg-sqlite",
      },
      { platform: "linux" },
    );
    assert.equal(hasNativeLocalVectorLayers([localLayer]), true);

    // Oversized exports are rejected before allocating or issuing fetch calls.
    let fetchCalled = false;
    await assert.rejects(
      () =>
        readLocalMediaStreamToArrayBuffer(
          `local-media://localhost/export/${token}/export.fgb`,
          MAX_NATIVE_VECTOR_ARRAYBUFFER_BYTES + 1,
          (async () => {
            fetchCalled = true;
            return new Response();
          }) as typeof fetch,
        ),
      /ArrayBuffer limit/,
    );
    assert.equal(fetchCalled, false);

    // Multi-chunk Range assembly over local-media://.
    const fullBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const requestedRanges: string[] = [];
    const rangeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const range = headers.get("Range") ?? "";
      requestedRanges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      assert.ok(match, `expected Range header, got "${range}"`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      const slice = fullBytes.slice(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${end}/${fullBytes.byteLength}`,
          "Content-Length": String(slice.byteLength),
        },
      });
    }) as typeof fetch;

    const assembled = await readLocalMediaStreamToArrayBuffer(
      `local-media://localhost/export/${token}/export.fgb`,
      fullBytes.byteLength,
      rangeFetch,
      4,
    );
    assert.deepEqual(requestedRanges, ["bytes=0-3", "bytes=4-7", "bytes=8-9"]);
    assert.deepEqual(new Uint8Array(assembled), fullBytes);
  });
});
