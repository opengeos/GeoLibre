import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync, zlibSync } from "fflate";
import {
  DecompressionLimitError,
  gunzipBounded,
  MAX_GZIP_HEADER_BYTES,
  unzlibBounded,
} from "../apps/geolibre-desktop/src/lib/bounded-inflate";

function buildGzipWithFname(payload: Uint8Array, fnameLen: number): Uint8Array {
  const base = gzipSync(payload);
  const fname = new Uint8Array(fnameLen).fill(0x61);
  const out = new Uint8Array(10 + fname.length + 1 + (base.length - 10));
  out.set([0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3], 0);
  out.set(fname, 10);
  out[10 + fname.length] = 0;
  out.set(base.subarray(10), 10 + fname.length + 1);
  return out;
}

describe("bounded-inflate", () => {
  it("inflates single-member and multi-member gzip streams and zlib streams", () => {
    const a = new Uint8Array([1, 2, 3, 4, 5]);
    const b = new Uint8Array([6, 7, 8, 9]);
    const gzA = gzipSync(a);
    const gzB = gzipSync(b);
    const multi = new Uint8Array(gzA.length + gzB.length);
    multi.set(gzA, 0);
    multi.set(gzB, gzA.length);

    assert.deepEqual(gunzipBounded(gzA, 1024), a);
    assert.deepEqual(gunzipBounded(multi, 1024), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    assert.deepEqual(gunzipBounded(gzipSync(new Uint8Array(0)), 1024), new Uint8Array(0));
    assert.deepEqual(unzlibBounded(zlibSync(a), 1024), a);
  });

  it("rejects header-only, truncated-trailer, and corrupt-CRC gzip payloads", () => {
    assert.throws(
      () => gunzipBounded(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), 1024),
      /invalid gzip data/i,
    );
    const valid = gzipSync(new Uint8Array(1024).fill(7));
    assert.throws(
      () => gunzipBounded(valid.subarray(0, valid.length - 8), 4096),
      /invalid gzip data/i,
    );
    const badCrc = valid.slice();
    badCrc[badCrc.length - 8] ^= 0xff;
    assert.throws(() => gunzipBounded(badCrc, 4096), /invalid gzip data/i);
  });

  it("rejects oversized decompressed output and oversized gzip headers", () => {
    const big = new Uint8Array(64 * 1024).fill(0x41);
    assert.throws(
      () => gunzipBounded(gzipSync(big, { level: 1 }), 4096, "Test"),
      DecompressionLimitError,
    );
    assert.throws(
      () => unzlibBounded(zlibSync(big, { level: 1 }), 4096, "Test"),
      DecompressionLimitError,
    );
    assert.throws(
      () =>
        gunzipBounded(buildGzipWithFname(new Uint8Array([1, 2]), MAX_GZIP_HEADER_BYTES + 16), 4096),
      DecompressionLimitError,
    );
  });
});
