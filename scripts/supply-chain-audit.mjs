#!/usr/bin/env node
// Blocking dependency audits for npm, pip and cargo.
//
//   npm run audit:deps                      # npm + pip + cargo; a missing tool fails
//   npm run audit:deps -- --only pip        # one ecosystem (npm | pip | cargo)
//   npm run audit:deps -- --skip-missing    # local use: a missing tool is a warning
//
// The gate fails closed: an audit that could not run is a failure, never an
// implicit pass, unless --skip-missing is given. Ignored advisories come from
// scripts/audit-allowlist.json (pip, cargo; each with a reason and an expiry)
// and from scripts/audit-check.mjs's ALLOWLIST (npm, which ci.yml already runs
// on every PR; it is here for `npm run audit:deps` locally).
//
// pip: the sidecar's uv.lock, written out as fully pinned requirement sets
// (one per version slot, see sbom.mjs), each audited with --no-deps --strict.
// cargo: `cargo audit` on the desktop Cargo.lock; vulnerabilities fail, the
// unmaintained/unsound *warnings* Tauri's GTK bindings carry are printed, not
// denied, because there is nothing to upgrade them to.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPO_ROOT,
  nonRegistryPythonPackages,
  pinnedRequirementSets,
  requirementsFileName,
} from "./sbom.mjs";

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const skipMissing = args.includes("--skip-missing");
const ecosystems = only ? [only] : ["npm", "pip", "cargo"];
const outDir = join(REPO_ROOT, "dist/sbom");
mkdirSync(outDir, { recursive: true });

const allowlist = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/audit-allowlist.json"), "utf8"));
const today = new Date().toISOString().slice(0, 10);

/** Ids still allowed today; an entry without reason or expiry, or past expiry, is dropped loudly. */
function activeIgnores(kind) {
  const out = [];
  for (const entry of allowlist[kind] ?? []) {
    if (!entry.id || !entry.reason || !entry.expires) {
      console.error(
        `allowlist ${kind}: entry ${JSON.stringify(entry)} needs id, reason and expires`,
      );
      process.exitCode = 1;
      continue;
    }
    if (entry.expires < today) {
      console.warn(
        `allowlist ${kind}: ${entry.id} expired on ${entry.expires}; it is enforced again`,
      );
      continue;
    }
    console.log(`allowed  ${kind.padEnd(5)} ${entry.id}  ${entry.reason}`);
    out.push(entry.id);
  }
  return out;
}

// No shell: the tools are executables on every platform (pip-audit.exe,
// cargo.exe on Windows), and a shell would need the paths quoted.
function run(cmd, cmdArgs) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(res.stdout ?? "");
  process.stderr.write(res.stderr ?? "");
  return res;
}

function missing(tool, how) {
  const message = `${tool} is not installed; the audit did NOT run (${how}).`;
  if (skipMissing) {
    console.warn(`skipped  ${message}`);
    return { status: "skipped", detail: message };
  }
  console.error(`FAIL     ${message}`);
  return { status: "failed", detail: message };
}

const results = {};

for (const eco of ecosystems) {
  console.log(`\n== ${eco} ==`);
  if (eco === "npm") {
    const res = run(process.execPath, [join(REPO_ROOT, "scripts/audit-check.mjs")]);
    results.npm = { status: res.status === 0 ? "passed" : "failed", exitCode: res.status };
  } else if (eco === "pip") {
    const probe = spawnSync("pip-audit", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      results.pip = missing("pip-audit", "pip install pip-audit");
      continue;
    }
    const lock = readFileSync(join(REPO_ROOT, "backend/geolibre_server/uv.lock"), "utf8");
    for (const p of nonRegistryPythonPackages(lock)) {
      console.warn(
        `warning  pip: ${p.name} ${p.version} comes from ${p.source}; pip-audit cannot look it up`,
      );
    }
    const ignores = activeIgnores("pip").flatMap((id) => ["--ignore-vuln", id]);
    const sets = pinnedRequirementSets(lock);
    let failed = 0;
    sets.forEach((requirements, slot) => {
      const file = join(outDir, requirementsFileName(slot));
      writeFileSync(file, requirements);
      console.log(
        `auditing ${requirementsFileName(slot)} (${requirements.trim().split("\n").length} pins)`,
      );
      // --no-deps: the requirements are the fully pinned lock, nothing to resolve.
      // --strict: a package pip-audit cannot look up is a failure, not a skip.
      const res = run("pip-audit", [
        "--strict",
        "--no-deps",
        "--progress-spinner",
        "off",
        "--requirement",
        file,
        ...ignores,
      ]);
      if (res.status !== 0) failed += 1;
    });
    results.pip = { status: failed === 0 ? "passed" : "failed", sets: sets.length, failed };
  } else if (eco === "cargo") {
    const probe = spawnSync("cargo", ["audit", "--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) {
      results.cargo = missing("cargo-audit", "cargo install cargo-audit --locked");
      continue;
    }
    const ignores = activeIgnores("cargo").flatMap((id) => ["--ignore", id]);
    const res = run("cargo", [
      "audit",
      "--file",
      "apps/geolibre-desktop/src-tauri/Cargo.lock",
      ...ignores,
    ]);
    results.cargo = { status: res.status === 0 ? "passed" : "failed", exitCode: res.status };
  } else {
    console.error(`unknown ecosystem ${eco}; use npm, pip or cargo`);
    process.exit(2);
  }
}

const report = { ranAt: new Date().toISOString(), results };
writeFileSync(join(outDir, "audit-report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log("");
for (const [eco, r] of Object.entries(results)) console.log(`${eco.padEnd(6)} ${r.status}`);
if (Object.values(results).some((r) => r.status === "failed")) process.exit(1);
