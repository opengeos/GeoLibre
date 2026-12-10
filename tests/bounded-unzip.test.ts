import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strFromU8, strToU8, Zip, ZipDeflate, ZipPassThrough, zipSync } from "fflate";
import {
  DEFAULT_MAX_ZIP_ENTRIES,
  unzipBounded,
  unzipBoundedSync,
  ZipLimitError,
} from "../apps/geolibre-desktop/src/lib/bounded-unzip";
import {
  bundleFromZipBytes,
  MAX_PLUGIN_ARCHIVE_ENTRIES,
} from "../apps/geolibre-desktop/src/lib/plugin-archive-unpack";
import { unzipArchive } from "../apps/geolibre-desktop/src/lib/file-io/vector-shared";

/** Create a streaming ZIP with data descriptors (local headers omit `originalSize`). */
function makeStreamingZip(
  files: Record<string, Uint8Array>,
  mode: "deflate" | "store" = "deflate",
): Uint8Array {
  const chunks: Uint8Array[] = [];
  const zipper = new Zip((err, data) => {
    if (err) throw err;
    chunks.push(data);
  });
  for (const [name, payload] of Object.entries(files)) {
    const entry = mode === "store" ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 9 });
    zipper.add(entry);
    entry.push(payload, true);
  }
  zipper.end();
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

describe("bounded ZIP decompression", () => {
  it("unpacks valid stored, deflated, and empty archives cleanly", async () => {
    const zip = zipSync({
      "dir/": new Uint8Array(0),
      "stored.txt": [strToU8("hello stored"), { level: 0 }],
      "deflated.txt": [strToU8("hello deflated ".repeat(200)), { level: 9 }],
      "empty.txt": new Uint8Array(0),
    });

    const entries = await unzipBounded(zip);
    assert.equal(strFromU8(entries["stored.txt"]), "hello stored");
    assert.equal(strFromU8(entries["deflated.txt"]), "hello deflated ".repeat(200));
    assert.equal(entries["empty.txt"].byteLength, 0);
    assert.equal(entries["dir/"].byteLength, 0);

    const emptyZip = zipSync({});
    assert.deepEqual(unzipBoundedSync(emptyZip), {});
  });

  it("supports entry filtering without decompressing excluded entries", () => {
    const zip = zipSync({
      "keep.txt": strToU8("kept"),
      "skip.bin": new Uint8Array(50_000),
    });
    const entries = unzipBoundedSync(zip, {
      maxTotalBytes: 100,
      filter: (entry) => entry.name.endsWith(".txt"),
    });
    assert.deepEqual(Object.keys(entries), ["keep.txt"]);
    assert.equal(strFromU8(entries["keep.txt"]), "kept");
  });

  it("rejects archives exceeding the entry-count cap", async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 12; i += 1) {
      files[`f${i}.txt`] = strToU8(`file-${i}`);
    }
    const zip = zipSync(files);

    assert.throws(
      () => unzipBoundedSync(zip, { maxEntries: 10 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entries",
    );
    await assert.rejects(
      unzipArchive(zip, { maxEntries: 10 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entries",
    );
  });

  it("rejects archives exceeding the cumulative decompressed-byte cap across entries", () => {
    const zip = zipSync({
      "a.bin": new Uint8Array(6000),
      "b.bin": new Uint8Array(6000),
    });
    assert.throws(
      () => unzipBoundedSync(zip, { maxEntryBytes: 10_000, maxTotalBytes: 10_000 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "total-size",
    );
  });

  it("aborts a streaming data-descriptor zip bomb (no header originalSize) without OOM", () => {
    // 10 MB of zeros compresses to ~10 KB; local header has no originalSize.
    const bomb = makeStreamingZip({ "bomb.bin": new Uint8Array(10 * 1024 * 1024) });
    assert.ok(bomb.byteLength < 32 * 1024, "bomb archive itself is tiny");

    assert.throws(
      () => unzipBoundedSync(bomb, { maxEntryBytes: 64 * 1024, maxTotalBytes: 64 * 1024 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entry-size",
    );

    // Multi-entry streaming bomb exceeding total cap while each entry stays under entry cap.
    const multiBomb = makeStreamingZip({
      "a.bin": new Uint8Array(40 * 1024),
      "b.bin": new Uint8Array(40 * 1024),
    });
    assert.throws(
      () => unzipBoundedSync(multiBomb, { maxEntryBytes: 64 * 1024, maxTotalBytes: 64 * 1024 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "total-size",
    );
  });

  it("rejects non-ZIP input cleanly", async () => {
    await assert.rejects(
      unzipBounded(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
      /Invalid ZIP archive/,
    );
  });

  it("preserves data-descriptor entries whose payloads contain embedded PK signatures", async () => {
    const payload = new Uint8Array(304).fill(0x41);
    // Embed PK\x03\x04, PK\x07\x08, and PK\x01\x02 signatures inside the payload
    // (like a nested ZIP or JAR written via a streaming archiver with bit 3 set).
    payload.set([0x50, 0x4b, 0x03, 0x04], 88);
    payload.set([0x50, 0x4b, 0x07, 0x08], 100);
    payload.set([0x50, 0x4b, 0x01, 0x02], 140);

    for (const mode of ["store", "deflate"] as const) {
      const zip = makeStreamingZip({ "nested.bin": payload }, mode);
      const syncResult = unzipBoundedSync(zip);
      assert.deepEqual(syncResult["nested.bin"], payload, `${mode} sync payload intact`);

      const asyncResult = await unzipBounded(zip);
      assert.deepEqual(asyncResult["nested.bin"], payload, `${mode} async payload intact`);
    }
  });

  it("allows multi-thousand-entry archives (such as KMZ Super-Overlays) under the default entry cap", async () => {
    assert.ok(DEFAULT_MAX_ZIP_ENTRIES >= 16_384);
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 2500; i += 1) {
      files[`tiles/t${i}.png`] = new Uint8Array([1]);
    }
    const zip = zipSync(files, { level: 0 });
    const unpacked = await unzipArchive(zip);
    assert.equal(Object.keys(unpacked).length, 2500);
  });

  it("enforces entry-count caps in bundleFromZipBytes", async () => {
    const files: Record<string, Uint8Array> = {
      "plugin.json": strToU8(
        JSON.stringify({
          id: "demo",
          name: "Demo",
          version: "1.0.0",
          entry: "index.js",
        }),
      ),
      "index.js": strToU8("export default {};"),
    };
    for (let i = 0; i < MAX_PLUGIN_ARCHIVE_ENTRIES; i += 1) {
      files[`extra/file-${i}.txt`] = strToU8("x");
    }
    const zip = zipSync(files, { level: 0 });
    await assert.rejects(
      bundleFromZipBytes("too-many.zip", zip),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entries",
    );
  });

  it("rejects archives with a spoofed EOCD signature appended as comment garbage", () => {
    const valid = zipSync({ "a.txt": strToU8("ok") });
    // Build a fake 22-byte EOCD declaring 0 entries and append it as a comment tail.
    const fakeEocd = new Uint8Array(22);
    const dv = new DataView(fakeEocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(20, 0, true);
    const combined = new Uint8Array(valid.byteLength + fakeEocd.byteLength);
    combined.set(valid, 0);
    combined.set(fakeEocd, valid.byteLength);
    // Patch the real EOCD comment length to cover the appended fake EOCD bytes.
    const realEocdView = new DataView(combined.buffer, valid.byteLength - 22, 22);
    realEocdView.setUint16(20, fakeEocd.byteLength, true);

    // Must resolve the real EOCD (1 entry), NOT the spoofed 0-entry EOCD in the comment!
    assert.throws(
      () => unzipBoundedSync(combined, { maxEntries: 0 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entries",
    );
  });
});
