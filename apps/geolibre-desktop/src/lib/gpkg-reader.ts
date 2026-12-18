import type { Feature, FeatureCollection, Geometry } from "geojson";
import type { Database, SqlJsStatic } from "sql.js";
import { decodeWkb } from "./geometry-wkb";
import { loadSqlJs, looksLikeSqlite, quoteIdentifier, tableExists } from "./gpkg-ogr-contents";

/**
 * Read GeoPackages with sql.js (SQLite/WASM) instead of DuckDB's `ST_Read`.
 *
 * GDAL's GeoPackage driver fills Arrow result batches on a background thread
 * once a layer is more than a few features long. The single-threaded DuckDB-WASM
 * `eh` bundle the app loads has no pthread support, so that read aborts with
 * "thread constructor failed: Resource temporarily unavailable" — many valid
 * GeoPackages never render, while tiny ones happen to slip under the threshold.
 * Repairing `gpkg_ogr_contents` (see `gpkg-ogr-contents.ts`) fixes the related
 * feature-count crash but not this one, and no DuckDB-reachable GDAL config
 * disables the threading. Reading the SQLite tables directly sidesteps GDAL
 * entirely: sql.js is already bundled for the count repair, GeoPackage geometry
 * blobs are a thin "GP" header over standard WKB, and {@link decodeWkb} turns
 * that WKB into GeoJSON. See GitHub issue #393.
 */

/** A selected feature layer plus the metadata needed to read its rows. */
interface GeoPackageLayer {
  table: string;
  geometryColumn: string;
  srsId: number | null;
  /** The INTEGER PRIMARY KEY column, excluded from feature properties. */
  idColumn: string | null;
}

export interface GeoPackageReadResult {
  featureCollection: FeatureCollection<Geometry | null>;
  /**
   * The EPSG code the geometries are stored in, or null when they are already
   * WGS84 lon/lat (or the CRS is undefined). The caller reprojects when set.
   */
  epsgCode: number | null;
}

// Envelope byte sizes by GeoPackage envelope indicator: 0=none, 1=XY, 2=XYZ,
// 3=XYM, 4=XYZM. Indicators 5-7 are reserved/invalid (OGC 12-128r18, Table 1).
const ENVELOPE_BYTES = [0, 32, 48, 48, 64];

/**
 * Strip the GeoPackage geometry-blob header, returning the standard WKB inside.
 *
 * The header is the "GP" magic, a version byte, a flags byte, a 4-byte srs_id,
 * and an optional envelope whose size is encoded in flag bits 1-3. A blob that
 * is already bare WKB (first byte a 0x00/0x01 byte-order marker) is returned
 * unchanged so non-conformant producers still read. A blob that claims the "GP"
 * magic but is truncated or carries a reserved envelope indicator throws, so a
 * malformed geometry surfaces as an explicit error instead of decoding from the
 * wrong offset into a silently wrong (or null) geometry.
 */
export function stripGeoPackageHeader(blob: Uint8Array): Uint8Array {
  // 'G','P' magic identifies a GeoPackage geometry blob; otherwise assume the
  // value is already standalone WKB (byte-order byte 0x00 or 0x01).
  if (blob.length < 2 || blob[0] !== 0x47 || blob[1] !== 0x50) return blob;
  if (blob.length < 8) {
    throw new Error("Invalid GeoPackage geometry blob: truncated header.");
  }
  const flags = blob[3];
  const envelopeIndicator = (flags >> 1) & 0x07;
  if (envelopeIndicator >= ENVELOPE_BYTES.length) {
    throw new Error(
      `Invalid GeoPackage geometry blob: reserved envelope indicator ${envelopeIndicator}.`,
    );
  }
  const headerLength = 8 + ENVELOPE_BYTES[envelopeIndicator];
  if (blob.length < headerLength) {
    throw new Error("Invalid GeoPackage geometry blob: truncated envelope.");
  }
  return blob.subarray(headerLength);
}

/**
 * Pick the layer to read: the first `features` row in `gpkg_contents` that has a
 * registered geometry column. Mirrors GDAL's "first layer" default (no `layer=`
 * argument), which is what the previous `ST_Read` path used.
 */
function selectLayer(db: Database, name?: string): GeoPackageLayer | null {
  // Both tables are referenced by the JOIN below. gpkg_contents is mandatory in
  // the spec, but guard it too so a malformed file returns null (no layer) here
  // rather than throwing an opaque sql.js error from the JOIN.
  if (!tableExists(db, "gpkg_geometry_columns")) return null;
  if (!tableExists(db, "gpkg_contents")) return null;
  const result = db.exec(
    // COLLATE NOCASE: SQLite's default BINARY collation makes the join
    // case-sensitive, but a producer can spell the same table differently in
    // gpkg_contents and gpkg_geometry_columns (SQLite table names are
    // case-insensitive). gpkg-ogr-contents.ts handles the same mismatch.
    `SELECT g.table_name, g.column_name, g.srs_id
     FROM gpkg_geometry_columns g
     JOIN gpkg_contents c ON c.table_name = g.table_name COLLATE NOCASE
     WHERE lower(c.data_type) = 'features'
       AND (:name IS NULL OR g.table_name = :name COLLATE NOCASE)
     ORDER BY c.rowid
     LIMIT 1`,
    // A named layer (a QGIS project's `layername=`) reads that table instead
    // of the first one.
    { ":name": name?.trim() || null },
  );
  const row = result[0]?.values[0];
  if (!row) return null;
  const table = String(row[0]);
  const geometryColumn = String(row[1]);
  const srsId = row[2] == null ? null : Number(row[2]);

  let idColumn: string | null = null;
  for (const info of db.exec(`PRAGMA table_info(${quoteIdentifier(table)})`)[0]?.values ?? []) {
    // table_info columns: cid, name, type, notnull, dflt_value, pk.
    if (info[5] === 1) idColumn = String(info[1]);
  }
  return { table, geometryColumn, srsId, idColumn };
}

/**
 * Resolve the layer's SRS to an EPSG code, or null when it is WGS84 lon/lat or
 * undefined (srs_id 0 = undefined geographic, -1 = undefined cartesian). Only
 * EPSG-organization rows are reprojectable here.
 */
// EPSG codes whose horizontal axes are already WGS84 lon/lat, so reprojecting
// to 4326 is a no-op: 4326 (2D) and 4979 (3D geographic, same lat/lon).
const WGS84_EPSG_CODES = new Set([4326, 4979]);

function resolveEpsgCode(db: Database, srsId: number | null): number | null {
  // srs_id 0 = undefined geographic, -1 = undefined cartesian (GeoPackage spec).
  if (srsId == null || srsId === 0 || srsId === -1 || WGS84_EPSG_CODES.has(srsId)) {
    return null;
  }
  if (!tableExists(db, "gpkg_spatial_ref_sys")) return null;
  const row = db.exec(
    `SELECT organization, organization_coordsys_id
     FROM gpkg_spatial_ref_sys WHERE srs_id = :id`,
    { ":id": srsId },
  )[0]?.values[0];
  if (!row) return null;
  const organization = String(row[0] ?? "").toUpperCase();
  const code = row[1] == null ? null : Number(row[1]);
  // A non-numeric organization_coordsys_id yields NaN, which is not null; guard
  // it so a malformed row is treated as "no reprojection" instead of tagging the
  // collection "EPSG:NaN" (which silently fails to reproject and misrenders).
  if (organization !== "EPSG" || code == null || !Number.isFinite(code)) {
    return null;
  }
  return WGS84_EPSG_CODES.has(code) ? null : code;
}

/** Count a layer's rows without materializing them (for the large-dataset guard). */
function countLayerRows(db: Database, table: string): number {
  const row = db.exec(`SELECT count(*) FROM ${quoteIdentifier(table)}`)[0]?.values[0];
  return Number(row?.[0] ?? 0);
}

/** Read every feature of `layer` from an open database into a FeatureCollection. */
function readLayerFeatures(
  db: Database,
  layer: GeoPackageLayer,
): FeatureCollection<Geometry | null> {
  const result = db.exec(`SELECT * FROM ${quoteIdentifier(layer.table)}`);
  const features: Feature<Geometry | null>[] = [];
  if (result.length > 0) {
    const columns = result[0].columns;
    const geometryIndex = columns.indexOf(layer.geometryColumn);
    // The geometry column is declared in gpkg_geometry_columns; if SELECT * does
    // not return it, the file is inconsistent. Fail loudly rather than emit every
    // feature with a silent null geometry.
    if (geometryIndex < 0) {
      throw new Error(
        `GeoPackage layer "${layer.table}" is missing its declared geometry ` +
          `column "${layer.geometryColumn}".`,
      );
    }
    const idIndex = layer.idColumn ? columns.indexOf(layer.idColumn) : -1;

    for (const row of result[0].values) {
      const properties: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i += 1) {
        if (i === geometryIndex || i === idIndex) continue;
        const value = row[i];
        // sql.js returns BLOB columns as Uint8Array; binary attributes are not
        // JSON-serialisable, so drop them (matching the ST_Read path).
        if (value instanceof Uint8Array) continue;
        properties[columns[i]] = value;
      }

      const rawGeometry = row[geometryIndex];
      let geometry: Geometry | null = null;
      if (rawGeometry instanceof Uint8Array && rawGeometry.length > 0) {
        try {
          const wkb = stripGeoPackageHeader(rawGeometry);
          // A GeoPackage "empty geometry" header carries no WKB body.
          geometry = wkb.length > 0 ? decodeWkb(wkb) : null;
        } catch (error) {
          // One unreadable geometry (malformed header, truncated WKB, or an
          // unsupported curved type) must not abort the whole layer. Keep the
          // feature with a null geometry and warn so the loss is diagnosable
          // rather than silent.
          console.warn(
            `[GeoLibre] Skipped an unreadable geometry in GeoPackage layer "${layer.table}":`,
            error,
          );
        }
      }
      // The row id becomes the feature id (not an attribute), so a save can
      // match features back to their rows (offline edit sync, #3530).
      const fid = idIndex >= 0 ? row[idIndex] : null;
      features.push({
        type: "Feature",
        ...(typeof fid === "number" && Number.isSafeInteger(fid) ? { id: fid } : {}),
        geometry,
        properties,
      });
    }
  }
  return { type: "FeatureCollection", features };
}

/** Read the first feature layer of an open GeoPackage database. */
function readGeoPackage(db: Database, name?: string): GeoPackageReadResult {
  const layer = selectLayer(db, name);
  if (!layer) throw new Error(missingLayerMessage(name));
  return {
    featureCollection: readLayerFeatures(db, layer),
    epsgCode: resolveEpsgCode(db, layer.srsId),
  };
}

/**
 * Synchronous core of {@link loadGeoPackageVectorFile}: read every feature of
 * the first layer into a GeoJSON FeatureCollection. Separated so it can be
 * unit-tested with an already-initialised sql.js factory.
 */
export function readGeoPackageSync(
  SQL: SqlJsStatic,
  bytes: Uint8Array,
  layerName?: string,
): GeoPackageReadResult {
  const db = new SQL.Database(bytes);
  try {
    return readGeoPackage(db, layerName);
  } finally {
    db.close();
  }
}

/**
 * Cheap pre-check: whether these bytes are a SQLite file (a GeoPackage is one).
 *
 * Only the SQLite magic is inspected, so a non-GeoPackage SQLite database with a
 * `.gpkg` name also passes; such a file then fails in {@link readGeoPackageSync}
 * with "No vector feature layer found" rather than falling through to `ST_Read`.
 * That is acceptable: `ST_Read` cannot read a SQLite file with no feature layer
 * either, and full GeoPackage validation only happens once the tables are read.
 */
export function isLikelyGeoPackage(bytes: Uint8Array): boolean {
  return looksLikeSqlite(bytes);
}

/** First-layer feature count, passed to {@link LargeGeoPackageGuard}. */
export interface GeoPackageLayerCount {
  name: string;
  featureCount: number;
}

/**
 * Invoked with the first layer's feature count before its rows are read, so a
 * caller can prompt about a large dataset. Throw (or reject) to abort the load.
 */
export type LargeGeoPackageGuard = (count: GeoPackageLayerCount) => void | Promise<void>;

/**
 * Read a GeoPackage buffer into a GeoJSON FeatureCollection via sql.js,
 * bypassing GDAL. Returns the collection plus the source EPSG code (null when
 * already WGS84) so the caller can reproject. Loads sql.js on demand.
 *
 * The database is opened once: when `onBeforeRead` is supplied, the layer's
 * feature count is taken on that same open and passed to the guard before the
 * rows are materialized, so a counted load does not parse the file twice.
 */
export async function loadGeoPackageVectorFile(
  bytes: Uint8Array,
  onBeforeRead?: LargeGeoPackageGuard,
  layerName?: string,
): Promise<GeoPackageReadResult> {
  const SQL = await loadSqlJs();
  const db = new SQL.Database(bytes);
  try {
    const layer = selectLayer(db, layerName);
    if (!layer) throw new Error(missingLayerMessage(layerName));
    if (onBeforeRead) {
      await onBeforeRead({
        name: layer.table,
        featureCount: countLayerRows(db, layer.table),
      });
    }
    return {
      featureCollection: readLayerFeatures(db, layer),
      epsgCode: resolveEpsgCode(db, layer.srsId),
    };
  } finally {
    db.close();
  }
}

function missingLayerMessage(name?: string): string {
  return name?.trim()
    ? `No vector feature layer named "${name.trim()}" found in this GeoPackage.`
    : "No vector feature layer found in this GeoPackage.";
}

/**
 * Most rows {@link readGeoPackageTableRowsSync} returns from one table.
 * SYNC: `GEOPACKAGE_TABLE_ROW_LIMIT` in `qgis-project-import.ts`, which treats
 * a result of this size as cut off.
 */
export const GEOPACKAGE_TABLE_ROW_LIMIT = 5000;

/**
 * Read a GeoPackage table's attribute rows as plain records, geometry and
 * other BLOB columns left out. Unlike the feature readers this also reads
 * tables that have no geometry at all (lookup lists), which is what a QGIS
 * project's relation-backed dropdowns point at.
 *
 * @param SQL - An initialised sql.js factory.
 * @param bytes - The GeoPackage file.
 * @param table - Table name; must be a user data table registered in
 *   `gpkg_contents`. Blank reads the first registered one.
 * @param limit - Most rows to return; defaults to
 *   {@link GEOPACKAGE_TABLE_ROW_LIMIT}.
 * @returns Up to `limit` rows.
 */
export function readGeoPackageTableRowsSync(
  SQL: SqlJsStatic,
  bytes: Uint8Array,
  table: string,
  limit: number = GEOPACKAGE_TABLE_ROW_LIMIT,
): Record<string, unknown>[] {
  const db = new SQL.Database(bytes);
  try {
    if (!tableExists(db, "gpkg_contents")) throw new Error("This file is not a GeoPackage.");
    // Resolve the name through gpkg_contents rather than trusting it: only
    // registered data tables are readable, never SQLite or GeoPackage
    // bookkeeping tables.
    const match = db.exec(
      `SELECT table_name FROM gpkg_contents
       WHERE lower(data_type) IN ('features', 'attributes', 'aspatial')
         AND (:name IS NULL OR table_name = :name COLLATE NOCASE)
       ORDER BY rowid LIMIT 1`,
      { ":name": table.trim() || null },
    );
    const resolved = match[0]?.values[0]?.[0];
    if (resolved == null) throw new Error(`No table named "${table}" found in this GeoPackage.`);
    const result = db.exec(
      `SELECT * FROM ${quoteIdentifier(String(resolved))} LIMIT ${
        Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : GEOPACKAGE_TABLE_ROW_LIMIT
      }`,
    );
    if (result.length === 0) return [];
    const { columns, values } = result[0];
    return values.map((row) => {
      const record: Record<string, unknown> = {};
      for (let i = 0; i < columns.length; i += 1) {
        if (row[i] instanceof Uint8Array) continue;
        record[columns[i]] = row[i];
      }
      return record;
    });
  } finally {
    db.close();
  }
}

/** Async wrapper over {@link readGeoPackageTableRowsSync} that loads sql.js. */
export async function loadGeoPackageTableRows(
  bytes: Uint8Array,
  table: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  return readGeoPackageTableRowsSync(await loadSqlJs(), bytes, table, limit);
}

/** Feature table name paired with its non-WGS84 CRS (or null when already WGS84/undefined). */
export interface GeoPackageTableCrs {
  table: string;
  crs: string | null;
}

/**
 * Return every vector feature table in a GeoPackage along with its declared
 * non-WGS84 source CRS identifier (EPSG code or WKT definition), or `null`
 * when the table is already WGS84 or undefined.
 */
export function readGeoPackageTableCrsListSync(
  SQL: SqlJsStatic,
  bytes: Uint8Array,
): GeoPackageTableCrs[] {
  if (!looksLikeSqlite(bytes)) return [];
  const db = new SQL.Database(bytes);
  try {
    if (
      !tableExists(db, "gpkg_geometry_columns") ||
      !tableExists(db, "gpkg_contents") ||
      !tableExists(db, "gpkg_spatial_ref_sys")
    ) {
      return [];
    }
    const rows =
      db.exec(
        `SELECT g.table_name, g.srs_id
         FROM gpkg_geometry_columns g
         JOIN gpkg_contents c ON c.table_name = g.table_name COLLATE NOCASE
         WHERE lower(c.data_type) = 'features'
         ORDER BY c.rowid`,
      )[0]?.values ?? [];
    const results: GeoPackageTableCrs[] = [];
    for (const [rawTable, rawSrsId] of rows) {
      const table = String(rawTable ?? "");
      if (!table) continue;
      const srsId = rawSrsId == null ? null : Number(rawSrsId);
      // Reserved GeoPackage undefined SRS IDs (0 and -1) have no SRS transform.
      // All other IDs are resolved through `gpkg_spatial_ref_sys` so a custom
      // row using srs_id 4326/4979 with a different EPSG code is never skipped.
      if (srsId == null || !Number.isFinite(srsId) || srsId === 0 || srsId === -1) {
        results.push({ table, crs: null });
        continue;
      }
      const srsRow = db.exec(
        `SELECT organization, organization_coordsys_id
         FROM gpkg_spatial_ref_sys WHERE srs_id = :id`,
        { ":id": srsId },
      )[0]?.values[0];
      if (!srsRow) {
        results.push({ table, crs: null });
        continue;
      }
      const organization = String(srsRow[0] ?? "").toUpperCase();
      const code = srsRow[1] == null ? null : Number(srsRow[1]);
      if (organization === "EPSG" && code !== null && Number.isInteger(code) && code > 0) {
        results.push({ table, crs: WGS84_EPSG_CODES.has(code) ? null : `EPSG:${code}` });
        continue;
      }
      // Only fetch the WKT definition column when a valid positive EPSG code
      // could not be used, and tolerate minimal tables lacking `definition`.
      let def = "";
      try {
        const defRow = db.exec(`SELECT definition FROM gpkg_spatial_ref_sys WHERE srs_id = :id`, {
          ":id": srsId,
        })[0]?.values[0];
        def = typeof defRow?.[0] === "string" ? defRow[0].trim() : "";
      } catch {
        def = "";
      }
      results.push({ table, crs: def && !/^undefined$/i.test(def) ? def : null });
    }
    return results;
  } finally {
    db.close();
  }
}

/** Async wrapper over {@link readGeoPackageTableCrsListSync} that loads sql.js on demand. */
export async function readGeoPackageTableCrsList(bytes: Uint8Array): Promise<GeoPackageTableCrs[]> {
  if (!looksLikeSqlite(bytes)) return [];
  return readGeoPackageTableCrsListSync(await loadSqlJs(), bytes);
}

/**
 * Return the distinct non-WGS84 source CRS identifiers (EPSG codes or WKT
 * definitions) declared by vector feature layers in a GeoPackage.
 */
export function readGeoPackageCrsListSync(SQL: SqlJsStatic, bytes: Uint8Array): string[] {
  const seen = new Set<string>();
  for (const entry of readGeoPackageTableCrsListSync(SQL, bytes)) {
    if (entry.crs) seen.add(entry.crs);
  }
  return [...seen];
}

/** Attribute that carries a row id through reprojection (stripped afterwards). */
export const GEOPACKAGE_ROW_ID_PROPERTY = "__geolibre_gpkg_rowid";

/**
 * Copy each feature's row id into an attribute, so it survives reprojection
 * (which goes through GeoJSON and ST_Read and drops `feature.id`) whatever the
 * order the features come back in.
 *
 * @param collection The collection as read, with row ids.
 * @returns The collection with the row id also stored as an attribute.
 */
export function tagRowIds(collection: FeatureCollection): FeatureCollection {
  return {
    ...collection,
    features: collection.features.map((feature) =>
      feature.id === undefined
        ? feature
        : {
            ...feature,
            properties: { ...(feature.properties ?? {}), [GEOPACKAGE_ROW_ID_PROPERTY]: feature.id },
          },
    ),
  };
}

/**
 * Move row ids tagged by {@link tagRowIds} back to `feature.id` and drop the
 * attribute.
 *
 * @param collection The reprojected collection.
 * @returns The collection with row ids as feature ids again.
 */
export function liftRowIds(collection: FeatureCollection): FeatureCollection {
  return {
    ...collection,
    features: collection.features.map((feature) => {
      const properties = { ...(feature.properties ?? {}) };
      if (!(GEOPACKAGE_ROW_ID_PROPERTY in properties)) return feature;
      const raw = properties[GEOPACKAGE_ROW_ID_PROPERTY];
      delete properties[GEOPACKAGE_ROW_ID_PROPERTY];
      const id = typeof raw === "bigint" ? Number(raw) : raw;
      const { id: _old, ...rest } = feature;
      return typeof id === "number" && Number.isSafeInteger(id)
        ? { ...rest, id, properties }
        : { ...rest, properties };
    }),
  };
}
