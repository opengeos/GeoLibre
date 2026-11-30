import { getVectorColorRamp } from "@geolibre/core";
import type { CesiumWidget, PointPrimitive, PointPrimitiveCollection } from "@cesium/engine";
import {
  POINT_CLOUD_PIXEL_SIZE,
  classificationColor,
  pointCloudColor,
  type DecodedPointCloud,
  type PointCloudClassStyleMap,
  type PointCloudColorScheme,
  type PointCloudOctree,
} from "./cesium-point-cloud";

// View-dependent streaming of an octree point cloud on the globe (issue #2261).
//
// A one-shot preview samples the whole cloud from the top of its octree, which
// is fine for a city block but leaves a county-scale dataset (USGS 3DEP EPT
// runs to tens of billions of points) nearly empty once zoomed in. The
// streamer instead keeps the octree nodes that intersect the camera's view, at
// a depth whose point spacing matches the screen, and refreshes the selection
// whenever the camera settles. The root node always stays, so the cloud's
// outline is visible from any distance; finer nodes come and go with the view.
//
// Decoded nodes are cached (bounded by point count), so panning back and forth
// does not refetch, and primitives are added and removed per node rather than
// rebuilding the whole collection.

type CesiumNs = typeof import("@cesium/engine");

/** A contiguous range of points in a snapshot belonging to one source node (or `"file"`). */
export interface PointCloudNodeRange {
  key: string;
  offset: number;
  start: number;
  count: number;
}

/** Snapshot of a decoded or streamed Cesium point cloud for annotation and export. */
export interface PointCloudAnnotationSnapshot {
  id: string;
  name: string;
  /** Source URL when loaded from HTTP(S), used as persistence key. */
  source?: string;
  pointCount: number;
  /** `[lng0, lat0, 0]` origin for `LNGLAT_OFFSETS` in {@link positions}. */
  coordinateOrigin: [number, number, number];
  /** `[dLng, dLat, z, ...]` offsets from {@link coordinateOrigin}; `z` is true metres. */
  positions: Float32Array;
  /** Mutable ASPRS classification codes (0–255), one per point. */
  classifications: Uint8Array;
  /** Optional RGBA (4 bytes/point) colour array when the source carries RGB. */
  colors?: Uint8Array;
  /** Whether the source carries RGB colours. */
  hasRGB?: boolean;
  /** Contiguous point ranges per octree node (or `"file"` for plain LAS/LAZ). */
  nodeRanges: PointCloudNodeRange[];
  /**
   * Original 0-based point index within each point's source node (or file)
   * before noise or non-finite points were filtered out during decoding.
   */
  sourceOffsets?: Uint32Array;
  zMin: number;
  zMax: number;
  wkt?: string;
  /** Metres per source vertical unit applied during decoding, when known. */
  verticalScale?: number;
  /** `[x, y, z, ...]` ECEF coordinates per point. */
  ecefPositions: Float64Array;
  /** Propagates edits in {@link classifications} back to cached nodes and live primitives. */
  applyClassifications: (customStyles?: PointCloudClassStyleMap) => void;
}

/** The octree a streamer reads: an opened COPC archive or EPT dataset. */
export type OctreeSource = Pick<
  PointCloudOctree,
  "cube" | "span" | "project" | "counts" | "loadSubtree" | "loadNode"
> &
  Partial<Pick<PointCloudOctree, "wkt" | "verticalScale">>;

/** Points expected in view the streamer aims for. */
export const STREAM_VIEW_BUDGET = 600_000;

/** Points held as primitives at once, in view or not (each is a JS object). */
export const STREAM_MAX_SHOWN_POINTS = 1_500_000;

/** Decoded points kept for nodes no longer shown, so a pan back is free. */
const STREAM_CACHE_POINTS = 3_000_000;

/** Screen pixels a node's point spacing may cover before its children are wanted. */
const SPACING_PIXELS = 2;

/** Nodes fetched at once. */
const STREAM_CONCURRENCY = 4;

/** Camera settle time before a refresh, so a fling does not fetch every frame. */
const REFRESH_DELAY_MS = 250;

/** Subtree files read per refresh pass before the selection is recomputed. */
const MAX_SUBTREE_ROUNDS = 6;

const ROOT = "0-0-0-0";

/** `[minX, minY, maxX, maxY]` in the source CRS. */
export type SourceBox = [number, number, number, number];

/** What the camera sees, in source CRS terms. */
export interface StreamView {
  /** The view's footprint in the source CRS, or null when it cannot be computed. */
  box: SourceBox | null;
  /** Ground size of one screen pixel at the centre of view, in source units. */
  unitsPerPixel: number;
  /**
   * The camera's position in the source CRS (height in source units) and the
   * angle one pixel subtends, when known. A node's needed detail then follows
   * its own distance from the camera, so a tilted view loads the ground
   * underfoot finer than the horizon.
   */
  camera?: { x: number; y: number; height: number; pixelAngle: number };
}

/** Ground size of one pixel at a node, in source units. */
function nodeUnitsPerPixel(view: StreamView, box: SourceBox): number {
  const camera = view.camera;
  if (!camera) return view.unitsPerPixel;
  const dx = Math.max(box[0] - camera.x, 0, camera.x - box[2]);
  const dy = Math.max(box[1] - camera.y, 0, camera.y - box[3]);
  const distance = Math.hypot(dx, dy, camera.height);
  return distance * camera.pixelAngle;
}

/** Lets the browser paint and handle input between long synchronous steps. */
function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A node's XY footprint in the source CRS, from the octree cube and its key. */
export function nodeBox(cube: OctreeSource["cube"], key: string): SourceBox {
  const [depth, x, y] = key.split("-").map(Number);
  const size = 2 ** depth;
  const width = (cube[3] - cube[0]) / size;
  const height = (cube[4] - cube[1]) / size;
  const minX = cube[0] + x * width;
  const minY = cube[1] + y * height;
  return [minX, minY, minX + width, minY + height];
}

/** The eight children of an octree key. */
function children(key: string): string[] {
  const [d, x, y, z] = key.split("-").map(Number);
  const out: string[] = [];
  for (let dx = 0; dx < 2; dx++)
    for (let dy = 0; dy < 2; dy++)
      for (let dz = 0; dz < 2; dz++) out.push(`${d + 1}-${2 * x + dx}-${2 * y + dy}-${2 * z + dz}`);
  return out;
}

/** Fraction of `a` covered by `b`, 0 when they do not intersect. */
function overlap(a: SourceBox, b: SourceBox): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const area = (a[2] - a[0]) * (a[3] - a[1]);
  return area > 0 ? (w * h) / area : 0;
}

/** The result of {@link selectOctreeNodes}. */
export interface OctreeSelection {
  /** Nodes to show, coarsest first. */
  keys: string[];
  /** Subtrees the walk reached whose counts are not read yet. */
  pendingSubtrees: string[];
}

/**
 * Choose the octree nodes to show for a view: breadth-first from the root,
 * keeping nodes that intersect the view and descending while a node's point
 * spacing is coarser than the screen resolution, until the in-view point
 * estimate (each node's count scaled by the share of it in view) reaches the
 * budget or the shown total reaches its cap. The root is always kept, so the
 * whole cloud has an outline; with no view only the root is chosen.
 *
 * @param source - The octree (cube, span, known counts).
 * @param view - The view in source CRS terms.
 * @param budget - In-view points to aim for.
 * @param maxShown - Total points (whole nodes) to hold at most.
 * @returns The chosen keys and the subtrees still to read.
 */
export function selectOctreeNodes(
  source: Pick<OctreeSource, "cube" | "span" | "counts">,
  view: StreamView,
  budget = STREAM_VIEW_BUDGET,
  maxShown = STREAM_MAX_SHOWN_POINTS,
): OctreeSelection {
  const keys: string[] = [];
  const pendingSubtrees: string[] = [];
  const cubeWidth = source.cube[3] - source.cube[0];
  // How coarse a node looks on screen: its point spacing over the ground size
  // of a pixel there, in units of SPACING_PIXELS. Above 1 it wants refining.
  const error = (key: string, box: SourceBox) => {
    const depth = Number(key.split("-")[0]);
    const spacing = cubeWidth / 2 ** depth / source.span;
    return spacing / (nodeUnitsPerPixel(view, box) * SPACING_PIXELS);
  };
  let inView = 0;
  let shown = 0;
  // Most-needed first: the coarsest-looking node is refined next, so a
  // tilted view spends the budget on the ground near the camera before the
  // horizon. A node is only queued once its parent has been visited, so
  // parents still precede their children in the result.
  const queue: { key: string; error: number }[] = [{ key: ROOT, error: Number.POSITIVE_INFINITY }];
  while (queue.length) {
    let best = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].error > queue[best].error) best = i;
    const { key } = queue.splice(best, 1)[0];
    const count = source.counts.get(key);
    if (count === undefined) continue;
    const isRoot = key === ROOT;
    const box = nodeBox(source.cube, key);
    const share = view.box ? overlap(box, view.box) : isRoot ? 1 : 0;
    // Out of view first: an unread subtree off screen must not cost a
    // hierarchy download, nor one of the refresh's subtree rounds.
    if (!isRoot && share === 0) continue;
    if (count === -1) {
      pendingSubtrees.push(key);
      continue;
    }
    if (count > 0) {
      const estimate = count * share;
      if (!isRoot && (inView + estimate > budget || shown + count > maxShown)) continue;
      keys.push(key);
      inView += estimate;
      shown += count;
    }
    if (!view.box || error(key, box) <= 1) continue;
    for (const child of children(key)) {
      const childBox = nodeBox(source.cube, child);
      // Out-of-view children never enter the queue, which keeps its linear
      // scan short on a deep, dense tree.
      if (overlap(childBox, view.box) === 0) continue;
      queue.push({ key: child, error: error(child, childBox) });
    }
  }
  return { keys, pendingSubtrees };
}

/** Options for a {@link PointCloudStreamer}. */
export interface PointCloudStreamerOptions {
  /** The layer's current effective opacity, read when points are created. */
  opacity: () => number;
  /** Metres added to every point's height. */
  altitudeOffset?: number;
  /** Layer identifier for annotation snapshots. */
  id?: string;
  /** Human-readable layer name for annotation snapshots. */
  name?: string;
  /** Source URL for annotation snapshots. */
  source?: string;
  /** Fallback CRS WKT when the octree source omits one. */
  wkt?: string;
  /** Reports a load failure (the first node that fails, or the root). */
  onError?: (message: string) => void;
  /** Called after a node's points join the collection (its ground height may have changed). */
  onNodeShown?: () => void;
  /** Called whenever shown nodes change (a node is shown or hidden). */
  onChange?: () => void;
}

/**
 * Streams an octree point cloud into one `PointPrimitiveCollection`, keeping
 * the nodes the camera needs. Call {@link start} once, {@link destroy} when the
 * layer goes.
 */
export class PointCloudStreamer {
  readonly collection: PointPrimitiveCollection;
  private readonly shown = new Map<string, PointPrimitive[]>();
  private readonly cache = new Map<string, DecodedPointCloud>();
  private cachedPoints = 0;
  private readonly inflight = new Map<string, Promise<DecodedPointCloud>>();
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly abort = new AbortController();
  private removeListener: (() => void) | null = null;
  private zRange: { zMin: number; zMax: number } | null = null;
  /**
   * The ground height {@link baseHeight} reports: the root's low percentile,
   * else the first non-empty node's. An empty node (all noise) has no heights,
   * so it never sets this.
   */
  private groundZ: number | undefined;
  /** Whether {@link zRange} came from the root rather than a fallback node. */
  private rootRange = false;
  private readonly ramp = getVectorColorRamp("viridis").colors;
  private destroyed = false;
  /** The nodes the newest refresh selected, which {@link trim} keeps. */
  private latest = new Set<string>();
  private paused = false;
  private pendingRefreshWhilePaused = false;
  private activeRefreshes = 0;
  private pendingChangeNotification = false;
  private colorScheme: PointCloudColorScheme = "default";
  private customStyles?: PointCloudClassStyleMap;
  private readonly changeListeners = new Set<() => void>();
  private snapshotCache: PointCloudAnnotationSnapshot | null = null;

  constructor(
    private readonly Cesium: CesiumNs,
    private readonly viewer: CesiumWidget,
    private readonly source: OctreeSource,
    private readonly options: PointCloudStreamerOptions,
  ) {
    this.collection = new Cesium.PointPrimitiveCollection();
  }

  /** Loads the first selection and starts following the camera. */
  async start(): Promise<void> {
    const camera = this.viewer.camera as unknown as {
      moveEnd?: {
        addEventListener(fn: () => void): unknown;
        removeEventListener(fn: () => void): unknown;
      };
    };
    const onMoveEnd = () => this.schedule();
    camera.moveEnd?.addEventListener(onMoveEnd);
    this.removeListener = () => camera.moveEnd?.removeEventListener(onMoveEnd);
    await this.refresh();
  }

  /**
   * The cloud's ground height in metres as decoded (the root node's low
   * percentile, else the first non-empty node's), or undefined before one.
   */
  get baseHeight(): number | undefined {
    return this.groundZ;
  }

  /** Points currently held as primitives. */
  get pointCount(): number {
    return this.collection.length;
  }

  /** Keys of the nodes currently shown (for tests and diagnostics). */
  get shownKeys(): string[] {
    return [...this.shown.keys()];
  }

  /** Whether view-dependent node loading/eviction is currently paused. */
  get isPaused(): boolean {
    return this.paused;
  }

  /** Whether any refresh or node decode is currently in flight. */
  get isLoading(): boolean {
    return this.activeRefreshes > 0 || this.inflight.size > 0;
  }

  /** The source CRS WKT, when known. */
  get wkt(): string | undefined {
    return this.source.wkt ?? this.options.wkt;
  }

  /** Metres per source vertical unit applied during decoding, when known. */
  get verticalScale(): number | undefined {
    return this.source.verticalScale ?? this.source.project.verticalScale;
  }

  /** Pause streaming so loaded nodes stay resident and buffer indices stay stable. */
  pause(): void {
    this.paused = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.pendingRefreshWhilePaused = true;
    }
  }

  /** Resume streaming after {@link pause}, scheduling a refresh if the camera moved. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.pendingRefreshWhilePaused && !this.destroyed) {
      this.pendingRefreshWhilePaused = false;
      this.schedule();
    }
  }

  /** Subscribe to node load/eviction events; returns an unsubscribe callback. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /** Switch between default (RGB / elevation) and classification colouring. */
  setColorScheme(scheme: PointCloudColorScheme, customStyles?: PointCloudClassStyleMap): void {
    this.colorScheme = scheme;
    if (customStyles !== undefined) this.customStyles = customStyles;
    this.recolorShown();
  }

  /** Re-apply current colours to every shown primitive after classification edits. */
  refreshColors(customStyles?: PointCloudClassStyleMap): void {
    if (customStyles !== undefined) this.customStyles = customStyles;
    this.recolorShown();
  }

  /**
   * Build (or return the cached) annotation snapshot covering every currently
   * shown node. Mutating `snapshot.classifications` and calling
   * `snapshot.applyClassifications()` (or {@link refreshColors}) updates both
   * the cached node buffers and live `PointPrimitive.color` values.
   */
  getSnapshot(meta?: {
    id?: string;
    name?: string;
    source?: string;
    fallbackWkt?: string;
  }): PointCloudAnnotationSnapshot {
    if (this.snapshotCache) {
      if (meta?.id !== undefined) this.snapshotCache.id = meta.id;
      if (meta?.name !== undefined) this.snapshotCache.name = meta.name;
      if (meta?.source !== undefined) this.snapshotCache.source = meta.source;
      return this.snapshotCache;
    }
    const entries: Array<{
      key: string;
      node: DecodedPointCloud;
      primitives: PointPrimitive[];
    }> = [];
    let total = 0;
    let hasRGB = false;
    let hasSourceOffsets = false;
    let zMin = Number.POSITIVE_INFINITY;
    let zMax = Number.NEGATIVE_INFINITY;
    let originLng = 0;
    let originLat = 0;
    let hasOrigin = false;
    for (const [key, primitives] of this.shown) {
      const node = this.cache.get(key);
      if (!node || node.count <= 0) continue;
      entries.push({ key, node, primitives });
      total += node.count;
      if (node.colors) hasRGB = true;
      if (node.sourceOffsets && node.sourceOffsets.length >= node.count) {
        hasSourceOffsets = true;
      }
      if (!hasOrigin) {
        originLng = node.positions[0];
        originLat = node.positions[1];
        hasOrigin = true;
      }
      if (node.zMin < zMin) zMin = node.zMin;
      if (node.zMax > zMax) zMax = node.zMax;
    }
    if (total === 0) {
      zMin = 0;
      zMax = 0;
    }
    const positions = new Float32Array(total * 3);
    const classifications = new Uint8Array(total);
    const ecefPositions = new Float64Array(total * 3);
    const colors = hasRGB ? new Uint8Array(total * 4) : undefined;
    const sourceOffsets = hasSourceOffsets ? new Uint32Array(total) : undefined;
    const nodeRanges: PointCloudNodeRange[] = [];
    let offset = 0;
    for (const { key, node, primitives } of entries) {
      nodeRanges.push({ key, offset, start: offset, count: node.count });
      const nodeSourceOffsets =
        node.sourceOffsets && node.sourceOffsets.length >= node.count
          ? node.sourceOffsets
          : undefined;
      for (let i = 0; i < node.count; i++) {
        const idx = offset + i;
        const lng = node.positions[i * 3];
        const lat = node.positions[i * 3 + 1];
        const z = node.positions[i * 3 + 2];
        positions[idx * 3] = lng - originLng;
        positions[idx * 3 + 1] = lat - originLat;
        positions[idx * 3 + 2] = z;
        classifications[idx] = node.classifications ? node.classifications[i] : 1;
        if (sourceOffsets) {
          sourceOffsets[idx] = nodeSourceOffsets ? nodeSourceOffsets[i] : i;
        }
        const pos = primitives[i]?.position as { x?: number; y?: number; z?: number } | undefined;
        if (
          pos &&
          typeof pos.x === "number" &&
          typeof pos.y === "number" &&
          typeof pos.z === "number"
        ) {
          ecefPositions[idx * 3] = pos.x;
          ecefPositions[idx * 3 + 1] = pos.y;
          ecefPositions[idx * 3 + 2] = pos.z;
        } else {
          ecefPositions[idx * 3] = lng;
          ecefPositions[idx * 3 + 1] = lat;
          ecefPositions[idx * 3 + 2] = z;
        }
        if (colors) {
          if (node.colors) {
            colors[idx * 4] = node.colors[i * 3];
            colors[idx * 4 + 1] = node.colors[i * 3 + 1];
            colors[idx * 4 + 2] = node.colors[i * 3 + 2];
            colors[idx * 4 + 3] = 255;
          } else {
            colors[idx * 4] = 128;
            colors[idx * 4 + 1] = 128;
            colors[idx * 4 + 2] = 128;
            colors[idx * 4 + 3] = 255;
          }
        }
      }
      offset += node.count;
    }
    const snapshotNodes = new Map<string, DecodedPointCloud>();
    for (const { key, node } of entries) snapshotNodes.set(key, node);
    const snapshot: PointCloudAnnotationSnapshot = {
      id: meta?.id ?? this.options.id ?? "",
      name: meta?.name ?? this.options.name ?? "",
      ...((meta?.source ?? this.options.source)
        ? { source: meta?.source ?? this.options.source }
        : {}),
      pointCount: total,
      coordinateOrigin: [originLng, originLat, 0],
      positions,
      classifications,
      ...(colors ? { colors, hasRGB: true } : { hasRGB: false }),
      nodeRanges,
      ...(sourceOffsets ? { sourceOffsets } : {}),
      zMin,
      zMax,
      ...((this.wkt ?? meta?.fallbackWkt) ? { wkt: this.wkt ?? meta?.fallbackWkt } : {}),
      ...(this.verticalScale !== undefined ? { verticalScale: this.verticalScale } : {}),
      ecefPositions,
      applyClassifications: (customStyles?: PointCloudClassStyleMap) => {
        this.syncSnapshotToCache(snapshot, snapshotNodes);
        if (this.snapshotCache && this.snapshotCache !== snapshot) {
          this.snapshotCache = null;
        }
        if (customStyles !== undefined) this.customStyles = customStyles;
        this.recolorShown(false);
      },
    };
    this.snapshotCache = snapshot;
    return snapshot;
  }

  private syncSnapshotToCache(
    snapshot: PointCloudAnnotationSnapshot | null = this.snapshotCache,
    expectedNodes?: ReadonlyMap<string, DecodedPointCloud>,
  ): void {
    if (!snapshot) return;
    for (const range of snapshot.nodeRanges) {
      const node = this.cache.get(range.key);
      if (!node || node.count <= 0) continue;
      if (expectedNodes && expectedNodes.get(range.key) !== node) continue;
      if (!node.classifications || node.classifications.length < node.count) {
        node.classifications = new Uint8Array(node.count).fill(1);
      }
      const len = Math.min(range.count, node.count, snapshot.classifications.length - range.offset);
      if (len > 0) {
        node.classifications.set(
          snapshot.classifications.subarray(range.offset, range.offset + len),
          0,
        );
      }
    }
  }

  private markChanged(): void {
    if (this.activeRefreshes > 0) {
      this.pendingChangeNotification = true;
      return;
    }
    this.notifyChange();
  }

  private flushPendingChange(): void {
    if (!this.pendingChangeNotification || this.destroyed) return;
    this.pendingChangeNotification = false;
    this.notifyChange();
  }

  private notifyChange(): void {
    this.options.onChange?.();
    for (const listener of this.changeListeners) listener();
  }

  private schedule(): void {
    if (this.destroyed) return;
    if (this.paused) {
      this.pendingRefreshWhilePaused = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().catch((error) => {
        // A failed subtree read would otherwise leave the view stuck at a
        // coarse level with nothing said; destroy()'s abort is not a failure.
        if (this.destroyed) return;
        this.options.onError?.(error instanceof Error ? error.message : String(error));
      });
    }, REFRESH_DELAY_MS);
  }

  /** The camera's view in source CRS terms. */
  view(): StreamView {
    const { Cesium, viewer, source } = this;
    const inverse = source.project.inverse;
    const unitMetres = source.project.metresPerUnit ?? 1;
    const camera = viewer.camera;
    const canvasHeight = viewer.scene.canvas.clientHeight || 1;
    const rect = camera.computeViewRectangle?.(viewer.scene.globe?.ellipsoid);
    const height = camera.positionCartographic?.height ?? Number.POSITIVE_INFINITY;
    const fovy = (camera.frustum as { fovy?: number } | undefined)?.fovy ?? Math.PI / 3;
    // Looking obliquely, the ground at the centre of view is further than the
    // camera's height; a floor on the sine keeps a horizon view finite.
    const sinPitch = Math.max(Math.abs(Math.sin(camera.pitch ?? -Math.PI / 2)), 0.3);
    const metresPerPixel = (((2 * height) / sinPitch) * Math.tan(fovy / 2)) / canvasHeight;
    if (!rect || !inverse || !Number.isFinite(metresPerPixel)) {
      return { box: null, unitsPerPixel: Number.POSITIVE_INFINITY };
    }
    const toDeg = Cesium.Math.toDegrees;
    const [west, south, east, north] = [rect.west, rect.south, rect.east, rect.north].map(toDeg);
    // A view across the antimeridian or the whole globe has no useful box.
    if (east <= west || east - west > 90)
      return { box: null, unitsPerPixel: Number.POSITIVE_INFINITY };
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    // Projections bend straight lines, so sample a grid, not just the corners.
    for (let i = 0; i <= 4; i++) {
      for (let j = 0; j <= 4; j++) {
        const [x, y] = inverse(west + ((east - west) * i) / 4, south + ((north - south) * j) / 4);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
    if (!Number.isFinite(minX)) return { box: null, unitsPerPixel: Number.POSITIVE_INFINITY };
    const position = camera.positionCartographic;
    if (!position) return { box: null, unitsPerPixel: Number.POSITIVE_INFINITY };
    const [cx, cy] = inverse(toDeg(position.longitude), toDeg(position.latitude));
    const pixelAngle = (2 * Math.tan(fovy / 2)) / canvasHeight;
    return {
      box: [minX, minY, maxX, maxY],
      unitsPerPixel: metresPerPixel / unitMetres,
      ...(Number.isFinite(cx) && Number.isFinite(cy)
        ? {
            camera: {
              x: cx,
              y: cy,
              height: Math.max(height, 1) / unitMetres,
              pixelAngle,
            },
          }
        : {}),
    };
  }

  /** Recompute the selection for the current view and reconcile the primitives. */
  async refresh(): Promise<void> {
    if (this.destroyed) return;
    if (this.paused) {
      this.pendingRefreshWhilePaused = true;
      return;
    }
    this.activeRefreshes++;
    try {
      const generation = ++this.generation;
      const signal = this.abort.signal;
      const view = this.view();
      let selection = selectOctreeNodes(this.source, view);
      // Read the subtree files the walk reached, then walk again with their counts.
      for (let round = 0; round < MAX_SUBTREE_ROUNDS && selection.pendingSubtrees.length; round++) {
        await Promise.all(
          selection.pendingSubtrees.map((key) => this.source.loadSubtree(key, signal)),
        );
        if (this.shouldStopRefresh(generation)) return;
        selection = selectOctreeNodes(this.source, view);
      }
      const wanted = new Set(selection.keys);
      this.latest = wanted;
      const missing = selection.keys.filter((key) => !this.shown.has(key));
      // Fetch coarse to fine and show each batch as it lands, so the view fills
      // in progressively rather than all at once at the end.
      for (let start = 0; start < missing.length; start += STREAM_CONCURRENCY) {
        const batch = missing.slice(start, start + STREAM_CONCURRENCY);
        const nodes = await Promise.all(
          batch.map((key) =>
            this.node(key).catch((error) => {
              if (!this.destroyed)
                this.options.onError?.(error instanceof Error ? error.message : String(error));
              return null;
            }),
          ),
        );
        if (this.shouldStopRefresh(generation)) return;
        for (let i = 0; i < batch.length; i++) {
          const node = nodes[i];
          if (!node || this.shown.has(batch[i])) continue;
          this.show(batch[i], node);
          this.trim();
          this.viewer.scene?.requestRender?.();
          // Creating a node's primitives is synchronous (a position and a
          // colour per point); yield between nodes so a batch of large ones
          // does not hold the main thread for the whole batch.
          await yieldToBrowser();
          if (this.shouldStopRefresh(generation)) return;
        }
        this.viewer.scene?.requestRender?.();
      }
      if (this.shouldStopRefresh(generation)) return;
      // Only now drop what the new view no longer needs, so a move never flashes empty.
      for (const key of [...this.shown.keys()]) if (!wanted.has(key)) this.hide(key);
      this.viewer.scene?.requestRender?.();
    } finally {
      this.activeRefreshes--;
      if (this.activeRefreshes === 0) this.flushPendingChange();
    }
  }

  private shouldStopRefresh(generation: number): boolean {
    if (this.stale(generation)) {
      this.trim();
      return true;
    }
    if (this.paused) {
      this.pendingRefreshWhilePaused = true;
      return true;
    }
    return false;
  }

  /**
   * Keep the primitives under {@link STREAM_MAX_SHOWN_POINTS} while refreshes
   * overtake one another: a refresh only drops old nodes when it completes,
   * so a user panning faster than nodes load would otherwise pile up every
   * partly applied selection. Nodes the newest selection does not want go
   * first, oldest first; what it wants is itself under the cap.
   */
  private trim(): void {
    // After destroy() the entry may already have removed the collection;
    // while paused, keep shown nodes stable so annotation indices never shift.
    if (this.destroyed || this.paused || this.collection.length <= STREAM_MAX_SHOWN_POINTS) return;
    for (const key of [...this.shown.keys()]) {
      if (this.collection.length <= STREAM_MAX_SHOWN_POINTS) break;
      if (!this.latest.has(key)) this.hide(key);
    }
  }

  private stale(generation: number): boolean {
    return this.destroyed || generation !== this.generation;
  }

  /** A decoded node, from the cache, an in-flight load, or a fresh one. */
  private node(key: string): Promise<DecodedPointCloud> {
    const cached = this.cache.get(key);
    if (cached) {
      // Refresh its place in the LRU order.
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached);
    }
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.source.loadNode(key, this.abort.signal).then((node) => {
        this.inflight.delete(key);
        this.remember(key, node);
        return node;
      });
      pending.catch(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return pending;
  }

  private remember(key: string, node: DecodedPointCloud): void {
    this.cache.set(key, node);
    this.cachedPoints += node.count;
    // Evict the least recently used nodes that are not on screen.
    for (const [k, n] of this.cache) {
      if (this.cachedPoints <= STREAM_CACHE_POINTS) break;
      if (this.shown.has(k)) continue;
      this.cache.delete(k);
      this.cachedPoints -= n.count;
    }
  }

  private show(key: string, node: DecodedPointCloud): void {
    const { Cesium } = this;
    // The height ramp spans the root's sample of the whole cloud, so every
    // node colours on one scale and a node's colour never changes as others
    // load. Should the root be empty or fail, the first node shown stands in.
    if (key === ROOT && node.count > 0) {
      const fallback = this.zRange && !this.rootRange;
      this.zRange = { zMin: node.zMin, zMax: node.zMax };
      this.rootRange = true;
      // Nodes shown on a fallback range while the root was failing take
      // the root's scale now, so the whole cloud colours consistently.
      if (fallback) this.recolorShown();
    } else this.zRange ??= { zMin: node.zMin, zMax: node.zMax };
    if (node.count > 0) {
      if (key === ROOT) this.groundZ = node.zMin;
      else this.groundZ ??= node.zMin;
    }
    const ramp = { ...node, ...this.zRange };
    const alpha = Math.min(1, Math.max(0, this.options.opacity()));
    const lift = Number.isFinite(this.options.altitudeOffset)
      ? (this.options.altitudeOffset as number)
      : 0;
    const points: PointPrimitive[] = [];
    for (let i = 0; i < node.count; i++) {
      let r: number;
      let g: number;
      let b: number;
      let visible = true;
      if (this.colorScheme === "classification") {
        const code = node.classifications ? node.classifications[i] : 1;
        visible = this.customStyles?.[code]?.visible !== false;
        [r, g, b] = classificationColor(code, this.customStyles);
      } else {
        [r, g, b] = pointCloudColor(ramp, i, this.ramp);
      }
      points.push(
        this.collection.add({
          position: Cesium.Cartesian3.fromDegrees(
            node.positions[i * 3],
            node.positions[i * 3 + 1],
            node.positions[i * 3 + 2] + lift,
          ),
          pixelSize: POINT_CLOUD_PIXEL_SIZE,
          color: new Cesium.Color(r / 255, g / 255, b / 255, alpha),
          show: visible,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        }),
      );
    }
    this.shown.set(key, points);
    this.snapshotCache = null;
    this.markChanged();
    this.options.onNodeShown?.();
  }

  /** Re-apply the active colour scheme to every shown node, keeping each point's alpha. */
  private recolorShown(syncCurrent = true): void {
    if (syncCurrent) this.syncSnapshotToCache();
    const { Cesium } = this;
    for (const [key, points] of this.shown) {
      const node = this.cache.get(key);
      if (!node) continue;
      const ramp = this.zRange ? { ...node, ...this.zRange } : node;
      points.forEach((point, i) => {
        let r: number;
        let g: number;
        let b: number;
        let visible = true;
        if (this.colorScheme === "classification") {
          const code = node.classifications ? node.classifications[i] : 1;
          visible = this.customStyles?.[code]?.visible !== false;
          [r, g, b] = classificationColor(code, this.customStyles);
        } else {
          [r, g, b] = pointCloudColor(ramp, i, this.ramp);
        }
        if (point.show !== visible) point.show = visible;
        const alpha = point.color?.alpha ?? Math.min(1, Math.max(0, this.options.opacity()));
        point.color = new Cesium.Color(r / 255, g / 255, b / 255, alpha);
      });
    }
    this.viewer.scene?.requestRender?.();
  }

  private hide(key: string): void {
    const points = this.shown.get(key);
    if (!points) return;
    for (const point of points) this.collection.remove(point);
    this.shown.delete(key);
    this.snapshotCache = null;
    this.markChanged();
  }

  /** Stops following the camera and cancels pending loads. The collection is the caller's to remove. */
  destroy(): void {
    this.destroyed = true;
    this.pendingChangeNotification = false;
    this.snapshotCache = null;
    this.changeListeners.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.removeListener?.();
    this.removeListener = null;
    this.abort.abort();
  }
}
