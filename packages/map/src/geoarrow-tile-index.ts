// Direct zero-copy binary GeoArrow spatial index and MVT v2 encoder.
//
// Eliminates the GeoJSON reconstruction round-trip previously required by
// `buildTileIndexFromBinary`. Operates directly on contiguous GeoArrow
// typed-array coordinates, offsets, and columnar attributes:
//   1. Projects all vertices once into flat Spherical Mercator Float64Arrays.
//   2. Precomputes Douglas-Peucker squared simplification tolerances in a flat
//      Float32Array for lines and polygons.
//   3. Builds a flat packed Hilbert R-tree over per-feature bounding boxes.
//   4. Answers tile requests by querying the R-tree, clipping directly in
//      reusable typed-array scratch buffers, and writing MVT v2 protobuf bytes
//      straight from the columnar attribute arrays without intermediate Feature,
//      Geometry, Point, or property row allocations.

import { isColumnValueValid, type GeoArrowBatch } from "@geolibre/core/worker-safe";
import type { GeoJSONVTTile } from "@maplibre/geojson-vt";

const DEFAULT_EXTENT = 4096;
const DEFAULT_BUFFER = 64;
const DEFAULT_TOLERANCE = 3;
const DEFAULT_MAX_ZOOM = 16;
const DEFAULT_LAYER_NAME = "data";
const RTREE_NODE_SIZE = 16;
const RTREE_BUILD_THRESHOLD = 256;

const UTF8_ENCODER = new TextEncoder();

// ---------------------------------------------------------------------------
// Minimal zero-dependency Protobuf / MVT v2 writer
// ---------------------------------------------------------------------------

class MvtByteWriter {
  buf: Uint8Array;
  pos = 0;
  private view: DataView;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  reset(): void {
    this.pos = 0;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let nextCap = this.buf.length;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  writeVarint(val: number): void {
    // Handle 0..2^32-1 fast path; fall back to 64-bit encoding for larger ints.
    if (val >= 0 && val <= 0xffffffff) {
      let v = val >>> 0;
      this.ensure(5);
      while (v >= 0x80) {
        this.buf[this.pos++] = (v & 0x7f) | 0x80;
        v >>>= 7;
      }
      this.buf[this.pos++] = v;
      return;
    }
    this.writeVarint64(val);
  }

  private writeVarint64(val: number): void {
    this.ensure(10);
    let big = BigInt(Math.trunc(val));
    if (big < 0n) {
      big = BigInt.asUintN(64, big);
    }
    while (big >= 0x80n) {
      this.buf[this.pos++] = Number(big & 0x7fn) | 0x80;
      big >>= 7n;
    }
    this.buf[this.pos++] = Number(big);
  }

  writeSVarint(val: number): void {
    // Zigzag encode signed integer.
    if (val >= -0x40000000 && val <= 0x3fffffff) {
      const zz = ((val << 1) ^ (val >> 31)) >>> 0;
      this.writeVarint(zz);
      return;
    }
    this.ensure(10);
    const big = BigInt(Math.trunc(val));
    let zz = (big << 1n) ^ (big >> 63n);
    if (zz < 0n) zz = BigInt.asUintN(64, zz);
    while (zz >= 0x80n) {
      this.buf[this.pos++] = Number(zz & 0x7fn) | 0x80;
      zz >>= 7n;
    }
    this.buf[this.pos++] = Number(zz);
  }

  writeTag(field: number, wireType: number): void {
    this.writeVarint((field << 3) | wireType);
  }

  writeVarintField(field: number, val: number): void {
    this.writeTag(field, 0);
    this.writeVarint(val);
  }

  writeSVarintField(field: number, val: number): void {
    this.writeTag(field, 0);
    this.writeSVarint(val);
  }

  writeBoolField(field: number, val: boolean): void {
    this.writeTag(field, 0);
    this.ensure(1);
    this.buf[this.pos++] = val ? 1 : 0;
  }

  writeDoubleField(field: number, val: number): void {
    this.writeTag(field, 1);
    this.ensure(8);
    this.view.setFloat64(this.pos, val, true);
    this.pos += 8;
  }

  writeBytesField(field: number, src: Uint8Array, length: number): void {
    this.writeTag(field, 2);
    this.writeVarint(length);
    this.ensure(length);
    this.buf.set(src.subarray(0, length), this.pos);
    this.pos += length;
  }

  writeStringField(field: number, str: string): void {
    const len = str.length;
    // Fast path for ASCII strings (avoids TextEncoder Uint8Array allocation).
    // If any charCode >= 0x80, fall back to UTF-8 encoding.
    let ascii = true;
    for (let i = 0; i < len; i++) {
      if (str.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      this.writeTag(field, 2);
      this.writeVarint(len);
      this.ensure(len);
      const buf = this.buf;
      let p = this.pos;
      for (let i = 0; i < len; i++) {
        buf[p++] = str.charCodeAt(i);
      }
      this.pos = p;
      return;
    }
    const encoded = UTF8_ENCODER.encode(str);
    this.writeBytesField(field, encoded, encoded.length);
  }

  toArrayBuffer(): ArrayBuffer {
    return this.buf.buffer.slice(0, this.pos) as ArrayBuffer;
  }
}

// ---------------------------------------------------------------------------
// Spherical Mercator projection & Douglas-Peucker simplification
// ---------------------------------------------------------------------------

function projectX(lng: number): number {
  return lng / 360 + 0.5;
}

function projectY(lat: number): number {
  const sin = Math.sin((lat * Math.PI) / 180);
  const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
  return y < 0 ? 0 : y > 1 ? 1 : y;
}

function sqSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  let x = ax;
  let y = ay;
  let dx = bx - x;
  let dy = by - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = bx;
      y = by;
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }
  dx = px - x;
  dy = py - y;
  return dx * dx + dy * dy;
}

/**
 * Compute Douglas-Peucker squared simplification distances for a contiguous
 * range of projected vertices `[start, end)` in `mercX`/`mercY`, writing
 * results into `sqDists`. Endpoints receive `Infinity` so they are always kept.
 */
function computeSimplification(
  mercX: Float64Array,
  mercY: Float64Array,
  sqDists: Float32Array,
  start: number,
  end: number,
  baseSqTolerance: number,
  stack: number[],
): void {
  const count = end - start;
  if (count <= 0) return;
  sqDists[start] = Infinity;
  if (count === 1) return;
  sqDists[end - 1] = Infinity;
  if (count === 2) return;

  stack.length = 0;
  stack.push(start, end - 1);

  while (stack.length > 0) {
    const last = stack.pop()!;
    const first = stack.pop()!;
    let maxSqDist = baseSqTolerance;
    let index = -1;
    const ax = mercX[first];
    const ay = mercY[first];
    const bx = mercX[last];
    const by = mercY[last];

    for (let i = first + 1; i < last; i++) {
      const d = sqSegDist(mercX[i], mercY[i], ax, ay, bx, by);
      if (d > maxSqDist) {
        index = i;
        maxSqDist = d;
      }
    }

    if (index !== -1) {
      sqDists[index] = maxSqDist;
      if (index - first > 1) stack.push(first, index);
      if (last - index > 1) stack.push(index, last);
    }
  }
}

// ---------------------------------------------------------------------------
// Packed Hilbert R-tree (flat typed arrays, zero per-node objects)
// ---------------------------------------------------------------------------

/** Fast 16-bit Hilbert curve index (same bit-twiddling algorithm as Flatbush). */
function hilbert(x: number, y: number): number {
  let a = x ^ y;
  let b = 0xffff ^ a;
  let c = 0xffff ^ (x | y);
  let d = x & (y ^ 0xffff);

  let A = a | (b >> 1);
  let B = (a >> 1) ^ a;
  let C = (c >> 1) ^ (b & (d >> 1)) ^ c;
  let D = (a & (c >> 1)) ^ (d >> 1) ^ d;

  a = A;
  b = B;
  c = C;
  d = D;
  A = (a & (a >> 2)) ^ (b & (b >> 2));
  B = (a & (b >> 2)) ^ (b & ((a ^ b) >> 2));
  C ^= (a & (c >> 2)) ^ (b & (d >> 2));
  D ^= (b & (c >> 2)) ^ ((a ^ b) & (d >> 2));

  a = A;
  b = B;
  c = C;
  d = D;
  A = (a & (a >> 4)) ^ (b & (b >> 4));
  B = (a & (b >> 4)) ^ (b & ((a ^ b) >> 4));
  C ^= (a & (c >> 4)) ^ (b & (d >> 4));
  D ^= (b & (c >> 4)) ^ ((a ^ b) & (d >> 4));

  a = A;
  b = B;
  c = C;
  d = D;
  C ^= (a & (c >> 8)) ^ (b & (d >> 8));
  D ^= (b & (c >> 8)) ^ ((a ^ b) & (d >> 8));

  a = C ^ (C >> 1);
  b = D ^ (D >> 1);

  let i0 = x ^ y;
  let i1 = b | (0xffff ^ (i0 | a));

  i0 = (i0 | (i0 << 8)) & 0x00ff00ff;
  i0 = (i0 | (i0 << 4)) & 0x0f0f0f0f;
  i0 = (i0 | (i0 << 2)) & 0x33333333;
  i0 = (i0 | (i0 << 1)) & 0x55555555;

  i1 = (i1 | (i1 << 8)) & 0x00ff00ff;
  i1 = (i1 | (i1 << 4)) & 0x0f0f0f0f;
  i1 = (i1 | (i1 << 2)) & 0x33333333;
  i1 = (i1 | (i1 << 1)) & 0x55555555;

  return ((i1 << 1) | i0) >>> 0;
}

function sortHilbert(
  values: Uint32Array,
  boxes: Float64Array,
  indices: Int32Array,
  left: number,
  right: number,
): void {
  const stack: number[] = [left, right];
  while (stack.length > 0) {
    let hi = stack.pop()!;
    let lo = stack.pop()!;
    while (lo < hi) {
      if (hi - lo <= 16) {
        // Insertion sort for small partitions.
        for (let i = lo + 1; i <= hi; i++) {
          const v = values[i];
          const idx = indices[i];
          const b0 = boxes[i * 4];
          const b1 = boxes[i * 4 + 1];
          const b2 = boxes[i * 4 + 2];
          const b3 = boxes[i * 4 + 3];
          let j = i - 1;
          while (j >= lo && values[j] > v) {
            values[j + 1] = values[j];
            indices[j + 1] = indices[j];
            const dst = (j + 1) * 4;
            const src = j * 4;
            boxes[dst] = boxes[src];
            boxes[dst + 1] = boxes[src + 1];
            boxes[dst + 2] = boxes[src + 2];
            boxes[dst + 3] = boxes[src + 3];
            j--;
          }
          values[j + 1] = v;
          indices[j + 1] = idx;
          const dst = (j + 1) * 4;
          boxes[dst] = b0;
          boxes[dst + 1] = b1;
          boxes[dst + 2] = b2;
          boxes[dst + 3] = b3;
        }
        break;
      }

      const mid = (lo + hi) >> 1;
      const pivot = values[mid];
      let i = lo;
      let j = hi;
      while (i <= j) {
        while (values[i] < pivot) i++;
        while (values[j] > pivot) j--;
        if (i <= j) {
          const tv = values[i];
          values[i] = values[j];
          values[j] = tv;

          const ti = indices[i];
          indices[i] = indices[j];
          indices[j] = ti;

          const bi = i * 4;
          const bj = j * 4;
          for (let k = 0; k < 4; k++) {
            const tb = boxes[bi + k];
            boxes[bi + k] = boxes[bj + k];
            boxes[bj + k] = tb;
          }
          i++;
          j--;
        }
      }
      if (j - lo < hi - i) {
        if (i < hi) stack.push(i, hi);
        hi = j;
      } else {
        if (lo < j) stack.push(lo, j);
        lo = i;
      }
    }
  }
}

class PackedHilbertRTree {
  readonly numItems: number;
  readonly boxes: Float64Array;
  readonly indices: Int32Array;
  readonly levelBounds: number[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;

  constructor(
    itemIndices: Int32Array,
    itemBoxes: Float64Array,
    numItems: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ) {
    this.numItems = numItems;
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;

    let n = numItems;
    let numNodes = n;
    const levelBounds: number[] = [n * 4];
    do {
      n = Math.ceil(n / RTREE_NODE_SIZE);
      numNodes += n;
      levelBounds.push(numNodes * 4);
    } while (n !== 1);
    this.levelBounds = levelBounds;

    const boxes = new Float64Array(numNodes * 4);
    const indices = new Int32Array(numNodes);
    boxes.set(itemBoxes.subarray(0, numItems * 4));
    indices.set(itemIndices.subarray(0, numItems));

    const hilbertValues = new Uint32Array(numItems);
    const width = maxX - minX || 1;
    const height = maxY - minY || 1;
    const hilbertMax = 0xffff;

    for (let i = 0; i < numItems; i++) {
      const b = i * 4;
      const cx = (boxes[b] + boxes[b + 2]) * 0.5;
      const cy = (boxes[b + 1] + boxes[b + 3]) * 0.5;
      const hx = Math.max(0, Math.min(hilbertMax, Math.floor((hilbertMax * (cx - minX)) / width)));
      const hy = Math.max(0, Math.min(hilbertMax, Math.floor((hilbertMax * (cy - minY)) / height)));
      hilbertValues[i] = hilbert(hx, hy);
    }

    sortHilbert(hilbertValues, boxes, indices, 0, numItems - 1);

    // Build upper tree levels bottom-up.
    let pos = 0;
    let writePos = numItems * 4;
    let writeIdx = numItems;

    for (let level = 0; level < levelBounds.length - 1; level++) {
      const end = levelBounds[level];
      while (pos < end) {
        const nodeStart = pos;
        let nodeMinX = Infinity;
        let nodeMinY = Infinity;
        let nodeMaxX = -Infinity;
        let nodeMaxY = -Infinity;

        for (let i = 0; i < RTREE_NODE_SIZE && pos < end; i++) {
          const x0 = boxes[pos++];
          const y0 = boxes[pos++];
          const x1 = boxes[pos++];
          const y1 = boxes[pos++];
          if (x0 < nodeMinX) nodeMinX = x0;
          if (y0 < nodeMinY) nodeMinY = y0;
          if (x1 > nodeMaxX) nodeMaxX = x1;
          if (y1 > nodeMaxY) nodeMaxY = y1;
        }

        indices[writeIdx++] = nodeStart;
        boxes[writePos++] = nodeMinX;
        boxes[writePos++] = nodeMinY;
        boxes[writePos++] = nodeMaxX;
        boxes[writePos++] = nodeMaxY;
      }
    }

    this.boxes = boxes;
    this.indices = indices;
  }

  search(minX: number, minY: number, maxX: number, maxY: number, out: number[]): void {
    if (this.numItems === 0) return;
    if (maxX < this.minX || maxY < this.minY || minX > this.maxX || minY > this.maxY) return;

    const { boxes, indices, levelBounds } = this;
    const queue: number[] = [];
    let nodeIndex: number | undefined = boxes.length - 4;
    let level = levelBounds.length - 1;

    while (nodeIndex !== undefined) {
      const end = Math.min(nodeIndex + RTREE_NODE_SIZE * 4, levelBounds[level]);
      for (let pos = nodeIndex; pos < end; pos += 4) {
        if (maxX < boxes[pos]) continue;
        if (maxY < boxes[pos + 1]) continue;
        if (minX > boxes[pos + 2]) continue;
        if (minY > boxes[pos + 3]) continue;

        const idx = indices[pos >> 2];
        if (nodeIndex >= this.numItems * 4) {
          queue.push(idx, level - 1);
        } else {
          out.push(idx);
        }
      }
      level = queue.pop() ?? 0;
      nodeIndex = queue.pop();
    }
  }
}

// ---------------------------------------------------------------------------
// Axis-aligned clipping in flat coordinate buffers (matches geojson-vt)
// ---------------------------------------------------------------------------

/** Clip a polyline against one axis interval `[k1, k2]` (`axis`: 0 = X, 1 = Y). */
function clipLineAxis(
  src: number[],
  axis: 0 | 1,
  k1: number,
  k2: number,
  outSegments: number[][],
): void {
  const len = src.length;
  if (len < 4) return;
  let slice: number[] = [];

  for (let i = 0; i < len - 2; i += 2) {
    const ax = src[i];
    const ay = src[i + 1];
    const bx = src[i + 2];
    const by = src[i + 3];
    const a = axis === 0 ? ax : ay;
    const b = axis === 0 ? bx : by;
    let exited = false;

    if (a < k1) {
      if (b > k1) {
        const t = (k1 - a) / (b - a);
        slice.push(axis === 0 ? k1 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k1);
      }
    } else if (a > k2) {
      if (b < k2) {
        const t = (k2 - a) / (b - a);
        slice.push(axis === 0 ? k2 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k2);
      }
    } else {
      slice.push(ax, ay);
    }

    if (b < k1 && a >= k1) {
      const t = (k1 - a) / (b - a);
      slice.push(axis === 0 ? k1 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k1);
      exited = true;
    }
    if (b > k2 && a <= k2) {
      const t = (k2 - a) / (b - a);
      slice.push(axis === 0 ? k2 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k2);
      exited = true;
    }

    if (i === len - 4 && b >= k1 && b <= k2) {
      slice.push(bx, by);
    }

    if (exited && slice.length >= 4) {
      outSegments.push(slice);
      slice = [];
    } else if (exited) {
      slice.length = 0;
    }
  }

  if (slice.length >= 4) {
    outSegments.push(slice);
  }
}

/** Clip a closed polygon ring against one axis interval `[k1, k2]`. */
function clipPolygonAxis(src: number[], axis: 0 | 1, k1: number, k2: number): number[] {
  const len = src.length;
  if (len < 6) return [];
  const out: number[] = [];

  for (let i = 0; i < len - 2; i += 2) {
    const ax = src[i];
    const ay = src[i + 1];
    const bx = src[i + 2];
    const by = src[i + 3];
    const a = axis === 0 ? ax : ay;
    const b = axis === 0 ? bx : by;

    if (a < k1) {
      if (b > k1) {
        const t = (k1 - a) / (b - a);
        out.push(axis === 0 ? k1 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k1);
      }
    } else if (a > k2) {
      if (b < k2) {
        const t = (k2 - a) / (b - a);
        out.push(axis === 0 ? k2 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k2);
      }
    } else {
      out.push(ax, ay);
    }

    if (b < k1 && a >= k1) {
      const t = (k1 - a) / (b - a);
      out.push(axis === 0 ? k1 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k1);
    }
    if (b > k2 && a <= k2) {
      const t = (k2 - a) / (b - a);
      out.push(axis === 0 ? k2 : ax + (bx - ax) * t, axis === 0 ? ay + (by - ay) * t : k2);
    }
  }

  // Handle closing segment from last vertex to first if ring was not closed.
  const lastX = src[len - 2];
  const lastY = src[len - 1];
  const firstX = src[0];
  const firstY = src[1];
  if (lastX !== firstX || lastY !== firstY) {
    const a = axis === 0 ? lastX : lastY;
    const b = axis === 0 ? firstX : firstY;
    if (a < k1) {
      if (b > k1) {
        const t = (k1 - a) / (b - a);
        out.push(
          axis === 0 ? k1 : lastX + (firstX - lastX) * t,
          axis === 0 ? lastY + (firstY - lastY) * t : k1,
        );
      }
    } else if (a > k2) {
      if (b < k2) {
        const t = (k2 - a) / (b - a);
        out.push(
          axis === 0 ? k2 : lastX + (firstX - lastX) * t,
          axis === 0 ? lastY + (firstY - lastY) * t : k2,
        );
      }
    } else {
      out.push(lastX, lastY);
    }
    if (b < k1 && a >= k1) {
      const t = (k1 - a) / (b - a);
      out.push(
        axis === 0 ? k1 : lastX + (firstX - lastX) * t,
        axis === 0 ? lastY + (firstY - lastY) * t : k1,
      );
    }
    if (b > k2 && a <= k2) {
      const t = (k2 - a) / (b - a);
      out.push(
        axis === 0 ? k2 : lastX + (firstX - lastX) * t,
        axis === 0 ? lastY + (firstY - lastY) * t : k2,
      );
    }
  }

  if (out.length >= 6) {
    // Ensure ring closure for subsequent clipping pass.
    if (out[0] !== out[out.length - 2] || out[1] !== out[out.length - 1]) {
      out.push(out[0], out[1]);
    }
    return out;
  }
  return [];
}

// ---------------------------------------------------------------------------
// MVT command & signed-area helpers
// ---------------------------------------------------------------------------

function mvtCommand(id: number, count: number): number {
  return (count << 3) | (id & 7);
}

function mvtZigZag(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

/** Twice the signed shoelace area of a flat integer ring `[x0, y0, x1, y1, ...]`. */
function ringSignedArea2(ring: number[]): number {
  let area = 0;
  const n = ring.length;
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    area += (ring[j] - ring[i]) * (ring[j + 1] + ring[i + 1]);
  }
  return area;
}

function reverseRingInPlace(ring: number[]): void {
  let lo = 0;
  let hi = ring.length - 2;
  while (lo < hi) {
    const tx = ring[lo];
    const ty = ring[lo + 1];
    ring[lo] = ring[hi];
    ring[lo + 1] = ring[hi + 1];
    ring[hi] = tx;
    ring[hi + 1] = ty;
    lo += 2;
    hi -= 2;
  }
}

// ---------------------------------------------------------------------------
// GeoArrowTileIndex
// ---------------------------------------------------------------------------

export interface GeoArrowTileIndexOptions {
  maxZoom?: number;
  extent?: number;
  buffer?: number;
  tolerance?: number;
  layerName?: string;
}

function stringifyMvtPropertyValue(value: unknown): string | undefined {
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value, (_key, nested) =>
    typeof nested === "bigint" ? nested.toString() : nested,
  );
}

/**
 * Direct binary spatial tile index over a {@link GeoArrowBatch}.
 *
 * Implements both `encodeTile(z, x, y)` (zero-copy direct MVT v2 PBF encoding)
 * and `getTile(z, x, y)` (for compatibility with `TileIndex` callers).
 */
export class GeoArrowTileIndex {
  readonly batch: GeoArrowBatch;
  readonly maxZoom: number;
  readonly extent: number;
  readonly buffer: number;
  readonly tolerance: number;
  readonly layerName: string;

  private readonly mercX: Float64Array;
  private readonly mercY: Float64Array;
  private readonly sqDists: Float32Array | null;
  private readonly featBoxes: Float64Array;
  private readonly validIndices: Int32Array;
  private readonly validCount: number;
  private readonly rtree: PackedHilbertRTree | null;
  private readonly globalMinX: number;
  private readonly globalMinY: number;
  private readonly globalMaxX: number;
  private readonly globalMaxY: number;

  // Reusable per-tile encoders (single-threaded inside worker or inline).
  private readonly layerWriter = new MvtByteWriter(8192);
  private readonly featureWriter = new MvtByteWriter(1024);
  private readonly geomWriter = new MvtByteWriter(1024);
  private readonly tagsWriter = new MvtByteWriter(256);
  private readonly valueWriter = new MvtByteWriter(128);
  private readonly tileWriter = new MvtByteWriter(8192);

  // Pre-allocated dictionary-code -> MVT value index scratch arrays for dict-string columns,
  // plus flat `[colIdx, code]` pairs touched during the current tile so reset is O(touched).
  private readonly dictMvtIndex: (Int32Array | null)[] = [];
  private readonly touchedDictEntries: number[] = [];

  constructor(batch: GeoArrowBatch, options: GeoArrowTileIndexOptions = {}) {
    this.batch = batch;
    this.maxZoom = options.maxZoom ?? DEFAULT_MAX_ZOOM;
    this.extent = options.extent ?? DEFAULT_EXTENT;
    this.buffer = options.buffer ?? DEFAULT_BUFFER;
    this.tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
    this.layerName = options.layerName ?? DEFAULT_LAYER_NAME;

    const {
      geometryType,
      coordinates,
      coordDimensions: dim,
      featureCount,
      geomOffsets,
      ringOffsets,
      polygonOffsets,
    } = batch;

    const vertexCount = coordinates.length / dim;
    const mercX = new Float64Array(vertexCount);
    const mercY = new Float64Array(vertexCount);

    for (let v = 0; v < vertexCount; v++) {
      const o = v * dim;
      const lng = coordinates[o];
      const lat = coordinates[o + 1];
      if (Number.isFinite(lng) && Number.isFinite(lat)) {
        mercX[v] = projectX(lng);
        mercY[v] = projectY(lat);
      } else {
        mercX[v] = NaN;
        mercY[v] = NaN;
      }
    }

    this.mercX = mercX;
    this.mercY = mercY;

    // Precompute simplification distances for lines and polygons.
    const needsSimplify =
      geometryType === "LineString" ||
      geometryType === "MultiLineString" ||
      geometryType === "Polygon" ||
      geometryType === "MultiPolygon";

    const sqDists = needsSimplify ? new Float32Array(vertexCount) : null;
    if (sqDists) {
      const baseTol = this.tolerance / ((1 << this.maxZoom) * this.extent);
      const baseSqTol = baseTol * baseTol;
      const dpStack: number[] = [];

      if (geometryType === "LineString" && geomOffsets) {
        for (let i = 0; i < featureCount; i++) {
          computeSimplification(
            mercX,
            mercY,
            sqDists,
            geomOffsets[i],
            geomOffsets[i + 1],
            baseSqTol,
            dpStack,
          );
        }
      } else if (
        (geometryType === "MultiLineString" ||
          geometryType === "Polygon" ||
          geometryType === "MultiPolygon") &&
        ringOffsets
      ) {
        const ringCount = ringOffsets.length - 1;
        for (let r = 0; r < ringCount; r++) {
          computeSimplification(
            mercX,
            mercY,
            sqDists,
            ringOffsets[r],
            ringOffsets[r + 1],
            baseSqTol,
            dpStack,
          );
        }
      }
    }
    this.sqDists = sqDists;

    // Compute per-feature Mercator bounding boxes and collect valid feature indices.
    const featBoxes = new Float64Array(featureCount * 4);
    const validIndices = new Int32Array(featureCount);
    const validBoxes = new Float64Array(featureCount * 4);
    let validCount = 0;
    let globalMinX = Infinity;
    let globalMinY = Infinity;
    let globalMaxX = -Infinity;
    let globalMaxY = -Infinity;

    for (let i = 0; i < featureCount; i++) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      let vStart = 0;
      let vEnd = 0;

      switch (geometryType) {
        case "Point":
          vStart = i;
          vEnd = i + 1;
          break;
        case "MultiPoint":
        case "LineString":
          if (geomOffsets) {
            vStart = geomOffsets[i];
            vEnd = geomOffsets[i + 1];
          }
          break;
        case "MultiLineString":
        case "Polygon":
          if (geomOffsets && ringOffsets) {
            const rStart = geomOffsets[i];
            const rEnd = geomOffsets[i + 1];
            if (rEnd > rStart) {
              vStart = ringOffsets[rStart];
              vEnd = ringOffsets[rEnd];
            }
          }
          break;
        case "MultiPolygon":
          if (polygonOffsets && geomOffsets && ringOffsets) {
            const pStart = polygonOffsets[i];
            const pEnd = polygonOffsets[i + 1];
            if (pEnd > pStart) {
              const rStart = geomOffsets[pStart];
              const rEnd = geomOffsets[pEnd];
              if (rEnd > rStart) {
                vStart = ringOffsets[rStart];
                vEnd = ringOffsets[rEnd];
              }
            }
          }
          break;
      }

      for (let v = vStart; v < vEnd; v++) {
        const x = mercX[v];
        const y = mercY[v];
        if (Number.isFinite(x) && Number.isFinite(y)) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }

      const b = i * 4;
      featBoxes[b] = minX;
      featBoxes[b + 1] = minY;
      featBoxes[b + 2] = maxX;
      featBoxes[b + 3] = maxY;

      if (minX <= maxX) {
        const vb = validCount * 4;
        validBoxes[vb] = minX;
        validBoxes[vb + 1] = minY;
        validBoxes[vb + 2] = maxX;
        validBoxes[vb + 3] = maxY;
        validIndices[validCount] = i;
        validCount++;
        if (minX < globalMinX) globalMinX = minX;
        if (minY < globalMinY) globalMinY = minY;
        if (maxX > globalMaxX) globalMaxX = maxX;
        if (maxY > globalMaxY) globalMaxY = maxY;
      }
    }

    this.featBoxes = featBoxes;
    this.validIndices = validIndices;
    this.validCount = validCount;
    this.globalMinX = globalMinX;
    this.globalMinY = globalMinY;
    this.globalMaxX = globalMaxX;
    this.globalMaxY = globalMaxY;

    this.rtree =
      validCount >= RTREE_BUILD_THRESHOLD
        ? new PackedHilbertRTree(
            validIndices,
            validBoxes,
            validCount,
            globalMinX,
            globalMinY,
            globalMaxX,
            globalMaxY,
          )
        : null;

    if (batch.columns) {
      this.dictMvtIndex = batch.columns.columns.map((col) =>
        col.kind === "dict-string" ? new Int32Array(col.dictionary.length).fill(-1) : null,
      );
    }
  }

  /** Query candidate feature indices intersecting `[minX, minY, maxX, maxY]`. */
  private queryCandidates(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    out: number[],
  ): void {
    if (this.validCount === 0) return;
    if (this.rtree) {
      this.rtree.search(minX, minY, maxX, maxY, out);
      if (out.length > 1) {
        out.sort((a, b) => a - b);
      }
      return;
    }
    const { featBoxes, validIndices, validCount } = this;
    for (let k = 0; k < validCount; k++) {
      const idx = validIndices[k];
      const b = idx * 4;
      if (
        maxX >= featBoxes[b] &&
        maxY >= featBoxes[b + 1] &&
        minX <= featBoxes[b + 2] &&
        minY <= featBoxes[b + 3]
      ) {
        out.push(idx);
      }
    }
  }

  /**
   * Encode tile `(z, x, y)` directly to Mapbox Vector Tile v2 protobuf bytes.
   * Returns an empty `ArrayBuffer` when the tile holds no features.
   */
  encodeTile(z: number, x: number, y: number): ArrayBuffer {
    if (this.validCount === 0) return new ArrayBuffer(0);
    const z2 = 1 << z;
    if (x < 0 || x >= z2 || y < 0 || y >= z2) return new ArrayBuffer(0);

    const pad = this.buffer / this.extent;
    const minX = (x - pad) / z2;
    const maxX = (x + 1 + pad) / z2;
    const minY = (y - pad) / z2;
    const maxY = (y + 1 + pad) / z2;

    // Collect candidate feature indices (plus world-wrapped copies if needed).
    // Fast path: when the tile fully covers the layer's global bbox (e.g. z0),
    // iterate `validIndices` directly without R-tree traversal or sorting.
    const coversAll =
      minX <= this.globalMinX &&
      minY <= this.globalMinY &&
      maxX >= this.globalMaxX &&
      maxY >= this.globalMaxY;

    let candidates: Int32Array | number[];
    let candidateCount: number;
    if (coversAll) {
      candidates = this.validIndices;
      candidateCount = this.validCount;
    } else {
      const found: number[] = [];
      this.queryCandidates(minX, minY, maxX, maxY, found);
      candidates = found;
      candidateCount = found.length;
    }

    let leftCandidates: number[] | null = null;
    let rightCandidates: number[] | null = null;
    // Include buffered world copies whenever the buffered tile reaches either
    // world seam (including both seams at z0), matching geojson-vt wrapping.
    if (minX < 0 && this.globalMaxX >= minX + 1) {
      leftCandidates = [];
      this.queryCandidates(minX + 1, minY, maxX + 1, maxY, leftCandidates);
    }
    if (maxX > 1 && this.globalMinX <= maxX - 1) {
      rightCandidates = [];
      this.queryCandidates(minX - 1, minY, maxX - 1, maxY, rightCandidates);
    }

    if (
      candidateCount === 0 &&
      (!leftCandidates || leftCandidates.length === 0) &&
      (!rightCandidates || rightCandidates.length === 0)
    ) {
      return new ArrayBuffer(0);
    }

    const sqTol = z >= this.maxZoom ? 0 : (this.tolerance / (this.extent * z2)) ** 2;

    const layerWriter = this.layerWriter;
    layerWriter.reset();
    // Layer metadata (matches vt-pbf field ordering): version=2, name, extent.
    layerWriter.writeVarintField(15, 2);
    layerWriter.writeStringField(1, this.layerName);
    layerWriter.writeVarintField(5, this.extent);

    // Per-tile MVT key/value string tables with typed caches (zero template-string allocation).
    const keys: string[] = [];
    const values: (string | number | boolean)[] = [];
    const keyCache = new Map<string, number>();
    const stringValCache = new Map<string, number>();
    const numValCache = new Map<number, number>();
    const boolValIdx: [number, number] = [-1, -1];
    const colKeyIndex = this.batch.columns
      ? new Int32Array(this.batch.columns.names.length).fill(-1)
      : null;

    // Reset only dictionary entries touched by the previous tile (O(touched)).
    const touched = this.touchedDictEntries;
    for (let i = 0; i < touched.length; i += 2) {
      this.dictMvtIndex[touched[i]]![touched[i + 1]] = -1;
    }
    touched.length = 0;

    let encodedFeatures = 0;

    const encodeSet = (indices: Int32Array | number[], count: number, worldOffset: number) => {
      for (let k = 0; k < count; k++) {
        const featIdx = indices[k];
        const mvtType = this.writeFeatureGeometry(
          featIdx,
          z2,
          x,
          y,
          minX + worldOffset,
          maxX + worldOffset,
          minY,
          maxY,
          worldOffset,
          sqTol,
        );
        if (mvtType === 0) continue;

        const fw = this.featureWriter;
        fw.reset();

        // Optional numeric feature ID (matches vt-pbf parsing rules).
        const rawId = this.batch.featureIds?.[featIdx];
        if (rawId !== undefined) {
          const parsedId =
            typeof rawId === "number"
              ? rawId
              : typeof rawId === "string"
                ? Number.parseInt(rawId, 10)
                : NaN;
          if (Number.isSafeInteger(parsedId) && parsedId >= 0) {
            fw.writeVarintField(1, parsedId);
          }
        }

        // Packed tags (field 2).
        this.writeFeatureTags(
          featIdx,
          keys,
          values,
          keyCache,
          stringValCache,
          numValCache,
          boolValIdx,
          colKeyIndex,
        );
        if (this.tagsWriter.pos > 0) {
          fw.writeBytesField(2, this.tagsWriter.buf, this.tagsWriter.pos);
        }

        // Geometry type (field 3) and packed geometry commands (field 4).
        fw.writeVarintField(3, mvtType);
        fw.writeBytesField(4, this.geomWriter.buf, this.geomWriter.pos);

        layerWriter.writeBytesField(2, fw.buf, fw.pos);
        encodedFeatures++;
      }
    };

    encodeSet(candidates, candidateCount, 0);
    if (leftCandidates && leftCandidates.length > 0) {
      encodeSet(leftCandidates, leftCandidates.length, 1);
    }
    if (rightCandidates && rightCandidates.length > 0) {
      encodeSet(rightCandidates, rightCandidates.length, -1);
    }

    if (encodedFeatures === 0) return new ArrayBuffer(0);

    // Write keys (field 3) and values (field 4).
    for (let i = 0; i < keys.length; i++) {
      layerWriter.writeStringField(3, keys[i]);
    }
    const vw = this.valueWriter;
    for (let i = 0; i < values.length; i++) {
      vw.reset();
      const val = values[i];
      const t = typeof val;
      if (t === "string") {
        vw.writeStringField(1, val as string);
      } else if (t === "boolean") {
        vw.writeBoolField(7, val as boolean);
      } else if (t === "number") {
        const num = val as number;
        if (!Number.isSafeInteger(num)) {
          vw.writeDoubleField(3, num);
        } else if (num < 0) {
          vw.writeSVarintField(6, num);
        } else {
          vw.writeVarintField(5, num);
        }
      }
      layerWriter.writeBytesField(4, vw.buf, vw.pos);
    }

    const tw = this.tileWriter;
    tw.reset();
    tw.writeBytesField(3, layerWriter.buf, layerWriter.pos);
    return tw.toArrayBuffer();
  }

  private writeFeatureTags(
    featIdx: number,
    keys: string[],
    values: (string | number | boolean)[],
    keyCache: Map<string, number>,
    stringValCache: Map<string, number>,
    numValCache: Map<number, number>,
    boolValIdx: [number, number],
    colKeyIndex: Int32Array | null,
  ): void {
    const tw = this.tagsWriter;
    tw.reset();

    const cols = this.batch.columns;
    if (cols && colKeyIndex) {
      const { names, columns } = cols;
      for (let c = 0; c < columns.length; c++) {
        const col = columns[c];
        switch (col.kind) {
          case "dict-string": {
            if (!isColumnValueValid(col.nulls, featIdx)) continue;
            const code = col.codes[featIdx];
            let kIdx = colKeyIndex[c];
            if (kIdx === -1) {
              kIdx = keys.length;
              keys.push(names[c]);
              colKeyIndex[c] = kIdx;
            }
            const dictMap = this.dictMvtIndex[c]!;
            let vIdx = dictMap[code];
            if (vIdx === -1) {
              const str = col.dictionary[code];
              const cached = stringValCache.get(str);
              if (cached !== undefined) {
                vIdx = cached;
              } else {
                vIdx = values.length;
                values.push(str);
                stringValCache.set(str, vIdx);
              }
              dictMap[code] = vIdx;
              this.touchedDictEntries.push(c, code);
            }
            tw.writeVarint(kIdx);
            tw.writeVarint(vIdx);
            break;
          }
          case "int32":
          case "float64": {
            if (!isColumnValueValid(col.nulls, featIdx)) continue;
            const num = col.values[featIdx];
            let kIdx = colKeyIndex[c];
            if (kIdx === -1) {
              kIdx = keys.length;
              keys.push(names[c]);
              colKeyIndex[c] = kIdx;
            }
            let vIdx = numValCache.get(num);
            if (vIdx === undefined) {
              vIdx = values.length;
              values.push(num);
              numValCache.set(num, vIdx);
            }
            tw.writeVarint(kIdx);
            tw.writeVarint(vIdx);
            break;
          }
          case "bool": {
            if (!isColumnValueValid(col.nulls, featIdx)) continue;
            const b = col.values[featIdx] !== 0 ? 1 : 0;
            let kIdx = colKeyIndex[c];
            if (kIdx === -1) {
              kIdx = keys.length;
              keys.push(names[c]);
              colKeyIndex[c] = kIdx;
            }
            let vIdx = boolValIdx[b];
            if (vIdx === -1) {
              vIdx = values.length;
              values.push(b === 1);
              boolValIdx[b] = vIdx;
            }
            tw.writeVarint(kIdx);
            tw.writeVarint(vIdx);
            break;
          }
          case "string": {
            const str = col.values[featIdx];
            if (str == null) continue;
            let kIdx = colKeyIndex[c];
            if (kIdx === -1) {
              kIdx = keys.length;
              keys.push(names[c]);
              colKeyIndex[c] = kIdx;
            }
            let vIdx = stringValCache.get(str);
            if (vIdx === undefined) {
              vIdx = values.length;
              values.push(str);
              stringValCache.set(str, vIdx);
            }
            tw.writeVarint(kIdx);
            tw.writeVarint(vIdx);
            break;
          }
          case "json": {
            const raw = col.values[featIdx];
            if (raw == null) continue;
            let kIdx = colKeyIndex[c];
            if (kIdx === -1) {
              kIdx = keys.length;
              keys.push(names[c]);
              colKeyIndex[c] = kIdx;
            }
            let vIdx: number;
            if (typeof raw === "string") {
              const cached = stringValCache.get(raw);
              if (cached !== undefined) vIdx = cached;
              else {
                vIdx = values.length;
                values.push(raw);
                stringValCache.set(raw, vIdx);
              }
            } else if (typeof raw === "number") {
              const cached = numValCache.get(raw);
              if (cached !== undefined) vIdx = cached;
              else {
                vIdx = values.length;
                values.push(raw);
                numValCache.set(raw, vIdx);
              }
            } else if (typeof raw === "boolean") {
              const b = raw ? 1 : 0;
              if (boolValIdx[b] === -1) {
                boolValIdx[b] = values.length;
                values.push(raw);
              }
              vIdx = boolValIdx[b];
            } else {
              const str = stringifyMvtPropertyValue(raw);
              if (str === undefined) continue;
              const cached = stringValCache.get(str);
              if (cached !== undefined) vIdx = cached;
              else {
                vIdx = values.length;
                values.push(str);
                stringValCache.set(str, vIdx);
              }
            }
            tw.writeVarint(kIdx);
            tw.writeVarint(vIdx);
            break;
          }
        }
      }
      return;
    }

    // Legacy row-object properties path.
    const props = this.batch.properties?.[featIdx];
    if (!props) return;
    for (const key in props) {
      const value: unknown = props[key];
      if (value == null) continue;
      let kIdx = keyCache.get(key);
      if (kIdx === undefined) {
        kIdx = keys.length;
        keys.push(key);
        keyCache.set(key, kIdx);
      }
      let vIdx: number;
      if (typeof value === "string") {
        const cached = stringValCache.get(value);
        if (cached !== undefined) vIdx = cached;
        else {
          vIdx = values.length;
          values.push(value);
          stringValCache.set(value, vIdx);
        }
      } else if (typeof value === "number") {
        const cached = numValCache.get(value);
        if (cached !== undefined) vIdx = cached;
        else {
          vIdx = values.length;
          values.push(value);
          numValCache.set(value, vIdx);
        }
      } else if (typeof value === "boolean") {
        const b = value ? 1 : 0;
        if (boolValIdx[b] === -1) {
          boolValIdx[b] = values.length;
          values.push(value);
        }
        vIdx = boolValIdx[b];
      } else {
        const str = stringifyMvtPropertyValue(value);
        if (str === undefined) continue;
        const cached = stringValCache.get(str);
        if (cached !== undefined) vIdx = cached;
        else {
          vIdx = values.length;
          values.push(str);
          stringValCache.set(str, vIdx);
        }
      }
      tw.writeVarint(kIdx);
      tw.writeVarint(vIdx);
    }
  }

  /**
   * Write MVT geometry commands for feature `featIdx` into `this.geomWriter`.
   * Returns MVT geometry type (`1`=POINT, `2`=LINESTRING, `3`=POLYGON), or `0`
   * if the feature clips away completely.
   */
  private writeFeatureGeometry(
    featIdx: number,
    z2: number,
    tx: number,
    ty: number,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number,
    worldOffset: number,
    sqTol: number,
  ): 0 | 1 | 2 | 3 {
    const gw = this.geomWriter;
    gw.reset();

    const { geometryType, geomOffsets, ringOffsets, polygonOffsets } = this.batch;
    const { mercX, mercY, sqDists, extent } = this;

    if (geometryType === "Point") {
      const mx = mercX[featIdx];
      const my = mercY[featIdx];
      if (!Number.isFinite(mx) || !Number.isFinite(my)) return 0;
      if (mx < minX || mx > maxX || my < minY || my > maxY) return 0;
      const px = Math.round(extent * ((mx - worldOffset) * z2 - tx));
      const py = Math.round(extent * (my * z2 - ty));
      gw.writeVarint(mvtCommand(1, 1));
      gw.writeVarint(mvtZigZag(px));
      gw.writeVarint(mvtZigZag(py));
      return 1;
    }

    if (geometryType === "MultiPoint" && geomOffsets) {
      const start = geomOffsets[featIdx];
      const end = geomOffsets[featIdx + 1];
      const pts: number[] = [];
      for (let v = start; v < end; v++) {
        const mx = mercX[v];
        const my = mercY[v];
        if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
        if (mx < minX || mx > maxX || my < minY || my > maxY) continue;
        pts.push(
          Math.round(extent * ((mx - worldOffset) * z2 - tx)),
          Math.round(extent * (my * z2 - ty)),
        );
      }
      if (pts.length === 0) return 0;
      const count = pts.length >> 1;
      gw.writeVarint(mvtCommand(1, count));
      let cx = 0;
      let cy = 0;
      for (let i = 0; i < pts.length; i += 2) {
        const dx = pts[i] - cx;
        const dy = pts[i + 1] - cy;
        gw.writeVarint(mvtZigZag(dx));
        gw.writeVarint(mvtZigZag(dy));
        cx += dx;
        cy += dy;
      }
      return 1;
    }

    if (
      (geometryType === "LineString" && geomOffsets) ||
      (geometryType === "MultiLineString" && geomOffsets && ringOffsets)
    ) {
      let cx = 0;
      let cy = 0;
      let wroteAny = false;

      const emitLineRange = (vStart: number, vEnd: number) => {
        if (vEnd - vStart < 2) return;
        const simplified: number[] = [];
        for (let v = vStart; v < vEnd; v++) {
          if (sqTol > 0 && sqDists && sqDists[v] <= sqTol) continue;
          const mx = mercX[v];
          const my = mercY[v];
          if (Number.isFinite(mx) && Number.isFinite(my)) {
            simplified.push(mx, my);
          }
        }
        if (simplified.length < 4) return;

        const xClipped: number[][] = [];
        clipLineAxis(simplified, 0, minX, maxX, xClipped);
        for (let s = 0; s < xClipped.length; s++) {
          const yClipped: number[][] = [];
          clipLineAxis(xClipped[s], 1, minY, maxY, yClipped);
          for (let j = 0; j < yClipped.length; j++) {
            const seg = yClipped[j];
            // Transform to integer tile coords, skipping consecutive duplicate pixels.
            const tilePts: number[] = [];
            for (let p = 0; p < seg.length; p += 2) {
              const px = Math.round(extent * ((seg[p] - worldOffset) * z2 - tx));
              const py = Math.round(extent * (seg[p + 1] * z2 - ty));
              const n = tilePts.length;
              if (n === 0 || tilePts[n - 2] !== px || tilePts[n - 1] !== py) {
                tilePts.push(px, py);
              }
            }
            const ptCount = tilePts.length >> 1;
            if (ptCount < 2) continue;
            gw.writeVarint(mvtCommand(1, 1));
            let dx = tilePts[0] - cx;
            let dy = tilePts[1] - cy;
            gw.writeVarint(mvtZigZag(dx));
            gw.writeVarint(mvtZigZag(dy));
            cx += dx;
            cy += dy;
            gw.writeVarint(mvtCommand(2, ptCount - 1));
            for (let p = 2; p < tilePts.length; p += 2) {
              dx = tilePts[p] - cx;
              dy = tilePts[p + 1] - cy;
              gw.writeVarint(mvtZigZag(dx));
              gw.writeVarint(mvtZigZag(dy));
              cx += dx;
              cy += dy;
            }
            wroteAny = true;
          }
        }
      };

      if (geometryType === "LineString") {
        emitLineRange(geomOffsets[featIdx], geomOffsets[featIdx + 1]);
      } else {
        const lStart = geomOffsets[featIdx];
        const lEnd = geomOffsets[featIdx + 1];
        for (let l = lStart; l < lEnd; l++) {
          emitLineRange(ringOffsets![l], ringOffsets![l + 1]);
        }
      }
      return wroteAny ? 2 : 0;
    }

    if (
      (geometryType === "Polygon" && geomOffsets && ringOffsets) ||
      (geometryType === "MultiPolygon" && polygonOffsets && geomOffsets && ringOffsets)
    ) {
      let cx = 0;
      let cy = 0;
      let wroteAny = false;

      const emitPolygonRings = (rStart: number, rEnd: number) => {
        for (let r = rStart; r < rEnd; r++) {
          const isOuter = r === rStart;
          const vStart = ringOffsets[r];
          const vEnd = ringOffsets[r + 1];
          if (vEnd - vStart < 3) {
            if (isOuter) return;
            continue;
          }

          const simplified: number[] = [];
          for (let v = vStart; v < vEnd; v++) {
            if (sqTol > 0 && sqDists && sqDists[v] <= sqTol) continue;
            const mx = mercX[v];
            const my = mercY[v];
            if (Number.isFinite(mx) && Number.isFinite(my)) {
              simplified.push(mx, my);
            }
          }
          if (simplified.length < 6) {
            if (isOuter) return;
            continue;
          }

          const xClipped = clipPolygonAxis(simplified, 0, minX, maxX);
          if (xClipped.length < 6) {
            if (isOuter) return;
            continue;
          }
          const xyClipped = clipPolygonAxis(xClipped, 1, minY, maxY);
          if (xyClipped.length < 6) {
            if (isOuter) return;
            continue;
          }

          // Project to integer tile coordinates & deduplicate consecutive vertices.
          const tileRing: number[] = [];
          for (let p = 0; p < xyClipped.length; p += 2) {
            const px = Math.round(extent * ((xyClipped[p] - worldOffset) * z2 - tx));
            const py = Math.round(extent * (xyClipped[p + 1] * z2 - ty));
            const n = tileRing.length;
            if (n === 0 || tileRing[n - 2] !== px || tileRing[n - 1] !== py) {
              tileRing.push(px, py);
            }
          }
          // Strip explicit closing vertex (MVT ClosePath closes automatically).
          if (
            tileRing.length >= 4 &&
            tileRing[0] === tileRing[tileRing.length - 2] &&
            tileRing[1] === tileRing[tileRing.length - 1]
          ) {
            tileRing.length -= 2;
          }
          if (tileRing.length < 6) {
            if (isOuter) return;
            continue;
          }

          const area2 = ringSignedArea2(tileRing);
          if (area2 === 0) {
            if (isOuter) return;
            continue;
          }

          // MVT v2 screen-space winding (Y increases downward):
          // outer ring (r === rStart) must be CW (`area2 > 0`),
          // hole rings must be CCW (`area2 < 0`).
          const isClockwiseInScreen = area2 > 0;
          if (isOuter && !isClockwiseInScreen) {
            reverseRingInPlace(tileRing);
          } else if (!isOuter && isClockwiseInScreen) {
            reverseRingInPlace(tileRing);
          }

          const ptCount = tileRing.length >> 1;
          gw.writeVarint(mvtCommand(1, 1));
          let dx = tileRing[0] - cx;
          let dy = tileRing[1] - cy;
          gw.writeVarint(mvtZigZag(dx));
          gw.writeVarint(mvtZigZag(dy));
          cx += dx;
          cy += dy;
          gw.writeVarint(mvtCommand(2, ptCount - 1));
          for (let p = 2; p < tileRing.length; p += 2) {
            dx = tileRing[p] - cx;
            dy = tileRing[p + 1] - cy;
            gw.writeVarint(mvtZigZag(dx));
            gw.writeVarint(mvtZigZag(dy));
            cx += dx;
            cy += dy;
          }
          gw.writeVarint(mvtCommand(7, 1));
          wroteAny = true;
        }
      };

      if (geometryType === "Polygon") {
        emitPolygonRings(geomOffsets[featIdx], geomOffsets[featIdx + 1]);
      } else {
        const pStart = polygonOffsets![featIdx];
        const pEnd = polygonOffsets![featIdx + 1];
        for (let p = pStart; p < pEnd; p++) {
          emitPolygonRings(geomOffsets[p], geomOffsets[p + 1]);
        }
      }
      return wroteAny ? 3 : 0;
    }

    return 0;
  }

  /**
   * Fallback `TileIndex.getTile` for callers expecting a `GeoJSONVTTile`.
   * Prefer calling {@link encodeTile} directly for zero-allocation MVT output.
   */
  getTile(_z: number, _x: number, _y: number): GeoJSONVTTile | null {
    return null;
  }
}
