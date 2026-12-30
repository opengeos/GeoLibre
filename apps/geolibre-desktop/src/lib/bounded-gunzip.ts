/**
 * Bounded gzip / zlib inflation of untrusted bytes.
 *
 * `gunzipSync` and `unzlibSync` allocate whatever the stream inflates to, so a
 * kilobyte of crafted input can ask for gigabytes. These helpers feed the
 * input to fflate's streaming inflaters a slice at a time and stop as soon as
 * the output passes `maxBytes`, so the memory a hostile payload can claim is
 * bounded by the cap plus one slice's worth of output.
 */
import { Gunzip, Unzlib } from "fflate";

export type InflateLimitFormat = "gzip" | "zlib";

export class InflateLimitError extends Error {
  readonly format: InflateLimitFormat;
  readonly limit: number;

  constructor(format: InflateLimitFormat, limit: number) {
    super(`${format} payload inflates past the ${limit}-byte limit.`);
    this.name = "InflateLimitError";
    this.format = format;
    this.limit = limit;
  }
}

/**
 * Input slice fed per step. At deflate's maximum 1032:1 ratio one slice can
 * emit about 16.5 MiB, which is the most a hostile stream can claim past the
 * cap before the next check stops it.
 */
const INPUT_SLICE_BYTES = 16 * 1024;

function inflateBounded(
  data: Uint8Array,
  maxBytes: number,
  format: InflateLimitFormat,
  create: (onData: (chunk: Uint8Array, final: boolean) => void) => {
    push(chunk: Uint8Array, final?: boolean): void;
  },
): Uint8Array {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative number");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inflater = create((chunk) => {
    total += chunk.byteLength;
    if (total > maxBytes) throw new InflateLimitError(format, maxBytes);
    chunks.push(chunk);
  });
  for (let at = 0; at < data.length || at === 0; at += INPUT_SLICE_BYTES) {
    const end = Math.min(at + INPUT_SLICE_BYTES, data.length);
    inflater.push(data.subarray(at, end), end === data.length);
    if (end === data.length) break;
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Inflate a gzip stream, throwing {@link InflateLimitError} past `maxBytes`. */
export function gunzipBounded(data: Uint8Array, maxBytes: number): Uint8Array {
  return inflateBounded(data, maxBytes, "gzip", (onData) => new Gunzip(onData));
}

/** Inflate a zlib stream, throwing {@link InflateLimitError} past `maxBytes`. */
export function unzlibBounded(data: Uint8Array, maxBytes: number): Uint8Array {
  return inflateBounded(data, maxBytes, "zlib", (onData) => new Unzlib(onData));
}
