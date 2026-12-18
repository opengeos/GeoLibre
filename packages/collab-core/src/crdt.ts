// Op-level (CRDT) model of a collaborative project (#3530).
//
// The whole-snapshot protocol sends the entire project on every edit and the
// relay keeps whichever snapshot arrived last, so two people editing at once
// overwrite each other. Here the project lives in a Yjs document instead, and
// every edit becomes a small update that merges with concurrent ones:
//
//   fields      Y.Map  every top-level project key except `layers`
//   layers      Y.Map  layer id -> Y.Map of that layer's properties
//   layerOrder  Y.Array of layer ids, bottom to top as in `project.layers`
//
// Plain objects become nested Y.Maps at any depth, so two people changing
// different properties of one layer's style both keep their change. Arrays
// and scalars are single values (last writer wins on that one value), with one
// exception: a layer's `geojson` FeatureCollection is stored feature by
// feature, so concurrent edits to different features of one layer merge too.
// Each feature is itself one value: two people editing the same feature at
// once (even different attributes of it) resolve to one of the two edits.
//
//   geojson     Y.Map  { meta: Y.Map, features: Y.Map key -> feature, order: Y.Array key }
//
// The model is schema-light on purpose. It knows that a project has `layers`
// with string ids and that a layer's `geojson` may be a FeatureCollection, and
// nothing else, so a new project field syncs without touching this file. Both
// relays and the app share it, which is why it lives in collab-core and keeps
// to plain ES2022 (no DOM).

import * as Y from "yjs";
import {
  MAX_UPDATE_CHUNK_BYTES,
  splitUpdateBytes,
  type BinaryUpdateFrame,
  type UpdateChunk,
} from "./crdt-binary";
import {
  extractFeatureHeads,
  extractFeatureId,
  hasDistinctFeatureVersions,
  isFeatureRevision,
  isValidRevisionTimestamp,
  normalizeVersionFrontier,
  sameVersionFrontier,
  type FeatureAuthor,
  type FeatureConflict,
  type FeatureConflictResolution,
  type FeatureConflictResolutionResult,
  type FeatureRevision,
  type ObservedFeatureVersions,
  type ObservedLayerFeatures,
} from "./feature-conflicts";

export { CRDT_BINARY_FEATURE, CRDT_FEATURE } from "./protocol";
export * from "./crdt-binary";
export * from "./feature-conflicts";

export const ROOT_FIELDS = "fields";
export const ROOT_LAYERS = "layers";
export const ROOT_LAYER_ORDER = "layerOrder";

const FC_META = "meta";
const FC_FEATURES = "features";
const FC_ORDER = "order";
/**
 * Prefix for revision entries stored directly on a FeatureCollection's `geojson`
 * `Y.Map`. Storing each revision as an independent key on the pre-existing
 * `geojson` map avoids any concurrent child-map creation race on legacy
 * collections while keeping revisions inside `project.layers` for locked-layer
 * enforcement (#4184).
 */
const FC_REV_PREFIX = "rev:";

function revEntryKey(versionId: string): string {
  return `${FC_REV_PREFIX}${versionId}`;
}

function normalizeRevisionTimestamp(now?: number): number {
  return isValidRevisionTimestamp(now) ? now : Date.now();
}

function hasOwnKey(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function createNullProtoRecord<T>(source?: Record<string, T>): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (source) {
    for (const key of Object.keys(source)) {
      if (hasOwnKey(source, key)) out[key] = source[key];
    }
  }
  return out;
}

type JsonObject = Record<string, unknown>;

/** A project-shaped value: any object, optionally with a `layers` array. */
export type ProjectRecord = JsonObject;

/** Options for {@link ProjectDoc.write} and {@link ProjectDoc.writeChanges}. */
export interface ProjectWriteOptions {
  /**
   * Top-level keys this writer neither writes nor deletes. A client leaves out
   * participant-local state (its camera, its plugin activation) this way
   * without erasing the copy a peer or a migrated snapshot put in the doc.
   */
  ignore?: ReadonlySet<string>;
  /**
   * Author metadata for feature-level version tracking and conflict detection (#4184).
   * When provided on incremental writes, edited and deleted features record causal
   * revisions so concurrent edits to the same feature are preserved rather than
   * silently overwritten.
   */
  author?: FeatureAuthor;
  /**
   * Participant's last observed feature keys and version frontiers (from
   * {@link ProjectDoc.captureObservedFeatureVersions}).
   */
  observedVersions?: ObservedFeatureVersions;
  /** Override epoch-ms timestamp for deterministic testing; defaults to `Date.now()`. */
  now?: number;
}

/** Result returned by {@link ProjectDoc.writeChanges}. */
export interface WriteChangesResult {
  /** Number of feature-level concurrent-edit conflicts detected during this write. */
  conflictsDetected: number;
  /**
   * Updated observed feature versions reflecting only the writes applied by this
   * call (leaving layers/features with pending remote updates untouched).
   */
  nextObservedVersions: ObservedFeatureVersions;
}

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Structural equality over JSON-like values. Keys whose value is `undefined`
 * count as absent, matching how the project serializes.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as JsonObject;
  const bo = b as JsonObject;
  let aCount = 0;
  for (const key of Object.keys(ao)) {
    if (ao[key] === undefined) continue;
    aCount += 1;
    if (!Object.prototype.hasOwnProperty.call(bo, key) || !deepEqual(ao[key], bo[key])) {
      return false;
    }
  }
  let bCount = 0;
  for (const key of Object.keys(bo)) {
    if (bo[key] !== undefined) bCount += 1;
  }
  return aCount === bCount;
}

/** A key's value when it is an own property of `value`, else undefined. */
function own(value: JsonObject, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined;
}

/**
 * Set an own, enumerable property. Plain assignment of a remote-chosen key
 * such as `__proto__` would replace the object's prototype instead.
 */
function setOwn(target: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Copy a JSON-like value so the document never aliases an object the caller
 * may still hold. Object keys whose value is `undefined` are dropped.
 */
function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    const out: JsonObject = {};
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry !== undefined) setOwn(out, key, cloneJson(entry));
    }
    return out;
  }
  return value;
}

/** Build an (unintegrated) Y.Map mirroring a plain object, recursively. */
function objectToYMap(value: JsonObject): Y.Map<unknown> {
  const map = new Y.Map<unknown>();
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (entry === undefined) continue;
    map.set(key, isPlainObject(entry) ? objectToYMap(entry) : cloneJson(entry));
  }
  return map;
}

/** Bring `map` in line with `value`, touching only the keys that differ. */
function syncMap(map: Y.Map<unknown>, value: JsonObject): void {
  for (const key of Array.from(map.keys())) {
    if (own(value, key) === undefined) map.delete(key);
  }
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined) syncField(map, key, value[key]);
  }
}

/** Read any stored value back into plain JSON. */
function readValue(value: unknown): unknown {
  if (value instanceof Y.Map) {
    if (isFeatureCollectionMap(value)) return readFeatureCollection(value);
    const out: JsonObject = {};
    value.forEach((entry, key) => {
      setOwn(out, key, readValue(entry));
    });
    return out;
  }
  if (value instanceof Y.Array) {
    return value.toArray().map(readValue);
  }
  if (value instanceof Y.Text) {
    return value.toString();
  }
  if (value instanceof Y.AbstractType) {
    return safeJson(value.toJSON());
  }
  return safeJson(value);
}

/** Values already checked by {@link safeJson} (they are immutable). */
const checked = new WeakSet<object>();

const MAX_SAFE_JSON_DEPTH = 64;

/**
 * A stored JSON value with no object whose prototype is not
 * `Object.prototype`. lib0 decodes a remote `__proto__` key by assignment,
 * which sets the decoded object's prototype; such a value is rebuilt with own
 * properties. Clean values (the normal case) are returned as they are, and a
 * checked value is not walked again.
 */
function safeJson(value: unknown): unknown {
  if (typeof value !== "object" || value === null || checked.has(value)) return value;
  return isCleanJson(value, new WeakSet(), 0) ? value : rebuildJson(value, new WeakSet(), 0);
}

function isCleanJson(value: unknown, seen: WeakSet<object>, depth: number): boolean {
  if (typeof value !== "object" || value === null || checked.has(value)) return true;
  if (depth > MAX_SAFE_JSON_DEPTH || seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      // Coordinate arrays: numbers all the way down, nothing to check.
      if (value.every((entry) => typeof entry === "number")) {
        checked.add(value);
        return true;
      }
      for (const entry of value) if (!isCleanJson(entry, seen, depth + 1)) return false;
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return false;
      for (const key of Object.keys(value)) {
        if (!isCleanJson((value as JsonObject)[key], seen, depth + 1)) return false;
      }
    }
    checked.add(value);
    return true;
  } finally {
    seen.delete(value);
  }
}

function rebuildJson(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return null;
  if (depth > MAX_SAFE_JSON_DEPTH) {
    console.warn(`[collab] truncated nested JSON value deeper than ${MAX_SAFE_JSON_DEPTH} levels`);
    return null;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => rebuildJson(entry, seen, depth + 1));
    const out: JsonObject = {};
    for (const key of Object.keys(value)) {
      setOwn(out, key, rebuildJson((value as JsonObject)[key], seen, depth + 1));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Bring one key of `map` in line with `next`. */
function syncField(map: Y.Map<unknown>, key: string, next: unknown): void {
  const current = map.get(key);
  if (isPlainObject(next)) {
    if (current instanceof Y.Map && !isFeatureCollectionMap(current)) syncMap(current, next);
    else map.set(key, objectToYMap(next));
  } else if (current instanceof Y.AbstractType || !deepEqual(current, next)) {
    map.set(key, cloneJson(next));
  }
}

// -- FeatureCollections -------------------------------------------------------

function isFeatureCollectionValue(value: unknown): value is JsonObject & { features: unknown[] } {
  return (
    isPlainObject(value) && value.type === "FeatureCollection" && Array.isArray(value.features)
  );
}

function isFeatureCollectionMap(map: Y.Map<unknown>): boolean {
  // The generic writer never creates a Y.Array, so an `order` array is an
  // unambiguous marker of the feature-by-feature encoding.
  return map.get(FC_ORDER) instanceof Y.Array && map.get(FC_FEATURES) instanceof Y.Map;
}

interface FeatureCollectionParts {
  meta: Y.Map<unknown>;
  features: Y.Map<unknown>;
  order: Y.Array<string>;
}

function featureCollectionParts(map: Y.Map<unknown>): FeatureCollectionParts {
  return {
    meta: map.get(FC_META) as Y.Map<unknown>,
    features: map.get(FC_FEATURES) as Y.Map<unknown>,
    order: map.get(FC_ORDER) as Y.Array<string>,
  };
}

function setRevisionEntry(geojson: Y.Map<unknown>, rev: FeatureRevision): void {
  geojson.set(revEntryKey(rev.versionId), rev);
}

function deleteRevisionEntry(geojson: Y.Map<unknown>, versionId: string): void {
  geojson.delete(revEntryKey(versionId));
}

function readRevisionsByFeatureKey(geojson: Y.Map<unknown>): Map<string, FeatureRevision[]> {
  const grouped = new Map<string, FeatureRevision[]>();
  geojson.forEach((raw, key) => {
    if (!key.startsWith(FC_REV_PREFIX)) return;
    const clean = safeJson(raw);
    if (!isFeatureRevision(clean)) return;
    const list = grouped.get(clean.featureKey);
    if (list) list.push(clean);
    else grouped.set(clean.featureKey, [clean]);
  });
  return grouped;
}

function captureObservedLayer(
  map: Y.Map<unknown>,
  precomputedRevisions?: Map<string, FeatureRevision[]>,
): ObservedLayerFeatures {
  const { features, order } = featureCollectionParts(map);
  const featureKeys = liveKeys(order, features);
  const featureVersions = createNullProtoRecord<string[]>();
  const grouped = precomputedRevisions ?? readRevisionsByFeatureKey(map);
  for (const [key, list] of grouped) {
    const heads = extractFeatureHeads(list);
    if (heads.length > 0) {
      featureVersions[key] = normalizeVersionFrontier(heads.map((h) => h.versionId));
    }
  }
  return { featureKeys, featureVersions };
}

function readFeatureCollection(map: Y.Map<unknown>): JsonObject {
  const { meta, features, order } = featureCollectionParts(map);
  const out: JsonObject = meta instanceof Y.Map ? (readValue(meta) as JsonObject) : {};
  out.type = "FeatureCollection";
  out.features = liveKeys(order, features).map((key) => safeJson(features.get(key)));
  return out;
}

/**
 * The keys of `order` that still name a live entry, first occurrence only.
 * Concurrent edits can leave a key whose value was deleted, or (for layer
 * moves) the same key twice; readers skip both.
 */
function liveKeys(order: Y.Array<string>, values: { has(key: string): boolean }): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of order.toArray()) {
    if (typeof key !== "string" || seen.has(key) || !values.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/**
 * Delete dead and duplicate keys from `order` (and, when `values` is a Y.Map,
 * values no key references) so that the array matches what readers see. Run
 * inside the write transaction before diffing, so indexes line up.
 */
function compactOrder(order: Y.Array<string>, values: Y.Map<unknown>, pruneValues: boolean): void {
  const raw = order.toArray();
  const keep = new Set<string>();
  const drop: number[] = [];
  raw.forEach((key, index) => {
    if (typeof key !== "string" || keep.has(key) || !values.has(key)) drop.push(index);
    else keep.add(key);
  });
  for (let i = drop.length - 1; i >= 0; i -= 1) {
    // Merge runs so a large cleanup stays a handful of operations.
    let start = drop[i];
    let count = 1;
    while (i > 0 && drop[i - 1] === start - 1) {
      start -= 1;
      count += 1;
      i -= 1;
    }
    order.delete(start, count);
  }
  if (pruneValues) {
    for (const key of Array.from(values.keys())) {
      if (!keep.has(key)) values.delete(key);
    }
  }
}

/** Length of the common prefix and suffix of two lists under `same`. */
function commonEnds<A, B>(
  a: readonly A[],
  b: readonly B[],
  same: (x: A, y: B) => boolean,
): { prefix: number; suffix: number } {
  const max = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < max && same(a[prefix], b[prefix])) prefix += 1;
  let suffix = 0;
  while (suffix < max - prefix && same(a[a.length - 1 - suffix], b[b.length - 1 - suffix])) {
    suffix += 1;
  }
  return { prefix, suffix };
}

function writeFeatureCollection(
  parent: Y.Map<unknown>,
  key: string,
  value: JsonObject & { features: unknown[] },
  newKey: () => string,
): void {
  let map = parent.get(key);
  if (!(map instanceof Y.Map) || !isFeatureCollectionMap(map)) {
    map = new Y.Map<unknown>();
    parent.set(key, map);
    const fresh = map as Y.Map<unknown>;
    fresh.set(FC_META, new Y.Map<unknown>());
    fresh.set(FC_FEATURES, new Y.Map<unknown>());
    fresh.set(FC_ORDER, new Y.Array<string>());
  }
  // A peer may have removed or replaced `meta`; recreate it rather than fail.
  if (!((map as Y.Map<unknown>).get(FC_META) instanceof Y.Map)) {
    (map as Y.Map<unknown>).set(FC_META, new Y.Map<unknown>());
  }
  const { meta, features, order } = featureCollectionParts(map as Y.Map<unknown>);
  const { features: nextFeatures, ...rest } = value;
  delete rest.type;
  syncMap(meta, rest);

  compactOrder(order, features, true);
  const keys = order.toArray();
  const current = keys.map((k) => features.get(k));
  const { prefix, suffix } = commonEnds(
    current,
    nextFeatures,
    (a, b) => a === b || deepEqual(a, b),
  );
  const oldEnd = current.length - suffix;
  const newEnd = nextFeatures.length - suffix;
  const segments = matchMiddle(current, nextFeatures, prefix, oldEnd, newEnd);
  // Walk the segments last to first so the indexes of earlier ones stay valid.
  for (let s = segments.length - 1; s >= 0; s -= 1) {
    const { oldStart, oldStop, newStart, newStop, anchor } = segments[s];
    // An anchor matched by GeoJSON id may still have been edited.
    if (anchor && !deepEqual(current[anchor[0]], nextFeatures[anchor[1]])) {
      features.set(keys[anchor[0]], cloneJson(nextFeatures[anchor[1]]));
    }
    const paired = pairable(current, nextFeatures, oldStart, oldStop, newStart, newStop);
    // Pair old and new features position by position: an edit in place keeps
    // the feature's key, so a concurrent edit to the same feature resolves on
    // one value and an edit to a neighbour is not disturbed.
    for (let i = 0; i < paired; i += 1) {
      if (!deepEqual(current[oldStart + i], nextFeatures[newStart + i])) {
        features.set(keys[oldStart + i], cloneJson(nextFeatures[newStart + i]));
      }
    }
    const removed = oldStop - oldStart - paired;
    if (removed > 0) {
      for (let i = oldStart + paired; i < oldStop; i += 1) features.delete(keys[i]);
      order.delete(oldStart + paired, removed);
    }
    if (newStop - newStart > paired) {
      const inserted: string[] = [];
      for (let i = newStart + paired; i < newStop; i += 1) {
        const featureKey = newKey();
        features.set(featureKey, cloneJson(nextFeatures[i]));
        inserted.push(featureKey);
      }
      order.insert(oldStart + paired, inserted);
    }
  }
}

/** A feature's GeoJSON `id`, when it has a usable one. */
function featureId(feature: unknown): string | null {
  if (!isPlainObject(feature)) return null;
  const id = feature.id;
  if (typeof id === "string" && id) return `s:${id}`;
  if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
  return null;
}

/**
 * How many leading positions of a changed run pair up as edits in place.
 * Two features that both carry (different) GeoJSON ids are different
 * features, so pairing stops there and the rest are removed and inserted.
 */
function pairable(
  current: readonly unknown[],
  next: readonly unknown[],
  oldStart: number,
  oldStop: number,
  newStart: number,
  newStop: number,
): number {
  const max = Math.min(oldStop - oldStart, newStop - newStart);
  let paired = 0;
  while (paired < max) {
    const a = featureId(current[oldStart + paired]);
    const b = featureId(next[newStart + paired]);
    if (a !== null && b !== null && a !== b) break;
    paired += 1;
  }
  return paired;
}

interface Segment {
  oldStart: number;
  oldStop: number;
  newStart: number;
  newStop: number;
  /** The matched old/new pair that ends this run (absent for the last run). */
  anchor?: [number, number];
}

/**
 * Split the changed middle of a feature list into the runs between features
 * that survive unchanged, so those keep their keys. Unchanged features are
 * matched greedily, in order, by their JSON; the cost is linear in the size of
 * the middle (each candidate list is walked once, by a cursor), which is
 * small for an ordinary edit.
 */
function matchMiddle(
  current: readonly unknown[],
  next: readonly unknown[],
  start: number,
  oldEnd: number,
  newEnd: number,
): Segment[] {
  const segments: Segment[] = [];
  if (oldEnd - start > 0 && newEnd - start > 0) {
    const byJson = new Map<string, { indexes: number[]; at: number }>();
    // A feature with a GeoJSON id matches by id (an edited feature keeps its
    // key even if it moved); one without matches by its whole JSON.
    const fingerprint = (feature: unknown) => featureId(feature) ?? `j:${JSON.stringify(feature)}`;
    for (let i = start; i < oldEnd; i += 1) {
      const json = fingerprint(current[i]);
      const bucket = byJson.get(json);
      if (bucket) bucket.indexes.push(i);
      else byJson.set(json, { indexes: [i], at: 0 });
    }
    let oldCursor = start;
    let newCursor = start;
    for (let j = start; j < newEnd; j += 1) {
      const bucket = byJson.get(fingerprint(next[j]));
      if (!bucket) continue;
      while (bucket.at < bucket.indexes.length && bucket.indexes[bucket.at] < oldCursor) {
        bucket.at += 1;
      }
      if (bucket.at >= bucket.indexes.length) continue;
      const i = bucket.indexes[bucket.at];
      bucket.at += 1;
      segments.push({
        oldStart: oldCursor,
        oldStop: i,
        newStart: newCursor,
        newStop: j,
        anchor: [i, j],
      });
      oldCursor = i + 1;
      newCursor = j + 1;
    }
    segments.push({ oldStart: oldCursor, oldStop: oldEnd, newStart: newCursor, newStop: newEnd });
  } else {
    segments.push({ oldStart: start, oldStop: oldEnd, newStart: start, newStop: newEnd });
  }
  return segments;
}

// -- Layers ------------------------------------------------------------------

function layerId(layer: unknown): string | null {
  return isPlainObject(layer) && typeof layer.id === "string" && layer.id ? layer.id : null;
}

/** Layers keyed by id, first occurrence of each id only. */
function layersById(layers: unknown): Map<string, JsonObject> {
  const byId = new Map<string, JsonObject>();
  for (const layer of Array.isArray(layers) ? layers : []) {
    const id = layerId(layer);
    if (id && !byId.has(id)) byId.set(id, layer as JsonObject);
  }
  return byId;
}

function syncLayer(
  map: Y.Map<unknown>,
  layer: JsonObject,
  newKey: () => string,
  skipGeojson = false,
): void {
  for (const key of Array.from(map.keys())) {
    if (own(layer, key) === undefined) map.delete(key);
  }
  for (const key of Object.keys(layer)) {
    const next = layer[key];
    if (next === undefined) continue;
    if (key === "geojson" && isFeatureCollectionValue(next)) {
      // The same collection object the document last wrote or read for this
      // layer: skip the per-feature comparison (a style edit on a big layer).
      if (!skipGeojson) writeFeatureCollection(map, key, next, newKey);
    } else {
      syncField(map, key, next);
    }
  }
}

// -- Three-way writes ------------------------------------------------------------

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || deepEqual(a, b);
}

/**
 * Apply to `map` only what changed from `base` to `next`, leaving every key
 * the writer did not touch as the document has it (a peer may have changed
 * it since `base` was read).
 */
function patchMap(map: Y.Map<unknown>, next: JsonObject, base: JsonObject): void {
  const keys = new Set([...Object.keys(base), ...Object.keys(next)]);
  for (const key of keys) patchField(map, key, own(next, key), own(base, key));
}

function patchField(map: Y.Map<unknown>, key: string, next: unknown, base: unknown): void {
  if (sameValue(next, base)) return;
  if (next === undefined) {
    map.delete(key);
    return;
  }
  const current = map.get(key);
  if (
    isPlainObject(next) &&
    isPlainObject(base) &&
    current instanceof Y.Map &&
    !isFeatureCollectionMap(current)
  ) {
    patchMap(current, next, base);
  } else {
    syncField(map, key, next);
  }
}

interface PatchFeatureOptions {
  author?: FeatureAuthor;
  observedLayer?: ObservedLayerFeatures;
  /** Optional pre-indexed revisions for this layer (shallow-cloned before mutating). */
  cachedRevisions?: Map<string, FeatureRevision[]>;
  now: number;
  newVersionId: () => string;
}

interface PatchFeatureResult {
  conflictsDetected: number;
  nextObserved?: ObservedLayerFeatures;
  updatedRevisions?: Map<string, FeatureRevision[]>;
}

function patchLayer(
  map: Y.Map<unknown>,
  layer: JsonObject,
  base: JsonObject,
  newKey: () => string,
  featureOptions?: PatchFeatureOptions,
): PatchFeatureResult {
  let result: PatchFeatureResult = { conflictsDetected: 0 };
  const keys = new Set([...Object.keys(base), ...Object.keys(layer)]);
  for (const key of keys) {
    const next = own(layer, key);
    const before = own(base, key);
    const current = map.get(key);
    if (
      key === "geojson" &&
      isFeatureCollectionValue(next) &&
      isFeatureCollectionValue(before) &&
      current instanceof Y.Map &&
      isFeatureCollectionMap(current)
    ) {
      if (!sameValue(next, before)) {
        result = patchFeatureCollection(current, next, before, newKey, featureOptions);
      }
      continue;
    }
    if (key === "geojson" && isFeatureCollectionValue(next) && !sameValue(next, before)) {
      writeFeatureCollection(map, key, next, newKey);
      const written = map.get(key);
      if (written instanceof Y.Map && isFeatureCollectionMap(written)) {
        result = { conflictsDetected: 0, nextObserved: captureObservedLayer(written) };
      }
      continue;
    }
    patchField(map, key, next, before);
  }
  return result;
}

/**
 * Apply the feature edits that turn `base` into `next` to the document's
 * collection: edited features keep their keys, removed ones are deleted, and
 * new ones go in after the feature that preceded them. When `options.author`
 * is provided, concurrent edits against an outdated observed version are
 * preserved as competing feature revisions rather than silently overwriting
 * the shared value (#4184).
 */
function patchFeatureCollection(
  map: Y.Map<unknown>,
  next: JsonObject & { features: unknown[] },
  base: JsonObject & { features: unknown[] },
  newKey: () => string,
  options?: PatchFeatureOptions,
): PatchFeatureResult {
  // A peer may have removed or replaced `meta`; recreate it rather than fail.
  if (!(map.get(FC_META) instanceof Y.Map)) map.set(FC_META, new Y.Map<unknown>());
  const { meta, features, order } = featureCollectionParts(map);
  const { features: nextFeatures, ...nextRest } = next;
  const { features: baseFeatures, ...baseRest } = base;
  delete nextRest.type;
  delete baseRest.type;
  patchMap(meta, nextRest, baseRest);

  compactOrder(order, features, true);
  // Find a base feature's key in the document: by identity, else by its JSON
  // (the store's copies are rarely the document's objects). The JSON index is
  // built once, on the first miss, so a large layer costs O(N), not O(k·N).
  const byValue = new Map<unknown, string>();
  features.forEach((value, key) => byValue.set(value, key));
  let byJson: Map<string, string> | null = null;
  const keyOf = (value: unknown): string | undefined => {
    const exact = byValue.get(value);
    if (exact !== undefined) return exact;
    if (!byJson) {
      byJson = new Map();
      for (const [candidate, key] of byValue) {
        const json = JSON.stringify(candidate);
        if (!byJson.has(json)) byJson.set(json, key);
      }
    }
    return byJson.get(JSON.stringify(value));
  };

  const author = options?.author;
  const observedLayer = options?.observedLayer;
  const observedKeys =
    observedLayer && observedLayer.featureKeys.length === baseFeatures.length
      ? observedLayer.featureKeys
      : null;
  const resolveBaseKey = (baseIndex: number): string | undefined =>
    observedKeys ? observedKeys[baseIndex] : keyOf(baseFeatures[baseIndex]);

  const revisionsByKey = author
    ? options?.cachedRevisions
      ? new Map(options.cachedRevisions)
      : readRevisionsByFeatureKey(map)
    : new Map<string, FeatureRevision[]>();
  const nextFeatureVersions = createNullProtoRecord<string[]>(observedLayer?.featureVersions);
  let conflictsDetected = 0;

  /**
   * Check whether writing `nextFeature` (or `null` for deletion) to `key` is
   * compatible with the writer's last observed version. Returns `"apply"` when
   * safe to update `features`/`order`, `"conflict"` when a concurrent peer
   * write was detected (the competing revision is recorded without replacing
   * the shared feature), or `"noop"` when the peer already converged to the
   * exact same value.
   *
   * Note on deletion tombstones (`feature: null`): each deleted feature retains
   * one lightweight tombstone entry in `geojson` so stale or offline editors
   * still detect edit-vs-delete conflicts until superseded or the layer is
   * removed. Superseded revisions are removed immediately on every sequential
   * write and resolution; horizon-based tombstone compaction is left as a
   * future optimization.
   */
  const recordFeatureWrite = (
    key: string,
    nextFeature: unknown,
    baseFeature: unknown,
    orderIndex: number,
  ): "apply" | "conflict" | "noop" => {
    const normalizedNext = nextFeature === null ? null : (cloneJson(nextFeature) as JsonObject);
    if (!author || !options) {
      return features.has(key) ? "apply" : "noop";
    }
    const rawRevs = revisionsByKey.get(key) ?? [];
    const currentHeads = extractFeatureHeads(rawRevs);
    const currentHeadIds = currentHeads.map((h) => h.versionId);
    const observedIds =
      observedLayer && hasOwnKey(observedLayer.featureVersions, key)
        ? observedLayer.featureVersions[key]
        : [];
    const hasExistingConflict = hasDistinctFeatureVersions(currentHeads, deepEqual);
    const versionsMatch = sameVersionFrontier(currentHeadIds, observedIds);
    const docHasKey = features.has(key);
    const docFeature = docHasKey ? safeJson(features.get(key)) : null;
    // Compare the live shared feature against the writer's observed baseFeature:
    // - If an unversioned peer changed X -> Y and the writer already saw Y
    //   before editing Y -> Z, baseFeature === Y === docFeature (sequential!).
    // - If an unversioned peer changed X -> Y while the writer still had stale
    //   baseFeature === X (with or without an earlier tracked head), docFeature
    //   !== baseFeature (concurrent conflict, preserving Y!).
    const docChangedWithoutRev =
      !hasExistingConflict && versionsMatch && !deepEqual(docFeature, baseFeature);

    if (!hasExistingConflict && versionsMatch && !docChangedWithoutRev) {
      for (const oldId of currentHeadIds) deleteRevisionEntry(map, oldId);
      const rev: FeatureRevision = {
        versionId: options.newVersionId(),
        featureKey: key,
        baseVersion: currentHeadIds[0] ?? null,
        supersedes: normalizeVersionFrontier(currentHeadIds),
        feature: normalizedNext,
        orderIndex,
        author: { ...author },
        timestamp: options.now,
      };
      setRevisionEntry(map, rev);
      revisionsByKey.set(key, [rev]);
      if (normalizedNext === null) delete nextFeatureVersions[key];
      else nextFeatureVersions[key] = [rev.versionId];
      return "apply";
    }

    // Convergent concurrent edit/delete: peer already reached the exact same result.
    if (
      !docChangedWithoutRev &&
      currentHeads.length > 0 &&
      currentHeads.every((head) => deepEqual(head.feature, normalizedNext))
    ) {
      return "noop";
    }
    if (docChangedWithoutRev && deepEqual(docFeature, normalizedNext)) {
      return "noop";
    }

    let updatedHeads = [...currentHeads];
    let priorSupersededIds: string[] = [];
    if (docChangedWithoutRev) {
      // A legacy peer changed or deleted the feature without advancing the
      // revision frontier: replace any stale tracked head with a synthetic peer
      // revision (empty displayName so UI renders a localized fallback) so both
      // pre-resolution versions survive.
      priorSupersededIds = normalizeVersionFrontier(currentHeadIds);
      for (const oldId of priorSupersededIds) deleteRevisionEntry(map, oldId);
      const peerRev: FeatureRevision = {
        versionId: options.newVersionId(),
        featureKey: key,
        baseVersion: priorSupersededIds[0] ?? null,
        supersedes: priorSupersededIds,
        feature: docFeature === null ? null : (cloneJson(docFeature) as JsonObject),
        orderIndex,
        author: { clientId: "peer", displayName: "", color: "#888888" },
        timestamp: Math.max(0, options.now - 1),
      };
      setRevisionEntry(map, peerRev);
      updatedHeads = [peerRev];
    }

    const currentHeadSet = new Set(updatedHeads.map((h) => h.versionId));
    const ownSupersededIds = docChangedWithoutRev
      ? priorSupersededIds
      : hasExistingConflict
        ? updatedHeads.filter((h) => h.author.clientId === author.clientId).map((h) => h.versionId)
        : observedIds.filter((id) => !currentHeadSet.has(id));
    for (const oldId of ownSupersededIds) deleteRevisionEntry(map, oldId);

    const competingRev: FeatureRevision = {
      versionId: options.newVersionId(),
      featureKey: key,
      baseVersion: observedIds[0] ?? null,
      supersedes: normalizeVersionFrontier(ownSupersededIds),
      feature: normalizedNext,
      orderIndex,
      author: { ...author },
      timestamp: options.now,
    };
    setRevisionEntry(map, competingRev);
    const remainingHeads = updatedHeads.filter((h) => !ownSupersededIds.includes(h.versionId));
    remainingHeads.push(competingRev);
    revisionsByKey.set(key, remainingHeads);

    // If updating this author's candidate made all competing heads converge to
    // the exact same value, apply that agreed value to the shared feature in
    // the same transaction so the map never stays stuck on an outdated value.
    if (!hasDistinctFeatureVersions(remainingHeads, deepEqual)) {
      if (normalizedNext === null) delete nextFeatureVersions[key];
      else {
        nextFeatureVersions[key] = normalizeVersionFrontier(remainingHeads.map((h) => h.versionId));
      }
      return "apply";
    }

    conflictsDetected += 1;
    return "conflict";
  };

  // Ids of base features a peer deleted: a move of one of them must not bring
  // it back.
  const goneIds = new Set<string>();

  const { prefix, suffix } = commonEnds(baseFeatures, nextFeatures, sameValue);
  const oldEnd = baseFeatures.length - suffix;
  const newEnd = nextFeatures.length - suffix;
  const segments = matchMiddle(baseFeatures, nextFeatures, prefix, oldEnd, newEnd);
  const nextFeatureKeys: (string | undefined)[] | null = observedKeys
    ? new Array<string | undefined>(nextFeatures.length)
    : null;
  if (nextFeatureKeys && observedKeys) {
    for (let i = 0; i < prefix; i += 1) nextFeatureKeys[i] = observedKeys[i];
    for (let i = 0; i < suffix; i += 1) {
      nextFeatureKeys[nextFeatures.length - suffix + i] =
        observedKeys[baseFeatures.length - suffix + i];
    }
  }

  interface RawRemoval {
    oldIdx: number;
    key: string | undefined;
    id: string | null;
  }
  interface RawInsertionRun {
    afterBaseIdx: number;
    newIndexes: number[];
  }
  const rawRemovals: RawRemoval[] = [];
  const rawInsertions: RawInsertionRun[] = [];

  for (const { oldStart, oldStop, newStart, newStop, anchor } of segments) {
    if (anchor) {
      const key = resolveBaseKey(anchor[0]);
      if (nextFeatureKeys && key !== undefined) nextFeatureKeys[anchor[1]] = key;
      if (key !== undefined && !deepEqual(baseFeatures[anchor[0]], nextFeatures[anchor[1]])) {
        const outcome = recordFeatureWrite(
          key,
          nextFeatures[anchor[1]],
          baseFeatures[anchor[0]],
          anchor[0],
        );
        if (outcome === "apply") features.set(key, cloneJson(nextFeatures[anchor[1]]));
      }
    }
    const paired = pairable(baseFeatures, nextFeatures, oldStart, oldStop, newStart, newStop);
    for (let i = 0; i < paired; i += 1) {
      const key = resolveBaseKey(oldStart + i);
      if (nextFeatureKeys && key !== undefined) nextFeatureKeys[newStart + i] = key;
      if (key !== undefined && !deepEqual(baseFeatures[oldStart + i], nextFeatures[newStart + i])) {
        const outcome = recordFeatureWrite(
          key,
          nextFeatures[newStart + i],
          baseFeatures[oldStart + i],
          oldStart + i,
        );
        if (outcome === "apply") features.set(key, cloneJson(nextFeatures[newStart + i]));
      }
    }
    for (let i = oldStart + paired; i < oldStop; i += 1) {
      rawRemovals.push({
        oldIdx: i,
        key: resolveBaseKey(i),
        id: featureId(baseFeatures[i]),
      });
    }
    if (newStop - newStart > paired) {
      const newIndexes: number[] = [];
      for (let i = newStart + paired; i < newStop; i += 1) newIndexes.push(i);
      rawInsertions.push({ afterBaseIdx: oldStart + paired - 1, newIndexes });
    }
  }

  // Recognize reordered features (an unmatched removal paired with an unmatched
  // insertion of the same GeoJSON id or identical content) BEFORE recording
  // deletions so a stale reorder preserves the peer's edited feature without
  // creating a fake deletion conflict or duplicate feature.
  const movedOldIndexes = new Set<number>();
  const movedNewToOld = new Map<number, RawRemoval>();
  if (rawRemovals.length > 0 && rawInsertions.length > 0) {
    interface RemovalBucket {
      items: RawRemoval[];
      at: number;
    }
    const removalsById = new Map<string, RemovalBucket>();
    const removalsByJson = new Map<string, RemovalBucket>();
    for (const rem of rawRemovals) {
      if (rem.id !== null) {
        const bucket = removalsById.get(rem.id);
        if (bucket) bucket.items.push(rem);
        else removalsById.set(rem.id, { items: [rem], at: 0 });
      } else {
        const json = JSON.stringify(baseFeatures[rem.oldIdx]);
        const bucket = removalsByJson.get(json);
        if (bucket) bucket.items.push(rem);
        else removalsByJson.set(json, { items: [rem], at: 0 });
      }
    }
    for (const run of rawInsertions) {
      for (const newIdx of run.newIndexes) {
        const id = featureId(nextFeatures[newIdx]);
        let matched: RawRemoval | undefined;
        if (id !== null) {
          const bucket = removalsById.get(id);
          if (bucket && bucket.at < bucket.items.length) matched = bucket.items[bucket.at++];
        } else {
          const json = JSON.stringify(nextFeatures[newIdx]);
          const bucket = removalsByJson.get(json);
          if (bucket && bucket.at < bucket.items.length) matched = bucket.items[bucket.at++];
        }
        if (matched) {
          movedOldIndexes.add(matched.oldIdx);
          movedNewToOld.set(newIdx, matched);
        }
      }
    }
  }

  const removed = new Set<string>();
  const orderRemoved = new Set<string>();
  for (const rem of rawRemovals) {
    if (movedOldIndexes.has(rem.oldIdx)) continue;
    const { key, oldIdx, id } = rem;
    if (key === undefined || !features.has(key)) {
      if (id) goneIds.add(id);
      if (key !== undefined) {
        recordFeatureWrite(key, null, baseFeatures[oldIdx], oldIdx);
      }
      continue;
    }
    const outcome = recordFeatureWrite(key, null, baseFeatures[oldIdx], oldIdx);
    if (outcome === "apply") {
      removed.add(key);
      orderRemoved.add(key);
    }
  }

  /** The key of the nearest base feature at or before `index` still live in order. */
  const anchorBefore = (index: number): string | undefined => {
    for (let i = index; i >= 0; i -= 1) {
      const key = resolveBaseKey(i);
      if (key !== undefined && features.has(key) && !orderRemoved.has(key)) return key;
    }
    return undefined;
  };

  const insertions: { after: string | undefined; keys: string[] }[] = [];
  for (const run of rawInsertions) {
    const keys: string[] = [];
    for (const newIdx of run.newIndexes) {
      const move = movedNewToOld.get(newIdx);
      if (move) {
        const { oldIdx, key } = move;
        if (key !== undefined && features.has(key)) {
          if (!deepEqual(baseFeatures[oldIdx], nextFeatures[newIdx])) {
            const outcome = recordFeatureWrite(
              key,
              nextFeatures[newIdx],
              baseFeatures[oldIdx],
              oldIdx,
            );
            if (outcome === "apply") features.set(key, cloneJson(nextFeatures[newIdx]));
          }
          orderRemoved.add(key);
          keys.push(key);
          if (nextFeatureKeys) nextFeatureKeys[newIdx] = key;
        } else if (key !== undefined && !deepEqual(baseFeatures[oldIdx], nextFeatures[newIdx])) {
          recordFeatureWrite(key, nextFeatures[newIdx], baseFeatures[oldIdx], oldIdx);
        }
        continue;
      }
      const id = featureId(nextFeatures[newIdx]);
      if (id && goneIds.has(id)) continue;
      const featureKey = newKey();
      features.set(featureKey, cloneJson(nextFeatures[newIdx]));
      keys.push(featureKey);
      if (nextFeatureKeys) nextFeatureKeys[newIdx] = featureKey;
    }
    if (keys.length) insertions.push({ after: anchorBefore(run.afterBaseIdx), keys });
  }
  // A moved feature with an id shows up as a removal plus an insertion; if
  // its removal came after the insertion was planned, drop that insertion.
  const droppedInsertKeys = new Set<string>();
  if (goneIds.size) {
    for (const insertion of insertions) {
      insertion.keys = insertion.keys.filter((key) => {
        const id = featureId(features.get(key));
        if (id && goneIds.has(id)) {
          features.delete(key);
          droppedInsertKeys.add(key);
          return false;
        }
        return true;
      });
    }
  }
  // Order removals (true deletes + moved keys) in one backward pass (runs merged).
  if (orderRemoved.size) {
    const keys = order.toArray();
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      if (!orderRemoved.has(keys[i])) continue;
      let start = i;
      while (start > 0 && orderRemoved.has(keys[start - 1])) start -= 1;
      order.delete(start, i - start + 1);
      i = start;
    }
    for (const key of removed) features.delete(key);
  }
  // Insertions (and moved keys at their new positions) after their anchors.
  if (insertions.length) {
    const index = new Map<string, number>();
    order.toArray().forEach((key, i) => index.set(key, i));
    const placed = insertions
      .filter((insertion) => insertion.keys.length)
      .map((insertion, seq) => ({
        at: insertion.after === undefined ? 0 : (index.get(insertion.after) ?? -1) + 1,
        keys: insertion.keys,
        seq,
      }))
      // Same position: insert the later run first so the earlier one ends up
      // in front of it.
      .sort((x, y) => y.at - x.at || y.seq - x.seq);
    for (const { at, keys } of placed) order.insert(at, keys);
  }

  let nextObserved: ObservedLayerFeatures;
  if (nextFeatureKeys) {
    const resolvedKeys = nextFeatureKeys.filter(
      (k): k is string => typeof k === "string" && !droppedInsertKeys.has(k),
    );
    nextObserved = {
      featureKeys: resolvedKeys,
      featureVersions: nextFeatureVersions,
    };
  } else {
    nextObserved = captureObservedLayer(map);
  }
  return {
    conflictsDetected,
    nextObserved,
    ...(author ? { updatedRevisions: revisionsByKey } : {}),
  };
}

/**
 * Bring `order` in line with the writer's layer order where the writer moved
 * layers, keeping layers only the document has (a peer's additions) next to
 * the layer they follow there.
 */
function patchLayerOrder(
  order: Y.Array<string>,
  layers: Y.Map<unknown>,
  nextIds: readonly string[],
  baseIds: readonly string[],
): void {
  compactOrder(order, layers, false);
  const live = order.toArray();
  const present = new Set(live);
  const local = new Set(nextIds);
  let desired: string[];
  if (
    sameValue(
      nextIds.filter((id) => baseIds.includes(id)),
      baseIds.filter((id) => local.has(id)),
    )
  ) {
    // No local move: keep the document's order and only place layers the
    // writer added (not yet in the order) after the layer before them.
    desired = [...live];
    nextIds.forEach((id, index) => {
      if (present.has(id) || !layers.has(id)) return;
      const before = nextIds
        .slice(0, index)
        .reverse()
        .find((other) => desired.includes(other));
      desired.splice(before === undefined ? 0 : desired.indexOf(before) + 1, 0, id);
    });
  } else {
    desired = nextIds.filter((id) => layers.has(id));
    live.forEach((id, index) => {
      if (local.has(id)) return;
      const before = live
        .slice(0, index)
        .reverse()
        .find((other) => desired.includes(other));
      desired.splice(before === undefined ? 0 : desired.indexOf(before) + 1, 0, id);
    });
  }
  const { prefix, suffix } = commonEnds(live, desired, (a, b) => a === b);
  const oldEnd = live.length - suffix;
  const newEnd = desired.length - suffix;
  if (oldEnd > prefix) order.delete(prefix, oldEnd - prefix);
  if (newEnd > prefix) order.insert(prefix, desired.slice(prefix, newEnd));
}

/**
 * A project mirrored into a Yjs document, with diff-based writes and cached
 * reads.
 *
 * {@link write} compares the given project with the document and records only
 * the differences, so calling it with the full project after every store
 * change produces small updates. {@link read} rebuilds the project, reusing the
 * previous object for every layer no update touched, so a consumer comparing
 * layers by reference (the map's layer sync) only redraws what changed.
 *
 * Immutability contract: values passed to `write` and returned by `read` are
 * treated as immutable, like Zustand store state. Both remember objects by
 * identity to skip unchanged layers and fields, so mutating one in place and
 * writing it again records nothing. Replace an object to change it.
 */
interface WriteFrame {
  transaction: Y.Transaction | null;
  foreign: { fields: Set<string>; layers: Set<string> };
}

export class ProjectDoc {
  readonly doc: Y.Doc;
  readonly fields: Y.Map<unknown>;
  readonly layers: Y.Map<Y.Map<unknown>>;
  readonly layerOrder: Y.Array<string>;
  private featureCounter = 0;
  private versionCounter = 0;
  /**
   * Random per-instance prefix for feature keys, so two wrappers over one
   * document (a reconnect, a hot reload) never mint the same key.
   */
  private readonly keyNonce = Math.floor(Math.random() * 2 ** 32).toString(36);
  /**
   * Per layer, an object known to equal the document's copy of it: the one a
   * read produced or a write recorded. A write handed that same object again
   * skips the comparison, and a read returns it again. Any change to the
   * layer in the document (local or remote) drops the entry.
   */
  private readonly layerCache = new Map<string, { map: Y.Map<unknown>; value: JsonObject }>();
  /** The same, per top-level field. */
  private readonly fieldCache = new Map<string, unknown>();
  /** Per layer, the FeatureCollection object known to equal the document's. */
  private readonly geojsonCache = new Map<string, unknown>();
  /** Per layer, cached revision entries indexed by featureKey; dropped when geojson changes. */
  private readonly revisionIndexCache = new Map<string, Map<string, FeatureRevision[]>>();
  private readonly onLayers: (
    events: Y.YEvent<Y.AbstractType<unknown>>[],
    t: Y.Transaction,
  ) => void;
  private readonly onFields: (
    events: Y.YEvent<Y.AbstractType<unknown>>[],
    t: Y.Transaction,
  ) => void;

  /**
   * One frame per running `write` (a write can re-enter from an update
   * handler): its transaction once open, and the keys any other transaction
   * changed while it ran, which it must then not cache.
   */
  private readonly writeFrames: WriteFrame[] = [];
  private destroyed = false;

  constructor(doc: Y.Doc = new Y.Doc()) {
    this.doc = doc;
    this.fields = doc.getMap<unknown>(ROOT_FIELDS);
    this.layers = doc.getMap<Y.Map<unknown>>(ROOT_LAYERS);
    this.layerOrder = doc.getArray<string>(ROOT_LAYER_ORDER);
    this.onLayers = (events, transaction) => this.invalidate(events, transaction, "layers");
    this.onFields = (events, transaction) => this.invalidate(events, transaction, "fields");
    this.layers.observeDeep(this.onLayers);
    this.fields.observeDeep(this.onFields);
  }

  private assertLive(): void {
    if (this.destroyed) throw new TypeError("This ProjectDoc has been destroyed.");
  }

  /**
   * Stop observing the document and drop the caches (the doc lives on). The
   * wrapper cannot be used afterwards: without its observers its caches
   * would go stale.
   */
  destroy(): void {
    this.destroyed = true;
    this.layers.unobserveDeep(this.onLayers);
    this.fields.unobserveDeep(this.onFields);
    this.layerCache.clear();
    this.fieldCache.clear();
    this.geojsonCache.clear();
    this.revisionIndexCache.clear();
  }

  /**
   * Drop the cache entries of every top-level key a batch of events touched,
   * noting the keys changed by anything but the running `write`.
   */
  private invalidate(
    events: Y.YEvent<Y.AbstractType<unknown>>[],
    transaction: Y.Transaction,
    root: "fields" | "layers",
  ): void {
    const record = (key: string, geojson: boolean) => {
      if (root === "fields") {
        this.fieldCache.delete(key);
      } else {
        this.layerCache.delete(key);
        // A style edit leaves the layer's collection as it was.
        if (geojson) {
          this.geojsonCache.delete(key);
          this.revisionIndexCache.delete(key);
        }
      }
      for (const frame of this.writeFrames) {
        if (transaction !== frame.transaction) frame.foreign[root].add(key);
      }
    };
    for (const event of events) {
      if (event.path.length === 0) {
        for (const key of event.keys.keys()) record(key, true);
      } else if (event.path.length === 1 && root === "layers") {
        record(String(event.path[0]), event.keys.has("geojson"));
      } else {
        record(String(event.path[0]), root === "layers" && event.path[1] === "geojson");
      }
    }
  }

  /** Whether the document holds no project yet. */
  isEmpty(): boolean {
    return this.fields.size === 0 && this.layers.size === 0 && this.layerOrder.length === 0;
  }

  /** A key for a new feature, unique across every client of the document. */
  private newFeatureKey = (): string => {
    this.featureCounter += 1;
    return `${this.doc.clientID.toString(36)}.${this.keyNonce}.${this.featureCounter.toString(36)}`;
  };

  /** A version id for a feature revision, unique across every client of the document. */
  private newVersionId = (): string => {
    this.versionCounter += 1;
    return `v.${this.doc.clientID.toString(36)}.${this.keyNonce}.${this.versionCounter.toString(36)}`;
  };

  /**
   * Record the differences between `project` and the document in one
   * transaction tagged with `origin` (which an undo manager filters on).
   *
   * The diff is against the document, not against what the writer last saw,
   * so a key or layer missing from `project` is deleted. A client must
   * therefore write only once it holds the session's state (after its first
   * sync), or into an empty document; writing a stale or empty project
   * otherwise deletes what it lacks.
   *
   * Called inside a transaction the caller opened, the write joins it and
   * takes that transaction's origin (Yjs keeps the outermost one), and the
   * identity shortcuts are skipped, since the caller may have changed the
   * document in the same transaction.
   */
  write(project: ProjectRecord, origin: unknown = null, options: ProjectWriteOptions = {}): void {
    const ignore = options.ignore;
    const writtenFields: [string, unknown][] = [];
    const writtenLayers: [string, JsonObject][] = [];
    this.assertLive();
    // `_transaction` is Yjs's open-transaction slot (checked against
    // yjs 13.6.33). If an upgrade renamed it, `nested` would read true and
    // only switch the identity shortcuts off; "writes correctly inside a
    // caller's transaction" in tests/collab-crdt.test.ts covers the other way.
    const nested = this.doc._transaction !== null;
    const frame: WriteFrame = {
      transaction: null,
      foreign: { fields: new Set<string>(), layers: new Set<string>() },
    };
    this.writeFrames.push(frame);
    try {
      this.doc.transact((transaction) => {
        frame.transaction = transaction;
        for (const key of Array.from(this.fields.keys())) {
          if (key !== "layers" && !ignore?.has(key) && own(project, key) === undefined) {
            this.fields.delete(key);
          }
        }
        for (const key of Object.keys(project)) {
          if (key === "layers" || ignore?.has(key)) continue;
          const next = project[key];
          if (next === undefined) continue;
          if (!nested && this.fieldCache.has(key) && this.fieldCache.get(key) === next) continue;
          syncField(this.fields, key, next);
          writtenFields.push([key, next]);
        }
        if (ignore?.has("layers")) return;
        const nextLayers = Array.isArray(project.layers) ? project.layers : [];
        const byId = new Map<string, JsonObject>();
        for (const layer of nextLayers) {
          const id = layerId(layer);
          if (id && !byId.has(id)) byId.set(id, layer as JsonObject);
        }
        for (const id of Array.from(this.layers.keys())) {
          if (!byId.has(id)) this.layers.delete(id);
        }
        for (const [id, layer] of byId) {
          const existing = this.layers.get(id);
          const cached = this.layerCache.get(id);
          if (
            !nested &&
            existing instanceof Y.Map &&
            cached?.map === existing &&
            cached.value === layer
          ) {
            continue;
          }
          const sameGeojson =
            !nested &&
            layer.geojson !== undefined &&
            this.geojsonCache.get(id) === layer.geojson &&
            existing instanceof Y.Map;
          if (existing instanceof Y.Map) {
            syncLayer(existing, layer, this.newFeatureKey, sameGeojson);
          } else {
            const map = new Y.Map<unknown>();
            this.layers.set(id, map);
            syncLayer(map, layer, this.newFeatureKey);
          }
          writtenLayers.push([id, layer]);
        }
        compactOrder(this.layerOrder, this.layers as Y.Map<unknown>, false);
        const order = this.layerOrder.toArray();
        const desired = Array.from(byId.keys());
        const { prefix, suffix } = commonEnds(order, desired, (a, b) => a === b);
        const oldEnd = order.length - suffix;
        const newEnd = desired.length - suffix;
        if (oldEnd > prefix) this.layerOrder.delete(prefix, oldEnd - prefix);
        if (newEnd > prefix) this.layerOrder.insert(prefix, desired.slice(prefix, newEnd));
      }, origin);
    } finally {
      this.writeFrames.splice(this.writeFrames.indexOf(frame), 1);
    }
    // Observers ran (and dropped these entries) as the transaction closed, so
    // record what the document now equals only afterwards, and not for a key
    // an update handler changed again in the meantime.
    if (nested) return;
    for (const [key, value] of writtenFields) {
      if (!frame.foreign.fields.has(key)) this.fieldCache.set(key, value);
    }
    for (const [id, value] of writtenLayers) {
      const map = this.layers.get(id);
      if (map instanceof Y.Map && !frame.foreign.layers.has(id)) {
        this.layerCache.set(id, { map, value });
        if (isFeatureCollectionValue(value.geojson)) this.geojsonCache.set(id, value.geojson);
      }
    }
  }

  /**
   * Record only what the writer changed: the differences between `base` (the
   * project the writer last saw, as it read it) and `project`. Unlike
   * {@link write}, anything the writer did not change keeps the document's
   * value, so a peer's edit that arrived after `base` survives even though
   * `project` still holds the older value. A layer a peer deleted is not
   * brought back by an edit to it, and a peer's new layer is kept.
   */
  writeChanges(
    project: ProjectRecord,
    base: ProjectRecord,
    origin: unknown = null,
    options: ProjectWriteOptions = {},
  ): WriteChangesResult {
    this.assertLive();
    const ignore = options.ignore;
    const now = normalizeRevisionTimestamp(options.now);
    const nested = this.doc._transaction !== null;
    const frame: WriteFrame = {
      transaction: null,
      foreign: { fields: new Set<string>(), layers: new Set<string>() },
    };
    const nextObservedVersions = createNullProtoRecord<ObservedLayerFeatures>(
      options.observedVersions,
    );
    const updatedLayerRevisions: Array<[string, Map<string, FeatureRevision[]>]> = [];
    let conflictsDetected = 0;
    this.writeFrames.push(frame);
    try {
      this.doc.transact((transaction) => {
        frame.transaction = transaction;
        const keys = new Set([...Object.keys(base), ...Object.keys(project)]);
        for (const key of keys) {
          if (key === "layers" || ignore?.has(key)) continue;
          patchField(this.fields, key, own(project, key), own(base, key));
        }
        if (ignore?.has("layers")) return;
        const byId = layersById(project.layers);
        const baseById = layersById(base.layers);
        for (const id of baseById.keys()) {
          if (!byId.has(id)) {
            this.layers.delete(id);
            delete nextObservedVersions[id];
          }
        }
        for (const [id, layer] of byId) {
          const before = baseById.get(id);
          if (before && sameValue(before, layer)) continue;
          const existing = this.layers.get(id);
          if (existing instanceof Y.Map) {
            if (before) {
              const observedLayer =
                options.observedVersions && hasOwnKey(options.observedVersions, id)
                  ? options.observedVersions[id]
                  : undefined;
              const existingGeojson = existing.get("geojson");
              const cachedRevisions =
                !nested &&
                options.author &&
                existingGeojson instanceof Y.Map &&
                isFeatureCollectionMap(existingGeojson)
                  ? this.getLayerRevisionIndex(id, existingGeojson)
                  : undefined;
              const patchResult = patchLayer(existing, layer, before, this.newFeatureKey, {
                author: options.author,
                observedLayer,
                cachedRevisions,
                now,
                newVersionId: this.newVersionId,
              });
              conflictsDetected += patchResult.conflictsDetected;
              if (patchResult.nextObserved) {
                nextObservedVersions[id] = patchResult.nextObserved;
              }
              if (patchResult.updatedRevisions) {
                updatedLayerRevisions.push([id, patchResult.updatedRevisions]);
              }
            } else {
              syncLayer(existing, layer, this.newFeatureKey);
              const geojson = existing.get("geojson");
              if (geojson instanceof Y.Map && isFeatureCollectionMap(geojson)) {
                nextObservedVersions[id] = captureObservedLayer(geojson);
              }
            }
          } else if (!before) {
            const map = new Y.Map<unknown>();
            this.layers.set(id, map);
            syncLayer(map, layer, this.newFeatureKey);
            const geojson = map.get("geojson");
            if (geojson instanceof Y.Map && isFeatureCollectionMap(geojson)) {
              nextObservedVersions[id] = captureObservedLayer(geojson);
            }
          }
        }
        patchLayerOrder(
          this.layerOrder,
          this.layers as Y.Map<unknown>,
          Array.from(byId.keys()),
          Array.from(baseById.keys()),
        );
      }, origin);
    } finally {
      this.writeFrames.splice(this.writeFrames.indexOf(frame), 1);
    }
    if (!nested) {
      for (const [id, index] of updatedLayerRevisions) {
        if (!frame.foreign.layers.has(id) && this.layers.get(id) instanceof Y.Map) {
          this.revisionIndexCache.set(id, index);
        }
      }
    }
    return { conflictsDetected, nextObservedVersions };
  }

  private getLayerRevisionIndex(
    layerId: string,
    geojson: Y.Map<unknown>,
  ): Map<string, FeatureRevision[]> {
    // Inside an open outer transaction, deep observers have not invalidated
    // caches yet, so read directly from the live Y.Map.
    if (this.doc._transaction !== null) {
      return readRevisionsByFeatureKey(geojson);
    }
    const cached = this.revisionIndexCache.get(layerId);
    if (cached) return cached;
    const built = readRevisionsByFeatureKey(geojson);
    this.revisionIndexCache.set(layerId, built);
    return built;
  }

  /**
   * Capture each GeoJSON layer's current feature keys (aligned to `read()`'s
   * feature array order) and observed revision frontiers (#4184).
   */
  captureObservedFeatureVersions(): ObservedFeatureVersions {
    this.assertLive();
    const observed = createNullProtoRecord<ObservedLayerFeatures>();
    this.layers.forEach((layerMap, id) => {
      if (!(layerMap instanceof Y.Map)) return;
      const geojson = layerMap.get("geojson");
      if (geojson instanceof Y.Map && isFeatureCollectionMap(geojson)) {
        observed[id] = captureObservedLayer(geojson, this.getLayerRevisionIndex(id, geojson));
      }
    });
    return observed;
  }

  /**
   * Return all active feature-level concurrent-edit conflicts across layers
   * in deterministic layer order (#4184).
   */
  getFeatureConflicts(): FeatureConflict[] {
    this.assertLive();
    const isLayer = (id: string) => this.layers.get(id) instanceof Y.Map;
    const orderedIds = liveKeys(this.layerOrder, this.layers).filter(isLayer);
    const listed = new Set(orderedIds);
    const strays = Array.from(this.layers.keys())
      .filter((id) => !listed.has(id) && isLayer(id))
      .sort();
    const conflicts: FeatureConflict[] = [];
    for (const layerId of [...orderedIds, ...strays]) {
      const layerMap = this.layers.get(layerId) as Y.Map<unknown>;
      const geojson = layerMap.get("geojson");
      if (!(geojson instanceof Y.Map) || !isFeatureCollectionMap(geojson)) continue;
      const grouped = this.getLayerRevisionIndex(layerId, geojson);
      if (grouped.size === 0) continue;
      const { features } = featureCollectionParts(geojson);
      const rawName = layerMap.get("name");
      const layerName = typeof rawName === "string" && rawName.trim() ? rawName : layerId;
      const featureKeys = Array.from(grouped.keys()).sort();
      for (const featureKey of featureKeys) {
        const heads = extractFeatureHeads(grouped.get(featureKey) ?? []);
        if (!hasDistinctFeatureVersions(heads, deepEqual)) continue;
        const currentFeature = features.has(featureKey)
          ? (safeJson(features.get(featureKey)) as JsonObject)
          : null;
        let resolvedFeatureId = extractFeatureId(currentFeature);
        if (resolvedFeatureId === null) {
          for (const head of heads) {
            resolvedFeatureId = extractFeatureId(head.feature);
            if (resolvedFeatureId !== null) break;
          }
        }
        conflicts.push({
          id: `${layerId}:${featureKey}`,
          layerId,
          layerName,
          featureKey,
          featureId: resolvedFeatureId,
          versions: heads,
          currentFeature,
        });
      }
    }
    return conflicts;
  }

  /**
   * Explicitly resolve a feature-level conflict by choosing one competing
   * version (or keeping both as separate features), advancing the feature's
   * revision frontier and clearing the conflict across all participants (#4184).
   */
  resolveFeatureConflict(
    layerId: string,
    featureKey: string,
    resolution: FeatureConflictResolution,
    author: FeatureAuthor,
    origin: unknown = null,
    now = Date.now(),
  ): FeatureConflictResolutionResult {
    this.assertLive();
    const validNow = normalizeRevisionTimestamp(now);
    const layerMap = this.layers.get(layerId);
    if (!(layerMap instanceof Y.Map)) {
      return { resolved: false, reason: "not-found" };
    }
    const geojson = layerMap.get("geojson");
    if (!(geojson instanceof Y.Map) || !isFeatureCollectionMap(geojson)) {
      return { resolved: false, reason: "not-found" };
    }
    const { features, order } = featureCollectionParts(geojson);
    // Read directly from the live map so uncommitted changes inside an outer
    // transaction are always visible before committing a resolution.
    const grouped = readRevisionsByFeatureKey(geojson);
    const heads = extractFeatureHeads(grouped.get(featureKey) ?? []);
    if (!hasDistinctFeatureVersions(heads, deepEqual)) {
      return { resolved: false, reason: "already-resolved" };
    }
    const currentHeadIds = normalizeVersionFrontier(heads.map((h) => h.versionId));
    if (
      resolution.observedVersionIds !== undefined &&
      !sameVersionFrontier(currentHeadIds, resolution.observedVersionIds)
    ) {
      return { resolved: false, reason: "stale" };
    }

    // Detect an unversioned snapshot-mode peer update to the live feature after
    // the conflict was rendered: promote the unseen live value as a candidate
    // revision and require a fresh choice instead of silently overwriting it.
    const liveFeature = features.has(featureKey)
      ? (safeJson(features.get(featureKey)) as JsonObject)
      : null;
    if (
      resolution.observedCurrentFeature !== undefined &&
      !deepEqual(liveFeature, resolution.observedCurrentFeature) &&
      !heads.some((h) => deepEqual(h.feature, liveFeature))
    ) {
      this.doc.transact(() => {
        const orderIndex = order.toArray().indexOf(featureKey);
        const unversionedRev: FeatureRevision = {
          versionId: this.newVersionId(),
          featureKey,
          baseVersion: null,
          supersedes: [],
          feature: liveFeature === null ? null : (cloneJson(liveFeature) as JsonObject),
          ...(orderIndex >= 0 ? { orderIndex } : {}),
          author: { clientId: "peer", displayName: "", color: "#888888" },
          timestamp: validNow,
        };
        setRevisionEntry(geojson, unversionedRev);
      }, origin);
      return { resolved: false, reason: "stale" };
    }

    if (resolution.mode === "choose") {
      const chosen = heads.find((h) => h.versionId === resolution.versionId);
      if (!chosen) return { resolved: false, reason: "already-resolved" };
      const supersededIds = currentHeadIds;
      this.doc.transact(() => {
        for (const id of supersededIds) deleteRevisionEntry(geojson, id);
        const resolvedRev: FeatureRevision = {
          versionId: this.newVersionId(),
          featureKey,
          baseVersion: chosen.versionId,
          supersedes: supersededIds,
          feature: chosen.feature === null ? null : (cloneJson(chosen.feature) as JsonObject),
          ...(chosen.orderIndex !== undefined ? { orderIndex: chosen.orderIndex } : {}),
          author: { ...author },
          timestamp: validNow,
          isResolution: true,
        };
        setRevisionEntry(geojson, resolvedRev);
        if (chosen.feature === null) {
          features.delete(featureKey);
          const keys = order.toArray();
          for (let i = keys.length - 1; i >= 0; i -= 1) {
            if (keys[i] === featureKey) order.delete(i, 1);
          }
        } else {
          features.set(featureKey, cloneJson(chosen.feature));
          const keys = order.toArray();
          if (!keys.includes(featureKey)) {
            const insertAt =
              chosen.orderIndex !== undefined
                ? Math.min(Math.max(0, chosen.orderIndex), keys.length)
                : keys.length;
            order.insert(insertAt, [featureKey]);
          }
        }
      }, origin);
      return { resolved: true };
    }

    // Keep both competing edits as two separate features on the same layer.
    const primary = heads.find((h) => h.versionId === resolution.primaryVersionId);
    const duplicate = heads.find((h) => h.versionId === resolution.duplicateVersionId);
    if (!primary || !duplicate || primary.versionId === duplicate.versionId) {
      return { resolved: false, reason: "invalid-choice" };
    }
    if (primary.feature === null || duplicate.feature === null) {
      return { resolved: false, reason: "invalid-choice" };
    }
    // Supersede ONLY the two chosen heads so any third concurrent head stays
    // preserved in the revision map instead of being silently discarded.
    const supersededIds = normalizeVersionFrontier([primary.versionId, duplicate.versionId]);
    // Deterministic duplicate key makes concurrent Keep-both clicks for the
    // same competing revision idempotent across replicas (2 features, never 3).
    const dupKey = `${featureKey}:dup:${duplicate.versionId}`;
    this.doc.transact(() => {
      for (const id of supersededIds) deleteRevisionEntry(geojson, id);
      const primaryCopy = cloneJson(primary.feature) as JsonObject;
      const duplicateCopy = cloneJson(duplicate.feature) as JsonObject;
      // Avoid duplicate GeoJSON feature IDs on the same layer.
      if (hasOwnKey(duplicateCopy, "id")) {
        delete duplicateCopy.id;
      }
      features.set(featureKey, primaryCopy);
      const keys = order.toArray();
      let primaryIndex = keys.indexOf(featureKey);
      if (primaryIndex === -1) {
        primaryIndex =
          primary.orderIndex !== undefined
            ? Math.min(Math.max(0, primary.orderIndex), keys.length)
            : keys.length;
        order.insert(primaryIndex, [featureKey]);
      }
      features.set(dupKey, duplicateCopy);
      if (!order.toArray().includes(dupKey)) {
        order.insert(primaryIndex + 1, [dupKey]);
      }

      const primaryRev: FeatureRevision = {
        versionId: this.newVersionId(),
        featureKey,
        baseVersion: primary.versionId,
        supersedes: supersededIds,
        feature: cloneJson(primaryCopy) as JsonObject,
        orderIndex: primaryIndex,
        author: { ...author },
        timestamp: validNow,
        isResolution: true,
      };
      const dupRev: FeatureRevision = {
        versionId: this.newVersionId(),
        featureKey: dupKey,
        baseVersion: duplicate.versionId,
        supersedes: [],
        feature: cloneJson(duplicateCopy) as JsonObject,
        orderIndex: primaryIndex + 1,
        author: { ...author },
        timestamp: validNow,
        isResolution: true,
      };
      setRevisionEntry(geojson, primaryRev);
      setRevisionEntry(geojson, dupRev);
    }, origin);
    return { resolved: true };
  }

  /**
   * The project the document currently holds, as plain JSON. It always has a
   * `layers` array, as every GeoLibre project does, and layers without a
   * string `id` are never stored (a project's layers always have one).
   *
   * The caches behind it are invalidated by deep observers, which Yjs runs
   * after shallow ones; read from a deep observer or after the transaction,
   * not from a shallow `observe` callback on these types.
   */
  read(): ProjectRecord {
    this.assertLive();
    const project: JsonObject = {};
    this.fields.forEach((value, key) => {
      if (key === "layers") return;
      if (this.fieldCache.has(key)) {
        setOwn(project, key, this.fieldCache.get(key));
        return;
      }
      const read = readValue(value);
      this.fieldCache.set(key, read);
      setOwn(project, key, read);
    });
    // Only Y.Map entries are layers: a peer could store anything under an id,
    // and one bad entry must not break every read.
    const isLayer = (id: string) => this.layers.get(id) instanceof Y.Map;
    const ids = liveKeys(this.layerOrder, this.layers).filter(isLayer);
    // A layer whose id never reached the order array (it should not happen,
    // but a hand-built doc could) still renders, on top, in a stable order.
    const listed = new Set(ids);
    const strays = Array.from(this.layers.keys())
      .filter((id) => !listed.has(id) && isLayer(id))
      .sort();
    project.layers = [...ids, ...strays].map((id) => this.readLayer(id));
    return project;
  }

  private readLayer(id: string): JsonObject {
    const map = this.layers.get(id) as Y.Map<unknown>;
    const cached = this.layerCache.get(id);
    if (cached && cached.map === map) return cached.value;
    const value = readValue(map) as JsonObject;
    value.id = id;
    this.layerCache.set(id, { map, value });
    if (isFeatureCollectionValue(value.geojson)) this.geojsonCache.set(id, value.geojson);
    return value;
  }
}

/**
 * A per-user undo history over a {@link ProjectDoc}: it records only
 * transactions whose origin is `localOrigin`, so undoing never reverts a
 * collaborator's edit (#3530).
 */
export function createLocalUndoManager(
  project: ProjectDoc,
  localOrigin: unknown,
  captureTimeout = 400,
): Y.UndoManager {
  // Yjs gives an update applied without an origin the origin `null`, so a
  // null (or undefined) local origin would record collaborators' edits too.
  if (localOrigin === null || localOrigin === undefined) {
    throw new TypeError("createLocalUndoManager needs a non-null local origin.");
  }
  // Match the origin by identity: Yjs also tracks an origin whose
  // *constructor* is in trackedOrigins, which a constructor-valued origin
  // would turn into "every plain-object origin".
  const manager: Y.UndoManager = new Y.UndoManager(
    [project.fields, project.layers, project.layerOrder],
    {
      trackedOrigins: new Set([localOrigin]),
      captureTimeout,
      captureTransaction: (transaction) =>
        transaction.origin === localOrigin || transaction.origin === manager,
    },
  );
  return manager;
}

// -- Update framing -------------------------------------------------------------

/** One frame's worth of a document update (base64 JSON transport). */
export interface UpdateFrame {
  update: string;
  chunk?: UpdateChunk;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i += 1) table[B64.charCodeAt(i)] = i;
  return table;
})();

/** Standard (padded) base64 of `bytes`, without depending on `btoa`. */
export function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let line = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    line +=
      B64[(n >> 18) & 63] +
      B64[(n >> 12) & 63] +
      (i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=") +
      (i + 2 < bytes.length ? B64[n & 63] : "=");
    if (line.length >= 8192) {
      parts.push(line);
      line = "";
    }
  }
  parts.push(line);
  return parts.join("");
}

/** Decode standard base64; returns null for malformed input. */
export function decodeBase64(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || text.length % 4 !== 0) return null;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let n = 0;
    for (let j = 0; j < 4; j += 1) {
      const code = text.charCodeAt(i + j);
      const isPad = code === 61 && i + j >= text.length - padding;
      const v = isPad ? 0 : code < 128 ? B64_LOOKUP[code] : -1;
      if (v < 0) return null;
      n = (n << 6) | v;
    }
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

/**
 * Split an update into frames of at most `MAX_UPDATE_CHUNK_BYTES` payload
 * each. A small update is a single frame with no chunk header.
 */
export function splitUpdate(update: Uint8Array, makeId: () => string): UpdateFrame[] {
  return splitUpdateBytes(update, makeId).map(({ update: part, chunk }) =>
    chunk ? { update: encodeBase64(part), chunk } : { update: encodeBase64(part) },
  );
}

export type AssembleResult =
  | { status: "complete"; update: Uint8Array }
  | { status: "pending" }
  | { status: "error"; reason: "malformed" | "too-large" | "out-of-order" };

interface PendingAssembly {
  id: string;
  count: number;
  next: number;
  parts: Uint8Array[];
  bytes: number;
}

/**
 * Reassembles chunked update frames, one stream per sender. Chunks of one
 * update must arrive in order (a WebSocket preserves order), and a sender has
 * at most one update in flight; anything else is reported so the caller can
 * ask the sender to resynchronize instead of applying a corrupt update.
 */
export class UpdateAssembler {
  private readonly pending = new Map<string, PendingAssembly>();

  /** @param maxBytes - Ceiling on one reassembled update. */
  constructor(private readonly maxBytes: number) {}

  push(sender: string, frame: { update?: unknown; chunk?: unknown }): AssembleResult {
    let bytes: Uint8Array | null;
    if (frame.update instanceof Uint8Array) {
      if (frame.update.byteLength > this.maxBytes) {
        this.pending.delete(sender);
        return { status: "error", reason: "too-large" };
      }
      bytes = frame.update;
    } else {
      // Refuse an oversized frame by its text length, before decoding allocates it.
      if (
        typeof frame.update === "string" &&
        frame.update.length > Math.ceil(this.maxBytes / 3) * 4
      ) {
        this.pending.delete(sender);
        return { status: "error", reason: "too-large" };
      }
      bytes = decodeBase64(frame.update);
    }
    if (!bytes) {
      this.pending.delete(sender);
      return { status: "error", reason: "malformed" };
    }
    const chunk = frame.chunk as Partial<UpdateChunk> | undefined;
    const inFlight = this.pending.get(sender);
    // One update at a time per sender: a new update (unchunked, or a first
    // chunk) while another is half received means frames went missing.
    if (inFlight && (chunk === undefined || chunk?.index === 0)) {
      this.pending.delete(sender);
      return { status: "error", reason: "out-of-order" };
    }
    if (chunk === undefined) {
      if (bytes.length === 0) return { status: "error", reason: "malformed" };
      if (bytes.length > this.maxBytes) return { status: "error", reason: "too-large" };
      return { status: "complete", update: bytes };
    }
    const { id, index, count } = chunk ?? {};
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 64 ||
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(count) ||
      (count as number) < 1 ||
      (index as number) < 0 ||
      (index as number) >= (count as number) ||
      // `splitUpdate` fills every chunk but the last, so a chunk of any other
      // size (an empty one in particular) is not ours. This also bounds `count`
      // and the parts a sender can make us hold.
      (count as number) > Math.ceil(this.maxBytes / MAX_UPDATE_CHUNK_BYTES) ||
      ((index as number) < (count as number) - 1
        ? bytes.length !== MAX_UPDATE_CHUNK_BYTES
        : bytes.length === 0 || bytes.length > MAX_UPDATE_CHUNK_BYTES)
    ) {
      this.pending.delete(sender);
      return { status: "error", reason: "malformed" };
    }
    let entry = this.pending.get(sender);
    if (index === 0) {
      entry = { id, count: count as number, next: 0, parts: [], bytes: 0 };
      this.pending.set(sender, entry);
    }
    if (!entry || entry.id !== id || entry.count !== count || entry.next !== index) {
      this.pending.delete(sender);
      return { status: "error", reason: "out-of-order" };
    }
    entry.bytes += bytes.length;
    if (entry.bytes > this.maxBytes) {
      this.pending.delete(sender);
      return { status: "error", reason: "too-large" };
    }
    entry.parts.push(bytes);
    entry.next += 1;
    if (entry.next < entry.count) return { status: "pending" };
    this.pending.delete(sender);
    const update = new Uint8Array(entry.bytes);
    let offset = 0;
    for (const part of entry.parts) {
      update.set(part, offset);
      offset += part.length;
    }
    return { status: "complete", update };
  }

  /** Drop a sender's partial update (it disconnected or resynchronized). */
  forget(sender: string): void {
    this.pending.delete(sender);
  }
}

export { Y };
