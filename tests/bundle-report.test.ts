import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// scripts/bundle-report.mjs runs in CI after the web build. Drive it against a
// tiny fake build so the boot-set parsing and the report shape are checked
// without a real (multi-minute) build.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(repoRoot, "scripts", "bundle-report.mjs");

interface Report {
  budget: {
    rawBytes: number;
    gzipBytes: number;
    firstView: { rawBytes: number; gzipBytes: number };
  };
  boot: {
    js: { raw: number; gzip: number; files: Array<{ file: string; raw: number }> };
    css: { raw: number; files: Array<{ file: string }> };
  };
  firstView: { js: { raw: number; files: Array<{ file: string }> } };
  totals: { js: { raw: number }; wasm: { raw: number } };
  assets: Array<{
    file: string;
    kind: string;
    raw: number;
    gzip: number;
    boot: boolean;
    firstView: boolean;
  }>;
}

// The fake build's assets/. index.html names only main-a (entry) and vendor-b
// (modulepreload); dep-f is reached only through main-a's static import, and
// lazy-c only through a dynamic one, so it stays out of the boot set. App-h is
// imported dynamically too, but it and its static imports (dep-f, shared with
// boot, and ui-i) make up the first view.
const FILES: Record<string, string | Buffer> = {
  "main-a.js":
    // Vite's preload table comes first, ahead of the imports, in a real entry.
    'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/lazy-c.js"])))=>i.map(i=>d[i]);\n' +
    'import{f as d}from"./dep-f.js";import"./vendor-b.js";' +
    'const l=()=>import("./lazy-c.js");const app=()=>import("./App-h.js");\n' +
    // Import-shaped text after the import prelude is not an import.
    'const s=\'import "./lazy-c.js"\';/* import "./lazy-c.js" */\n' +
    "export const a = 1;\n".repeat(50),
  "vendor-b.js": "export const b = 2;\n".repeat(20),
  "dep-f.js": "export const f = 4;\n".repeat(30),
  "lazy-c.js": "export const c = 3;\n".repeat(200),
  "App-h.js":
    'import{f}from"./dep-f.js";import"./ui-i.js";const l=()=>import("./lazy-c.js");\n' +
    "export const h = 6;\n".repeat(60),
  "ui-i.js": "export const i = 7;\n".repeat(25),
  "engine-d.wasm": Buffer.alloc(4096, 7),
  "nested/worker-g.js": "export const g = 5;\n".repeat(40),
  "main-e.css": "body{color:red}\n",
};
const size = (file: string): number => Buffer.byteLength(FILES[file]);

const work = mkdtempSync(path.join(tmpdir(), "bundle-report-"));
after(() => rmSync(work, { recursive: true, force: true }));

/**
 * Write a fake build under a base path and run the report against it.
 *
 * @param base - The deployment base the fake index.html uses in its URLs.
 * @returns The parsed JSON report and the Markdown.
 */
function runReport(base: string): { report: Report; markdown: string } {
  const dist = mkdtempSync(path.join(work, "dist-"));
  const out = path.join(dist, "..", `${path.basename(dist)}-out`);
  mkdirSync(path.join(dist, "assets", "nested"), { recursive: true });
  for (const [file, content] of Object.entries(FILES)) {
    writeFileSync(path.join(dist, "assets", file), content);
  }
  writeFileSync(
    path.join(dist, "index.html"),
    [
      "<!doctype html><html><head>",
      `<script type="module" crossorigin src="${base}assets/main-a.js"></script>`,
      `<link rel="modulepreload" crossorigin href="${base}assets/vendor-b.js">`,
      `<link rel="stylesheet" crossorigin href="${base}assets/main-e.css">`,
      `<link rel="icon" href="${base}favicon.ico">`,
      '<script src="https://example.com/remote.js"></script>',
      "</head><body></body></html>",
    ].join("\n"),
  );
  execFileSync(process.execPath, [script, "--dist", dist, "--out", out], { encoding: "utf8" });
  return {
    report: JSON.parse(readFileSync(path.join(out, "bundle-report.json"), "utf8")) as Report,
    markdown: readFileSync(path.join(out, "bundle-report.md"), "utf8"),
  };
}

describe("bundle-report.mjs", () => {
  for (const base of ["/", "./", "/geolibre/"]) {
    it(`reads the boot set from index.html with base ${JSON.stringify(base)}`, () => {
      const { report } = runReport(base);
      assert.deepEqual(
        report.boot.js.files.map((f) => f.file),
        ["assets/main-a.js", "assets/vendor-b.js", "assets/dep-f.js"],
      );
      assert.deepEqual(
        report.boot.css.files.map((f) => f.file),
        ["assets/main-e.css"],
      );
      assert.equal(report.boot.js.raw, size("main-a.js") + size("vendor-b.js") + size("dep-f.js"));
    });
  }

  it("adds App's static imports to the boot set for the first view", () => {
    const { report, markdown } = runReport("/");
    assert.deepEqual(
      report.firstView.js.files.map((f) => f.file),
      [
        "assets/main-a.js",
        "assets/vendor-b.js",
        "assets/dep-f.js",
        "assets/App-h.js",
        "assets/ui-i.js",
      ],
    );
    assert.equal(
      report.firstView.js.raw,
      ["main-a.js", "vendor-b.js", "dep-f.js", "App-h.js", "ui-i.js"]
        .map(size)
        .reduce((a, b) => a + b),
    );
    assert.ok(report.budget.firstView.rawBytes > 0 && report.budget.firstView.gzipBytes > 0);
    assert.match(markdown, /### First view/);
  });

  it("lists every JS and WASM asset with raw and gzip sizes, nested ones included", () => {
    const { report, markdown } = runReport("/");
    assert.deepEqual(
      report.assets.map((a) => [a.file, a.kind, a.boot, a.firstView]),
      [
        ["assets/engine-d.wasm", "wasm", false, false],
        ["assets/lazy-c.js", "js", false, false],
        ["assets/App-h.js", "js", false, true],
        ["assets/main-a.js", "js", true, true],
        ["assets/nested/worker-g.js", "js", false, false],
        ["assets/dep-f.js", "js", true, true],
        ["assets/ui-i.js", "js", false, true],
        ["assets/vendor-b.js", "js", true, true],
      ],
    );
    for (const asset of report.assets) {
      assert.ok(asset.gzip > 0 && asset.gzip < asset.raw, `${asset.file} gzip size`);
    }
    assert.equal(report.totals.wasm.raw, 4096);
    assert.equal(
      report.totals.js.raw,
      [
        "main-a.js",
        "vendor-b.js",
        "dep-f.js",
        "lazy-c.js",
        "App-h.js",
        "ui-i.js",
        "nested/worker-g.js",
      ]
        .map(size)
        .reduce((a, b) => a + b),
    );
    assert.ok(report.budget.rawBytes > 0 && report.budget.gzipBytes > 0);
    assert.match(markdown, /## Bundle report/);
    assert.match(markdown, /`assets\/lazy-c\.js`/);
  });

  it("rejects a --top that is not a whole number", () => {
    assert.throws(
      () =>
        execFileSync(process.execPath, [script, "--top", "abc"], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      /--top needs a whole number/,
    );
  });
});
