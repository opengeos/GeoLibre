import { Gunzip, Unzlib } from "fflate";

const DECOMPRESS_INPUT_CHUNK_BYTES = 4096;

/** Hard upper bound on a single gzip member header (FEXTRA/FNAME/FCOMMENT/FHCRC). */
export const MAX_GZIP_HEADER_BYTES = 64 * 1024;

/**
 * Maximum compressed input bytes that may be fed into a streaming `Gunzip`
 * decoder without producing any output. Guards against quadratic header
 * rescanning on subsequent members of a multi-member gzip stream.
 */
const MAX_GZIP_PENDING_INPUT_BYTES = 128 * 1024;

/** Thrown when bounded decompression exceeds its output or header size cap. */
export class DecompressionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecompressionLimitError";
  }
}

/** Concatenate byte chunks into a single `Uint8Array`. */
export function concatByteChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Compute the byte length of the leading RFC 1952 gzip header in a single
 * linear scan, throwing {@link DecompressionLimitError} if the header exceeds
 * {@link MAX_GZIP_HEADER_BYTES}. Returning the exact header length lets the
 * streaming decompressor consume the entire header in one push without
 * quadratic rescanning.
 */
function gzipHeaderLength(data: Uint8Array, label: string): number {
  if (data.byteLength < 10 || data[0] !== 0x1f || data[1] !== 0x8b) {
    return 0;
  }
  const flg = data[3];
  const limit = Math.min(data.byteLength, MAX_GZIP_HEADER_BYTES);
  let pos = 10;

  if (flg & 0x04) {
    if (pos + 2 > limit) {
      if (data.byteLength > MAX_GZIP_HEADER_BYTES) {
        throw new DecompressionLimitError(
          `${label} gzip header exceeds ${MAX_GZIP_HEADER_BYTES} bytes.`,
        );
      }
      return data.byteLength;
    }
    const xlen = data[pos] | (data[pos + 1] << 8);
    pos += 2 + xlen;
    if (pos > MAX_GZIP_HEADER_BYTES) {
      throw new DecompressionLimitError(
        `${label} gzip header exceeds ${MAX_GZIP_HEADER_BYTES} bytes.`,
      );
    }
  }

  if (flg & 0x08) {
    while (pos < limit && data[pos] !== 0) pos += 1;
    if (pos >= MAX_GZIP_HEADER_BYTES) {
      throw new DecompressionLimitError(
        `${label} gzip header exceeds ${MAX_GZIP_HEADER_BYTES} bytes.`,
      );
    }
    if (pos < data.byteLength) pos += 1;
  }

  if (flg & 0x10) {
    while (pos < limit && data[pos] !== 0) pos += 1;
    if (pos >= MAX_GZIP_HEADER_BYTES) {
      throw new DecompressionLimitError(
        `${label} gzip header exceeds ${MAX_GZIP_HEADER_BYTES} bytes.`,
      );
    }
    if (pos < data.byteLength) pos += 1;
  }

  if (flg & 0x02) {
    pos += 2;
    if (pos > MAX_GZIP_HEADER_BYTES) {
      throw new DecompressionLimitError(
        `${label} gzip header exceeds ${MAX_GZIP_HEADER_BYTES} bytes.`,
      );
    }
  }

  return Math.min(pos, data.byteLength);
}

function inflateStreamBounded(
  StreamCtor: typeof Gunzip | typeof Unzlib,
  data: Uint8Array,
  maxBytes: number,
  label: string,
  isGzip: boolean,
): Uint8Array {
  const initialHeaderLen = isGzip ? gzipHeaderLength(data, label) : 0;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let pendingWithoutOutput = 0;

  const stream = new StreamCtor((chunk) => {
    if (chunk.byteLength > 0) {
      pendingWithoutOutput = 0;
    }
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new DecompressionLimitError(`${label} exceeds ${maxBytes} bytes when decompressed.`);
    }
    chunks.push(chunk.slice());
  });

  if (data.byteLength === 0) {
    stream.push(data, true);
  } else {
    let offset = 0;
    if (initialHeaderLen > 0) {
      const firstEnd = Math.min(
        data.byteLength,
        Math.max(initialHeaderLen, DECOMPRESS_INPUT_CHUNK_BYTES),
      );
      stream.push(data.subarray(0, firstEnd), firstEnd >= data.byteLength);
      offset = firstEnd;
    }
    while (offset < data.byteLength) {
      const end = Math.min(offset + DECOMPRESS_INPUT_CHUNK_BYTES, data.byteLength);
      const slice = data.subarray(offset, end);
      if (isGzip) {
        pendingWithoutOutput += slice.byteLength;
        if (pendingWithoutOutput > MAX_GZIP_PENDING_INPUT_BYTES) {
          throw new DecompressionLimitError(
            `${label} gzip header exceeds ${MAX_GZIP_PENDING_INPUT_BYTES} bytes.`,
          );
        }
      }
      stream.push(slice, end >= data.byteLength);
      offset = end;
    }
  }

  return concatByteChunks(chunks, total);
}

/** Decompress a gzip payload while bounding both header and output sizes. */
export function gunzipBounded(data: Uint8Array, maxBytes: number, label = "Payload"): Uint8Array {
  return inflateStreamBounded(Gunzip, data, maxBytes, label, true);
}

/** Decompress a zlib payload while bounding output size. */
export function unzlibBounded(data: Uint8Array, maxBytes: number, label = "Payload"): Uint8Array {
  return inflateStreamBounded(Unzlib, data, maxBytes, label, false);
}
