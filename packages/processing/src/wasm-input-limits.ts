/**
 * Maximum raw byte size of a single raster input staged into the in-browser
 * 32-bit WASI/WASM Whitebox runner.
 *
 * Whitebox decodes the full DEM to `f64` (8 bytes/pixel) and allocates a
 * matching output grid inside wasm32's 4 GiB address space, on top of worker
 * IPC and WASI virtual filesystem buffers. Attempting to load a >1 GiB GeoTIFF
 * into local WASM can trigger an OS/WebView OOM kill with no JS exception.
 */
export const MAX_WASM_RASTER_INPUT_BYTES = 256 * 1024 * 1024;

/** Maximum raw byte size of a single non-raster binary input (LiDAR / file_in) in WASM. */
export const MAX_WASM_BINARY_INPUT_BYTES = 512 * 1024 * 1024;

/**
 * Maximum decoded raster sample count (`width * height * samplesPerPixel`)
 * admitted to the in-browser WASM Whitebox runner.
 *
 * Matches `MAX_BROWSER_COG_CONVERSION_SAMPLES` (100M) because compressed
 * GeoTIFFs well below {@link MAX_WASM_RASTER_INPUT_BYTES} can still expand to
 * gigabytes of `f64` cells inside WASM and cannot be converted back to COG in
 * the browser.
 */
export const MAX_WASM_RASTER_SAMPLES = 100_000_000;

export type WasmBinaryInputKind = "raster_in" | "lidar_in" | "file_in";

export interface TiffDimensions {
  width: number;
  height: number;
  samplesPerPixel: number;
}

/**
 * Raised before allocating or launching WASM when an input exceeds safe
 * in-browser memory limits, so the UI can report why the analysis cannot run
 * locally without crashing the application.
 */
export class WasmInputTooLargeError extends Error {
  readonly inputName: string;
  readonly actualBytes?: number;
  readonly limitBytes?: number;
  readonly actualSamples?: number;
  readonly limitSamples?: number;

  constructor(
    message: string,
    details: {
      inputName: string;
      actualBytes?: number;
      limitBytes?: number;
      actualSamples?: number;
      limitSamples?: number;
    },
  ) {
    super(message);
    this.name = "WasmInputTooLargeError";
    this.inputName = details.inputName;
    this.actualBytes = details.actualBytes;
    this.limitBytes = details.limitBytes;
    this.actualSamples = details.actualSamples;
    this.limitSamples = details.limitSamples;
  }
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return mib >= 100 ? `${Math.round(mib)} MiB` : `${mib.toFixed(1)} MiB`;
}

function formatMegapixels(samples: number): string {
  const mp = samples / 1_000_000;
  return `${mp >= 100 ? Math.round(mp) : mp.toFixed(1)}M`;
}

/** Build a clear user-facing error when a binary input exceeds the WASM byte ceiling. */
export function wasmByteLimitError(
  inputName: string,
  actualBytes: number | undefined,
  limitBytes: number,
): WasmInputTooLargeError {
  const sizePart = actualBytes !== undefined ? ` (${formatMiB(actualBytes)})` : "";
  return new WasmInputTooLargeError(
    `Input "${inputName}"${sizePart} exceeds the ${formatMiB(limitBytes)} limit for local (WASM) processing. Turn off "Run locally (WASM)" to use the Python sidecar, or clip/downsample the raster first.`,
    { inputName, actualBytes, limitBytes },
  );
}

/** Build a clear user-facing error when a GeoTIFF's decoded sample count exceeds the WASM ceiling. */
export function wasmSampleLimitError(
  inputName: string,
  dims: TiffDimensions,
  limitSamples = MAX_WASM_RASTER_SAMPLES,
): WasmInputTooLargeError {
  const actualSamples = dims.width * dims.height * Math.max(dims.samplesPerPixel, 1);
  return new WasmInputTooLargeError(
    `Input "${inputName}" (${dims.width} x ${dims.height}, ${formatMegapixels(actualSamples)} samples) exceeds the ${formatMegapixels(limitSamples)}-sample limit for local (WASM) processing. Turn off "Run locally (WASM)" to use the Python sidecar, or clip/downsample the raster first.`,
    { inputName, actualSamples, limitSamples },
  );
}

/**
 * Maximum raw byte size permitted for a WASM binary parameter kind.
 *
 * @param kind - Whitebox parameter kind.
 * @returns Byte limit.
 */
export function wasmByteLimitForKind(kind: WasmBinaryInputKind): number {
  return kind === "raster_in" ? MAX_WASM_RASTER_INPUT_BYTES : MAX_WASM_BINARY_INPUT_BYTES;
}

function readBigUint64Safe(view: DataView, offset: number, littleEndian: boolean): number | null {
  if (offset < 0 || offset + 8 > view.byteLength) return null;
  const hi = view.getUint32(littleEndian ? offset + 4 : offset, littleEndian);
  const lo = view.getUint32(littleEndian ? offset : offset + 4, littleEndian);
  const value = hi * 0x1_0000_0000 + lo;
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Inspect a classic TIFF (magic 42) or BigTIFF (magic 43) header and IFD0 to
 * extract `ImageWidth`, `ImageLength`, and `SamplesPerPixel` without decoding
 * any raster pixel data.
 *
 * Returns `null` for non-TIFF or truncated/unreadable headers so callers can
 * fall back safely.
 */
export function inspectTiffDimensions(bytes: Uint8Array): TiffDimensions | null {
  if (bytes.byteLength < 16) return null;
  const littleEndian = bytes[0] === 0x49 && bytes[1] === 0x49;
  const bigEndian = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if (!littleEndian && !bigEndian) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint16(2, littleEndian);

  let width: number | null = null;
  let height: number | null = null;
  let samplesPerPixel = 1;

  const applyTag = (tag: number, value: number | null) => {
    if (value === null || value <= 0) return;
    if (tag === 256) width = value;
    else if (tag === 257) height = value;
    else if (tag === 277) samplesPerPixel = value;
  };

  if (magic === 42) {
    const ifdOffset = view.getUint32(4, littleEndian);
    if (ifdOffset < 8 || ifdOffset + 2 > view.byteLength) return null;
    const entryCount = view.getUint16(ifdOffset, littleEndian);
    const maxEntries = Math.min(entryCount, 2048);
    for (let i = 0; i < maxEntries; i++) {
      const entryOffset = ifdOffset + 2 + i * 12;
      if (entryOffset + 12 > view.byteLength) break;
      const tag = view.getUint16(entryOffset, littleEndian);
      if (tag !== 256 && tag !== 257 && tag !== 277) continue;
      const type = view.getUint16(entryOffset + 2, littleEndian);
      const count = view.getUint32(entryOffset + 4, littleEndian);
      if (count !== 1) continue;
      if (type === 3) {
        applyTag(tag, view.getUint16(entryOffset + 8, littleEndian));
      } else if (type === 4) {
        applyTag(tag, view.getUint32(entryOffset + 8, littleEndian));
      }
    }
  } else if (magic === 43) {
    const offsetByteSize = view.getUint16(4, littleEndian);
    const zero = view.getUint16(6, littleEndian);
    if (offsetByteSize !== 8 || zero !== 0) return null;
    const ifdOffset = readBigUint64Safe(view, 8, littleEndian);
    if (ifdOffset === null || ifdOffset < 16 || ifdOffset + 8 > view.byteLength) return null;
    const entryCount = readBigUint64Safe(view, ifdOffset, littleEndian);
    if (entryCount === null) return null;
    const maxEntries = Math.min(entryCount, 2048);
    for (let i = 0; i < maxEntries; i++) {
      const entryOffset = ifdOffset + 8 + i * 20;
      if (entryOffset + 20 > view.byteLength) break;
      const tag = view.getUint16(entryOffset, littleEndian);
      if (tag !== 256 && tag !== 257 && tag !== 277) continue;
      const type = view.getUint16(entryOffset + 2, littleEndian);
      const count = readBigUint64Safe(view, entryOffset + 4, littleEndian);
      if (count !== 1) continue;
      if (type === 3) {
        applyTag(tag, view.getUint16(entryOffset + 12, littleEndian));
      } else if (type === 4) {
        applyTag(tag, view.getUint32(entryOffset + 12, littleEndian));
      } else if (type === 16) {
        applyTag(tag, readBigUint64Safe(view, entryOffset + 12, littleEndian));
      }
    }
  } else {
    return null;
  }

  if (width === null || height === null) return null;
  return { width, height, samplesPerPixel };
}

/**
 * Validate raw byte size (and decoded GeoTIFF dimensions for rasters) before
 * staging an input into the WASM Whitebox runner.
 *
 * @throws {WasmInputTooLargeError} When the input exceeds safe WASM limits.
 */
export function validateWasmBinaryInput(
  bytes: Uint8Array,
  kind: WasmBinaryInputKind,
  inputName: string,
): void {
  const limitBytes = wasmByteLimitForKind(kind);
  if (bytes.byteLength > limitBytes) {
    throw wasmByteLimitError(inputName, bytes.byteLength, limitBytes);
  }
  if (kind === "raster_in") {
    const dims = inspectTiffDimensions(bytes);
    if (dims) {
      const samples = dims.width * dims.height * Math.max(dims.samplesPerPixel, 1);
      if (!Number.isSafeInteger(samples) || samples > MAX_WASM_RASTER_SAMPLES) {
        throw wasmSampleLimitError(inputName, dims, MAX_WASM_RASTER_SAMPLES);
      }
    }
  }
}

/**
 * Read a `Response` body up to `maxBytes`, aborting early if `Content-Length`
 * or the streamed byte total exceeds the ceiling so oversized files are never
 * buffered whole in RAM.
 *
 * @throws {WasmInputTooLargeError} When the response exceeds `maxBytes`.
 */
export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  inputName: string,
): Promise<Uint8Array> {
  const rawLength = response.headers.get("content-length");
  const declared = rawLength !== null && rawLength.trim() !== "" ? Number(rawLength) : Number.NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw wasmByteLimitError(inputName, declared, maxBytes);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw wasmByteLimitError(inputName, bytes.byteLength, maxBytes);
    }
    return bytes;
  }
  // When Content-Length is known and within the ceiling, fill one preallocated
  // buffer directly to avoid a 2x peak memory spike while concatenating chunks.
  let target: Uint8Array | null =
    Number.isInteger(declared) && declared > 0 && declared <= maxBytes
      ? new Uint8Array(declared)
      : null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const nextTotal = total + value.byteLength;
      if (nextTotal > maxBytes) {
        throw wasmByteLimitError(inputName, nextTotal, maxBytes);
      }
      if (target) {
        if (nextTotal <= target.byteLength) {
          target.set(value, total);
        } else {
          // Server sent more bytes than declared (still within maxBytes): spill to chunk list.
          if (total > 0) chunks.push(target.subarray(0, total));
          target = null;
          chunks.push(value);
        }
      } else {
        chunks.push(value);
      }
      total = nextTotal;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (target) {
    return total === target.byteLength ? target : target.subarray(0, total);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
