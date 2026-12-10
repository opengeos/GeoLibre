/**
 * Shared lexical scanner for DuckDB / PostgreSQL-dialect SQL strings.
 *
 * Emits contiguous, non-overlapping spans covering the entire input string so
 * callers (parameter interpolation, relation extraction, literal masking,
 * cloud-URL rewriting, and external-reader guards) share one consistent
 * definition of comments, quotes, and dollar-quoted literals.
 */

export type SqlSpanKind =
  | "code"
  | "single-quoted"
  | "double-quoted"
  | "dollar-quoted"
  | "line-comment"
  | "block-comment";

export interface SqlSpan {
  readonly kind: SqlSpanKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Matches unqualified DuckDB external data-reader table function names
 * (case-insensitive), including `ST_Read*`, `read_*`, `parquet_*`, `iceberg_*`,
 * `*_scan` (such as `parquet_scan`, `sqlite_scan`, `postgres_scan`, `delta_scan`),
 * `sniff_csv`, and `glob`.
 */
export const EXTERNAL_READER_FN_RE =
  /^(?:st_read[a-z0-9_]*|read_[a-z0-9_]+|parquet_[a-z0-9_]+|iceberg_[a-z0-9_]+|[a-z0-9_]+_scan|sniff_csv|glob)$/i;

const DOLLAR_TAG_RE = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u;
const IDENTIFIER_PREFIX_CHAR_RE = /[\p{L}\p{N}_$]/u;

/** Return true when the Unicode character immediately before `pos` is an identifier character. */
function isPrecededByIdentifierChar(sql: string, pos: number): boolean {
  if (pos <= 0) return false;
  const prevCode = sql.charCodeAt(pos - 1);
  // Handle UTF-16 surrogate pairs so astral Unicode letters are checked as one code point.
  const prevChar =
    prevCode >= 0xdc00 && prevCode <= 0xdfff && pos >= 2 ? sql.slice(pos - 2, pos) : sql[pos - 1];
  return IDENTIFIER_PREFIX_CHAR_RE.test(prevChar);
}

/**
 * Scan `sql` into contiguous typed spans covering `'...'` string literals,
 * `"..."` quoted identifiers, `--` line comments, `/* ... *\/` block comments,
 * `$tag$...$tag$` dollar-quoted literals (guarded against identifier prefixes
 * like `reading$tag$`), and unquoted SQL `"code"` spans.
 */
export function lexSql(sql: string): SqlSpan[] {
  const spans: SqlSpan[] = [];
  const n = sql.length;
  let i = 0;
  let codeStart = 0;

  const flushCode = (end: number): void => {
    if (end > codeStart) {
      spans.push({
        kind: "code",
        start: codeStart,
        end,
        text: sql.slice(codeStart, end),
      });
    }
  };

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : "";

    // Single-quoted string literal ('...' with '' escapes, plus PostgreSQL/DuckDB
    // E'...' escape strings where backslash escapes the following character).
    const isEscapeString =
      (ch === "E" || ch === "e") && next === "'" && !isPrecededByIdentifierChar(sql, i);
    if (ch === "'" || isEscapeString) {
      flushCode(i);
      const start = i;
      i += isEscapeString ? 2 : 1;
      while (i < n) {
        if (isEscapeString && sql[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (i + 1 < n && sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      spans.push({
        kind: "single-quoted",
        start,
        end: i,
        text: sql.slice(start, i),
      });
      codeStart = i;
      continue;
    }

    // Double-quoted identifier ("..." with "" escapes)
    if (ch === '"') {
      flushCode(i);
      const start = i;
      i += 1;
      while (i < n) {
        if (sql[i] === '"') {
          if (i + 1 < n && sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      spans.push({
        kind: "double-quoted",
        start,
        end: i,
        text: sql.slice(start, i),
      });
      codeStart = i;
      continue;
    }

    // Single-line comment (-- ... up to CR or LF, leaving line break in code)
    if (ch === "-" && next === "-") {
      flushCode(i);
      const start = i;
      i += 2;
      while (i < n && sql[i] !== "\n" && sql[i] !== "\r") i += 1;
      spans.push({
        kind: "line-comment",
        start,
        end: i,
        text: sql.slice(start, i),
      });
      codeStart = i;
      continue;
    }

    // Block comment (/* ... */ with PostgreSQL/DuckDB nesting depth tracking)
    if (ch === "/" && next === "*") {
      flushCode(i);
      const start = i;
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && i + 1 < n && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && i + 1 < n && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      spans.push({
        kind: "block-comment",
        start,
        end: i,
        text: sql.slice(start, i),
      });
      codeStart = i;
      continue;
    }

    // Dollar-quoted string literal ($$...$$ or $tag$...$tag$).
    // Do not start a dollar-quote immediately after an identifier character
    // (such as `reading$tag$` or `é$tag$`).
    if (ch === "$" && !isPrecededByIdentifierChar(sql, i)) {
      const tagMatch = DOLLAR_TAG_RE.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        flushCode(i);
        const start = i;
        i += tag.length;
        const closeIdx = sql.indexOf(tag, i);
        i = closeIdx >= 0 ? closeIdx + tag.length : n;
        spans.push({
          kind: "dollar-quoted",
          start,
          end: i,
          text: sql.slice(start, i),
        });
        codeStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushCode(n);
  return spans;
}

/**
 * Decode the inner content of a quoted SQL span emitted by {@link lexSql}.
 */
export function unquoteSqlSpan(span: SqlSpan): string {
  const { kind, text } = span;
  if (kind === "single-quoted") {
    const isEscape = (text.startsWith("E'") || text.startsWith("e'")) && text.length >= 2;
    const prefixLen = isEscape ? 2 : 1;
    const inner =
      text.endsWith("'") && text.length >= prefixLen + 1
        ? text.slice(prefixLen, -1)
        : text.slice(prefixLen);
    if (!isEscape) {
      return inner.replaceAll("''", "'");
    }
    let out = "";
    for (let idx = 0; idx < inner.length; idx += 1) {
      if (inner[idx] === "\\" && idx + 1 < inner.length) {
        const nextCh = inner[idx + 1];
        if (nextCh === "b") {
          out += "\b";
          idx += 1;
        } else if (nextCh === "f") {
          out += "\f";
          idx += 1;
        } else if (nextCh === "n") {
          out += "\n";
          idx += 1;
        } else if (nextCh === "r") {
          out += "\r";
          idx += 1;
        } else if (nextCh === "t") {
          out += "\t";
          idx += 1;
        } else if (nextCh === "x") {
          const hex = /^[0-9a-fA-F]{1,2}/.exec(inner.slice(idx + 2))?.[0];
          if (hex) {
            out += String.fromCodePoint(parseInt(hex, 16));
            idx += 1 + hex.length;
          } else {
            out += nextCh;
            idx += 1;
          }
        } else if (nextCh === "u") {
          const hex = /^[0-9a-fA-F]{4}/.exec(inner.slice(idx + 2))?.[0];
          if (hex) {
            out += String.fromCodePoint(parseInt(hex, 16));
            idx += 1 + hex.length;
          } else {
            out += nextCh;
            idx += 1;
          }
        } else if (nextCh === "U") {
          const hex = /^[0-9a-fA-F]{8}/.exec(inner.slice(idx + 2))?.[0];
          if (hex) {
            const cp = parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              out += String.fromCodePoint(cp);
              idx += 1 + hex.length;
            } else {
              out += nextCh;
              idx += 1;
            }
          } else {
            out += nextCh;
            idx += 1;
          }
        } else if (nextCh >= "0" && nextCh <= "7") {
          const oct = /^[0-7]{1,3}/.exec(inner.slice(idx + 1))![0];
          out += String.fromCodePoint(parseInt(oct, 8) & 0xff);
          idx += oct.length;
        } else {
          out += nextCh;
          idx += 1;
        }
      } else if (inner[idx] === "'" && inner[idx + 1] === "'") {
        out += "'";
        idx += 1;
      } else {
        out += inner[idx];
      }
    }
    return out;
  }
  if (kind === "double-quoted") {
    const inner = text.endsWith('"') && text.length >= 2 ? text.slice(1, -1) : text.slice(1);
    return inner.replaceAll('""', '"');
  }
  if (kind === "dollar-quoted") {
    const tagMatch = DOLLAR_TAG_RE.exec(text);
    if (!tagMatch) return text;
    const tag = tagMatch[0];
    if (text.length >= tag.length * 2 && text.endsWith(tag)) {
      return text.slice(tag.length, -tag.length);
    }
    return text.slice(tag.length);
  }
  return text;
}
