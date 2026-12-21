/**
 * Regression tests for Whitebox raster + vector CRS alignment (issue #4235).
 *
 * Map vector layers in GeoLibre are always RFC 7946 WGS84 (EPSG:4326), while
 * loaded DEMs and rasters retain their native CRS (e.g. UTM Zone 17N /
 * EPSG:32617). Whitebox evaluates vector coordinates directly in the raster's
 * coordinate system, so unaligned WGS84 points fail with
 * "no station points intersect valid DEM cells".
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import { fromArrayBuffer, writeArrayBuffer } from "geotiff";
import { initTools, listManifests } from "geolibre-wasm/tools";
import {
  alignVectorInputToRasterCrs,
  initCogWasm,
  readRasterCrsFromTiffBytes,
  runWhiteboxToolWasm,
  type WhiteboxTool,
} from "@geolibre/processing";

let viewshedManifest: WhiteboxTool | undefined;
let extractManifest: WhiteboxTool | undefined;

before(async () => {
  await initTools(fs.readFileSync(path.resolve("node_modules/geolibre-wasm/geolibre-cli.wasm")));
  await initCogWasm(
    fs.readFileSync(path.resolve("node_modules/geolibre-wasm/geolibre_wasm_bg.wasm")),
  );
  const manifests = await listManifests();
  viewshedManifest = manifests.find((m) => m.id === "viewshed") as WhiteboxTool | undefined;
  extractManifest = manifests.find((m) => m.id === "extract_raster_values_at_points") as
    | WhiteboxTool
    | undefined;
});

/** Build a small projected EPSG:32617 (UTM 17N) GeoTIFF around Cleveland, OH. */
async function makeUtm17nDemBytes(): Promise<Uint8Array> {
  const width = 40;
  const height = 40;
  const values = new Float32Array(width * height);
  // Gently sloped terrain around 225 m elevation.
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      values[row * width + col] = 200 + col * 1.5 + (height - row) * 0.5;
    }
  }
  const buffer = await writeArrayBuffer(values, {
    width,
    height,
    GTModelTypeGeoKey: 1,
    GTRasterTypeGeoKey: 1,
    ProjectedCSTypeGeoKey: 32617,
    // Covers [435500..436700, 4590700..4591900], which contains (-81.764376, 41.471215) -> (436174.6, 4591350.5)
    ModelTiepoint: [0, 0, 0, 435500, 4591900, 0],
    ModelPixelScale: [30, 30, 0],
  });
  return new Uint8Array(buffer);
}

const CLEVELAND_POINT_WGS84: FeatureCollection = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: {
        type: "Point",
        coordinates: [-81.76437563413643, 41.47121527736557, 12.5],
      },
      properties: { id: "station-1" },
    },
  ],
};

describe("Whitebox raster + vector CRS alignment (#4235)", () => {
  it("reads the CRS from a projected GeoTIFF and reprojects WGS84 GeoJSON (preserving Z)", async () => {
    const demBytes = await makeUtm17nDemBytes();
    const crs = await readRasterCrsFromTiffBytes(demBytes, "viewshed");
    assert.ok(crs);
    assert.equal(crs.epsg, 32617);

    // Pooled Buffer subarray with non-zero byteOffset must also read the right TIFF header.
    const padded = Buffer.alloc(demBytes.length + 64);
    padded.set(demBytes, 32);
    const subview = padded.subarray(32, 32 + demBytes.length);
    const subCrs = await readRasterCrsFromTiffBytes(subview, "viewshed");
    assert.equal(subCrs?.epsg, 32617);

    const aligned = (await alignVectorInputToRasterCrs(
      CLEVELAND_POINT_WGS84,
      crs,
    )) as FeatureCollection & { crs?: { properties?: { name?: string } } };
    assert.equal(aligned.crs?.properties?.name, "EPSG:32617");
    const point = aligned.features[0].geometry;
    assert.equal(point.type, "Point");
    assert.ok(Math.abs(point.coordinates[0] - 436174.6) < 2, `got x=${point.coordinates[0]}`);
    assert.ok(Math.abs(point.coordinates[1] - 4591350.5) < 2, `got y=${point.coordinates[1]}`);
    assert.equal(point.coordinates[2], 12.5, "preserves Z coordinate");

    // Stale bboxes are stripped at collection, feature, geometry, and member levels.
    const withBboxes: FeatureCollection = {
      type: "FeatureCollection",
      bbox: [-82, 41, -81, 42],
      features: [
        {
          type: "Feature",
          bbox: [-82, 41, -81, 42],
          geometry: {
            type: "GeometryCollection",
            bbox: [-82, 41, -81, 42],
            geometries: [
              {
                type: "Point",
                bbox: [-81.8, 41.4, -81.7, 41.5],
                coordinates: [-81.76437563413643, 41.47121527736557],
              },
            ],
          },
          properties: {},
        },
      ],
    };
    const alignedBbox = await alignVectorInputToRasterCrs(withBboxes, crs);
    assert.equal("bbox" in alignedBbox, false);
    assert.equal("bbox" in alignedBbox.features[0], false);
    const gc = alignedBbox.features[0].geometry;
    assert.equal(gc.type, "GeometryCollection");
    assert.equal("bbox" in gc, false);
    assert.equal("bbox" in gc.geometries[0], false);
  });

  it("does not double-project GeoJSON that already matches the raster CRS or is already projected", async () => {
    const demBytes = await makeUtm17nDemBytes();
    const crs = await readRasterCrsFromTiffBytes(demBytes, "viewshed");
    assert.ok(crs);

    const alreadyProjectedNoCrs: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [436174.6, 4591350.5] },
          properties: {},
        },
      ],
    };
    const unchanged = await alignVectorInputToRasterCrs(alreadyProjectedNoCrs, crs);
    assert.equal(unchanged, alreadyProjectedNoCrs);

    const alreadyTagged: FeatureCollection & {
      crs: { type: string; properties: { name: string } };
    } = {
      type: "FeatureCollection",
      crs: { type: "name", properties: { name: "EPSG:32617" } },
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [436174.6, 4591350.5] },
          properties: {},
        },
      ],
    };
    const unchangedTagged = await alignVectorInputToRasterCrs(alreadyTagged, crs);
    assert.equal(unchangedTagged, alreadyTagged);
  });

  it("runs Whitebox viewshed on a projected DEM with a WGS84 GeoJSON station point", async () => {
    assert.ok(viewshedManifest, "viewshed manifest must exist");
    const demBytes = await makeUtm17nDemBytes();

    const job = await runWhiteboxToolWasm({
      tool_id: "viewshed",
      tool: viewshedManifest,
      parameters: {},
      layer_inputs: {
        input: { name: "dem.tif", kind: "raster_in", bytes: demBytes },
        stations: { name: "points.geojson", kind: "vector_in", geojson: CLEVELAND_POINT_WGS84 },
      },
    });

    assert.equal(job.status, "succeeded", job.error ?? undefined);
    const outBytes = job.outputs.output;
    assert.ok(outBytes instanceof Uint8Array && outBytes.length > 0);
    const tiff = await fromArrayBuffer(new Uint8Array(outBytes).buffer);
    const image = await tiff.getImage();
    assert.equal(image.getWidth(), 40);
    assert.equal(image.getHeight(), 40);
    assert.equal((image.getGeoKeys() as Record<string, unknown>).ProjectedCSTypeGeoKey, 32617);
    const rasters = await image.readRasters();
    const band = rasters[0] as Float32Array;
    const visibleCount = Array.from(band).filter((v) => Number.isFinite(v) && v > 0).length;
    assert.ok(visibleCount > 0, "viewshed output must have visible cells");
  });

  it("aligns vector inputs even when vector_in appears before raster_in in tool params", async () => {
    assert.ok(viewshedManifest, "viewshed manifest must exist");
    const demBytes = await makeUtm17nDemBytes();
    const reversedTool: WhiteboxTool = {
      ...viewshedManifest,
      params: [...(viewshedManifest.params ?? [])].reverse(),
    };

    const job = await runWhiteboxToolWasm({
      tool_id: "viewshed",
      tool: reversedTool,
      parameters: {},
      layer_inputs: {
        input: { name: "dem.tif", kind: "raster_in", bytes: demBytes },
        stations: { name: "points.geojson", kind: "vector_in", geojson: CLEVELAND_POINT_WGS84 },
      },
    });

    assert.equal(job.status, "succeeded", job.error ?? undefined);
    assert.ok(job.outputs.output instanceof Uint8Array);
  });

  it("round-trips vector_out back to WGS84 for raster+vector tools like extract_raster_values_at_points", async () => {
    assert.ok(extractManifest, "extract_raster_values_at_points manifest must exist");
    const demBytes = await makeUtm17nDemBytes();

    const job = await runWhiteboxToolWasm({
      tool_id: "extract_raster_values_at_points",
      tool: extractManifest,
      parameters: {},
      layer_inputs: {
        rasters: { name: "dem.tif", kind: "raster_in", bytes: demBytes },
        points: { name: "points.geojson", kind: "vector_in", geojson: CLEVELAND_POINT_WGS84 },
      },
    });

    assert.equal(job.status, "succeeded", job.error ?? undefined);
    const outFc = job.outputs.output as FeatureCollection;
    assert.equal(outFc.type, "FeatureCollection");
    assert.equal(outFc.features.length, 1);
    const pt = outFc.features[0].geometry;
    assert.equal(pt.type, "Point");
    assert.ok(Math.abs(pt.coordinates[0] - -81.7643756) < 1e-4);
    assert.ok(Math.abs(pt.coordinates[1] - 41.4712153) < 1e-4);
    const sampled = outFc.features[0].properties?.VALUE1;
    assert.equal(typeof sampled, "number");
    assert.ok(sampled >= 200 && sampled <= 300, `expected DEM value ~240, got ${sampled}`);
  });
});
