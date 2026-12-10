/**
 * Zero-dependency static spatial indexes for client-side vector joins,
 * summarize-within, and spatial statistics.
 *
 * - {@link StaticRTree}: packed 2D Sort-Tile-Recursive (STR) static R-tree
 *   backed by flat typed arrays for fast inclusive bbox overlap queries.
 * - {@link UnitSphereKdTree}: 3D unit-sphere KD-tree for exact geodesic
 *   radius and k-nearest-neighbor candidate search without pole or
 *   antimeridian distortion.
 */

const DEG_TO_RAD = Math.PI / 180;

// ---------------------------------------------------------------------------
// 2D Packed Static STR R-Tree
// ---------------------------------------------------------------------------

/**
 * Packed 2D static R-tree built bottom-up via Sort-Tile-Recursive (STR)
 * partitioning. Supports inclusive bounding-box overlap queries matching
 * `bboxesOverlap`.
 */
export class StaticRTree {
  readonly numItems: number;
  readonly nodeSize: number;

  private readonly itemMinX: Float64Array;
  private readonly itemMinY: Float64Array;
  private readonly itemMaxX: Float64Array;
  private readonly itemMaxY: Float64Array;
  private readonly itemIds: Float64Array;
  private count = 0;
  private finished = false;

  // Packed tree nodes stored level-by-level (leaves first, root last).
  private nodeMinX: Float64Array = new Float64Array(0);
  private nodeMinY: Float64Array = new Float64Array(0);
  private nodeMaxX: Float64Array = new Float64Array(0);
  private nodeMaxY: Float64Array = new Float64Array(0);
  // For each node: inclusive start and exclusive end in either the item arrays
  // (leaf level) or the node arrays (internal levels).
  private nodeStart: Int32Array = new Int32Array(0);
  private nodeEnd: Int32Array = new Int32Array(0);
  private leafNodeCount = 0;
  private rootNode = -1;

  // Reordered leaf-level item arrays after STR packing.
  private leafMinX: Float64Array = new Float64Array(0);
  private leafMinY: Float64Array = new Float64Array(0);
  private leafMaxX: Float64Array = new Float64Array(0);
  private leafMaxY: Float64Array = new Float64Array(0);
  private leafIds: Float64Array = new Float64Array(0);

  constructor(numItems: number, nodeSize = 16) {
    if (!Number.isFinite(numItems) || numItems < 0) {
      throw new RangeError(
        `StaticRTree numItems must be a non-negative finite number, got ${numItems}.`
      );
    }
    this.numItems = Math.trunc(numItems);
    this.nodeSize = Number.isFinite(nodeSize)
      ? Math.max(2, Math.trunc(nodeSize))
      : 16;
    this.itemMinX = new Float64Array(this.numItems);
    this.itemMinY = new Float64Array(this.numItems);
    this.itemMaxX = new Float64Array(this.numItems);
    this.itemMaxY = new Float64Array(this.numItems);
    this.itemIds = new Float64Array(this.numItems);
  }

  /**
   * Add a bounding box associated with `id` (defaults to insertion order).
   * Must be called before {@link finish}.
   */
  add(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    id = this.count
  ): number {
    if (this.finished) {
      throw new Error("Cannot add items to StaticRTree after finish().");
    }
    if (this.count >= this.numItems) {
      throw new Error("StaticRTree capacity exceeded.");
    }
    const idx = this.count;
    this.itemMinX[idx] = minX;
    this.itemMinY[idx] = minY;
    this.itemMaxX[idx] = maxX;
    this.itemMaxY[idx] = maxY;
    this.itemIds[idx] = id;
    this.count += 1;
    return idx;
  }

  /** Pack all added bounding boxes into the static STR-tree. */
  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const n = this.count;
    if (n === 0) {
      this.rootNode = -1;
      return;
    }

    const M = this.nodeSize;
    const order = new Int32Array(n);
    const centerX = new Float64Array(n);
    const centerY = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      order[i] = i;
      centerX[i] = (this.itemMinX[i] + this.itemMaxX[i]) * 0.5;
      centerY[i] = (this.itemMinY[i] + this.itemMaxY[i]) * 0.5;
    }

    // STR packing: sort by center X, partition into ceil(sqrt(leafCount)) vertical
    // slices, then sort each slice by center Y.
    const leafCount = Math.ceil(n / M);
    if (leafCount > 1) {
      sortIndexRange(order, 0, n, centerX);
      const sliceCount = Math.ceil(Math.sqrt(leafCount));
      const sliceSize = sliceCount * M;
      for (let start = 0; start < n; start += sliceSize) {
        const end = Math.min(n, start + sliceSize);
        sortIndexRange(order, start, end, centerY);
      }
    }

    this.leafMinX = new Float64Array(n);
    this.leafMinY = new Float64Array(n);
    this.leafMaxX = new Float64Array(n);
    this.leafMaxY = new Float64Array(n);
    this.leafIds = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      const src = order[i];
      this.leafMinX[i] = this.itemMinX[src];
      this.leafMinY[i] = this.itemMinY[src];
      this.leafMaxX[i] = this.itemMaxX[src];
      this.leafMaxY[i] = this.itemMaxY[src];
      this.leafIds[i] = this.itemIds[src];
    }

    // Precompute total node count across all levels.
    let totalNodes = leafCount;
    let levelCount = leafCount;
    while (levelCount > 1) {
      levelCount = Math.ceil(levelCount / M);
      totalNodes += levelCount;
    }

    this.nodeMinX = new Float64Array(totalNodes);
    this.nodeMinY = new Float64Array(totalNodes);
    this.nodeMaxX = new Float64Array(totalNodes);
    this.nodeMaxY = new Float64Array(totalNodes);
    this.nodeStart = new Int32Array(totalNodes);
    this.nodeEnd = new Int32Array(totalNodes);
    this.leafNodeCount = leafCount;

    // Build leaf nodes.
    let nodeIdx = 0;
    for (let start = 0; start < n; start += M) {
      const end = Math.min(n, start + M);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = start; i < end; i += 1) {
        if (this.leafMinX[i] < minX) minX = this.leafMinX[i];
        if (this.leafMinY[i] < minY) minY = this.leafMinY[i];
        if (this.leafMaxX[i] > maxX) maxX = this.leafMaxX[i];
        if (this.leafMaxY[i] > maxY) maxY = this.leafMaxY[i];
      }
      this.nodeMinX[nodeIdx] = minX;
      this.nodeMinY[nodeIdx] = minY;
      this.nodeMaxX[nodeIdx] = maxX;
      this.nodeMaxY[nodeIdx] = maxY;
      this.nodeStart[nodeIdx] = start;
      this.nodeEnd[nodeIdx] = end;
      nodeIdx += 1;
    }

    // Build internal levels bottom-up until a single root node remains.
    let prevStart = 0;
    let prevEnd = leafCount;
    while (prevEnd - prevStart > 1) {
      const nextLevelStart = nodeIdx;
      for (let start = prevStart; start < prevEnd; start += M) {
        const end = Math.min(prevEnd, start + M);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (let i = start; i < end; i += 1) {
          if (this.nodeMinX[i] < minX) minX = this.nodeMinX[i];
          if (this.nodeMinY[i] < minY) minY = this.nodeMinY[i];
          if (this.nodeMaxX[i] > maxX) maxX = this.nodeMaxX[i];
          if (this.nodeMaxY[i] > maxY) maxY = this.nodeMaxY[i];
        }
        this.nodeMinX[nodeIdx] = minX;
        this.nodeMinY[nodeIdx] = minY;
        this.nodeMaxX[nodeIdx] = maxX;
        this.nodeMaxY[nodeIdx] = maxY;
        this.nodeStart[nodeIdx] = start;
        this.nodeEnd[nodeIdx] = end;
        nodeIdx += 1;
      }
      prevStart = nextLevelStart;
      prevEnd = nodeIdx;
    }

    this.rootNode = nodeIdx - 1;
  }

  /**
   * Return the IDs of all indexed items whose bounding boxes overlap
   * `[minX, minY, maxX, maxY]` (inclusive of shared edges and corners).
   * Pass `sortIds = true` to return results in ascending ID order.
   */
  search(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    sortIds = false
  ): number[] {
    if (!this.finished) this.finish();
    const results: number[] = [];
    if (this.rootNode < 0) return results;

    const stack: number[] = [this.rootNode];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (
        maxX < this.nodeMinX[node] ||
        minX > this.nodeMaxX[node] ||
        maxY < this.nodeMinY[node] ||
        minY > this.nodeMaxY[node]
      ) {
        continue;
      }
      const start = this.nodeStart[node];
      const end = this.nodeEnd[node];
      if (node < this.leafNodeCount) {
        for (let i = start; i < end; i += 1) {
          if (
            maxX >= this.leafMinX[i] &&
            minX <= this.leafMaxX[i] &&
            maxY >= this.leafMinY[i] &&
            minY <= this.leafMaxY[i]
          ) {
            results.push(this.leafIds[i]);
          }
        }
      } else {
        for (let child = start; child < end; child += 1) {
          if (
            maxX >= this.nodeMinX[child] &&
            minX <= this.nodeMaxX[child] &&
            maxY >= this.nodeMinY[child] &&
            minY <= this.nodeMaxY[child]
          ) {
            stack.push(child);
          }
        }
      }
    }

    if (sortIds && results.length > 1) {
      results.sort((a, b) => a - b);
    }
    return results;
  }
}

/** In-place introsort of `order[start..end)` keyed by `values[order[i]]`. */
function sortIndexRange(
  order: Int32Array,
  start: number,
  end: number,
  values: Float64Array
): void {
  const len = end - start;
  if (len <= 1) return;
  const maxDepth = Math.max(1, 2 * Math.floor(Math.log2(len)));
  // Stack holds triples: (left, right, remainingDepth).
  const stack: number[] = [start, end - 1, maxDepth];
  while (stack.length > 0) {
    const depth = stack.pop()!;
    const right = stack.pop()!;
    const left = stack.pop()!;
    if (right - left <= 16) {
      for (let i = left + 1; i <= right; i += 1) {
        const key = order[i];
        const keyVal = values[key];
        let j = i - 1;
        while (j >= left && values[order[j]] > keyVal) {
          order[j + 1] = order[j];
          j -= 1;
        }
        order[j + 1] = key;
      }
      continue;
    }
    if (depth <= 0) {
      heapSortRange(order, left, right, values);
      continue;
    }

    const mid = (left + right) >> 1;
    const pivotVal = medianOfThree(
      values[order[left]],
      values[order[mid]],
      values[order[right]]
    );
    let i = left;
    let j = right;
    while (i <= j) {
      while (values[order[i]] < pivotVal) i += 1;
      while (values[order[j]] > pivotVal) j -= 1;
      if (i <= j) {
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    const nextDepth = depth - 1;
    const leftSize = j - left;
    const rightSize = right - i;
    // Push the larger partition first so stack depth stays O(log n).
    if (leftSize > rightSize) {
      if (left < j) stack.push(left, j, nextDepth);
      if (i < right) stack.push(i, right, nextDepth);
    } else {
      if (i < right) stack.push(i, right, nextDepth);
      if (left < j) stack.push(left, j, nextDepth);
    }
  }
}

/** In-place heapsort fallback for `order[left..right]` (inclusive). */
function heapSortRange(
  order: Int32Array,
  left: number,
  right: number,
  values: Float64Array
): void {
  const len = right - left + 1;
  const siftDown = (root: number, heapLen: number): void => {
    let r = root;
    while (true) {
      const child = (r << 1) + 1;
      if (child >= heapLen) break;
      let swap = r;
      if (values[order[left + swap]] < values[order[left + child]]) {
        swap = child;
      }
      if (
        child + 1 < heapLen &&
        values[order[left + swap]] < values[order[left + child + 1]]
      ) {
        swap = child + 1;
      }
      if (swap === r) break;
      const tmp = order[left + r];
      order[left + r] = order[left + swap];
      order[left + swap] = tmp;
      r = swap;
    }
  };
  for (let i = (len >> 1) - 1; i >= 0; i -= 1) {
    siftDown(i, len);
  }
  for (let end = len - 1; end > 0; end -= 1) {
    const tmp = order[left];
    order[left] = order[left + end];
    order[left + end] = tmp;
    siftDown(0, end);
  }
}

function medianOfThree(a: number, b: number, c: number): number {
  if (a < b) {
    if (b < c) return b;
    return a < c ? c : a;
  }
  if (a < c) return a;
  return b < c ? c : b;
}

// ---------------------------------------------------------------------------
// 3D Unit-Sphere KD-Tree for Exact Geodesic Point Queries
// ---------------------------------------------------------------------------

/** Convert a central angle (radians) to squared 3D chord distance on the unit sphere. */
export function centralAngleToChordSq(angleRad: number): number {
  if (angleRad <= 0) return 0;
  if (angleRad >= Math.PI) return 4;
  const s = 2 * Math.sin(angleRad * 0.5);
  return s * s;
}

/** Convert squared 3D chord distance on the unit sphere to central angle (radians). */
export function chordSqToCentralAngle(chordSq: number): number {
  if (chordSq <= 0) return 0;
  if (chordSq >= 4) return Math.PI;
  return 2 * Math.asin(Math.min(1, Math.sqrt(chordSq) * 0.5));
}

interface KdNode {
  axis: number; // 0=x, 1=y, 2=z, -1=leaf
  split: number;
  start: number;
  end: number;
  left: number;
  right: number;
}

/**
 * Static 3D KD-tree over points embedded on the unit sphere `S^2`.
 *
 * Embedding lon/lat points as `(cos(lat) cos(lon), cos(lat) sin(lon), sin(lat))`
 * eliminates pole and antimeridian discontinuities and turns central-angle
 * bounds into exact 3D Euclidean chord-distance bounds (`c = 2 sin(angle / 2)`).
 */
export class UnitSphereKdTree {
  readonly size: number;
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;
  private readonly zs: Float64Array;
  private readonly order: Int32Array;
  private readonly nodes: KdNode[] = [];
  private readonly leafSize: number;

  constructor(coords: readonly [number, number][], leafSize = 16) {
    this.size = coords.length;
    this.leafSize = Number.isFinite(leafSize)
      ? Math.max(4, Math.trunc(leafSize))
      : 16;
    this.xs = new Float64Array(this.size);
    this.ys = new Float64Array(this.size);
    this.zs = new Float64Array(this.size);
    this.order = new Int32Array(this.size);

    for (let i = 0; i < this.size; i += 1) {
      const lon = coords[i][0] * DEG_TO_RAD;
      const lat = coords[i][1] * DEG_TO_RAD;
      const cosLat = Math.cos(lat);
      this.xs[i] = cosLat * Math.cos(lon);
      this.ys[i] = cosLat * Math.sin(lon);
      this.zs[i] = Math.sin(lat);
      this.order[i] = i;
    }

    if (this.size > 0) {
      this.buildNode(0, this.size);
    }
  }

  private buildNode(start: number, end: number): number {
    const nodeIndex = this.nodes.length;
    if (end - start <= this.leafSize) {
      this.nodes.push({ axis: -1, split: 0, start, end, left: -1, right: -1 });
      return nodeIndex;
    }

    // Split along the axis with greatest coordinate spread so clustered regional
    // datasets stay balanced even when points lie near a local tangent plane.
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = start; i < end; i += 1) {
      const idx = this.order[i];
      const x = this.xs[idx];
      const y = this.ys[idx];
      const z = this.zs[idx];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const spanZ = maxZ - minZ;
    const axis = spanX >= spanY && spanX >= spanZ ? 0 : spanY >= spanZ ? 1 : 2;
    const axisValues = axis === 0 ? this.xs : axis === 1 ? this.ys : this.zs;

    const mid = (start + end) >> 1;
    nthElement(this.order, start, mid, end - 1, axisValues);
    const split = axisValues[this.order[mid]];

    const node: KdNode = { axis, split, start, end, left: -1, right: -1 };
    this.nodes.push(node);
    node.left = this.buildNode(start, mid);
    node.right = this.buildNode(mid, end);
    return nodeIndex;
  }

  /**
   * Return all point indices (excluding `excludeIndex`) whose squared 3D chord
   * distance to point `queryIndex` is `<= maxChordSq`.
   */
  withinChordSq(
    queryIndex: number,
    maxChordSq: number,
    excludeIndex = queryIndex
  ): number[] {
    const results: number[] = [];
    if (this.nodes.length === 0 || maxChordSq < 0) return results;
    const qx = this.xs[queryIndex];
    const qy = this.ys[queryIndex];
    const qz = this.zs[queryIndex];

    const stack: number[] = [0];
    while (stack.length > 0) {
      const node = this.nodes[stack.pop()!];
      if (node.axis === -1) {
        for (let i = node.start; i < node.end; i += 1) {
          const idx = this.order[i];
          if (idx === excludeIndex) continue;
          const dx = this.xs[idx] - qx;
          const dy = this.ys[idx] - qy;
          const dz = this.zs[idx] - qz;
          if (dx * dx + dy * dy + dz * dz <= maxChordSq) {
            results.push(idx);
          }
        }
        continue;
      }
      const qCoord = node.axis === 0 ? qx : node.axis === 1 ? qy : qz;
      const diff = qCoord - node.split;
      const diffSq = diff * diff;
      if (diff <= 0) {
        if (diffSq <= maxChordSq) stack.push(node.right);
        stack.push(node.left);
      } else {
        if (diffSq <= maxChordSq) stack.push(node.left);
        stack.push(node.right);
      }
    }
    return results;
  }

  /**
   * Return the squared 3D chord distance to the `k`-th nearest distinct point
   * from `queryIndex` (excluding `excludeIndex`), or `Infinity` if fewer than
   * `k` distinct points exist.
   */
  kthNearestChordSq(
    queryIndex: number,
    k: number,
    excludeIndex = queryIndex
  ): number {
    if (this.nodes.length === 0 || k <= 0) return Infinity;
    const qx = this.xs[queryIndex];
    const qy = this.ys[queryIndex];
    const qz = this.zs[queryIndex];

    // Fast path for k === 1 (used by meanNearestNeighborDistance).
    if (k === 1) {
      let bestSq = Infinity;
      const visit1 = (nodeIdx: number): void => {
        const node = this.nodes[nodeIdx];
        if (node.axis === -1) {
          for (let i = node.start; i < node.end; i += 1) {
            const idx = this.order[i];
            if (idx === excludeIndex) continue;
            const dx = this.xs[idx] - qx;
            const dy = this.ys[idx] - qy;
            const dz = this.zs[idx] - qz;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < bestSq) bestSq = d2;
          }
          return;
        }
        const qCoord = node.axis === 0 ? qx : node.axis === 1 ? qy : qz;
        const diff = qCoord - node.split;
        const near = diff <= 0 ? node.left : node.right;
        const far = diff <= 0 ? node.right : node.left;
        visit1(near);
        if (diff * diff <= bestSq) {
          visit1(far);
        }
      };
      visit1(0);
      return bestSq;
    }

    // Binary max-heap of the k smallest squared chord distances seen so far.
    const heap = new Float64Array(k);
    let heapSize = 0;

    const pushHeap = (val: number): void => {
      if (heapSize < k) {
        let pos = heapSize;
        heapSize += 1;
        heap[pos] = val;
        while (pos > 0) {
          const parent = (pos - 1) >> 1;
          if (heap[parent] >= heap[pos]) break;
          const tmp = heap[parent];
          heap[parent] = heap[pos];
          heap[pos] = tmp;
          pos = parent;
        }
      } else if (val < heap[0]) {
        heap[0] = val;
        let pos = 0;
        while (true) {
          const left = (pos << 1) + 1;
          const right = left + 1;
          let largest = pos;
          if (left < k && heap[left] > heap[largest]) largest = left;
          if (right < k && heap[right] > heap[largest]) largest = right;
          if (largest === pos) break;
          const tmp = heap[pos];
          heap[pos] = heap[largest];
          heap[largest] = tmp;
          pos = largest;
        }
      }
    };

    const visit = (nodeIdx: number): void => {
      const node = this.nodes[nodeIdx];
      if (node.axis === -1) {
        for (let i = node.start; i < node.end; i += 1) {
          const idx = this.order[i];
          if (idx === excludeIndex) continue;
          const dx = this.xs[idx] - qx;
          const dy = this.ys[idx] - qy;
          const dz = this.zs[idx] - qz;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (heapSize < k || d2 < heap[0]) {
            pushHeap(d2);
          }
        }
        return;
      }
      const qCoord = node.axis === 0 ? qx : node.axis === 1 ? qy : qz;
      const diff = qCoord - node.split;
      const near = diff <= 0 ? node.left : node.right;
      const far = diff <= 0 ? node.right : node.left;
      visit(near);
      if (heapSize < k || diff * diff <= heap[0]) {
        visit(far);
      }
    };

    visit(0);
    return heapSize === k ? heap[0] : Infinity;
  }
}

/** Floyd-Rivest / Hoare quickselect placing the `k`-th smallest index in `order[k]`. */
function nthElement(
  order: Int32Array,
  left: number,
  k: number,
  right: number,
  values: Float64Array
): void {
  let l = left;
  let r = right;
  while (l < r) {
    const mid = (l + r) >> 1;
    const pivot = medianOfThree(
      values[order[l]],
      values[order[mid]],
      values[order[r]]
    );
    let i = l;
    let j = r;
    while (i <= j) {
      while (values[order[i]] < pivot) i += 1;
      while (values[order[j]] > pivot) j -= 1;
      if (i <= j) {
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (k <= j) r = j;
    else if (k >= i) l = i;
    else break;
  }
}
