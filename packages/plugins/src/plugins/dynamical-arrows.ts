import { DEFAULT_LAYER_STYLE, type LayerStyle, styleValue } from "@geolibre/core";
import type { Feature, FeatureCollection, Point } from "geojson";
import {
  chunkBytes,
  isSpatialDimension,
  MAX_REGIONAL_CHUNK_BYTES,
  type DynamicalDataset,
  type DynamicalVariable,
} from "./dynamical-api";

/**
 * Wind from dynamical.org as arrows: which two variables make up a wind, where a map view gets its
 * arrows, and how the grid's two components become a speed and a direction at a place. The caller
 * says how to read a chunk, so nothing here needs a network.
 */

/** The two components of a wind: along x or east, and along y or north. */
export interface VectorPair {
  u: DynamicalVariable;
  v: DynamicalVariable;
}

/** The letter that names the first component in `wind_u_10m` and `pressure_level/wind_u`. */
const U_COMPONENT = /(^|[_/])u(?=_|$)/;

/**
 * The pairs a dataset holds, the wind at 10 metres first.
 *
 * Speeds only: the stress a wind puts on the ground also comes in two components. A pair needs a
 * grid with an x and a y axis, as one dataset keeps its winds on a mesh of triangles, and chunks
 * small enough to read two of.
 */
export function vectorPairs(dataset: DynamicalDataset): VectorPair[] {
  const byName = new Map(dataset.variables.map((variable) => [variable.name, variable]));
  const pairs: VectorPair[] = [];
  for (const u of dataset.variables) {
    if (!U_COMPONENT.test(u.name)) continue;
    const v = byName.get(u.name.replace(U_COMPONENT, "$1v"));
    if (!v || u.dimensions.join() !== v.dimensions.join()) continue;
    const spatial = u.dimensions.filter((name) => isSpatialDimension(dataset, name));
    if (spatial.length !== 2 || u.unit !== "m s-1") continue;
    // The blocks are read row by row.
    if (dataset.dimensions[spatial[0]]?.axis === "x") continue;
    const bytes = chunkBytes(u);
    if (bytes > 0 && bytes <= MAX_REGIONAL_CHUNK_BYTES) pairs.push({ u, v });
  }
  const first = (pair: VectorPair) => Number(pair.u.name === "wind_u_10m");
  return pairs.sort((a, b) => first(b) - first(a));
}

/** `10 metre U wind component` as `10 metre wind`: what the pair measures together. */
function measured(pair: VectorPair): string {
  const name = pair.u.longName
    .replace(/\bu[- ]component( of)?\b/gi, "")
    .replace(/\b(u|component|eastward)\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,]+|[\s,]+$/g, "");
  return name ? name[0].toUpperCase() + name.slice(1) : pair.u.longName;
}

/** The part of `wind_u_0p5pvu` and `pressure_level/wind_u` that says where in the air it is. */
function levelOf(pair: VectorPair, name: string): string {
  const said = new Set([...name.toLowerCase().split(" "), "component", "u"]);
  return pair.u.name
    .replace(/minus(?=\d)/, "-")
    .replace(/(\d)p(?=\d)/g, "$1.")
    .replace(/(\d+)_(?=\d)/g, "$1-")
    .split(/[_/]/)
    .filter((word) => !said.has(word))
    .join(" ")
    .replace(/(\d)(pvu|mb|m|hpa|k)\b/g, (_, digit: string, unit: string) => {
      return `${digit} ${{ pvu: "PVU", hpa: "hPa", k: "K" }[unit] ?? unit}`;
    });
}

/**
 * What the panel and the layer call a pair: `10 metre wind`, or `Wind (tropopause)` where several
 * pairs of the dataset would share a name. A pair from a group always says so, as in
 * `Wind (pressure level)`.
 */
export function vectorName(pair: VectorPair, pairs: readonly VectorPair[]): string {
  const name = measured(pair);
  const shared = pairs.some((other) => other !== pair && measured(other) === name);
  if (!shared && !pair.u.name.includes("/")) return name;
  const level = levelOf(pair, name);
  return level ? `${name} (${level})` : name;
}

/** A pair's speed, described as if the dataset held it: `wind_speed_10m`, the `10 metre wind speed`. */
export function vectorSpeed(pair: VectorPair, pairs: readonly VectorPair[]): DynamicalVariable {
  return {
    ...pair.u,
    name: pair.u.name.replace(U_COMPONENT, "$1speed").replace("speed_component", "speed"),
    // Before the level, where the name has one.
    longName: vectorName(pair, pairs).replace(/( speed| velocity)?(?= \(|$)/, " speed"),
    standardName: undefined,
  };
}

/**
 * Whether the pair is named by where it comes from, as winds are. Currents go by where they flow
 * to.
 */
export function namedByOrigin(pair: VectorPair): boolean {
  return !/sea_water|current/.test(pair.u.name);
}

/** Arrows along the edge of a 512-pixel tile at a whole zoom: one about every 51 pixels. */
const ARROWS_PER_TILE = 10;

/** The deepest zoom with a grid of its own. One more, and the last ids would not be exact. */
const FINEST_LEVEL = 23;
const FINEST_SIZE = ARROWS_PER_TILE * 2 ** FINEST_LEVEL;

/** Most arrows a view gets. A tilted map sees far more ground than a flat one. */
const MAX_ARROWS = 4000;

/** The part of the map an arrow layer covers, as rows and columns of a grid over the world. */
export interface ArrowGrid {
  /** Columns around the world, and rows from the top to the bottom of the Mercator square. */
  size: number;
  /** Whether only every other place has an arrow, like one color of a chessboard. */
  chessboard: boolean;
  /** Whether rows thin out toward the poles, as a globe's parallels shrink. */
  thinsOut: boolean;
  /** First and last column; below 0 or past `size` where the view crosses 180 degrees. */
  west: number;
  east: number;
  north: number;
  south: number;
}

/** A map view that wants arrows. */
export interface ArrowView {
  center: readonly [number, number];
  /** The zoom of a MapLibre map with the same scale. */
  zoom: number;
  /** `[west, south, east, north]`; longitudes may run past 180 degrees either way. */
  bbox: readonly [number, number, number, number];
  /** Whether the map is drawn as a globe. */
  globe: boolean;
}

function radians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function mercatorY(lat: number): number {
  const sin = Math.sin(radians(Math.max(-85.05, Math.min(85.05, lat))));
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

/** How many times shorter a parallel is than the equator, in powers of two. */
export function shrinkLevels(lat: number): number {
  return -Math.log2(Math.cos(radians(Math.max(-85.05, Math.min(85.05, lat)))));
}

/** A row of a grid with arrows in the columns that are `first` past a multiple of `every`. */
interface ArrowRow {
  row: number;
  lat: number;
  first: number;
  every: number;
}

/**
 * The rows of a grid that have arrows. Their number is halved in turn by leaving out every other
 * place, as on a chessboard, and by leaving out what that has left in every other row, which is
 * the same grid with twice the spacing.
 */
function* arrowRows(grid: ArrowGrid): Generator<ArrowRow> {
  for (let row = grid.north; row <= grid.south; row += 1) {
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / grid.size))) * 180) / Math.PI;
    const thinner = grid.thinsOut ? Math.round(2 * shrinkLevels(lat)) : 0;
    const halvings = thinner + (grid.chessboard ? 1 : 0);
    const spacing = 2 ** Math.floor(halvings / 2);
    if (row % spacing !== 0) continue;
    const every = halvings % 2 ? 2 * spacing : spacing;
    yield { row, lat, first: row % every, every };
  }
}

/** A grid that would go around the world more than once, cut to one turn. */
function oneTurn(grid: ArrowGrid): ArrowGrid {
  return grid.east - grid.west < grid.size ? grid : { ...grid, west: 0, east: grid.size - 1 };
}

/**
 * The arrow grid for a view.
 *
 * Its places are a fixed part of the world apart and their number doubles with every half zoom, so
 * panning does not move the arrows and zooming in adds new ones between them.
 */
export function arrowGrid(view: ArrowView): ArrowGrid {
  const [west, south, east, north] = view.bbox;
  const left = (west + 180) / 360;
  const right = ((east < west ? east + 360 : east) + 180) / 360;
  const top = mercatorY(north);
  const bottom = mercatorY(south);
  let { zoom } = view;
  let thinsOut = false;
  if (view.globe) {
    const most = Math.max(shrinkLevels(south), shrinkLevels(north));
    const least = south * north < 0 ? 0 : Math.min(shrinkLevels(south), shrinkLevels(north));
    // Thinner rows show as a seam, so a view gets them only where parallels shrink to less than
    // half from one of its edges to the other. Any other has one spacing, right for its middle.
    thinsOut = most - least > 1;
    // A globe at some zoom is drawn larger the farther the view is from the equator, so that the
    // middle of the view keeps the scale it has on a flat map.
    zoom += shrinkLevels(view.center[1]) - (thinsOut ? 0 : (most + least) / 2);
  }
  for (let half = Math.max(0, Math.min(2 * FINEST_LEVEL, Math.round(2 * zoom))); ; half -= 1) {
    const size = ARROWS_PER_TILE * 2 ** Math.ceil(half / 2);
    const grid = oneTurn({
      size,
      chessboard: half % 2 === 1,
      thinsOut,
      west: Math.floor(left * size),
      east: Math.ceil(right * size),
      // The first and last row are the edges of the Mercator square, at 85 degrees.
      north: Math.max(1, Math.floor(top * size)),
      south: Math.min(size - 1, Math.ceil(bottom * size)),
    });
    let count = 0;
    for (const { every } of arrowRows(grid)) {
      count += (grid.east - grid.west + 1) / every;
      if (count > MAX_ARROWS) break;
    }
    if (count <= MAX_ARROWS || half === 0) return grid;
  }
}

/** The same grid reaching past the view by a quarter of its width and height on each side. */
export function widerArrowGrid(grid: ArrowGrid): ArrowGrid {
  const columns = Math.ceil((grid.east - grid.west) / 4);
  const rows = Math.ceil((grid.south - grid.north) / 4);
  return oneTurn({
    ...grid,
    west: grid.west - columns,
    east: grid.east + columns,
    north: Math.max(1, grid.north - rows),
    south: Math.min(grid.size - 1, grid.south + rows),
  });
}

/** Whether arrows made for `outer` also serve `inner`, with the same spacing. */
export function coversArrowGrid(outer: ArrowGrid, inner: ArrowGrid): boolean {
  if (outer.size !== inner.size || outer.chessboard !== inner.chessboard) return false;
  if (outer.thinsOut !== inner.thinsOut) return false;
  if (outer.north > inner.north || outer.south < inner.south) return false;
  // Either may count its columns from another turn around the world.
  return (
    outer.east - outer.west + 1 >= outer.size ||
    [-1, 0, 1].some(
      (turn) =>
        outer.west + turn * outer.size <= inner.west &&
        outer.east + turn * outer.size >= inner.east,
    )
  );
}

/** Where an arrow starts. */
export interface ArrowPlace {
  /** The same for a place in every view and at every zoom, so a selected arrow stays the one. */
  id: number;
  lng: number;
  lat: number;
}

/** The places an arrow grid's arrows start from. */
export function arrowPlaces(grid: ArrowGrid): ArrowPlace[] {
  const places: ArrowPlace[] = [];
  const finest = FINEST_SIZE / grid.size;
  for (const { row, lat, first, every } of arrowRows(grid)) {
    for (let column = grid.west; column <= grid.east; column += 1) {
      const wrapped = ((column % grid.size) + grid.size) % grid.size;
      if (wrapped % every !== first) continue;
      places.push({
        id: row * finest * FINEST_SIZE + wrapped * finest,
        lng: (wrapped / grid.size) * 360 - 180,
        lat,
      });
    }
  }
  return places;
}

/** A grid's horizontal coordinates, and how a longitude and latitude reach them. */
export interface VectorGrid {
  x: ArrayLike<number>;
  y: ArrayLike<number>;
  /** Longitude and latitude to the grid's own x and y; null when they are those already. */
  project: ((lngLat: [number, number]) => [number, number]) | null;
  /** Whether the components run along the grid's x and y instead of east and north. */
  alongGrid: boolean;
}

/** One chunk of a slice: both components, row by row. */
export interface VectorBlock {
  u: Float32Array;
  v: Float32Array;
}

/** The two coordinates around a value, and how far it is from the first to the second. */
interface Between {
  low: number;
  high: number;
  part: number;
}

/** Where a value falls between an axis's coordinates; null when it is off the axis. */
function between(axis: ArrayLike<number>, value: number, period: number | null): Between | null {
  const last = axis.length - 1;
  if (last < 1 || !Number.isFinite(value)) return null;
  const step = (axis[last] - axis[0]) / last;
  const half = Math.abs(step) / 2;
  let target = value;
  if (period !== null) {
    // Bring it to the turn that starts at the axis's lowest coordinate.
    const lowest = Math.min(axis[0], axis[last]);
    target = lowest + ((((value - lowest) % period) + period) % period);
    const wraps = Math.abs(Math.abs(axis[last] - axis[0]) + Math.abs(step) - period) < half;
    const highest = Math.max(axis[0], axis[last]);
    if (wraps && target > highest) {
      const part = (target - highest) / Math.abs(step);
      return step > 0 ? { low: last, high: 0, part } : { low: 0, high: last, part };
    }
  }
  if (target < Math.min(axis[0], axis[last]) - half) return null;
  if (target > Math.max(axis[0], axis[last]) + half) return null;
  let low = 0;
  let high = last;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (axis[middle] <= target === step > 0) low = middle;
    else high = middle;
  }
  const part = (target - axis[low]) / (axis[high] - axis[low]);
  return { low, high, part: Math.max(0, Math.min(1, part)) };
}

/** A vector at a place, along true east and north. */
export interface Vector {
  east: number;
  north: number;
}

/** Most decoded bytes kept in one field at rest; compressed bytes stay in `ByteCache`. */
const MAX_FIELD_BYTES = 16 * 2 ** 20;

/**
 * One slice of a pair, read a chunk at a time as places are asked for.
 */
export class VectorField {
  /** Oldest first. */
  private readonly blocks = new Map<string, VectorBlock>();
  private blockBytes = 0;
  /** Chunks pinned by active reads so they are not evicted before sampling. */
  private readonly pinned = new Map<string, number>();
  private readonly loading = new Map<string, Promise<void>>();
  /** Set when the first coordinate is a longitude, which repeats every 360 degrees. */
  private readonly period: number | null;

  /**
   * Args:
   *   grid: The grid's coordinates.
   *   chunk: Rows and columns of one chunk.
   *   read: Reads one chunk, given its place among the chunks.
   *   maxBytes: Most decoded bytes to keep across pans before evicting the oldest blocks.
   */
  constructor(
    private readonly grid: VectorGrid,
    private readonly chunk: { rows: number; columns: number },
    private readonly read: (row: number, column: number) => Promise<VectorBlock>,
    private readonly maxBytes = MAX_FIELD_BYTES,
  ) {
    this.period = grid.project ? null : 360;
  }

  private cells(lng: number, lat: number): { x: Between; y: Between } | null {
    const [gridX, gridY] = this.grid.project ? this.grid.project([lng, lat]) : [lng, lat];
    const x = between(this.grid.x, gridX, this.period);
    const y = x && between(this.grid.y, gridY, null);
    return x && y ? { x, y } : null;
  }

  private key(row: number, column: number): string {
    return `${Math.floor(row / this.chunk.rows)},${Math.floor(column / this.chunk.columns)}`;
  }

  /** Every chunk that {@link at} needs for some places, in the places' order. */
  chunksFor(places: readonly ArrowPlace[]): string[] {
    const chunks = new Set<string>();
    for (const { lng, lat } of places) {
      const cells = this.cells(lng, lat);
      if (!cells) continue;
      for (const row of [cells.y.low, cells.y.high]) {
        for (const column of [cells.x.low, cells.x.high]) chunks.add(this.key(row, column));
      }
    }
    return [...chunks];
  }

  /** The chunks that {@link at} needs for some places and has not read, in the places' order. */
  missing(places: readonly ArrowPlace[]): string[] {
    const needed: string[] = [];
    for (const key of this.chunksFor(places)) {
      if (!this.touch(key)) needed.push(key);
    }
    return needed;
  }

  /**
   * Pin chunks for the duration of a read so eviction cannot discard them before sampling.
   *
   * Returns:
   *   A release function that unpins the chunks and enforces {@link maxBytes}.
   */
  retain(chunks: readonly string[]): () => void {
    const unique = [...new Set(chunks)];
    for (const key of unique) {
      this.pinned.set(key, (this.pinned.get(key) ?? 0) + 1);
      this.touch(key);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of unique) {
        const next = (this.pinned.get(key) ?? 0) - 1;
        if (next > 0) this.pinned.set(key, next);
        else this.pinned.delete(key);
      }
      this.evict();
    };
  }

  /**
   * Move loaded chunks to the back of the LRU list in reverse priority order so earlier chunks stay
   * newest.
   */
  prioritize(chunks: readonly string[]): void {
    for (let index = chunks.length - 1; index >= 0; index -= 1) {
      this.touch(chunks[index]);
    }
  }

  /**
   * Pin loaded chunks up to a byte budget so eviction cannot discard them while moving lines sample
   * them. Always keeps the first loaded chunk when any is present.
   *
   * Returns:
   *   A release function that unpins the chunks and enforces {@link maxBytes}.
   */
  retainWithin(chunks: readonly string[], maxBytes = 2 * this.maxBytes): () => void {
    const kept: string[] = [];
    let bytes = 0;
    for (const key of new Set(chunks)) {
      const block = this.blocks.get(key);
      if (!block) continue;
      const size = block.u.byteLength + block.v.byteLength;
      if (kept.length > 0 && bytes + size > maxBytes) continue;
      kept.push(key);
      bytes += size;
    }
    return this.retain(kept);
  }

  /**
   * Read chunks, a few at a time.
   *
   * Args:
   *   chunks: Which ones, from {@link missing}.
   *   isCurrent: Asked before each read; false leaves the rest unread.
   */
  async load(chunks: readonly string[], isCurrent: () => boolean): Promise<void> {
    const queue = [...chunks];
    let failed = false;
    const worker = async () => {
      for (
        let key = queue.shift();
        key !== undefined && !failed && isCurrent();
        key = queue.shift()
      ) {
        try {
          await this.loadBlock(key);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_READS }, worker));
  }

  private loadBlock(key: string): Promise<void> {
    let pending = this.loading.get(key);
    if (!pending) {
      const [row, column] = key.split(",").map(Number);
      pending = this.read(row, column)
        .then((block) => this.storeBlock(key, block))
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }

  private touch(key: string): VectorBlock | undefined {
    const block = this.blocks.get(key);
    if (block) {
      this.blocks.delete(key);
      this.blocks.set(key, block);
    }
    return block;
  }

  private storeBlock(key: string, block: VectorBlock): void {
    const previous = this.blocks.get(key);
    if (previous) this.blockBytes -= previous.u.byteLength + previous.v.byteLength;
    this.blocks.delete(key);
    this.blocks.set(key, block);
    this.blockBytes += block.u.byteLength + block.v.byteLength;
    this.evict();
  }

  private evict(): void {
    for (const oldest of this.blocks.keys()) {
      if (this.blockBytes <= this.maxBytes || this.blocks.size <= 1) break;
      if (this.pinned.has(oldest)) continue;
      const evicted = this.blocks.get(oldest);
      if (evicted) this.blockBytes -= evicted.u.byteLength + evicted.v.byteLength;
      this.blocks.delete(oldest);
    }
  }

  private cell(row: number, column: number): [number, number] | null {
    // Without marking the chunk as used, which can take longer than all the rest. Every read marks
    // the chunks of its view.
    const block = this.blocks.get(this.key(row, column));
    if (!block) return null;
    const firstColumn = Math.floor(column / this.chunk.columns) * this.chunk.columns;
    const columns = Math.min(this.chunk.columns, this.grid.x.length - firstColumn);
    const index = (row % this.chunk.rows) * columns + (column - firstColumn);
    const u = block.u[index];
    const v = block.v[index];
    return Number.isFinite(u) && Number.isFinite(v) ? [u, v] : null;
  }

  /**
   * The vector at a place, between the four cells around it. Next to missing cells, as on a coast
   * for a current, it is the nearest cell's.
   *
   * Returns:
   *   The vector, or null off the grid, where data is missing, or in a chunk not read yet.
   */
  at(lng: number, lat: number): Vector | null {
    const cells = this.cells(lng, lat);
    if (!cells) return null;
    const { x, y } = cells;
    const corners = [
      this.cell(y.low, x.low),
      this.cell(y.low, x.high),
      this.cell(y.high, x.low),
      this.cell(y.high, x.high),
    ];
    let value: [number, number] | null;
    if (corners.every((corner) => corner !== null)) {
      const weights = [
        (1 - y.part) * (1 - x.part),
        (1 - y.part) * x.part,
        y.part * (1 - x.part),
        y.part * x.part,
      ];
      value = [0, 0];
      for (const [index, corner] of corners.entries()) {
        value[0] += corner[0] * weights[index];
        value[1] += corner[1] * weights[index];
      }
    } else {
      value = corners[(y.part >= 0.5 ? 2 : 0) + (x.part >= 0.5 ? 1 : 0)];
    }
    return value && this.toTrueNorth(value, lng, lat);
  }

  /**
   * Turn a vector along the grid's x and y to east and north. The two differ away from a
   * projection's central meridian: by up to about 20 degrees at the edges of a grid over the
   * United States.
   */
  private toTrueNorth([u, v]: [number, number], lng: number, lat: number): Vector {
    const { project, alongGrid } = this.grid;
    if (!project || !alongGrid) return { east: u, north: v };
    const [x0, y0] = project([lng, lat]);
    const [x1, y1] = project([lng, lat + 0.01]);
    const length = Math.hypot(x1 - x0, y1 - y0);
    if (!(length > 0)) return { east: u, north: v };
    const northX = (x1 - x0) / length;
    const northY = (y1 - y0) / length;
    return { east: u * northY - v * northX, north: u * northX + v * northY };
  }
}

/** Chunks read side by side. */
const PARALLEL_READS = 6;

/** The field an arrow's length shows. The legend's heading is this name, so it has the unit. */
const SPEED_FIELD = "speed (m/s)";

/**
 * The arrows of a field at some places, as points with a speed and a direction.
 *
 * Args:
 *   field: The field. A place in a chunk it has not read gets no arrow.
 *   places: The places.
 *   byOrigin: Whether `direction` says where the flow comes from; see {@link namedByOrigin}.
 *
 * Returns:
 *   One point per place that has data. `direction` is in degrees clockwise from north.
 */
export function arrowFeatures(
  field: VectorField,
  places: readonly ArrowPlace[],
  byOrigin: boolean,
): FeatureCollection<Point> {
  const features: Feature<Point>[] = [];
  for (const { id, lng, lat } of places) {
    const vector = field.at(lng, lat);
    if (!vector) continue;
    const { east, north } = vector;
    const heading = (Math.atan2(east, north) * 180) / Math.PI + (byOrigin ? 180 : 0);
    features.push({
      type: "Feature",
      id,
      properties: {
        [SPEED_FIELD]: Number(Math.hypot(east, north).toPrecision(3)),
        direction: Math.round(heading + 360) % 360,
      },
      geometry: { type: "Point", coordinates: [Number(lng.toFixed(6)), Number(lat.toFixed(6))] },
    });
  }
  return { type: "FeatureCollection", features };
}

/** The step of each dimension besides x and y, as the value the archive gives it. */
export type ArrowSlice = Record<string, number>;

/** The archive of a pair, opened for {@link readArrows}. */
export interface ArrowSource {
  /** See {@link namedByOrigin}. */
  byOrigin: boolean;
  /** Most chunks to read for one view. */
  maxChunks: number;
  /** The field at a slice. Throws when the archive has no such step. */
  field(slice: ArrowSlice): VectorField;
}

/**
 * Read the arrows of a view.
 *
 * Only chunks that the view itself needs are read, from its middle outward. Where they reach past
 * its edges the arrows do too, so a short pan finds them there.
 *
 * Args:
 *   source: Where to read.
 *   slice: Which step.
 *   view: The view.
 *   isCurrent: False once the arrows are for another view or step, which leaves the rest unread.
 *
 * Returns:
 *   The arrows, the part of the map they cover and the field they are from, or null when they are
 *   no longer wanted.
 */
export async function readArrows(
  source: ArrowSource,
  slice: ArrowSlice,
  view: ArrowView,
  isCurrent: () => boolean,
  retain?: (field: VectorField, chunks: readonly string[]) => void,
): Promise<{ arrows: FeatureCollection<Point>; grid: ArrowGrid; field: VectorField } | null> {
  const field = source.field(slice);
  const grid = arrowGrid(view);
  const fromMiddle = ({ lng, lat }: ArrowPlace) => {
    const turns = (lng - view.center[0]) / 360;
    return Math.hypot((turns - Math.round(turns)) * 360, lat - view.center[1]);
  };
  const nearest = arrowPlaces(grid).sort((a, b) => fromMiddle(a) - fromMiddle(b));
  const viewChunks = field.chunksFor(nearest);
  const release = field.retain(viewChunks);
  try {
    await field.load(field.missing(nearest).slice(0, source.maxChunks), isCurrent);
    if (!isCurrent()) return null;
    const wider = widerArrowGrid(grid);
    const places = arrowPlaces(wider);
    const arrows = arrowFeatures(field, places, source.byOrigin);
    const isWiderRead = field.missing(places).length === 0;
    // Keep the center of the view newest so eviction drops edge blocks before middle ones. Asking
    // what is missing counts as a use as well, so this has to come after it.
    field.prioritize(viewChunks);
    if (retain && arrows.features.length > 0) {
      retain(field, [...viewChunks, ...field.chunksFor(places)]);
    }
    return {
      arrows,
      grid: isWiderRead ? wider : grid,
      field,
    };
  } finally {
    release();
  }
}

/** What a power of ten is multiplied by for a round number that is seldom much too large. */
const ROUND_STEPS = [1, 1.5, 2, 3, 4, 5, 6, 8, 10];

/**
 * The speed that gets the longest arrow: a round number most of the speeds stay under, so a few
 * storms do not shrink every other arrow.
 */
export function arrowScale(arrows: FeatureCollection): number {
  const speeds = arrows.features
    .map((feature) => Number(feature.properties?.[SPEED_FIELD]))
    .filter((speed) => speed > 0)
    .sort((a, b) => a - b);
  if (!speeds.length) return 1;
  const high = speeds[Math.floor((speeds.length - 1) * 0.98)];
  const power = 10 ** Math.floor(Math.log10(high));
  const step = ROUND_STEPS.find((candidate) => candidate * power >= high * (1 - 1e-9)) ?? 10;
  return Number((step * power).toPrecision(2));
}

/** Dark, to read with the arrows' light edge over the colors of a weather layer below. */
const ARROW_COLOR = "#1e293b";

/** What goes by how a wind is drawn: how long and wide, and how near to a point a click finds it. */
const ARROW_LOOK = {
  // Pixels. About the least distance between two arrows, so that they seldom touch.
  geometryGeneratorArrowMaxLength: 36,
  geometryGeneratorArrowWidth: DEFAULT_LAYER_STYLE.geometryGeneratorArrowWidth,
  // Half of the longest arrow.
  circleRadius: 18,
};
const LINE_LOOK: typeof ARROW_LOOK = {
  // Long and thin enough to show the flow, and still readable as arrows on maps that show those.
  geometryGeneratorArrowMaxLength: 96,
  geometryGeneratorArrowWidth: 1.5,
  // Lines run everywhere between the points, so a click there has to find one too, also at the
  // edge of the globe, where a circle reaches less far. Where circles overlap, the nearest counts.
  circleRadius: 50,
};

/**
 * What to change in the style of a wind that is to be drawn as moving lines, or as arrows again:
 * the length, the width and the reach of clicks, each only if it was not set by hand.
 */
export function windLookChange(style: LayerStyle, moving: boolean): Partial<LayerStyle> {
  const [from, to] = moving ? [ARROW_LOOK, LINE_LOOK] : [LINE_LOOK, ARROW_LOOK];
  const keys = Object.keys(to) as (keyof typeof ARROW_LOOK)[];
  return Object.fromEntries(
    keys.filter((key) => styleValue(style, key) === from[key]).map((key) => [key, to[key]]),
  );
}

/** The style of a layer of {@link arrowFeatures}. */
export function arrowLayerStyle(
  scale: number,
  byOrigin: boolean,
  moving = false,
): Partial<LayerStyle> {
  return {
    ...(moving ? LINE_LOOK : ARROW_LOOK),
    geometryGenerator: "arrow",
    geometryGeneratorArrowProperty: SPEED_FIELD,
    geometryGeneratorArrowMaxValue: scale,
    geometryGeneratorArrowDirection: "bearing",
    geometryGeneratorArrowBearingProperty: "direction",
    geometryGeneratorArrowBearingFrom: byOrigin,
    geometryGeneratorArrowPositiveColor: ARROW_COLOR,
    // Only the arrows show. The points they start from stay for clicks to find, and give the layer
    // its symbol in the lists of layers.
    fillOpacity: 0,
    strokeWidth: 0,
    fillColor: ARROW_COLOR,
  };
}
