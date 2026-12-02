/**
 * Browser-native WebGPU SAM (Segment Anything Model) foundation-model inference.
 *
 * Runs SAM image encoding and prompt-guided mask decoding directly in the
 * browser via `onnxruntime-web` with the WebGPU Execution Provider (falling
 * back gracefully to WASM) so interactive geospatial segmentation works with
 * zero API keys and without requiring an external `samgeo-api` server.
 */

import type { Feature, FeatureCollection, Polygon, Position } from "geojson";
import { detectWebGpuCapabilities } from "./assistant/webgpu-local";

/** Standard SAM ViT input image resolution (1024x1024 RGB). */
export const SAM_IMAGE_SIZE = 1024;
const IMAGENET_MEAN = [123.675, 116.28, 103.53] as const;
const IMAGENET_STD = [58.395, 57.12, 57.375] as const;

export interface SamPointPrompt {
  /** Pixel X in source image coordinates `[0, width)`. */
  x: number;
  /** Pixel Y in source image coordinates `[0, height)`. */
  y: number;
  /** `1` = foreground positive click, `0` = background negative click. */
  label: 0 | 1;
}

export interface SamBoxPrompt {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface SamGeoBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface SamTensorLike {
  readonly dims: readonly number[];
  readonly data: Float32Array;
}

export interface SamOnnxSession {
  run: (feeds: Record<string, SamTensorLike>) => Promise<Record<string, SamTensorLike>>;
  release?: () => Promise<void>;
}

export interface SamSegmentationResult {
  mask: Uint8Array;
  width: number;
  height: number;
  score: number;
  geojson: FeatureCollection<Polygon>;
  executionProvider: "webgpu" | "wasm";
}

/**
 * Preprocess an RGBA pixel buffer (`width * height * 4`) into a SAM-normalized
 * Float32 CHW tensor `[1, 3, targetSize, targetSize]` using nearest/bilinear
 * scaling and ImageNet channel normalization.
 */
export function preprocessSamImagePatch(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  targetSize = SAM_IMAGE_SIZE,
): { tensor: Float32Array; dims: [1, 3, number, number]; scaleX: number; scaleY: number } {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new Error("Invalid RGBA image buffer for SAM preprocessing.");
  }
  const plane = targetSize * targetSize;
  const tensor = new Float32Array(3 * plane);
  const scaleX = targetSize / width;
  const scaleY = targetSize / height;

  for (let ty = 0; ty < targetSize; ty++) {
    const sy = Math.min(height - 1, Math.floor(ty / scaleY));
    for (let tx = 0; tx < targetSize; tx++) {
      const sx = Math.min(width - 1, Math.floor(tx / scaleX));
      const srcOff = (sy * width + sx) * 4;
      const dstOff = ty * targetSize + tx;
      tensor[dstOff] = (rgba[srcOff] - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
      tensor[plane + dstOff] = (rgba[srcOff + 1] - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
      tensor[2 * plane + dstOff] = (rgba[srcOff + 2] - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
    }
  }

  return { tensor, dims: [1, 3, targetSize, targetSize], scaleX, scaleY };
}

/**
 * Encode point and/or box prompts into SAM ONNX decoder tensors (`point_coords`
 * `[1, N, 2]` and `point_labels` `[1, N]`) scaled into the SAM model coordinate
 * frame. Appends the required SAM padding point (`label = -1`) when no box is
 * present.
 */
export function encodeSamPrompts(options: {
  points?: readonly SamPointPrompt[];
  box?: SamBoxPrompt | null;
  scaleX: number;
  scaleY: number;
}): { coords: Float32Array; labels: Float32Array; count: number } {
  const pts = options.points ?? [];
  const hasBox = Boolean(options.box);
  const count = pts.length + (hasBox ? 2 : 1);
  const coords = new Float32Array(count * 2);
  const labels = new Float32Array(count);

  let idx = 0;
  for (const pt of pts) {
    coords[idx * 2] = pt.x * options.scaleX;
    coords[idx * 2 + 1] = pt.y * options.scaleY;
    labels[idx] = pt.label;
    idx++;
  }

  if (options.box) {
    coords[idx * 2] = options.box.minX * options.scaleX;
    coords[idx * 2 + 1] = options.box.minY * options.scaleY;
    labels[idx] = 2; // SAM top-left box corner label
    idx++;
    coords[idx * 2] = options.box.maxX * options.scaleX;
    coords[idx * 2 + 1] = options.box.maxY * options.scaleY;
    labels[idx] = 3; // SAM bottom-right box corner label
  } else {
    coords[idx * 2] = 0;
    coords[idx * 2 + 1] = 0;
    labels[idx] = -1; // SAM padding point
  }

  return { coords, labels, count };
}

/**
 * Convert a binary segmentation mask (`0`/`1` per pixel) into georeferenced
 * WGS84 GeoJSON Polygon features by extracting 4-connected foreground regions
 * and tracing each region's outer pixel boundary ring.
 */
export function maskToGeoJsonPolygons(
  mask: Uint8Array,
  width: number,
  height: number,
  bounds: SamGeoBounds,
  options?: { minPixels?: number; score?: number },
): FeatureCollection<Polygon> {
  const minPixels = options?.minPixels ?? 4;
  const visited = new Uint8Array(width * height);
  const features: Feature<Polygon>[] = [];

  const pxToLonLat = (px: number, py: number): Position => [
    bounds.west + (px / width) * (bounds.east - bounds.west),
    bounds.north - (py / height) * (bounds.north - bounds.south),
  ];

  // Extract connected components via BFS and trace each component's outer contour
  // from its directed boundary edges (pixel-grid marching contour).
  const queue = new Int32Array(width * height);
  let regionId = 0;

  for (let startY = 0; startY < height; startY++) {
    for (let startX = 0; startX < width; startX++) {
      const startIdx = startY * width + startX;
      if (!mask[startIdx] || visited[startIdx]) continue;

      let head = 0;
      let tail = 0;
      queue[tail++] = startIdx;
      visited[startIdx] = 1;
      const pixels: number[] = [];

      while (head < tail) {
        const cur = queue[head++];
        pixels.push(cur);
        const cx = cur % width;
        const cy = (cur - cx) / width;
        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx + 1 < width ? cur + 1 : -1,
          cy > 0 ? cur - width : -1,
          cy + 1 < height ? cur + width : -1,
        ];
        for (const n of neighbors) {
          if (n >= 0 && mask[n] && !visited[n]) {
            visited[n] = 1;
            queue[tail++] = n;
          }
        }
      }

      if (pixels.length < minPixels) continue;

      // Build directed boundary edges around this component's pixels in CW order.
      const pixelSet = new Set(pixels);
      const nextEdge = new Map<string, [number, number]>();
      let firstKey: string | null = null;
      let firstPt: [number, number] | null = null;

      const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
        const key = `${x0},${y0}`;
        if (!nextEdge.has(key)) {
          nextEdge.set(key, [x1, y1]);
          if (firstKey === null) {
            firstKey = key;
            firstPt = [x0, y0];
          }
        }
      };

      for (const p of pixels) {
        const x = p % width;
        const y = (p - x) / width;
        // Top edge (left -> right)
        if (y === 0 || !pixelSet.has((y - 1) * width + x)) addEdge(x, y, x + 1, y);
        // Right edge (top -> bottom)
        if (x + 1 === width || !pixelSet.has(y * width + (x + 1))) addEdge(x + 1, y, x + 1, y + 1);
        // Bottom edge (right -> left)
        if (y + 1 === height || !pixelSet.has((y + 1) * width + x)) addEdge(x + 1, y + 1, x, y + 1);
        // Left edge (bottom -> top)
        if (x === 0 || !pixelSet.has(y * width + (x - 1))) addEdge(x, y + 1, x, y);
      }

      if (!firstPt || nextEdge.size < 4) continue;

      // Trace the outer loop and collapse collinear vertices.
      const rawRing: [number, number][] = [firstPt];
      let curPt: [number, number] = firstPt;
      const maxSteps = nextEdge.size + 1;
      for (let step = 0; step < maxSteps; step++) {
        const next = nextEdge.get(`${curPt[0]},${curPt[1]}`);
        if (!next) break;
        if (next[0] === firstPt[0] && next[1] === firstPt[1]) break;
        rawRing.push(next);
        curPt = next;
      }

      const simplified: Position[] = [];
      for (let i = 0; i < rawRing.length; i++) {
        const prev = rawRing[(i - 1 + rawRing.length) % rawRing.length];
        const curr = rawRing[i];
        const next = rawRing[(i + 1) % rawRing.length];
        const dx1 = curr[0] - prev[0];
        const dy1 = curr[1] - prev[1];
        const dx2 = next[0] - curr[0];
        const dy2 = next[1] - curr[1];
        if (dx1 * dy2 !== dy1 * dx2) {
          simplified.push(pxToLonLat(curr[0], curr[1]));
        }
      }
      if (simplified.length < 3) continue;
      simplified.push(simplified[0]);

      regionId += 1;
      features.push({
        type: "Feature",
        id: `sam-region-${regionId}`,
        geometry: {
          type: "Polygon",
          coordinates: [simplified],
        },
        properties: {
          source: "webgpu-sam",
          pixelCount: pixels.length,
          ...(options?.score !== undefined ? { score: Number(options.score.toFixed(4)) } : {}),
        },
      });
    }
  }

  return { type: "FeatureCollection", features };
}

/**
 * Interactive browser-native SAM session using WebGPU (with WASM fallback).
 * Accepts injectable ONNX encoder/decoder sessions so both real `onnxruntime-web`
 * models and deterministic unit tests run through the exact same pipeline.
 */
export class WebGpuSamSession {
  private readonly encoder: SamOnnxSession;
  private readonly decoder: SamOnnxSession;
  private readonly executionProvider: "webgpu" | "wasm";
  private readonly targetSize: number;

  constructor(options: {
    encoder: SamOnnxSession;
    decoder: SamOnnxSession;
    executionProvider: "webgpu" | "wasm";
    targetSize?: number;
  }) {
    this.encoder = options.encoder;
    this.decoder = options.decoder;
    this.executionProvider = options.executionProvider;
    this.targetSize = options.targetSize ?? SAM_IMAGE_SIZE;
  }

  /** Detect preferred execution provider (`webgpu` when available, else `wasm`). */
  static async preferredExecutionProvider(): Promise<"webgpu" | "wasm"> {
    const caps = await detectWebGpuCapabilities();
    return caps.available ? "webgpu" : "wasm";
  }

  /** Run encoder + prompt decoder on a georeferenced RGBA viewport patch. */
  async segmentPatch(options: {
    rgba: Uint8ClampedArray | Uint8Array;
    width: number;
    height: number;
    bounds: SamGeoBounds;
    points?: readonly SamPointPrompt[];
    box?: SamBoxPrompt | null;
    maskThreshold?: number;
  }): Promise<SamSegmentationResult> {
    const threshold = options.maskThreshold ?? 0.0;
    const pre = preprocessSamImagePatch(
      options.rgba,
      options.width,
      options.height,
      this.targetSize,
    );
    const encOut = await this.encoder.run({
      image: { dims: pre.dims, data: pre.tensor },
    });
    const embeddings = encOut.image_embeddings ?? Object.values(encOut)[0];
    if (!embeddings) {
      throw new Error("SAM encoder did not return image_embeddings.");
    }

    const prompts = encodeSamPrompts({
      points: options.points,
      box: options.box,
      scaleX: pre.scaleX,
      scaleY: pre.scaleY,
    });
    const decOut = await this.decoder.run({
      image_embeddings: embeddings,
      point_coords: { dims: [1, prompts.count, 2], data: prompts.coords },
      point_labels: { dims: [1, prompts.count], data: prompts.labels },
      orig_im_size: { dims: [2], data: new Float32Array([options.height, options.width]) },
    });

    const logits = decOut.masks ?? Object.values(decOut)[0];
    if (!logits) {
      throw new Error("SAM decoder did not return masks.");
    }
    const score = decOut.iou_predictions?.data?.[0] ?? 1.0;

    const pixelCount = options.width * options.height;
    const mask = new Uint8Array(pixelCount);
    const limit = Math.min(pixelCount, logits.data.length);
    for (let i = 0; i < limit; i++) {
      mask[i] = logits.data[i] > threshold ? 1 : 0;
    }

    const geojson = maskToGeoJsonPolygons(mask, options.width, options.height, options.bounds, {
      score,
    });

    return {
      mask,
      width: options.width,
      height: options.height,
      score,
      geojson,
      executionProvider: this.executionProvider,
    };
  }
}
