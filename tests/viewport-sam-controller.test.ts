import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  epsgFromGeoKeys,
  extentToPatchBox,
  InteractiveViewportSamEngine,
  lngLatToPatchPixel,
  masksToFeatureCollection,
  preprocessViewportRgbaForSlimSam,
} from "../apps/geolibre-desktop/src/lib/viewport-sam-controller";
import { SAM_IMAGE_SIZE } from "../apps/geolibre-desktop/src/lib/webgpu-sam";

describe("viewport-sam-controller", () => {
  const bounds = { west: -122.5, south: 37.7, east: -122.4, north: 37.8 };

  it("maps geographic clicks inside captured bounds to patch pixels and rejects outside clicks", () => {
    const center = lngLatToPatchPixel([-122.45, 37.75], bounds, 200, 100);
    assert.ok(center);
    assert.ok(Math.abs(center.x - 100) < 1e-6);
    assert.ok(Math.abs(center.y - 50) < 1e-6);

    assert.equal(lngLatToPatchPixel([-123.0, 37.75], bounds, 200, 100), null);
    assert.equal(lngLatToPatchPixel([NaN, 37.75], bounds, 200, 100), null);
  });

  it("converts drawn map extents into SAM pixel boxes", () => {
    const box = extentToPatchBox([-122.48, 37.72, -122.42, 37.78], bounds, 100, 100);
    assert.ok(box);
    assert.ok(Math.abs(box.minX - 20) < 1e-6);
    assert.ok(Math.abs(box.maxX - 80) < 1e-6);
    assert.ok(Math.abs(box.minY - 20) < 1e-6);
    assert.ok(Math.abs(box.maxY - 80) < 1e-6);

    // Degenerate tiny box is rejected
    assert.equal(extentToPatchBox([-122.45, 37.75, -122.45, 37.75], bounds, 100, 100), null);
  });

  it("preprocesses RGBA patches into aspect-preserved SlimSAM NCHW float tensors", () => {
    const width = 4;
    const height = 2;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = 255;
      rgba[i * 4 + 1] = 128;
      rgba[i * 4 + 2] = 0;
      rgba[i * 4 + 3] = 255;
    }
    const out = preprocessViewportRgbaForSlimSam(rgba, width, height);
    assert.equal(out.newW, SAM_IMAGE_SIZE);
    assert.equal(out.newH, SAM_IMAGE_SIZE / 2);
    assert.equal(out.pixelValues.length, 3 * SAM_IMAGE_SIZE * SAM_IMAGE_SIZE);
    // Padding region below newH stays 0
    const padOffset = (SAM_IMAGE_SIZE - 1) * SAM_IMAGE_SIZE + 0;
    assert.equal(out.pixelValues[padOffset], 0);
  });

  it("georeferences SlimSAM pixel masks and reads EPSG GeoKeys", () => {
    assert.equal(epsgFromGeoKeys({ ProjectedCSTypeGeoKey: 32610 }), 32610);
    assert.equal(epsgFromGeoKeys({ GeographicTypeGeoKey: 4326 }), 4326);
    assert.equal(epsgFromGeoKeys({ ProjectedCSTypeGeoKey: 32767 }), null);

    const fc = masksToFeatureCollection(
      [
        {
          polygon: [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 0],
          ],
          score: 0.92,
          area: 50,
        },
      ],
      {
        width: 20,
        height: 20,
        bands: [new Float32Array(400)],
        nodata: null,
        originX: 500000,
        originY: 4200000,
        resX: 2,
        resY: 2,
        flipX: false,
        flipY: false,
        geoKeys: { ProjectedCSTypeGeoKey: 32610 },
      },
    ) as unknown as { features: unknown[]; crs?: { properties?: { name?: string } } };
    assert.equal(fc.features.length, 1);
    assert.equal(fc.crs?.properties?.name, "EPSG:32610");
  });

  it("guards uninitialized interactive SAM calls cleanly", async () => {
    const engine = new InteractiveViewportSamEngine();
    assert.equal(engine.hasEncodedViewport(), false);
    assert.equal(engine.getExecutionProvider(), "wasm");
    await assert.rejects(() => engine.decodePrompts({ points: [{ x: 1, y: 1, label: 1 }] }));
    await engine.dispose();
  });
});
