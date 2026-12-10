import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreLayer } from "../packages/core/src/index";
import {
  extractLocalPathFromReference,
  extractProjectLocalPaths,
  findUnauthorizedProjectLocalPaths,
} from "../apps/geolibre-desktop/src/lib/local-archive-reauth";

function makeLayer(id: string, patch: Partial<GeoLibreLayer>): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "vector",
    visible: true,
    opacity: 1,
    metadata: {},
    ...patch,
  } as GeoLibreLayer;
}

describe("local-archive-reauth", () => {
  it("extracts absolute paths from local protocol URLs and raw paths", () => {
    assert.equal(
      extractLocalPathFromReference("/Users/alice/maps/parcels.gpkg"),
      "/Users/alice/maps/parcels.gpkg",
    );
    assert.equal(
      extractLocalPathFromReference(String.raw`C:\data\dem.tif`),
      String.raw`C:\data\dem.tif`,
    );
    assert.equal(
      extractLocalPathFromReference(
        "mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Ftiles.mbtiles",
      ),
      "/data/tiles.mbtiles",
    );
    // Literal `%20` in a filename (encoded as `%2520` in query param) must not
    // be double-decoded by `extractLocalPathFromReference`.
    assert.equal(
      extractLocalPathFromReference(
        "mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Fa%2520b.mbtiles",
      ),
      "/data/a%20b.mbtiles",
    );
    assert.equal(
      extractLocalPathFromReference(
        "http://local-pmtiles.localhost/file?path=C%3A%5Cmaps%5Cworld.pmtiles",
      ),
      String.raw`C:\maps\world.pmtiles`,
    );
    assert.equal(
      extractLocalPathFromReference("local-cog://localhost/file?path=%2Fsurvey%2Fortho.tif"),
      "/survey/ortho.tif",
    );
    assert.equal(
      extractLocalPathFromReference(
        "local-vector://localhost/tile/{z}/{x}/{y}.pbf?path=%2Fvectors%2Froads.parquet&layer=roads",
      ),
      "/vectors/roads.parquet",
    );
    assert.equal(
      extractLocalPathFromReference("geolibre-mbtiles:///var/gis/base.mbtiles"),
      "/var/gis/base.mbtiles",
    );

    // Remote URLs and relative paths are ignored.
    assert.equal(extractLocalPathFromReference("https://example.com/tiles.pmtiles"), null);
    assert.equal(extractLocalPathFromReference("s3://bucket/dem.tif"), null);
    assert.equal(extractLocalPathFromReference("relative/file.geojson"), null);
  });

  it("collects deduplicated local file references across project layers", () => {
    const layers: GeoLibreLayer[] = [
      makeLayer("l1", {
        sourcePath: "/data/buildings.geojson",
        metadata: { localFilePath: "/data/buildings.geojson" },
      }),
      makeLayer("l2", {
        metadata: {
          localFilePath: "/data/terrain.tif",
          cogUrl: "local-cog://localhost/file?path=%2Fdata%2Fterrain.tif",
        },
      }),
      makeLayer("l3", {
        metadata: {
          tiles: ["mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Fbasemap.mbtiles"],
        },
      }),
      makeLayer("l4", {
        metadata: {
          pmtilesUrl: "local-pmtiles://localhost/file?path=%2Fdata%2Fworld.pmtiles",
          url: "https://remote.example/ignore.geojson",
        },
      }),
      // Add Data MBTiles layers store the local path only in `layer.source.tiles`.
      makeLayer("l5", {
        source: {
          type: "vector",
          tiles: ["mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fdata%2Fadd-data.mbtiles"],
        },
      }),
    ];

    assert.deepEqual(extractProjectLocalPaths(layers), [
      "/data/buildings.geojson",
      "/data/terrain.tif",
      "/data/basemap.mbtiles",
      "/data/world.pmtiles",
      "/data/add-data.mbtiles",
    ]);
  });

  it("queries check_local_paths_authorized and returns only unauthorized paths", async () => {
    const layers: GeoLibreLayer[] = [
      makeLayer("l1", { sourcePath: "/granted/a.gpkg" }),
      makeLayer("l2", {
        metadata: {
          tiles: ["mbtiles://localhost/tile/{z}/{x}/{y}?path=%2Fmissing%2Fb.mbtiles"],
        },
      }),
    ];

    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const unauthorized = await findUnauthorizedProjectLocalPaths(layers, {
      invokeFn: async <T>(cmd: string, args?: Record<string, unknown>) => {
        calls.push({ cmd, args });
        return ["/missing/b.mbtiles"] as T;
      },
    });

    assert.deepEqual(unauthorized, ["/missing/b.mbtiles"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "check_local_paths_authorized");
    assert.deepEqual(calls[0].args, {
      paths: ["/granted/a.gpkg", "/missing/b.mbtiles"],
    });
  });
});
