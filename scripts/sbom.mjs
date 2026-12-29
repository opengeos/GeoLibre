#!/usr/bin/env node
// Software bill of materials for every locked ecosystem.
//
//   npm run sbom                 # writes dist/sbom/*.cdx.json + index.json
//   npm run sbom -- --out DIR    # elsewhere
//
// One CycloneDX 1.5 document per locked ecosystem, built from the lockfiles
// alone (no network, no install, no extra dependency):
//   - npm:   package-lock.json (production dependencies; `dev: true` omitted)
//   - pypi:  backend/geolibre_server/uv.lock (the bundled sidecar)
//   - cargo: apps/geolibre-desktop/src-tauri/Cargo.lock (the desktop shell)
// `npm sbom` is not used because it refuses the workspace whose dependency is a
// range (geolibre-mcp-app), and neither uv nor cargo is on every machine.
// The same lockfile readers feed the audit (supply-chain-audit.mjs), so what
// is audited is exactly what is listed.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const SPEC_VERSION = "1.5";
const TOOL = { vendor: "GeoLibre", name: "scripts/sbom.mjs", version: "1.0.0" };

// --- minimal readers for the `[[package]]` blocks of Cargo.lock and uv.lock ----
//
// Both lockfiles are machine-written TOML whose package blocks only use
// `key = "string"`, `key = { inline = "table" }` and `key = [` arrays. This
// reads exactly those shapes and nothing else, which is far less surface than a
// TOML library and enough to never misread a package's name or version.

/** `[[package]]` blocks of a Cargo or uv lockfile: name, version, source, checksum/hash. */
export function readLockPackages(text) {
  const packages = [];
  let current = null;
  let depth = 0; // inside a multi-line array such as `dependencies = [` or `wheels = [`
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (depth > 0) {
      depth += (line.match(/\[/g) ?? []).length - (line.match(/\]/g) ?? []).length;
      continue;
    }
    if (line === "[[package]]") {
      current = { name: null, version: null, source: null, hash: null };
      packages.push(current);
      continue;
    }
    if (line.startsWith("[")) {
      current = null; // another table ([metadata], [package.metadata], …)
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z_-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, value] = kv;
    if (value.startsWith("[") && !value.endsWith("]")) {
      depth = 1;
      continue;
    }
    const str = /^"((?:[^"\\]|\\.)*)"/.exec(value)?.[1] ?? null;
    if (key === "name") current.name = str;
    else if (key === "version") current.version = str;
    else if (key === "checksum") current.hash = str ? `sha256:${str}` : null;
    else if (key === "source") {
      if (str !== null)
        current.source = str; // Cargo: "registry+https://…"
      else {
        const registry = /registry\s*=\s*"([^"]+)"/.exec(value)?.[1];
        const other = /^\{\s*([a-z]+)\s*=/.exec(value)?.[1];
        current.source = registry ? `registry+${registry}` : (other ?? null);
      }
    } else if (key === "sdist" && !current.hash) {
      const h = /hash\s*=\s*"([^"]+)"/.exec(value)?.[1];
      if (h) current.hash = h;
    }
  }
  return packages.filter((p) => p.name && p.version);
}

function hashComponent(hash) {
  if (!hash) return undefined;
  const [alg, content] = hash.split(":");
  const names = { sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512", sha1: "SHA-1" };
  return names[alg] ? [{ alg: names[alg], content }] : undefined;
}

function npmIntegrityHash(integrity) {
  if (!integrity) return undefined;
  const [alg, b64] = integrity.split("-");
  const names = { sha512: "SHA-512", sha384: "SHA-384", sha256: "SHA-256", sha1: "SHA-1" };
  if (!names[alg] || !b64) return undefined;
  return [{ alg: names[alg], content: Buffer.from(b64, "base64").toString("hex") }];
}

function licenseOf(text) {
  if (!text || typeof text !== "string") return undefined;
  return /\s(OR|AND|WITH)\s|\(/.test(text) ? [{ expression: text }] : [{ license: { id: text } }];
}

function pypiName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

// --- the three ecosystems ------------------------------------------------------------

/**
 * @typedef {{ alg: string, content: string }} ComponentHash
 * @typedef {{ name: string, value: string }} ComponentProperty
 * @typedef {{
 *   type: string,
 *   "bom-ref"?: string,
 *   name: string,
 *   version: string,
 *   purl?: string,
 *   hashes?: ComponentHash[],
 *   licenses?: unknown[],
 *   properties?: ComponentProperty[],
 * }} Component
 * @typedef {{ file: string, components: number, sha256: string }} SbomIndexFile
 * @typedef {{ generatedAt: string, version: string, files: SbomIndexFile[] }} SbomIndex
 */

/**
 * Production npm components of a lockfile v2/v3 (`dev: true` entries omitted).
 * @returns {Component[]}
 */
export function npmComponents(lock) {
  /** @type {Component[]} */
  const out = [];
  for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
    if (path === "" || pkg.dev || pkg.link || !pkg.version) continue;
    const name = pkg.name ?? path.split("node_modules/").pop();
    const workspace = !path.includes("node_modules/");
    const component = {
      type: "library",
      "bom-ref": `pkg:npm/${name}@${pkg.version}`,
      name,
      version: pkg.version,
      purl: `pkg:npm/${name}@${pkg.version}`,
    };
    const hashes = npmIntegrityHash(pkg.integrity);
    if (hashes) component.hashes = hashes;
    const licenses = licenseOf(pkg.license);
    if (licenses) component.licenses = licenses;
    if (workspace) component.properties = [{ name: "geolibre:workspace", value: path }];
    out.push(component);
  }
  return out;
}

/**
 * Components of the sidecar's uv.lock (registry packages; the project itself is skipped).
 * @returns {Component[]}
 */
export function pypiComponents(text) {
  return readLockPackages(text)
    .filter((p) => p.source?.startsWith("registry+"))
    .map((p) => {
      const name = pypiName(p.name);
      const c = {
        type: "library",
        "bom-ref": `pkg:pypi/${name}@${p.version}`,
        name,
        version: p.version,
        purl: `pkg:pypi/${name}@${p.version}`,
      };
      const hashes = hashComponent(p.hash);
      if (hashes) c.hashes = hashes;
      return c;
    });
}

/**
 * Components of Cargo.lock: registry crates with a purl, path/vendored crates marked as such.
 * @returns {Component[]}
 */
export function cargoComponents(text) {
  return readLockPackages(text).map((p) => {
    const registry = p.source?.startsWith("registry+");
    /** @type {Component} */
    const c = { type: "library", name: p.name, version: p.version };
    if (registry) {
      c["bom-ref"] = `pkg:cargo/${p.name}@${p.version}`;
      c.purl = c["bom-ref"];
      const hashes = hashComponent(p.hash);
      if (hashes) c.hashes = hashes;
    } else {
      c["bom-ref"] = `cargo:${p.name}@${p.version}`;
      c.properties = [{ name: "geolibre:source", value: p.source ?? "path" }];
    }
    return c;
  });
}

function document(name, version, components, lockfile) {
  return {
    bomFormat: "CycloneDX",
    specVersion: SPEC_VERSION,
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [TOOL],
      component: { type: "application", name, version, "bom-ref": `geolibre:${name}@${version}` },
      properties: [{ name: "geolibre:lockfile", value: lockfile }],
    },
    components,
  };
}

/** Fully pinned `name==version` lines for pip-audit, from the sidecar's uv.lock. */
export function pinnedRequirements(text) {
  return readLockPackages(text)
    .filter((p) => p.source?.startsWith("registry+"))
    .map((p) => `${pypiName(p.name)}==${p.version}`)
    .sort()
    .join("\n")
    .concat("\n");
}

/**
 * Generate every SBOM into `outDir`; returns the index that was written.
 * @returns {SbomIndex}
 */
export function generateSboms(outDir, root = REPO_ROOT) {
  const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const uvLock = readFileSync(join(root, "backend/geolibre_server/uv.lock"), "utf8");
  const cargoLock = readFileSync(join(root, "apps/geolibre-desktop/src-tauri/Cargo.lock"), "utf8");
  const docs = [
    [
      "geolibre-npm.cdx.json",
      document("geolibre", rootPkg.version, npmComponents(lock), "package-lock.json"),
    ],
    [
      "geolibre-sidecar-python.cdx.json",
      document(
        "geolibre-sidecar",
        rootPkg.version,
        pypiComponents(uvLock),
        "backend/geolibre_server/uv.lock",
      ),
    ],
    [
      "geolibre-desktop-cargo.cdx.json",
      document(
        "geolibre-desktop",
        rootPkg.version,
        cargoComponents(cargoLock),
        "apps/geolibre-desktop/src-tauri/Cargo.lock",
      ),
    ],
  ];
  mkdirSync(outDir, { recursive: true });
  /** @type {SbomIndex} */
  const index = { generatedAt: new Date().toISOString(), version: rootPkg.version, files: [] };
  for (const [file, doc] of docs) {
    const json = `${JSON.stringify(doc, null, 2)}\n`;
    writeFileSync(join(outDir, file), json);
    index.files.push({
      file,
      components: doc.components.length,
      sha256: createHash("sha256").update(json).digest("hex"),
    });
  }
  const requirements = pinnedRequirements(uvLock);
  writeFileSync(join(outDir, "sidecar-requirements.txt"), requirements);
  index.files.push({
    file: "sidecar-requirements.txt",
    components: requirements.trim().split("\n").length,
    sha256: createHash("sha256").update(requirements).digest("hex"),
  });
  writeFileSync(join(outDir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const outFlag = process.argv.indexOf("--out");
  const outDir = outFlag > 0 ? process.argv[outFlag + 1] : join(REPO_ROOT, "dist/sbom");
  const index = generateSboms(outDir);
  for (const f of index.files)
    console.log(
      `${f.file.padEnd(34)} ${String(f.components).padStart(5)} components  ${f.sha256.slice(0, 12)}`,
    );
  console.log(`\nSBOM written to ${outDir}`);
}
