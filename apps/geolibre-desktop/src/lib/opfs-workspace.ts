/**
 * Origin Private File System (OPFS) browser workspace cache.
 *
 * Persists large local datasets, DuckDB databases, ML segmentation models,
 * COG/PMTiles byte-range caches, and intermediate processing outputs in the
 * browser's Origin Private File System so heavy sessions stay off the JS/WASM
 * heap.
 *
 * Every operation accepts an optional {@link OpfsDirectoryLike} root handle so
 * unit tests can exercise all storage, metadata, quota, debouncing, per-key
 * serialization, and LRU eviction paths deterministically without browser mocks.
 */

import {
  MAX_CACHED_BYTE_RANGE_BYTES,
  setByteRangeCache,
  type ByteRangeCache,
  type ByteRangeCacheEntry,
  type ByteRangeCacheMeta,
} from "@geolibre/map/range-cache";

/** Namespaced cache buckets inside the GeoLibre OPFS workspace root. */
export type OpfsCacheBucket = "datasets" | "tiles" | "models" | "duckdb" | "processing";

export const OPFS_CACHE_BUCKETS: readonly OpfsCacheBucket[] = [
  "datasets",
  "tiles",
  "models",
  "duckdb",
  "processing",
];

/** Minimal subset of the File System Access `FileSystemWritableFileStream` API. */
export interface OpfsWritableLike {
  write(data: Uint8Array | ArrayBuffer | string): Promise<void>;
  close(): Promise<void>;
}

/** Minimal subset of `FileSystemFileHandle` required by the workspace cache. */
export interface OpfsFileHandleLike {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<{
    readonly size: number;
    readonly lastModified: number;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
  }>;
  createWritable(): Promise<OpfsWritableLike>;
}

/** Minimal subset of `FileSystemDirectoryHandle` required by the workspace cache. */
export interface OpfsDirectoryLike {
  readonly kind: "directory";
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterableIterator<[string, OpfsFileHandleLike | OpfsDirectoryLike]>;
}

/** Metadata recorded alongside a cached binary entry. */
export interface OpfsCacheEntry {
  readonly bucket: OpfsCacheBucket;
  readonly key: string;
  readonly sizeBytes: number;
  readonly updatedAt: number;
  readonly lastAccessedAt: number;
  readonly mimeType?: string;
}

/** Per-bucket usage summary returned by {@link summarizeOpfsWorkspace}. */
export interface OpfsBucketSummary {
  readonly bucket: OpfsCacheBucket;
  readonly count: number;
  readonly sizeBytes: number;
}

/** Overall browser storage quota + OPFS cache breakdown. */
export interface OpfsWorkspaceSummary {
  readonly supported: boolean;
  readonly totalEntries: number;
  readonly totalBytes: number;
  readonly buckets: readonly OpfsBucketSummary[];
  readonly quotaBytes: number | null;
  readonly usageBytes: number | null;
}

const WORKSPACE_DIR = "geolibre-workspace-cache";
const MANIFEST_FILE = ".manifest.json";
const RESERVED_KEYS = new Set([".", "..", MANIFEST_FILE, "__proto__", "constructor", "prototype"]);
const DEFAULT_MANIFEST_DEBOUNCE_MS = 250;
const DEFAULT_RANGE_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;
/** Default staleness ceiling (1 h) for cached HTTP byte ranges without ETag revalidation. */
export const DEFAULT_RANGE_CACHE_TTL_MS = 60 * 60 * 1000;
const RANGE_ENVELOPE_MAGIC = new Uint8Array([0x47, 0x4c, 0x52, 0x43]); // "GLRC"
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

interface BucketManifestEntry {
  sizeBytes: number;
  updatedAt: number;
  lastAccessedAt: number;
  mimeType?: string;
}

interface BucketManifest {
  entries: Record<string, BucketManifestEntry>;
}

interface CachedBucketManifest {
  readonly rootId: number;
  readonly root: OpfsDirectoryLike;
  readonly bucket: OpfsCacheBucket;
  dir: OpfsDirectoryLike;
  manifest: BucketManifest;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  /** Consecutive flush failures since the last successful write. */
  failedFlushes: number;
  /** Keys deleted in this tab since the last flush, preserved during disk merge. */
  deletedKeys: Set<string>;
  /** Keys whose payload bytes were locally replaced since the last flush. */
  replacedKeys: Set<string>;
}

// Stable numeric identity per OPFS workspace root so:
// - Native browser OPFS always uses rootId 0 (even if navigator.storage.getDirectory()
//   returns fresh handle wrappers on every call).
// - Distinct injected roots get distinct positive IDs keyed on the injected root.
const NATIVE_ROOT_ID = 0;
let nextRootId = 1;
const rootHandleIds = new WeakMap<OpfsDirectoryLike, number>();
let nativeStorageRef: unknown = null;
let nativeWorkspacePromise: Promise<OpfsDirectoryLike | null> | null = null;

function getRootId(root: OpfsDirectoryLike): number {
  let id = rootHandleIds.get(root);
  if (id === undefined) {
    id = nextRootId++;
    rootHandleIds.set(root, id);
  }
  return id;
}

// Lock ordering invariant: ALWAYS acquire `withKeyLock` BEFORE `withBucketLock`
// (never vice versa) so concurrent per-key file mutations and bucket manifest
// updates can never deadlock.
const keyLocks = new Map<string, Promise<unknown>>();
const bucketLocks = new Map<string, Promise<unknown>>();
const manifestCache = new Map<string, CachedBucketManifest>();

let globalManifestDebounceMs = DEFAULT_MANIFEST_DEBOUNCE_MS;
let shutdownFlushRegistered = false;

/** Configure the default debounce window (in ms) for OPFS LRU manifest writes. */
export function setOpfsManifestDebounceMs(ms: number): void {
  globalManifestDebounceMs = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : 0;
}

function enqueueLock<T>(
  map: Map<string, Promise<unknown>>,
  lockKey: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = map.get(lockKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = () => {
    if (map.get(lockKey) === chain) {
      map.delete(lockKey);
    }
  };
  const chain = next.then(cleanup, cleanup);
  map.set(lockKey, chain);
  return next;
}

function withKeyLock<T>(
  root: OpfsDirectoryLike,
  bucket: OpfsCacheBucket,
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  return enqueueLock(keyLocks, `${getRootId(root)}:${bucket}:${key}`, task);
}

function withBucketLock<T>(
  root: OpfsDirectoryLike,
  bucket: OpfsCacheBucket,
  task: () => Promise<T>,
): Promise<T> {
  return enqueueLock(bucketLocks, `${getRootId(root)}:${bucket}`, task);
}

function manifestCacheKey(root: OpfsDirectoryLike, bucket: OpfsCacheBucket): string {
  return `${getRootId(root)}:${bucket}`;
}

function ensureShutdownFlushHook(): void {
  if (shutdownFlushRegistered) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  shutdownFlushRegistered = true;
  const triggerFlush = () => {
    void flushManifest().catch(() => undefined);
  };
  window.addEventListener("pagehide", triggerFlush);
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") triggerFlush();
    });
  }
}

/** True when the current runtime exposes the Origin Private File System API. */
export function isOpfsSupported(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

/** Stable 64-bit FNV-1a hex digest for collision-free long/special cache keys. */
function hashKeyHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * Validate and normalize a cache key so it can never escape its bucket
 * directory, collide with reserved prototype/manifest names, or silently alias
 * distinct keys containing spaces/special characters or long suffixes.
 */
export function sanitizeOpfsKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) {
    throw new Error("OPFS cache key cannot be empty");
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`Invalid OPFS cache key "${rawKey}"`);
  }
  if (RESERVED_KEYS.has(trimmed)) {
    throw new Error(`Reserved OPFS cache key "${rawKey}"`);
  }
  const isCleanAscii = /^[a-zA-Z0-9._-]+$/.test(trimmed);
  if (isCleanAscii && trimmed.length <= 160) {
    return trimmed;
  }
  // Preserve distinct identities for keys with spaces/special chars or >160 chars
  // by appending a deterministic 64-bit hash of the exact key.
  const prefix = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "entry";
  return `${prefix}__${hashKeyHex(trimmed)}`;
}

async function resolveWorkspaceRoot(
  injectedRoot?: OpfsDirectoryLike,
): Promise<OpfsDirectoryLike | null> {
  if (injectedRoot) {
    const id = getRootId(injectedRoot);
    const workspaceDir = await injectedRoot.getDirectoryHandle(WORKSPACE_DIR, { create: true });
    rootHandleIds.set(workspaceDir, id);
    return workspaceDir;
  }
  if (!isOpfsSupported()) return null;
  const storage = navigator.storage;
  if (nativeWorkspacePromise && nativeStorageRef === storage) {
    return nativeWorkspacePromise;
  }
  nativeStorageRef = storage;
  let pending: Promise<OpfsDirectoryLike | null> | null = null;
  pending = (async (): Promise<OpfsDirectoryLike | null> => {
    try {
      const root = (await storage.getDirectory()) as unknown as OpfsDirectoryLike;
      const workspaceDir = await root.getDirectoryHandle(WORKSPACE_DIR, { create: true });
      rootHandleIds.set(workspaceDir, NATIVE_ROOT_ID);
      return workspaceDir;
    } catch {
      if (nativeWorkspacePromise === pending) {
        nativeWorkspacePromise = null;
      }
      return null;
    }
  })();
  nativeWorkspacePromise = pending;
  return pending;
}

function createEmptyManifest(): BucketManifest {
  return { entries: Object.create(null) as Record<string, BucketManifestEntry> };
}

async function readManifestFromDisk(dir: OpfsDirectoryLike): Promise<BucketManifest> {
  const result = createEmptyManifest();
  try {
    const handle = await dir.getFileHandle(MANIFEST_FILE, { create: false });
    const file = await handle.getFile();
    const parsed = JSON.parse(await file.text()) as { entries?: unknown };
    if (parsed && typeof parsed.entries === "object" && parsed.entries !== null) {
      for (const [k, v] of Object.entries(parsed.entries as Record<string, BucketManifestEntry>)) {
        if (!RESERVED_KEYS.has(k) && v && typeof v.sizeBytes === "number") {
          result.entries[k] = v;
        }
      }
    }
  } catch {
    // No manifest yet or unreadable: start from clean prototype-free map.
  }
  return result;
}

async function writeManifestToDisk(
  dir: OpfsDirectoryLike,
  manifest: BucketManifest,
): Promise<void> {
  const handle = await dir.getFileHandle(MANIFEST_FILE, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(JSON.stringify({ entries: manifest.entries }));
  } finally {
    await writable.close();
  }
}

async function getOrLoadCachedManifest(
  root: OpfsDirectoryLike,
  bucket: OpfsCacheBucket,
  bucketDir: OpfsDirectoryLike,
): Promise<CachedBucketManifest> {
  const cacheKey = manifestCacheKey(root, bucket);
  const existing = manifestCache.get(cacheKey);
  if (existing) {
    existing.dir = bucketDir;
    return existing;
  }
  const manifest = await readManifestFromDisk(bucketDir);
  const record: CachedBucketManifest = {
    rootId: getRootId(root),
    root,
    bucket,
    dir: bucketDir,
    manifest,
    dirty: false,
    timer: null,
    inFlight: null,
    failedFlushes: 0,
    deletedKeys: new Set(),
    replacedKeys: new Set(),
  };
  manifestCache.set(cacheKey, record);
  return record;
}

async function flushSingleManifestLocked(record: CachedBucketManifest): Promise<void> {
  if (record.timer !== null) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  if (!record.dirty) return;
  // Snapshot local entries, tombstones, and locally replaced keys before
  // awaiting disk merge so concurrent writes in another tab merge cleanly
  // while local payload replacements always win even if the clock moved back.
  const localEntries = { ...record.manifest.entries };
  const deletedSnapshot = new Set(record.deletedKeys);
  const replacedSnapshot = new Set(record.replacedKeys);
  record.dirty = false;
  record.deletedKeys.clear();
  record.replacedKeys.clear();
  const writePromise = (async () => {
    const onDisk = await readManifestFromDisk(record.dir);
    const merged: BucketManifest = createEmptyManifest();
    for (const [k, diskEntry] of Object.entries(onDisk.entries)) {
      if (deletedSnapshot.has(k)) continue;
      merged.entries[k] = diskEntry;
    }
    for (const [k, localEntry] of Object.entries(localEntries)) {
      const existing = merged.entries[k];
      if (!existing || replacedSnapshot.has(k) || localEntry.updatedAt >= existing.updatedAt) {
        merged.entries[k] = {
          ...localEntry,
          lastAccessedAt: Math.max(localEntry.lastAccessedAt, existing?.lastAccessedAt ?? 0),
        };
      } else {
        merged.entries[k] = {
          ...existing,
          lastAccessedAt: Math.max(localEntry.lastAccessedAt, existing.lastAccessedAt),
        };
      }
    }
    record.manifest = merged;
    await writeManifestToDisk(record.dir, merged);
  })();
  record.inFlight = writePromise;
  try {
    await writePromise;
    record.failedFlushes = 0;
  } catch (error) {
    record.dirty = true;
    for (const k of deletedSnapshot) record.deletedKeys.add(k);
    for (const k of replacedSnapshot) record.replacedKeys.add(k);
    record.failedFlushes += 1;
    if (record.failedFlushes <= 3 && record.timer === null) {
      const retryDelay = Math.max(globalManifestDebounceMs, DEFAULT_MANIFEST_DEBOUNCE_MS);
      scheduleManifestFlush(record.root, record, retryDelay * record.failedFlushes);
    }
    throw error;
  } finally {
    if (record.inFlight === writePromise) {
      record.inFlight = null;
    }
  }
}

function scheduleManifestFlush(
  root: OpfsDirectoryLike,
  record: CachedBucketManifest,
  debounceMs: number,
): void {
  ensureShutdownFlushHook();
  if (record.timer !== null) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  const timer = setTimeout(() => {
    record.timer = null;
    void withBucketLock(root, record.bucket, async () => {
      await flushSingleManifestLocked(record);
    }).catch(() => undefined);
  }, debounceMs);
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
  record.timer = timer;
}

interface ManifestMutationDelta {
  readonly writtenKeys?: readonly string[];
  readonly touchedKeys?: readonly string[];
  readonly deletedKeys?: readonly string[];
}

async function mutateManifest(
  root: OpfsDirectoryLike,
  bucket: OpfsCacheBucket,
  bucketDir: OpfsDirectoryLike,
  delta: ManifestMutationDelta,
  mutate: (manifest: BucketManifest) => void,
  options?: { flush?: boolean; manifestDebounceMs?: number },
): Promise<void> {
  const debounceMs = options?.flush ? 0 : (options?.manifestDebounceMs ?? globalManifestDebounceMs);
  await withBucketLock(root, bucket, async () => {
    const record = await getOrLoadCachedManifest(root, bucket, bucketDir);
    mutate(record.manifest);
    if (delta.writtenKeys) {
      for (const k of delta.writtenKeys) {
        record.deletedKeys.delete(k);
        record.replacedKeys.add(k);
      }
    }
    if (delta.touchedKeys) {
      for (const k of delta.touchedKeys) {
        record.deletedKeys.delete(k);
      }
    }
    if (delta.deletedKeys) {
      for (const k of delta.deletedKeys) {
        record.deletedKeys.add(k);
        record.replacedKeys.delete(k);
      }
    }
    record.dirty = true;
    if (debounceMs <= 0) {
      await flushSingleManifestLocked(record);
    } else {
      scheduleManifestFlush(root, record, debounceMs);
    }
  });
}

/**
 * Flush pending debounced LRU manifest writes to OPFS immediately.
 * Call before shutdown or in tests to assert persisted `.manifest.json` state.
 */
export async function flushManifest(options?: {
  bucket?: OpfsCacheBucket;
  root?: OpfsDirectoryLike;
}): Promise<void> {
  const resolvedRoot = options?.root ? await resolveWorkspaceRoot(options.root) : null;
  const targetRootId = resolvedRoot ? getRootId(resolvedRoot) : null;
  const pending: Array<{ root: OpfsDirectoryLike | null; record: CachedBucketManifest }> = [];

  for (const record of manifestCache.values()) {
    if (targetRootId !== null && record.rootId !== targetRootId) continue;
    if (options?.bucket && record.bucket !== options.bucket) continue;
    if (!record.dirty && record.timer === null && record.inFlight === null) continue;
    pending.push({ root: resolvedRoot, record });
  }

  await Promise.all(
    pending.map(async ({ record }) => {
      if (!record.dirty && record.timer === null && record.inFlight !== null) {
        await record.inFlight;
        return;
      }
      const lockKey = `${record.rootId}:${record.bucket}`;
      await enqueueLock(bucketLocks, lockKey, async () => {
        await flushSingleManifestLocked(record);
      });
    }),
  );
}

/**
 * Store a binary buffer in an OPFS workspace bucket and update its LRU manifest.
 * Concurrent mutations on the same `(bucket, key)` are strictly serialized.
 */
export async function putOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  data: Uint8Array | ArrayBuffer,
  options?: {
    mimeType?: string;
    now?: number;
    root?: OpfsDirectoryLike;
    flush?: boolean;
    manifestDebounceMs?: number;
    /** Set `false` when caller transfers an immutable/owned buffer to avoid an extra copy. */
    copy?: boolean;
  },
): Promise<OpfsCacheEntry | null> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return null;
  const key = sanitizeOpfsKey(rawKey);
  const shouldCopy = options?.copy !== false;
  const bytes =
    data instanceof Uint8Array
      ? shouldCopy
        ? data.slice()
        : data
      : new Uint8Array(shouldCopy ? data.slice(0) : data);

  return withKeyLock(root, bucket, key, async () => {
    const bucketDir = await root.getDirectoryHandle(bucket, { create: true });
    const fileHandle = await bucketDir.getFileHandle(key, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(bytes);
    } finally {
      await writable.close();
    }

    const now = options?.now ?? Date.now();
    await mutateManifest(
      root,
      bucket,
      bucketDir,
      { writtenKeys: [key] },
      (manifest) => {
        manifest.entries[key] = {
          sizeBytes: bytes.byteLength,
          updatedAt: now,
          lastAccessedAt: now,
          ...(options?.mimeType ? { mimeType: options.mimeType } : {}),
        };
      },
      options,
    );

    return {
      bucket,
      key,
      sizeBytes: bytes.byteLength,
      updatedAt: now,
      lastAccessedAt: now,
      ...(options?.mimeType ? { mimeType: options.mimeType } : {}),
    };
  });
}

/**
 * Read a cached binary payload from OPFS and best-effort bump its
 * `lastAccessedAt` timestamp (debounced) without ever turning a read into a
 * cache miss if the manifest update fails.
 */
export async function getOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  options?: {
    now?: number;
    root?: OpfsDirectoryLike;
    flush?: boolean;
    manifestDebounceMs?: number;
  },
): Promise<Uint8Array | null> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return null;
  const key = sanitizeOpfsKey(rawKey);

  return withKeyLock(root, bucket, key, async () => {
    let bucketDir: OpfsDirectoryLike;
    let bytes: Uint8Array;
    let lastModified: number;
    try {
      bucketDir = await root.getDirectoryHandle(bucket, { create: false });
      const fileHandle = await bucketDir.getFileHandle(key, { create: false });
      const file = await fileHandle.getFile();
      bytes = new Uint8Array(await file.arrayBuffer());
      lastModified = file.lastModified;
    } catch {
      return null;
    }

    // Best-effort LRU touch outside the data-read catch so a transient manifest
    // error never drops a valid payload.
    try {
      const now = options?.now ?? Date.now();
      await mutateManifest(
        root,
        bucket,
        bucketDir,
        { touchedKeys: [key] },
        (manifest) => {
          const existing = Object.prototype.hasOwnProperty.call(manifest.entries, key)
            ? manifest.entries[key]
            : undefined;
          manifest.entries[key] = {
            sizeBytes: bytes.byteLength,
            updatedAt: existing?.updatedAt ?? lastModified,
            lastAccessedAt: now,
            ...(existing?.mimeType ? { mimeType: existing.mimeType } : {}),
          };
        },
        options,
      );
    } catch {
      // Non-fatal: payload already read cleanly.
    }

    return bytes;
  });
}

/** Remove one entry from an OPFS bucket. Returns `true` if the entry existed. */
export async function deleteOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  options?: { root?: OpfsDirectoryLike; flush?: boolean; manifestDebounceMs?: number },
): Promise<boolean> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return false;
  const key = sanitizeOpfsKey(rawKey);

  return withKeyLock(root, bucket, key, async () => {
    let bucketDir: OpfsDirectoryLike;
    try {
      bucketDir = await root.getDirectoryHandle(bucket, { create: false });
      await bucketDir.removeEntry(key);
    } catch {
      return false;
    }
    // File deletion already succeeded; manifest cleanup failure must not report absent.
    try {
      await mutateManifest(
        root,
        bucket,
        bucketDir,
        { deletedKeys: [key] },
        (manifest) => {
          delete manifest.entries[key];
        },
        options,
      );
    } catch {
      // Non-fatal: file already removed from OPFS.
    }
    return true;
  });
}

/** List all entries in one bucket or across all buckets. */
export async function listOpfsCacheEntries(options?: {
  bucket?: OpfsCacheBucket;
  root?: OpfsDirectoryLike;
}): Promise<OpfsCacheEntry[]> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return [];
  const targetBuckets = options?.bucket ? [options.bucket] : OPFS_CACHE_BUCKETS;
  const results: OpfsCacheEntry[] = [];

  for (const bucket of targetBuckets) {
    let bucketDir: OpfsDirectoryLike;
    try {
      bucketDir = await root.getDirectoryHandle(bucket, { create: false });
    } catch {
      continue;
    }
    const manifest = await withBucketLock(root, bucket, async () => {
      const cached = manifestCache.get(manifestCacheKey(root, bucket));
      if (cached) return { entries: { ...cached.manifest.entries } };
      return readManifestFromDisk(bucketDir);
    });
    for await (const [name, handle] of bucketDir.entries()) {
      if (handle.kind !== "file" || name === MANIFEST_FILE) continue;
      const meta = Object.prototype.hasOwnProperty.call(manifest.entries, name)
        ? manifest.entries[name]
        : undefined;
      if (meta) {
        results.push({
          bucket,
          key: name,
          sizeBytes: meta.sizeBytes,
          updatedAt: meta.updatedAt,
          lastAccessedAt: meta.lastAccessedAt,
          ...(meta.mimeType ? { mimeType: meta.mimeType } : {}),
        });
      } else {
        const file = await handle.getFile();
        results.push({
          bucket,
          key: name,
          sizeBytes: file.size,
          updatedAt: file.lastModified,
          lastAccessedAt: file.lastModified,
        });
      }
    }
  }
  return results;
}

async function removeBucketKeysBatch(
  root: OpfsDirectoryLike,
  bucket: OpfsCacheBucket,
  keys: readonly string[],
): Promise<number> {
  if (keys.length === 0) return 0;
  let bucketDir: OpfsDirectoryLike;
  try {
    bucketDir = await root.getDirectoryHandle(bucket, { create: false });
  } catch {
    return 0;
  }
  const removedKeys: string[] = [];
  for (const key of keys) {
    const removed = await withKeyLock(root, bucket, key, async () => {
      try {
        await bucketDir.removeEntry(key);
        return true;
      } catch {
        return false;
      }
    });
    if (removed) removedKeys.push(key);
  }
  if (removedKeys.length > 0) {
    try {
      await mutateManifest(
        root,
        bucket,
        bucketDir,
        { deletedKeys: removedKeys },
        (manifest) => {
          for (const key of removedKeys) {
            delete manifest.entries[key];
          }
        },
        { flush: true },
      );
    } catch {
      // Non-fatal: files are already deleted.
    }
  }
  return removedKeys.length;
}

/**
 * Evict least-recently-accessed entries across all buckets until total cached
 * bytes are at or below `maxBytes`. Batches and flushes manifest rewrites per
 * bucket (`O(n)`).
 */
export async function pruneOpfsCacheToBudget(
  maxBytes: number,
  options?: { bucket?: OpfsCacheBucket; root?: OpfsDirectoryLike },
): Promise<number> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return 0;
  const limit = Math.max(0, maxBytes);
  const entries = await listOpfsCacheEntries(options);
  let total = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  if (total <= limit) return 0;

  entries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
  const bucketDirs = new Map<OpfsCacheBucket, OpfsDirectoryLike>();
  const removedByBucket = new Map<OpfsCacheBucket, string[]>();
  let evicted = 0;

  for (const entry of entries) {
    if (total <= limit) break;
    let bucketDir = bucketDirs.get(entry.bucket);
    if (!bucketDir) {
      try {
        bucketDir = await root.getDirectoryHandle(entry.bucket, { create: false });
        bucketDirs.set(entry.bucket, bucketDir);
      } catch {
        continue;
      }
    }
    const targetDir = bucketDir;
    const removed = await withKeyLock(root, entry.bucket, entry.key, async () => {
      try {
        await targetDir.removeEntry(entry.key);
        return true;
      } catch {
        return false;
      }
    });
    if (removed) {
      // Subtract bytes only after removal succeeds so a failed eviction continues
      // pruning the next entry until total <= limit.
      total -= entry.sizeBytes;
      evicted += 1;
      const list = removedByBucket.get(entry.bucket) ?? [];
      list.push(entry.key);
      removedByBucket.set(entry.bucket, list);
    }
  }

  for (const [bucket, keys] of removedByBucket.entries()) {
    const bucketDir = bucketDirs.get(bucket);
    if (!bucketDir || keys.length === 0) continue;
    try {
      await mutateManifest(
        root,
        bucket,
        bucketDir,
        { deletedKeys: keys },
        (manifest) => {
          for (const key of keys) {
            delete manifest.entries[key];
          }
        },
        { flush: true },
      );
    } catch {
      // Non-fatal: evicted files are already deleted.
    }
  }
  return evicted;
}

/** Clear one OPFS bucket or every workspace cache bucket with batched O(n) manifest writes. */
export async function clearOpfsCache(options?: {
  bucket?: OpfsCacheBucket;
  root?: OpfsDirectoryLike;
}): Promise<number> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return 0;
  const entries = await listOpfsCacheEntries(options);
  const byBucket = new Map<OpfsCacheBucket, string[]>();
  for (const entry of entries) {
    const list = byBucket.get(entry.bucket) ?? [];
    list.push(entry.key);
    byBucket.set(entry.bucket, list);
  }
  let removed = 0;
  for (const [bucket, keys] of byBucket.entries()) {
    removed += await removeBucketKeysBatch(root, bucket, keys);
  }
  return removed;
}

/** Summarize OPFS cache usage per bucket alongside browser `navigator.storage.estimate()`. */
export async function summarizeOpfsWorkspace(options?: {
  root?: OpfsDirectoryLike;
}): Promise<OpfsWorkspaceSummary> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) {
    return {
      supported: false,
      totalEntries: 0,
      totalBytes: 0,
      buckets: OPFS_CACHE_BUCKETS.map((bucket) => ({ bucket, count: 0, sizeBytes: 0 })),
      quotaBytes: null,
      usageBytes: null,
    };
  }

  const entries = await listOpfsCacheEntries({ root: options?.root });
  const bucketMap = new Map<OpfsCacheBucket, { count: number; sizeBytes: number }>(
    OPFS_CACHE_BUCKETS.map((bucket) => [bucket, { count: 0, sizeBytes: 0 }]),
  );
  let totalBytes = 0;
  for (const entry of entries) {
    const slot = bucketMap.get(entry.bucket);
    if (slot) {
      slot.count += 1;
      slot.sizeBytes += entry.sizeBytes;
    }
    totalBytes += entry.sizeBytes;
  }

  let quotaBytes: number | null = null;
  let usageBytes: number | null = null;
  if (
    !options?.root &&
    typeof navigator !== "undefined" &&
    typeof navigator.storage?.estimate === "function"
  ) {
    try {
      const estimate = await navigator.storage.estimate();
      if (typeof estimate.quota === "number") quotaBytes = estimate.quota;
      if (typeof estimate.usage === "number") usageBytes = estimate.usage;
    } catch {
      // Storage estimate unavailable in restricted contexts
    }
  }

  return {
    supported: true,
    totalEntries: entries.length,
    totalBytes,
    buckets: OPFS_CACHE_BUCKETS.map((bucket) => ({
      bucket,
      count: bucketMap.get(bucket)?.count ?? 0,
      sizeBytes: bucketMap.get(bucket)?.sizeBytes ?? 0,
    })),
    quotaBytes,
    usageBytes,
  };
}

/** Human-readable byte formatter (e.g. `12.4 MB`). */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? Math.round(value) : value.toFixed(1)} ${units[idx]}`;
}

/** Build a stable OPFS cache key for one `(url, offset, length)` byte range. */
export function opfsByteRangeKey(url: string, offset: number, length: number): string {
  return `range_${hashKeyHex(url)}_${offset}_${length}.bin`;
}

function encodeRangeEnvelope(
  url: string,
  data: ArrayBuffer,
  cachedAt: number,
  meta?: ByteRangeCacheMeta,
): Uint8Array {
  const metaJson = JSON.stringify({
    url,
    cachedAt,
    ...(meta?.etag ? { etag: meta.etag } : {}),
    ...(meta?.lastModified ? { lastModified: meta.lastModified } : {}),
    ...(meta?.contentRange ? { contentRange: meta.contentRange } : {}),
    ...(meta?.contentType ? { contentType: meta.contentType } : {}),
  });
  const metaBytes = UTF8_ENCODER.encode(metaJson);
  const payload = new Uint8Array(data);
  const out = new Uint8Array(8 + metaBytes.byteLength + payload.byteLength);
  out.set(RANGE_ENVELOPE_MAGIC, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, metaBytes.byteLength, true);
  out.set(metaBytes, 8);
  out.set(payload, 8 + metaBytes.byteLength);
  return out;
}

function decodeRangeEnvelope(
  bytes: Uint8Array,
): (ByteRangeCacheEntry & { readonly url?: string; readonly cachedAt?: number }) | null {
  if (bytes.byteLength < 8) return null;
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== RANGE_ENVELOPE_MAGIC[i]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLen = view.getUint32(4, true);
  if (8 + metaLen > bytes.byteLength) return null;
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(UTF8_DECODER.decode(bytes.subarray(8, 8 + metaLen)));
  } catch {
    return null;
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return null;
  }
  const parsed = parsedRaw as {
    url?: unknown;
    cachedAt?: unknown;
    etag?: unknown;
    lastModified?: unknown;
    contentRange?: unknown;
    contentType?: unknown;
  };
  const payload = bytes.subarray(8 + metaLen);
  const data = new Uint8Array(payload).buffer;
  return {
    data,
    ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
    ...(typeof parsed.cachedAt === "number" && Number.isFinite(parsed.cachedAt)
      ? { cachedAt: parsed.cachedAt }
      : {}),
    ...(typeof parsed.etag === "string" ? { etag: parsed.etag } : {}),
    ...(typeof parsed.lastModified === "string" ? { lastModified: parsed.lastModified } : {}),
    ...(typeof parsed.contentRange === "string" ? { contentRange: parsed.contentRange } : {}),
    ...(typeof parsed.contentType === "string" ? { contentType: parsed.contentType } : {}),
  };
}

/**
 * Create an OPFS-backed {@link ByteRangeCache} storing COG and PMTiles HTTP
 * byte ranges inside the `"tiles"` OPFS bucket with bounded TTL staleness and
 * optional URL allow/deny filtering. Gracefully no-ops when OPFS is unavailable.
 */
export function createOpfsByteRangeCache(options?: {
  root?: OpfsDirectoryLike;
  bucket?: OpfsCacheBucket;
  maxEntryBytes?: number;
  maxBudgetBytes?: number;
  manifestDebounceMs?: number;
  ttlMs?: number;
  now?: () => number;
  shouldCache?: (url: string) => boolean;
}): ByteRangeCache {
  const bucket = options?.bucket ?? "tiles";
  const maxEntryBytes = options?.maxEntryBytes ?? MAX_CACHED_BYTE_RANGE_BYTES;
  const maxBudgetBytes = options?.maxBudgetBytes ?? DEFAULT_RANGE_CACHE_BUDGET_BYTES;
  const ttlMs = options?.ttlMs ?? DEFAULT_RANGE_CACHE_TTL_MS;
  const clock = options?.now ?? (() => Date.now());
  const shouldCache = options?.shouldCache;
  let bytesWrittenSincePrune = 0;
  let pruneInFlight = false;

  const maybePrune = (writtenBytes: number): void => {
    if (maxBudgetBytes <= 0) return;
    bytesWrittenSincePrune += writtenBytes;
    const threshold = Math.max(1, Math.floor(maxBudgetBytes / 8));
    if (bytesWrittenSincePrune < threshold || pruneInFlight) return;
    bytesWrittenSincePrune = 0;
    pruneInFlight = true;
    void pruneOpfsCacheToBudget(maxBudgetBytes, { bucket, root: options?.root })
      .catch(() => undefined)
      .finally(() => {
        pruneInFlight = false;
        if (bytesWrittenSincePrune >= threshold) {
          maybePrune(0);
        }
      });
  };

  return {
    ...(shouldCache ? { shouldCache } : {}),
    async get(url: string, offset: number, length: number): Promise<ByteRangeCacheEntry | null> {
      if (!options?.root && !isOpfsSupported()) return null;
      if (shouldCache && !shouldCache(url)) return null;
      const key = opfsByteRangeKey(url, offset, length);
      const now = clock();
      const raw = await getOpfsCacheEntry(bucket, key, {
        now,
        root: options?.root,
        manifestDebounceMs: options?.manifestDebounceMs,
      });
      if (!raw) return null;
      const decoded = decodeRangeEnvelope(raw);
      if (!decoded) return null;
      if (decoded.url && decoded.url !== url) return null;
      if (ttlMs > 0 && typeof decoded.cachedAt === "number" && now - decoded.cachedAt > ttlMs) {
        void deleteOpfsCacheEntry(bucket, key, {
          root: options?.root,
          manifestDebounceMs: options?.manifestDebounceMs,
        }).catch(() => undefined);
        return null;
      }
      return decoded;
    },
    async put(
      url: string,
      offset: number,
      length: number,
      data: ArrayBuffer,
      meta?: ByteRangeCacheMeta,
    ): Promise<void> {
      if (!options?.root && !isOpfsSupported()) return;
      if (shouldCache && !shouldCache(url)) return;
      if (data.byteLength <= 0 || data.byteLength > maxEntryBytes) return;
      const key = opfsByteRangeKey(url, offset, length);
      const now = clock();
      const encoded = encodeRangeEnvelope(url, data, now, meta);
      const entry = await putOpfsCacheEntry(bucket, key, encoded, {
        now,
        mimeType: meta?.mimeType ?? "application/octet-stream",
        root: options?.root,
        manifestDebounceMs: options?.manifestDebounceMs,
        copy: false,
      });
      if (entry) {
        maybePrune(entry.sizeBytes);
      }
    },
    async delete(url: string, offset: number, length: number): Promise<void> {
      if (!options?.root && !isOpfsSupported()) return;
      const key = opfsByteRangeKey(url, offset, length);
      await deleteOpfsCacheEntry(bucket, key, {
        root: options?.root,
        manifestDebounceMs: options?.manifestDebounceMs,
      });
    },
  };
}

/**
 * Install the OPFS-backed byte-range cache for PMTiles and COG fetching when
 * OPFS is available in the current runtime. Safe no-op when OPFS is absent.
 */
export function installOpfsRangeCache(options?: {
  root?: OpfsDirectoryLike;
  maxBudgetBytes?: number;
  ttlMs?: number;
  shouldCache?: (url: string) => boolean;
}): boolean {
  if (!options?.root && !isOpfsSupported()) return false;
  setByteRangeCache(createOpfsByteRangeCache(options));
  return true;
}
