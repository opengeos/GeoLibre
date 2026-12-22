// Coverage gate for the frontend tests.
// Run with: node scripts/coverage-check.mjs  (or `npm run test:frontend:coverage`)
//
// Runs every tests/*.test.ts, merges the coverage of the test processes (see
// scripts/coverage-merge.mjs), and has Node report on the result and apply the
// floors.
//
// CI splits the work over parallel jobs. Each test job passes `--shard=1/3` (and
// so on) to run its part of the files and save their merged coverage. One more
// job then passes `--merge` to report on the saved parts together.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { EXCLUDED_DIRS, mergeCoverage, onePerFile } from "./coverage-merge.mjs";

// Kept in sync with the floors documented in docs/maintenance.md. Raise them when
// coverage rises comfortably above, which is what makes this a ratchet.
const LINES = 78;
const BRANCHES = 78;
const FUNCTIONS = 63;

// Where the lcov report lands. `scripts/check-untested-modules.mjs` reads its
// file list to find large modules that no test loads.
const LCOV_PATH = "coverage/frontend.lcov";

// Where `--shard` saves its part and `--merge` looks for all of them.
const SHARD_DIR = "coverage/shards";

/**
 * Parse the value of `--shard`.
 *
 * @param {string} value Which shard, and how many there are: `1/3`.
 * @returns {{index: number, total: number}}
 */
export function parseShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const [index, total] = [Number(match?.[1]), Number(match?.[2])];
  if (!match || index > total) {
    throw new Error(`--shard takes an index and a total, such as 1/3, not "${value}"`);
  }
  return { index, total };
}

/** The file name that shard `index` of `total` is saved under. */
export function shardFileName({ index, total }) {
  return `frontend-${index}-of-${total}.json.gz`;
}

/**
 * Check that the saved shards are exactly one full set. A missing one would
 * otherwise look like lost coverage or untested modules.
 *
 * @param {string[]} names File names in the shard folder.
 * @returns {string[]} The names, in shard order.
 */
export function completeShardSet(names) {
  const total = Number(/-of-(\d+)\.json\.gz$/.exec(names[0] ?? "")?.[1] ?? 0);
  const expected = Array.from({ length: total }, (_, i) => shardFileName({ index: i + 1, total }));
  if (total === 0 || names.length !== total || expected.some((name) => !names.includes(name))) {
    throw new Error(
      `${SHARD_DIR} must hold one file per shard, saved with --shard, but has: ${names.join(", ") || "none"}`,
    );
  }
  return expected;
}

/** Run Node with the given arguments and resolve to its exit code. */
function runNode(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Call `use` with a new temporary folder, and delete the folder afterwards. */
async function withTempDir(use) {
  const dir = mkdtempSync(path.join(tmpdir(), "geolibre-coverage-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Read raw coverage files one at a time: together they run to gigabytes. Their
 * source maps are left out, since Node only applies those to a report when it
 * runs with --enable-source-maps.
 */
function* readRawCoverage(dir) {
  for (const name of readdirSync(dir)) {
    yield* JSON.parse(readFileSync(path.join(dir, name), "utf8")).result;
  }
}

/**
 * Run the tests, or one shard of them, and merge their coverage.
 *
 * @returns {Promise<object[] | null>} Null if a test failed.
 */
function measure(shard) {
  // Expanded here rather than left to a shell glob, so the gate behaves the
  // same under zsh, bash, and cmd.exe.
  const testFiles = readdirSync("tests")
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => path.posix.join("tests", name));
  if (testFiles.length === 0) throw new Error("no tests/*.test.ts files found");

  return withTempDir(async (dir) => {
    const args = [
      "--import=tsx",
      "--import=./tests/helpers/skip-dependency-source-maps.mjs",
      "--test",
      "--test-reporter=spec",
      ...(shard ? [`--test-shard=${shard.index}/${shard.total}`] : []),
      ...testFiles,
    ];
    if ((await runNode(args, { NODE_V8_COVERAGE: dir })) !== 0) return null;
    return mergeCoverage(readRawCoverage(dir), process.cwd());
  });
}

/** Have Node report on merged coverage and apply the floors. */
function report(merged) {
  mkdirSync(path.dirname(LCOV_PATH), { recursive: true });
  // A run that writes no report must not pass on the one from an earlier run.
  rmSync(LCOV_PATH, { force: true });
  const reportScript = fileURLToPath(new URL("coverage-report.mjs", import.meta.url));
  return withTempDir(async (dir) => {
    const file = path.join(dir, "merged.json");
    writeFileSync(file, JSON.stringify({ result: onePerFile(merged) }));
    const args = [
      "--test",
      "--experimental-test-coverage",
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      "--test-reporter=lcov",
      `--test-reporter-destination=${LCOV_PATH}`,
      `--test-coverage-lines=${LINES}`,
      `--test-coverage-branches=${BRANCHES}`,
      `--test-coverage-functions=${FUNCTIONS}`,
      ...EXCLUDED_DIRS.map((name) => `--test-coverage-exclude=${name}/**`),
      "--test-coverage-exclude=**/*.config.*",
      // The full path: `**` skips folders that start with a dot, and the checkout
      // may be in one, such as a worktree under .claude/.
      `--test-coverage-exclude=${reportScript}`,
      reportScript,
    ];
    const status = await runNode(args, { GEOLIBRE_MERGED_COVERAGE: file });
    // With nothing to report on, Node puts coverage at 100% and the floors pass.
    if (!readFileSync(LCOV_PATH, "utf8").includes("SF:")) {
      throw new Error(`the report is empty: no coverage for files under ${process.cwd()}`);
    }
    return status;
  });
}

/** Returns the process exit code. */
async function main() {
  const { values } = parseArgs({
    options: { shard: { type: "string" }, merge: { type: "boolean" } },
  });
  if (values.merge) {
    if (values.shard !== undefined) throw new Error("--merge and --shard cannot be combined");
    const saved = existsSync(SHARD_DIR) ? readdirSync(SHARD_DIR) : [];
    const scripts = completeShardSet(saved).flatMap((name) =>
      JSON.parse(gunzipSync(readFileSync(path.join(SHARD_DIR, name))).toString()),
    );
    return report(mergeCoverage(scripts, process.cwd()));
  }

  const shard = values.shard === undefined ? null : parseShard(values.shard);
  const file = shard && path.join(SHARD_DIR, shardFileName(shard));
  // If this run fails, --merge must not find the coverage of an earlier one.
  if (file) rmSync(file, { force: true });

  const merged = await measure(shard);
  if (!merged) {
    console.error("\ncoverage-check: the tests failed, so there is no coverage report.");
    return 1;
  }
  if (!file) return report(merged);

  mkdirSync(SHARD_DIR, { recursive: true });
  writeFileSync(file, gzipSync(JSON.stringify(merged)));
  console.log(`\ncoverage-check: saved the coverage of shard ${values.shard} to ${file}.`);
  return 0;
}

// Only run the gate when invoked directly, so tests can import its helpers.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`coverage-check: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
