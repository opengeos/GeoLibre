/**
 * A CityJSON model as 2D map features: each City Object's footprint with the
 * heights that extrude it.
 *
 * The footprint comes from the first of these that gives one: the LoD 0 faces
 * (`0.x` refinements included, the most refined first),
 * the faces marked `GroundSurface` (highest level of detail), the union of the
 * faces of the highest level of detail, or the convex hull of its points.
 *
 * A face the union can't read is left out of the footprint.
 *
 * Every feature carries `z_min`, `z_max` and `height` (its children's heights
 * included), `base_height`, how far its lowest point is above the lowest point
 * of the topmost object it is part of, and `roof_height`, the same for its
 * highest point: what an extrusion reaches up to.
 */
import type { LayerStyle } from "@geolibre/core";
import union from "@turf/union";
import type { Feature, FeatureCollection, MultiPolygon, Polygon, Position } from "geojson";
import type { CityFace, CityJsonModel, CityObject, CityPoint } from "./cityjson";

/** The object types drawn extruded: volumes standing above the ground. */
const STANDING_TYPES = new Set([
  "Building",
  "BuildingPart",
  "BuildingInstallation",
  "BuildingConstructiveElement",
  "Bridge",
  "BridgePart",
  "BridgeInstallation",
  "BridgeConstructiveElement",
  // CityGML's name for it.
  "BridgeConstructionElement",
  "TunnelInstallation",
  "CityFurniture",
  "SolitaryVegetationObject",
  "GenericCityObject",
  "+GenericCityObject",
  "OtherConstruction",
]);

/** Parts whose volumes stand for their parent's. */
const PART_TYPES = new Set(["BuildingPart", "BridgePart"]);

/**
 * A footprint source with more faces than this is not merged: the next source is
 * tried, and the convex hull comes last.
 */
const MAX_UNION_FACES = 5000;
/**
 * Ancestors followed from one object, nearest first and every `CityObjectGroup`
 * after the rest, so a crafted chain stays cheap. Heights don't reach objects
 * beyond it.
 */
const MAX_ANCESTORS = 32;
/** Parent links followed from one object: this many to groups, and this many to the rest. */
const MAX_PARENT_LINKS = 256;

type Footprint = Polygon | MultiPolygon;
type CityFeature = Feature<Footprint | null>;

/** The layer style that extrudes the volumes from their base up to their roof. */
export const CITYJSON_VOLUME_STYLE = {
  extrusionEnabled: true,
  extrusionHeightProperty: "roof_height",
  extrusionHeightScale: 1,
  extrusionBase: 0,
  extrusionBaseProperty: "base_height",
  extrusionBaseScale: 1,
  extrusionColor: "#d6d3d1",
  extrusionOpacity: 0.9,
} satisfies Partial<LayerStyle>;

export interface CityJsonFeatures {
  /** Objects to draw extruded. */
  volumes: FeatureCollection<Footprint | null>;
  /** Objects to draw flat: every other type, and outlines whose volume is in their parts. */
  flat: FeatureCollection<Footprint | null>;
  /** Objects whose footprint is a convex hull because faces couldn't be merged. */
  hulls: number;
  /** Objects whose footprint leaves out a face, or holds pieces that couldn't be joined. */
  partials: number;
}

/** Twice the signed XY area of a ring: positive when counter-clockwise. */
function signedArea(ring: readonly Position[]): number {
  let sum = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const [x0, y0] = ring[index];
    const [x1, y1] = ring[(index + 1) % ring.length];
    // Relative to the first point, so large projected coordinates keep precision.
    sum += (x0 - ring[0][0]) * (y1 - ring[0][1]) - (x1 - ring[0][0]) * (y0 - ring[0][1]);
  }
  return sum;
}

/** Whether a ring covers ground: a vertical wall seen from above does not. */
function hasArea(ring: readonly CityPoint[]): boolean {
  let size = 0;
  for (const [x, y] of ring) {
    size = Math.max(size, Math.abs(x - ring[0][0]), Math.abs(y - ring[0][1]));
  }
  return Math.abs(signedArea(ring)) > size * size * 1e-6;
}

/** A face as GeoJSON polygon rings: closed, exterior counter-clockwise, holes clockwise. */
function polygonRings(face: CityFace): Position[][] | null {
  if (!hasArea(face.rings[0])) return null;
  return face.rings
    .filter((ring, index) => index === 0 || hasArea(ring))
    .map((ring, index) => {
      const flat: Position[] = ring.map(([x, y]) => [x, y]);
      if (signedArea(flat) > 0 !== (index === 0)) flat.reverse();
      return [...flat, [...flat[0]]];
    });
}

type Unite = (polygons: Footprint[]) => Footprint | null;

const uniteAll: Unite = (polygons) =>
  union({
    type: "FeatureCollection",
    features: polygons.map((geometry) => ({ type: "Feature", properties: {}, geometry })),
  })?.geometry ?? null;

interface Merged {
  geometry: Footprint | null;
  /** True when something was left out, or two pieces could not be joined. */
  partial: boolean;
}

/** The polygons of both footprints side by side, without merging them. */
function sideBySide(first: Footprint, second: Footprint): MultiPolygon {
  const polygons = (item: Footprint) =>
    item.type === "Polygon" ? [item.coordinates] : item.coordinates;
  return { type: "MultiPolygon", coordinates: [...polygons(first), ...polygons(second)] };
}

/**
 * Merge polygons into one footprint. When they can't be merged all at once, they
 * are merged by halves, so one bad polygon costs only itself and the work stays
 * close to linear. Halves that can't be joined are both kept, side by side, so
 * their polygons may overlap.
 *
 * @param polygons - The polygons, at least one.
 * @param unite - The union; throws or returns null when it can't merge.
 * @returns The footprint, and whether it is less than a full merge.
 */
export function mergeFootprints(polygons: Footprint[], unite: Unite = uniteAll): Merged {
  const attempt = (items: Footprint[]) => {
    try {
      return unite(items);
    } catch {
      return null;
    }
  };
  if (polygons.length === 1) return { geometry: polygons[0], partial: false };
  const whole = attempt(polygons);
  if (whole) return { geometry: whole, partial: false };
  let partial = false;
  const byHalves = (items: Footprint[]): Footprint | null => {
    // A polygon the union can't read on its own is the bad one.
    if (items.length === 1) return attempt([items[0], items[0]]);
    const middle = Math.ceil(items.length / 2);
    const first = byHalves(items.slice(0, middle));
    const second = byHalves(items.slice(middle));
    if (!first || !second) {
      partial = true;
      return first ?? second;
    }
    const joined = attempt([first, second]);
    if (joined) return joined;
    partial = true;
    return sideBySide(first, second);
  };
  return { geometry: byHalves(polygons), partial };
}

/** The faces merged into one footprint, empty when they cover nothing or can't be merged. */
function mergeFaces(faces: readonly CityFace[]): Merged {
  const none: Merged = { geometry: null, partial: false };
  if (faces.length > MAX_UNION_FACES) return none;
  const polygons = faces.map(polygonRings).filter((rings): rings is Position[][] => rings !== null);
  if (polygons.length === 0) return none;
  return mergeFootprints(polygons.map((coordinates) => ({ type: "Polygon", coordinates })));
}

/** The convex hull of the points in XY, or null when they cover no area. */
function convexHull(points: readonly CityPoint[]): Polygon | null {
  const sorted = points.map(([x, y]) => [x, y]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o: Position, a: Position, b: Position) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (input: Position[]) => {
    const out: Position[] = [];
    for (const point of input) {
      while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], point) <= 0) {
        out.pop();
      }
      out.push(point);
    }
    out.pop();
    return out;
  };
  const ring = [...half(sorted), ...half([...sorted].reverse())];
  if (ring.length < 3) return null;
  return { type: "Polygon", coordinates: [[...ring, [...ring[0]]]] };
}

/** A level of detail as a number: the specification writes `X` or `X.Y`; others rank last. */
export function lodRank(lod: string | null): number {
  return lod !== null && /^\d(\.\d)?$/.test(lod) ? Number(lod) : -1;
}

export interface FootprintResult {
  geometry: Footprint | null;
  lod: string | null;
  hull: boolean;
  partial: boolean;
}

function footprintOf(object: CityObject): FootprintResult {
  const geometries = [...object.geometries]
    .filter((geometry) => geometry.faces.length > 0)
    .sort((a, b) => lodRank(b.lod) - lodRank(a.lod));
  if (geometries.length === 0) return { geometry: null, lod: null, hull: false, partial: false };
  const atRank = (rank: number) => geometries.filter((item) => lodRank(item.lod) === rank);
  const ground = (faces: CityFace[]) => faces.filter((face) => face.semantic === "GroundSurface");
  const withGround = geometries.find((item) => ground(item.faces).length > 0);
  const highest = atRank(lodRank(geometries[0].lod));
  const sources: [string | null, CityFace[]][] = [];
  // One LoD 0 representation at a time: `0.3`, `0.2` and so on down to `0`.
  const lod0Ranks = new Set(
    geometries.map((item) => lodRank(item.lod)).filter((rank) => rank >= 0 && rank < 1),
  );
  for (const rank of lod0Ranks) {
    const items = atRank(rank);
    sources.push([items[0].lod, items.flatMap((item) => item.faces)]);
  }
  if (withGround) {
    const same = atRank(lodRank(withGround.lod));
    sources.push([withGround.lod, same.flatMap((item) => ground(item.faces))]);
  }
  sources.push([highest[0].lod, highest.flatMap((item) => item.faces)]);
  for (const [lod, faces] of sources) {
    const { geometry, partial } = mergeFaces(faces);
    if (geometry) return { geometry, lod, hull: false, partial };
  }
  const points = highest.flatMap((item) => item.faces.flatMap((face) => face.rings.flat()));
  const hull = convexHull(points);
  return { geometry: hull, lod: highest[0].lod, hull: hull !== null, partial: false };
}

type Range = [number, number];

function widen(range: Range | undefined, [low, high]: Range): Range {
  return range ? [Math.min(range[0], low), Math.max(range[1], high)] : [low, high];
}

interface ParentLinks {
  groups: string[];
  others: string[];
}

/** Every object's parent links, told apart once for the whole model. */
function parentLinks(byId: ReadonlyMap<string, CityObject>): Map<string, ParentLinks> {
  const isGroup = (id: string) => byId.get(id)?.type === "CityObjectGroup";
  return new Map(
    [...byId.values()].map(({ id, parents }) => {
      // Missing and repeated ids are dropped first, so they don't use up the limits.
      const known = [...new Set(parents)].filter((parent) => byId.has(parent));
      return [
        id,
        { groups: known.filter(isGroup), others: known.filter((parent) => !isGroup(parent)) },
      ];
    }),
  );
}

/** An object's ancestors, each once. */
function ancestorsOf(
  object: CityObject,
  byId: ReadonlyMap<string, CityObject>,
  links: ReadonlyMap<string, ParentLinks>,
): CityObject[] {
  const seen = new Set([object.id]);
  const out: CityObject[] = [];
  const others: string[] = [];
  const groups: string[] = [];
  // Added one by one: a long list spread into `push` overflows the stack.
  const append = (queue: string[], ids: readonly string[]) => {
    for (const id of ids.slice(0, MAX_PARENT_LINKS - queue.length)) queue.push(id);
  };
  const enqueue = (id: string) => {
    append(others, links.get(id)!.others);
    append(groups, links.get(id)!.groups);
  };
  enqueue(object.id);
  let other = 0;
  let group = 0;
  while (out.length < MAX_ANCESTORS && (other < others.length || group < groups.length)) {
    const parent = byId.get(other < others.length ? others[other++] : groups[group++])!;
    if (seen.has(parent.id)) continue;
    seen.add(parent.id);
    out.push(parent);
    enqueue(parent.id);
  }
  return out;
}

/** The properties of a feature: its attributes, never overwriting the fixed fields. */
export function cityProperties(
  attributes: Record<string, unknown>,
  fixed: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fixed };
  for (const [name, value] of Object.entries(attributes)) {
    let key = name;
    for (let suffix = 1; Object.hasOwn(out, key); suffix += 1) key = `${name}_${suffix}`;
    // Defined, not assigned: an attribute may be named `__proto__`.
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** How long footprints are merged before other work gets a turn, in milliseconds. */
const SLICE_MS = 40;

export interface SliceOptions {
  /** Stops the work between two objects, rejecting with the signal's reason. */
  signal?: AbortSignal;
  /** Called before each pause and once at the end, with the objects done so far. */
  onProgress?: (done: number, total: number) => void;
  /** How long to work between pauses, in milliseconds. */
  sliceMs?: number;
}

/**
 * Run `work` on every item, pausing between slices so the page can repaint and
 * the run can be cancelled. One item's work is never split.
 */
export async function inSlices<T>(
  items: readonly T[],
  work: (item: T) => void,
  { signal, onProgress, sliceMs = SLICE_MS }: SliceOptions = {},
): Promise<void> {
  const total = items.length;
  const pause = async (done: number) => {
    onProgress?.(done, total);
    await new Promise((resolve) => setTimeout(resolve, 0));
    signal?.throwIfAborted();
  };
  // Before any work, so the progress shows and an early cancel counts.
  await pause(0);
  let started = Date.now();
  for (const [index, item] of items.entries()) {
    work(item);
    if (Date.now() - started >= sliceMs) {
      await pause(index + 1);
      started = Date.now();
    }
  }
  // A cancel during the last slice is only seen after another pause.
  await new Promise((resolve) => setTimeout(resolve, 0));
  signal?.throwIfAborted();
  onProgress?.(total, total);
}

/**
 * {@link cityJsonFeatures} for the UI thread: footprints, the slow part, are
 * merged in slices (see {@link inSlices}).
 *
 * @param model - The parsed model.
 * @param options - Cancellation, progress and slice length.
 * @returns The extruded and flat features.
 */
export async function cityJsonFeaturesInSlices(
  model: CityJsonModel,
  options: SliceOptions = {},
): Promise<CityJsonFeatures> {
  const footprints = new Map<string, FootprintResult>();
  await inSlices(
    model.objects,
    (object) => {
      if (object.type !== "TINRelief") footprints.set(object.id, footprintOf(object));
    },
    options,
  );
  return cityJsonFeatures(model, footprints);
}

export interface CityHeights {
  /**
   * Each object's lowest and highest Z, its children's included: of their
   * faces, or of their lines and points when none of them has a face.
   */
  ranges: Map<string, Range>;
  /** The lowest Z of anything in the model; Infinity when it has nothing. */
  lowest: number;
  /**
   * The lowest Z of the topmost object each object is part of, its own when it
   * is part of none. A group's members are not parts of the group.
   */
  grounds: Map<string, number>;
  /** Objects whose volume is in their parts. */
  standsInParts: Set<string>;
}

/** Whether an object has faces that rise: what makes a part stand for its parent. */
function hasRisingFaces(object: CityObject, range: Range | undefined): boolean {
  return !!range && range[1] > range[0] && object.geometries.some((item) => item.faces.length > 0);
}

/**
 * The heights of a model's objects.
 *
 * @param model - The parsed model.
 * @param hasVolume - Whether a part draws a volume; by default, whether its faces rise.
 */
export function cityJsonHeights(
  model: CityJsonModel,
  hasVolume: (object: CityObject, range: Range | undefined) => boolean = hasRisingFaces,
): CityHeights {
  const byId = new Map(model.objects.map((object) => [object.id, object]));
  const links = parentLinks(byId);
  const ancestors = new Map(
    model.objects.map((object) => [object.id, ancestorsOf(object, byId, links)]),
  );

  // Each object's own points, passed up to everything it is part of. Lines and
  // points are kept apart: a sign above a roof doesn't make the building taller.
  const ofFaces = new Map<string, Range>();
  const ofWires = new Map<string, Range>();
  let lowest = Infinity;
  for (const object of model.objects) {
    let faces: Range | undefined;
    let wires: Range | undefined;
    for (const geometry of object.geometries) {
      for (const face of geometry.faces) {
        for (const ring of face.rings) {
          for (const point of ring) faces = widen(faces, [point[2], point[2]]);
        }
      }
      for (const line of [...geometry.lines, geometry.points]) {
        for (const point of line) wires = widen(wires, [point[2], point[2]]);
      }
    }
    lowest = Math.min(lowest, faces?.[0] ?? Infinity, wires?.[0] ?? Infinity);
    for (const target of [object, ...ancestors.get(object.id)!]) {
      if (faces) ofFaces.set(target.id, widen(ofFaces.get(target.id), faces));
      if (wires) ofWires.set(target.id, widen(ofWires.get(target.id), wires));
    }
  }
  // Faces win: lines and points only give a range to objects without faces.
  const ranges = new Map<string, Range>(ofWires);
  for (const [id, range] of ofFaces) ranges.set(id, range);

  const grounds = new Map<string, number>();
  for (const object of model.objects) {
    let ground = ranges.get(object.id)?.[0];
    if (ground === undefined) continue;
    for (const parent of ancestors.get(object.id)!) {
      const low = ranges.get(parent.id)?.[0];
      if (parent.type !== "CityObjectGroup" && low !== undefined) ground = Math.min(ground, low);
    }
    grounds.set(object.id, ground);
  }

  // An outline whose volume is in its parts stays flat, or it would hide them.
  // Parts nest, so a part's volume counts for everything above it through parts.
  const standsInParts = new Set<string>();
  for (const object of model.objects) {
    if (!PART_TYPES.has(object.type) || !hasVolume(object, ranges.get(object.id))) continue;
    const queue = [...object.parents];
    while (queue.length) {
      const id = queue.pop()!;
      if (standsInParts.has(id)) continue;
      standsInParts.add(id);
      const parent = byId.get(id);
      if (!parent || !PART_TYPES.has(parent.type)) continue;
      for (const next of parent.parents) queue.push(next);
    }
  }
  return { ranges, lowest, grounds, standsInParts };
}

/**
 * Build the footprint features of a city model, in the model's coordinates.
 * `TINRelief` objects are terrain, not footprints, and are left out.
 *
 * @param model - The parsed model.
 * @param footprints - Footprints already built, by object id.
 * @returns The extruded and flat features.
 */
export function cityJsonFeatures(
  model: CityJsonModel,
  footprints: ReadonlyMap<string, FootprintResult> = new Map(
    model.objects
      .filter((object) => object.type !== "TINRelief")
      .map((object) => [object.id, footprintOf(object)]),
  ),
): CityJsonFeatures {
  const { ranges, grounds, standsInParts } = cityJsonHeights(
    model,
    (object, range) => !!footprints.get(object.id)?.geometry && hasRisingFaces(object, range),
  );

  const volumes: CityFeature[] = [];
  const flat: CityFeature[] = [];
  let hulls = 0;
  let partials = 0;
  for (const object of model.objects) {
    if (object.type === "TINRelief") continue;
    const footprint = footprints.get(object.id)!;
    if (footprint.hull) hulls += 1;
    if (footprint.partial) partials += 1;
    const range = ranges.get(object.id);
    const ground = grounds.get(object.id);
    const feature: CityFeature = {
      type: "Feature",
      id: object.id,
      geometry: footprint.geometry,
      properties: cityProperties(object.attributes, {
        id: object.id,
        type: object.type,
        parent: object.parents.join(", ") || null,
        lod: footprint.lod,
        z_min: range?.[0] ?? null,
        z_max: range?.[1] ?? null,
        height: range ? range[1] - range[0] : 0,
        base_height: range && ground !== undefined ? range[0] - ground : 0,
        roof_height: range && ground !== undefined ? range[1] - ground : 0,
      }),
    };
    const stands = STANDING_TYPES.has(object.type) && !standsInParts.has(object.id);
    (stands ? volumes : flat).push(feature);
  }
  return {
    volumes: { type: "FeatureCollection", features: volumes },
    flat: { type: "FeatureCollection", features: flat },
    hulls,
    partials,
  };
}
