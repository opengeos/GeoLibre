import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { completeShardSet, parseShard, shardFileName } from "../scripts/coverage-check.mjs";
import { mergeCoverage } from "../scripts/coverage-merge.mjs";

describe("coverage-check --shard", () => {
  it("reads an index and a total", () => {
    assert.deepEqual(parseShard("1/3"), { index: 1, total: 3 });
    assert.deepEqual(parseShard("12/12"), { index: 12, total: 12 });
  });

  it("rejects anything that names no shard", () => {
    for (const value of ["", "2", "0/3", "4/3", "1/0", "a/b", "1/3/4", "-1/3", "1.5/3"]) {
      assert.throws(() => parseShard(value), /--shard takes an index and a total/, value);
    }
  });
});

describe("coverage-check --merge", () => {
  const files = (indexes: number[], total: number) =>
    indexes.map((index) => shardFileName({ index, total }));

  it("takes a full set, in shard order", () => {
    assert.deepEqual(completeShardSet(files([3, 1, 2], 3)), files([1, 2, 3], 3));
  });

  // Reporting on part of the suite would read as lost coverage.
  it("rejects a set with a shard missing, left over from another split, or empty", () => {
    const sets = [
      files([1, 3], 3),
      [...files([1, 2, 3], 3), ...files([1], 4)],
      [...files([1, 2], 3), ...files([3], 4)],
      ["frontend.lcov"],
      [],
    ];
    for (const names of sets) {
      assert.throws(() => completeShardSet(names), /must hold one file per shard/, names.join());
    }
  });

  // Node documents neither which files its reporter reads nor what is in them,
  // so these run the real thing on a small project.
  describe("with Node's reporter", () => {
    const branch = (arg: string) => [
      `if (process.argv[2] === "${arg}") {`,
      ...Array.from({ length: 4 }, (_, i) => `  log(${i});`),
      "}",
    ];
    const SOURCE = ["const log = (i) => console.log(i);", ...branch("a"), ...branch("b"), ""].join(
      "\n",
    );
    const script = fileURLToPath(new URL("../scripts/coverage-check.mjs", import.meta.url));
    let dir = "";

    /** Run Node in the project, without this test's own runner and coverage settings. */
    const node = (args: string[], env: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, args, {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined, ...env },
      });

    /** Run Node in the project and return the merged coverage of its processes. */
    const measure = (args: string[]) => {
      const rawDir = mkdtempSync(path.join(dir, "raw-"));
      node(args, { NODE_V8_COVERAGE: rawDir });
      const scripts = readdirSync(rawDir).flatMap(
        (name) => JSON.parse(readFileSync(path.join(rawDir, name), "utf8")).result,
      );
      return mergeCoverage(scripts, dir);
    };

    /** Run branches.mjs with one argument and return its coverage. */
    const cover = (arg: string, source = SOURCE) => {
      writeFileSync(path.join(dir, "branches.mjs"), source);
      return measure(["branches.mjs", arg]);
    };

    /** Save the coverage of each shard and check them together. */
    const check = (...shards: object[][]) => {
      writeFileSync(path.join(dir, "branches.mjs"), SOURCE);
      const shardDir = path.join(dir, "coverage/shards");
      rmSync(shardDir, { recursive: true, force: true });
      mkdirSync(shardDir, { recursive: true });
      shards.forEach((scripts, i) => {
        const file = shardFileName({ index: i + 1, total: shards.length });
        writeFileSync(path.join(shardDir, file), gzipSync(JSON.stringify(scripts)));
      });
      const { status, stdout, stderr } = node([script, "--merge"]);
      return { status, output: stdout + stderr };
    };

    before(() => {
      dir = realpathSync(mkdtempSync(path.join(tmpdir(), "coverage-check-")));
    });

    after(() => rmSync(dir, { recursive: true, force: true }));

    it("counts lines that any shard ran, and passes when they clear the floors", () => {
      const { status, output } = check(cover("a"), cover("b"));
      assert.equal(status, 0, output);
      const lcov = readFileSync(path.join(dir, "coverage/frontend.lcov"), "utf8");
      assert.match(lcov, /^SF:branches\.mjs$/m);
      assert.match(lcov, /^LH:13\nLF:13$/m);
    });

    it("fails when the lines fall short", () => {
      const { status, output } = check(cover("a"));
      assert.equal(status, 1);
      assert.match(output, /line coverage does not meet threshold/);
    });

    // Node on its own lets one version's lines replace the other's (GeoLibre#1889).
    it("still counts lines that ran when another process compiled the file differently", () => {
      const other = cover("neither", `/* compiled differently */ ${SOURCE}`);
      const { status, output } = check(cover("a"), cover("b"), other);
      assert.equal(status, 0, output);
    });

    // The merge drops source maps. Node writes them to its raw coverage, but only
    // applies them to a report when it runs with --enable-source-maps.
    it("counts the lines of a TypeScript file as Node itself does", () => {
      const source = [
        "interface Person {",
        "  name: string;",
        "}",
        "export function greet(person: Person): string {",
        "  return `Hello, ${person.name}`;",
        "}",
        "export function unused(person: Person): string {",
        "  return person.name;",
        "}",
        "",
      ];
      writeFileSync(path.join(dir, "typed.mts"), source.join("\n"));
      const test = 'import { greet } from "./typed.mts";\ngreet({ name: "Ada" });\n';
      writeFileSync(path.join(dir, "typed.test.mjs"), test);
      const coverage = measure([
        `--import=${import.meta.resolve("tsx")}`,
        "--test",
        "--experimental-test-coverage",
        "--test-reporter=lcov",
        "--test-reporter-destination=node.lcov",
        "typed.test.mjs",
      ]);
      check(coverage);
      const counts = (file: string) =>
        /^SF:typed\.mts$.*?^end_of_record$/ms.exec(readFileSync(path.join(dir, file), "utf8"))?.[0];
      assert.ok(counts("node.lcov"));
      assert.equal(counts("coverage/frontend.lcov"), counts("node.lcov"));
    });

    // Node calls an empty report 100% covered.
    it("fails when the shards cover none of the project's files", () => {
      const { status, output } = check([]);
      assert.equal(status, 1);
      assert.match(output, /the report is empty/);
    });

    // A later --merge would take the old file for the coverage of the failed run.
    it("drops a shard's saved coverage when a new run fails, and saves it when one passes", () => {
      // --shard preloads these two, and Node looks for them in the project.
      const tsx = path.join(dir, "node_modules/tsx");
      mkdirSync(tsx, { recursive: true });
      writeFileSync(path.join(tsx, "package.json"), '{ "main": "index.mjs" }');
      writeFileSync(path.join(tsx, "index.mjs"), `import "${import.meta.resolve("tsx")}";\n`);
      const helper = "helpers/skip-dependency-source-maps.mjs";
      mkdirSync(path.join(dir, "tests/helpers"), { recursive: true });
      copyFileSync(new URL(helper, import.meta.url), path.join(dir, "tests", helper));

      const runFirstShard = (test: string) => {
        writeFileSync(path.join(dir, "tests/only.test.ts"), test);
        const { status, stdout, stderr } = node([script, "--shard=1/2"]);
        const saved = readdirSync(path.join(dir, "coverage/shards"));
        return { status, output: stdout + stderr, saved };
      };
      check(cover("a"), cover("b"));

      const failed = runFirstShard('throw new Error("broken on purpose");\n');
      assert.equal(failed.status, 1);
      assert.match(failed.output, /broken on purpose/);
      assert.deepEqual(failed.saved, [shardFileName({ index: 2, total: 2 })]);

      const passed = runFirstShard('import "../branches.mjs";\n');
      assert.equal(passed.status, 0, passed.output);
      assert.equal(passed.saved.length, 2);
    });

    it("says so when no shard was saved, or when --shard is given as well", () => {
      rmSync(path.join(dir, "coverage"), { recursive: true, force: true });
      const { status, stderr } = node([script, "--merge"]);
      assert.equal(status, 1);
      assert.match(stderr, /must hold one file per shard.* but has: none/);
      const both = node([script, "--merge", "--shard=1/2"]);
      assert.equal(both.status, 1);
      assert.match(both.stderr, /--merge and --shard cannot be combined/);
    });
  });
});
