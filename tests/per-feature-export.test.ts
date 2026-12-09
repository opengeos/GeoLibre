import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import type { GeoLibreLayer, MapViewState } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { strFromU8, unzipSync } from "fflate";
import type { FeatureCollection, Geometry } from "geojson";
import { geojsonLayer } from "./helpers/layer-fixtures";

// Loaded dynamically after ./helpers/dom registers Vite/CSS hooks and happy-dom.
const {
  assignFeatureFileStems,
  buildFeatureBboxMetadata,
  buildPerFeatureExportManifest,
  buildPerFeatureZipFilename,
  clampChipDimension,
  computeFeatureBounds,
  computePaddedFeatureBounds,
  computeViewportCropBounds,
  computeViewportCropFrame,
  countValidFeatures,
  createMapEngineCaptureDriver,
  drawGeometryMask,
  exportPerFeatureImages,
  fallbackFeatureFileStem,
  listFeatureAttributeFields,
  normalizeLongitude,
  normalizeWgs84Bbox,
  packagePerFeatureZip,
  packagePerFeatureZipAsync,
  prepareFeatureExportPlan,
  projectToChipPixel,
  sanitizeFeatureFileStem,
} = await import("../apps/geolibre-desktop/src/lib/per-feature-export");
const { PerFeatureExportDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/PerFeatureExportDialog");

import type {
  MaskCanvasContext,
  PerFeatureCaptureDriver,
} from "../apps/geolibre-desktop/src/lib/per-feature-export";

const SAMPLE_PNG_A = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const SAMPLE_PNG_B = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 2]);
const SAMPLE_MASK_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9]);

function createRecordingContext(): {
  ctx: MaskCanvasContext;
  ops: Array<{ op: string; args: unknown[] }>;
} {
  const ops: Array<{ op: string; args: unknown[] }> = [];
  const ctx: MaskCanvasContext = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalCompositeOperation: "source-over",
    save: () => ops.push({ op: "save", args: [] }),
    restore: () => ops.push({ op: "restore", args: [] }),
    clearRect: (...args) => ops.push({ op: "clearRect", args }),
    fillRect: (...args) => ops.push({ op: "fillRect", args: [...args, ctx.fillStyle] }),
    beginPath: () => ops.push({ op: "beginPath", args: [] }),
    moveTo: (...args) => ops.push({ op: "moveTo", args }),
    lineTo: (...args) => ops.push({ op: "lineTo", args }),
    closePath: () => ops.push({ op: "closePath", args: [] }),
    arc: (...args) => ops.push({ op: "arc", args }),
    fill: (rule) => ops.push({ op: "fill", args: [rule ?? "nonzero", ctx.fillStyle] }),
    stroke: () => ops.push({ op: "stroke", args: [ctx.strokeStyle, ctx.lineWidth] }),
    drawImage: (...args) => ops.push({ op: "drawImage", args }),
  };
  return { ctx, ops };
}

function makeSampleCollection(): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        id: "parcel-1",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [-84.0, 35.9],
              [-83.9, 35.9],
              [-83.9, 36.0],
              [-84.0, 36.0],
              [-84.0, 35.9],
            ],
          ],
        },
        properties: { name: "North Field", area_ha: 12.5 },
      },
      {
        type: "Feature",
        id: "parcel-2",
        geometry: {
          type: "Point",
          coordinates: [-83.95, 35.95],
        },
        properties: { name: "Well / Pump #2", area_ha: 0 },
      },
      {
        type: "Feature",
        id: "parcel-empty",
        geometry: null as unknown as Geometry,
        properties: { name: "Empty" },
      },
    ],
  };
}

function createFakeDriver(options?: {
  initialView?: MapViewState;
  failOnIndex?: number;
  onCapture?: (index: number) => Promise<void> | void;
}): {
  driver: PerFeatureCaptureDriver;
  fittedBounds: Array<[number, number, number, number]>;
  restoredViews: MapViewState[];
} {
  const initialView: MapViewState = options?.initialView ?? {
    center: [-83.92, 35.96],
    zoom: 11.5,
    bearing: 25,
    pitch: 40,
  };
  const fittedBounds: Array<[number, number, number, number]> = [];
  const restoredViews: MapViewState[] = [];
  let captureIdx = 0;

  const driver: PerFeatureCaptureDriver = {
    readView: () => ({ ...initialView, center: [...initialView.center] as [number, number] }),
    restoreView: async (view) => {
      restoredViews.push(view);
    },
    getViewportSize: () => ({ width: 1000, height: 800 }),
    fitBounds: async (bounds) => {
      fittedBounds.push(bounds);
    },
    settle: async () => {},
    captureChip: async ({ item, includeMask }) => {
      const idx = captureIdx;
      captureIdx += 1;
      if (options?.onCapture) await options.onCapture(idx);
      if (options?.failOnIndex === idx) {
        throw new Error("Simulated capture failure");
      }
      return {
        imagePng: idx % 2 === 0 ? SAMPLE_PNG_A : SAMPLE_PNG_B,
        maskPng: includeMask ? SAMPLE_MASK_PNG : null,
        chipBounds: item.paddedBounds,
      };
    },
  };
  return { driver, fittedBounds, restoredViews };
}

function fakeMapEngine(flatProjection = true): MapEngine {
  return {
    kind: flatProjection ? "maplibre" : "cesium",
    capabilities: { flatProjection },
    getMap: () => null,
  } as unknown as MapEngine;
}

describe("computeFeatureBounds & computePaddedFeatureBounds", () => {
  it("computes tight bounds and applies symmetric padding for polygons", () => {
    const geom: Geometry = {
      type: "Polygon",
      coordinates: [
        [
          [10, 20],
          [12, 20],
          [12, 22],
          [10, 22],
          [10, 20],
        ],
      ],
    };
    const bounds = computeFeatureBounds(geom);
    assert.deepEqual(bounds, [10, 20, 12, 22]);
    const padded = computePaddedFeatureBounds(bounds, 10);
    assert.ok(Math.abs(padded[0] - 9.8) < 1e-9);
    assert.ok(Math.abs(padded[1] - 19.8) < 1e-9);
    assert.ok(Math.abs(padded[2] - 12.2) < 1e-9);
    assert.ok(Math.abs(padded[3] - 22.2) < 1e-9);
  });

  it("preserves tight scale for small building polygons instead of forcing point extent", () => {
    const buildingBounds = computeFeatureBounds({
      type: "Polygon",
      coordinates: [
        [
          [-84.0001, 35.9001],
          [-84.0, 35.9001],
          [-84.0, 35.9002],
          [-84.0001, 35.9002],
          [-84.0001, 35.9001],
        ],
      ],
    })!;
    const padded = computePaddedFeatureBounds(buildingBounds, 20, 0.002);
    const spanX = padded[2] - padded[0];
    assert.ok(Math.abs(spanX - 0.00014) < 1e-9, `expected ~0.00014, got ${spanX}`);
  });

  it("frames Point features with a sensible minimum extent that scales with paddingPct", () => {
    const ptBounds = computeFeatureBounds({ type: "Point", coordinates: [10, 20] })!;
    assert.deepEqual(ptBounds, [10, 20, 10, 20]);

    const padded0 = computePaddedFeatureBounds(ptBounds, 0, 0.004);
    assert.ok(Math.abs(padded0[2] - padded0[0] - 0.004) < 1e-9);
    assert.ok(Math.abs(padded0[3] - padded0[1] - 0.004) < 1e-9);

    const padded50 = computePaddedFeatureBounds(ptBounds, 50, 0.004);
    assert.ok(Math.abs(padded50[2] - padded50[0] - 0.008) < 1e-9);
    assert.ok(Math.abs(padded50[3] - padded50[1] - 0.008) < 1e-9);
  });

  it("handles purely horizontal and vertical lines without zero-area extents", () => {
    const horiz = computeFeatureBounds({
      type: "LineString",
      coordinates: [
        [0, 10],
        [0.05, 10],
      ],
    })!;
    const paddedH = computePaddedFeatureBounds(horiz, 10);
    assert.ok(paddedH[2] - paddedH[0] > 0.05);
    assert.ok(paddedH[3] - paddedH[1] > 0);

    const vert = computeFeatureBounds({
      type: "LineString",
      coordinates: [
        [10, 0],
        [10, 0.05],
      ],
    })!;
    const paddedV = computePaddedFeatureBounds(vert, 10);
    assert.ok(paddedV[2] - paddedV[0] > 0);
    assert.ok(paddedV[3] - paddedV[1] > 0.05);
  });

  it("unwraps antimeridian-crossing geometries and normalizes RFC 7946 metadata bboxes", () => {
    const geom: Geometry = {
      type: "Polygon",
      coordinates: [
        [
          [179.5, -18],
          [-179.5, -18],
          [-179.5, -17],
          [179.5, -17],
          [179.5, -18],
        ],
      ],
    };
    const bounds = computeFeatureBounds(geom)!;
    assert.deepEqual(bounds, [179.5, -18, 180.5, -17]);
    const padded = computePaddedFeatureBounds(bounds, 20);
    assert.ok(Math.abs(padded[0] - 179.3) < 1e-9);
    assert.ok(Math.abs(padded[2] - 180.7) < 1e-9);
    const wgs84 = normalizeWgs84Bbox(padded);
    assert.ok(Math.abs(wgs84[0] - 179.3) < 1e-9);
    assert.ok(Math.abs(wgs84[2] - -179.3) < 1e-9);
    assert.equal(normalizeLongitude(180), 180);
    assert.equal(normalizeLongitude(-180), -180);
  });

  it("clamps polar features into Web Mercator latitude limits without inverting", () => {
    const northPole = computeFeatureBounds({ type: "Point", coordinates: [0, 90] })!;
    const padded = computePaddedFeatureBounds(northPole, 20, 0.01);
    assert.ok(padded[1] < padded[3]);
    assert.ok(padded[3] <= 85);
    assert.ok(padded[1] >= -85);
  });

  it("returns null for empty, null, or non-finite geometries and supports GeometryCollection", () => {
    assert.equal(computeFeatureBounds(null), null);
    assert.equal(computeFeatureBounds(undefined), null);
    assert.equal(computeFeatureBounds({ type: "MultiPoint", coordinates: [] }), null);
    assert.equal(computeFeatureBounds({ type: "Point", coordinates: [NaN, 10] }), null);
    assert.deepEqual(
      computeFeatureBounds({
        type: "GeometryCollection",
        geometries: [
          { type: "Point", coordinates: [1, 2] },
          { type: "Point", coordinates: [3, 4] },
        ],
      }),
      [1, 2, 3, 4],
    );
  });

  it("clamps chip dimensions into safe bounds", () => {
    assert.equal(clampChipDimension(10), 32);
    assert.equal(clampChipDimension(99999), 4096);
    assert.equal(clampChipDimension(512.4), 512);
    assert.equal(clampChipDimension(Number.NaN, 256), 256);
  });
});

describe("filename sanitization and collision deduplication", () => {
  it("sanitizes unsafe path separators, control characters, and Windows reserved names", () => {
    assert.equal(sanitizeFeatureFileStem("../../etc/passwd"), "etc_passwd");
    assert.equal(sanitizeFeatureFileStem('Parcel: A/B\\C*?"<>|'), "Parcel_A_B_C");
    assert.equal(sanitizeFeatureFileStem("  North\tField\n01  "), "North_Field_01");
    assert.equal(sanitizeFeatureFileStem("..."), "");
    assert.equal(sanitizeFeatureFileStem(".."), "");
    assert.equal(sanitizeFeatureFileStem("CON"), "CON_feature");
    assert.equal(sanitizeFeatureFileStem("nul.txt"), "nul_feature.txt");
    assert.equal(sanitizeFeatureFileStem("Café 日本"), "Café_日本");
    assert.equal(sanitizeFeatureFileStem(null), "");
    assert.equal(sanitizeFeatureFileStem({ nested: true }), "");
    assert.equal(sanitizeFeatureFileStem("a".repeat(120)).length, 80);
  });

  it("generates zero-padded fallback stems and deduplicates collisions case-insensitively", () => {
    assert.equal(fallbackFeatureFileStem(1, 5), "feature_0001");
    assert.equal(fallbackFeatureFileStem(42, 12000), "feature_00042");

    const stems = assignFeatureFileStems(
      [
        { sourceIndex: 0, properties: { label: "Park" } },
        { sourceIndex: 1, properties: { label: "park" } },
        { sourceIndex: 2, properties: { label: "Park_2" } },
        { sourceIndex: 3, properties: { label: "PARK" } },
        { sourceIndex: 4, properties: { label: "   " } },
        { sourceIndex: 5, properties: {} },
      ],
      "label",
      6,
    );
    assert.deepEqual(stems, [
      "Park",
      "park_2",
      "Park_2_2",
      "PARK_3",
      "feature_0005",
      "feature_0006",
    ]);
    assert.equal(buildPerFeatureZipFilename("My / Parcels"), "My_Parcels-feature-images.zip");
    assert.equal(buildPerFeatureZipFilename("..."), "layer-feature-images.zip");
  });
});

describe("prepareFeatureExportPlan & listFeatureAttributeFields", () => {
  it("filters all vs selected features, skips invalid geometries, and enforces maxFeatures", () => {
    const collection = makeSampleCollection();
    assert.deepEqual(listFeatureAttributeFields(collection), ["name", "area_ha"]);

    const allPlan = prepareFeatureExportPlan(collection, {
      scope: "all",
      nameField: "name",
      paddingPct: 20,
    });
    assert.equal(allPlan.totalInScope, 2);
    assert.equal(allPlan.skippedInvalid, 1);
    assert.equal(allPlan.truncated, 0);
    assert.deepEqual(
      allPlan.items.map((i) => i.baseName),
      ["North_Field", "Well_Pump_2"],
    );

    const selectedPlan = prepareFeatureExportPlan(collection, {
      scope: "selected",
      selectedFeatureIds: ["parcel-2"],
      paddingPct: 10,
    });
    assert.equal(selectedPlan.items.length, 1);
    assert.equal(selectedPlan.items[0].featureId, "parcel-2");
    assert.equal(selectedPlan.items[0].baseName, "feature_0002");

    const cappedPlan = prepareFeatureExportPlan(collection, {
      scope: "all",
      paddingPct: 10,
      maxFeatures: 1,
    });
    assert.equal(cappedPlan.items.length, 1);
    assert.equal(cappedPlan.totalInScope, 2);
    assert.equal(cappedPlan.truncated, 1);
  });
});

describe("viewport crop, pixel projection, and mask rasterization", () => {
  it("projects coordinates into chip pixel space matching the centered viewport crop", () => {
    const frame = computeViewportCropFrame(1000, 500, 512, 512);
    assert.deepEqual(frame.crop, { left: 250, top: 0, right: 750, bottom: 500 });
    assert.deepEqual(frame.padding, { left: 250, right: 250, top: 0, bottom: 0 });

    const pixel = projectToChipPixel([0, 0], () => ({ x: 500, y: 250 }), frame.crop, 512, 512);
    assert.deepEqual(pixel, { x: 256, y: 256 });
  });

  it("rasterizes polygons with holes using evenodd fill, lines with stroke, and points with arcs", () => {
    const identity = ([x, y]: [number, number]) => ({ x, y });

    // Polygon with an interior hole.
    const polyRec = createRecordingContext();
    drawGeometryMask(
      polyRec.ctx,
      {
        type: "Polygon",
        coordinates: [
          [
            [10, 10],
            [90, 10],
            [90, 90],
            [10, 90],
            [10, 10],
          ],
          [
            [30, 30],
            [70, 30],
            [70, 70],
            [30, 70],
            [30, 30],
          ],
        ],
      },
      identity,
      100,
      100,
    );
    assert.ok(polyRec.ops.some((o) => o.op === "fillRect" && o.args[4] === "#000000"));
    assert.equal(polyRec.ops.filter((o) => o.op === "closePath").length, 2);
    assert.ok(
      polyRec.ops.some(
        (o) => o.op === "fill" && o.args[0] === "evenodd" && o.args[1] === "#ffffff",
      ),
    );

    // LineString with transparent background (cutout mask pass).
    const lineRec = createRecordingContext();
    drawGeometryMask(
      lineRec.ctx,
      {
        type: "LineString",
        coordinates: [
          [0, 50],
          [100, 50],
        ],
      },
      identity,
      100,
      100,
      { background: null, lineWidth: 6 },
    );
    assert.ok(lineRec.ops.some((o) => o.op === "clearRect"));
    assert.ok(lineRec.ops.some((o) => o.op === "stroke" && o.args[1] === 6));

    // GeometryCollection combining MultiPoint + MultiPolygon.
    const gcRec = createRecordingContext();
    drawGeometryMask(
      gcRec.ctx,
      {
        type: "GeometryCollection",
        geometries: [
          {
            type: "MultiPoint",
            coordinates: [
              [20, 20],
              [80, 80],
            ],
          },
          {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [0, 0],
                  [10, 0],
                  [10, 10],
                  [0, 0],
                ],
              ],
            ],
          },
        ],
      },
      identity,
      100,
      100,
      { pointRadius: 5 },
    );
    assert.equal(gcRec.ops.filter((o) => o.op === "arc").length, 2);
    assert.ok(gcRec.ops.some((o) => o.op === "fill" && o.args[0] === "evenodd"));
  });
});

describe("metadata, manifest, ZIP packaging, and camera restoration", () => {
  it("builds bbox JSON, manifest, and a valid ZIP archive with optional masks/bbox files", () => {
    const collection = makeSampleCollection();
    const plan = prepareFeatureExportPlan(collection, {
      scope: "all",
      nameField: "name",
      paddingPct: 20,
    });
    const item = plan.items[0];
    const metadata = buildFeatureBboxMetadata({
      item,
      chipBounds: item.paddedBounds,
      width: 512,
      height: 512,
      includeMask: true,
    });
    assert.equal(metadata.crs, "EPSG:4326");
    assert.equal(metadata.width, 512);
    assert.equal(metadata.height, 512);
    assert.equal(metadata.featureId, "parcel-1");
    assert.equal(metadata.imageFile, "North_Field.png");
    assert.equal(metadata.maskFile, "North_Field_mask.png");
    assert.deepEqual(metadata.properties, { name: "North Field", area_ha: 12.5 });

    const manifest = buildPerFeatureExportManifest({
      layerId: "layer-1",
      layerName: "Parcels",
      width: 512,
      height: 512,
      paddingPct: 20,
      maskMode: "binary",
      totalFeatures: 2,
      skippedCount: 1,
      items: [{ ...metadata, bboxFile: "North_Field_bbox.json" }],
      generatedAt: "2026-12-01T00:00:00.000Z",
    });

    const zipBytes = packagePerFeatureZip(
      [
        {
          baseName: item.baseName,
          imagePng: SAMPLE_PNG_A,
          maskPng: SAMPLE_MASK_PNG,
          metadata,
          includeBboxJson: true,
        },
      ],
      manifest,
    );
    const unzipped = unzipSync(zipBytes);
    assert.deepEqual(Object.keys(unzipped).sort(), [
      "North_Field.png",
      "North_Field_bbox.json",
      "North_Field_mask.png",
      "manifest.json",
    ]);
    assert.deepEqual(unzipped["North_Field.png"], SAMPLE_PNG_A);
    assert.deepEqual(unzipped["North_Field_mask.png"], SAMPLE_MASK_PNG);
    const parsedBbox = JSON.parse(strFromU8(unzipped["North_Field_bbox.json"]));
    assert.equal(parsedBbox.crs, "EPSG:4326");
    assert.equal(parsedBbox.featureId, "parcel-1");
    const parsedManifest = JSON.parse(strFromU8(unzipped["manifest.json"]));
    assert.equal(parsedManifest.exportedCount, 1);
    assert.equal(parsedManifest.skippedCount, 1);
    assert.equal(parsedManifest.items[0].bboxFile, "North_Field_bbox.json");
  });

  it("drives camera feature-by-feature and restores original view on success, error, and cancel", async () => {
    const collection = makeSampleCollection();
    const layer = { id: "parcels", name: "Parcels" };

    // 1. Success path.
    const successDriver = createFakeDriver();
    const progressEvents: Array<[number, number, string]> = [];
    let beforeSaveCalled = false;
    const result = await exportPerFeatureImages({
      driver: successDriver.driver,
      layer,
      collection,
      options: {
        scope: "all",
        nameField: "name",
        width: 256,
        height: 256,
        paddingPct: 15,
        includeMask: false,
        includeBboxJson: false,
      },
      callbacks: {
        onProgress: (cur, tot, name) => progressEvents.push([cur, tot, name]),
        onBeforeSave: () => {
          beforeSaveCalled = true;
        },
        now: () => "2026-12-01T12:00:00.000Z",
      },
    });
    assert.deepEqual(progressEvents, [
      [1, 2, "North_Field"],
      [2, 2, "Well_Pump_2"],
    ]);
    assert.equal(beforeSaveCalled, true);
    assert.equal(successDriver.fittedBounds.length, 2);
    assert.equal(successDriver.restoredViews.length, 1);
    assert.deepEqual(successDriver.restoredViews[0], {
      center: [-83.92, 35.96],
      zoom: 11.5,
      bearing: 25,
      pitch: 40,
    });
    const unzipped = unzipSync(result.zipBytes);
    assert.deepEqual(Object.keys(unzipped).sort(), [
      "North_Field.png",
      "Well_Pump_2.png",
      "manifest.json",
    ]);

    // 2. Error mid-export still restores camera.
    const errorDriver = createFakeDriver({ failOnIndex: 1 });
    await assert.rejects(
      () =>
        exportPerFeatureImages({
          driver: errorDriver.driver,
          layer,
          collection,
          options: {
            scope: "all",
            width: 256,
            height: 256,
            paddingPct: 20,
            includeMask: true,
            includeBboxJson: true,
          },
        }),
      /Simulated capture failure/,
    );
    assert.equal(errorDriver.restoredViews.length, 1);

    // 3. Cancellation mid-export still restores camera.
    const controller = new AbortController();
    const cancelDriver = createFakeDriver({
      onCapture: (idx) => {
        if (idx === 0) controller.abort();
      },
    });
    await assert.rejects(
      () =>
        exportPerFeatureImages({
          driver: cancelDriver.driver,
          layer,
          collection,
          options: {
            scope: "all",
            width: 256,
            height: 256,
            paddingPct: 20,
            includeMask: true,
            includeBboxJson: true,
          },
          callbacks: { signal: controller.signal },
        }),
      (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    );
    assert.equal(cancelDriver.restoredViews.length, 1);
  });
});

describe("PerFeatureExportDialog", () => {
  function seedLayer(features?: FeatureCollection["features"]): GeoLibreLayer {
    const layer = geojsonLayer({
      id: "layer-parcels",
      name: "Parcels",
      geojson: {
        type: "FeatureCollection",
        features: features ?? makeSampleCollection().features,
      },
    });
    useAppStore.getState().addLayer(layer);
    return layer;
  }

  it("shows empty-layer notice when no GeoJSON vector layers exist", () => {
    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
      }),
    );
    assert.ok(
      (document.body.textContent ?? "").includes(
        "Add a GeoJSON vector layer to export feature images.",
      ),
    );
    const submit = screen.getByRole("button", { name: "Export ZIP" }) as HTMLButtonElement;
    assert.equal(submit.disabled, true);
  });

  it("validates dimensions, padding, and max features before running capture", () => {
    seedLayer();
    let driverCalls = 0;
    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-parcels",
        services: {
          createDriver: () => {
            driverCalls += 1;
            return createFakeDriver().driver;
          },
          resolveGeojson: async (l) => l.geojson ?? null,
          saveZip: async (_bytes, name) => name,
        },
      }),
    );

    // Invalid width
    fireEvent.change(screen.getByLabelText("Width"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));
    assert.ok(
      (document.body.textContent ?? "").includes(
        "Enter image dimensions between 32 and 4096 pixels.",
      ),
    );

    // Preset button restores valid dimensions
    fireEvent.click(screen.getByRole("button", { name: "256 × 256" }));
    assert.equal((screen.getByLabelText("Width") as HTMLInputElement).value, "256");
    assert.equal((screen.getByLabelText("Height") as HTMLInputElement).value, "256");

    // Invalid padding
    fireEvent.change(screen.getByLabelText("Bounding box padding (%)"), {
      target: { value: "250" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));
    assert.ok(
      (document.body.textContent ?? "").includes("Enter a padding percentage between 0 and 200."),
    );

    // Invalid max features
    fireEvent.change(screen.getByLabelText("Bounding box padding (%)"), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByLabelText("Max features (optional)"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));
    assert.ok(
      (document.body.textContent ?? "").includes(
        "Enter a positive whole number for max features, or leave it blank.",
      ),
    );
    assert.equal(driverCalls, 0);
  });

  it("warns on large layers and disables export on globe-only engines", () => {
    const manyPoints: FeatureCollection["features"] = Array.from({ length: 105 }, (_, i) => ({
      type: "Feature",
      id: `pt-${i}`,
      geometry: { type: "Point", coordinates: [-84 + i * 0.001, 35.9] },
      properties: { id: i },
    }));
    seedLayer(manyPoints);

    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(false) },
        initialLayerId: "layer-parcels",
      }),
    );

    const text = document.body.textContent ?? "";
    assert.ok(text.includes("Per-feature image export requires a 2D map view."));
    assert.ok(text.includes("Exporting 105 features may take a while"));
    const submit = screen.getByRole("button", { name: "Export ZIP" }) as HTMLButtonElement;
    assert.equal(submit.disabled, true);
  });

  it("exports selected features into a ZIP archive and restores the map camera", async () => {
    seedLayer();
    useAppStore.getState().selectLayer("layer-parcels");
    useAppStore.getState().selectFeatures(["parcel-1"]);

    const fake = createFakeDriver();
    let savedBytes: Uint8Array | null = null;
    let savedFilename: string | null = null;

    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-parcels",
        services: {
          createDriver: () => fake.driver,
          resolveGeojson: async (l) => l.geojson ?? null,
          saveZip: async (bytes, filename) => {
            savedBytes = bytes;
            savedFilename = filename;
            return filename;
          },
        },
      }),
    );

    // Choose Selected features scope and filename attribute field.
    fireEvent.click(screen.getByLabelText("Selected features (1)"));
    fireEvent.change(screen.getByLabelText("Filename attribute field"), {
      target: { value: "name" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));

    await waitFor(() => {
      assert.ok(
        (document.body.textContent ?? "").includes(
          "Exported 1 feature image to Parcels-feature-images.zip.",
        ),
      );
    });

    assert.equal(savedFilename, "Parcels-feature-images.zip");
    assert.ok(savedBytes !== null);
    assert.equal(fake.restoredViews.length, 1);

    const unzipped = unzipSync(savedBytes!);
    assert.deepEqual(Object.keys(unzipped).sort(), [
      "North_Field.png",
      "North_Field_bbox.json",
      "North_Field_mask.png",
      "manifest.json",
    ]);
  });

  it("shows live progress and restores the camera when the user cancels mid-export", async () => {
    seedLayer();

    let releaseFirstCapture = () => {};
    const fake = createFakeDriver({
      onCapture: async (idx) => {
        if (idx === 0) {
          await new Promise<void>((resolve) => {
            releaseFirstCapture = resolve;
          });
        }
      },
    });
    let saveCalls = 0;

    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-parcels",
        services: {
          createDriver: () => fake.driver,
          resolveGeojson: async (l) => l.geojson ?? null,
          saveZip: async (_bytes, name) => {
            saveCalls += 1;
            return name;
          },
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));

    await waitFor(() => {
      assert.ok((document.body.textContent ?? "").includes("Exporting 1 / 2…"));
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    releaseFirstCapture();

    await waitFor(() => {
      assert.ok((document.body.textContent ?? "").includes("Export cancelled. Map view restored."));
    });
    assert.equal(saveCalls, 0);
    assert.equal(fake.restoredViews.length, 1);
  });

  it("clears stale features when switching to a source-backed layer until it resolves", async () => {
    seedLayer();
    const sourceBackedLayer = geojsonLayer({
      id: "layer-source",
      name: "Remote Source",
      geojson: undefined,
    });
    useAppStore.getState().addLayer(sourceBackedLayer);

    let finishResolve = (_fc: FeatureCollection | null) => {};
    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-parcels",
        services: {
          createDriver: () => createFakeDriver().driver,
          resolveGeojson: () =>
            new Promise<FeatureCollection | null>((resolve) => {
              finishResolve = resolve;
            }),
          saveZip: async (_bytes, name) => name,
        },
      }),
    );

    const submit = screen.getByRole("button", { name: "Export ZIP" }) as HTMLButtonElement;
    assert.equal(submit.disabled, false);

    // Switch to source-backed layer: Export must disable immediately (not reuse Parcels).
    fireEvent.change(screen.getByLabelText("Vector layer"), {
      target: { value: "layer-source" },
    });
    assert.equal(submit.disabled, true);

    finishResolve({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "remote-1",
          geometry: { type: "Point", coordinates: [10, 20] },
          properties: { label: "Remote" },
        },
      ],
    });

    await waitFor(() => {
      assert.equal(submit.disabled, false);
    });
  });

  it("strips excluded fields from filename choices, bbox JSON, and manifest.json", async () => {
    const layer = geojsonLayer({
      id: "layer-secret",
      name: "Sensitive",
      fieldVisibility: { secret_ssn: "excluded" },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            id: "s-1",
            geometry: { type: "Point", coordinates: [-84, 35.9] },
            properties: { public_name: "Site Alpha", secret_ssn: "123-45-6789" },
          },
        ],
      },
    });
    useAppStore.getState().addLayer(layer);

    let savedBytes: Uint8Array | null = null;
    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-secret",
        services: {
          createDriver: () => createFakeDriver().driver,
          resolveGeojson: async (l) => l.geojson ?? null,
          saveZip: async (bytes, name) => {
            savedBytes = bytes;
            return name;
          },
        },
      }),
    );

    const fieldSelect = screen.getByLabelText("Filename attribute field") as HTMLSelectElement;
    const optionValues = Array.from(fieldSelect.options).map((opt) => opt.value);
    assert.ok(optionValues.includes("public_name"));
    assert.ok(!optionValues.includes("secret_ssn"));

    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));
    await waitFor(() => {
      assert.ok(savedBytes !== null);
    });

    const unzipped = unzipSync(savedBytes!);
    const manifest = JSON.parse(strFromU8(unzipped["manifest.json"]));
    const bboxMeta = JSON.parse(strFromU8(unzipped["feature_0001_bbox.json"]));
    assert.deepEqual(manifest.items[0].properties, { public_name: "Site Alpha" });
    assert.deepEqual(bboxMeta.properties, { public_name: "Site Alpha" });
  });

  it("disables export when deployment denies export:data", () => {
    seedLayer();
    useAppStore.getState().setDeploymentCapabilities(["project:edit"]);

    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-parcels",
      }),
    );

    const submit = screen.getByRole("button", { name: "Export ZIP" }) as HTMLButtonElement;
    assert.equal(submit.disabled, true);
  });

  it("aborts export without restoring old camera when project is replaced mid-export", async () => {
    seedLayer();
    let releaseFirstCapture = () => {};
    const fake = createFakeDriver({
      onCapture: async (idx) => {
        if (idx === 0) {
          await new Promise<void>((resolve) => {
            releaseFirstCapture = resolve;
          });
        }
      },
    });
    let saveCalls = 0;

    render(
      createElement(PerFeatureExportDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: { current: fakeMapEngine(true) },
        initialLayerId: "layer-parcels",
        services: {
          createDriver: () => fake.driver,
          resolveGeojson: async (l) => l.geojson ?? null,
          saveZip: async (_bytes, name) => {
            saveCalls += 1;
            return name;
          },
        },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Export ZIP" }));
    await waitFor(() => {
      assert.ok((document.body.textContent ?? "").includes("Exporting 1 / 2…"));
    });

    // Replace the project while export is running.
    useAppStore.getState().newProject({ name: "Replacement" });
    releaseFirstCapture();

    await waitFor(() => {
      assert.equal(useAppStore.getState().projectName, "Replacement");
    });
    // Give the aborted async export loop a microtask to run finally.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(saveCalls, 0);
    assert.equal(fake.restoredViews.length, 0);
  });
});

describe("review regression guards", () => {
  it("prevents ZIP entry collisions between a feature mask and another feature image", () => {
    const stemsForward = assignFeatureFileStems(
      [
        { sourceIndex: 0, properties: { name: "A" } },
        { sourceIndex: 1, properties: { name: "A_mask" } },
      ],
      "name",
      2,
    );
    assert.deepEqual(stemsForward, ["A", "A_mask_2"]);

    const stemsReverse = assignFeatureFileStems(
      [
        { sourceIndex: 0, properties: { name: "A_mask" } },
        { sourceIndex: 1, properties: { name: "A" } },
      ],
      "name",
      2,
    );
    assert.deepEqual(stemsReverse, ["A_mask", "A_2"]);

    // Ordinary non-colliding names stay unchanged.
    const ordinary = assignFeatureFileStems(
      [
        { sourceIndex: 0, properties: { name: "River" } },
        { sourceIndex: 1, properties: { name: "Lake" } },
      ],
      "name",
      2,
    );
    assert.deepEqual(ordinary, ["River", "Lake"]);

    // Defensive duplicate-key guard in packagePerFeatureZip throws on raw duplicates.
    const dupMeta = buildFeatureBboxMetadata({
      item: prepareFeatureExportPlan(makeSampleCollection(), {
        scope: "all",
        paddingPct: 10,
      }).items[0],
      chipBounds: [-84, 35.9, -83.9, 36],
      width: 256,
      height: 256,
      includeMask: true,
    });
    const manifest = buildPerFeatureExportManifest({
      layerId: "l",
      layerName: "L",
      width: 256,
      height: 256,
      paddingPct: 10,
      maskMode: "binary",
      totalFeatures: 2,
      skippedCount: 0,
      items: [],
    });
    assert.throws(
      () =>
        packagePerFeatureZip(
          [
            {
              baseName: "A",
              imagePng: SAMPLE_PNG_A,
              maskPng: SAMPLE_MASK_PNG,
              metadata: dupMeta,
              includeBboxJson: false,
            },
            {
              baseName: "A_mask",
              imagePng: SAMPLE_PNG_B,
              maskPng: null,
              metadata: dupMeta,
              includeBboxJson: false,
            },
          ],
          manifest,
        ),
      /Duplicate ZIP entry filename/,
    );
  });

  it("preserves wide >180 deg crops, antimeridian crossings, and full-world crops", () => {
    // Wide 224 deg crop (-112 to +112) must not flip to [112, -112].
    const wide = computeViewportCropBounds({
      topLeft: [-112, 40],
      topRight: [112, 40],
      bottomRight: [112, -40],
      bottomLeft: [-112, -40],
      center: [0, 0],
    })!;
    assert.deepEqual(normalizeWgs84Bbox(wide), [-112, -40, 112, 40]);

    // Unwrapped antimeridian crossing (MapLibre).
    const antiUnwrapped = computeViewportCropBounds({
      topLeft: [179.3, -17],
      topRight: [180.7, -17],
      bottomRight: [180.7, -18],
      bottomLeft: [179.3, -18],
      center: [180, -17.5],
    })!;
    const antiUnwrappedNorm = normalizeWgs84Bbox(antiUnwrapped);
    assert.ok(Math.abs(antiUnwrappedNorm[0] - 179.3) < 1e-9);
    assert.ok(Math.abs(antiUnwrappedNorm[2] - -179.3) < 1e-9);

    // Wrapped antimeridian crossing (ArcGIS).
    const antiWrapped = computeViewportCropBounds({
      topLeft: [179.3, -17],
      topRight: [-179.3, -17],
      bottomRight: [-179.3, -18],
      bottomLeft: [179.3, -18],
      center: [180, -17.5],
    })!;
    const antiWrappedNorm = normalizeWgs84Bbox(antiWrapped);
    assert.ok(Math.abs(antiWrappedNorm[0] - 179.3) < 1e-9);
    assert.ok(Math.abs(antiWrappedNorm[2] - -179.3) < 1e-9);

    // Full-world crop (>= 360 deg unwrapped).
    const fullWorld = computeViewportCropBounds({
      topLeft: [-250, 60],
      topRight: [250, 60],
      bottomRight: [250, -60],
      bottomLeft: [-250, -60],
      center: [0, 0],
    })!;
    assert.deepEqual(normalizeWgs84Bbox(fullWorld), [-180, -60, 180, 60]);
  });

  it("does not mask the original export error when restoreView rejects in finally", async () => {
    const base = createFakeDriver({ failOnIndex: 0 });
    const throwingRestoreDriver: PerFeatureCaptureDriver = {
      ...base.driver,
      restoreView: async () => {
        throw new Error("Restore failed");
      },
    };
    const origError = console.error;
    const logged: unknown[] = [];
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      await assert.rejects(
        () =>
          exportPerFeatureImages({
            driver: throwingRestoreDriver,
            layer: { id: "l", name: "L" },
            collection: makeSampleCollection(),
            options: {
              scope: "all",
              width: 256,
              height: 256,
              paddingPct: 20,
              includeMask: false,
              includeBboxJson: false,
            },
          }),
        /Simulated capture failure/,
      );
      assert.equal(logged.length, 1);
    } finally {
      console.error = origError;
    }
  });

  it("deduplicates 20,000 features sharing one base stem in linear time", () => {
    const items = Array.from({ length: 20_000 }, (_, i) => ({
      sourceIndex: i,
      properties: { kind: "building" },
    }));
    const started = performance.now();
    const stems = assignFeatureFileStems(items, "kind", items.length);
    const elapsedMs = performance.now() - started;

    assert.equal(stems.length, 20_000);
    assert.equal(stems[0], "building");
    assert.equal(stems[1], "building_2");
    assert.equal(stems[19_999], "building_20000");
    assert.equal(new Set(stems).size, 20_000);
    assert.ok(elapsedMs < 2000, `expected linear dedupe under 2000ms, took ${elapsedMs}ms`);
  });

  it("pins bearing and pitch to 0 when fitting a rotated/pitched Style Spec map", async () => {
    const fitCalls: Array<{ bounds: unknown; options: Record<string, unknown> }> = [];
    const mockCanvas = { width: 1000, height: 800, clientWidth: 1000, clientHeight: 800 };
    const mockMap = {
      getCanvas: () => mockCanvas,
      getLayer: () => undefined,
      getPixelRatio: () => 1,
      fitBounds: (bounds: unknown, options: Record<string, unknown>) => {
        fitCalls.push({ bounds, options });
      },
      on: () => {},
      off: () => {},
      getZoom: () => 12,
      getMinZoom: () => 0,
      getMaxZoom: () => 22,
      setZoom: () => {},
      project: () => ({ x: 500, y: 400 }),
      unproject: () => ({ lng: 0, lat: 0 }),
      getBounds: () => ({
        getWest: () => -1,
        getSouth: () => -1,
        getEast: () => 1,
        getNorth: () => 1,
      }),
    };
    const mockEngine = {
      kind: "maplibre",
      capabilities: { flatProjection: true },
      getMap: () => mockMap,
      getRenderSurface: () => null,
      readView: () => ({ center: [0, 0], zoom: 12, bearing: 45, pitch: 60 }),
      applyView: () => {},
    } as unknown as MapEngine;

    const driver = createMapEngineCaptureDriver(mockEngine);
    assert.ok(driver !== null);
    await driver!.fitBounds([-1, -1, 1, 1], { top: 0, right: 100, bottom: 0, left: 100 });
    assert.equal(fitCalls.length, 1);
    assert.equal(fitCalls[0].options.bearing, 0);
    assert.equal(fitCalls[0].options.pitch, 0);
    assert.equal(fitCalls[0].options.animate, false);
  });

  it("counts valid features cheaply and packages ZIP archives asynchronously", async () => {
    const counts = countValidFeatures(makeSampleCollection(), {
      scope: "all",
      maxFeatures: 1,
    });
    assert.deepEqual(counts, { totalInScope: 2, exportCount: 1, skippedInvalid: 1 });

    const plan = prepareFeatureExportPlan(makeSampleCollection(), {
      scope: "all",
      paddingPct: 10,
    });
    const meta = buildFeatureBboxMetadata({
      item: plan.items[0],
      chipBounds: plan.items[0].paddedBounds,
      width: 256,
      height: 256,
      includeMask: false,
    });
    const manifest = buildPerFeatureExportManifest({
      layerId: "l",
      layerName: "L",
      width: 256,
      height: 256,
      paddingPct: 10,
      maskMode: null,
      totalFeatures: 2,
      skippedCount: 1,
      items: [{ ...meta, bboxFile: null }],
    });
    const bytes = await packagePerFeatureZipAsync(
      [
        {
          baseName: plan.items[0].baseName,
          imagePng: SAMPLE_PNG_A,
          maskPng: null,
          metadata: meta,
          includeBboxJson: false,
        },
      ],
      manifest,
    );
    const unzipped = unzipSync(bytes);
    assert.deepEqual(Object.keys(unzipped).sort(), ["feature_0001.png", "manifest.json"]);
  });
});
