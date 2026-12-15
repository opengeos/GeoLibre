#!/usr/bin/env node
// Generates packages/map/src/epsg-north-first.ts, the list of EPSG codes whose
// first axis is a northing or a latitude, which epsg-proj4.ts reports as
// `northFirst`. WMS 1.3.0 bounding boxes and GML URN positions are written in
// that order.
//
// geotiff-geokeys-to-proj4 used to carry this as `+axis=ne` in its proj4
// strings and dropped it in 2026.12.12 (GeoTIFF rasters are always east/north),
// so the order now comes from PROJ's database through the `terrio-crs` npm
// package (pinned in the root package.json, as for gen-crs-registry.mjs). It
// reads each CRS's WKT, which keeps EPSG's axis order: PROJJSON is not used,
// because its writer puts some polar systems east first (UPS North is
// "(N,E)" in EPSG) and has no output for dynamic CRSs (WGS 72, ITRF...).
//
// The first axis of the CRS itself (a compound CRS's horizontal part, never a
// projected CRS's base geographic CRS) decides. Its name says which it is
// (Northing, Latitude; UPS North's northing points south), and a generic name
// such as "X" falls back to its direction. A CRS whose WKT has no axes takes
// EPSG's default for its kind, latitude first for a geographic CRS; the script
// prints how many did, so a terrio-crs bump that changes that is visible.
//
// Usage:
//   node scripts/gen-epsg-north-first.mjs           write the module
//   node scripts/gen-epsg-north-first.mjs --check   exit 1 when the committed module is stale
//   --package <dir>                                 read another unpacked terrio-crs

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = path.join(root, "packages/map/src/epsg-north-first.ts");
const DEFAULT_PACKAGE_DIR = path.join(root, "node_modules/terrio-crs");

/** `crs.json` kinds whose axis order can matter for a 2D position. */
const KINDS = new Set(["geographic_2d", "geographic_3d", "projected", "compound"]);
const GEOGRAPHIC = new Set(["geographic_2d", "geographic_3d"]);
const COMPOUND_KEYWORDS = new Set(["COMPD_CS", "COMPOUNDCRS"]);

/**
 * A WKT node: its keyword, its quoted strings and bare words in order, and the
 * nodes nested in it.
 *
 * @typedef {{keyword: string, values: string[], children: WktNode[]}} WktNode
 */

/**
 * Parse WKT (1 or 2) into a tree of {@link WktNode}s.
 *
 * @param {string} wkt - The WKT text.
 * @returns {WktNode | null} The root node, or null for unbalanced brackets.
 */
export function parseWkt(wkt) {
  const re = /\s*(?:"((?:[^"]|"")*)"|([A-Za-z_][\w.+-]*)\s*([[(])|([\])])|(,)|([^,\])[("]+))/y;
  /** @type {WktNode[]} */
  const stack = [{ keyword: "", values: [], children: [] }];
  // Trailing whitespace matches no token, so stop before it.
  const end = wkt.trimEnd().length;
  re.lastIndex = 0;
  while (re.lastIndex < end) {
    const m = re.exec(wkt);
    if (!m) return null;
    const top = stack.at(-1);
    if (m[1] !== undefined) top.values.push(m[1].replaceAll('""', '"'));
    else if (m[2] !== undefined) {
      const node = { keyword: m[2].toUpperCase(), values: [], children: [] };
      top.children.push(node);
      stack.push(node);
    } else if (m[4] !== undefined) {
      if (stack.length === 1) return null;
      stack.pop();
    } else if (m[6] !== undefined && m[6].trim()) top.values.push(m[6].trim());
  }
  return stack[0].children[0] ?? null;
}

/**
 * Whether a CRS's first axis is a northing or a latitude.
 *
 * @param {string | undefined} wkt - The CRS's WKT, in EPSG's axis order.
 * @returns {boolean | null} The answer, or null when the WKT names no axis.
 */
export function northFirstFromWkt(wkt) {
  let crs = wkt ? parseWkt(wkt) : null;
  if (crs && COMPOUND_KEYWORDS.has(crs.keyword)) crs = crs.children[0] ?? null;
  const axis = crs?.children.find((node) => node.keyword === "AXIS");
  if (!axis) return null;
  const [name = "", direction = ""] = axis.values;
  if (/northing|latitude|\((?:N|Lat)\)/i.test(name)) return true;
  if (/easting|longitude|westing|southing|\((?:E|Lon|Long|W|S)\)/i.test(name)) return false;
  return direction.toLowerCase() === "north";
}

/**
 * Collapse sorted codes into a comma-separated list of `a` or `a-b` runs.
 *
 * @param {number[]} codes - Ascending, unique codes.
 * @returns {string} The encoded runs.
 */
export function encodeRuns(codes) {
  const runs = [];
  for (const code of codes) {
    const last = runs.at(-1);
    if (last && last[1] === code - 1) last[1] = code;
    else runs.push([code, code]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(",");
}

/**
 * Build the module source.
 *
 * @param {{authority: string, code: number | string, kind: string}[]} catalog - `crs.json` rows.
 * @param {(crs: string) => string | undefined} wktFor - The CRS's WKT; may throw.
 * @param {{version?: string, epsg?: string}} info - Versions recorded in the header.
 * @returns {{source: string, defaulted: number[], errors: Map<number, string>,
 *   skipped: Map<string, number>}}
 *   The TypeScript module, the codes whose WKT named no axis, why reading a
 *   code's WKT failed, and counts of EPSG rows skipped by kind.
 */
export function buildModule(catalog, wktFor, info = {}) {
  const north = new Set();
  const defaulted = [];
  /** @type {Map<number, string>} */
  const errors = new Map();
  /** @type {Map<string, number>} */
  const skipped = new Map();
  for (const row of catalog) {
    if (row.authority !== "EPSG") continue;
    if (!KINDS.has(row.kind)) {
      skipped.set(row.kind, (skipped.get(row.kind) ?? 0) + 1);
      continue;
    }
    const code = Number(row.code);
    if (!Number.isInteger(code) || code <= 0) {
      throw new Error(`EPSG row has an invalid code: ${JSON.stringify(row.code)}`);
    }
    let wkt;
    try {
      wkt = wktFor(`EPSG:${code}`);
    } catch (error) {
      errors.set(code, error instanceof Error ? error.message : String(error));
      wkt = undefined;
    }
    let first = northFirstFromWkt(wkt);
    if (first === null) {
      defaulted.push(code);
      first = GEOGRAPHIC.has(row.kind);
    }
    if (first) north.add(code);
  }
  const codes = [...north].sort((a, b) => a - b);
  const source = `// Generated by scripts/gen-epsg-north-first.mjs from terrio-crs ${info.version ?? "?"} (EPSG ${info.epsg ?? "?"}). Do not edit.

/**
 * EPSG codes whose first axis is a northing or a latitude, as comma-separated
 * \`code\` or \`first-last\` runs in ascending order (${codes.length} codes).
 */
export const NORTH_FIRST_EPSG_RUNS =
  "${encodeRuns(codes)}";
`;
  return { source, defaulted, errors, skipped };
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const at = args.indexOf("--package");
  if (at >= 0 && !args[at + 1]) {
    console.error("--package needs the directory of an unpacked terrio-crs");
    process.exit(2);
  }
  const packageDir = at >= 0 ? path.resolve(args[at + 1]) : DEFAULT_PACKAGE_DIR;
  const pkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  const terrio = await import(pathToFileURL(path.join(packageDir, "terrio_crs.js")).href);
  terrio.initSync({ module: await readFile(path.join(packageDir, "terrio_crs_bg.wasm")) });
  const catalog = JSON.parse(await readFile(path.join(packageDir, "crs.json"), "utf8"));
  const { source, defaulted, errors, skipped } = buildModule(
    catalog,
    (crs) => terrio.describeCrs(crs)?.wkt,
    {
      version: pkg.version,
      epsg: terrio.epsgVersion(),
    },
  );
  if (check) {
    const current = await readFile(OUTPUT, "utf8").catch(() => "");
    if (current !== source) {
      console.error(
        `${path.relative(root, OUTPUT)} is stale: run node scripts/gen-epsg-north-first.mjs`,
      );
      process.exit(1);
    }
    return;
  }
  await writeFile(OUTPUT, source);
  console.log(`Wrote ${path.relative(root, OUTPUT)}`);
  console.log(
    defaulted.length
      ? `${defaulted.length} codes have no axes in their WKT and took their kind's default: ${defaulted.join(", ")}`
      : "Every code's order came from its WKT.",
  );
  if (errors.size > 0) {
    const sample = [...errors].slice(0, 5).map(([code, message]) => `EPSG:${code}: ${message}`);
    console.log(`${errors.size} codes had no readable WKT, for example:\n  ${sample.join("\n  ")}`);
  }
  if (skipped.size > 0) {
    const counts = [...skipped].map(([kind, count]) => `${kind}: ${count}`).join(", ");
    const total = [...skipped.values()].reduce((sum, count) => sum + count, 0);
    console.log(`${total} EPSG rows skipped by kind: ${counts}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
