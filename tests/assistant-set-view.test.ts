import "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FunctionTool } from "@strands-agents/sdk";
import { registerS3UrlSigner, type MapViewState } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";

const { assertPublicSqlRemoteUrls, createHostAssistantTools, resolveSetView } =
  await import("../apps/geolibre-desktop/src/lib/assistant/tools");
const { extractExternalSourceUrls, runSqlQuery } =
  await import("../apps/geolibre-desktop/src/lib/sql-workspace");

const START: MapViewState = {
  center: [0, 0],
  zoom: 2,
  bearing: 10,
  pitch: 20,
  bbox: [-10, -10, 10, 10],
};

describe("resolveSetView", () => {
  it("changes only the fields given", () => {
    assert.deepEqual(resolveSetView(START, { pitch: 45 }), {
      ...START,
      pitch: 45,
    });
  });

  it("clamps zoom and pitch to the same ranges as the MCP set_view", () => {
    const view = resolveSetView(START, { zoom: 30, pitch: 120 });
    assert.equal(view.zoom, 24);
    assert.equal(view.pitch, 85);
    assert.equal(resolveSetView(START, { zoom: -3 }).zoom, 0);
    assert.equal(resolveSetView(START, { pitch: -5 }).pitch, 0);
  });

  it("drops the stale bbox once the center or zoom moves", () => {
    assert.equal(resolveSetView(START, { center: [139.7, 35.7] }).bbox, undefined);
    assert.equal(resolveSetView(START, { zoom: 5 }).bbox, undefined);
    // Rotating or tilting does not change the framed extent.
    assert.deepEqual(resolveSetView(START, { bearing: 90 }).bbox, START.bbox);
  });
});

/** A map engine double that records the camera it was asked to show. */
function fakeEngine(): { engine: MapEngine; applied: MapViewState[] } {
  let view: MapViewState = { ...START };
  const applied: MapViewState[] = [];
  const engine = {
    readView: () => ({ ...view }),
    applyView: async (next: MapViewState) => {
      applied.push(next);
      view = { ...next };
    },
  } as unknown as MapEngine;
  return { engine, applied };
}

function setViewTool(engine: MapEngine | null): FunctionTool {
  const tool = createHostAssistantTools({
    getMapController: () => engine,
  }).find((candidate) => candidate.name === "set_view");
  assert.ok(tool, "set_view is registered as a host tool");
  return tool as FunctionTool;
}

describe("set_view tool", () => {
  it("moves the camera and reports the new and previous view", async () => {
    const { engine, applied } = fakeEngine();
    const result = (await setViewTool(engine).invoke({
      center: [-74, 40.7],
      zoom: 12,
    })) as unknown as { view: MapViewState; previous: MapViewState };
    assert.equal(applied.length, 1);
    assert.deepEqual(applied[0].center, [-74, 40.7]);
    assert.equal(applied[0].zoom, 12);
    // Bearing and pitch were not asked for, so they stay put.
    assert.equal(applied[0].bearing, 10);
    assert.equal(applied[0].pitch, 20);
    assert.deepEqual(result.view, {
      center: [-74, 40.7],
      zoom: 12,
      bearing: 10,
      pitch: 20,
    });
    assert.deepEqual(result.previous, {
      center: [0, 0],
      zoom: 2,
      bearing: 10,
      pitch: 20,
    });
  });

  it("needs at least one camera field", async () => {
    const { engine, applied } = fakeEngine();
    await assert.rejects(() => setViewTool(engine).invoke({}));
    assert.equal(applied.length, 0);
  });

  it("rejects an out-of-range latitude instead of moving somewhere else", async () => {
    const { engine, applied } = fakeEngine();
    await assert.rejects(() => setViewTool(engine).invoke({ center: [40.7, -740] }));
    assert.equal(applied.length, 0);
  });

  it("reports a jump the engine skipped instead of claiming success", async () => {
    // MapController.applyView returns without moving while the map is dragged.
    const engine = {
      readView: () => ({ ...START }),
      applyView: () => undefined,
    } as unknown as MapEngine;
    await assert.rejects(() => setViewTool(engine).invoke({ zoom: 9 }), /did not move/);
  });

  it("succeeds when the camera already shows the requested view", async () => {
    const { engine } = fakeEngine();
    await setViewTool(engine).invoke({ zoom: START.zoom });
  });

  it("treats bearing 360 as the north-up view it already shows", async () => {
    const engine = {
      readView: () => ({ ...START, bearing: 0 }),
      // The engine normalizes 360 back to 0, so the camera reads unchanged.
      applyView: () => undefined,
    } as unknown as MapEngine;
    await setViewTool(engine).invoke({ bearing: 360 });
  });

  it("wraps a world-copy longitude so the reported view is valid input", async () => {
    let view: MapViewState = { ...START, center: [200, 10] };
    const engine = {
      readView: () => ({ ...view }),
      applyView: (next: MapViewState) => {
        view = { ...next };
      },
    } as unknown as MapEngine;
    const result = (await setViewTool(engine).invoke({
      zoom: 6,
    })) as unknown as {
      previous: MapViewState;
    };
    assert.deepEqual(result.previous.center, [-160, 10]);
  });

  it("reports when the map is not ready", async () => {
    await assert.rejects(() => setViewTool(null).invoke({ zoom: 3 }), /not ready/);
  });

  it("never asks for code confirmation", async () => {
    const { engine } = fakeEngine();
    let asked = false;
    const tool = createHostAssistantTools({
      getMapController: () => engine,
      confirmCodeExecution: async () => {
        asked = true;
        return false;
      },
    }).find((candidate) => candidate.name === "set_view") as FunctionTool;
    await tool.invoke({ zoom: 5 });
    assert.equal(asked, false);
  });

  it("blocks private, metadata, and file URLs in assistant run_sql", () => {
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls("SELECT * FROM read_json_auto('http://127.0.0.1:8765/health')"),
      /private\/loopback/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM read_csv('http://169.254.169.254/latest/meta-data/')",
        ),
      /private\/loopback/i,
    );
    assert.throws(
      () => assertPublicSqlRemoteUrls("SELECT * FROM read_parquet('file:///etc/passwd')"),
      /http/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls("SELECT * FROM read_text('http' || '://127.0.0.1:8765/health')"),
      /literal/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM read_parquet(concat('https://', 'example.com/a.parquet'))",
        ),
      /literal/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls("SELECT * FROM read_parquet('hf://datasets/foo/bar.parquet')"),
      /http/i,
    );
    assert.throws(
      () => assertPublicSqlRemoteUrls("SELECT * FROM 's3://127.0.0.1?/x'"),
      /private\/loopback/i,
    );
    // A trailing dot, a single-label name and a home-network name are local too.
    for (const url of [
      "http://localhost.:8765/health",
      "http://gis-server/data.csv",
      "http://printer.home.arpa/data.csv",
    ]) {
      assert.throws(
        () => assertPublicSqlRemoteUrls(`SELECT * FROM read_csv('${url}')`),
        /private\/loopback/i,
        url,
      );
    }
    assert.doesNotThrow(() =>
      assertPublicSqlRemoteUrls("SELECT * FROM read_parquet('s3://public-bucket/data.parquet')"),
    );
    assert.doesNotThrow(() =>
      assertPublicSqlRemoteUrls("SELECT * FROM read_parquet('https://example.com/data.parquet')"),
    );
    assert.doesNotThrow(() =>
      assertPublicSqlRemoteUrls(
        "SELECT * FROM read_parquet(['https://example.com/a.parquet', 'https://example.com/b.parquet'])",
      ),
    );
    // CTE column lists whose names match *_scan must not be mistaken for reader calls.
    assert.doesNotThrow(() =>
      assertPublicSqlRemoteUrls("WITH sample_scan(n) AS (SELECT 1) SELECT n FROM sample_scan"),
    );
    assert.doesNotThrow(() =>
      assertPublicSqlRemoteUrls(
        "WITH sample_scan(n) AS NOT MATERIALIZED (SELECT 1) SELECT n FROM sample_scan",
      ),
    );
    // Genuine *_scan reader calls with non-literal arguments are still rejected.
    assert.throws(
      () => assertPublicSqlRemoteUrls("SELECT * FROM sqlite_scan(col) AS alias"),
      /literal/i,
    );

    // Escaped E'...' URLs, non-HTTP(S) schemes, and GDAL /vsicurl/ paths in
    // decoded string literals must all be rejected.
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM read_json_auto(E'http:\\x2f\\x2f127.0.0.1:8765/health')",
        ),
      /private\/loopback/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM read_csv(E'http:\\u002f\\u002f169.254.169.254/latest/meta-data/')",
        ),
      /private\/loopback/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls("SELECT * FROM read_parquet(E'file:\\x2f\\x2f\\x2fetc/passwd')"),
      /http/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM read_parquet(E's3:\\x2f\\x2fprivate-bucket/data.parquet')",
        ),
      /http/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM ST_Read('/vsicurl/https://example.com/a.geojson')",
        ),
      /vsi/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM ST_Read('/vsizip//vsicurl/https://example.com/a.zip/a.geojson')",
        ),
      /vsi/i,
    );
    assert.throws(
      () =>
        assertPublicSqlRemoteUrls(
          "SELECT * FROM ST_Read(E'\\x2fvsicurl\\x2fhttp:\\x2f\\x2f127.0.0.1:8765/a.geojson')",
        ),
      /vsi/i,
    );
    // Ordinary public URLs containing `/vsicurl/` in their path and non-reader
    // string literals remain allowed.
    assert.doesNotThrow(() =>
      assertPublicSqlRemoteUrls(
        "SELECT * FROM read_json_auto('https://example.com/vsicurl/data.geojson')",
      ),
    );
    assert.doesNotThrow(() => assertPublicSqlRemoteUrls("SELECT '/vsicurl/' AS prefix"));
  });

  it("skips S3 presigning when allowCredentialedCloudUrls is false and validates resolved ST_Read URLs", async () => {
    let presignCalled = false;
    registerS3UrlSigner({
      covers: (bucket) => bucket === "private-bkt" || bucket === "local-minio",
      connections: () => [],
      presign: async (request) => {
        presignCalled = true;
        const host =
          request.bucket === "local-minio"
            ? "http://127.0.0.1:9000/local-minio"
            : `https://${request.bucket}.s3.amazonaws.com`;
        return {
          href: `${host}/${request.key}?X-Amz-Signature=minted`,
          expiresAt: Date.now() + 60_000,
        };
      },
    });
    try {
      const validated: string[] = [];
      await assert.rejects(
        () =>
          runSqlQuery("SELECT * FROM ST_Read('s3://private-bkt/secret.geojson')", [], undefined, {
            allowCredentialedCloudUrls: false,
            validateRemoteUrl: (url) => {
              validated.push(url);
              throw new Error("STOP_AFTER_VALIDATE");
            },
          }),
        /STOP_AFTER_VALIDATE/,
      );
      assert.equal(presignCalled, false, "assistant SQL must not mint SigV4 presigned URLs");
      assert.deepEqual(validated, ["https://private-bkt.s3.amazonaws.com/secret.geojson"]);

      // When credentialed cloud URLs are enabled, validateRemoteUrl still
      // inspects resolved ST_Read URLs (e.g. a local MinIO endpoint).
      const resolvedUrls: string[] = [];
      await assert.rejects(
        () =>
          runSqlQuery("SELECT * FROM ST_Read('s3://local-minio/data.geojson')", [], undefined, {
            allowCredentialedCloudUrls: true,
            validateRemoteUrl: (url) => {
              resolvedUrls.push(url);
              if (new URL(url).hostname === "127.0.0.1") {
                throw new Error("BLOCKED_PRIVATE_RESOLVED");
              }
            },
          }),
        /BLOCKED_PRIVATE_RESOLVED/,
      );
      assert.equal(presignCalled, true);
      assert.deepEqual(resolvedUrls, [
        "http://127.0.0.1:9000/local-minio/data.geojson?X-Amz-Signature=minted",
      ]);

      // Named formatting/parse options (including list-valued options like
      // `nullstr=['NA', 'missing https://...']`) must not be extracted as sources.
      assert.deepEqual(
        extractExternalSourceUrls(
          "SELECT * FROM read_csv('https://example.com/a.csv', nullstr='missing https://example.com/value')",
        ),
        ["https://example.com/a.csv"],
      );
      assert.deepEqual(
        extractExternalSourceUrls(
          "SELECT * FROM read_csv('https://example.com/a.csv', nullstr=['NA', 'missing https://example.com/value'])",
        ),
        ["https://example.com/a.csv"],
      );
      // Table aliases after a reader call must not be extracted as source URLs.
      assert.deepEqual(
        extractExternalSourceUrls(
          "SELECT * FROM read_csv('https://example.com/a.csv') AS \"Data from https://example.com\"",
        ),
        ["https://example.com/a.csv"],
      );
      // Unquoted FROM ONLY modifier keeps relation extraction active.
      assert.deepEqual(
        extractExternalSourceUrls("SELECT * FROM ONLY 'https://example.com/a.csv'"),
        ["https://example.com/a.csv"],
      );
      assert.deepEqual(
        extractExternalSourceUrls("SELECT * FROM 'https://example.com/a.csv'"),
        ["https://example.com/a.csv"],
      );

      // Unknown named parameters fail closed and are still inspected by validateRemoteUrl.
      const unknownNamedValidated: string[] = [];
      await assert.rejects(
        () =>
          runSqlQuery(
            "SELECT * FROM ST_Read('https://example.com/a.geojson', open_options='http://127.0.0.1:8765/internal')",
            [],
            undefined,
            {
              allowCredentialedCloudUrls: false,
              validateRemoteUrl: (url) => {
                unknownNamedValidated.push(url);
                if (url.includes("127.0.0.1")) throw new Error("BLOCKED_UNKNOWN_NAMED_PARAM");
              },
            },
          ),
        /BLOCKED_UNKNOWN_NAMED_PARAM/,
      );
      assert.deepEqual(unknownNamedValidated, [
        "https://example.com/a.geojson",
        "http://127.0.0.1:8765/internal",
      ]);
    } finally {
      registerS3UrlSigner(null);
    }
  });

  it("passes redirect: error and credentials: omit in add_layer_from_url and reports redirect errors clearly", async () => {
    const prevFetch = globalThis.fetch;
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return new Response(JSON.stringify({ type: "FeatureCollection", features: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const addUrlTool = createHostAssistantTools({
        getMapController: () => null,
      }).find((candidate) => candidate.name === "add_layer_from_url") as FunctionTool;
      assert.ok(addUrlTool);
      await addUrlTool.invoke({ url: "https://example.com/public.geojson", name: "Public" });
      assert.equal(capturedInit?.redirect, "error");
      assert.equal(capturedInit?.credentials, "omit");

      // A blocked redirect surfaces an actionable message instead of a raw TypeError.
      globalThis.fetch = (async () => {
        const err = new TypeError("fetch failed");
        (err as { cause?: unknown }).cause = new Error("unexpected redirect");
        throw err;
      }) as typeof fetch;
      await assert.rejects(
        () => addUrlTool.invoke({ url: "https://example.com/short-link.geojson" }),
        /redirect.*final direct URL/i,
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
