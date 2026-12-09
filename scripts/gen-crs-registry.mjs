#!/usr/bin/env node
// Generates apps/geolibre-desktop/src/data/crs-registry.json, the catalog behind
// the coordinate reference system explorer.
//
// The catalog is derived from Terrio's CRS catalog (https://github.com/opengeos/terrio),
// which Terrio builds from PROJ's database (EPSG, ESRI). Nothing in the output is
// written by hand: every name, area of use and bounding box comes from the
// `crs.json` the `terrio-crs` npm package ships, which is the only source.
// The package version is pinned in package.json, so a regeneration is reproducible.
//
// The registry data belongs to its owners (IOGP for EPSG, Esri for ESRI); see
// the attribution in docs/acknowledgements.md.
//
// Usage:
//   node scripts/gen-crs-registry.mjs                  read node_modules/terrio-crs/crs.json
//   node scripts/gen-crs-registry.mjs --source <file>  read another crs.json
//   node scripts/gen-crs-registry.mjs --check          exit 1 when the committed catalog is stale

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Authorities kept, in the order the catalog stores them. */
export const AUTHORITIES = ["EPSG", "ESRI"];
/** The kinds kept, in the order the rows index them. */
const KINDS = ["geographic", "projected"];
/** `crs.json` kind names kept, as indexes into `KINDS`. */
const KIND_NAMES = {
  geographic_2d: KINDS.indexOf("geographic"),
  projected: KINDS.indexOf("projected"),
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = path.join(root, "apps/geolibre-desktop/src/data/crs-registry.json");
const PACKAGE_DIR = path.join(root, "node_modules/terrio-crs");

/** A `[w, s, e, n]` array of finite numbers, or null. */
function cleanBounds(value) {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) ? value : null;
}

/**
 * Turn rows into the registry document. Rows carry their area and method
 * already resolved.
 *
 * @param {{authority: number, code: number, kind: number, name: string,
 *   area: {name: string, bounds: number[] | null} | null, method: string | null}[]} rows
 * @param {object} source - The `source` block of the document.
 * @returns {object} The registry document.
 */
function assemble(rows, source) {
  rows.sort((a, b) => a.authority - b.authority || a.code - b.code);
  const areaIndex = new Map();
  const outAreas = [];
  const methodIndex = new Map();
  const outMethods = [];
  const crs = rows.map((row) => {
    let a = -1;
    if (row.area) {
      const key = JSON.stringify([row.area.name, row.area.bounds]);
      if (!areaIndex.has(key)) {
        areaIndex.set(key, outAreas.length);
        outAreas.push(row.area.bounds ? [row.area.name, ...row.area.bounds] : [row.area.name]);
      }
      a = areaIndex.get(key);
    }
    let m = -1;
    if (row.method) {
      if (!methodIndex.has(row.method)) {
        methodIndex.set(row.method, outMethods.length);
        outMethods.push(row.method);
      }
      m = methodIndex.get(row.method);
    }
    return [row.authority, row.code, row.kind, a, m, row.name];
  });
  return {
    version: 1,
    source,
    // Authorities, kinds, areas `[name, west, south, east, north]` (no box when absent),
    // and projection method names, referenced by index from each `crs` row:
    // `[authority, code, kind, area, method, name]` with -1 for none.
    authorities: AUTHORITIES,
    kinds: KINDS,
    areas: outAreas,
    methods: outMethods,
    crs,
  };
}

/**
 * Turn the `terrio-crs` package's `crs.json` into the registry document.
 *
 * Its entries are `{authority, code, name, kind, deprecated, area_name, bounds,
 * projection_method, ...}`. Only active geographic 2D and projected CRSs of
 * EPSG and ESRI are kept.
 *
 * @param {object[]} catalog - The parsed `crs.json`.
 * @param {{version?: string}} [info] - What the package says about itself.
 * @returns {object} The registry document.
 */
export function buildRegistryFromCatalog(catalog, info = {}) {
  if (!Array.isArray(catalog)) throw new Error("crs.json must be an array of CRS entries");
  const rows = [];
  for (const entry of catalog) {
    if (!AUTHORITIES.includes(entry.authority) || !Object.hasOwn(KIND_NAMES, entry.kind)) continue;
    if (entry.deprecated) continue;
    if (typeof entry.name !== "string") {
      throw new Error(`${entry.authority}:${entry.code} has no name in crs.json`);
    }
    const name = typeof entry.area_name === "string" ? entry.area_name : "";
    const bounds = cleanBounds(entry.bounds);
    // `Number(null)` is 0 and `Number("")` is 0: accept only a number or a digit string.
    const code = Number.isInteger(entry.code)
      ? entry.code
      : /^\d+$/.test(entry.code)
        ? Number(entry.code)
        : Number.NaN;
    if (!Number.isInteger(code)) {
      throw new Error(`${entry.authority} entry "${entry.name}" has no numeric code in crs.json`);
    }
    rows.push({
      authority: AUTHORITIES.indexOf(entry.authority),
      code,
      kind: KIND_NAMES[entry.kind],
      name: entry.name,
      area: name || bounds ? { name, bounds } : null,
      method: entry.projection_method || null,
    });
  }
  return assemble(rows, {
    project: "terrio-crs",
    version: info.version ?? null,
    file: "crs.json",
  });
}

/** Read the `crs.json` to use: the one given, else the installed package's. */
async function readSource(sourceArg) {
  const file = sourceArg ?? path.join(PACKAGE_DIR, "crs.json");
  try {
    return { data: await readFile(file), path: file };
  } catch (error) {
    const hint = sourceArg ? "" : ": run `npm install` to get terrio-crs";
    throw new Error(`Could not read ${file}${hint} (${error.message})`);
  }
}

/** The version in the `package.json` next to a `crs.json`, when there is one. */
async function packageVersion(file) {
  if (!file) return undefined;
  try {
    const pkg = JSON.parse(await readFile(path.join(path.dirname(file), "package.json"), "utf8"));
    return pkg.name === "terrio-crs" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const sourceIndex = args.indexOf("--source");
  const sourceArg = sourceIndex === -1 ? null : args[sourceIndex + 1];
  if (sourceIndex !== -1 && (!sourceArg || sourceArg.startsWith("--"))) {
    throw new Error("--source needs the path of a crs.json");
  }
  const source = await readSource(sourceArg);
  const registry = buildRegistryFromCatalog(JSON.parse(source.data.toString("utf8")), {
    version: await packageVersion(source.path),
  });
  const output = `${JSON.stringify(registry)}\n`;
  if (check) {
    const current = await readFile(OUTPUT, "utf8").catch(() => "");
    if (current !== output) {
      console.error("crs-registry.json is out of date: run `node scripts/gen-crs-registry.mjs`.");
      process.exit(1);
    }
    console.log("crs-registry.json is up to date.");
    return;
  }
  await writeFile(OUTPUT, output);
  console.log(`Wrote ${registry.crs.length} CRSs (${output.length} bytes) to ${OUTPUT}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
