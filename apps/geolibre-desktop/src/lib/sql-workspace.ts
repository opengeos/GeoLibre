import { getLayerFieldNames, materializeLayerGeoJson, type GeoLibreLayer } from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import {
  DuckDBDataProtocol,
  type AsyncDuckDB,
  type AsyncDuckDBConnection,
} from "@duckdb/duckdb-wasm";
import {
  acquireSqlDatabase,
  ensureSpatialExtension,
  getSqlDatabase,
  isGeometryColumnType,
  quoteIdentifier,
  quoteSqlString,
  releaseSqlDatabase,
  resetSqlDatabase,
  rowsFromResult,
} from "./duckdb-vector-loader";
import {
  GDAL_AUTO_FID_COLUMN,
  caseInsensitiveKeyRenames,
  isAutoFidColumn,
  prepareGeoJsonForStRead,
} from "./duckdb-geometry";
import { collectQueryDataSources } from "./sql-data-sources";
import { maskSqlLiterals, resolveCloudUrls } from "./sql-cloud-urls";

// Moved to sql-cloud-urls.ts (no DuckDB import, so node tests can load them);
// re-exported so existing call sites keep one import path.
export { maskSqlLiterals, resolveCloudUrls, rewriteCloudUrls } from "./sql-cloud-urls";
import {
  assignTableNames,
  isLayerDataError,
  withRegistrationFailures,
  type SqlLayerRegistrationFailure,
  type SqlWorkspaceTable,
} from "./sql-table-names";

// Table naming lives in sql-table-names.ts (no DuckDB import) so the assistant
// can reuse it; re-exported here so existing call sites keep one import path.
export {
  assignTableNames,
  previewLayerTables,
  withRegistrationFailures,
  type SqlLayerRegistrationFailure,
  type SqlWorkspaceTable,
} from "./sql-table-names";

// Hidden column appended to the user's query so geometry can be returned as
// GeoJSON for the "Add as layer" / export paths without disturbing the columns
// the user sees in the results grid. This is a reserved name: a user column of
// the same name is filtered out of both the grid and the GeoJSON properties.
export const GEOMETRY_JSON_COLUMN = "__geolibre_sql_geometry_geojson";

// Reserved alias wrapping the user's statement when geometry is detected; kept
// deliberately obscure so it does not collide with a user's own CTE/subquery.
const SQL_SUBQUERY_ALIAS = "__geolibre_sql_subquery";

// Bare URLs and file paths after FROM/JOIN are auto-wrapped in a matching
// DuckDB table function so the convenient `SELECT * FROM https://…/x.parquet`
// form works (DuckDB itself rejects unquoted URLs/paths). Quoted sources,
// subqueries, and plain table names are left untouched.
const DATA_SOURCE_READERS: Array<{ extensions: string[]; reader: string }> = [
  { extensions: ["parquet", "geoparquet", "pq"], reader: "read_parquet" },
  { extensions: ["csv", "tsv", "txt"], reader: "read_csv_auto" },
  { extensions: ["json", "ndjson"], reader: "read_json_auto" },
  {
    extensions: ["geojson", "fgb", "shp", "gpkg", "kml", "gml"],
    reader: "ST_Read",
  },
];

const BARE_SOURCE_PATTERN =
  /\b(from|join)\s+((?:https?:\/\/|\/|\.\/|\.\.\/|~\/|[A-Za-z]:[\\/])[^\s,;()]+)/gi;

// HTTP(S) URLs that are arguments to a native DuckDB reader are registered as
// DuckDB file handles so the JS runtime streams them via range requests. The
// in-WASM httpfs path used by a bare `read_parquet('https://…')` fails with
// "stoi: no conversion" on many servers. ST_Read (GDAL/vsicurl) URLs are left
// bare so GDAL handles them. Matching only reader-call arguments (rather than
// any URL) means a URL inside an unrelated string literal is never rewritten.
const REMOTE_READER_ARG_PATTERN =
  /\b(read_parquet|parquet_scan|read_csv_auto|read_csv|read_json_auto|read_json|read_ndjson_auto|read_ndjson)\s*\(\s*'((?:https?|geolibre-s3):\/\/[^']+)'/gi;

// Broader guard for automatic/reactive queries (`allowExternalAccess: false`):
// tokenizes SQL outside comments and string literals so plain string constants
// like `SELECT 'from https://example.org'` are not false positives, while
// remote URIs passed to reader functions (`ST_Read`, `read_*`, `parquet_scan`,
// including array/nested arguments) or directly after `FROM`/`JOIN` are caught.
const REMOTE_URI_SCHEME_RE = /(?:https?|s3|gs|az|abfss?|hf|geolibre-s3):\/\/|\/vsicurl\//i;
const EXTERNAL_READER_FN_RE =
  /^(?:st_read[a-z0-9_]*|read_[a-z0-9_]+|parquet_[a-z0-9_]+|iceberg_[a-z0-9_]+|sniff_csv|glob)$/i;

type SqlScanToken =
  | { kind: "word"; value: string }
  | { kind: "string"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "other"; value: string };

function tokenizeSqlForExternalCheck(sql: string): SqlScanToken[] {
  const tokens: SqlScanToken[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = i + 1 < n ? i + 2 : n;
      continue;
    }
    if (ch === "'") {
      i += 1;
      let text = "";
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          text += "'";
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          break;
        } else {
          text += sql[i];
          i += 1;
        }
      }
      tokens.push({ kind: "string", value: text });
      continue;
    }
    if (ch === '"') {
      i += 1;
      let text = "";
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          text += '"';
          i += 2;
        } else if (sql[i] === '"') {
          i += 1;
          break;
        } else {
          text += sql[i];
          i += 1;
        }
      }
      tokens.push({ kind: "word", value: text });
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
      while (end < n && /[A-Za-z0-9_/:.?&=%+-]/.test(sql[end])) end += 1;
      tokens.push({ kind: "word", value: sql.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: "other", value: ch });
    i += 1;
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

/** @internal Exported for tests. */
export function statementHasExternalSource(sql: string): boolean {
  const tokens = tokenizeSqlForExternalCheck(sql);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind !== "word") continue;
    const lower = tok.value.toLowerCase();
    if (lower === "from" || lower === "join") {
      // Inspect every relation in the FROM/JOIN list (including comma-joined
      // relations like `FROM local_table, 'https://example.org/data.csv'`).
      let depth = 0;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const next = tokens[j];
        if (next.kind === "lparen") {
          depth += 1;
          continue;
        }
        if (next.kind === "rparen") {
          if (depth === 0) break;
          depth -= 1;
          continue;
        }
        if (depth > 0) continue;
        if (next.kind === "other" && next.value === ";") break;
        if (next.kind === "word" && FROM_LIST_END_KEYWORDS.has(next.value.toLowerCase())) break;
        if (
          (next.kind === "string" || next.kind === "word") &&
          REMOTE_URI_SCHEME_RE.test(next.value)
        ) {
          return true;
        }
      }
    }
    // Check the unqualified function name so schema-qualified calls like
    // `main.read_csv(...)` or `system.main.read_parquet(...)` are also caught.
    const fnName = tok.value.split(".").pop() ?? tok.value;
    if (EXTERNAL_READER_FN_RE.test(fnName) && tokens[i + 1]?.kind === "lparen") {
      let depth = 1;
      for (let j = i + 2; j < tokens.length && depth > 0; j += 1) {
        const inner = tokens[j];
        if (inner.kind === "lparen") depth += 1;
        else if (inner.kind === "rparen") depth -= 1;
        else if (
          (inner.kind === "string" || inner.kind === "word") &&
          REMOTE_URI_SCHEME_RE.test(inner.value)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

// Public sample dataset used both by the dialog's example queries and as the
// pre-spatial HTTP warm-up read. A pre-spatial remote read_parquet is what
// initialises the HTTP read path (see ensureSpatialExtension); when a query has
// no remote parquet of its own to warm up with (e.g. a local-only first query
// that would otherwise load spatial cold), this parquet is read instead — only
// its footer is fetched. Exported so the dialog shares the same single URL.
export const SAMPLE_DATASET_URL = "https://data.source.coop/giswqs/opengeos/countries.parquet";

/** Result of running a single SQL statement in the workspace. */
export interface SqlQueryResult {
  /** Column names in select order (the hidden geometry column is excluded). */
  columns: string[];
  /** Result rows keyed by column name; geometry is rendered as WKT text. */
  rows: Record<string, unknown>[];
  /** Total rows returned (equals `rows.length`). */
  rowCount: number;
  /** Name of the detected GEOMETRY column, or null when the result has none. */
  geometryColumn: string | null;
  /** Result as GeoJSON when a geometry column is present, otherwise null. */
  geojson: FeatureCollection | null;
  /**
   * The tables and table functions a geometry result reads from (see
   * {@link collectQueryDataSources}). An empty array means the query reads no
   * data at all, so its geometry comes from literal expressions in the SQL.
   * Null or absent when it was not determined: the result has no geometry, the
   * query could not be parsed, or the engine does not report it.
   */
  dataSources?: string[] | null;
}

/** A loaded layer's queryable table name and the columns its table exposes. */
export interface SqlWorkspaceTableColumns {
  /** SQL identifier the user references in queries. */
  tableName: string;
  /** Column names available on the table (attributes plus the `geom` geometry). */
  columns: string[];
}

// The geometry column the DuckDB and PGlite engines materialise for a registered
// GeoJSON layer. The Sedona engine names it `geometry` instead, so the caller
// passes the engine-appropriate name (see previewLayerColumns).
const DEFAULT_LAYER_GEOMETRY_COLUMN = "geom";
// Cap how many features are scanned for property keys so a huge layer cannot
// make the (synchronous) autocomplete walk the whole collection.
const COLUMN_SCAN_FEATURE_LIMIT = 50;

/**
 * Compute, without touching DuckDB, the columns each layer table will expose so
 * the editor can autocomplete column names. Attribute columns come from the
 * union of feature property keys (scanning a bounded number of features); the
 * registered geometry column is appended.
 *
 * The result is a heuristic, not an exhaustive schema: only the first
 * {@link COLUMN_SCAN_FEATURE_LIMIT} features are scanned, so a property that
 * appears only in later features of a sparse layer may be omitted from the
 * completions (the query itself still works).
 *
 * @param layers Current app layers; those without `geojson` are skipped.
 * @param geometryColumn The geometry column name the active engine registers
 *   (`geom` for DuckDB/PGlite, `geometry` for Sedona). Defaults to `geom`.
 * @param renameCaseDuplicates Whether the engine renames property names that
 *   repeat another ignoring case (`name` next to `NAME` becomes `name_1`), as
 *   DuckDB registration does. Defaults to true; PGlite keeps them distinct.
 *   The renames come from the scanned features only, so a clashing casing that
 *   first appears past the scan limit can make a completion name differ from
 *   the registered one; the query itself is unaffected.
 * @returns Table name and its column names, in the same naming as registration.
 */
export function previewLayerColumns(
  layers: readonly Pick<GeoLibreLayer, "id" | "name" | "geojson">[],
  geometryColumn: string = DEFAULT_LAYER_GEOMETRY_COLUMN,
  renameCaseDuplicates = true,
): SqlWorkspaceTableColumns[] {
  return assignTableNames(layers).map(({ layer, tableName }) => {
    const seen = new Set<string>();
    // Lowercased keys so the geometry column is not offered twice when a
    // property already provides it under different casing (e.g. "GEOM").
    const seenLower = new Set<string>();
    const columns: string[] = [];
    const features = layer.geojson?.features;
    if (features) {
      for (const feature of features.slice(0, COLUMN_SCAN_FEATURE_LIMIT)) {
        const properties = feature.properties;
        if (!properties) continue;
        for (const key of Object.keys(properties)) {
          // Skip GDAL's synthetic FID: it is dropped from registered layers, so
          // offering it as a completion would only mislead.
          if (isAutoFidColumn(key) || seen.has(key)) continue;
          seen.add(key);
          seenLower.add(key.toLowerCase());
          columns.push(key);
        }
      }
    } else {
      for (const key of getLayerFieldNames(layer, COLUMN_SCAN_FEATURE_LIMIT)) {
        if (isAutoFidColumn(key) || seen.has(key)) continue;
        seen.add(key);
        seenLower.add(key.toLowerCase());
        columns.push(key);
      }
    }
    if (!seenLower.has(geometryColumn.toLowerCase())) {
      columns.push(geometryColumn);
    }
    if (!renameCaseDuplicates) return { tableName, columns };
    const renames = caseInsensitiveKeyRenames(columns);
    return { tableName, columns: columns.map((column) => renames.get(column) ?? column) };
  });
}

/**
 * Register every loaded layer that carries an in-memory GeoJSON FeatureCollection
 * as a DuckDB table, so user SQL can query the current map data by layer name.
 *
 * Tables are created TEMPORARY so they are scoped to the caller's connection and
 * dropped when it closes. Each query therefore starts from a clean set built
 * from the current layers, which keeps the tables in sync with edits and avoids
 * leaking tables for layers that were since removed.
 *
 * The registered GeoJSON file names are namespaced with `filePrefix` so that
 * concurrent `runSqlQuery` calls against the shared database instance cannot
 * overwrite or drop each other's files while a query is still reading them.
 *
 * @param db Shared DuckDB-WASM database instance.
 * @param connection Open connection used to create the tables.
 * @param layers Current app layers; those without `geojson` are skipped.
 * @param filePrefix Per-run prefix applied to every registered VFS file name.
 * @param registeredFiles Optional accumulator; each created file name is pushed
 *   as it is registered so the caller can clean up even if a later layer throws.
 * @param failures Optional accumulator for layers DuckDB could not load. A
 *   layer that fails is skipped rather than failing every query, so one bad
 *   layer cannot break queries that never touch it (issue #3514).
 * @returns The registered tables in registration order.
 */
export async function registerLayerTables(
  db: AsyncDuckDB,
  connection: AsyncDuckDBConnection,
  layers: GeoLibreLayer[],
  filePrefix: string,
  registeredFiles?: string[],
  failures?: SqlLayerRegistrationFailure[],
): Promise<SqlWorkspaceTable[]> {
  const registered: SqlWorkspaceTable[] = [];

  for (const { layer, tableName } of assignTableNames(layers)) {
    const geojson = materializeLayerGeoJson(layer);
    if (!geojson) continue;
    const fileName = `${filePrefix}__${tableName}.geojson`;
    // Drop GDAL's reserved OGC_FID and rename case-only duplicate property
    // names (DuckDB columns are case-insensitive), either of which would make
    // ST_Read fail with a duplicate-column binder error (issues #499, #3514).
    await db.registerFileText(fileName, JSON.stringify(prepareGeoJsonForStRead(geojson)));
    // Track immediately after registration so a failure in the CREATE TABLE
    // below still leaves this file in the cleanup list.
    registeredFiles?.push(fileName);
    try {
      await connection.query(
        `CREATE OR REPLACE TEMP TABLE ${quoteIdentifier(tableName)} AS ` +
          `SELECT * FROM ST_Read(${quoteSqlString(fileName)})`,
      );
    } catch (error) {
      // Skip only errors about this layer's data; anything else (out of
      // memory, a poisoned instance, an interrupt) must still fail the query.
      if (!failures || !isLayerDataError(error)) throw error;
      failures.push({
        tableName,
        layerName: layer.name,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    registered.push({ tableName, layerName: layer.name });
  }

  return registered;
}

/** Read the column names from a DuckDB-WASM Arrow result, even when empty. */
function columnNamesFromResult(result: {
  schema?: { fields?: ReadonlyArray<{ name: string }> };
}): string[] {
  return result.schema?.fields?.map((field) => field.name) ?? [];
}

/**
 * Normalise a DuckDB cell value into something JSON/CSV friendly. Recurses into
 * arrays (LIST) and objects (STRUCT) so nested bigint/Date values are coerced,
 * matching the loader's `normalizePropertyValue`; otherwise a nested bigint
 * would make `JSON.stringify` throw during CSV/GeoJSON export.
 */
export function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return `[binary ${value.length} bytes]`;
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, normalizeValue(item)]),
    );
  }
  return value;
}

export function normalizeRow(
  row: Record<string, unknown>,
  columns: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const column of columns) {
    out[column] = normalizeValue(row[column]);
  }
  return out;
}

interface DescribedQuery {
  /** Column names the query returns, in select order. */
  columnNames: string[];
  /** Name of the first GEOMETRY-typed column, or null when there is none. */
  geometryColumn: string | null;
}

/**
 * Ask DuckDB which tables and table functions a statement reads (see
 * {@link collectQueryDataSources}). Returns null when the statement cannot be
 * serialized, so a parser gap is reported as "unknown", never as "no data".
 */
async function queryDataSources(
  connection: AsyncDuckDBConnection,
  statement: string,
): Promise<string[] | null> {
  try {
    const [row] = rowsFromResult(
      await connection.query(`SELECT json_serialize_sql(${quoteSqlString(statement)}) AS ast`),
    );
    if (typeof row?.ast !== "string") return null;
    const ast = JSON.parse(row.ast) as { error?: unknown };
    if (ast.error !== false) return null;
    return collectQueryDataSources(ast);
  } catch {
    return null;
  }
}

/**
 * Describe the user's query to learn its columns and detect a GEOMETRY column.
 *
 * The statement is wrapped in a `SELECT * FROM (...)` subquery so the probe also
 * works for CTE (`WITH`) and set-operation (`UNION`) queries, which a bare
 * `DESCRIBE <statement>` rejects. Because DDL/DML cannot appear inside a FROM
 * subquery, this also avoids ever executing a mutating statement (e.g. a
 * `DELETE ... RETURNING`) during description: such statements simply throw here
 * and fall through to being run once, normally. Returns null when the statement
 * cannot be described as a query result.
 */
async function describeQuery(
  connection: AsyncDuckDBConnection,
  statement: string,
): Promise<DescribedQuery | null> {
  try {
    const described = rowsFromResult(
      await connection.query(
        `DESCRIBE SELECT * FROM (${statement}) AS ` +
          `${quoteIdentifier(SQL_SUBQUERY_ALIAS)} LIMIT 0`,
      ),
    );
    const columnNames = described
      .map((row) => row.column_name)
      .filter((name): name is string => typeof name === "string");
    const geometryColumn = described.find((row) =>
      isGeometryColumnType(row.column_type),
    )?.column_name;
    return {
      columnNames,
      geometryColumn: typeof geometryColumn === "string" ? geometryColumn : null,
    };
  } catch {
    return null;
  }
}

/**
 * Trim the statement and strip a single trailing semicolon and any trailing
 * comment, so it can be safely wrapped in `... FROM (<statement>) AS …` for
 * geometry detection. Operates via {@link maskSqlLiterals} so a semicolon or
 * comment inside a literal is never mistaken for the terminator.
 */
export function cleanStatement(sql: string): string {
  const src = sql.trim();
  // Blank comments only (keep string literals): trimming the mask then drops a
  // trailing comment without mistaking a trailing string literal — e.g. the
  // `'a;b'` in `SELECT 'a;b'` — for trailing whitespace.
  const masked = maskSqlLiterals(src, false);
  let end = masked.replace(/\s+$/, "").length;
  if (end > 0 && masked[end - 1] === ";") end -= 1;
  return src.slice(0, end).trimEnd();
}

/**
 * Detect whether `sql` contains more than one statement (an interior semicolon
 * outside of string literals, quoted identifiers, comments, and dollar-quotes).
 * DuckDB-WASM silently runs every statement but only returns the last result,
 * so the caller rejects multi-statement input instead of discarding earlier
 * results. Expects a statement already cleaned of its trailing semicolon.
 */
export function containsMultipleStatements(sql: string): boolean {
  const masked = maskSqlLiterals(sql);
  const semicolon = masked.indexOf(";");
  // A semicolon is only a statement separator when real content follows it;
  // trailing comments/whitespace have already been blanked by the mask.
  return semicolon !== -1 && masked.slice(semicolon + 1).trim().length > 0;
}

/** Pick the DuckDB table function for a data source extension, if recognised. */
function readerForExtension(extension: string): string | null {
  return DATA_SOURCE_READERS.find((entry) => entry.extensions.includes(extension))?.reader ?? null;
}

/**
 * Rewrite a bare URL or file path after FROM/JOIN into the matching DuckDB
 * reader (`read_parquet`, `read_csv_auto`, `read_json_auto`, or `ST_Read`) by
 * file extension, so `SELECT * FROM https://host/data.parquet` works. Sources
 * with an unrecognised extension, and anything already quoted or wrapped in a
 * function call, are left unchanged.
 */
function rewriteBareSources(sql: string): string {
  // Match against the masked SQL so a `FROM`/`JOIN` that appears inside a string
  // literal or comment is never rewritten; the match indices are valid against
  // the original string, and the matched source text is code (never masked).
  const masked = maskSqlLiterals(sql);
  let result = "";
  let lastIndex = 0;
  for (const match of masked.matchAll(BARE_SOURCE_PATTERN)) {
    const index = match.index ?? 0;
    const whole = sql.slice(index, index + match[0].length);
    const keyword = match[1];
    const source = match[2];
    const path = source.split(/[?#]/)[0];
    const dot = path.lastIndexOf(".");
    const extension = dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
    const reader = readerForExtension(extension);
    result += sql.slice(lastIndex, index);
    result += reader ? `${keyword} ${reader}(${quoteSqlString(source)})` : whole;
    lastIndex = index + match[0].length;
  }
  result += sql.slice(lastIndex);
  return result;
}

/** Derive a stable, VFS-safe handle name from a URL, keeping its extension. */
function remoteHandleName(filePrefix: string, index: number, url: string): string {
  const path = url.split(/[?#]/)[0];
  const base = path.slice(path.lastIndexOf("/") + 1).replace(/[^\w.-]/g, "_");
  return `${filePrefix}__remote_${index}_${base || "source"}`;
}

/**
 * Register each HTTP(S) URL that feeds a native DuckDB reader as a file handle
 * and rewrite the statement to reference the handle. DuckDB-WASM then reads the
 * remote file through the JS runtime's HTTP range reader (streaming only the
 * byte ranges the query needs, so large files work) instead of the in-WASM
 * httpfs path, which fails with "stoi: no conversion" against many servers.
 *
 * @returns The statement with registered URLs replaced by their handle names.
 */
async function registerRemoteSources(
  db: AsyncDuckDB,
  filePrefix: string,
  statement: string,
  registeredFiles: string[],
  validateRemoteUrl?: (url: string) => void,
): Promise<{ statement: string; readerCalls: string[] }> {
  const matches = matchRemoteReaderCalls(statement);

  // Collect each distinct URL that is a native reader's argument, keeping the
  // first reader function it appears with (used to warm up the HTTP path).
  const readerByUrl = new Map<string, string>();
  for (const match of matches) {
    const url = match[2];
    if (validateRemoteUrl) validateRemoteUrl(url);
    if (!readerByUrl.has(url)) readerByUrl.set(url, match[1].toLowerCase());
  }
  if (readerByUrl.size === 0) return { statement, readerCalls: [] };

  const handleByUrl = new Map<string, string>();
  const readerCalls: string[] = [];
  let index = 0;
  for (const [url, reader] of readerByUrl) {
    const handle = remoteHandleName(filePrefix, index, url);
    index += 1;
    // directIO = true forces range-based reads so the whole file is never
    // buffered locally.
    await db.registerFileURL(handle, url, DuckDBDataProtocol.HTTP, true);
    registeredFiles.push(handle);
    handleByUrl.set(url, handle);
    readerCalls.push(`${reader}(${quoteSqlString(handle)})`);
  }

  // Rebuild the statement replacing only the matched (code) reader-call
  // arguments via their indices. The pattern matches up to the URL's closing
  // quote but not the call's closing paren, so the replacement must not add one:
  // the original `)` and any trailing arguments stay in place.
  let rewritten = "";
  let lastIndex = 0;
  for (const match of matches) {
    const matchIndex = match.index ?? 0;
    const handle = handleByUrl.get(match[2]);
    rewritten += statement.slice(lastIndex, matchIndex);
    rewritten += handle ? `${match[1]}(${quoteSqlString(handle)}` : match[0];
    lastIndex = matchIndex + match[0].length;
  }
  rewritten += statement.slice(lastIndex);
  return { statement: rewritten, readerCalls };
}

export function rowsToFeatureCollection(
  rows: Record<string, unknown>[],
  geometryColumn: string,
): FeatureCollection {
  const features = rows.map((row) => {
    const rawGeometry = row[GEOMETRY_JSON_COLUMN];
    // Parse defensively: a single malformed geometry string should drop that
    // one feature's geometry, not abort the whole result set.
    let geometry: Geometry | null = null;
    if (typeof rawGeometry === "string") {
      try {
        geometry = JSON.parse(rawGeometry) as Geometry;
      } catch {
        geometry = null;
      }
    }
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === GEOMETRY_JSON_COLUMN || key === geometryColumn) continue;
      // Drop GDAL's synthetic FID so a SQL-result layer never carries the
      // OGC_FID artefact into its attributes/exports — and so re-reading it
      // can't trigger the duplicate-column Binder Error (issue #499).
      // stripAutoFidColumn remains the belt-and-braces guard at registration
      // time for layers that arrive via other paths (drag-drop, project
      // restore, plugins) and already carry OGC_FID.
      if (key === GDAL_AUTO_FID_COLUMN) continue;
      if (value instanceof Uint8Array) continue;
      properties[key] = normalizeValue(value);
    }
    return {
      type: "Feature",
      geometry,
      properties,
    } satisfies Feature<Geometry | null>;
  });

  // GeoJSON Features may legally have a null geometry; the app's layer model
  // treats them as a regular FeatureCollection and the map ignores nulls.
  return { type: "FeatureCollection", features } as FeatureCollection;
}

/**
 * Run a single SQL statement against the shared DuckDB instance with the spatial
 * extension loaded and all GeoJSON-backed layers registered as tables.
 *
 * When the result has a GEOMETRY column, geometry is rendered as WKT in the grid
 * rows and a GeoJSON FeatureCollection is built for the add-as-layer and export
 * paths. Coordinates are assumed to be WGS84 (EPSG:4326); reprojection is not
 * applied here.
 *
 * @param sql The SQL statement to execute.
 * @param layers Current app layers exposed as queryable tables.
 * @returns Columns, rows, row count, geometry column name, and GeoJSON result.
 * @throws Whatever DuckDB throws for invalid SQL (surfaced to the caller).
 */
export interface RunSqlQueryOptions {
  /**
   * When false (automatic reactive derivations and unattended scheduled SQL
   * refreshes), skip cloud-URL resolution and bare file-path rewriting so
   * queries cannot be rewritten into external file or network readers.
   */
  allowExternalAccess?: boolean;
  /**
   * Optional validator invoked on every remote URL referenced by the SQL
   * statement (used by the AI assistant `run_sql` tool to enforce public-HTTP
   * SSRF checks).
   */
  validateRemoteUrl?: (url: string) => void;
}

export async function runSqlQuery(
  sql: string,
  layers: GeoLibreLayer[],
  signal?: AbortSignal,
  options?: RunSqlQueryOptions,
): Promise<SqlQueryResult> {
  if (signal?.aborted) {
    throw new DOMException("Query aborted", "AbortError");
  }
  // Strip a trailing semicolon and any trailing comment (literal-aware) so the
  // statement can be wrapped in the geometry-detection subquery `... FROM
  // (<sql>) AS ...` without the terminator or a line comment breaking it.
  const cleaned = cleanStatement(sql);
  if (containsMultipleStatements(cleaned)) {
    throw new Error(
      "Only a single SQL statement is supported. Remove any intermediate semicolons.",
    );
  }
  const allowExternalAccess = options?.allowExternalAccess ?? true;
  let rewritten = cleaned;
  let hasRemoteReader = false;
  if (allowExternalAccess) {
    // Translate cloud object-store URLs (s3://, gs://, az://) to their public
    // HTTPS equivalents so they flow through the HTTP range reader pipeline.
    const withCloudUrls = await resolveCloudUrls(cleaned);
    if (signal?.aborted) {
      throw new DOMException("Query aborted", "AbortError");
    }
    // Wrap bare URLs/paths after FROM/JOIN in the matching reader so the
    // convenient `SELECT * FROM https://…/x.parquet` form runs.
    rewritten = rewriteBareSources(withCloudUrls);

    // Only a query that actually reads a remote source can hit the poisoned-
    // instance path, so gate the recovery on a real remote reader call (not an
    // http URL that merely appears in a string literal or WHERE clause).
    hasRemoteReader = statementHasRemoteReader(rewritten);
  } else if (statementHasExternalSource(rewritten)) {
    throw new Error(
      "External URL access is disabled for automatic SQL queries; run the query manually in the SQL Workspace to read remote sources.",
    );
  }

  // Run one attempt, ref-counting the instance so a poison recovery can defer
  // terminating it until no query is still using it.
  const attempt = async (db: AsyncDuckDB): Promise<SqlQueryResult> => {
    if (signal?.aborted) {
      throw new DOMException("Query aborted", "AbortError");
    }
    acquireSqlDatabase(db);
    try {
      return await runSqlStatementOnce(
        rewritten,
        layers,
        db,
        allowExternalAccess,
        options?.validateRemoteUrl,
      );
    } finally {
      await releaseSqlDatabase(db);
    }
  };

  const db = await getSqlDatabase();
  if (signal?.aborted) {
    throw new DOMException("Query aborted", "AbortError");
  }
  try {
    return await attempt(db);
  } catch (error) {
    // Recover from a poisoned WASM instance: duckdb-wasm 1.33.1-dev45 breaks
    // remote read_parquet with "stoi: no conversion" on an instance that ran
    // LOAD spatial before its first successful remote read (e.g. after an
    // earlier query's warm-up failed). That state cannot be undone in place, so
    // rebuild the SQL Workspace's dedicated instance — which re-runs the
    // pre-spatial warm-up — and retry once. `attempt` has already released `db`,
    // so resetSqlDatabase tears it down now unless another query is still on it.
    if (hasRemoteReader && isStoiConversionError(error)) {
      await resetSqlDatabase(db);
      return await attempt(await getSqlDatabase());
    }
    throw error;
  }
}

/** True when an error is the duckdb-wasm poisoned-instance "stoi" symptom. */
function isStoiConversionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /stoi:\s*no conversion/i.test(message);
}

/**
 * The native reader calls with an http(s) URL argument in a statement, ignoring
 * any that appear inside a string literal or comment. Matches against the masked
 * SQL (a match whose start is blanked in the mask is not real code); the match
 * indices are valid against the original string, and the reader keyword and URL
 * the pattern captures are code (never masked).
 */
function matchRemoteReaderCalls(statement: string): RegExpMatchArray[] {
  const masked = maskSqlLiterals(statement);
  return [...statement.matchAll(REMOTE_READER_ARG_PATTERN)].filter(
    (match) => masked[match.index ?? 0] !== " ",
  );
}

/**
 * True when the statement contains a real remote-reader call (a native reader
 * with an http(s) URL argument), ignoring URLs inside string literals.
 */
function statementHasRemoteReader(statement: string): boolean {
  return matchRemoteReaderCalls(statement).length > 0;
}

/**
 * Runs one attempt of a prepared SQL statement against a DuckDB instance. Split
 * out of {@link runSqlQuery} so it can be retried against a freshly rebuilt
 * instance when the current one's remote read path is poisoned.
 */
async function runSqlStatementOnce(
  rewritten: string,
  layers: GeoLibreLayer[],
  db: AsyncDuckDB,
  allowExternalAccess = true,
  validateRemoteUrl?: (url: string) => void,
): Promise<SqlQueryResult> {
  const connection = await db.connect();
  // Per-run prefix so concurrent queries on the shared database do not register
  // or drop one another's VFS files. Populated by registerLayerTables and
  // registerRemoteSources as they create handles so cleanup matches exactly
  // what was registered.
  const filePrefix = `__geolibre_sql_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const registeredFiles: string[] = [];

  try {
    let statement = rewritten;
    let readerCalls: string[] = [];
    if (allowExternalAccess) {
      // Register remote URLs as DuckDB file handles so they stream over HTTP
      // range requests instead of the unreliable in-WASM httpfs path. Done before
      // loading spatial so the handles can warm up the HTTP read path first.
      const remote = await registerRemoteSources(
        db,
        filePrefix,
        rewritten,
        registeredFiles,
        validateRemoteUrl,
      );
      statement = remote.statement;
      readerCalls = remote.readerCalls;
    }
    // Load spatial, warming up the HTTP read path first when external access is
    // permitted: duckdb-wasm breaks remote read_parquet if spatial is loaded
    // before the first remote read.
    const warmups = allowExternalAccess ? [...readerCalls] : [];
    if (
      allowExternalAccess &&
      !warmups.some((call) => call.startsWith("read_parquet") || call.startsWith("parquet_scan"))
    ) {
      warmups.push(`read_parquet(${quoteSqlString(SAMPLE_DATASET_URL)})`);
    }
    await ensureSpatialExtension(db, connection, async () => {
      for (const readerCall of warmups) {
        await connection.query(`SELECT 1 FROM ${readerCall} LIMIT 0`);
      }
    });
    const failures: SqlLayerRegistrationFailure[] = [];
    await registerLayerTables(db, connection, layers, filePrefix, registeredFiles, failures);
    // A layer that could not be registered is reported only when the query
    // fails, since a query that never names it should run normally.
    try {
      const described = await describeQuery(connection, statement);
      const geometryColumn = described?.geometryColumn ?? null;

      if (geometryColumn) {
        const geomId = quoteIdentifier(geometryColumn);
        const hiddenId = quoteIdentifier(GEOMETRY_JSON_COLUMN);
        // Drop a user column that already uses the reserved hidden name from the
        // wildcard so appending our own alias cannot raise a duplicate-column
        // error. EXCLUDE only when present, since DuckDB rejects EXCLUDE of a
        // missing column.
        const excludeClause = described?.columnNames.includes(GEOMETRY_JSON_COLUMN)
          ? ` EXCLUDE (${hiddenId})`
          : "";
        const result = await connection.query(
          `SELECT *${excludeClause} REPLACE (ST_AsText(${geomId}) AS ${geomId}), ` +
            `ST_AsGeoJSON(${geomId}) AS ${hiddenId} ` +
            `FROM (${statement}) AS ${quoteIdentifier(SQL_SUBQUERY_ALIAS)}`,
        );
        const allColumns = columnNamesFromResult(result);
        const columns = allColumns.filter((column) => column !== GEOMETRY_JSON_COLUMN);
        const rawRows = rowsFromResult(result);
        const geojson = rowsToFeatureCollection(rawRows, geometryColumn);
        const rows = rawRows.map((row) => normalizeRow(row, columns));
        return {
          columns,
          rows,
          rowCount: rows.length,
          geometryColumn,
          geojson,
          dataSources: await queryDataSources(connection, statement),
        };
      }

      const result = await connection.query(statement);
      const columns = columnNamesFromResult(result);
      const rows = rowsFromResult(result).map((row) => normalizeRow(row, columns));
      return {
        columns,
        rows,
        rowCount: rows.length,
        geometryColumn: null,
        geojson: null,
      };
    } catch (error) {
      throw withRegistrationFailures(error, failures);
    }
  } finally {
    await connection.close();
    // The table data is materialised by CREATE TABLE, so the registered GeoJSON
    // files are no longer needed; drop them to free DuckDB's in-memory VFS.
    if (registeredFiles.length > 0) {
      try {
        await db.dropFiles(registeredFiles);
      } catch {
        // Files may already be gone; cleanup is best-effort.
      }
    }
  }
}

/** Serialise result rows to CSV text, quoting per RFC 4180. */
export function resultToCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const escape = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [columns.map(escape).join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => escape(row[column])).join(","));
  }
  // RFC 4180 specifies CRLF line endings for the broadest spreadsheet support.
  return lines.join("\r\n");
}
