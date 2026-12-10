import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { strFromU8, strToU8, Zip, ZipDeflate, ZipPassThrough, zipSync } from "fflate";
import { readZipCentralDirectoryInfo } from "@geolibre/core";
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
    const bomb = makeStreamingZip({
      "bomb.bin": new Uint8Array(10 * 1024 * 1024),
    });
    assert.ok(bomb.byteLength < 32 * 1024, "bomb archive itself is tiny");

    assert.throws(
      () =>
        unzipBoundedSync(bomb, {
          maxEntryBytes: 64 * 1024,
          maxTotalBytes: 64 * 1024,
        }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entry-size",
    );

    // Multi-entry streaming bomb exceeding total cap while each entry stays under entry cap.
    const multiBomb = makeStreamingZip({
      "a.bin": new Uint8Array(40 * 1024),
      "b.bin": new Uint8Array(40 * 1024),
    });
    assert.throws(
      () =>
        unzipBoundedSync(multiBomb, {
          maxEntryBytes: 64 * 1024,
          maxTotalBytes: 64 * 1024,
        }),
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

    // Must resolve the real EOCD (1 entry), NOT the spoofed 0-entry EOCD in the comment,
    // and must reject under default limits as ambiguous rather than returning {}.
    assert.throws(
      () => unzipBoundedSync(combined, { maxEntries: 0 }),
      (error: unknown) => error instanceof ZipLimitError && error.reason === "entries",
    );
    assert.throws(() => unzipBoundedSync(combined), /Invalid ZIP archive/);
  });

  it("readZipCentralDirectoryInfo handles classic 65535-entry archives and max-length comments on ZIP64", () => {
    // 1. Classic 65,535-entry archive with non-sentinel 32-bit CD size/offset and
    // bogus bytes immediately preceding the EOCD (must fall back to classic fields).
    const cdSize = 46;
    const classicBuf = new Uint8Array(cdSize + 20 + 22);
    const cdv = new DataView(classicBuf.buffer);
    // Valid central-directory header signature at offset 0.
    cdv.setUint32(0, 0x02014b50, true);
    // Put a bogus ZIP64 locator signature at eocdOffset - 20 pointing out-of-bounds.
    cdv.setUint32(cdSize, 0x07064b50, true);
    cdv.setBigUint64(cdSize + 8, 999999n, true);
    // Real EOCD at offset cdSize + 20: entryCount = 0xffff, cdSize = 46, cdOffset = 0.
    const eocdOff = cdSize + 20;
    cdv.setUint32(eocdOff, 0x06054b50, true);
    cdv.setUint16(eocdOff + 8, 0xffff, true);
    cdv.setUint16(eocdOff + 10, 0xffff, true);
    cdv.setUint32(eocdOff + 12, cdSize, true);
    cdv.setUint32(eocdOff + 16, 0, true);
    cdv.setUint16(eocdOff + 20, 0, true);
    const classicInfo = readZipCentralDirectoryInfo(classicBuf);
    assert.ok(classicInfo);
    assert.equal(classicInfo.entryCount, 65535);
    assert.equal(classicInfo.length, cdSize);
    assert.equal(classicInfo.offset, 0);

    // 2. ZIP64 archive with a max-length 65,535-byte EOCD comment (total > 65557 bytes).
    const commentLen = 65535;
    const z64CdSize = 46;
    const z64RecordSize = 56;
    const z64LocatorSize = 20;
    const eocdSize = 22;
    const z64RecordOff = z64CdSize;
    const z64LocatorOff = z64RecordOff + z64RecordSize;
    const z64EocdOff = z64LocatorOff + z64LocatorSize;
    const totalLen = z64EocdOff + eocdSize + commentLen;
    const z64Buf = new Uint8Array(totalLen);
    const zv = new DataView(z64Buf.buffer);
    // Valid central-directory header signature at offset 0
    zv.setUint32(0, 0x02014b50, true);
    // ZIP64 EOCD record at z64RecordOff
    zv.setUint32(z64RecordOff, 0x06064b50, true);
    zv.setBigUint64(z64RecordOff + 4, 44n, true);
    zv.setBigUint64(z64RecordOff + 24, 70000n, true);
    zv.setBigUint64(z64RecordOff + 32, 70000n, true);
    zv.setBigUint64(z64RecordOff + 40, BigInt(z64CdSize), true);
    zv.setBigUint64(z64RecordOff + 48, 0n, true);
    // ZIP64 EOCD locator at z64LocatorOff
    zv.setUint32(z64LocatorOff, 0x07064b50, true);
    zv.setUint32(z64LocatorOff + 4, 0, true);
    zv.setBigUint64(z64LocatorOff + 8, BigInt(z64RecordOff), true);
    zv.setUint32(z64LocatorOff + 16, 1, true);
    // Classic EOCD at z64EocdOff with 65,535-byte comment
    zv.setUint32(z64EocdOff, 0x06054b50, true);
    zv.setUint16(z64EocdOff + 8, 0xffff, true);
    zv.setUint16(z64EocdOff + 10, 0xffff, true);
    zv.setUint32(z64EocdOff + 12, 0xffffffff, true);
    zv.setUint32(z64EocdOff + 16, 0xffffffff, true);
    zv.setUint16(z64EocdOff + 20, commentLen, true);
    const z64Info = readZipCentralDirectoryInfo(z64Buf);
    assert.ok(z64Info);
    assert.equal(z64Info.entryCount, 70000);
    assert.equal(z64Info.length, z64CdSize);
    assert.equal(z64Info.eocdOffset, z64EocdOff);

    // 3. Reject inconsistent single-disk EOCD entry counts (diskCount != totalCount,
    // or totalCount === 0 with non-zero central directory size), while accepting valid empty archives.
    const validEmpty = zipSync({});
    const emptyInfo = readZipCentralDirectoryInfo(validEmpty);
    assert.ok(emptyInfo);
    assert.equal(emptyInfo.entryCount, 0);
    assert.equal(emptyInfo.length, 0);

    const mismatchedDiskCount = new Uint8Array(validEmpty);
    new DataView(mismatchedDiskCount.buffer).setUint16(8, 1, true);
    assert.equal(readZipCentralDirectoryInfo(mismatchedDiskCount), undefined);

    const zeroCountNonEmptyCd = new Uint8Array(46 + 22);
    const zcv = new DataView(zeroCountNonEmptyCd.buffer);
    zcv.setUint32(0, 0x02014b50, true);
    zcv.setUint32(46, 0x06054b50, true);
    zcv.setUint16(46 + 8, 0, true);
    zcv.setUint16(46 + 10, 0, true);
    zcv.setUint32(46 + 12, 46, true);
    zcv.setUint32(46 + 16, 0, true);
    assert.equal(readZipCentralDirectoryInfo(zeroCountNonEmptyCd), undefined);

    // 4. Valid 1-entry ZIP64 archive with classic counts (1, 0xffff) and ZIP64 counts (1, 1)
    // resolves the 0xffff sentinel before comparing per-disk vs total entry counts.
    const mixedCdSize = 46;
    const mixedRecOff = mixedCdSize;
    const mixedLocOff = mixedRecOff + 56;
    const mixedEocdOff = mixedLocOff + 20;
    const mixedBuf = new Uint8Array(mixedEocdOff + 22);
    const mv = new DataView(mixedBuf.buffer);
    mv.setUint32(0, 0x02014b50, true);
    mv.setUint32(mixedRecOff, 0x06064b50, true);
    mv.setBigUint64(mixedRecOff + 4, 44n, true);
    mv.setBigUint64(mixedRecOff + 24, 1n, true);
    mv.setBigUint64(mixedRecOff + 32, 1n, true);
    mv.setBigUint64(mixedRecOff + 40, BigInt(mixedCdSize), true);
    mv.setBigUint64(mixedRecOff + 48, 0n, true);
    mv.setUint32(mixedLocOff, 0x07064b50, true);
    mv.setUint32(mixedLocOff + 4, 0, true);
    mv.setBigUint64(mixedLocOff + 8, BigInt(mixedRecOff), true);
    mv.setUint32(mixedLocOff + 16, 1, true);
    mv.setUint32(mixedEocdOff, 0x06054b50, true);
    mv.setUint16(mixedEocdOff + 8, 1, true);
    mv.setUint16(mixedEocdOff + 10, 0xffff, true);
    mv.setUint32(mixedEocdOff + 12, mixedCdSize, true);
    mv.setUint32(mixedEocdOff + 16, 0, true);
    mv.setUint16(mixedEocdOff + 20, 0, true);
    const mixedInfo = readZipCentralDirectoryInfo(mixedBuf);
    assert.ok(mixedInfo);
    assert.equal(mixedInfo.entryCount, 1);
    assert.equal(mixedInfo.length, mixedCdSize);
  });
});
