// The sandboxed Field Calculator evaluator and the advanced
// `new Function` toggle.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  compileExpression,
  currentExpressionEngine,
  coerceComputedValue,
  EXPRESSION_HELPERS,
  GEOMETRY_HELPER_NAMES,
} from "../apps/geolibre-desktop/src/lib/attribute-expression";
import { compileSafeExpression } from "../apps/geolibre-desktop/src/lib/safe-expression";
import {
  getAdvancedSettings,
  resetAdvancedSettingsCache,
  setAdvancedSetting,
  setAdvancedSettingsStorage,
  ADVANCED_SETTINGS_KEY,
} from "../apps/geolibre-desktop/src/lib/advanced-settings";

const fakeStorage = new Map<string, string>();
setAdvancedSettingsStorage({
  getItem: (key) => fakeStorage.get(key) ?? null,
  setItem: (key, value) => void fakeStorage.set(key, value),
});

const FIELDS = ["name", "pop", "area", "class", "my field"];
const ROW = { name: "Sample", pop: 1500, area: 12.5, class: "city", "my field": 3 };

afterEach(() => {
  fakeStorage.clear();
  resetAdvancedSettingsCache();
});

describe("safe expression engine", () => {
  it("is the default engine and matches the documented calculator surface", () => {
    assert.equal(currentExpressionEngine(), "safe");
    const cases: Array<[string, unknown]> = [
      ["pop / area", 120],
      ["round(pop / area, 1)", 120],
      ['upper(name) + "-" + pop', "SAMPLE-1500"],
      ['pop > 100 ? "big" : "small"', "big"],
      ['props["my field"] + 1', 4],
      ['props["class"]', "city"],
      ["props.name", "Sample"],
      ["$index * 2", 14],
      ["coalesce(null, pop)", 1500],
      ['iif(pop >= 1000, "large", "other")', "large"],
      ["-pop + +area", -1487.5],
      ["2 ** 3 ** 2", 512],
      ["!(pop < 10) && (area >= 12 || false)", true],
      ["null ?? name", "Sample"],
      ["PI > 3.14 && E < 2.72", true],
      ["(pop % 7) === 2", true],
      ["substr(name, -3)", "ple"],
      ['concat("a", null, 1)', "a1"],
      ["1e3 + .5", 1000.5],
      ["'single' == \"single\"", true],
    ];
    for (const [expression, expected] of cases) {
      const compiled = compileExpression(expression, FIELDS);
      assert.equal(compiled.engine, "safe", expression);
      assert.equal(compiled.evaluate(ROW, 7), expected, expression);
    }
  });

  it("measures the feature's own geometry through $area/$length/$perimeter", () => {
    const square = {
      type: "Polygon" as const,
      coordinates: [
        [
          [42.5, 16.9],
          [42.51, 16.9],
          [42.51, 16.91],
          [42.5, 16.91],
          [42.5, 16.9],
        ],
      ],
    };
    const area = compileExpression('round($area("hectares"), 0)', FIELDS).evaluate(ROW, 0, square);
    assert.ok(typeof area === "number" && area > 110 && area < 125, `area ${area}`);
    const perimeter = compileExpression('$perimeter("kilometers")', FIELDS).evaluate(
      ROW,
      0,
      square,
    );
    assert.ok(typeof perimeter === "number" && perimeter > 4.2 && perimeter < 4.4);
    assert.equal(compileExpression("$length()", FIELDS).evaluate(ROW, 0, null), 0);
  });

  it("refuses every escape hatch the JavaScript engine would accept", () => {
    const rejected = [
      "fetch('https://example.invalid')",
      "globalThis",
      "window.location",
      "this",
      "props.constructor.constructor('return 1')()",
      "props['constructor']['constructor']('return 1')()",
      "name.constructor",
      "upper.call(null, name)",
      "new Date()",
      "typeof name",
      "(() => 1)()",
      "pop = 5",
      "pop++",
      "`${name}`",
      "import('x')",
      "name; pop",
      "[1,2]",
      "({a: 1})",
      "nope.missing",
      "unknownField + 1",
      "props.name()",
      "eval('1')",
      "arguments",
      "delete props.name",
      "pop in props",
      "props instanceof Object",
    ];
    for (const expression of rejected) {
      assert.throws(() => compileExpression(expression, FIELDS), SyntaxError, expression);
    }
  });

  it("keeps undefined, NaN and Infinity as in JavaScript", () => {
    const run = (expression: string, row: Record<string, unknown> = ROW) =>
      compileExpression(expression, FIELDS, { engine: "safe" }).evaluate(row, 0, null);
    assert.equal(run("pop === undefined", { name: "no pop" }), true);
    assert.equal(run("pop !== undefined"), true);
    assert.equal(run("pop === undefined"), false);
    assert.equal(run("undefined == null"), true);
    assert.equal(run("pop ?? undefined"), 1500);
    assert.equal(run("Infinity > 1e308"), true);
    assert.equal(run("1 / 0 === Infinity"), true);
    assert.equal(run("NaN === NaN"), false);
    assert.equal(Number.isNaN(run("NaN") as number), true);
  });

  it("decodes string escapes like JavaScript and refuses unknown ones", () => {
    const run = (expression: string) =>
      compileExpression(expression, FIELDS, { engine: "safe" }).evaluate(ROW, 0, null);
    assert.equal(run('"\\u0041\\x42\\u{1F600}"'), "AB😀");
    assert.equal(run('"a\\tb\\nc\\\\d\\"e\\0"'), 'a\tb\nc\\d"e\0');
    assert.equal(run("'it\\'s'"), "it's");
    for (const bad of ['"\\q"', '"\\u00"', '"\\xZZ"', '"\\u{110000}"', '"\\u{41"', '"abc\\']) {
      assert.throws(() => compileExpression(bad, FIELDS, { engine: "safe" }), SyntaxError, bad);
    }
  });

  it("reads a bare field as an own property too", () => {
    const fields = ["constructor", "valueOf", "pop"];
    const compiled = compileExpression("constructor", fields, { engine: "safe" });
    assert.equal(compiled.evaluate({ pop: 1 }, 0, null), undefined);
    assert.equal(compiled.evaluate({ constructor: "brick" }, 0, null), "brick");
    assert.equal(
      compileExpression("valueOf === undefined", fields, { engine: "safe" }).evaluate({}, 0, null),
      true,
    );
  });

  it("refuses pathological nesting and operator chains with a syntax error", () => {
    const safe = (expression: string) => compileExpression(expression, FIELDS, { engine: "safe" });
    assert.throws(() => safe("-".repeat(20_000) + "1"), /nests more than 200 levels/);
    assert.throws(() => safe("(".repeat(5_000) + "1" + ")".repeat(5_000)), /nests more than/);
    assert.throws(() => safe("1 ? 2 : ".repeat(5_000) + "3"), /nests more than/);
    assert.throws(() => safe(Array(5_000).fill("1").join(" + ")), /More than 1000 operands/);
    // Ordinary formulas are nowhere near the limits.
    assert.equal(safe("(".repeat(50) + "pop" + ")".repeat(50)).evaluate(ROW, 0, null), 1500);
    assert.equal(safe(Array(500).fill("1").join(" + ")).evaluate(ROW, 0, null), 500);
  });

  it("refuses -2 ** 2 like JavaScript and accepts the parenthesised forms", () => {
    const safe = (expression: string) => compileExpression(expression, FIELDS, { engine: "safe" });
    assert.throws(() => safe("-2 ** 2"), /parentheses around a unary operand/);
    assert.throws(() => safe("!pop ** 2"), SyntaxError);
    assert.equal(safe("(-2) ** 2").evaluate(ROW, 0, null), 4);
    assert.equal(safe("-(2 ** 2)").evaluate(ROW, 0, null), -4);
    assert.equal(safe("2 ** -1").evaluate(ROW, 0, null), 0.5);
  });

  it("reads a name with combining marks as one identifier", () => {
    assert.throws(
      () => compileExpression("اسمٌ + 1", FIELDS, { engine: "safe" }),
      /Unknown name "اسمٌ"/,
    );
    assert.equal(
      compileExpression('props["اسمٌ"]', FIELDS, { engine: "safe" }).evaluate({ اسمٌ: 7 }, 0, null),
      7,
    );
  });

  it("does not walk the prototype chain through props[...]", () => {
    const compiled = compileExpression('props["toString"]', FIELDS);
    assert.equal(compiled.evaluate(ROW, 0), undefined);
    assert.equal(compileExpression('props["__proto__"]', FIELDS).evaluate(ROW, 0), undefined);
    assert.throws(() => compileExpression("props[null]", FIELDS).evaluate(ROW, 0), TypeError);
  });

  it("reports readable syntax errors with positions", () => {
    assert.throws(() => compileExpression("pop +", FIELDS), /Unexpected end of expression/);
    assert.throws(() => compileExpression("pop ) 1", FIELDS), /Unexpected "\)" at position 4/);
    assert.throws(() => compileExpression('"open', FIELDS), /Unterminated string/);
    assert.throws(() => compileExpression("   ", FIELDS), /Expression is empty/);
    assert.throws(() => compileExpression("ghost", FIELDS), /Unknown name "ghost"/);
    assert.throws(() => compileExpression("upper", FIELDS), /call it as upper/);
  });

  it("exposes every helper, constant and geometry helper by name", () => {
    const scope = {
      fields: new Set<string>(),
      helpers: EXPRESSION_HELPERS,
      constants: { PI: Math.PI, E: Math.E },
      geometryHelperNames: GEOMETRY_HELPER_NAMES,
    };
    for (const helper of Object.keys(EXPRESSION_HELPERS)) {
      assert.doesNotThrow(() => compileSafeExpression(`${helper}(1, 2, 3)`, scope), helper);
    }
    const refs = compileSafeExpression("a + b * a", { ...scope, fields: new Set(["a", "b"]) });
    assert.deepEqual([...refs.references].sort(), ["a", "b"]);
  });

  it("keeps the JavaScript engine behind the advanced setting", () => {
    assert.equal(getAdvancedSettings().javascriptExpressions, false);
    // Forced engine: still available to callers that opt in explicitly.
    const js = compileExpression("typeof name", FIELDS, { engine: "javascript" });
    assert.equal(js.engine, "javascript");
    assert.equal(js.evaluate(ROW, 0), "string");

    setAdvancedSetting("javascriptExpressions", true);
    assert.equal(currentExpressionEngine(), "javascript");
    assert.equal(compileExpression("typeof name", FIELDS).engine, "javascript");
    assert.equal(
      JSON.parse(fakeStorage.get(ADVANCED_SETTINGS_KEY) ?? "{}").javascriptExpressions,
      true,
    );
    // Re-read from storage after the cache is dropped: the choice persists.
    resetAdvancedSettingsCache();
    assert.equal(getAdvancedSettings().javascriptExpressions, true);

    setAdvancedSetting("javascriptExpressions", false);
    assert.equal(currentExpressionEngine(), "safe");
    assert.throws(() => compileExpression("typeof name", FIELDS), SyntaxError);
  });

  it("coerces integer and date outputs", () => {
    assert.equal(coerceComputedValue(3.9, "integer"), 3);
    assert.equal(coerceComputedValue(-3.9, "integer"), -3);
    assert.equal(coerceComputedValue("42", "integer"), 42);
    assert.equal(coerceComputedValue("x", "integer"), null);
    assert.equal(coerceComputedValue(Number.POSITIVE_INFINITY, "integer"), null);
    assert.equal(coerceComputedValue("2026-12-27", "date"), "2026-12-27");
    assert.equal(coerceComputedValue("2026-02-30", "date"), null);
    assert.equal(coerceComputedValue(Date.UTC(2026, 0, 5), "date"), "2026-01-05");
    assert.equal(coerceComputedValue("not a date", "date"), null);
    assert.equal(coerceComputedValue(null, "date"), null);
  });
});
