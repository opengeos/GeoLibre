// Op-based reversible diffs for GeoJSON FeatureCollections.
//
// Editing a single attribute or vertex in a 100k-feature layer replaces the
// outer FeatureCollection and features array, but 99,999 of the feature
// objects keep the exact same reference. Computing a minimal op-based patch
// lets undo/redo history retain only the modified features (or just their
// before/after properties or geometries) instead of pinning full copies of the
// entire dataset across the history stack.

import type { BBox, Feature, FeatureCollection, GeoJsonProperties, Geometry } from "geojson";

/** In-place property-only update (geometry and id unchanged). */
export interface VectorPropertiesOp {
  readonly kind: "properties";
  readonly index: number;
  readonly before: GeoJsonProperties;
  readonly after: GeoJsonProperties;
}

/** In-place geometry-only update (properties and id unchanged). */
export interface VectorGeometryOp {
  readonly kind: "geometry";
  readonly index: number;
  readonly before: Geometry;
  readonly after: Geometry;
}

/** In-place full feature replacement at a fixed index. */
export interface VectorReplaceFeatureOp {
  readonly kind: "replace";
  readonly index: number;
  readonly before: Feature;
  readonly after: Feature;
}

/** Contiguous splice (insert, delete, or variable-length replacement). */
export interface VectorSpliceFeaturesOp {
  readonly kind: "splice";
  readonly index: number;
  readonly removed: readonly Feature[];
  readonly inserted: readonly Feature[];
}

export type VectorEditOp =
  | VectorPropertiesOp
  | VectorGeometryOp
  | VectorReplaceFeatureOp
  | VectorSpliceFeaturesOp;

/** Reversible op-based patch between two GeoJSON FeatureCollections. */
export interface VectorFeaturePatch {
  readonly beforeCount: number;
  readonly afterCount: number;
  readonly ops: readonly VectorEditOp[];
  /** Number of feature records retained by this patch (for history size budgets). */
  readonly changedFeatureCount: number;
  readonly beforeBbox?: BBox;
  readonly afterBbox?: BBox;
  readonly bboxChanged: boolean;
}

/** Options controlling when {@link computeVectorFeatureDiff} emits a patch. */
export interface VectorDiffOptions {
  /**
   * Maximum ratio of changed features to `max(before.length, after.length)`
   * before falling back to `null` (full snapshot). Defaults to `0.5`.
   */
  maxChangedRatio?: number;
  /**
   * Minimum feature count required before computing an op-based diff. Small
   * collections are cheap to snapshot directly; defaults to `1` so unit tests
   * and small edits can opt in explicitly.
   */
  minFeatures?: number;
}

/** An identity patch indicating two snapshots share identical feature data. */
export const IDENTITY_VECTOR_PATCH: VectorFeaturePatch = Object.freeze({
  beforeCount: -1,
  afterCount: -1,
  ops: Object.freeze([]),
  changedFeatureCount: 0,
  bboxChanged: false,
});

function bboxesEqual(a: BBox | undefined, b: BBox | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Compute a compact, reversible op-based diff between two FeatureCollections.
 *
 * Uses O(N) reference-identity checks (`before.features[i] === after.features[i]`)
 * so unchanged features in large collections are skipped in microseconds.
 * Returns `null` when the change touches more than `maxChangedRatio` of the
 * collection (in which case a full snapshot is already as compact as a diff).
 */
export function computeVectorFeatureDiff(
  before: FeatureCollection,
  after: FeatureCollection,
  options: VectorDiffOptions = {},
): VectorFeaturePatch | null {
  const maxChangedRatio = options.maxChangedRatio ?? 0.5;
  const minFeatures = options.minFeatures ?? 1;
  const beforeFeatures = before.features;
  const afterFeatures = after.features;
  const beforeCount = beforeFeatures.length;
  const afterCount = afterFeatures.length;
  const maxLen = Math.max(beforeCount, afterCount);

  if (maxLen < minFeatures) return null;

  const bboxChanged = !bboxesEqual(before.bbox, after.bbox);

  // Fast path: identical lengths -> inspect index-by-index for minimal in-place ops.
  if (beforeCount === afterCount) {
    const ops: VectorEditOp[] = [];
    const maxAllowed = Math.floor(maxLen * maxChangedRatio);
    for (let i = 0; i < beforeCount; i++) {
      const bf = beforeFeatures[i];
      const af = afterFeatures[i];
      if (bf === af) continue;
      if (ops.length >= maxAllowed && maxLen > 1) return null;
      if (bf.id === af.id && bf.geometry === af.geometry && bboxesEqual(bf.bbox, af.bbox)) {
        ops.push({
          kind: "properties",
          index: i,
          before: bf.properties,
          after: af.properties,
        });
      } else if (
        bf.id === af.id &&
        bf.properties === af.properties &&
        bboxesEqual(bf.bbox, af.bbox)
      ) {
        ops.push({
          kind: "geometry",
          index: i,
          before: bf.geometry,
          after: af.geometry,
        });
      } else {
        ops.push({
          kind: "replace",
          index: i,
          before: bf,
          after: af,
        });
      }
    }
    if (ops.length > maxAllowed && maxLen > 1) return null;
    return {
      beforeCount,
      afterCount,
      ops,
      changedFeatureCount: ops.length,
      ...(bboxChanged ? { beforeBbox: before.bbox, afterBbox: after.bbox } : {}),
      bboxChanged,
    };
  }

  // Variable-length path: trim matching prefix and suffix by reference identity.
  let prefix = 0;
  const minLen = Math.min(beforeCount, afterCount);
  while (prefix < minLen && beforeFeatures[prefix] === afterFeatures[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeFeatures[beforeCount - 1 - suffix] === afterFeatures[afterCount - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = beforeFeatures.slice(prefix, beforeCount - suffix);
  const inserted = afterFeatures.slice(prefix, afterCount - suffix);
  const changedFeatureCount = removed.length + inserted.length;

  // Reject bulk replacements where the splice would store nearly the whole layer.
  if (maxLen > 1 && changedFeatureCount > Math.floor(maxLen * maxChangedRatio)) {
    return null;
  }

  const ops: VectorEditOp[] =
    removed.length > 0 || inserted.length > 0
      ? [{ kind: "splice", index: prefix, removed, inserted }]
      : [];

  return {
    beforeCount,
    afterCount,
    ops,
    changedFeatureCount,
    ...(bboxChanged ? { beforeBbox: before.bbox, afterBbox: after.bbox } : {}),
    bboxChanged,
  };
}

/**
 * Apply a {@link VectorFeaturePatch} forward (`before -> after`) or inversely
 * (`after -> before`), returning a new {@link FeatureCollection} that preserves
 * object identity for every untouched feature.
 */
export function applyVectorFeaturePatch(
  base: FeatureCollection,
  patch: VectorFeaturePatch,
  direction: "forward" | "inverse",
): FeatureCollection {
  if (patch === IDENTITY_VECTOR_PATCH) {
    return base;
  }

  const expectedCount = direction === "forward" ? patch.beforeCount : patch.afterCount;
  if (expectedCount >= 0 && base.features.length !== expectedCount) {
    throw new Error(
      `VectorFeaturePatch ${direction} expected ${expectedCount} features, got ${base.features.length}.`,
    );
  }

  if (patch.ops.length === 0 && !patch.bboxChanged) {
    return base;
  }

  const features = base.features.slice();
  const orderedOps = direction === "forward" ? patch.ops : [...patch.ops].reverse();

  for (const op of orderedOps) {
    switch (op.kind) {
      case "properties": {
        const current = features[op.index];
        features[op.index] = {
          ...current,
          properties: direction === "forward" ? op.after : op.before,
        };
        break;
      }
      case "geometry": {
        const current = features[op.index];
        features[op.index] = {
          ...current,
          geometry: direction === "forward" ? op.after : op.before,
        };
        break;
      }
      case "replace": {
        features[op.index] = direction === "forward" ? op.after : op.before;
        break;
      }
      case "splice": {
        if (direction === "forward") {
          features.splice(op.index, op.removed.length, ...op.inserted);
        } else {
          features.splice(op.index, op.inserted.length, ...op.removed);
        }
        break;
      }
    }
  }

  const next: FeatureCollection = { ...base, features };
  if (patch.bboxChanged) {
    const nextBbox = direction === "forward" ? patch.afterBbox : patch.beforeBbox;
    if (nextBbox !== undefined) {
      next.bbox = nextBbox;
    } else {
      delete next.bbox;
    }
  }
  return next;
}

/**
 * WeakMap associating a delta-compressed history layer stub with the
 * {@link VectorFeaturePatch} needed to reconstruct its `geojson` on undo/redo.
 * Kept out of the layer object so JSON serialization and shallow checks stay clean
 * and entries are GC'd automatically when snapshots fall off the history stack.
 */
const historyLayerPatches = new WeakMap<object, VectorFeaturePatch>();

/** Attach a reversible {@link VectorFeaturePatch} to a history layer stub. */
export function attachHistoryLayerPatch(layerStub: object, patch: VectorFeaturePatch): void {
  historyLayerPatches.set(layerStub, patch);
}

/** Read the {@link VectorFeaturePatch} attached to a history layer stub, if any. */
export function getHistoryLayerPatch(layer: object | undefined): VectorFeaturePatch | undefined {
  return layer ? historyLayerPatches.get(layer) : undefined;
}
