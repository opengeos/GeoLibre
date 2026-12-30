/**
 * SQL text helpers that need no DuckDB: the literal-aware mask, and the
 * translation of cloud object-store URLs (`s3://`, `gs://`, `az://`) into the
 * HTTPS URLs DuckDB-WASM's HTTP reader fetches. Split from `sql-workspace.ts`
 * so the node test runner can load them.
 */
import {
  EXTERNAL_READER_FN_RE,
  isCredentialedS3Url,
  lexSql,
  resolveReadableUrl,
  unquoteSqlSpan,
} from "@geolibre/core";

/**
 * Return a copy of `sql` in which every character inside a string literal,
 * quoted identifier, line/block comment, or dollar-quoted string (`$$…$$`,
 * `$tag$…$tag$`) is replaced with a space, while newlines and all "code"
 * characters keep their original position.
 *
 * Running regexes against this mask makes them literal-aware without a full
 * parser: a match's indices are valid against the original string, but the
 * regex can never match text that lives inside a literal or comment.
 *
 * The scanner always parses literals and comments (so a `--` inside a string is
 * not mistaken for a comment), but `blankLiterals` controls whether literal
 * content is blanked. Callers that need to find the end of the real statement
 * (e.g. `cleanStatement`) pass `false` so a trailing string literal is not
 * mistaken for trailing whitespace. `blankIdentifiers` does the same for
 * `"…"` identifiers and follows `blankLiterals` unless given: the cloud-URL
 * rewrite keeps `'…'` literals (reader arguments) but blanks identifiers.
 */
export function maskSqlLiterals(
  sql: string,
  blankLiterals = true,
  blankIdentifiers = blankLiterals,
): string {
  const out: string[] = [];
  for (const span of lexSql(sql)) {
    const shouldBlank =
      span.kind === "line-comment" ||
      span.kind === "block-comment" ||
      (span.kind === "double-quoted" && blankIdentifiers) ||
      ((span.kind === "single-quoted" || span.kind === "dollar-quoted") && blankLiterals);
    if (shouldBlank) {
      out.push(span.text.replace(/[^\r\n]/g, " "));
    } else {
      out.push(span.text);
    }
  }
  return out.join("");
}

// ---------------------------------------------------------------------------
// Cloud object-store URL translation
// ---------------------------------------------------------------------------
// s3://, gs://, and az:// URLs are transparently rewritten to their public
// HTTPS gateway equivalents so they flow through the existing HTTP range reader
// pipeline without requiring the (unreliable in WASM) httpfs extension or
// CREATE SECRET. Only anonymous / public access is supported.
const CLOUD_URL_PATTERN = /\b(s3|gs|az):\/\/([^\s'"`,;)]+)/gi;

/** Map a single cloud URL to its public HTTPS equivalent. */
function cloudUrlToHttps(scheme: string, path: string): string {
  const lower = scheme.toLowerCase();
  const slashIndex = path.indexOf("/");
  if (lower === "s3") {
    // s3://bucket/key → https://bucket.s3.amazonaws.com/key
    const bucket = slashIndex >= 0 ? path.slice(0, slashIndex) : path;
    const key = slashIndex >= 0 ? path.slice(slashIndex) : "";
    return `https://${bucket}.s3.amazonaws.com${key}`;
  }
  if (lower === "gs") {
    // gs://bucket/key → https://storage.googleapis.com/bucket/key
    return `https://storage.googleapis.com/${path}`;
  }
  // az://account/container/key → https://account.blob.core.windows.net/container/key
  const account = slashIndex >= 0 ? path.slice(0, slashIndex) : path;
  const rest = slashIndex >= 0 ? path.slice(slashIndex) : "";
  return `https://${account}.blob.core.windows.net${rest}`;
}

/**
 * Replace every `s3://`, `gs://`, and `az://` URL in the SQL text with its
 * public HTTPS equivalent. Operates via {@link maskSqlLiterals} so URLs inside
 * comments and quoted identifiers are left untouched, but URLs inside string
 * literals (reader-function arguments) ARE translated since the user intends
 * those to be data sources.
 */
export function rewriteCloudUrls(sql: string): string {
  return replaceCloudUrls(sql, (match) => cloudUrlToHttps(match[1], match[2]));
}

/**
 * Replaces each cloud URL in code or string literals (not comments or quoted
 * identifiers) with `replacement(match)`.
 */
function replaceCloudUrls(sql: string, replacement: (match: RegExpMatchArray) => string): string {
  // Mask only comments and quoted identifiers (keep string literals intact) —
  // cloud URLs inside reader args like read_parquet('s3://…') must be rewritten.
  const masked = maskSqlLiterals(sql, false, true);
  let result = "";
  let lastIndex = 0;
  // Run the pattern against the original SQL (not the mask) to capture the real
  // URL text; check the mask only to skip URLs inside comments/identifiers.
  for (const match of sql.matchAll(CLOUD_URL_PATTERN)) {
    const index = match.index ?? 0;
    // If the position is blanked in the mask, it is inside a comment or quoted
    // identifier — skip it.
    if (masked[index] === " ") continue;
    result += sql.slice(lastIndex, index);
    result += replacement(match);
    lastIndex = index + match[0].length;
  }
  result += sql.slice(lastIndex);
  return result;
}

/**
 * {@link rewriteCloudUrls}, except that an `s3://` object in a bucket a
 * configured S3 connection covers becomes a presigned URL, so private data
 * reads through the same HTTP range reader as public data.
 *
 * @throws When a covered bucket's credentials cannot be resolved.
 */
export async function resolveCloudUrls(sql: string): Promise<string> {
  const signed = new Map<string, string>();
  replaceCloudUrls(sql, (match) => {
    if (isCredentialedS3Url(match[0])) signed.set(match[0], "");
    return match[0];
  });
  await Promise.all(
    [...signed.keys()].map(async (url) => signed.set(url, await resolveReadableUrl(url))),
  );
  return replaceCloudUrls(
    sql,
    (match) => signed.get(match[0]) || cloudUrlToHttps(match[1], match[2]),
  );
}

// ---------------------------------------------------------------------------
// External-source guard for automatic/reactive SQL queries
// ---------------------------------------------------------------------------

const GDAL_VSI_PREFIX_RE = /^(?:[a-z]:)?(?:\/+vsi[a-z0-9_]*\/+)+/i;
const REMOTE_URI_SCHEME_RE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//i;

/** True when `value` starts with a GDAL virtual-filesystem prefix such as `/vsicurl/` or `/vsizip//vsicurl/`. */
export function isGdalVsiPath(value: string): boolean {
  return GDAL_VSI_PREFIX_RE.test(value.trim());
}

function isRemoteOrVsiSource(value: string): boolean {
  return REMOTE_URI_SCHEME_RE.test(value) || isGdalVsiPath(value);
}

/**
 * Known non-source DuckDB/spatial reader formatting and schema options skipped
 * during source-URL extraction. Unknown named parameters fail closed and are
 * still inspected as potential source paths.
 */
const NON_SOURCE_NAMED_READER_OPTIONS = new Set([
  "all_varchar",
  "auto_detect",
  "columns",
  "comment",
  "compression",
  "dateformat",
  "decimal_separator",
  "delim",
  "dtypes",
  "encoding",
  "escape",
  "filename",
  "format",
  "header",
  "hive_partitioning",
  "ignore_errors",
  "layer",
  "max_line_size",
  "maximum_object_size",
  "names",
  "new_line",
  "null_padding",
  "nullstr",
  "quote",
  "range",
  "records",
  "sample_size",
  "sep",
  "sheet",
  "skip",
  "stop_at_empty",
  "strict_mode",
  "timestampformat",
  "types",
  "union_by_name",
]);

function namedReaderOptionName(argTokens: readonly SqlScanToken[]): string | null {
  const first = argTokens[0];
  if (!first || first.kind !== "word") return null;
  if (/:?=$/.test(first.value)) {
    const name = first.value.replace(/:?=$/, "");
    return name ? name.toLowerCase() : null;
  }
  const second = argTokens[1];
  if (second && second.kind === "word" && /^:?=/.test(second.value)) {
    return first.value.toLowerCase();
  }
  return null;
}

type SqlScanToken =
  | { kind: "word"; value: string; quoted?: boolean }
  | { kind: "string"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "other"; value: string };

function tokenizeSqlForExternalCheck(sql: string): SqlScanToken[] {
  const tokens: SqlScanToken[] = [];
  for (const span of lexSql(sql)) {
    if (span.kind === "line-comment" || span.kind === "block-comment") continue;
    if (span.kind === "single-quoted" || span.kind === "dollar-quoted") {
      tokens.push({ kind: "string", value: unquoteSqlSpan(span) });
      continue;
    }
    if (span.kind === "double-quoted") {
      tokens.push({ kind: "word", value: unquoteSqlSpan(span), quoted: true });
      continue;
    }
    const text = span.text;
    let i = 0;
    const n = text.length;
    while (i < n) {
      const ch = text[i];
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "(") {
        tokens.push({ kind: "lparen" });
        i += 1;
        continue;
      }
      if (ch === ")") {
        tokens.push({ kind: "rparen" });
        i += 1;
        continue;
      }
      if (/[A-Za-z0-9_/:.?&=%+-]/.test(ch)) {
        let end = i + 1;
        while (end < n && /[A-Za-z0-9_/:.?&=%+-]/.test(text[end])) end += 1;
        tokens.push({ kind: "word", value: text.slice(i, end) });
        i = end;
        continue;
      }
      tokens.push({ kind: "other", value: ch });
      i += 1;
    }
  }
  return tokens;
}

const FROM_LIST_END_KEYWORDS = new Set([
  "where",
  "group",
  "having",
  "order",
  "limit",
  "offset",
  "fetch",
  "union",
  "intersect",
  "except",
  "qualify",
  "window",
  "values",
  "set",
  "on",
  "using",
  "inner",
  "left",
  "right",
  "full",
  "cross",
  "natural",
  "join",
  "semi",
  "anti",
  "returning",
]);

/**
 * Extract every remote URI or GDAL `/vsicurl/` path passed to an external
 * reader function (including `ST_Read`, `read_parquet`, `read_csv`, etc.) or
 * referenced directly in a `FROM`/`JOIN` relation position.
 */
export function extractExternalSourceUrls(sql: string): string[] {
  const urls: string[] = [];
  const tokens = tokenizeSqlForExternalCheck(sql);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== "word") continue;
    const lower = tok.value.toLowerCase();
    if (lower === "from" || lower === "join") {
      // Inspect every relation in the FROM/JOIN list (including comma-joined
      // relations like `FROM local_table, 'https://example.org/data.csv'`),
      // while skipping table aliases such as `AS "Data from https://..."`.
      let depth = 0;
      let expectRelation = true;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const next = tokens[j];
        if (next.kind === "lparen") {
          depth += 1;
          expectRelation = false;
          continue;
        }
        if (next.kind === "rparen") {
          if (depth === 0) break;
          depth -= 1;
          continue;
        }
        if (depth > 0) continue;
        if (next.kind === "other" && next.value === ";") break;
        if (next.kind === "other" && next.value === ",") {
          expectRelation = true;
          continue;
        }
        if (next.kind === "word" && FROM_LIST_END_KEYWORDS.has(next.value.toLowerCase())) break;
        if (expectRelation) {
          if (next.kind === "word" && !next.quoted && next.value.toLowerCase() === "only") {
            continue;
          }
          if ((next.kind === "string" || next.kind === "word") && isRemoteOrVsiSource(next.value)) {
            urls.push(next.value.trim());
          }
          expectRelation = false;
        }
      }
    }
    // Check the unqualified function name so schema-qualified calls like
    // `main.read_csv(...)` or `system.main.ST_Read(...)` are also caught.
    const fnName = tok.value.split(".").pop() ?? tok.value;
    if (EXTERNAL_READER_FN_RE.test(fnName) && tokens[i + 1]?.kind === "lparen") {
      // Split top-level comma-separated arguments (tracking parens, brackets,
      // and braces so list/map-valued options such as `nullstr=['NA', '...']`
      // stay grouped under their option name).
      const args: SqlScanToken[][] = [];
      let currentArg: SqlScanToken[] = [];
      let parenDepth = 1;
      let bracketDepth = 0;
      let braceDepth = 0;
      for (let j = i + 2; j < tokens.length && parenDepth > 0; j += 1) {
        const inner = tokens[j];
        if (inner.kind === "lparen") {
          parenDepth += 1;
          currentArg.push(inner);
        } else if (inner.kind === "rparen") {
          parenDepth -= 1;
          if (parenDepth === 0) {
            if (currentArg.length > 0) args.push(currentArg);
          } else {
            currentArg.push(inner);
          }
        } else if (inner.kind === "other" && inner.value === "[") {
          bracketDepth += 1;
          currentArg.push(inner);
        } else if (inner.kind === "other" && inner.value === "]") {
          bracketDepth = Math.max(0, bracketDepth - 1);
          currentArg.push(inner);
        } else if (inner.kind === "other" && inner.value === "{") {
          braceDepth += 1;
          currentArg.push(inner);
        } else if (inner.kind === "other" && inner.value === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          currentArg.push(inner);
        } else if (
          parenDepth === 1 &&
          bracketDepth === 0 &&
          braceDepth === 0 &&
          inner.kind === "other" &&
          inner.value === ","
        ) {
          args.push(currentArg);
          currentArg = [];
        } else {
          currentArg.push(inner);
        }
      }
      for (const arg of args) {
        const optName = namedReaderOptionName(arg);
        if (optName !== null && NON_SOURCE_NAMED_READER_OPTIONS.has(optName)) {
          continue;
        }
        for (const inner of arg) {
          if (
            (inner.kind === "string" || inner.kind === "word") &&
            isRemoteOrVsiSource(inner.value)
          ) {
            urls.push(inner.value.trim());
          }
        }
      }
    }
  }
  return urls;
}

/**
 * Return true when `sql` passes a remote URI to an external reader function or
 * references a remote URI directly in a `FROM`/`JOIN` relation position.
 */
export function statementHasExternalSource(sql: string): boolean {
  return extractExternalSourceUrls(sql).length > 0;
}
