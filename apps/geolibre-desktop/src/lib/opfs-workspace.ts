/**
 * Origin Private File System (OPFS) browser workspace cache.
 *
 * Persists large local datasets, DuckDB databases, COG/PMTiles caches, and
 * intermediate processing outputs in the browser's Origin Private File System
 * so heavy sessions stay off the JS/WASM heap.
 *
 * Every operation accepts an optional {@link OpfsDirectoryLike} root handle so
 * unit tests can exercise all storage, metadata, quota, and LRU eviction paths
 * deterministically without browser mocks.
 */

/** Namespaced cache buckets inside the GeoLibre OPFS workspace root. */
export type OpfsCacheBucket = "datasets" | "tiles" | "duckdb" | "processing";

export const OPFS_CACHE_BUCKETS: readonly OpfsCacheBucket[] = [
  "datasets",
  "tiles",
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

interface BucketManifestEntry {
  sizeBytes: number;
  updatedAt: number;
  lastAccessedAt: number;
  mimeType?: string;
}

interface BucketManifest {
  entries: Record<string, BucketManifestEntry>;
}

// Per-bucket async mutex so concurrent manifest updates (e.g. parallel tile writes)
// never overwrite each other's metadata entries.
const bucketLocks = new Map<string, Promise<unknown>>();

function withBucketLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = bucketLocks.get(lockKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = () => {
    if (bucketLocks.get(lockKey) === chain) {
      bucketLocks.delete(lockKey);
    }
  };
  const chain = next.then(cleanup, cleanup);
  bucketLocks.set(lockKey, chain);
  return next;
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
    return injectedRoot.getDirectoryHandle(WORKSPACE_DIR, { create: true });
  }
  if (!isOpfsSupported()) return null;
  try {
    const root = (await navigator.storage.getDirectory()) as unknown as OpfsDirectoryLike;
    return await root.getDirectoryHandle(WORKSPACE_DIR, { create: true });
  } catch {
    return null;
  }
}

function createEmptyManifest(): BucketManifest {
  return { entries: Object.create(null) as Record<string, BucketManifestEntry> };
}

async function readManifest(dir: OpfsDirectoryLike): Promise<BucketManifest> {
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

async function writeManifest(dir: OpfsDirectoryLike, manifest: BucketManifest): Promise<void> {
  const handle = await dir.getFileHandle(MANIFEST_FILE, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(JSON.stringify({ entries: manifest.entries }));
  } finally {
    await writable.close();
  }
}

/**
 * Store a binary buffer in an OPFS workspace bucket and update its LRU manifest.
 */
export async function putOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  data: Uint8Array | ArrayBuffer,
  options?: { mimeType?: string; now?: number; root?: OpfsDirectoryLike },
): Promise<OpfsCacheEntry | null> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return null;
  const key = sanitizeOpfsKey(rawKey);
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const bucketDir = await root.getDirectoryHandle(bucket, { create: true });
  const fileHandle = await bucketDir.getFileHandle(key, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(bytes);
  } finally {
    await writable.close();
  }

  const now = options?.now ?? Date.now();
  await withBucketLock(`${bucketDir.name}:${bucket}`, async () => {
    const manifest = await readManifest(bucketDir);
    manifest.entries[key] = {
      sizeBytes: bytes.byteLength,
      updatedAt: now,
      lastAccessedAt: now,
      ...(options?.mimeType ? { mimeType: options.mimeType } : {}),
    };
    await writeManifest(bucketDir, manifest);
  });

  return {
    bucket,
    key,
    sizeBytes: bytes.byteLength,
    updatedAt: now,
    lastAccessedAt: now,
    ...(options?.mimeType ? { mimeType: options.mimeType } : {}),
  };
}

/**
 * Read a cached binary payload from OPFS and best-effort bump its
 * `lastAccessedAt` timestamp without ever turning a read into a cache miss if
 * the manifest write fails.
 */
export async function getOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  options?: { now?: number; root?: OpfsDirectoryLike },
): Promise<Uint8Array | null> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return null;
  const key = sanitizeOpfsKey(rawKey);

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
  // write error never drops a valid payload.
  try {
    await withBucketLock(`${bucketDir.name}:${bucket}`, async () => {
      const manifest = await readManifest(bucketDir);
      const existing = Object.prototype.hasOwnProperty.call(manifest.entries, key)
        ? manifest.entries[key]
        : undefined;
      const now = options?.now ?? Date.now();
      manifest.entries[key] = {
        sizeBytes: bytes.byteLength,
        updatedAt: existing?.updatedAt ?? lastModified,
        lastAccessedAt: now,
        ...(existing?.mimeType ? { mimeType: existing.mimeType } : {}),
      };
      await writeManifest(bucketDir, manifest);
    });
  } catch {
    // Non-fatal: payload already read cleanly.
  }

  return bytes;
}

/** Remove one entry from an OPFS bucket. Returns `true` if the entry existed. */
export async function deleteOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  options?: { root?: OpfsDirectoryLike },
): Promise<boolean> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return false;
  const key = sanitizeOpfsKey(rawKey);
  let bucketDir: OpfsDirectoryLike;
  try {
    bucketDir = await root.getDirectoryHandle(bucket, { create: false });
    await bucketDir.removeEntry(key);
  } catch {
    return false;
  }
  // File deletion already succeeded; manifest cleanup failure must not report absent.
  try {
    await withBucketLock(`${bucketDir.name}:${bucket}`, async () => {
      const manifest = await readManifest(bucketDir);
      delete manifest.entries[key];
      await writeManifest(bucketDir, manifest);
    });
  } catch {
    // Non-fatal: file already removed from OPFS.
  }
  return true;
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
    const manifest = await readManifest(bucketDir);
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
    try {
      await bucketDir.removeEntry(key);
      removedKeys.push(key);
    } catch {
      // Entry already gone
    }
  }
  if (removedKeys.length > 0) {
    try {
      await withBucketLock(`${bucketDir.name}:${bucket}`, async () => {
        const manifest = await readManifest(bucketDir);
        for (const key of removedKeys) {
          delete manifest.entries[key];
        }
        await writeManifest(bucketDir, manifest);
      });
    } catch {
      // Non-fatal: files are already deleted.
    }
  }
  return removedKeys.length;
}

/**
 * Evict least-recently-accessed entries across all buckets until total cached
 * bytes are at or below `maxBytes`. Batches manifest rewrites per bucket (`O(n)`).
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
    try {
      await bucketDir.removeEntry(entry.key);
      // Subtract bytes only after removal succeeds so a failed eviction continues
      // pruning the next entry until total <= limit.
      total -= entry.sizeBytes;
      evicted += 1;
      const list = removedByBucket.get(entry.bucket) ?? [];
      list.push(entry.key);
      removedByBucket.set(entry.bucket, list);
    } catch {
      // Entry could not be removed; leave total unchanged and continue pruning.
    }
  }

  for (const [bucket, keys] of removedByBucket.entries()) {
    const bucketDir = bucketDirs.get(bucket);
    if (!bucketDir || keys.length === 0) continue;
    try {
      await withBucketLock(`${bucketDir.name}:${bucket}`, async () => {
        const manifest = await readManifest(bucketDir);
        for (const key of keys) {
          delete manifest.entries[key];
        }
        await writeManifest(bucketDir, manifest);
      });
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
