import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { createEmptyProject } from "@geolibre/core";
import { gzipSync, strToU8, zipSync, zlibSync } from "fflate";
import {
  InflateLimitError,
  gunzipBounded,
  unzlibBounded,
} from "../apps/geolibre-desktop/src/lib/bounded-gunzip";
import { DEFAULT_MAX_ZIP_ENTRIES } from "../apps/geolibre-desktop/src/lib/bounded-unzip";
import { CityJsonError } from "../apps/geolibre-desktop/src/lib/cityjson";
import { readArchiveModel } from "../apps/geolibre-desktop/src/lib/city-model-zip";
import { ImdfArchiveError, readImdfZip } from "../apps/geolibre-desktop/src/lib/imdf";
import {
  MAX_INLINE_FRAGMENT_ENCODED_BYTES,
  encodeInlineProjectFragment,
  parseInlineProjectFragment,
} from "../apps/geolibre-desktop/src/lib/inline-project-fragment";
import { decompressTileData } from "../apps/geolibre-desktop/src/lib/mbtiles-sqljs";

const ROOT = join(import.meta.dirname, "..");

/**
 * Every place the app inflates untrusted bytes
 * goes through a bounded helper. The static guard below is the contract; the
 * functional tests show the bounds hold where they were missing before.
 */
describe("archive and gzip bounds", () => {
  /** fflate symbols that inflate; importing one outside the allowlist fails the guard. */
  const INFLATING =
    /\b(unzipSync|unzip|gunzipSync|gunzip|unzlibSync|unzlib|inflateSync|inflate|decompressSync|decompress|Unzip|Gunzip|Unzlib|Inflate|Decompress|AsyncUnzipInflate|UnzipInflate)\b/;
  /** Modules that may inflate: each one caps bytes and entries itself. */
  const ALLOWED = new Set([
    "apps/geolibre-desktop/src/lib/bounded-unzip.ts",
    "apps/geolibre-desktop/src/lib/bounded-gunzip.ts",
    // Streaming reader with MAX_ZIP_GEOJSON_BYTES enforced per chunk.
    "apps/geolibre-desktop/src/lib/data-url.ts",
    // boundedInflate(): MAX_STREAM_BYTES / MAX_DECODED_BYTES.
    "apps/geolibre-desktop/src/lib/geopdf/pdf-objects.ts",
    // inflateCapped(): MAX_LABEL_BYTES with an InflateBudget.
    "packages/plugins/src/plugins/point-cloud-annotation/label-store.ts",
  ]);

  function* sourceFiles(dir: string): Generator<string> {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "src-tauri") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) yield* sourceFiles(full);
      else if (/\.(ts|tsx|mts)$/.test(name) && !/\.d\.ts$|\.test\./.test(name)) yield full;
    }
  }

  it("inflates only through the bounded helpers", () => {
    const offenders: string[] = [];
    for (const base of ["apps/geolibre-desktop/src", "packages", "workers"]) {
      for (const file of sourceFiles(join(ROOT, base))) {
        const text = readFileSync(file, "utf8");
        const imports = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']fflate["']/g)];
        if (imports.length === 0 && !/from\s*["']pako["']|DecompressionStream\(/.test(text))
          continue;
        const names = imports.flatMap((m) =>
          m[1].split(",").map((n) => n.trim().replace(/^type\s+/, "")),
        );
        const inflating = names.filter((n) => INFLATING.test(n));
        const pako = /from\s*["']pako["']/.test(text);
        const stream = /new DecompressionStream\(/.test(text);
        if ((inflating.length > 0 || pako || stream) && !ALLOWED.has(relative(ROOT, file))) {
          offenders.push(
            `${relative(ROOT, file)}: ${[...inflating, pako ? "pako" : "", stream ? "DecompressionStream" : ""].filter(Boolean).join(", ")}`,
          );
        }
      }
    }
    assert.deepEqual(
      offenders,
      [],
      "route inflation through lib/bounded-unzip.ts or lib/bounded-gunzip.ts, or justify an allowlist entry",
    );
    for (const file of ALLOWED)
      assert.ok(statSync(join(ROOT, file)).isFile(), `${file} is allowlisted but gone`);
  });

  it("gunzipBounded and unzlibBounded stop at the cap, and are exact below it", () => {
    const payload = new Uint8Array(1_000_000); // 1 MB of zeros: ~1 KB compressed
    const gz = gzipSync(payload);
    const zl = zlibSync(payload);
    assert.ok(gz.length < 4096);
    assert.deepEqual(gunzipBounded(gz, payload.length), payload);
    assert.deepEqual(unzlibBounded(zl, payload.length), payload);
    assert.throws(
      () => gunzipBounded(gz, payload.length - 1),
      (e) => e instanceof InflateLimitError && e.format === "gzip",
    );
    assert.throws(
      () => unzlibBounded(zl, 65_536),
      (e) => e instanceof InflateLimitError && e.format === "zlib" && e.limit === 65_536,
    );
    assert.deepEqual(gunzipBounded(gzipSync(new Uint8Array(0)), 0), new Uint8Array(0));
    assert.throws(() => gunzipBounded(gz, -1), RangeError);
  });

  it("the inline project fragment refuses an oversized payload and a gzip bomb", () => {
    const encoded = encodeInlineProjectFragment(createEmptyProject("ok"));
    assert.equal(parseInlineProjectFragment(`#geolibreProject=${encoded}`)?.name, "ok");
    const tooLong = "A".repeat(MAX_INLINE_FRAGMENT_ENCODED_BYTES + 1);
    assert.throws(
      () => parseInlineProjectFragment(`#geolibreProject=${tooLong}`),
      /exceeds the .*-byte limit/,
    );
    // 32 MB of spaces gzips to ~32 KB: well under the encoded cap, over the inflated one.
    const bomb = gzipSync(new Uint8Array(32 * 1024 * 1024).fill(0x20), { level: 9 });
    const b64 = Buffer.from(bomb)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    assert.ok(b64.length < MAX_INLINE_FRAGMENT_ENCODED_BYTES);
    assert.throws(() => parseInlineProjectFragment(`#geolibreProject=${b64}`), InflateLimitError);
  });

  it("MBTiles tile payloads are inflated within a cap and other bytes pass through", () => {
    const tile = strToU8("x".repeat(10_000));
    assert.deepEqual(decompressTileData(gzipSync(tile)), tile);
    assert.deepEqual(decompressTileData(zlibSync(tile)), tile);
    assert.throws(() => decompressTileData(gzipSync(tile), 9_999), InflateLimitError);
    assert.throws(() => decompressTileData(zlibSync(tile), 9_999), InflateLimitError);
    const raw = new Uint8Array([0x78, 0x9c, 0x00, 0x01]); // starts like zlib but is not
    assert.equal(decompressTileData(raw, 16), raw);
  });

  it("IMDF and city-model archives refuse an archive past the entry cap, with their own error types", () => {
    const entries: Record<string, Uint8Array> = {};
    for (let i = 0; i <= DEFAULT_MAX_ZIP_ENTRIES; i++) entries[`f${i}.txt`] = strToU8("x");
    const archive = zipSync(entries, { level: 0 });
    assert.throws(
      () => readImdfZip(archive),
      (e) => e instanceof ImdfArchiveError && /more than 16384 entries/.test(e.message),
    );
    assert.throws(
      () => readArchiveModel(archive, 1024),
      (e) => e instanceof CityJsonError && e.code === "zip" && /over the limits/.test(e.message),
    );
  });
});
