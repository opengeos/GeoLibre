import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync, strToU8 } from "fflate";
import { createEmptyProject } from "@geolibre/core";
import {
  consumeInlineProjectFragment,
  encodeInlineProjectFragment,
  INLINE_PROJECT_FRAGMENT_KEY,
  INLINE_VIEWER_FRAGMENT_KEY,
  parseInlineProjectFragment,
} from "../apps/geolibre-desktop/src/lib/inline-project-fragment";

describe("inline project URL fragment", () => {
  it("compresses and round-trips a valid project", () => {
    const project = createEmptyProject("Direct file");
    const encoded = encodeInlineProjectFragment(project);
    assert.ok(!/[+/=]/.test(encoded));
    const parsed = parseInlineProjectFragment(`#${INLINE_PROJECT_FRAGMENT_KEY}=${encoded}`);
    assert.equal(parsed?.name, project.name);
    assert.deepEqual(parsed?.mapView, project.mapView);
    assert.deepEqual(parsed?.layers, project.layers);
  });

  it("ignores ordinary fragments", () => {
    assert.equal(parseInlineProjectFragment("#/map"), null);
  });

  it("erases the payload before returning the project", () => {
    const encoded = encodeInlineProjectFragment(createEmptyProject("One shot"));
    const calls: unknown[][] = [];
    const parsed = consumeInlineProjectFragment(
      { hash: `#${INLINE_PROJECT_FRAGMENT_KEY}=${encoded}`, pathname: "/", search: "?embed=1" },
      { replaceState: (...args: unknown[]) => calls.push(args) },
    );
    assert.equal(parsed?.name, "One shot");
    assert.deepEqual(calls, [[null, "", "/?embed=1"]]);
  });

  it("restores a viewer hash route after consuming the payload", () => {
    const encoded = encodeInlineProjectFragment(createEmptyProject("Hash route"));
    const calls: unknown[][] = [];
    const parsed = consumeInlineProjectFragment(
      {
        hash: `#${INLINE_PROJECT_FRAGMENT_KEY}=${encoded}&${INLINE_VIEWER_FRAGMENT_KEY}=${encodeURIComponent("#/view")}`,
        pathname: "/app",
        search: "?embed=1",
      },
      { replaceState: (...args: unknown[]) => calls.push(args) },
    );
    assert.equal(parsed?.name, "Hash route");
    assert.deepEqual(calls, [[null, "", "/app?embed=1#/view"]]);
  });

  it("also erases malformed encoded input", () => {
    const calls: unknown[][] = [];
    assert.throws(() =>
      consumeInlineProjectFragment(
        { hash: `#${INLINE_PROJECT_FRAGMENT_KEY}=bad`, pathname: "/", search: "" },
        { replaceState: (...args: unknown[]) => calls.push(args) },
      ),
    );
    assert.equal(calls.length, 1);
  });

  it("rejects gzip-compressed fragments whose decompressed payload exceeds the 64 MiB cap", () => {
    const baseJson = JSON.stringify(createEmptyProject("Oversized"));
    const padded = `${" ".repeat(65 * 1024 * 1024)}${baseJson}`;
    const compressed = gzipSync(strToU8(padded), { level: 1 });
    const base64Url = Buffer.from(compressed)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    assert.throws(
      () => parseInlineProjectFragment(`#${INLINE_PROJECT_FRAGMENT_KEY}=${base64Url}`),
      /exceeds/i,
    );
  });

  it("rejects gzip fragments with oversized FNAME headers immediately", () => {
    const base = gzipSync(strToU8(JSON.stringify(createEmptyProject("Small"))));
    const fname = new Uint8Array(128 * 1024).fill(0x61);
    const crafted = new Uint8Array(10 + fname.length + 1 + (base.length - 10));
    crafted.set([0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3], 0);
    crafted.set(fname, 10);
    crafted[10 + fname.length] = 0;
    crafted.set(base.subarray(10), 10 + fname.length + 1);
    const base64Url = Buffer.from(crafted)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    assert.throws(
      () => parseInlineProjectFragment(`#${INLINE_PROJECT_FRAGMENT_KEY}=${base64Url}`),
      /header exceeds/i,
    );
  });

  it("rejects gzip fragments missing their 8-byte trailer", () => {
    const valid = gzipSync(strToU8(JSON.stringify(createEmptyProject("Truncated"))));
    const truncated = valid.subarray(0, valid.length - 8);
    const base64Url = Buffer.from(truncated)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    assert.throws(
      () => parseInlineProjectFragment(`#${INLINE_PROJECT_FRAGMENT_KEY}=${base64Url}`),
      /invalid gzip data/i,
    );
  });
});
