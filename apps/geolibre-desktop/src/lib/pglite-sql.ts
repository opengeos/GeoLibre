import type { Feature } from "geojson";

// Pure SQL-building helpers for the PGlite + PostGIS workspace. This module has
// no heavy/Vite-only imports (no DuckDB `?url` assets), so it can be unit-tested
// under `node --test` directly. The runtime engine lives in pglite-workspace.ts.

// Geometry column name created on every registered table. PostGIS geometry is
// kept separate from feature properties, so a `geom` collision is rare; when a
// property is already named `geom`, a non-colliding fallback is chosen.
const DEFAULT_GEOMETRY_COLUMN = "geom";

/** PostgreSQL NAMEDATALEN - 1 byte limit for identifiers in UTF-8. */
export const POSTGRES_MAX_IDENTIFIER_BYTES = 63;

const UTF8_ENCODER = new TextEncoder();

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting code points. */
function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (UTF8_ENCODER.encode(value).length <= maxBytes) return value;
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const chBytes = UTF8_ENCODER.encode(ch).length;
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/** Quote a Postgres identifier (double quotes, doubling embedded quotes). */
export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** Postgres column type chosen for a flattened GeoJSON property. */
export type PgColumnType = "double precision" | "boolean" | "jsonb" | "text";

/** A property flattened to a Postgres table column. */
export interface PgColumn {
  /** Property key, used verbatim as the column name. */
  name: string;
  /** Inferred Postgres column type. */
  type: PgColumnType;
}

/**
 * Choose a Postgres column type for a single property given every value it takes
 * across a layer's features. The rule favours the most specific type that fits
 * all non-null values: numeric -> double precision, boolean -> boolean, anything
 * containing an object/array -> jsonb, otherwise text. An all-null property
 * defaults to text.
 *
 * @param values Non-null/undefined values are considered; null/undefined skipped.
 * @returns The inferred Postgres column type.
 */
export function classifyColumnType(values: unknown[]): PgColumnType {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (present.length === 0) return "text";
  if (present.some((value) => typeof value === "object")) return "jsonb";
  if (present.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return "double precision";
  }
  if (present.every((value) => typeof value === "boolean")) return "boolean";
  return "text";
}

/**
 * Infer the flattened property columns for a layer's features. Keys are taken in
 * first-seen order across all features so the column order is stable, and each
 * key's type is inferred from every value it takes via {@link classifyColumnType}.
 *
 * @param features GeoJSON features whose `properties` are flattened to columns.
 * @returns The columns in stable order; never includes a geometry column.
 */
export function inferPropertyColumns(features: Feature[]): PgColumn[] {
  const order: string[] = [];
  const valuesByKey = new Map<string, unknown[]>();
  for (const feature of features) {
    const properties = feature.properties;
    if (!properties) continue;
    for (const [key, value] of Object.entries(properties)) {
      if (key.length === 0) continue;
      let bucket = valuesByKey.get(key);
      if (!bucket) {
        bucket = [];
        valuesByKey.set(key, bucket);
        order.push(key);
      }
      bucket.push(value);
    }
  }
  return order.map((name) => ({
    name,
    type: classifyColumnType(valuesByKey.get(name) ?? []),
  }));
}

/**
 * Pick a geometry column name that does not collide with any property column.
 * Prefers `geom`, then `geometry`, then `geom_2`, `geom_3`, ... so the generated
 * tables use a predictable, query-friendly name in the common (no-collision) case.
 *
 * @param propertyNames Names already used by flattened property columns.
 * @returns A geometry column name guaranteed not to be in `propertyNames`.
 */
export function pickGeometryColumnName(propertyNames: Iterable<string>): string {
  const used = new Set(propertyNames);
  if (!used.has(DEFAULT_GEOMETRY_COLUMN)) return DEFAULT_GEOMETRY_COLUMN;
  if (!used.has("geometry")) return "geometry";
  let suffix = 2;
  while (used.has(`${DEFAULT_GEOMETRY_COLUMN}_${suffix}`)) suffix += 1;
  return `${DEFAULT_GEOMETRY_COLUMN}_${suffix}`;
}

/**
 * Build the `CREATE TABLE` statement for a registered layer: one column per
 * inferred property plus a `geometry` column. Using unconstrained `geometry`
 * accepts both 2D and 3D/4D coordinates (while `buildInsertChunk` tags every
 * inserted geometry with SRID 4326 via `ST_SetSRID`).
 *
 * @param qualifiedTable Schema-qualified, already-quoted table name.
 * @param columns Inferred property columns.
 * @param geometryColumn Name of the geometry column to append.
 * @returns A single `CREATE TABLE` SQL statement.
 */
export function buildCreateTableStatement(
  qualifiedTable: string,
  columns: PgColumn[],
  geometryColumn: string,
): string {
  const validColumns = columns.filter((column) => column.name.length > 0);
  const columnDefs = validColumns.map((column) => `${quoteIdentifier(column.name)} ${column.type}`);
  columnDefs.push(`${quoteIdentifier(geometryColumn)} geometry`);
  return `CREATE TABLE ${qualifiedTable} (${columnDefs.join(", ")})`;
}

/** Coerce a property value into a bind parameter matching its column type. */
function toBindValue(value: unknown, type: PgColumnType): unknown {
  if (value === null || value === undefined) return null;
  if (type === "jsonb") return JSON.stringify(value);
  if (type === "text") {
    if (typeof value === "string") return value;
    return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
  // double precision / boolean values are already primitives PGlite serializes.
  return value;
}

/**
 * Build one batched, parameterized `INSERT` for a slice of features. Property
 * values bind as plain parameters; the geometry binds through
 * `ST_SetSRID(ST_GeomFromGeoJSON($n), 4326)` so each feature's GeoJSON geometry
 * becomes a 4326 PostGIS geometry (a null geometry yields a null cell).
 *
 * @param qualifiedTable Schema-qualified, already-quoted table name.
 * @param columns Inferred property columns, in insert order.
 * @param geometryColumn Name of the geometry column.
 * @param features Features to insert (one row each).
 * @returns The statement text and its ordered bind parameters.
 */
export function buildInsertChunk(
  qualifiedTable: string,
  columns: PgColumn[],
  geometryColumn: string,
  features: Feature[],
): { text: string; params: unknown[] } {
  const validColumns = columns.filter((column) => column.name.length > 0);
  const columnList = [
    ...validColumns.map((column) => quoteIdentifier(column.name)),
    quoteIdentifier(geometryColumn),
  ].join(", ");
  const params: unknown[] = [];
  const rows: string[] = [];
  for (const feature of features) {
    const placeholders: string[] = [];
    const properties = feature.properties ?? {};
    for (const column of validColumns) {
      params.push(toBindValue(properties[column.name], column.type));
      placeholders.push(`$${params.length}`);
    }
    params.push(feature.geometry ? JSON.stringify(feature.geometry) : null);
    placeholders.push(`ST_SetSRID(ST_GeomFromGeoJSON($${params.length}), 4326)`);
    rows.push(`(${placeholders.join(", ")})`);
  }
  return {
    text: `INSERT INTO ${qualifiedTable} (${columnList}) VALUES ${rows.join(", ")}`,
    params,
  };
}

/** Options controlling how {@link buildGeometryProjectionQuery} wraps a statement. */
export interface GeometryProjectionOptions {
  /** Alias for the subquery wrapping the user's statement. */
  subqueryAlias?: string;
  /** Reserved column name used to carry `ST_AsGeoJSON` output. */
  hiddenGeometryColumn: string;
  /**
   * Wrap duplicate-column statements in `SELECT * FROM (<stmt>) AS inner` before
   * applying positional column aliases `AS sub("c0", "c1", ...)`. Required for
   * DataFusion/Sedona, where `AS sub("c0", ...)` directly over a join with
   * duplicate column names fails with an ambiguous-field schema error.
   */
  disambiguateInnerSubquery?: boolean;
  /**
   * Maximum UTF-8 byte length for emitted output aliases (set to
   * {@link POSTGRES_MAX_IDENTIFIER_BYTES} for PostgreSQL so deduplicated
   * suffixes cannot be silently truncated back into a collision).
   */
  maxIdentifierBytes?: number;
}

/** Wrapped SQL query and deduplicated output metadata for a geometry result. */
export interface GeometryProjectionQuery {
  sql: string;
  /** Deduplicated output column names, excluding the hidden GeoJSON column. */
  columns: string[];
  /** Deduplicated output name of the primary geometry column. */
  geometryColumn: string;
}

/**
 * Wrap a user SQL statement so its primary geometry column is projected as WKT
 * text for the results grid alongside a hidden `ST_AsGeoJSON` column for layer
 * creation and export.
 *
 * Positional column aliases (`"c0"`, `"c1"`, ...) in the subquery header keep
 * JOIN queries with duplicate column names unambiguous in both PostgreSQL and
 * DataFusion, and duplicate display names receive `_2`, `_3`, ... suffixes so
 * result rows never overwrite earlier columns.
 */
export function buildGeometryProjectionQuery(
  statement: string,
  columnNames: readonly string[],
  geometryColumnIndex: number,
  options: GeometryProjectionOptions,
): GeometryProjectionQuery {
  const subqueryAlias = options.subqueryAlias ?? "__geolibre_sql_subquery";
  const sub = quoteIdentifier(subqueryAlias);
  const hiddenId = quoteIdentifier(options.hiddenGeometryColumn);
  const maxBytes = options.maxIdentifierBytes;
  const fitIdentifier = (value: string): string =>
    maxBytes !== undefined ? truncateUtf8Bytes(value, maxBytes) : value;
  const positionalAliases = columnNames.map((_, index) => quoteIdentifier(`c${index}`));
  const reserved = new Set<string>(
    columnNames
      .filter((name) => name.length > 0 && name !== options.hiddenGeometryColumn)
      .map(fitIdentifier),
  );
  const used = new Set<string>([options.hiddenGeometryColumn]);
  const columns: string[] = [];
  const projection: string[] = [];
  let geometryColumn = DEFAULT_GEOMETRY_COLUMN;

  for (let index = 0; index < columnNames.length; index += 1) {
    const rawName = columnNames[index];
    const isGeometry = index === geometryColumnIndex;
    if (!isGeometry && rawName === options.hiddenGeometryColumn) continue;

    const rawBase =
      rawName.length === 0 || rawName === options.hiddenGeometryColumn
        ? isGeometry
          ? DEFAULT_GEOMETRY_COLUMN
          : "col"
        : rawName;
    const base = fitIdentifier(rawBase);
    let displayName = base;
    if (used.has(displayName)) {
      let suffix = 2;
      for (;;) {
        const suffixText = `_${suffix}`;
        const prefix =
          maxBytes !== undefined
            ? truncateUtf8Bytes(base, Math.max(0, maxBytes - suffixText.length))
            : base;
        const candidate = `${prefix}${suffixText}`;
        if (!used.has(candidate) && !reserved.has(candidate)) {
          displayName = candidate;
          break;
        }
        suffix += 1;
      }
    }
    used.add(displayName);
    columns.push(displayName);
    if (isGeometry) geometryColumn = displayName;

    const posId = positionalAliases[index];
    const outId = quoteIdentifier(displayName);
    projection.push(
      isGeometry ? `ST_AsText(${sub}.${posId}) AS ${outId}` : `${sub}.${posId} AS ${outId}`,
    );
  }

  projection.push(`ST_AsGeoJSON(${sub}.${positionalAliases[geometryColumnIndex]}) AS ${hiddenId}`);
  const hasDuplicates = new Set(columnNames).size < columnNames.length;
  const fromSource =
    options.disambiguateInnerSubquery && hasDuplicates
      ? `(SELECT * FROM (${statement}) AS ${quoteIdentifier(`${subqueryAlias}_inner`)})`
      : `(${statement})`;
  const sql = `SELECT ${projection.join(", ")} FROM ${fromSource} AS ${sub}(${positionalAliases.join(", ")})`;
  return { sql, columns, geometryColumn };
}
