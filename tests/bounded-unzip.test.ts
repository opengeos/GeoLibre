import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strFromU8, strToU8, Zip, ZipDeflate, zipSync } from "fflate";
import {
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
function makeStreamingZip(files: Record<string, Uint8Array>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const zipper = new Zip((err, data) => {
    if (err) throw err;
    chunks.push(data);
  });
  for (const [name, payload] of Object.entries(files)) {
    const entry = new ZipDeflate(name, { level: 9 });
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
});
