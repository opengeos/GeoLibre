#!/usr/bin/env node
/**
 * Sync or verify shared TS/Python schema and test-vector artifacts.
 *
 * Synced pairs (canonical -> Python copy):
 *   - `packages/core/src/project-constants.json` -> `python/src/geolibre/project-constants.json`
 *   - `tests/fixtures/credential-redaction-vectors.json` -> `python/tests/fixtures/credential-redaction-vectors.json`
 *
 * Usage:
 *   node scripts/sync-project-constants.mjs         # copy canonical -> Python
 *   node scripts/sync-project-constants.mjs --check # fail if any copy differs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SYNC_PAIRS = [
  {
    name: "project-constants.json",
    canonical: "packages/core/src/project-constants.json",
    mirror: "python/src/geolibre/project-constants.json",
  },
  {
    name: "credential-redaction-vectors.json",
    canonical: "tests/fixtures/credential-redaction-vectors.json",
    mirror: "python/tests/fixtures/credential-redaction-vectors.json",
  },
];

const checkOnly = process.argv.includes("--check");
let outOfSync = false;

for (const pair of SYNC_PAIRS) {
  const canonicalPath = path.join(rootDir, pair.canonical);
  const mirrorPath = path.join(rootDir, pair.mirror);
  const canonical = fs.readFileSync(canonicalPath, "utf8");

  if (checkOnly) {
    const current = fs.existsSync(mirrorPath) ? fs.readFileSync(mirrorPath, "utf8") : "";
    if (current !== canonical) {
      console.error(
        `${pair.mirror} is out of sync with ${pair.canonical}.\n` +
          "Run `node scripts/sync-project-constants.mjs` to update it.",
      );
      outOfSync = true;
    }
  } else {
    fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
    fs.writeFileSync(mirrorPath, canonical, "utf8");
    console.log(`Synced ${pair.canonical} -> ${pair.mirror}`);
  }
}

if (checkOnly) {
  if (outOfSync) {
    process.exit(1);
  }
  console.log("All shared TS/Python constants and test vectors are in sync.");
}
