import { readZipCentralDirectoryInfo } from "@geolibre/core";
import { unzip, unzipSync } from "fflate";

/**
 * Default cap on total entries inspected in an untrusted ZIP archive.
 * Sized to accommodate large KMZ Super-Overlays (which can contain thousands of
 * ground-overlay tiles) while still bounding million-entry archive bombs.
 */
export const DEFAULT_MAX_ZIP_ENTRIES = 16_384;

/** Default cap on decompressed bytes for any single entry (256 MB). */
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;

/** Default cap on cumulative decompressed bytes across an archive (512 MB). */
export const DEFAULT_MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;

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
  size: number;
  originalSize: number;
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

interface UnzipPlan {
  selected: boolean[];
  maxEntryBytes: number;
  maxTotalBytes: number;
  hasSelected: boolean;
}

/**
 * Inspect the ZIP central directory with zero decompression and validate
 * entry-count, per-entry byte, and cumulative byte caps before any output
 * buffers are allocated or worker decompression starts.
 */
function planBoundedUnzip(bytes: Uint8Array, options: BoundedUnzipOptions): UnzipPlan {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_ZIP_TOTAL_BYTES;
  const filter = options.filter;

  const centralDirectory = readZipCentralDirectoryInfo(bytes);
  if (!centralDirectory) {
    throw new Error("Invalid ZIP archive.");
  }
  const declaredCount = centralDirectory.entryCount;
  if (declaredCount > maxEntries) {
    throw new ZipLimitError(
      "entries",
      maxEntries,
      `ZIP archive exceeds the maximum entry count of ${maxEntries}.`,
    );
  }
  if (declaredCount === 0) {
    return { selected: [], maxEntryBytes, maxTotalBytes, hasSelected: false };
  }

  const selected: boolean[] = [];
  let entryCount = 0;
  let totalBytes = 0;
  let hasSelected = false;

  // Walk only the central directory (`filter` always returns false so nothing
  // is inflated during validation). fflate allocates fixed output buffers of
  // `originalSize` (for deflated entries) or slices `size` (for stored entries),
  // so bounding those sizes here prevents zip bombs from allocating past caps.
  unzipSync(bytes, {
    filter(file) {
      entryCount += 1;
      if (entryCount > maxEntries) {
        throw new ZipLimitError(
          "entries",
          maxEntries,
          `ZIP archive exceeds the maximum entry count of ${maxEntries}.`,
        );
      }
      const keep = filter
        ? filter({
            name: file.name,
            size: file.size,
            originalSize: file.originalSize,
            compression: file.compression,
          })
        : true;
      if (!keep) {
        selected.push(false);
        return false;
      }

      const effectiveSize = file.compression === 0 ? file.size : file.originalSize;
      if (effectiveSize > maxEntryBytes) {
        throw new ZipLimitError(
          "entry-size",
          maxEntryBytes,
          `ZIP entry '${file.name}' exceeds the ${maxEntryBytes}-byte size limit.`,
        );
      }
      totalBytes += effectiveSize;
      if (totalBytes > maxTotalBytes) {
        throw new ZipLimitError(
          "total-size",
          maxTotalBytes,
          `ZIP archive exceeds the ${maxTotalBytes}-byte total decompressed size limit.`,
        );
      }
      selected.push(true);
      hasSelected = true;
      return false;
    },
  });

  return { selected, maxEntryBytes, maxTotalBytes, hasSelected };
}

function assertDecompressedBounds(
  entries: Record<string, Uint8Array>,
  maxEntryBytes: number,
  maxTotalBytes: number,
): Record<string, Uint8Array> {
  let totalBytes = 0;
  for (const [name, payload] of Object.entries(entries)) {
    if (payload.byteLength > maxEntryBytes) {
      throw new ZipLimitError(
        "entry-size",
        maxEntryBytes,
        `ZIP entry '${name}' exceeds the ${maxEntryBytes}-byte size limit.`,
      );
    }
    totalBytes += payload.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new ZipLimitError(
        "total-size",
        maxTotalBytes,
        `ZIP archive exceeds the ${maxTotalBytes}-byte total decompressed size limit.`,
      );
    }
  }
  return entries;
}

/**
 * Synchronously decompress a ZIP archive using its central directory, enforcing
 * entry-count, per-entry byte, and cumulative decompressed-byte caps before
 * allocating output buffers so zip bombs cannot OOM.
 */
export function unzipBoundedSync(
  data: ArrayBuffer | Uint8Array,
  options: BoundedUnzipOptions = {},
): Record<string, Uint8Array> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const plan = planBoundedUnzip(bytes, options);
  if (!plan.hasSelected) return {};

  let idx = 0;
  const entries = unzipSync(bytes, {
    filter: () => plan.selected[idx++] ?? false,
  });
  return assertDecompressedBounds(entries, plan.maxEntryBytes, plan.maxTotalBytes);
}

/**
 * Asynchronously decompress a ZIP archive using its central directory, running
 * central-directory limit checks upfront and delegating large entry inflation
 * to `fflate`'s async worker-backed `unzip` so the UI thread stays responsive.
 */
export function unzipBounded(
  data: ArrayBuffer | Uint8Array,
  options: BoundedUnzipOptions = {},
): Promise<Record<string, Uint8Array>> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let plan: UnzipPlan;
  try {
    plan = planBoundedUnzip(bytes, options);
  } catch (error) {
    return Promise.reject(error);
  }
  if (!plan.hasSelected) return Promise.resolve({});

  return new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    let idx = 0;
    unzip(
      bytes,
      {
        filter: () => plan.selected[idx++] ?? false,
      },
      (error, entries) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(assertDecompressedBounds(entries, plan.maxEntryBytes, plan.maxTotalBytes));
        } catch (boundsError) {
          reject(boundsError);
        }
      },
    );
  });
}
