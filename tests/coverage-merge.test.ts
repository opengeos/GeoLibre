import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { mergeCoverage, onePerFile } from "../scripts/coverage-merge.mjs";

const ROOT = path.resolve("/repo");
const FILE = "packages/core/src/a.ts";

type Range = [startOffset: number, endOffset: number, count: number];

/** One function as V8 reports it: its own range, then the blocks inside it. */
function fn(functionName: string, ...ranges: Range[]) {
  return {
    functionName,
    isBlockCoverage: true,
    ranges: ranges.map(([startOffset, endOffset, count]) => ({ startOffset, endOffset, count })),
  };
}

/** The coverage of one process that loaded one file. */
function processRun(functions: object[], file = FILE) {
  return [{ url: pathToFileURL(path.resolve(ROOT, file)).href, functions }];
}

const merge = (...runs: ReturnType<typeof processRun>[]) => mergeCoverage(runs.flat(), ROOT);

/** The offsets that no process ran, in the only function of the only file. */
function missed([{ functions }]: ReturnType<typeof merge>) {
  const { ranges } = functions[0] as ReturnType<typeof fn>;
  const offsets = Array.from({ length: 100 }, (_, offset) => offset);
  // Ranges are nested, so the last one around an offset is the innermost.
  const countAt = (offset: number) =>
    ranges.findLast((r) => r.startOffset <= offset && offset < r.endOffset)?.count;
  return offsets.filter((offset) => countAt(offset) === 0);
}

const span = (start: number, end: number) =>
  Array.from({ length: end - start }, (_, i) => start + i);

describe("mergeCoverage", () => {
  it("counts code as covered if any process ran it", () => {
    const first = processRun([fn("f", [0, 100, 1], [10, 40, 0])]);
    const second = processRun([fn("f", [0, 100, 1], [30, 60, 0])]);
    assert.deepEqual(missed(merge(first)), span(10, 40));
    assert.deepEqual(missed(merge(first, second)), span(30, 40));
  });

  // Node's own report depended on this order, so its line total moved by up to
  // five points between identical runs (GeoLibre#1889).
  it("gives the same result whatever order the processes are read in", () => {
    const runs = () => [
      processRun([fn("", [0, 100, 1]), fn("f", [5, 95, 0])]),
      processRun([fn("", [0, 100, 1]), fn("f", [5, 95, 3], [20, 50, 0])]),
      processRun([fn("", [0, 100, 1]), fn("f", [5, 95, 1], [40, 70, 0]), fn("g", [60, 65, 2])]),
      // The file compiled in another way, with as many of its functions called.
      processRun([fn("", [0, 120, 1]), fn("f", [25, 115, 1]), fn("g", [80, 85, 1])]),
    ];
    const [a, b, c, d] = runs();
    const [e, f, g, h] = runs();
    assert.deepEqual(onePerFile(merge(a, b, c, d)), onePerFile(merge(h, g, e, f)));
  });

  it("comes to the same counts in shards as in a single run", () => {
    const runs = () => [
      processRun([fn("f", [0, 100, 1], [10, 40, 0])]),
      processRun([fn("f", [0, 100, 1], [10, 40, 0])]),
      processRun([fn("f", [0, 100, 4], [30, 60, 0])]),
    ];
    const [a, b, c] = runs();
    const [d, e, f] = runs();
    const shards = JSON.parse(JSON.stringify([merge(d), merge(e, f)]));
    assert.deepEqual(merge(...shards), merge(a, b, c));
  });

  it("keeps functions apart that share a range", () => {
    // V8 reports a class's static and instance initializers this way.
    const run = processRun([
      fn("<static_initializer>", [0, 100, 1]),
      fn("<instance_members_initializer>", [0, 100, 0]),
    ]);
    const counts = merge(run)[0].functions.map((f) => {
      const { functionName, ranges } = f as ReturnType<typeof fn>;
      return [functionName, ranges[0].count];
    });
    assert.deepEqual(counts, [
      ["<instance_members_initializer>", 0],
      ["<static_initializer>", 1],
    ]);
  });

  it("does not let a bare call count hide blocks that never ran", () => {
    const called = { ...fn("f", [0, 100, 5]), isBlockCoverage: false };
    const detailed = fn("f", [0, 100, 1], [20, 40, 0]);
    assert.deepEqual(missed(merge(processRun([called]), processRun([detailed]))), span(20, 40));
  });

  it("keeps the versions of a file apart when it was compiled in two ways", () => {
    const merged = merge(
      processRun([fn("", [0, 100, 1]), fn("f", [5, 95, 1])]),
      processRun([fn("", [0, 120, 1]), fn("f", [25, 115, 1])]),
      processRun([fn("", [0, 100, 1]), fn("f", [5, 95, 0])]),
    );
    assert.deepEqual(
      merged.map(({ functions }) => functions.length),
      [2, 2],
    );
  });

  it("drops dependencies, tests and files outside the repo", () => {
    const files = [
      "node_modules/zustand/index.js",
      "packages/core/node_modules/uuid/index.js",
      "tests/a.test.ts",
      "e2e/a.spec.ts",
      "../elsewhere/a.ts",
      FILE,
      "packages/core/src/tests/a.ts",
    ];
    const merged = merge(...files.map((file) => processRun([fn("f", [0, 100, 1])], file)));
    const root = pathToFileURL(ROOT).href;
    assert.deepEqual(
      merged.map(({ url }) => url.slice(root.length + 1)),
      [FILE, "packages/core/src/tests/a.ts"],
    );
  });
});

describe("onePerFile", () => {
  it("keeps the version of a file in which the most functions were called", () => {
    const less = processRun([fn("", [0, 100, 9]), fn("f", [5, 45, 0]), fn("g", [50, 95, 0])]);
    const more = processRun([fn("", [0, 120, 1]), fn("f", [25, 65, 1]), fn("g", [70, 115, 0])]);
    const merged = merge(less, more);
    for (const scripts of [merged, merged.toReversed()]) {
      const lengths = onePerFile(scripts).map(
        ({ functions }) => (functions[0] as ReturnType<typeof fn>).ranges[0].endOffset,
      );
      assert.deepEqual(lengths, [120]);
    }
  });
});
