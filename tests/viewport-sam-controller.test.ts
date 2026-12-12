import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  epsgFromGeoKeys,
  extentToPatchBox,
  InteractiveViewportSamEngine,
  isWebMercatorFlatMapView,
  latToMercatorY,
  lngLatToPatchPixel,
  masksToFeatureCollection,
  mercatorYToLat,
  preprocessViewportRgbaForSlimSam,
  remapLinearBoundsPolygonsToMercator,
} from "../apps/geolibre-desktop/src/lib/viewport-sam-controller";
import { SAM_IMAGE_SIZE } from "../apps/geolibre-desktop/src/lib/webgpu-sam";

describe("viewport-sam-controller", () => {
  const bounds = { west: -122.5, south: 37.7, east: -122.4, north: 37.8 };

  it("maps geographic clicks using Web Mercator Y projection and rejects outside clicks", () => {
    // Wide north-up Mercator span (0 to 60 deg): midpoint in Mercator Y is ~35.264 deg.
    const wideBounds = { west: 0, south: 0, east: 60, north: 60 };
    const midLat = mercatorYToLat((latToMercatorY(0) + latToMercatorY(60)) / 2);
    assert.ok(Math.abs(midLat - 35.264389) < 0.001);
    const midPx = lngLatToPatchPixel([30, midLat], wideBounds, 200, 100);
    assert.ok(midPx);
    assert.ok(Math.abs(midPx.x - 100) < 1e-4);
    assert.ok(Math.abs(midPx.y - 50) < 1e-4);

    // Remapping linear midpoint latitude (30 deg) produces Mercator midpoint (~35.264 deg).
    const remapped = remapLinearBoundsPolygonsToMercator(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "Polygon",
              coordinates: [
                [
                  [10, 30],
                  [20, 30],
                  [20, 60],
                  [10, 30],
                ],
              ],
            },
            properties: {},
          },
        ],
      },
      wideBounds,
    );
    assert.ok(Math.abs(remapped.features[0].geometry.coordinates[0][0][1] - midLat) < 0.001);

    assert.equal(lngLatToPatchPixel([-123.0, 37.75], bounds, 200, 100), null);
    assert.equal(lngLatToPatchPixel([NaN, 37.75], bounds, 200, 100), null);
  });

  it("converts drawn map extents into SAM pixel boxes", () => {
    const box = extentToPatchBox([-122.48, 37.72, -122.42, 37.78], bounds, 100, 100);
    assert.ok(box);
    assert.ok(Math.abs(box.minX - 20) < 1e-4);
    assert.ok(Math.abs(box.maxX - 80) < 1e-4);
    assert.ok(Math.abs(box.minY - 20) < 0.2);
    assert.ok(Math.abs(box.maxY - 80) < 0.2);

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

  it("validates Web Mercator flat projection scoped to active renderer capabilities", () => {
    const maplibre = { flatProjection: true, nativeMapInstance: true, styleSpec: true };
    const arcgis = { flatProjection: true, nativeMapInstance: false, styleSpec: false };
    const cesium = { flatProjection: false, nativeMapInstance: false, styleSpec: false };

    assert.equal(
      isWebMercatorFlatMapView({ capabilities: maplibre, projection: "mercator" }),
      true,
    );
    // Dormant arcgisWkid does not reject MapLibre flat Web Mercator.
    assert.equal(
      isWebMercatorFlatMapView({
        capabilities: maplibre,
        projection: "mercator",
        arcgisWkid: 4326,
      }),
      true,
    );
    assert.equal(
      isWebMercatorFlatMapView({
        capabilities: maplibre,
        projection: "mercator",
        mapCrs: "EPSG:4326",
      }),
      false,
    );
    assert.equal(isWebMercatorFlatMapView({ capabilities: maplibre, projection: "globe" }), false);
    assert.equal(
      isWebMercatorFlatMapView({ capabilities: arcgis, projection: "mercator", arcgisWkid: 4326 }),
      false,
    );
    assert.equal(
      isWebMercatorFlatMapView({
        capabilities: arcgis,
        projection: "mercator",
        mapCrs: "EPSG:4326",
      }),
      true,
    );
    assert.equal(isWebMercatorFlatMapView({ capabilities: cesium, projection: "mercator" }), false);
  });

  it("guards uninitialized interactive SAM calls cleanly", async () => {
    const engine = new InteractiveViewportSamEngine();
    assert.equal(engine.hasEncodedViewport(), false);
    assert.equal(engine.getExecutionProvider(), "wasm");
    await assert.rejects(() => engine.decodePrompts({ points: [{ x: 1, y: 1, label: 1 }] }));
    await engine.dispose();
  });
});
