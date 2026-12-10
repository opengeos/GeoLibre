import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXTERNAL_READER_FN_RE, lexSql, unquoteSqlSpan } from "@geolibre/core";
import {
  maskSqlLiterals,
  statementHasExternalSource,
} from "../apps/geolibre-desktop/src/lib/sql-cloud-urls";

describe("shared SQL lexer (sql-lexer.ts)", () => {
  it("emits contiguous typed spans for quotes, comments, and dollar-quoted literals", () => {
    const sql = `SELECT 'it''s', "my""col", $$raw$$, $tag$body$tag$ -- line\n/* block */ FROM t`;
    const spans = lexSql(sql);
    assert.equal(spans.map((s) => s.text).join(""), sql, "spans must cover the input contiguously");
    let offset = 0;
    for (const span of spans) {
      assert.equal(span.start, offset, `span start must equal running offset (${span.kind})`);
      assert.equal(span.end, span.start + span.text.length, "span end must match start + length");
      assert.equal(sql.slice(span.start, span.end), span.text);
      offset = span.end;
    }
    assert.equal(offset, sql.length);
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

  it("handles non-ASCII dollar tags/identifiers, E-strings, CR line comments, and nested block comments", () => {
    // Non-ASCII dollar tag
    const nonAsciiTag = "SELECT $é$abc$é$ FROM t";
    const tagSpans = lexSql(nonAsciiTag).filter((s) => s.kind === "dollar-quoted");
    assert.equal(tagSpans.length, 1);
    assert.equal(unquoteSqlSpan(tagSpans[0]!), "abc");

    // Non-ASCII identifier preceding $ must NOT open a dollar-quoted string
    const nonAsciiIdent = "SELECT é$tag$ FROM t";
    assert.equal(lexSql(nonAsciiIdent).filter((s) => s.kind === "dollar-quoted").length, 0);

    // PostgreSQL/DuckDB E'...' escape-string decodes control, hex, unicode, and octal escapes
    const eStringSql =
      "SELECT E'it\\'s; ok', 'plain\\' + 1, E'\\b\\f\\n\\r\\t', E'\\x68ttp://example.org/a.csv', E'\\u0041\\U00000042\\103'";
    const eSpans = lexSql(eStringSql).filter((s) => s.kind === "single-quoted");
    assert.equal(eSpans[0]?.text, "E'it\\'s; ok'");
    assert.equal(unquoteSqlSpan(eSpans[0]!), "it's; ok");
    assert.equal(eSpans[1]?.text, "'plain\\'");
    assert.equal(unquoteSqlSpan(eSpans[1]!), "plain\\");
    assert.equal(unquoteSqlSpan(eSpans[2]!), "\b\f\n\r\t");
    assert.equal(unquoteSqlSpan(eSpans[3]!), "http://example.org/a.csv");
    assert.equal(unquoteSqlSpan(eSpans[4]!), "ABC");
    assert.equal(
      statementHasExternalSource("SELECT * FROM read_csv(E'\\x68ttp://example.org/a.csv')"),
      true,
    );

    // Bare CR terminates a -- line comment
    const crSql = "SELECT 1 -- comment\r + 2";
    const crSpans = lexSql(crSql);
    assert.deepEqual(
      crSpans.map((s) => [s.kind, s.text]),
      [
        ["code", "SELECT 1 "],
        ["line-comment", "-- comment"],
        ["code", "\r + 2"],
      ],
    );

    // Nested /* outer /* inner */ still comment */ stays a single block-comment span
    const nestedSql = "SELECT /* outer /* inner */ ; still comment */ 1";
    const blockSpans = lexSql(nestedSql).filter((s) => s.kind === "block-comment");
    assert.equal(blockSpans.length, 1);
    assert.equal(blockSpans[0]?.text, "/* outer /* inner */ ; still comment */");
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
    assert.equal(statementHasExternalSource("SELECT * FROM read_csv('gcs://bucket/a.csv')"), true);
    assert.equal(
      statementHasExternalSource("SELECT * FROM read_csv('azure://container/a.csv')"),
      true,
    );
    assert.equal(statementHasExternalSource("SELECT * FROM read_csv('r2://bucket/a.csv')"), true);
    assert.equal(statementHasExternalSource("SELECT * FROM read_csv('s3a://bucket/a.csv')"), true);
    assert.equal(
      statementHasExternalSource(
        "SELECT $$https://example.org/just-a-literal$$ AS url FROM local_tbl",
      ),
      false,
    );
  });
});
