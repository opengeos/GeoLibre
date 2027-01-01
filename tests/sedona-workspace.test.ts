import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import {
  clearVectorDatasets,
  DEFAULT_LAYER_STYLE,
  featureCollectionToGeoArrow,
  registerVectorDataset,
  type GeoLibreLayer,
} from "@geolibre/core";
import { Table, tableFromIPC } from "apache-arrow";
import type { Feature, FeatureCollection } from "geojson";
import * as viteHooks from "./helpers/vite-hooks";

const CEREUS_WASM_TEST_URL = "https://geolibre.test/cereusdb_bg.wasm";

// Intercept `@cereusdb/standard/wasm?url` before viteHooks so CereusDB.create
// fetches our test URL, which our fetch stub serves from node_modules.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@cereusdb/standard/wasm?url") {
      return { url: "geolibre-test-cereus:wasm-url", shortCircuit: true };
    }
    return viteHooks.resolve(specifier, context, nextResolve);
  },
  load(url, context, nextLoad) {
    if (url === "geolibre-test-cereus:wasm-url") {
      return {
        format: "module",
        source: `export default ${JSON.stringify(CEREUS_WASM_TEST_URL)};`,
        shortCircuit: true,
      };
    }
    return viteHooks.load(url, context, nextLoad);
  },
});

Object.assign(globalThis, {
  __GEOLIBRE_MAS_BUILD__: false,
});

const wasmBytes = readFileSync(
  path.resolve("node_modules/@cereusdb/standard/dist/wasm/cereusdb_bg.wasm"),
);

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
let nowOffset = 0;

Date.now = () => originalDateNow() + nowOffset;

let sidecarHandler: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === CEREUS_WASM_TEST_URL) {
    return new Response(wasmBytes, {
      status: 200,
      headers: { "content-type": "application/wasm" },
    });
  }
  if (sidecarHandler) {
    return sidecarHandler(url, init);
  }
  if (url.endsWith("/sql/status")) {
    return new Response(JSON.stringify({ available: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  throw new TypeError(`unexpected fetch in test: ${url}`);
}) as typeof fetch;

const { runSedonaQuery } = await import("../apps/geolibre-desktop/src/lib/sedona-workspace");
const { arrowTableToJsonRows } = await import("../apps/geolibre-desktop/src/lib/arrow-json-rows");
const { loadCereusDb } = await import("../apps/geolibre-desktop/src/lib/cereus-loader");
const { CereusDB } = await import("@cereusdb/standard");

afterEach(() => {
  clearVectorDatasets();
  sidecarHandler = null;
  // Advance past SIDECAR_PROBE_TTL_MS so each test probes fresh.
  nowOffset += 10_000;
});

after(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
});

function pointFeature(properties: Record<string, unknown>, coordinates: [number, number]): Feature {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates },
    properties,
  };
}

function makeLayer(id: string, name: string, patch: Partial<GeoLibreLayer>): GeoLibreLayer {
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

describe("runSedonaQuery", () => {
  it("rejects multiple SQL statements", async () => {
    await assert.rejects(
      runSedonaQuery("SELECT 1; SELECT 2", []),
      /Only a single SQL statement is supported/,
    );
  });

  it("materializes GeoArrow-backed datasetId layers in the in-browser CereusDB engine", async () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [
        pointFeature({ id: 1, label: "north" }, [10, 20]),
        pointFeature({ id: 2, label: "south" }, [11, 21]),
      ],
    };
    const batch = featureCollectionToGeoArrow(fc);
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);
    const layer = makeLayer("l-arrow", "sites", { datasetId });

    const result = await runSedonaQuery("SELECT geometry, properties FROM sites", [layer]);
    assert.equal(result.rowCount, 2);
    assert.equal(result.geometryColumn, "geometry");
    assert.equal(result.geojson?.features.length, 2);
    const labels = result.rows.map((row) => row.label).sort();
    assert.deepEqual(labels, ["north", "south"]);
  });

  it("rejects oversized GeoArrow-backed layers before materializing GeoJSON", async () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [pointFeature({ id: 1 }, [0, 0])],
    };
    const batch = featureCollectionToGeoArrow(fc);
    assert.ok(batch);
    // Report > MAX_CEREUS_FEATURES on the batch without allocating 50k+ features;
    // if materializeLayerGeoJson ran first, converting a mismatched batch would
    // either fail differently or convert all features unnecessarily.
    const oversizedBatch = { ...batch, featureCount: 50_001 };
    const datasetId = registerVectorDataset(oversizedBatch);
    const layer = makeLayer("l-huge", "huge_sites", { datasetId });

    await assert.rejects(
      runSedonaQuery("SELECT * FROM huge_sites", [layer]),
      /exceeding the 50000-feature limit/,
    );
  });

  it("handles JOIN queries with duplicate column names in CereusDB", async () => {
    const layerA = makeLayer("l-a", "left_pts", {
      geojson: {
        type: "FeatureCollection",
        features: [pointFeature({ name: "left" }, [0, 0])],
      },
    });
    const layerB = makeLayer("l-b", "right_pts", {
      geojson: {
        type: "FeatureCollection",
        features: [pointFeature({ name: "right" }, [5, 6])],
      },
    });

    const result = await runSedonaQuery(
      "SELECT a.geometry, a.properties, b.geometry, b.properties FROM left_pts a JOIN right_pts b ON true",
      [layerA, layerB],
    );
    assert.equal(result.rowCount, 1);
    assert.equal(result.geometryColumn, "geometry");
    assert.deepEqual(result.columns, ["geometry", "name", "geometry_2", "name_2"]);
    assert.equal(result.rows[0].geometry, "POINT(0 0)");
    assert.equal(result.rows[0].name, "left");
    assert.equal(result.rows[0].name_2, "right");
    assert.deepEqual(result.geojson?.features[0].geometry, {
      type: "Point",
      coordinates: [0, 0],
    });
  });

  it("runs non-geometry queries without wrapping them in a geometry projection", async () => {
    const result = await runSedonaQuery("SELECT 42 AS answer", []);
    assert.equal(result.rowCount, 1);
    assert.equal(result.geometryColumn, null);
    assert.equal(result.geojson, null);
    assert.equal(result.rows[0].answer, 42);
  });

  it("runs a non-geometry query once", async (t) => {
    const sql = t.mock.method(CereusDB.prototype, "sql");
    const sqlJSON = t.mock.method(CereusDB.prototype, "sqlJSON");
    const layer = makeLayer("l-once", "sites", {
      geojson: {
        type: "FeatureCollection",
        features: [pointFeature({ name: "a" }, [0, 0]), pointFeature({ name: "b" }, [1, 1])],
      },
    });
    const statement = "SELECT properties, 1.5 AS score FROM sites";
    const result = await runSedonaQuery(statement, [layer]);

    assert.deepEqual(result.columns, ["name", "score"]);
    assert.deepEqual(result.rows, [
      { name: "a", score: 1.5 },
      { name: "b", score: 1.5 },
    ]);
    const runs = [...sql.mock.calls, ...sqlJSON.mock.calls].filter(
      (call) => call.arguments[0] === statement,
    );
    assert.equal(runs.length, 1);
  });

  it("creates a table without failing on a second run of the statement", async (t) => {
    const sql = t.mock.method(CereusDB.prototype, "sql");
    const result = await runSedonaQuery("CREATE TABLE made_once AS SELECT 1 AS n", []);
    assert.equal(result.rowCount, 0);
    assert.deepEqual(result.columns, []);
    // The next runSedonaQuery drops the table, so look at the engine directly.
    const db = sql.mock.calls[0].this as Awaited<ReturnType<typeof loadCereusDb>>;
    assert.deepEqual(await db.sqlJSON("SELECT n FROM made_once"), [{ n: 1 }]);
  });

  it("falls back to the engine's JSON for types the Arrow reader does not cover", async (t) => {
    const sqlJSON = t.mock.method(CereusDB.prototype, "sqlJSON");
    const cases: [string, Record<string, unknown>][] = [
      ["SELECT named_struct('a', 1) AS s, INTERVAL '1 day' AS i", { s: { a: 1 }, i: "1 days" }],
      ["SELECT CAST(38679552 AS REAL) AS n", { n: 38679552 }],
      ["SELECT CAST('42' AS DECIMAL(76,0)) AS n", { n: 42 }],
    ];
    for (const [statement, row] of cases) {
      const result = await runSedonaQuery(statement, []);
      assert.deepEqual(result.rows, [row], statement);
      const runs = sqlJSON.mock.calls.filter((call) => call.arguments[0] === statement);
      assert.equal(runs.length, 1, statement);
    }
  });

  it("falls back to the engine's JSON when the Arrow result cannot be read", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const sqlJSON = t.mock.method(CereusDB.prototype, "sqlJSON");
    t.mock.method(Table.prototype, "getChildAt", () => {
      throw new Error("unreadable column");
    });
    const statement = "SELECT 42 AS answer";
    const result = await runSedonaQuery(statement, []);
    assert.deepEqual(result.rows, [{ answer: 42 }]);
    const runs = sqlJSON.mock.calls.filter((call) => call.arguments[0] === statement);
    assert.equal(runs.length, 1);
    assert.equal(warn.mock.callCount(), 1);
  });

  it("keeps every digit of a BIGINT past the safe integer range", async () => {
    const result = await runSedonaQuery("SELECT CAST(9007199254740993 AS BIGINT) AS id", []);
    assert.equal(result.rows[0].id, "9007199254740993");
  });

  it("materializes GeoArrow-backed datasetId layers when dispatching to the sidecar", async () => {
    const fc: FeatureCollection = {
      type: "FeatureCollection",
      features: [pointFeature({ id: 7, city: "Knoxville" }, [-83.92, 35.96])],
    };
    const batch = featureCollectionToGeoArrow(fc);
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);
    const layer = makeLayer("l-sidecar", "cities", { datasetId });

    const receivedBodies: Array<{
      sql: string;
      layers: Array<{ name: string; geojson?: FeatureCollection }>;
    }> = [];

    sidecarHandler = async (url, init) => {
      if (url.endsWith("/sql/status")) {
        return new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/sql/run")) {
        receivedBodies.push(
          JSON.parse(String(init?.body ?? "{}")) as (typeof receivedBodies)[number],
        );
        return new Response(
          JSON.stringify({
            columns: ["city"],
            rows: [{ city: "Knoxville" }],
            geometry_column: null,
            geojson: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const result = await runSedonaQuery("SELECT city FROM cities", [layer]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].city, "Knoxville");
    const receivedBody = receivedBodies[0];
    assert.ok(receivedBody);
    assert.equal(receivedBody.layers.length, 1);
    assert.equal(receivedBody.layers[0].name, "cities");
    assert.equal(receivedBody.layers[0].geojson?.features.length, 1);
    assert.equal(receivedBody.layers[0].geojson?.features[0].properties?.city, "Knoxville");
  });
});

describe("arrowTableToJsonRows", () => {
  it("returns the rows sqlJSON returns for the same statement", async () => {
    const db = await loadCereusDb();
    const statements = [
      "SELECT 1 AS a, 2 AS b WHERE false",
      "SELECT * FROM (VALUES (1, NULL, 'x'), (NULL, 2.5, NULL)) t(a, b, c)",
      "SELECT NULL AS n, true AS t, CAST(7 AS SMALLINT) AS s, 'é' AS u",
      "SELECT CAST('NaN' AS DOUBLE) AS n, CAST('inf' AS DOUBLE) AS i, 0.1 + 0.2 AS d",
      "SELECT CAST(0.1 AS DECIMAL(10,2)) AS a, CAST(-12345.678 AS DECIMAL(12,3)) AS b, CAST(5 AS DECIMAL(5,0)) AS c, CAST('42' AS DECIMAL(38,0)) AS d",
      "SELECT DATE '2024-01-02' AS a, DATE '1950-12-31' AS b, DATE '0099-03-04' AS c",
      "SELECT TIMESTAMP '2024-01-02T03:04:05' AS a, TIMESTAMP '2024-01-02T03:04:05.120' AS b, TIMESTAMP '2024-01-02T03:04:05.123456' AS c, TIMESTAMP '1969-12-31T23:59:59.123456789' AS d",
      "SELECT arrow_cast(-1, 'Timestamp(Second, None)') AS a, arrow_cast(-1, 'Timestamp(Millisecond, None)') AS b, arrow_cast(1000001, 'Timestamp(Microsecond, None)') AS c",
      "SELECT arrow_cast('z', 'Dictionary(Int32, Utf8)') AS a, arrow_cast('v', 'Utf8View') AS b, arrow_cast('l', 'LargeUtf8') AS c",
      "SELECT x.v, y.v FROM (SELECT 1 AS v) x, (SELECT 2 AS v) y",
      "SELECT x.v, y.v FROM (SELECT 1 AS v) x, (SELECT CAST(NULL AS INT) AS v) y",
      "SHOW TABLES",
    ];
    for (const statement of statements) {
      const rows = arrowTableToJsonRows(tableFromIPC(await db.sql(statement)));
      assert.ok(rows, statement);
      const plain = JSON.parse(
        JSON.stringify(rows, (_key, value) => (typeof value === "bigint" ? Number(value) : value)),
      );
      assert.deepEqual(plain, await db.sqlJSON(statement), statement);
    }
  });

  it("reads results that arrive in several batches", async () => {
    const db = await loadCereusDb();
    const batch = async (values: string) =>
      tableFromIPC(
        await db.sql(
          `SELECT id, CAST(at AS TIMESTAMP) AS at FROM (VALUES ${values}) t(id, at) ORDER BY id`,
        ),
      );
    const table = (await batch("(1, '2024-01-02T03:04:05'), (2, NULL)")).concat(
      await batch("(3, '2024-01-02T03:04:05.5'), (4, '2025-06-07T08:09:10')"),
    );
    assert.equal(table.batches.length, 2);
    assert.deepEqual(arrowTableToJsonRows(table), [
      { id: 1n, at: "2024-01-02T03:04:05" },
      { id: 2n },
      { id: 3n, at: "2024-01-02T03:04:05.500" },
      { id: 4n, at: "2025-06-07T08:09:10" },
    ]);
    assert.deepEqual(arrowTableToJsonRows(table.slice(2)), [
      { id: 3n, at: "2024-01-02T03:04:05.500" },
      { id: 4n, at: "2025-06-07T08:09:10" },
    ]);
    assert.deepEqual(arrowTableToJsonRows(table.slice(3)), [{ id: 4n, at: "2025-06-07T08:09:10" }]);
  });

  it("returns null for a type or value it does not cover", async () => {
    const db = await loadCereusDb();
    for (const expression of [
      "named_struct('a', 1)",
      "arrow_cast('abc', 'Binary')",
      "INTERVAL '1 day'",
      "TIME '03:04:05'",
      "arrow_cast(1, 'Float16')",
      "CAST(1.1 AS REAL)",
      "CAST('42' AS DECIMAL(76,0))",
      "arrow_cast('2024-01-02', 'Date64')",
      "arrow_cast(1704164645, 'Timestamp(Second, Some(\"+02:00\"))')",
      "arrow_cast(4000000, 'Date32')",
    ]) {
      const table = tableFromIPC(await db.sql(`SELECT ${expression} AS c`));
      assert.equal(arrowTableToJsonRows(table), null, expression);
    }
  });
});
