import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXTERNAL_READER_FN_RE, lexSql, unquoteSqlSpan } from "@geolibre/core";
import { maskSqlLiterals, statementHasExternalSource } from "../apps/geolibre-desktop/src/lib/sql-cloud-urls";

describe("shared SQL lexer (sql-lexer.ts)", () => {
  it("emits contiguous typed spans for quotes, comments, and dollar-quoted literals", () => {
    const sql = `SELECT 'it''s', "my""col", $$raw$$, $tag$body$tag$ -- line\n/* block */ FROM t`;
    const spans = lexSql(sql);
    assert.equal(
      spans.map((s) => s.text).join(""),
      sql,
      "spans must cover the input contiguously",
    );
    const nonCode = spans.filter((s) => s.kind !== "code").map((s) => [s.kind, unquoteSqlSpan(s)]);
    assert.deepEqual(nonCode, [
      ["single-quoted", "it's"],
      ["double-quoted", 'my"col'],
      ["dollar-quoted", "raw"],
      ["dollar-quoted", "body"],
      ["line-comment", "-- line"],
      ["block-comment", "/* block */"],
    ]);
  });

  it("enforces identifier-prefix guard so identifiers containing $ do not start dollar-quotes", () => {
    const sql = "SELECT reading$tag$ FROM sensors WHERE note = $tag$ok$tag$";
    const spans = lexSql(sql);
    const dollarSpans = spans.filter((s) => s.kind === "dollar-quoted");
    assert.equal(dollarSpans.length, 1);
    assert.equal(unquoteSqlSpan(dollarSpans[0]!), "ok");

    // Masking keeps identifier reading$tag$ intact while blanking the dollar-quoted literal.
    const masked = maskSqlLiterals(sql);
    assert.ok(masked.includes("reading$tag$"));
    assert.ok(!masked.includes("ok"));
  });

  it("matches *_scan and standard DuckDB external readers and blocks dollar-quoted remote URIs", () => {
    for (const fn of [
      "read_parquet",
      "ST_Read",
      "parquet_scan",
      "sqlite_scan",
      "postgres_scan",
      "delta_scan",
      "iceberg_scan",
      "sniff_csv",
      "glob",
    ]) {
      assert.equal(EXTERNAL_READER_FN_RE.test(fn), true, `expected ${fn} to match`);
    }
    assert.equal(EXTERNAL_READER_FN_RE.test("st_buffer"), false);
    assert.equal(EXTERNAL_READER_FN_RE.test("json_extract"), false);

    assert.equal(
      statementHasExternalSource("SELECT * FROM read_parquet($$https://example.org/a.parquet$$)"),
      true,
    );
    assert.equal(
      statementHasExternalSource("SELECT * FROM sqlite_scan($u$https://example.org/db.sqlite$u$)"),
      true,
    );
    assert.equal(
      statementHasExternalSource("SELECT * FROM $$https://example.org/a.parquet$$"),
      true,
    );
    assert.equal(
      statementHasExternalSource("SELECT $$https://example.org/just-a-literal$$ AS url FROM local_tbl"),
      false,
    );
  });
});
