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
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsDirectoryLike>;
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

interface BucketManifest {
  entries: Record<
    string,
    {
      sizeBytes: number;
      updatedAt: number;
      lastAccessedAt: number;
      mimeType?: string;
    }
  >;
}

/** True when the current runtime exposes the Origin Private File System API. */
export function isOpfsSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.storage?.getDirectory === "function"
  );
}

/**
 * Validate and normalize a cache key so it can never escape its bucket
 * directory or collide with the internal manifest file.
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
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === ".." || safe === MANIFEST_FILE) {
    throw new Error(`Reserved OPFS cache key "${rawKey}"`);
  }
  return safe.slice(0, 180);
}

async function resolveWorkspaceRoot(
  injectedRoot?: OpfsDirectoryLike,
): Promise<OpfsDirectoryLike | null> {
  if (injectedRoot) {
    return injectedRoot.getDirectoryHandle(WORKSPACE_DIR, { create: true });
  }
  if (!isOpfsSupported()) return null;
  const root = (await navigator.storage.getDirectory()) as unknown as OpfsDirectoryLike;
  return root.getDirectoryHandle(WORKSPACE_DIR, { create: true });
}

async function readManifest(dir: OpfsDirectoryLike): Promise<BucketManifest> {
  try {
    const handle = await dir.getFileHandle(MANIFEST_FILE, { create: false });
    const file = await handle.getFile();
    const parsed = JSON.parse(await file.text()) as Partial<BucketManifest>;
    if (parsed && typeof parsed.entries === "object" && parsed.entries !== null) {
      return { entries: { ...parsed.entries } };
    }
  } catch {
    // No manifest yet or unreadable: rebuild from directory entries on demand.
  }
  return { entries: {} };
}

async function writeManifest(dir: OpfsDirectoryLike, manifest: BucketManifest): Promise<void> {
  const handle = await dir.getFileHandle(MANIFEST_FILE, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(JSON.stringify(manifest));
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
  const manifest = await readManifest(bucketDir);
  manifest.entries[key] = {
    sizeBytes: bytes.byteLength,
    updatedAt: now,
    lastAccessedAt: now,
    ...(options?.mimeType ? { mimeType: options.mimeType } : {}),
  };
  await writeManifest(bucketDir, manifest);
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
 * Read a cached binary payload from OPFS and bump its `lastAccessedAt` timestamp.
 */
export async function getOpfsCacheEntry(
  bucket: OpfsCacheBucket,
  rawKey: string,
  options?: { now?: number; root?: OpfsDirectoryLike },
): Promise<Uint8Array | null> {
  const root = await resolveWorkspaceRoot(options?.root);
  if (!root) return null;
  const key = sanitizeOpfsKey(rawKey);
  try {
    const bucketDir = await root.getDirectoryHandle(bucket, { create: false });
    const fileHandle = await bucketDir.getFileHandle(key, { create: false });
    const file = await fileHandle.getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const manifest = await readManifest(bucketDir);
    const now = options?.now ?? Date.now();
    manifest.entries[key] = {
      sizeBytes: bytes.byteLength,
      updatedAt: manifest.entries[key]?.updatedAt ?? file.lastModified,
      lastAccessedAt: now,
      ...(manifest.entries[key]?.mimeType ? { mimeType: manifest.entries[key].mimeType } : {}),
    };
    await writeManifest(bucketDir, manifest);
    return bytes;
  } catch {
    return null;
  }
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
  try {
    const bucketDir = await root.getDirectoryHandle(bucket, { create: false });
    await bucketDir.removeEntry(key);
    const manifest = await readManifest(bucketDir);
    delete manifest.entries[key];
    await writeManifest(bucketDir, manifest);
    return true;
  } catch {
    return false;
  }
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
      const meta = manifest.entries[name];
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

/**
 * Evict least-recently-accessed entries across all buckets until total cached
 * bytes are at or below `maxBytes`. Returns the number of evicted entries.
 */
export async function pruneOpfsCacheToBudget(
  maxBytes: number,
  options?: { bucket?: OpfsCacheBucket; root?: OpfsDirectoryLike },
): Promise<number> {
  const limit = Math.max(0, maxBytes);
  const entries = await listOpfsCacheEntries(options);
  let total = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  if (total <= limit) return 0;

  entries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
  let evicted = 0;
  for (const entry of entries) {
    if (total <= limit) break;
    const removed = await deleteOpfsCacheEntry(entry.bucket, entry.key, { root: options?.root });
    if (removed) {
      total -= entry.sizeBytes;
      evicted += 1;
    }
  }
  return evicted;
}

/** Clear one OPFS bucket or every workspace cache bucket. */
export async function clearOpfsCache(options?: {
  bucket?: OpfsCacheBucket;
  root?: OpfsDirectoryLike;
}): Promise<number> {
  const entries = await listOpfsCacheEntries(options);
  let removed = 0;
  for (const entry of entries) {
    if (await deleteOpfsCacheEntry(entry.bucket, entry.key, { root: options?.root })) {
      removed += 1;
    }
  }
  return removed;
}

/** Summarize OPFS cache usage per bucket alongside browser `navigator.storage.estimate()`. */
export async function summarizeOpfsWorkspace(options?: {
  root?: OpfsDirectoryLike;
}): Promise<OpfsWorkspaceSummary> {
  const supported = Boolean(options?.root) || isOpfsSupported();
  if (!supported) {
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
  if (!options?.root && typeof navigator !== "undefined" && typeof navigator.storage?.estimate === "function") {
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
