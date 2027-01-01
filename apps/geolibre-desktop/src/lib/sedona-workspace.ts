import { getLayerFeatureCount, materializeLayerGeoJson, type GeoLibreLayer } from "@geolibre/core";
import { fetchSqlStatus, runSedonaSql } from "@geolibre/processing";
import { tableFromIPC, type Table } from "apache-arrow";
import { arrowTableToJsonRows } from "./arrow-json-rows";
import { IS_MAS_BUILD } from "./build-flags";
import { loadCereusDb, type CereusInstance } from "./cereus-loader";
import { buildGeometryProjectionQuery } from "./pglite-sql";
import {
  assignTableNames,
  cleanStatement,
  containsMultipleStatements,
  GEOMETRY_JSON_COLUMN,
  normalizeRow,
  rowsToFeatureCollection,
  type SqlQueryResult,
  type SqlWorkspaceTable,
} from "./sql-workspace";

// Reserved alias wrapping the user's statement when geometry is detected; kept
// deliberately obscure so it does not collide with a user's own CTE/subquery.
const SQL_SUBQUERY_ALIAS = "__geolibre_sql_subquery";

// Cap the per-layer feature count registered into the in-browser engine so a
// very large layer cannot exhaust browser memory. Mirrors the sidecar's
// MAX_FEATURES (sedona_ops.py), which returns HTTP 413 for oversized layers.
const MAX_CEREUS_FEATURES = 50_000;

// Geometry column names recognised by the CereusDB engine when the Arrow schema
// carries no GeoArrow extension metadata (the heuristic fallback). The sidecar
// engine and `registerGeoJSON` both name the column `geometry`; `geom` is the
// alias used throughout the workspace's sample queries.
const GEOMETRY_COLUMN_NAMES = new Set([
  "geometry",
  "geom",
  "the_geom",
  "wkb_geometry",
  "geometry_wkb",
]);

/** Quote a SQL identifier for the DataFusion/Sedona dialect (double quotes). */
function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

// ---------------------------------------------------------------------------
// CereusDB (in-browser WASM) engine
// ---------------------------------------------------------------------------

// Memoized singleton: the large CereusDB WASM bundle loads only on first use.
let dbPromise: Promise<CereusInstance> | null = null;

function getDb(): Promise<CereusInstance> {
  if (!dbPromise) {
    dbPromise = loadCereusDb().catch((err) => {
      // Reset so a failed load (e.g. an aborted WASM fetch) can be retried.
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

// CereusDB executes on a single instance; chain whole register+run operations so
// concurrent dialog runs cannot interleave table resets. Mirrors the PGlite
// engine's exclusivity queue.
let queue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task, task);
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

// CereusDB's registerGeoJSON loads a FeatureCollection as a two-column table —
// `geometry` as WKT *text* and `properties` as a JSON *string* — not as parsed
// spatial/struct types. Each layer is therefore registered under a hidden source
// name and exposed through a view that parses the geometry with ST_GeomFromText
// so ST_* functions work; `properties` is carried through as JSON and flattened
// in JS (this CereusDB build implements no struct/JSON field access in SQL).
const VIEW_SOURCE_SUFFIX = "__geolibre_src";

// Column names CereusDB's registerGeoJSON produces.
const RAW_GEOMETRY_COLUMN = "geometry";
const PROPERTIES_COLUMN = "properties";

// Views created on the previous run, dropped before the next one so removed
// layers do not linger (a view is not removed by dropTable).
let registeredViews: string[] = [];

/**
 * Drop the previous run's views and source tables, then register each layer that
 * carries an in-memory GeoJSON FeatureCollection and expose it as a view with a
 * parsed geometry column, so user SQL can reference the current map data by layer
 * name. Rebuilding on each run keeps the tables in sync with edits.
 */
async function registerLayerTables(
  db: CereusInstance,
  layers: GeoLibreLayer[],
): Promise<SqlWorkspaceTable[]> {
  for (const view of registeredViews) {
    try {
      await db.sqlJSON(`DROP VIEW IF EXISTS ${quoteIdentifier(view)}`);
    } catch {
      // Best-effort cleanup; CREATE OR REPLACE below tolerates a leftover view.
    }
  }
  registeredViews = [];
  for (const name of db.tables()) {
    try {
      db.dropTable(name);
    } catch {
      // Best-effort cleanup; a table that cannot be dropped is harmless here.
    }
  }

  const registered: SqlWorkspaceTable[] = [];
  for (const { layer, tableName } of assignTableNames(layers)) {
    const featureCount = getLayerFeatureCount(layer);
    if (featureCount > MAX_CEREUS_FEATURES) {
      throw new Error(
        `Layer "${layer.name}" has ${featureCount} features, exceeding the ` +
          `${MAX_CEREUS_FEATURES}-feature limit for the in-browser Apache Sedona ` +
          `engine. Run the SedonaDB sidecar for larger layers.`,
      );
    }
    const geojson = materializeLayerGeoJson(layer);
    if (!geojson) continue;
    const sourceName = `${tableName}${VIEW_SOURCE_SUFFIX}`;
    db.registerGeoJSON(sourceName, geojson);
    const geom = quoteIdentifier(RAW_GEOMETRY_COLUMN);
    const props = quoteIdentifier(PROPERTIES_COLUMN);
    await db.sqlJSON(
      `CREATE OR REPLACE VIEW ${quoteIdentifier(tableName)} AS ` +
        `SELECT ST_GeomFromText(${geom}) AS ${geom}, ${props} ` +
        `FROM ${quoteIdentifier(sourceName)}`,
    );
    registeredViews.push(tableName);
    registered.push({ tableName, layerName: layer.name });
  }
  return registered;
}

/** Parse a single CereusDB `properties` cell into a plain attribute map. */
function parsePropertiesCell(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Leave non-JSON text out of the flattened columns.
    }
    return {};
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

/**
 * Expand `properties` columns holding GeoJSON-style attribute JSON (CereusDB
 * returns each as a JSON string) into top-level columns, so the results grid
 * and "Add as layer" match the DuckDB/PostGIS engines, including across JOINs
 * that produce `properties`, `properties_2`, etc. No-op when the result has no
 * properties columns. The hidden GeoJSON geometry column is preserved on each
 * row for {@link rowsToFeatureCollection}.
 */
function flattenProperties(
  rows: Record<string, unknown>[],
  columns: string[],
  propertiesColumns: ReadonlySet<string> = new Set([PROPERTIES_COLUMN]),
): { rows: Record<string, unknown>[]; columns: string[] } {
  const activePropsCols = columns.filter((column) => propertiesColumns.has(column));
  if (activePropsCols.length === 0) return { rows, columns };

  const nonPropsColumns = new Set(columns.filter((column) => !propertiesColumns.has(column)));
  const parsedPerCol = new Map<string, Record<string, unknown>[]>();
  const keyMappings = new Map<string, Array<{ sourceKey: string; outputKey: string }>>();
  const usedOutputKeys = new Set<string>([GEOMETRY_JSON_COLUMN, ...nonPropsColumns]);

  for (const propCol of activePropsCols) {
    const keyOrder: string[] = [];
    const seen = new Set<string>();
    const parsedRows = rows.map((row) => {
      const obj = parsePropertiesCell(row[propCol]);
      for (const key of Object.keys(obj)) {
        if (!seen.has(key)) {
          seen.add(key);
          keyOrder.push(key);
        }
      }
      return obj;
    });
    parsedPerCol.set(propCol, parsedRows);
    const mappings: Array<{ sourceKey: string; outputKey: string }> = [];
    for (const sourceKey of keyOrder) {
      // Preserve single-table behavior when a property collides with a non-properties
      // column (such as `geometry`), while deduplicating collisions across joined
      // properties columns with `_2`, `_3`, ... suffixes.
      if (nonPropsColumns.has(sourceKey)) continue;
      let outputKey = sourceKey;
      if (usedOutputKeys.has(outputKey)) {
        let suffix = 2;
        while (usedOutputKeys.has(`${sourceKey}_${suffix}`)) {
          suffix += 1;
        }
        outputKey = `${sourceKey}_${suffix}`;
      }
      usedOutputKeys.add(outputKey);
      mappings.push({ sourceKey, outputKey });
    }
    keyMappings.set(propCol, mappings);
  }

  const nextColumns: string[] = [];
  for (const column of columns) {
    if (propertiesColumns.has(column)) {
      for (const { outputKey } of keyMappings.get(column) ?? []) {
        if (!nextColumns.includes(outputKey)) nextColumns.push(outputKey);
      }
    } else if (!nextColumns.includes(column)) {
      nextColumns.push(column);
    }
  }

  const nextRows = rows.map((row, rowIndex) => {
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (!propertiesColumns.has(key)) rest[key] = value;
    }
    for (const propCol of activePropsCols) {
      const obj = parsedPerCol.get(propCol)?.[rowIndex] ?? {};
      for (const { sourceKey, outputKey } of keyMappings.get(propCol) ?? []) {
        if (!(outputKey in rest)) rest[outputKey] = obj[sourceKey] ?? null;
      }
    }
    return rest;
  });

  return { rows: nextRows, columns: nextColumns };
}

interface DescribedQuery {
  columnNames: string[];
  geometryColumnIndex: number;
  /** The statement's full result. */
  table: Table;
}

/**
 * Describe the user's statement to learn its result columns and find the
 * geometry column. The schema is read from the Arrow IPC of the statement
 * itself: CereusDB short-circuits a `LIMIT 0` probe to an empty stream with no
 * field schema, so it is run in full and the Arrow result returned for the
 * caller to read the rows from. The geometry column is detected from the
 * Arrow schema's GeoArrow extension metadata, falling back to a column-name
 * heuristic. Returns null when the statement cannot be described as a query
 * (e.g. DDL).
 */
async function describeQuery(
  db: CereusInstance,
  statement: string,
): Promise<DescribedQuery | null> {
  try {
    // Read the result schema from the Arrow IPC of the statement itself rather
    // than a `LIMIT 0` probe: CereusDB short-circuits `LIMIT 0` to an empty
    // stream with no field schema, which would lose every column name.
    const ipc = await db.sql(statement);
    const table = tableFromIPC(ipc);
    const fields = table.schema.fields;
    const columnNames = fields.map((field) => String(field.name));
    const byExtensionIndex = fields.findIndex((field) => {
      const ext = field.metadata?.get?.("ARROW:extension:name");
      return typeof ext === "string" && ext.toLowerCase().startsWith("geoarrow");
    });
    const geometryColumnIndex =
      byExtensionIndex >= 0
        ? byExtensionIndex
        : columnNames.findIndex((name) => GEOMETRY_COLUMN_NAMES.has(name.toLowerCase()));
    return {
      columnNames,
      geometryColumnIndex,
      table,
    };
  } catch {
    return null;
  }
}

/** Read the rows of an Arrow result, or null when they must come from `sqlJSON`. */
function readArrowRows(table: Table): Record<string, unknown>[] | null {
  try {
    return arrowTableToJsonRows(table);
  } catch (error) {
    // A cell Arrow cannot decode must not fail a query the engine can answer.
    console.warn("[GeoLibre] Could not read a Sedona result from Arrow", error);
    return null;
  }
}

/**
 * Run a single statement against the in-browser CereusDB engine with every
 * GeoJSON-backed layer registered as a table.
 *
 * When the result has a geometry column, geometry is rendered as WKT in the grid
 * rows and a GeoJSON FeatureCollection is built (via `ST_AsGeoJSON`) for the
 * add-as-layer and export paths. Coordinates are assumed/declared as WGS84
 * (EPSG:4326). The returned shape matches {@link SqlQueryResult} so the dialog
 * renders this engine identically to DuckDB and PostGIS.
 */
async function runCereusQuery(statement: string, layers: GeoLibreLayer[]): Promise<SqlQueryResult> {
  return runExclusive(async () => {
    const db = await getDb();
    await registerLayerTables(db, layers);

    const described = await describeQuery(db, statement);

    if (described && described.geometryColumnIndex >= 0) {
      // Pass each column through via positional subquery aliases so duplicate
      // JOIN column names never fail as ambiguous, render the geometry column as
      // WKT text for the grid, and append the hidden GeoJSON column.
      const projected = buildGeometryProjectionQuery(
        statement,
        described.columnNames,
        described.geometryColumnIndex,
        {
          subqueryAlias: SQL_SUBQUERY_ALIAS,
          hiddenGeometryColumn: GEOMETRY_JSON_COLUMN,
          disambiguateInnerSubquery: true,
        },
      );
      const queryRows = await db.sqlJSON(projected.sql);
      // Track every output alias that originated from a `properties` column so
      // JOINs flatten both sides symmetrically (not only the left-hand column).
      const propertiesColumns = new Set<string>();
      let outputIndex = 0;
      for (let index = 0; index < described.columnNames.length; index += 1) {
        const rawName = described.columnNames[index];
        if (index !== described.geometryColumnIndex && rawName === GEOMETRY_JSON_COLUMN) continue;
        if (rawName === PROPERTIES_COLUMN) {
          propertiesColumns.add(projected.columns[outputIndex]);
        }
        outputIndex += 1;
      }
      const { rows: flatRows, columns } = flattenProperties(
        queryRows,
        projected.columns,
        propertiesColumns,
      );
      const geojson = rowsToFeatureCollection(flatRows, projected.geometryColumn);
      const rows = flatRows.map((row) => normalizeRow(row, columns));
      return {
        columns,
        rows,
        rowCount: rows.length,
        geometryColumn: projected.geometryColumn,
        geojson,
      } satisfies SqlQueryResult;
    }

    // The statement already ran in full above. Run it again only when it could
    // not be described or its result has a type the Arrow reader does not cover.
    const queryRows =
      (described && readArrowRows(described.table)) ?? (await db.sqlJSON(statement));
    const baseColumns = described?.columnNames?.length
      ? described.columnNames
      : queryRows[0]
        ? Object.keys(queryRows[0])
        : [];
    const { rows: flatRows, columns } = flattenProperties(queryRows, baseColumns);
    const rows = flatRows.map((row) => normalizeRow(row, columns));
    return {
      columns,
      rows,
      rowCount: rows.length,
      geometryColumn: null,
      geojson: null,
    } satisfies SqlQueryResult;
  });
}

// ---------------------------------------------------------------------------
// SedonaDB (Python sidecar) engine
// ---------------------------------------------------------------------------

/** Run a statement via the SedonaDB sidecar and map it to {@link SqlQueryResult}. */
async function runSidecarQuery(
  statement: string,
  layers: GeoLibreLayer[],
): Promise<SqlQueryResult> {
  // Send the same sanitised table names the workspace shows the user, so SQL
  // written against the "Queryable layers" names resolves on the sidecar too.
  const payloadLayers = assignTableNames(layers).flatMap(({ layer, tableName }) => {
    const geojson = materializeLayerGeoJson(layer);
    return geojson ? [{ name: tableName, geojson }] : [];
  });
  const result = await runSedonaSql({ sql: statement, layers: payloadLayers });
  return {
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rows.length,
    geometryColumn: result.geometry_column ?? null,
    geojson: result.geojson ?? null,
  };
}

// ---------------------------------------------------------------------------
// Engine routing
// ---------------------------------------------------------------------------

// Cache the sidecar `/sql/status` probe so it is not re-fetched on every query.
// A short TTL keeps a per-query round-trip off the hot path while still picking
// up the sidecar coming up (or going down) within a few seconds.
const SIDECAR_PROBE_TTL_MS = 5_000;
let sidecarProbe: { at: number; available: boolean } | null = null;

/**
 * Probe the SedonaDB sidecar (cached for {@link SIDECAR_PROBE_TTL_MS}); treat any
 * connection failure as unavailable.
 */
async function sidecarSqlAvailable(): Promise<boolean> {
  // The Mac App Store build has no sidecar; skip the probe and let every
  // query run on the in-browser CereusDB engine.
  if (IS_MAS_BUILD) return false;
  const now = Date.now();
  if (sidecarProbe && now - sidecarProbe.at < SIDECAR_PROBE_TTL_MS) {
    return sidecarProbe.available;
  }
  let available = false;
  try {
    available = (await fetchSqlStatus()).available;
  } catch {
    available = false;
  }
  sidecarProbe = { at: now, available };
  return available;
}

/**
 * Run a single statement with the Apache Sedona engine.
 *
 * Both backends speak Sedona's spatial-SQL dialect. The SedonaDB sidecar is
 * preferred when it is reachable and the optional `sedona` extra is installed
 * (typically desktop, and better for larger/local data); otherwise the query
 * runs entirely in-browser on CereusDB (the WebAssembly build of SedonaDB) — the
 * default for the web build and when no sidecar is running. This mirrors the
 * Vector Tools dialog's engine fallback.
 *
 * @param sql The SQL statement to execute.
 * @param layers Current app layers exposed as queryable tables.
 * @returns Columns, rows, row count, geometry column name, and GeoJSON result.
 * @throws Whatever the active engine throws for invalid SQL (surfaced to the caller).
 */
export async function runSedonaQuery(
  sql: string,
  layers: GeoLibreLayer[],
): Promise<SqlQueryResult> {
  const cleaned = cleanStatement(sql);
  if (containsMultipleStatements(cleaned)) {
    throw new Error(
      "Only a single SQL statement is supported. Remove any intermediate semicolons.",
    );
  }
  if (await sidecarSqlAvailable()) {
    return runSidecarQuery(cleaned, layers);
  }
  return runCereusQuery(cleaned, layers);
}
