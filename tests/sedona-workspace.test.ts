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
