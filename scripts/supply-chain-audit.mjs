#!/usr/bin/env node
// Blocking dependency audits for npm, pip and cargo.
//
//   npm run audit:deps                      # npm + pip + cargo; a missing tool fails
//   npm run audit:deps -- --only pip        # one ecosystem (npm | pip | cargo)
//   npm run audit:deps -- --skip-missing    # local use: a missing tool is a warning
//
// The gate fails closed: an audit that could not run is a failure, never an
// implicit pass, unless --skip-missing is given. Ignored advisories come from
// scripts/audit-allowlist.json (pip, cargo; each with a reason
// and an expiry) and from scripts/audit-check.mjs's ALLOWLIST (npm, upstream).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, pinnedRequirements } from "./sbom.mjs";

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

function run(cmd, cmdArgs, opts = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === "win32",
    ...opts,
  });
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
    process.stdout.write(res.stdout ?? "");
    process.stderr.write(res.stderr ?? "");
    results.npm = { status: res.status === 0 ? "passed" : "failed", exitCode: res.status };
  } else if (eco === "pip") {
    const probe = run("pip-audit", ["--version"]);
    if (probe.error || probe.status !== 0) {
      results.pip = missing("pip-audit", "pip install pip-audit");
      continue;
    }
    const requirements = join(outDir, "sidecar-requirements.txt");
    writeFileSync(
      requirements,
      pinnedRequirements(readFileSync(join(REPO_ROOT, "backend/geolibre_server/uv.lock"), "utf8")),
    );
    const ignores = activeIgnores("pip").flatMap((id) => ["--ignore-vuln", id]);
    // --no-deps: the requirements are the fully pinned lock, nothing to resolve.
    // --strict: a package pip-audit cannot look up is a failure, not a skip.
    const res = run("pip-audit", [
      "--strict",
      "--no-deps",
      "--progress-spinner",
      "off",
      "--requirement",
      requirements,
      ...ignores,
    ]);
    process.stdout.write(res.stdout ?? "");
    process.stderr.write(res.stderr ?? "");
    results.pip = { status: res.status === 0 ? "passed" : "failed", exitCode: res.status };
  } else if (eco === "cargo") {
    const probe = run("cargo", ["audit", "--version"]);
    if (probe.error || probe.status !== 0) {
      results.cargo = missing("cargo-audit", "cargo install cargo-audit --locked");
      continue;
    }
    const ignores = activeIgnores("cargo").flatMap((id) => ["--ignore", id]);
    const res = run("cargo", [
      "audit",
      "--file",
      "apps/geolibre-desktop/src-tauri/Cargo.lock",
      "--deny",
      "warnings",
      ...ignores,
    ]);
    process.stdout.write(res.stdout ?? "");
    process.stderr.write(res.stderr ?? "");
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
