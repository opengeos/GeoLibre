// Merges the V8 coverage of many test processes into one result per source file,
// for scripts/coverage-check.mjs.
//
// Node can merge the processes' raw coverage files itself, but its line counts
// then depend on the order it reads them in. When tests compile a source file in
// two ways, Node cannot match up the two versions, and the lines of the one it
// reads later replace the other's, whichever tests ran them. That is how
// byte-identical sources once reported 81.82% and 76.47% (GeoLibre#1889). Given
// one result per source file, Node has nothing to merge. Merged coverage is also
// small enough to pass from one CI job to another.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mergeFunctionCovs } from "@bcoe/v8-coverage";

/** Root-level directories that the coverage report leaves out. */
export const EXCLUDED_DIRS = ["tests", "e2e"];

/**
 * @typedef {object} ScriptCoverage One source file, as in a raw coverage file.
 * @property {string} url
 * @property {object[]} functions V8's results, with offsets into the compiled
 *   code. The first one is for the file as a whole.
 */

/**
 * Add up coverage. The result can be merged again: however the tests are split
 * into shards, all code ends up with the same hit counts. Only the nesting of
 * neighbouring blocks can differ, which moves the branch total by a few.
 *
 * @param {Iterable<ScriptCoverage>} scripts
 * @param {string} root Absolute repo root. Files outside it are dropped.
 * @returns {ScriptCoverage[]} One per source file, or per version of it if the
 *   tests compiled it in more than one way.
 */
export function mergeCoverage(scripts, root) {
  const rootUrl = pathToFileURL(root + path.sep).href;
  const merged = new Map();
  for (const { url, functions } of scripts) {
    if (!isReported(url, rootUrl)) continue;
    // The length of the compiled code tells the versions of a file apart.
    const key = `${url} ${functions[0].ranges[0].endOffset}`;
    let script = merged.get(key);
    if (!script) {
      script = { url, functions: new Map() };
      merged.set(key, script);
    }
    for (const fn of functions) addFunction(script.functions, fn);
  }
  return [...merged]
    .sort(([a], [b]) => compare(a, b))
    .map(([, { url, functions }]) => ({
      url,
      functions: [...functions.values()].map(mergeFunction).sort(compareFunctions),
    }));
}

/**
 * Pick one version of each source file: the one in which the most functions were
 * called.
 *
 * The tests compile some files in two ways (see tests/helpers/vite-hooks.ts).
 * Offsets in one version mean nothing in the other, so the two cannot be merged,
 * and lines that only a dropped version ran count as missed.
 *
 * @param {ScriptCoverage[]} scripts
 */
export function onePerFile(scripts) {
  const kept = new Map();
  for (const script of scripts) {
    const called = script.functions.filter((fn) => fn.ranges[0].count > 0).length;
    if (called > (kept.get(script.url)?.called ?? -1)) kept.set(script.url, { script, called });
  }
  return [...kept.values()].map(({ script }) => script);
}

/** Whether the report can include a script: a repo file, but not a dependency or a test. */
function isReported(url, rootUrl) {
  return (
    url.startsWith(rootUrl) &&
    !url.includes("/node_modules/") &&
    !EXCLUDED_DIRS.some((dir) => url.startsWith(`${rootUrl}${dir}/`))
  );
}

/**
 * File a function's coverage with other results for the same function. Most
 * processes repeat a result seen before, so each distinct one is kept once with
 * the number of times it was seen. The function's name is part of the key because
 * V8 gives the static and the instance initializer of a class the same range.
 */
function addFunction(functions, fn) {
  const { startOffset, endOffset } = fn.ranges[0];
  const key = `${startOffset}-${endOffset} ${fn.functionName}`;
  let results = functions.get(key);
  if (!results) {
    results = new Map();
    functions.set(key, results);
  }
  const text = JSON.stringify(fn);
  const seen = results.get(text);
  if (seen) seen.times++;
  else results.set(text, { fn, times: 1 });
}

/**
 * Add up the results for one function. A result without block data only says how
 * often the function was called, so it is ignored when another has blocks.
 */
function mergeFunction(results) {
  const all = [...results.values()];
  const withBlocks = all.filter(({ fn }) => fn.isBlockCoverage);
  const isBlockCoverage = withBlocks.length > 0;
  const totals = (isBlockCoverage ? withBlocks : all).map(({ fn, times }) => ({
    ...fn,
    ranges: fn.ranges.map((range) => ({ ...range, count: range.count * times })),
  }));
  return { ...mergeFunctionCovs(totals), isBlockCoverage };
}

/** V8's own order: by position, with an enclosing function before the ones inside it. */
function compareFunctions(a, b) {
  const [rangeA, rangeB] = [a.ranges[0], b.ranges[0]];
  return (
    rangeA.startOffset - rangeB.startOffset ||
    rangeB.endOffset - rangeA.endOffset ||
    compare(a.functionName, b.functionName)
  );
}

function compare(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
