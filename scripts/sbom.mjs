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
// is audited is exactly what is listed. uv.lock can hold one package at two
// versions (one per Python version or platform), so the pinned requirements
// are written as one file per version slot; a flat file would pin a package
// twice and pip-audit refuses that.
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
      current = { name: null, version: null, source: null, hash: null, hashOf: null };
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
    else if (key === "checksum") {
      current.hash = str ? `sha256:${str}` : null;
      current.hashOf = str ? "crate" : null;
    } else if (key === "source") {
      if (str !== null)
        current.source = str; // Cargo: "registry+https://…"
      else {
        const registry = /registry\s*=\s*"([^"]+)"/.exec(value)?.[1];
        const other = /^\{\s*([a-z]+)\s*=/.exec(value)?.[1];
        current.source = registry ? `registry+${registry}` : (other ?? null);
      }
    } else if (key === "sdist" && !current.hash) {
      const h = /hash\s*=\s*"([^"]+)"/.exec(value)?.[1];
      if (h) {
        current.hash = h;
        current.hashOf = "sdist";
      }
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

/**
 * A lockfile licence string as CycloneDX wants it: an SPDX expression when it
 * combines ids, an id when it looks like one, otherwise a free-text name
 * ("SEE LICENSE IN LICENSE.txt", "Public Domain") so the document stays valid.
 */
function licenseOf(text) {
  if (!text || typeof text !== "string") return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (/\s(OR|AND|WITH)\s|\(/.test(trimmed)) return [{ expression: trimmed }];
  if (/^[A-Za-z0-9.+-]+$/.test(trimmed)) return [{ license: { id: trimmed } }];
  return [{ license: { name: trimmed } }];
}

function pypiName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/** A package URL for an npm package: the `@` of a scope is percent-encoded, as the purl spec requires. */
export function npmPurl(name, version) {
  return `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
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
 * The lockfile lists a nested copy of a package once per place it is installed;
 * one name@version is one component here, with every install path recorded,
 * so `bom-ref`s stay unique as CycloneDX requires. A workspace entry without a
 * `name` (the lockfile omits it for some) is named through `workspaceName`.
 * @param {{ packages?: Record<string, any> }} lock
 * @param {(path: string) => string | undefined} [workspaceName]
 * @returns {Component[]}
 */
export function npmComponents(lock, workspaceName = () => undefined) {
  /** @type {Map<string, Component>} */
  const byPurl = new Map();
  for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
    if (path === "" || pkg.dev || pkg.link || !pkg.version) continue;
    const workspace = !path.includes("node_modules/");
    const name =
      pkg.name ??
      (workspace ? workspaceName(path) : undefined) ??
      path.split("node_modules/").pop();
    const purl = npmPurl(name, pkg.version);
    const existing = byPurl.get(purl);
    if (existing) {
      existing.properties?.push({ name: "geolibre:lockPath", value: path });
      continue;
    }
    /** @type {Component} */
    const component = {
      type: "library",
      "bom-ref": purl,
      name,
      version: pkg.version,
      purl,
      properties: [{ name: workspace ? "geolibre:workspace" : "geolibre:lockPath", value: path }],
    };
    const hashes = npmIntegrityHash(pkg.integrity);
    if (hashes) component.hashes = hashes;
    const licenses = licenseOf(pkg.license);
    if (licenses) component.licenses = licenses;
    byPurl.set(purl, component);
  }
  return [...byPurl.values()];
}

/** Packages of a uv.lock that come from a registry, as `[name, version]` pairs sorted by name then version. */
function registryPythonPackages(text) {
  return readLockPackages(text)
    .filter((p) => p.source?.startsWith("registry+"))
    .map((p) => ({ ...p, name: pypiName(p.name) }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/**
 * Packages of a uv.lock that pip-audit cannot look up: git, URL, path or
 * directory sources (the project's own editable entry is not one of them).
 * The audit prints them so a dependency pinned to a commit is not silently
 * left out of the gate.
 */
export function nonRegistryPythonPackages(text) {
  return readLockPackages(text)
    .filter(
      (p) => p.source !== null && !p.source.startsWith("registry+") && p.source !== "editable",
    )
    .map((p) => ({ name: pypiName(p.name), version: p.version, source: p.source }));
}

/**
 * Components of the sidecar's uv.lock: registry packages with a purl and the
 * hash uv recorded (the sdist's, labelled as such), other sources marked by
 * origin without a purl; the project's own editable entry is skipped.
 * @returns {Component[]}
 */
export function pypiComponents(text) {
  return readLockPackages(text)
    .filter((p) => p.source !== "editable")
    .map((p) => {
      const name = pypiName(p.name);
      /** @type {Component} */
      const c = { type: "library", name, version: p.version };
      if (p.source?.startsWith("registry+")) {
        c["bom-ref"] = `pkg:pypi/${name}@${p.version}`;
        c.purl = c["bom-ref"];
        const hashes = hashComponent(p.hash);
        if (hashes) {
          c.hashes = hashes;
          c.properties = [{ name: "geolibre:hashOf", value: p.hashOf ?? "sdist" }];
        }
      } else {
        c["bom-ref"] = `pypi:${name}@${p.version}`;
        c.properties = [{ name: "geolibre:source", value: p.source ?? "unknown" }];
      }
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

/**
 * Fully pinned `name==version` requirement files for pip-audit, from the
 * sidecar's uv.lock. A package locked at several versions (one per Python
 * version or platform) gets one line per file: file k holds every package's
 * k-th version, so no file pins a package twice (pip-audit refuses that) and
 * every locked version is audited across the set.
 * @returns {string[]} one requirements file's text per version slot, at least one
 */
export function pinnedRequirementSets(text) {
  /** @type {Map<string, string[]>} */
  const versions = new Map();
  for (const p of registryPythonPackages(text)) {
    const list = versions.get(p.name) ?? [];
    if (!list.includes(p.version)) list.push(p.version);
    versions.set(p.name, list);
  }
  const slots = Math.max(1, ...[...versions.values()].map((v) => v.length));
  const files = [];
  for (let slot = 0; slot < slots; slot++) {
    const lines = [];
    for (const [name, list] of versions) {
      if (slot < list.length) lines.push(`${name}==${list[slot]}`);
    }
    files.push(lines.join("\n").concat("\n"));
  }
  return files;
}

/** The file name of requirement set `slot` (0-based): `sidecar-requirements.txt`, then `-2`, `-3`, … */
export function requirementsFileName(slot) {
  return slot === 0 ? "sidecar-requirements.txt" : `sidecar-requirements-${slot + 1}.txt`;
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
  const workspaceName = (path) => {
    try {
      return JSON.parse(readFileSync(join(root, path, "package.json"), "utf8")).name;
    } catch {
      return undefined;
    }
  };
  const docs = [
    [
      "geolibre-npm.cdx.json",
      document(
        "geolibre",
        rootPkg.version,
        npmComponents(lock, workspaceName),
        "package-lock.json",
      ),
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
  pinnedRequirementSets(uvLock).forEach((requirements, slot) => {
    const file = requirementsFileName(slot);
    writeFileSync(join(outDir, file), requirements);
    index.files.push({
      file,
      components: requirements.trim().split("\n").length,
      sha256: createHash("sha256").update(requirements).digest("hex"),
    });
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
