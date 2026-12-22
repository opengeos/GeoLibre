// The one "test" behind the report of scripts/coverage-check.mjs.
//
// Node's test runner reports on every raw coverage file in the folder it passes
// to test processes as NODE_V8_COVERAGE. Copying the merged coverage there gets
// Node's usual table, lcov file and floors for it.
import { copyFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

test("load the merged coverage", () => {
  // Node only reads files named like this: process id, 13-digit time, counter.
  const name = `coverage-${process.pid}-${Date.now()}-1.json`;
  copyFileSync(process.env.GEOLIBRE_MERGED_COVERAGE, path.join(process.env.NODE_V8_COVERAGE, name));
});
