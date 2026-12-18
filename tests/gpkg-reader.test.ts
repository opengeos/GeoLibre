import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { before, describe, it } from "node:test";
import type { Geometry } from "geojson";
import initSqlJs from "sql.js";
import type { Database, SqlJsStatic } from "sql.js";
import { encodeWkb } from "../apps/geolibre-desktop/src/lib/geometry-wkb";
import {
  isLikelyGeoPackage,
  readGeoPackageCrsListSync,
  readGeoPackageSync,
  readGeoPackageTableCrsListSync,
  readGeoPackageTableRowsSync,
  stripGeoPackageHeader,
} from "../apps/geolibre-desktop/src/lib/gpkg-reader";

const require = createRequire(import.meta.url);
let SQL: SqlJsStatic;

before(async () => {
  const wasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
  SQL = await initSqlJs({ locateFile: () => wasmPath, useOldExtensionFunctions: true });
});

/** Wrap WKB in a minimal little-endian GeoPackage geometry blob (no envelope). */
function geoPackageBlob(geometry: Geometry, srsId = 4326): Uint8Array {
  const wkb = encodeWkb(geometry);
  const blob = new Uint8Array(8 + wkb.length);
  const view = new DataView(blob.buffer);
  blob[0] = 0x47; // 'G'
  blob[1] = 0x50; // 'P'
  blob[2] = 0x00; // version
  blob[3] = 0x01; // flags: little-endian header, no envelope
  view.setInt32(4, srsId, true);
  blob.set(wkb, 8);
  return blob;
}

interface FeatureSpec {
  geometry: Geometry | null;
  name: string;
}

/** Build a single-layer GeoPackage with a geom + name column from specs. */
function buildGpkg(
  features: FeatureSpec[],
  options: { srsId?: number; srs?: { id: number; org: string; code: number } } = {},
): Uint8Array {
  const srsId = options.srsId ?? 4326;
  const db: Database = new SQL.Database();
  db.run(`
    CREATE TABLE gpkg_spatial_ref_sys (
      srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY,
      organization TEXT NOT NULL, organization_coordsys_id INTEGER NOT NULL,
      definition TEXT NOT NULL, description TEXT
    );
    CREATE TABLE gpkg_contents (
      table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL,
      identifier TEXT, description TEXT,
      min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER
    );
    CREATE TABLE gpkg_geometry_columns (
      table_name TEXT NOT NULL, column_name TEXT NOT NULL,
      geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL, z TINYINT, m TINYINT
    );
    CREATE TABLE "places" (fid INTEGER PRIMARY KEY, geom BLOB, name TEXT);
  `);
  db.run(
    "INSERT INTO gpkg_contents (table_name, data_type, srs_id) VALUES ('places','features',:s)",
    { ":s": srsId },
  );
  db.run("INSERT INTO gpkg_geometry_columns VALUES ('places','geom','GEOMETRY',:s,0,0)", {
    ":s": srsId,
  });
  if (options.srs) {
    db.run("INSERT INTO gpkg_spatial_ref_sys VALUES (:n,:id,:org,:code,'','')", {
      ":n": "custom",
      ":id": options.srs.id,
      ":org": options.srs.org,
      ":code": options.srs.code,
    });
  }
  for (const feature of features) {
    db.run("INSERT INTO places (geom, name) VALUES (:g, :n)", {
      ":g": feature.geometry ? geoPackageBlob(feature.geometry, srsId) : null,
      ":n": feature.name,
    });
  }
  const bytes = db.export();
  db.close();
  return bytes;
}

describe("stripGeoPackageHeader", () => {
  it("strips the GP header and returns the inner WKB", () => {
    const geometry: Geometry = { type: "Point", coordinates: [1, 2] };
    const wkb = encodeWkb(geometry);
    const stripped = stripGeoPackageHeader(geoPackageBlob(geometry));
    assert.deepEqual([...stripped], [...wkb]);
  });

  it("accounts for an XY envelope (32 bytes)", () => {
    const wkb = encodeWkb({ type: "Point", coordinates: [1, 2] });
    const blob = new Uint8Array(8 + 32 + wkb.length);
    blob[0] = 0x47;
    blob[1] = 0x50;
    blob[3] = 0b0000_0010; // envelope indicator 1 (XY) in bits 1-3
    blob.set(wkb, 8 + 32);
    assert.deepEqual([...stripGeoPackageHeader(blob)], [...wkb]);
  });

  it("returns bare WKB unchanged", () => {
    const wkb = encodeWkb({ type: "Point", coordinates: [1, 2] });
    assert.deepEqual([...stripGeoPackageHeader(wkb)], [...wkb]);
  });

  it("throws on a reserved envelope indicator (5-7)", () => {
    const blob = new Uint8Array(16);
    blob[0] = 0x47;
    blob[1] = 0x50;
    blob[3] = 5 << 1; // envelope indicator 5 (reserved) in bits 1-3
    assert.throws(() => stripGeoPackageHeader(blob), /reserved envelope indicator 5/);
  });

  it("throws on a truncated header", () => {
    // 'GP' magic but fewer than the 8 mandatory header bytes.
    const blob = new Uint8Array([0x47, 0x50, 0x00, 0x01]);
    assert.throws(() => stripGeoPackageHeader(blob), /truncated header/);
  });

  it("throws on a truncated envelope", () => {
    const blob = new Uint8Array(10); // declares an XY envelope (needs 8 + 32)
    blob[0] = 0x47;
    blob[1] = 0x50;
    blob[3] = 0b0000_0010; // envelope indicator 1 (XY)
    assert.throws(() => stripGeoPackageHeader(blob), /truncated envelope/);
  });
});

describe("readGeoPackageSync", () => {
  it("reads features with geometry and properties, the row id as the feature id", () => {
    const bytes = buildGpkg([
      { geometry: { type: "Point", coordinates: [-85.6, 42.9] }, name: "a" },
      {
        geometry: {
          type: "LineString",
          coordinates: [
            [-85.6, 42.9],
            [-85.5, 43],
          ],
        },
        name: "b",
      },
    ]);
    const { featureCollection, epsgCode } = readGeoPackageSync(SQL, bytes);
    assert.equal(epsgCode, null); // 4326 → no reprojection
    assert.equal(featureCollection.features.length, 2);
    assert.deepEqual(featureCollection.features[0], {
      type: "Feature",
      id: 1,
      geometry: { type: "Point", coordinates: [-85.6, 42.9] },
      properties: { name: "a" }, // fid is the id, not an attribute
    });
    assert.equal(featureCollection.features[1].id, 2);
    assert.equal(featureCollection.features[1].geometry?.type, "LineString");
  });

  it("keeps a null geometry as a null-geometry feature", () => {
    const bytes = buildGpkg([{ geometry: null, name: "empty" }]);
    const { featureCollection } = readGeoPackageSync(SQL, bytes);
    assert.equal(featureCollection.features.length, 1);
    assert.equal(featureCollection.features[0].geometry, null);
    assert.deepEqual(featureCollection.features[0].properties, { name: "empty" });
  });

  it("reports a non-WGS84 EPSG code for reprojection", () => {
    const bytes = buildGpkg([{ geometry: { type: "Point", coordinates: [1, 2] }, name: "a" }], {
      srsId: 3857,
      srs: { id: 3857, org: "EPSG", code: 3857 },
    });
    assert.equal(readGeoPackageSync(SQL, bytes).epsgCode, 3857);
  });

  it("treats WGS84 3D (EPSG:4979) as needing no reprojection", () => {
    const bytes = buildGpkg([{ geometry: { type: "Point", coordinates: [1, 2] }, name: "a" }], {
      srsId: 4979,
      srs: { id: 4979, org: "EPSG", code: 4979 },
    });
    assert.equal(readGeoPackageSync(SQL, bytes).epsgCode, null);
  });

  it("treats a non-numeric EPSG code as no reprojection (not EPSG:NaN)", () => {
    // organization_coordsys_id has no column affinity here, so the text value is
    // stored verbatim; Number(...) yields NaN, which must resolve to null.
    const db = new SQL.Database();
    db.run(`
      CREATE TABLE gpkg_spatial_ref_sys (srs_name TEXT, srs_id INTEGER PRIMARY KEY, organization TEXT, organization_coordsys_id, definition TEXT, description TEXT);
      CREATE TABLE gpkg_contents (table_name TEXT PRIMARY KEY, data_type TEXT, srs_id INTEGER);
      CREATE TABLE gpkg_geometry_columns (table_name TEXT, column_name TEXT, geometry_type_name TEXT, srs_id INTEGER, z TINYINT, m TINYINT);
      CREATE TABLE "places" (fid INTEGER PRIMARY KEY, geom BLOB, name TEXT);
      INSERT INTO gpkg_spatial_ref_sys VALUES ('custom', 9999, 'EPSG', 'not-a-number', '', '');
      INSERT INTO gpkg_contents VALUES ('places','features',9999);
      INSERT INTO gpkg_geometry_columns VALUES ('places','geom','GEOMETRY',9999,0,0);
    `);
    db.run("INSERT INTO places (geom, name) VALUES (:g, 'a')", {
      ":g": geoPackageBlob({ type: "Point", coordinates: [1, 2] }, 9999),
    });
    const bytes = db.export();
    db.close();
    assert.equal(readGeoPackageSync(SQL, bytes).epsgCode, null);
  });

  it("throws when there is no feature layer", () => {
    const db = new SQL.Database();
    db.run(
      "CREATE TABLE gpkg_contents (table_name TEXT PRIMARY KEY, data_type TEXT, srs_id INTEGER)",
    );
    const bytes = db.export();
    db.close();
    assert.throws(() => readGeoPackageSync(SQL, bytes), /No vector feature layer/);
  });

  it("throws when the declared geometry column is missing from the table", () => {
    // gpkg_geometry_columns declares "geom" but the table column is "shape".
    const db = new SQL.Database();
    db.run(`
      CREATE TABLE gpkg_contents (table_name TEXT PRIMARY KEY, data_type TEXT, srs_id INTEGER);
      CREATE TABLE gpkg_geometry_columns (table_name TEXT, column_name TEXT, geometry_type_name TEXT, srs_id INTEGER, z TINYINT, m TINYINT);
      CREATE TABLE "places" (fid INTEGER PRIMARY KEY, shape BLOB, name TEXT);
      INSERT INTO gpkg_contents VALUES ('places','features',4326);
      INSERT INTO gpkg_geometry_columns VALUES ('places','geom','GEOMETRY',4326,0,0);
      INSERT INTO "places" (name) VALUES ('a');
    `);
    const bytes = db.export();
    db.close();
    assert.throws(
      () => readGeoPackageSync(SQL, bytes),
      /missing its declared geometry column "geom"/,
    );
  });

  it("keeps the feature but drops an unreadable geometry blob, warning once", () => {
    // A 'GP' blob with a reserved envelope indicator cannot be located. The bad
    // feature must not abort the layer: it is kept with a null geometry (and the
    // good feature still loads), with a warning rather than a silent drop.
    const badBlob = new Uint8Array(16);
    badBlob[0] = 0x47;
    badBlob[1] = 0x50;
    badBlob[3] = 6 << 1; // reserved envelope indicator 6
    const db = new SQL.Database();
    db.run(`
      CREATE TABLE gpkg_contents (table_name TEXT PRIMARY KEY, data_type TEXT, srs_id INTEGER);
      CREATE TABLE gpkg_geometry_columns (table_name TEXT, column_name TEXT, geometry_type_name TEXT, srs_id INTEGER, z TINYINT, m TINYINT);
      CREATE TABLE "places" (fid INTEGER PRIMARY KEY, geom BLOB, name TEXT);
      INSERT INTO gpkg_contents VALUES ('places','features',4326);
      INSERT INTO gpkg_geometry_columns VALUES ('places','geom','GEOMETRY',4326,0,0);
    `);
    db.run("INSERT INTO places (geom, name) VALUES (:g, 'bad')", { ":g": badBlob });
    db.run("INSERT INTO places (geom, name) VALUES (:g, 'good')", {
      ":g": geoPackageBlob({ type: "Point", coordinates: [1, 2] }),
    });
    const bytes = db.export();
    db.close();

    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      const { featureCollection } = readGeoPackageSync(SQL, bytes);
      assert.equal(featureCollection.features.length, 2);
      assert.equal(featureCollection.features[0].geometry, null);
      assert.deepEqual(featureCollection.features[0].properties, { name: "bad" });
      assert.equal(featureCollection.features[1].geometry?.type, "Point");
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
  });

  it("returns null (no layer) when gpkg_contents is missing", () => {
    // A malformed file with gpkg_geometry_columns but no gpkg_contents must not
    // throw an opaque sql.js error from the JOIN.
    const db = new SQL.Database();
    db.run(
      "CREATE TABLE gpkg_geometry_columns (table_name TEXT, column_name TEXT, geometry_type_name TEXT, srs_id INTEGER, z TINYINT, m TINYINT)",
    );
    const bytes = db.export();
    db.close();
    assert.throws(() => readGeoPackageSync(SQL, bytes), /No vector feature layer/);
  });
});

describe("isLikelyGeoPackage", () => {
  it("recognises a SQLite/GeoPackage buffer", () => {
    assert.equal(isLikelyGeoPackage(buildGpkg([])), true);
    assert.equal(isLikelyGeoPackage(new Uint8Array([1, 2, 3, 4])), false);
  });
});

describe("named GeoPackage layers and attribute tables", () => {
  /** Two feature tables, a geometry-less lookup table, and a bookkeeping table. */
  function buildMultiLayerGpkg(): Uint8Array {
    const db: Database = new SQL.Database();
    db.run(`
      CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, srs_id INTEGER);
      CREATE TABLE gpkg_geometry_columns (
        table_name TEXT NOT NULL, column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL, z TINYINT, m TINYINT
      );
      CREATE TABLE "roads" (fid INTEGER PRIMARY KEY, geom BLOB, name TEXT);
      CREATE TABLE "Trees" (fid INTEGER PRIMARY KEY, geom BLOB, species TEXT);
      CREATE TABLE "species" (fid INTEGER PRIMARY KEY, code TEXT, label TEXT, icon BLOB);
      CREATE TABLE "secrets" (token TEXT);
      INSERT INTO gpkg_contents VALUES ('roads','features',4326), ('Trees','features',4326), ('species','attributes',NULL);
      INSERT INTO gpkg_geometry_columns VALUES ('roads','geom','GEOMETRY',4326,0,0), ('Trees','geom','POINT',4326,0,0);
      INSERT INTO species (code, label, icon) VALUES ('QUE','Oak',x'00'), ('FAG','Beech',NULL);
      INSERT INTO secrets VALUES ('hunter2');
    `);
    db.run("INSERT INTO roads (geom, name) VALUES (:g, 'Main St')", {
      ":g": geoPackageBlob({
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      }),
    });
    db.run("INSERT INTO Trees (geom, species) VALUES (:g, 'QUE')", {
      ":g": geoPackageBlob({ type: "Point", coordinates: [5, 6] }),
    });
    const bytes = db.export();
    db.close();
    return bytes;
  }

  it("reads the first layer by default and a named one on request", () => {
    const bytes = buildMultiLayerGpkg();
    const first = readGeoPackageSync(SQL, bytes).featureCollection.features;
    assert.deepEqual(first[0].properties, { name: "Main St" });
    // Matched case-insensitively, as SQLite resolves table names.
    const trees = readGeoPackageSync(SQL, bytes, "trees").featureCollection.features;
    assert.deepEqual(trees[0].properties, { species: "QUE" });
    assert.deepEqual(trees[0].geometry, { type: "Point", coordinates: [5, 6] });
  });

  it("names the missing layer instead of falling back to another one", () => {
    assert.throws(
      () => readGeoPackageSync(SQL, buildMultiLayerGpkg(), "rivers"),
      /No vector feature layer named "rivers"/,
    );
    // A table without geometry is not a feature layer.
    assert.throws(() => readGeoPackageSync(SQL, buildMultiLayerGpkg(), "species"), /species/);
  });

  it("reads a geometry-less table's rows, dropping binary columns", () => {
    assert.deepEqual(readGeoPackageTableRowsSync(SQL, buildMultiLayerGpkg(), "species"), [
      { fid: 1, code: "QUE", label: "Oak" },
      { fid: 2, code: "FAG", label: "Beech", icon: null },
    ]);
    assert.deepEqual(readGeoPackageTableRowsSync(SQL, buildMultiLayerGpkg(), "Trees"), [
      { fid: 1, species: "QUE" },
    ]);
  });

  it("only reads tables registered as data, never bookkeeping or stray tables", () => {
    for (const table of [
      "secrets",
      "gpkg_contents",
      "sqlite_master",
      'species"; DROP TABLE x; --',
    ]) {
      assert.throws(
        () => readGeoPackageTableRowsSync(SQL, buildMultiLayerGpkg(), table),
        /No table named/,
        table,
      );
    }
  });

  it("extracts distinct non-WGS84 EPSG codes and WKT definitions from feature layers", () => {
    const db: Database = new SQL.Database();
    const customWkt =
      'GEOGCS["OSGB 1936",DATUM["OSGB_1936",SPHEROID["Airy 1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
    db.run(`
      CREATE TABLE gpkg_spatial_ref_sys (
        srs_name TEXT, srs_id INTEGER PRIMARY KEY, organization TEXT,
        organization_coordsys_id INTEGER, definition TEXT
      );
      CREATE TABLE gpkg_contents (table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL, srs_id INTEGER);
      CREATE TABLE gpkg_geometry_columns (
        table_name TEXT NOT NULL, column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL, z TINYINT, m TINYINT
      );
      INSERT INTO gpkg_spatial_ref_sys VALUES
        ('WGS 84', 4326, 'EPSG', 4326, 'undefined'),
        ('OSGB36', 27700, 'EPSG', 27700, 'undefined'),
        ('Custom', 900001, 'CUSTOM', 1, '${customWkt}');
      INSERT INTO gpkg_contents VALUES
        ('wgs', 'features', 4326),
        ('uk', 'features', 27700),
        ('custom', 'features', 900001);
      INSERT INTO gpkg_geometry_columns VALUES
        ('wgs', 'geom', 'POINT', 4326, 0, 0),
        ('uk', 'geom', 'POINT', 27700, 0, 0),
        ('custom', 'geom', 'POINT', 900001, 0, 0);
    `);
    const bytes = db.export();
    db.close();

    assert.deepEqual(readGeoPackageTableCrsListSync(SQL, bytes), [
      { table: "wgs", crs: null },
      { table: "uk", crs: "EPSG:27700" },
      { table: "custom", crs: customWkt },
    ]);
    assert.deepEqual(readGeoPackageCrsListSync(SQL, bytes), ["EPSG:27700", customWkt]);
    assert.deepEqual(readGeoPackageCrsListSync(SQL, new Uint8Array([1, 2, 3])), []);
  });
});
