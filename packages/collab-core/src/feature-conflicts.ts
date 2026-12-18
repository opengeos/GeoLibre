// Feature-level concurrent-edit conflict detection and resolution types (#4184).
//
// Kept pure ES2022 with no Yjs or DOM imports so both relays, the CRDT engine,
// and UI components can share these types and causal-frontier helpers without
// pulling Yjs onto the application boot path.

/** Author metadata stamped onto collaborative feature edits. */
export interface FeatureAuthor {
  clientId: string;
  displayName: string;
  color: string;
}

/**
 * One version of a feature stored in the shared CRDT revision map.
 * Each concurrent write adds an entry keyed by its globally unique `versionId`;
 * sequential edits and explicit resolutions supersede (and remove) prior entries.
 */
export interface FeatureRevision {
  versionId: string;
  featureKey: string;
  /** The writer's last observed versionId before this edit, or null for the initial feature. */
  baseVersion: string | null;
  /** Version IDs this revision explicitly supersedes. */
  supersedes: string[];
  /**
   * The GeoJSON Feature snapshot for this version, or `null` when this edit
   * deleted the feature (tombstone for edit-vs-delete conflicts).
   */
  feature: Record<string, unknown> | null;
  /** Position of the feature in the layer's order array when written. */
  orderIndex?: number;
  author: FeatureAuthor;
  /** Epoch-ms timestamp when this revision was created. */
  timestamp: number;
  /** True when created by an explicit conflict resolution. */
  isResolution?: boolean;
}

/**
 * A feature-level conflict where two or more concurrent edits targeted the same
 * feature from diverging observed versions and produced different results.
 */
export interface FeatureConflict {
  /** Stable conflict identifier: `${layerId}:${featureKey}`. */
  id: string;
  layerId: string;
  layerName: string;
  featureKey: string;
  /** GeoJSON `feature.id` if present on any competing version or the current feature. */
  featureId: string | number | null;
  /** Competing pre-resolution versions (always >= 2 with non-identical snapshots). */
  versions: FeatureRevision[];
  /** The feature value currently stored in the shared layer, or null if currently deleted. */
  currentFeature: Record<string, unknown> | null;
}

/** Maximum absolute epoch-ms value supported by ECMAScript `Date` (±8.64e15 ms). */
export const MAX_VALID_TIMESTAMP_MS = 8_640_000_000_000_000;

/** True when `timestamp` is a finite epoch-ms number representable as a valid JS `Date`. */
export function isValidRevisionTimestamp(timestamp: unknown): timestamp is number {
  return (
    typeof timestamp === "number" &&
    Number.isFinite(timestamp) &&
    Math.abs(timestamp) <= MAX_VALID_TIMESTAMP_MS
  );
}

/** Explicit user resolution choice for a feature conflict. */
export type FeatureConflictResolution =
  | {
      mode: "choose";
      versionId: string;
      /**
       * Optional frontier of head version IDs the participant saw when choosing.
       * When provided, resolution returns `{ resolved: false, reason: "stale" }`
       * if concurrent heads changed in the meantime, preventing unseen edits
       * from being silently discarded.
       */
      observedVersionIds?: string[];
      /**
       * Optional snapshot of `conflict.currentFeature` observed when choosing.
       * When provided, resolution detects an unversioned snapshot-peer change to
       * the live feature, promotes it to a competing revision, and returns `"stale"`.
       */
      observedCurrentFeature?: Record<string, unknown> | null;
    }
  | {
      mode: "keep-both";
      primaryVersionId: string;
      duplicateVersionId: string;
      /** Optional observed head frontier guard (same as `mode: "choose"`). */
      observedVersionIds?: string[];
      /** Optional observed live shared feature guard (same as `mode: "choose"`). */
      observedCurrentFeature?: Record<string, unknown> | null;
    };

/** Result of applying an explicit conflict resolution. */
export interface FeatureConflictResolutionResult {
  resolved: boolean;
  reason?: "not-found" | "already-resolved" | "invalid-choice" | "stale";
}

/**
 * Per-layer observed feature keys and version frontiers captured when a
 * participant reads (or writes) the collaborative document.
 */
export interface ObservedLayerFeatures {
  /** Feature keys matching `layer.geojson.features[i]` by index. */
  featureKeys: string[];
  /**
   * Sorted head versionIds observed for each feature key (keys with no prior
   * revision entries are omitted and treated as `[]`).
   */
  featureVersions: Record<string, string[]>;
}

/** Map of `layerId -> ObservedLayerFeatures` representing a participant's last observed state. */
export type ObservedFeatureVersions = Record<string, ObservedLayerFeatures>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validate an untrusted revision entry read from a shared Yjs document. */
export function isFeatureRevision(value: unknown): value is FeatureRevision {
  if (!isPlainRecord(value)) return false;
  if (typeof value.versionId !== "string" || !value.versionId) return false;
  if (typeof value.featureKey !== "string" || !value.featureKey) return false;
  if (value.baseVersion !== null && typeof value.baseVersion !== "string") return false;
  if (
    !Array.isArray(value.supersedes) ||
    !value.supersedes.every((item) => typeof item === "string")
  ) {
    return false;
  }
  if (value.feature !== null && !isPlainRecord(value.feature)) return false;
  if (
    value.orderIndex !== undefined &&
    (typeof value.orderIndex !== "number" ||
      !Number.isInteger(value.orderIndex) ||
      value.orderIndex < 0)
  ) {
    return false;
  }
  if (!isPlainRecord(value.author)) return false;
  if (
    typeof value.author.clientId !== "string" ||
    typeof value.author.displayName !== "string" ||
    typeof value.author.color !== "string"
  ) {
    return false;
  }
  if (!isValidRevisionTimestamp(value.timestamp)) return false;
  if (value.isResolution !== undefined && typeof value.isResolution !== "boolean") return false;
  return true;
}

/** Extract a usable GeoJSON feature `id` (`string | number`), or `null`. */
export function extractFeatureId(feature: unknown): string | number | null {
  if (!isPlainRecord(feature)) return null;
  const id = feature.id;
  if (typeof id === "string" && id.length > 0) return id;
  if (typeof id === "number" && Number.isFinite(id)) return id;
  return null;
}

/**
 * Compute the causal frontier (un-superseded head revisions) for one feature,
 * sorted deterministically by timestamp ascending, then versionId ascending.
 */
export function extractFeatureHeads(revisions: readonly FeatureRevision[]): FeatureRevision[] {
  if (revisions.length === 0) return [];
  const superseded = new Set<string>();
  for (const rev of revisions) {
    for (const oldId of rev.supersedes) superseded.add(oldId);
  }
  const byId = new Map<string, FeatureRevision>();
  for (const rev of revisions) {
    if (superseded.has(rev.versionId)) continue;
    if (!byId.has(rev.versionId)) byId.set(rev.versionId, rev);
  }
  return Array.from(byId.values()).sort(
    (a, b) =>
      a.timestamp - b.timestamp ||
      (a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0),
  );
}

/**
 * True when two or more causal heads disagree on the resulting feature value
 * (using the provided structural equality comparator).
 */
export function hasDistinctFeatureVersions(
  heads: readonly FeatureRevision[],
  isEqual: (a: unknown, b: unknown) => boolean,
): boolean {
  if (heads.length < 2) return false;
  const first = heads[0].feature;
  for (let i = 1; i < heads.length; i += 1) {
    if (!isEqual(first, heads[i].feature)) return true;
  }
  return false;
}

/** Return a sorted, deduplicated list of version IDs representing a frontier. */
export function normalizeVersionFrontier(versions: readonly string[]): string[] {
  if (versions.length <= 1) return [...versions];
  return Array.from(new Set(versions)).sort();
}

/** Compare two version frontiers as sets of version IDs. */
export function sameVersionFrontier(a: readonly string[], b: readonly string[]): boolean {
  const na = normalizeVersionFrontier(a);
  const nb = normalizeVersionFrontier(b);
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i += 1) {
    if (na[i] !== nb[i]) return false;
  }
  return true;
}
