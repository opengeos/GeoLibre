/**
 * Interactive Viewport Click-to-Segment Controller backed by SlimSAM ONNX.
 *
 * Bridges the SlimSAM ONNX models (`fetchSegmentModel` + `loadOrt`) and
 * `webgpu-sam.ts`'s prompt/polygon pipeline so users can capture the live map
 * viewport once (caching the ViT image embeddings) and interactively click
 * foreground/background points or drag a box to extract georeferenced polygons
 * in milliseconds with zero server and zero API key.
 */

import { normalizeMapCrs } from "@geolibre/core";
import { loadOrt, type RasterData, type SegmentMask } from "@geolibre/processing";
import type { MapEngineCapabilities, MapExtent } from "@geolibre/map";
import type { Feature, FeatureCollection, Polygon, Position } from "geojson";
import {
  maskToGeoJsonPolygons,
  SAM_IMAGE_SIZE,
  type SamBoxPrompt,
  type SamGeoBounds,
  type SamPointPrompt,
} from "./webgpu-sam";

const SLIMSAM_MASK_SIZE = 256;
const SLIMSAM_MEAN = [0.485, 0.456, 0.406] as const;
const SLIMSAM_STD = [0.229, 0.224, 0.225] as const;
const MAX_MERCATOR_LAT = 85.05112878;

export interface CapturedViewportPatch {
  readonly rgba: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly bounds: SamGeoBounds;
}

export interface InteractiveSamPromptPoint {
  readonly id: string;
  readonly lngLat: [number, number];
  /** `1` = foreground (include), `0` = background (exclude). */
  readonly label: 0 | 1;
}

export interface InteractiveSamDecodeResult {
  readonly geojson: FeatureCollection<Polygon>;
  readonly score: number;
  readonly executionProvider: "wasm";
}

/** Convert latitude in degrees (clamped to Web Mercator limits) to Mercator Y. */
export function latToMercatorY(latDeg: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, latDeg));
  const rad = (clamped * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

/** Convert Mercator Y back to latitude in degrees. */
export function mercatorYToLat(y: number): number {
  return ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;
}

/**
 * True when the active map view renders in a flat Web Mercator (EPSG:3857)
 * projection where interactive viewport SAM pixel-to-coordinate mapping holds.
 * Scopes `mapCrs` and `arcgisWkid` to the renderers that actually consume them.
 */
export function isWebMercatorFlatMapView(input: {
  capabilities: Pick<MapEngineCapabilities, "flatProjection" | "nativeMapInstance" | "styleSpec">;
  projection?: string;
  mapCrs?: string;
  arcgisWkid?: number;
}): boolean {
  if (!input.capabilities.flatProjection) return false;
  if (input.projection === "globe") return false;
  if (input.capabilities.nativeMapInstance && normalizeMapCrs(input.mapCrs)) return false;
  if (!input.capabilities.styleSpec && input.arcgisWkid) return false;
  return true;
}

/** Read the source EPSG code from a raster's GeoTIFF GeoKeys; null if absent or user-defined. */
export function epsgFromGeoKeys(geoKeys: Record<string, unknown>): number | null {
  const proj = geoKeys?.ProjectedCSTypeGeoKey;
  const geog = geoKeys?.GeographicTypeGeoKey;
  return typeof proj === "number" && proj > 0 && proj !== 32767
    ? proj
    : typeof geog === "number" && geog > 0 && geog !== 32767
      ? geog
      : null;
}

/** Turn source-pixel SlimSAM mask polygons into a georeferenced FeatureCollection. */
export function masksToFeatureCollection(
  masks: SegmentMask[],
  raster: RasterData,
): FeatureCollection {
  const { originX, originY, resX, resY, flipX, flipY } = raster;
  const worldX = (px: number) => (flipX ? originX - px * resX : originX + px * resX);
  const worldY = (py: number) => (flipY ? originY + py * resY : originY - py * resY);
  const features: Feature[] = masks.map((mask, index) => {
    const ring = mask.polygon.map(([px, py]) => [worldX(px), worldY(py)]);
    return {
      type: "Feature",
      properties: {
        id: index,
        score: Number(mask.score.toFixed(4)),
        area: Math.round(mask.area),
      },
      geometry: { type: "Polygon", coordinates: [ring] },
    } satisfies Feature;
  });
  const epsg = epsgFromGeoKeys(raster.geoKeys);
  const fc: FeatureCollection & { crs?: unknown } = {
    type: "FeatureCollection",
    features,
  };
  if (epsg && epsg !== 4326) {
    fc.crs = { type: "name", properties: { name: `EPSG:${epsg}` } };
  } else if (!epsg && (raster.originX !== 0 || raster.originY !== 0)) {
    console.warn(
      "segmentEverything: no recognised EPSG code in the raster GeoKeys — polygons will not be reprojected and may appear at the wrong location.",
    );
  }
  return fc;
}

/**
 * Convert a map geographic click `[lon, lat]` into pixel coordinates within a
 * Web Mercator viewport screenshot `patch`. Uses Mercator Y projection for
 * latitude so clicks stay accurate across both street and continental extents.
 */
export function lngLatToPatchPixel(
  lngLat: [number, number],
  bounds: SamGeoBounds,
  width: number,
  height: number,
): { x: number; y: number } | null {
  const [lon, lat] = lngLat;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const lonSpan = bounds.east - bounds.west;
  const mercNorth = latToMercatorY(bounds.north);
  const mercSouth = latToMercatorY(bounds.south);
  const mercSpan = mercNorth - mercSouth;
  if (lonSpan <= 0 || mercSpan <= 0 || width <= 0 || height <= 0) return null;
  if (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north) {
    return null;
  }
  const mercLat = latToMercatorY(lat);
  const x = Math.min(width - 1, Math.max(0, ((lon - bounds.west) / lonSpan) * width));
  const y = Math.min(height - 1, Math.max(0, ((mercNorth - mercLat) / mercSpan) * height));
  return { x, y };
}

/**
 * Remap polygon vertices produced by linear-latitude `maskToGeoJsonPolygons`
 * onto exact Web Mercator latitude coordinates matching the rendered map canvas.
 */
export function remapLinearBoundsPolygonsToMercator(
  fc: FeatureCollection<Polygon>,
  bounds: SamGeoBounds,
): FeatureCollection<Polygon> {
  const latSpan = bounds.north - bounds.south;
  const mercNorth = latToMercatorY(bounds.north);
  const mercSouth = latToMercatorY(bounds.south);
  const mercSpan = mercNorth - mercSouth;
  if (latSpan <= 0 || mercSpan <= 0) return fc;

  const remapPos = (pos: Position): Position => {
    const t = (bounds.north - pos[1]) / latSpan;
    const mercY = mercNorth - t * mercSpan;
    return [pos[0], mercatorYToLat(mercY)];
  };

  return {
    type: "FeatureCollection",
    features: fc.features.map((feature) => ({
      ...feature,
      geometry: {
        type: "Polygon",
        coordinates: feature.geometry.coordinates.map((ring) => ring.map(remapPos)),
      },
    })),
  };
}

/** Convert a geographic extent drawn on the map into a {@link SamBoxPrompt} in patch pixels. */
export function extentToPatchBox(
  extent: MapExtent,
  bounds: SamGeoBounds,
  width: number,
  height: number,
): SamBoxPrompt | null {
  const [extWest, extSouth, extEast, extNorth] = extent;
  const topLeft = lngLatToPatchPixel([extWest, extNorth], bounds, width, height);
  const bottomRight = lngLatToPatchPixel([extEast, extSouth], bounds, width, height);
  if (!topLeft || !bottomRight) return null;
  const minX = Math.min(topLeft.x, bottomRight.x);
  const maxX = Math.max(topLeft.x, bottomRight.x);
  const minY = Math.min(topLeft.y, bottomRight.y);
  const maxY = Math.max(topLeft.y, bottomRight.y);
  if (maxX - minX < 2 || maxY - minY < 2) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * Resize an RGBA viewport patch to SlimSAM's aspect-preserved 1024-longest-edge
 * input (padded bottom/right with zeros) and apply ImageNet normalization.
 */
export function preprocessViewportRgbaForSlimSam(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): { pixelValues: Float32Array; scale: number; newW: number; newH: number } {
  const scale = SAM_IMAGE_SIZE / Math.max(width, height);
  const newW = Math.max(1, Math.round(width * scale));
  const newH = Math.max(1, Math.round(height * scale));
  const plane = SAM_IMAGE_SIZE * SAM_IMAGE_SIZE;
  const pixelValues = new Float32Array(3 * plane);

  for (let dy = 0; dy < newH; dy++) {
    const sy = Math.min(height - 1, Math.floor((dy + 0.5) / scale));
    for (let dx = 0; dx < newW; dx++) {
      const sx = Math.min(width - 1, Math.floor((dx + 0.5) / scale));
      const src = (sy * width + sx) * 4;
      const dst = dy * SAM_IMAGE_SIZE + dx;
      pixelValues[dst] = (rgba[src] / 255 - SLIMSAM_MEAN[0]) / SLIMSAM_STD[0];
      pixelValues[plane + dst] = (rgba[src + 1] / 255 - SLIMSAM_MEAN[1]) / SLIMSAM_STD[1];
      pixelValues[2 * plane + dst] = (rgba[src + 2] / 255 - SLIMSAM_MEAN[2]) / SLIMSAM_STD[2];
    }
  }
  return { pixelValues, scale, newW, newH };
}

/**
 * Extract RGBA pixel data from a captured map image `Blob` using a 2D canvas.
 * Caps the longest edge to `maxEdge` (default 1024) to keep encoding fast.
 */
export async function decodeBlobToRgba(
  blob: Blob,
  maxEdge = SAM_IMAGE_SIZE,
): Promise<{ rgba: Uint8ClampedArray; width: number; height: number }> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Unable to acquire 2D canvas context for viewport capture.");
    ctx.drawImage(bitmap, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return { rgba: imageData.data, width, height };
  } finally {
    bitmap.close();
  }
}

/**
 * Interactive SlimSAM viewport session. Encodes the captured map patch once and
 * caches the image embeddings so every foreground/background click or box edit
 * decodes a fresh georeferenced polygon mask rapidly.
 *
 * Uses `@geolibre/processing`'s `loadOrt()` (`onnxruntime-web/wasm` subpath) so
 * the build stays below Cloudflare Pages' 25 MiB per-file limit, and accurately
 * reports `"wasm"` as the active execution provider.
 */
export class InteractiveViewportSamEngine {
  private encoder: import("onnxruntime-web/wasm").InferenceSession | null = null;
  private decoder: import("onnxruntime-web/wasm").InferenceSession | null = null;
  private ort: typeof import("onnxruntime-web/wasm") | null = null;
  private readonly executionProvider: "wasm" = "wasm";
  private encodeToken = 0;
  private encodedPatch: {
    bounds: SamGeoBounds;
    width: number;
    height: number;
    scale: number;
    newW: number;
    newH: number;
    imageEmbeddings: import("onnxruntime-web/wasm").Tensor;
    imagePositional: import("onnxruntime-web/wasm").Tensor;
  } | null = null;

  getExecutionProvider(): "wasm" {
    return this.executionProvider;
  }

  hasEncodedViewport(): boolean {
    return this.encodedPatch !== null;
  }

  async initialize(encoderBytes: ArrayBuffer, decoderBytes: ArrayBuffer): Promise<"wasm"> {
    if (this.encoder && this.decoder && this.ort) {
      return this.executionProvider;
    }
    const ort = await loadOrt();
    const enc = await ort.InferenceSession.create(new Uint8Array(encoderBytes), {
      executionProviders: ["wasm"],
    });
    try {
      const dec = await ort.InferenceSession.create(new Uint8Array(decoderBytes), {
        executionProviders: ["wasm"],
      });
      this.ort = ort;
      this.encoder = enc;
      this.decoder = dec;
      return this.executionProvider;
    } catch (err) {
      await enc.release().catch(() => {});
      throw err;
    }
  }

  async encodeViewport(patch: CapturedViewportPatch): Promise<void> {
    if (!this.encoder || !this.ort) {
      throw new Error("SAM session is not initialized.");
    }
    const token = ++this.encodeToken;
    const { pixelValues, scale, newW, newH } = preprocessViewportRgbaForSlimSam(
      patch.rgba,
      patch.width,
      patch.height,
    );
    const inputTensor = new this.ort.Tensor("float32", pixelValues, [
      1,
      3,
      SAM_IMAGE_SIZE,
      SAM_IMAGE_SIZE,
    ]);
    const embeds = await this.encoder.run({ pixel_values: inputTensor });
    if (token !== this.encodeToken) return;
    this.encodedPatch = {
      bounds: patch.bounds,
      width: patch.width,
      height: patch.height,
      scale,
      newW,
      newH,
      imageEmbeddings: embeds.image_embeddings,
      imagePositional: embeds.image_positional_embeddings,
    };
  }

  async decodePrompts(options: {
    points?: readonly SamPointPrompt[];
    box?: SamBoxPrompt | null;
    minPixels?: number;
  }): Promise<InteractiveSamDecodeResult> {
    if (!this.decoder || !this.ort || !this.encodedPatch) {
      throw new Error("Capture and encode a viewport before decoding prompts.");
    }
    const pts = options.points ?? [];
    const box = options.box ?? null;
    if (pts.length === 0 && !box) {
      throw new Error("Provide at least one point or box prompt.");
    }
    const { scale, newW, newH, bounds, imageEmbeddings, imagePositional } = this.encodedPatch;
    const totalPts = pts.length + (box ? 2 : 0);
    const ptData = new Float32Array(totalPts * 2);
    const lblData = new BigInt64Array(totalPts);
    let idx = 0;
    for (const pt of pts) {
      ptData[idx * 2] = pt.x * scale;
      ptData[idx * 2 + 1] = pt.y * scale;
      lblData[idx] = BigInt(pt.label);
      idx++;
    }
    if (box) {
      ptData[idx * 2] = box.minX * scale;
      ptData[idx * 2 + 1] = box.minY * scale;
      lblData[idx] = 2n;
      idx++;
      ptData[idx * 2] = box.maxX * scale;
      ptData[idx * 2 + 1] = box.maxY * scale;
      lblData[idx] = 3n;
    }

    const out = await this.decoder.run({
      input_points: new this.ort.Tensor("float32", ptData, [1, 1, totalPts, 2]),
      input_labels: new this.ort.Tensor("int64", lblData, [1, 1, totalPts]),
      image_embeddings: imageEmbeddings,
      image_positional_embeddings: imagePositional,
    });

    const iouScores = out.iou_scores.data as Float32Array;
    const predMasks = out.pred_masks.data as Float32Array;
    const maskStride = SLIMSAM_MASK_SIZE * SLIMSAM_MASK_SIZE;

    let bestK = 0;
    let bestScore = -Infinity;
    const numMasks = Math.max(1, Math.min(3, iouScores.length));
    for (let k = 0; k < numMasks; k++) {
      if (iouScores[k] > bestScore) {
        bestScore = iouScores[k];
        bestK = k;
      }
    }

    const maskMaxX = Math.max(
      1,
      Math.min(SLIMSAM_MASK_SIZE, Math.round((newW / SAM_IMAGE_SIZE) * SLIMSAM_MASK_SIZE)),
    );
    const maskMaxY = Math.max(
      1,
      Math.min(SLIMSAM_MASK_SIZE, Math.round((newH / SAM_IMAGE_SIZE) * SLIMSAM_MASK_SIZE)),
    );
    const cropped = new Uint8Array(maskMaxX * maskMaxY);
    const base = bestK * maskStride;
    for (let my = 0; my < maskMaxY; my++) {
      for (let mx = 0; mx < maskMaxX; mx++) {
        if (predMasks[base + my * SLIMSAM_MASK_SIZE + mx] > 0) {
          cropped[my * maskMaxX + mx] = 1;
        }
      }
    }

    const linearGeoJson = maskToGeoJsonPolygons(cropped, maskMaxX, maskMaxY, bounds, {
      minPixels: options.minPixels ?? 4,
      score: Number.isFinite(bestScore) ? bestScore : undefined,
    });
    const geojson = remapLinearBoundsPolygonsToMercator(linearGeoJson, bounds);

    return {
      geojson,
      score: Number.isFinite(bestScore) ? bestScore : 0,
      executionProvider: this.executionProvider,
    };
  }

  clearEncodedViewport(): void {
    this.encodedPatch = null;
  }

  async dispose(): Promise<void> {
    this.encodedPatch = null;
    await this.decoder?.release().catch(() => {});
    await this.encoder?.release().catch(() => {});
    this.decoder = null;
    this.encoder = null;
    this.ort = null;
  }
}
