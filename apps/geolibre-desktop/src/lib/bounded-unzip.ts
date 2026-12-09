import { Unzip, UnzipInflate, UnzipPassThrough } from "fflate";

/** Default cap on total entries inspected in an untrusted ZIP archive. */
export const DEFAULT_MAX_ZIP_ENTRIES = 2048;

/** Default cap on decompressed bytes for any single entry (256 MB). */
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;

/** Default cap on cumulative decompressed bytes across an archive (512 MB). */
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;

// Theoretical maximum DEFLATE expansion ratio is ~1032:1. Sizing each streaming
// input slice against the remaining byte budget bounds the worst-case overshoot
// of a single inflate call even for a highly compressible zip bomb whose local
// header omits or spoofs `originalSize`.
const MAX_DEFLATE_RATIO = 1032;
const MIN_PUSH_CHUNK_BYTES = 256;
const MAX_PUSH_CHUNK_BYTES = 16 * 1024;

// Minimum ZIP End of Central Directory (EOCD) record size and max comment length.
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_SEARCH_BYTES = EOCD_MIN_BYTES + 65535;

export type ZipLimitReason = "entries" | "entry-size" | "total-size";

export class ZipLimitError extends Error {
  readonly reason: ZipLimitReason;
  readonly limit: number;

  constructor(reason: ZipLimitReason, limit: number, message: string) {
    super(message);
    this.name = "ZipLimitError";
    this.reason = reason;
    this.limit = limit;
  }
}

export interface BoundedUnzipEntryInfo {
  name: string;
  originalSize?: number;
  compression: number;
}

export interface BoundedUnzipOptions {
  /** Maximum total entries allowed in the archive (including filtered-out entries). */
  maxEntries?: number;
  /** Maximum decompressed byte length of a single selected entry. */
  maxEntryBytes?: number;
  /** Maximum cumulative decompressed byte length across all selected entries. */
  maxTotalBytes?: number;
  /** Optional filter selecting which entries to decompress. */
  filter?: (entry: BoundedUnzipEntryInfo) => boolean;
}

function hasEndOfCentralDirectory(bytes: Uint8Array): boolean {
  if (bytes.byteLength < EOCD_MIN_BYTES) return false;
  const minPos = Math.max(0, bytes.byteLength - EOCD_MAX_SEARCH_BYTES);
  for (let i = bytes.byteLength - EOCD_MIN_BYTES; i >= minPos; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return true;
    }
  }
  return false;
}

function concatChunks(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (totalLength === 0 || chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Synchronously decompress a ZIP archive using `fflate`'s streaming `Unzip`,
 * enforcing entry-count, per-entry byte, and cumulative decompressed-byte caps
 * as chunks arrive so zip bombs abort before allocating unbounded memory.
 */
export function unzipBoundedSync(
  data: ArrayBuffer | Uint8Array,
  options: BoundedUnzipOptions = {},
): Record<string, Uint8Array> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (!hasEndOfCentralDirectory(bytes)) {
    throw new Error("Invalid ZIP archive.");
  }

  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_TOTAL_BYTES;
  const filter = options.filter;

  const entries: Record<string, Uint8Array> = {};
  let entryCount = 0;
  let totalBytes = 0;
  let pendingEntries = 0;
  let activeEntryRemaining = maxEntryBytes;

  const unzipper = new Unzip();
  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  unzipper.onfile = (file) => {
    entryCount += 1;
    if (entryCount > maxEntries) {
      throw new ZipLimitError(
        "entries",
        maxEntries,
        `ZIP archive exceeds the maximum entry count of ${maxEntries}.`,
      );
    }

    if (
      filter &&
      !filter({
        name: file.name,
        originalSize: file.originalSize,
        compression: file.compression,
      })
    ) {
      return;
    }

    // Fast-fail on declared sizes before inflating any bytes. Actual inflated
    // bytes are still checked below because header sizes can be omitted or spoofed.
    if (typeof file.originalSize === "number" && file.originalSize > maxEntryBytes) {
      throw new ZipLimitError(
        "entry-size",
        maxEntryBytes,
        `ZIP entry '${file.name}' exceeds the ${maxEntryBytes}-byte size limit.`,
      );
    }
    if (typeof file.originalSize === "number" && totalBytes + file.originalSize > maxTotalBytes) {
      throw new ZipLimitError(
        "total-size",
        maxTotalBytes,
        `ZIP archive exceeds the ${maxTotalBytes}-byte total decompressed size limit.`,
      );
    }

    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    let settled = false;
    pendingEntries += 1;
    activeEntryRemaining = maxEntryBytes;

    file.ondata = (err, chunk, final) => {
      if (err) {
        settled = true;
        throw err;
      }
      entryBytes += chunk.byteLength;
      totalBytes += chunk.byteLength;
      activeEntryRemaining = Math.max(0, maxEntryBytes - entryBytes);

      if (entryBytes > maxEntryBytes) {
        settled = true;
        file.terminate();
        throw new ZipLimitError(
          "entry-size",
          maxEntryBytes,
          `ZIP entry '${file.name}' exceeds the ${maxEntryBytes}-byte size limit.`,
        );
      }
      if (totalBytes > maxTotalBytes) {
        settled = true;
        file.terminate();
        throw new ZipLimitError(
          "total-size",
          maxTotalBytes,
          `ZIP archive exceeds the ${maxTotalBytes}-byte total decompressed size limit.`,
        );
      }

      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
      if (final) {
        settled = true;
        pendingEntries -= 1;
        activeEntryRemaining = maxEntryBytes;
        entries[file.name] = concatChunks(chunks, entryBytes);
      }
    };

    try {
      file.start();
    } catch (error) {
      if (!settled) pendingEntries -= 1;
      throw error;
    }
  };

  let offset = 0;
  while (offset < bytes.byteLength) {
    const remainingBudget = Math.max(0, Math.min(maxTotalBytes - totalBytes, activeEntryRemaining));
    const adaptiveChunk = Math.floor(remainingBudget / MAX_DEFLATE_RATIO);
    const step = Math.max(MIN_PUSH_CHUNK_BYTES, Math.min(MAX_PUSH_CHUNK_BYTES, adaptiveChunk));
    const end = Math.min(bytes.byteLength, offset + step);
    unzipper.push(bytes.subarray(offset, end), end >= bytes.byteLength);
    offset = end;
  }

  if (pendingEntries > 0) {
    throw new Error("Invalid or truncated ZIP archive.");
  }

  return entries;
}

/**
 * Async wrapper around {@link unzipBoundedSync} returning a rejected Promise on
 * invalid or over-limit archives.
 */
export function unzipBounded(
  data: ArrayBuffer | Uint8Array,
  options?: BoundedUnzipOptions,
): Promise<Record<string, Uint8Array>> {
  try {
    return Promise.resolve(unzipBoundedSync(data, options));
  } catch (error) {
    return Promise.reject(error);
  }
}
