import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { afterEach, describe, it } from "node:test";
import {
  clearVectorDatasets,
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { NULL_GEOMETRY } from "./helpers/null-geometry";
import * as viteHooks from "./helpers/vite-hooks";
import {
  buildCreateTableStatement,
  buildGeometryProjectionQuery,
  buildInsertChunk,
  classifyColumnType,
  inferPropertyColumns,
  pickGeometryColumnName,
  POSTGRES_MAX_IDENTIFIER_BYTES,
} from "../apps/geolibre-desktop/src/lib/pglite-sql";

registerHooks(viteHooks);
const { runPostgisQuery } = await import("../apps/geolibre-desktop/src/lib/pglite-workspace");

afterEach(() => {
  clearVectorDatasets();
});

function feature(
  properties: Record<string, unknown> | null,
  geometry: Feature["geometry"] = { type: "Point", coordinates: [0, 0] },
): Feature {
  return { type: "Feature", properties, geometry };
}

describe("classifyColumnType", () => {
  it("defaults an all-null property to text", () => {
    assert.equal(classifyColumnType([null, undefined]), "text");
    assert.equal(classifyColumnType([]), "text");
  });

  it("picks double precision only when every value is a finite number", () => {
    assert.equal(classifyColumnType([1, 2.5, null]), "double precision");
    assert.equal(classifyColumnType([1, "2"]), "text");
    assert.equal(classifyColumnType([1, Number.NaN]), "text");
  });

  it("picks boolean only when every value is boolean", () => {
    assert.equal(classifyColumnType([true, false, null]), "boolean");
    assert.equal(classifyColumnType([true, 1]), "text");
  });

  it("picks jsonb when any value is an object or array", () => {
    assert.equal(classifyColumnType([{ a: 1 }, null]), "jsonb");
    assert.equal(classifyColumnType([[1, 2], "x"]), "jsonb");
  });
});

describe("inferPropertyColumns", () => {
  it("keeps first-seen key order across features and infers per-key types", () => {
    const columns = inferPropertyColumns([
      feature({ name: "a", pop: 10, active: true }),
      feature({ name: "b", pop: 20, active: false, extra: { nested: 1 } }),
    ]);
    assert.deepEqual(columns, [
      { name: "name", type: "text" },
      { name: "pop", type: "double precision" },
      { name: "active", type: "boolean" },
      { name: "extra", type: "jsonb" },
    ]);
  });

  it("ignores features with null properties", () => {
    const columns = inferPropertyColumns([feature(null), feature({ id: 1 })]);
    assert.deepEqual(columns, [{ name: "id", type: "double precision" }]);
  });

  it("skips empty-string property keys so Postgres never gets a zero-length identifier", () => {
    const columns = inferPropertyColumns([feature({ "": "blank", name: "a" })]);
    assert.deepEqual(columns, [{ name: "name", type: "text" }]);
  });
});

describe("pickGeometryColumnName", () => {
  it("prefers geom when free", () => {
    assert.equal(pickGeometryColumnName(["name", "pop"]), "geom");
  });

  it("falls back when geom (and geometry) are taken", () => {
    assert.equal(pickGeometryColumnName(["geom"]), "geometry");
    assert.equal(pickGeometryColumnName(["geom", "geometry"]), "geom_2");
    assert.equal(pickGeometryColumnName(["geom", "geometry", "geom_2"]), "geom_3");
  });
});

describe("buildCreateTableStatement", () => {
  it("quotes identifiers and appends an unconstrained geometry column", () => {
    const sql = buildCreateTableStatement(
      '"geolibre"."cities"',
      [
        { name: "name", type: "text" },
        { name: "pop", type: "double precision" },
      ],
      "geom",
    );
    assert.equal(
      sql,
      'CREATE TABLE "geolibre"."cities" ("name" text, "pop" double precision, "geom" geometry)',
    );
  });

  it("escapes embedded double quotes in column names", () => {
    const sql = buildCreateTableStatement('"t"', [{ name: 'we"ird', type: "text" }], "geom");
    assert.match(sql, /"we""ird" text/);
  });

  it("skips empty-string column names", () => {
    const sql = buildCreateTableStatement(
      '"t"',
      [
        { name: "", type: "text" },
        { name: "name", type: "text" },
      ],
      "geom",
    );
    assert.equal(sql, 'CREATE TABLE "t" ("name" text, "geom" geometry)');
  });
});

describe("buildInsertChunk", () => {
  it("binds property values and wraps geometry in ST_GeomFromGeoJSON", () => {
    const point: Geometry = { type: "Point", coordinates: [1, 2] };
    const { text, params } = buildInsertChunk(
      '"t"',
      [
        { name: "name", type: "text" },
        { name: "pop", type: "double precision" },
        { name: "tags", type: "jsonb" },
      ],
      "geom",
      [feature({ name: "a", pop: 5, tags: { x: 1 } }, point)],
    );
    assert.equal(
      text,
      'INSERT INTO "t" ("name", "pop", "tags", "geom") VALUES ' +
        "($1, $2, $3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326))",
    );
    assert.deepEqual(params, ["a", 5, '{"x":1}', JSON.stringify(point)]);
  });

  it("emits a null geometry parameter when a feature has no geometry", () => {
    const { params } = buildInsertChunk('"t"', [{ name: "id", type: "double precision" }], "geom", [
      feature({ id: 1 }, NULL_GEOMETRY),
    ]);
    assert.deepEqual(params, [1, null]);
  });

  it("renumbers placeholders across multiple rows", () => {
    const { text, params } = buildInsertChunk(
      '"t"',
      [{ name: "id", type: "double precision" }],
      "geom",
      [
        feature({ id: 1 }, { type: "Point", coordinates: [0, 0] }),
        feature({ id: 2 }, { type: "Point", coordinates: [1, 1] }),
      ],
    );
    assert.equal(
      text,
      'INSERT INTO "t" ("id", "geom") VALUES ' +
        "($1, ST_SetSRID(ST_GeomFromGeoJSON($2), 4326)), " +
        "($3, ST_SetSRID(ST_GeomFromGeoJSON($4), 4326))",
    );
    assert.equal(params.length, 4);
  });

  it("stringifies non-string scalars for text columns", () => {
    const { params } = buildInsertChunk('"t"', [{ name: "mixed", type: "text" }], "geom", [
      feature({ mixed: 42 }, NULL_GEOMETRY),
    ]);
    assert.deepEqual(params, ["42", null]);
  });

  it("skips empty-string columns when building INSERT statements", () => {
    const { text, params } = buildInsertChunk(
      '"t"',
      [
        { name: "", type: "text" },
        { name: "name", type: "text" },
      ],
      "geom",
      [feature({ "": "ignored", name: "kept" }, NULL_GEOMETRY)],
    );
    assert.equal(
      text,
      'INSERT INTO "t" ("name", "geom") VALUES ($1, ST_SetSRID(ST_GeomFromGeoJSON($2), 4326))',
    );
    assert.deepEqual(params, ["kept", null]);
  });
});

describe("buildGeometryProjectionQuery", () => {
  it("aliases subquery columns positionally and deduplicates JOIN column names", () => {
    const projected = buildGeometryProjectionQuery(
      "SELECT a.id, a.geom, b.id, b.geom FROM a JOIN b ON a.id = b.id",
      ["id", "geom", "id", "geom"],
      1,
      { hiddenGeometryColumn: "__geolibre_sql_geometry_geojson" },
    );
    assert.deepEqual(projected.columns, ["id", "geom", "id_2", "geom_2"]);
    assert.equal(projected.geometryColumn, "geom");
    assert.equal(
      projected.sql,
      'SELECT "__geolibre_sql_subquery"."c0" AS "id", ' +
        'ST_AsText("__geolibre_sql_subquery"."c1") AS "geom", ' +
        '"__geolibre_sql_subquery"."c2" AS "id_2", ' +
        '"__geolibre_sql_subquery"."c3" AS "geom_2", ' +
        'ST_AsGeoJSON("__geolibre_sql_subquery"."c1") AS "__geolibre_sql_geometry_geojson" ' +
        "FROM (SELECT a.id, a.geom, b.id, b.geom FROM a JOIN b ON a.id = b.id) " +
        'AS "__geolibre_sql_subquery"("c0", "c1", "c2", "c3")',
    );
  });

  it("avoids colliding deduplicated suffixes with existing column names", () => {
    const projected = buildGeometryProjectionQuery(
      "SELECT a.id, b.id, b.id_2, a.geom FROM a JOIN b ON true",
      ["id", "id", "id_2", "geom"],
      3,
      { hiddenGeometryColumn: "__geolibre_sql_geometry_geojson" },
    );
    assert.deepEqual(projected.columns, ["id", "id_3", "id_2", "geom"]);
    assert.equal(projected.geometryColumn, "geom");
  });

  it("wraps duplicate-column queries in an inner subquery when disambiguateInnerSubquery is set", () => {
    const projected = buildGeometryProjectionQuery(
      "SELECT a.geometry, b.geometry FROM a JOIN b ON true",
      ["geometry", "geometry"],
      0,
      {
        hiddenGeometryColumn: "__geolibre_sql_geometry_geojson",
        disambiguateInnerSubquery: true,
      },
    );
    assert.deepEqual(projected.columns, ["geometry", "geometry_2"]);
    assert.match(
      projected.sql,
      /FROM \(SELECT \* FROM \(SELECT a\.geometry, b\.geometry FROM a JOIN b ON true\) AS "__geolibre_sql_subquery_inner"\) AS "__geolibre_sql_subquery"\("c0", "c1"\)/,
    );
  });

  it("keeps deduplicated PostgreSQL aliases within the 63-byte UTF-8 identifier limit", () => {
    const longName = "x".repeat(63);
    const projected = buildGeometryProjectionQuery(
      "SELECT a.x, b.x, a.geom FROM a JOIN b ON true",
      [longName, longName, "geom"],
      2,
      {
        hiddenGeometryColumn: "__geolibre_sql_geometry_geojson",
        maxIdentifierBytes: POSTGRES_MAX_IDENTIFIER_BYTES,
      },
    );
    const secondAlias = `${"x".repeat(61)}_2`;
    assert.deepEqual(projected.columns, [longName, secondAlias, "geom"]);
    for (const column of projected.columns) {
      assert.ok(new TextEncoder().encode(column).length <= POSTGRES_MAX_IDENTIFIER_BYTES);
    }
  });
});

function makeVectorLayer(id: string, name: string, patch: Partial<GeoLibreLayer>): GeoLibreLayer {
  return {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
    ...patch,
  };
}

describe("runPostgisQuery", () => {
  it("materializes GeoArrow-backed datasetId layers instead of registering 0 rows", async () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        feature({ id: 1, label: "alpha" }, { type: "Point", coordinates: [10, 20] }),
        feature({ id: 2, label: "beta" }, { type: "Point", coordinates: [11, 21] }),
      ],
    };
    const batch = featureCollectionToGeoArrow(fc);
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);
    const layer = makeVectorLayer("l-geoarrow", "sites", { datasetId });

    const result = await runPostgisQuery("SELECT id, label, geom FROM sites ORDER BY id", [layer]);
    assert.equal(result.rowCount, 2);
    assert.equal(result.rows[0].label, "alpha");
    assert.equal(result.rows[1].label, "beta");
    assert.equal(result.geometryColumn, "geom");
    assert.equal(result.geojson?.features.length, 2);
  });

  it("handles JOIN queries with duplicate column names without ambiguity errors", async () => {
    const layerA = makeVectorLayer("l-a", "left_pts", {
      geojson: {
        type: "FeatureCollection",
        features: [feature({ id: 1, name: "left" }, { type: "Point", coordinates: [0, 0] })],
      },
    });
    const layerB = makeVectorLayer("l-b", "right_pts", {
      geojson: {
        type: "FeatureCollection",
        features: [feature({ id: 1, name: "right" }, { type: "Point", coordinates: [5, 6] })],
      },
    });

    const result = await runPostgisQuery(
      "SELECT a.id, a.name, a.geom, b.id, b.name, b.geom FROM left_pts a JOIN right_pts b ON a.id = b.id",
      [layerA, layerB],
    );
    assert.deepEqual(result.columns, ["id", "name", "geom", "id_2", "name_2", "geom_2"]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].id, 1);
    assert.equal(result.rows[0].name, "left");
    assert.equal(result.rows[0].geom, "POINT(0 0)");
    assert.equal(result.rows[0].id_2, 1);
    assert.equal(result.rows[0].name_2, "right");
    assert.equal(result.geometryColumn, "geom");
    assert.deepEqual(result.geojson?.features[0].geometry, {
      type: "Point",
      coordinates: [0, 0],
    });
  });

  it("registers layers containing an empty-string property key without failing CREATE TABLE", async () => {
    const layer = makeVectorLayer("l-empty-key", "messy", {
      geojson: {
        type: "FeatureCollection",
        features: [feature({ "": "skip-me", name: "ok" }, { type: "Point", coordinates: [1, 2] })],
      },
    });

    const result = await runPostgisQuery("SELECT name, geom FROM messy", [layer]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].name, "ok");
    assert.equal(result.rows[0].geom, "POINT(1 2)");
  });

  it("registers 3D dataset-backed and mixed 2D/3D geometries while preserving SRID 4326", async () => {
    const fc3d: FeatureCollection = {
      type: "FeatureCollection",
      features: [feature({ id: 1 }, { type: "Point", coordinates: [1, 2, 3] })],
    };
    const batch = featureCollectionToGeoArrow(fc3d);
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);
    const layer3d = makeVectorLayer("l-3d", "pts_3d", { datasetId });
    const layer2d = makeVectorLayer("l-2d", "pts_2d", {
      geojson: {
        type: "FeatureCollection",
        features: [feature({ id: 2 }, { type: "Point", coordinates: [4, 5] })],
      },
    });

    const result = await runPostgisQuery("SELECT id, ST_SRID(geom) AS srid, geom FROM pts_3d", [
      layer3d,
      layer2d,
    ]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].srid, 4326);
    assert.equal(result.rows[0].geom, "POINT Z (1 2 3)");
  });

  it("preserves both values when joining duplicate 63-byte column names", async () => {
    const longCol = "x".repeat(63);
    const layerA = makeVectorLayer("l-long-a", "long_a", {
      geojson: {
        type: "FeatureCollection",
        features: [feature({ [longCol]: 11 }, { type: "Point", coordinates: [0, 0] })],
      },
    });
    const layerB = makeVectorLayer("l-long-b", "long_b", {
      geojson: {
        type: "FeatureCollection",
        features: [feature({ [longCol]: 22 }, { type: "Point", coordinates: [1, 1] })],
      },
    });

    const result = await runPostgisQuery(
      `SELECT a."${longCol}", b."${longCol}", a.geom FROM long_a a JOIN long_b b ON true`,
      [layerA, layerB],
    );
    const expectedSecond = `${"x".repeat(61)}_2`;
    assert.deepEqual(result.columns, [longCol, expectedSecond, "geom"]);
    assert.equal(result.rows[0][longCol], 11);
    assert.equal(result.rows[0][expectedSecond], 22);
  });
});
