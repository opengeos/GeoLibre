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
  /** Predicted mask IoU score when provided by the SAM decoder, else undefined. */
  score?: number;
  geojson: FeatureCollection<Polygon>;
  executionProvider: "webgpu" | "wasm";
}

/**
 * Preprocess an RGBA pixel buffer (`width * height * 4`) into a SAM-normalized
 * Float32 CHW tensor `[1, 3, targetSize, targetSize]` using nearest-neighbor
 * scaling and ImageNet channel normalization.
 */
export function preprocessSamImagePatch(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  targetSize = SAM_IMAGE_SIZE,
): { tensor: Float32Array; dims: [1, 3, number, number]; scaleX: number; scaleY: number } {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    !Number.isInteger(targetSize) ||
    width <= 0 ||
    height <= 0 ||
    targetSize <= 0 ||
    rgba.length < width * height * 4
  ) {
    throw new Error("Invalid RGBA image buffer or dimensions for SAM preprocessing.");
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

function signedPixelRingArea(ring: readonly [number, number][]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

/**
 * Convert a binary segmentation mask (`0`/`1` per pixel) into georeferenced
 * WGS84 GeoJSON Polygon features by extracting 4-connected foreground regions
 * and tracing both exterior rings (CCW per RFC 7946 §3.1.6) and interior holes
 * (CW per RFC 7946 §3.1.6).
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
  const stride = width + 1;

  const pxToLonLat = (px: number, py: number): Position => [
    bounds.west + (px / width) * (bounds.east - bounds.west),
    bounds.north - (py / height) * (bounds.north - bounds.south),
  ];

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

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % width;
        const cy = (cur - cx) / width;
        if (cx > 0 && mask[cur - 1] && !visited[cur - 1]) {
          visited[cur - 1] = 1;
          queue[tail++] = cur - 1;
        }
        if (cx + 1 < width && mask[cur + 1] && !visited[cur + 1]) {
          visited[cur + 1] = 1;
          queue[tail++] = cur + 1;
        }
        if (cy > 0 && mask[cur - width] && !visited[cur - width]) {
          visited[cur - width] = 1;
          queue[tail++] = cur - width;
        }
        if (cy + 1 < height && mask[cur + width] && !visited[cur + width]) {
          visited[cur + width] = 1;
          queue[tail++] = cur + width;
        }
      }

      if (tail < minPixels) continue;

      // Build directed boundary edges around this 4-connected component.
      // Because any 4-adjacent foreground pixel belongs to the same component,
      // `mask[n] === 1` answers membership in O(1) without extra allocations.
      // Storing outgoing edge lists handles pinch vertices with 2 outgoing edges.
      const outgoing = new Map<number, number[]>();
      const addEdge = (x0: number, y0: number, x1: number, y1: number) => {
        const from = y0 * stride + x0;
        const to = y1 * stride + x1;
        const list = outgoing.get(from);
        if (list) list.push(to);
        else outgoing.set(from, [to]);
      };

      for (let i = 0; i < tail; i++) {
        const p = queue[i];
        const x = p % width;
        const y = (p - x) / width;
        // Top edge (left -> right)
        if (y === 0 || !mask[(y - 1) * width + x]) addEdge(x, y, x + 1, y);
        // Right edge (top -> bottom)
        if (x + 1 === width || !mask[y * width + (x + 1)]) addEdge(x + 1, y, x + 1, y + 1);
        // Bottom edge (right -> left)
        if (y + 1 === height || !mask[(y + 1) * width + x]) addEdge(x + 1, y + 1, x, y + 1);
        // Left edge (bottom -> top)
        if (x === 0 || !mask[y * width + (x - 1)]) addEdge(x, y + 1, x, y);
      }

      // Trace all boundary loops (one exterior ring plus any interior holes).
      const loops: Array<{ ring: Position[]; area: number }> = [];
      for (const [startVertex, targets] of outgoing) {
        while (targets.length > 0) {
          const rawRing: [number, number][] = [];
          let curVertex = startVertex;
          let prevDirX = 0;
          let prevDirY = 0;
          let firstEdge = true;

          while (true) {
            const list = outgoing.get(curVertex);
            if (!list || list.length === 0) break;
            const cx = curVertex % stride;
            const cy = (curVertex - cx) / stride;
            rawRing.push([cx, cy]);

            // At a pinch vertex with 2 outgoing edges (where an interior hole
            // touches the exterior diagonally in a 4-connected foreground),
            // prefer turning left in Y-down image space so exterior and hole
            // boundaries stay separated instead of merging into a figure-8.
            let pickIdx = 0;
            if (!firstEdge && list.length > 1) {
              for (let j = 0; j < list.length; j++) {
                const nx = list[j] % stride;
                const ny = (list[j] - nx) / stride;
                const dx = nx - cx;
                const dy = ny - cy;
                // Left turn in Y-down coords: cross(prev, next) < 0
                if (prevDirX * dy - prevDirY * dx < 0) {
                  pickIdx = j;
                  break;
                }
              }
            }
            const nextVertex = list.splice(pickIdx, 1)[0];
            const nx = nextVertex % stride;
            const ny = (nextVertex - nx) / stride;
            prevDirX = nx - cx;
            prevDirY = ny - cy;
            firstEdge = false;
            curVertex = nextVertex;
            if (curVertex === startVertex) break;
          }

          if (rawRing.length < 4) continue;
          const simplifiedPx: [number, number][] = [];
          for (let i = 0; i < rawRing.length; i++) {
            const prev = rawRing[(i - 1 + rawRing.length) % rawRing.length];
            const curr = rawRing[i];
            const next = rawRing[(i + 1) % rawRing.length];
            const dx1 = curr[0] - prev[0];
            const dy1 = curr[1] - prev[1];
            const dx2 = next[0] - curr[0];
            const dy2 = next[1] - curr[1];
            if (dx1 * dy2 !== dy1 * dx2) {
              simplifiedPx.push(curr);
            }
          }
          if (simplifiedPx.length < 3) continue;
          const pixelArea = signedPixelRingArea(simplifiedPx);
          if (Math.abs(pixelArea) < 0.25) continue;
          const simplified: Position[] = simplifiedPx.map(([px, py]) => pxToLonLat(px, py));
          loops.push({ ring: simplified, area: pixelArea });
        }
      }

      if (loops.length === 0) continue;

      // Largest-magnitude loop is the exterior ring. Because Y increases
      // downward in pixel space (inverted relative to latitude), a positive
      // pixel shoelace area corresponds to CW in lon/lat and a negative pixel
      // area corresponds to CCW in lon/lat. RFC 7946 requires CCW exteriors
      // (pixelArea < 0) and CW interior holes (pixelArea > 0).
      loops.sort((a, b) => Math.abs(b.area) - Math.abs(a.area));
      const coords: Position[][] = [];
      for (let i = 0; i < loops.length; i++) {
        const ring = [...loops[i].ring];
        const isExterior = i === 0;
        const pixelArea = loops[i].area;
        if ((isExterior && pixelArea > 0) || (!isExterior && pixelArea < 0)) {
          ring.reverse();
        }
        ring.push(ring[0]);
        coords.push(ring);
      }

      regionId += 1;
      features.push({
        type: "Feature",
        id: `sam-region-${regionId}`,
        geometry: {
          type: "Polygon",
          coordinates: coords,
        },
        properties: {
          source: "webgpu-sam",
          pixelCount: tail,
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
    const width = options.width;
    const height = options.height;
    const bounds: SamGeoBounds = { ...options.bounds };
    const pre = preprocessSamImagePatch(options.rgba, width, height, this.targetSize);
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
      orig_im_size: { dims: [2], data: new Float32Array([height, width]) },
    });

    const logits = decOut.masks ?? decOut.low_res_masks ?? decOut.mask;
    if (!logits) {
      throw new Error("SAM decoder did not return a recognized masks tensor.");
    }
    const dims = logits.dims;
    if (dims.length < 2 || dims[dims.length - 2] !== height || dims[dims.length - 1] !== width) {
      throw new Error(
        `SAM decoder mask dimensions [${dims.join(", ")}] do not match requested patch ${height}x${width}.`,
      );
    }
    const maskCount = dims.length >= 3 ? Math.max(1, dims[dims.length - 3]) : 1;
    const iouData = decOut.iou_predictions?.data;
    let bestMaskIdx = 0;
    if (iouData && iouData.length > 0) {
      let bestIou = -Infinity;
      const limit = Math.min(maskCount, iouData.length);
      for (let i = 0; i < limit; i++) {
        if (Number.isFinite(iouData[i]) && iouData[i] > bestIou) {
          bestIou = iouData[i];
          bestMaskIdx = i;
        }
      }
    }
    const score =
      iouData && bestMaskIdx < iouData.length && Number.isFinite(iouData[bestMaskIdx])
        ? iouData[bestMaskIdx]
        : undefined;

    const pixelCount = width * height;
    const offset = bestMaskIdx * pixelCount;
    if (offset + pixelCount > logits.data.length) {
      throw new Error("SAM decoder mask tensor buffer is smaller than its declared dimensions.");
    }
    const mask = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      mask[i] = logits.data[offset + i] > threshold ? 1 : 0;
    }

    const geojson = maskToGeoJsonPolygons(mask, width, height, bounds, {
      ...(score !== undefined ? { score } : {}),
    });

    return {
      mask,
      width,
      height,
      ...(score !== undefined ? { score } : {}),
      geojson,
      executionProvider: this.executionProvider,
    };
  }
}
