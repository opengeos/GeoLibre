import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  abortAllWarehouseLayerRequests,
  approveWarehouseAutoRefresh,
  beginWarehouseLayerRequest,
  buildWarehouseErrorMetadata,
  buildWarehouseSuccessMetadata,
  clampWarehouseRowLimit,
  clearAllWarehouseSessionTokens,
  clearWarehouseAutoRefreshApprovals,
  clearWarehouseBearerToken,
  clearWarehouseSessionToken,
  compileWarehousePreviewSql,
  createHttpWarehouseTransport,
  DEFAULT_WAREHOUSE_ROW_LIMIT,
  executeManualWarehouseRefresh,
  getInflightWarehouseLayerIds,
  getWarehouseBearerToken,
  getWarehouseLayerLifecycleState,
  getWarehouseSessionStateVersion,
  getWarehouseSessionToken,
  hasInflightWarehouseLayerRequest,
  isCurrentWarehouseLayerRequest,
  isSecureWarehouseTokenEndpoint,
  isValidWarehouseEndpointUrl,
  isWarehouseAutoRefreshApproved,
  MAX_WAREHOUSE_ROW_LIMIT,
  parseWarehouseMetadata,
  parseWarehouseResponseRows,
  pruneWarehouseAutoRefreshApprovals,
  pruneWarehouseSessionTokens,
  revokeWarehouseAutoRefresh,
  runHttpWarehousePushdown,
  sanitizeWarehouseErrorMessage,
  setWarehouseBearerToken,
  setWarehouseSessionToken,
  subscribeWarehouseSessionState,
  viewportBoundsToWarehouseBBox,
} from "../apps/geolibre-desktop/src/lib/warehouse-client";

afterEach(() => {
  clearAllWarehouseSessionTokens();
  clearWarehouseAutoRefreshApprovals();
});

describe("warehouse-client", () => {
  it("manages in-memory session tokens without persisting secrets", () => {
    setWarehouseSessionToken("layer-1", "  secret-token  ");
    assert.equal(getWarehouseSessionToken("layer-1"), "secret-token");
    setWarehouseSessionToken("layer-1", "   ");
    assert.equal(getWarehouseSessionToken("layer-1"), undefined);

    setWarehouseSessionToken("layer-2", "tok-2");
    clearWarehouseSessionToken("layer-2");
    assert.equal(getWarehouseSessionToken("layer-2"), undefined);

    setWarehouseSessionToken("keep", "t1", "https://a.example.com/query");
    setWarehouseSessionToken("drop", "t2", "https://b.example.com/query");
    // Origin binding refuses forwarding a token to a different gateway host.
    assert.equal(getWarehouseSessionToken("keep", "https://a.example.com/v2/sql"), "t1");
    assert.equal(getWarehouseSessionToken("keep", "https://evil.example.com/query"), undefined);
    pruneWarehouseSessionTokens(new Set(["keep"]));
    assert.equal(getWarehouseSessionToken("keep"), "t1");
    assert.equal(getWarehouseSessionToken("drop"), undefined);

    const approvedMeta = {
      config: {
        dialect: "bigquery" as const,
        table: "p.d.t",
        geometryColumn: "geom",
        endpointUrl: "https://a.example.com/query",
      },
      mode: "features" as const,
      limit: 5000,
    };
    approveWarehouseAutoRefresh("keep", approvedMeta);
    assert.equal(isWarehouseAutoRefreshApproved("keep", approvedMeta), true);
    assert.equal(
      isWarehouseAutoRefreshApproved("keep", {
        ...approvedMeta,
        config: { ...approvedMeta.config, endpointUrl: "https://evil.example.com/query" },
      }),
      false,
    );
    // Changing table/query settings or SQL-affecting options under the same origin must invalidate approval.
    assert.equal(
      isWarehouseAutoRefreshApproved("keep", {
        ...approvedMeta,
        config: { ...approvedMeta.config, table: "p.d.secrets" },
      }),
      false,
    );
    assert.equal(
      isWarehouseAutoRefreshApproved("keep", {
        ...approvedMeta,
        config: { ...approvedMeta.config, h3RoutinePrefix: "other_project.routines" },
      }),
      false,
    );
    assert.equal(
      isWarehouseAutoRefreshApproved("keep", {
        ...approvedMeta,
        config: { ...approvedMeta.config, latitudeColumn: "lat" },
      }),
      false,
    );
    assert.equal(
      isWarehouseAutoRefreshApproved("keep", {
        ...approvedMeta,
        config: { ...approvedMeta.config, srid: 3857 },
      }),
      false,
    );
    pruneWarehouseAutoRefreshApprovals(new Set(["other"]));
    assert.equal(isWarehouseAutoRefreshApproved("keep", approvedMeta), false);
  });

  it("refuses sending bearer tokens over cleartext non-loopback HTTP", async () => {
    assert.equal(isSecureWarehouseTokenEndpoint("https://sql.example.com/query"), true);
    assert.equal(isSecureWarehouseTokenEndpoint("http://localhost:8080/query"), true);
    assert.equal(isSecureWarehouseTokenEndpoint("http://127.0.0.1:8080/query"), true);
    assert.equal(isSecureWarehouseTokenEndpoint("http://sql.example.com/query"), false);

    const transport = createHttpWarehouseTransport({
      bearerToken: "secret-jwt",
      fetchImpl: (async () => new Response("[]", { status: 200 })) as unknown as typeof fetch,
    });
    await assert.rejects(
      () =>
        transport(
          {
            dialect: "bigquery",
            sql: "SELECT 1",
            mode: "features",
            bbox: { west: 0, south: 0, east: 1, north: 1 },
            limit: 10,
          },
          {
            dialect: "bigquery",
            table: "p.d.t",
            geometryColumn: "geom",
            endpointUrl: "http://sql.example.com/query",
          },
        ),
      /endpoint URL|cleartext HTTP/i,
    );
  });

  it("validates endpoint URLs and clamps row limits", () => {
    assert.equal(isValidWarehouseEndpointUrl("https://sql.example.com/query"), true);
    assert.equal(isValidWarehouseEndpointUrl("http://127.0.0.1:8080/sql"), true);
    assert.equal(isValidWarehouseEndpointUrl("javascript:alert(1)"), false);
    assert.equal(isValidWarehouseEndpointUrl("not-a-url"), false);

    assert.equal(clampWarehouseRowLimit(undefined), DEFAULT_WAREHOUSE_ROW_LIMIT);
    assert.equal(clampWarehouseRowLimit("0"), 1);
    assert.equal(clampWarehouseRowLimit(9999999), MAX_WAREHOUSE_ROW_LIMIT);
    assert.equal(clampWarehouseRowLimit("2500"), 2500);
  });

  it("converts map bounds to safe WGS84 bboxes including antimeridian wrap", () => {
    assert.deepEqual(viewportBoundsToWarehouseBBox(null), {
      west: -180,
      south: -85,
      east: 180,
      north: 85,
    });
    assert.deepEqual(viewportBoundsToWarehouseBBox([-122.5, 37.7, -122.3, 37.85]), {
      west: -122.5,
      south: 37.7,
      east: -122.3,
      north: 37.85,
    });
    // Crossing antimeridian (west > east) or unwrapped east > 180 safely widens to full span
    const wrapped = viewportBoundsToWarehouseBBox([170, -20, -170, 20]);
    assert.equal(wrapped.west, -180);
    assert.equal(wrapped.east, 180);
    const unwrapped = viewportBoundsToWarehouseBBox([170, -20, 190, 20]);
    assert.equal(unwrapped.west, -180);
    assert.equal(unwrapped.east, 180);
  });

  it("normalizes array, envelope, and GeoJSON FeatureCollection payloads", () => {
    assert.equal(parseWarehouseResponseRows([{ lon: 1, lat: 2 }]).length, 1);
    assert.equal(parseWarehouseResponseRows({ rows: [{ lon: 1, lat: 2 }] }).length, 1);
    assert.equal(parseWarehouseResponseRows({ data: [{ lon: 1, lat: 2 }] }).length, 1);
    assert.equal(parseWarehouseResponseRows({ results: [{ lon: 1, lat: 2 }] }).length, 1);

    const fcRows = parseWarehouseResponseRows({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "f1",
          properties: { score: 42 },
          geometry: { type: "Point", coordinates: [-73.98, 40.75] },
        },
      ],
    });
    assert.equal(fcRows.length, 1);
    assert.equal(fcRows[0].score, 42);
    assert.deepEqual(fcRows[0].geometry, { type: "Point", coordinates: [-73.98, 40.75] });
  });

  it("compiles SQL preview and executes HTTP pushdown queries", async () => {
    const config = {
      dialect: "bigquery" as const,
      table: "my_proj.geo.buildings",
      geometryColumn: "geom",
      endpointUrl: "https://gateway.example.com/query",
    };
    const preview = compileWarehousePreviewSql(config, {
      bbox: { west: -74.1, south: 40.6, east: -73.9, north: 40.8 },
      zoom: 12,
      mode: "h3",
      aggregation: "count",
      limit: 500,
    });
    assert.equal(preview.error, undefined);
    assert.match(preview.sql ?? "", /SELECT/);

    let capturedAuth: string | undefined;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization;
      return new Response(
        JSON.stringify({
          rows: [
            {
              cell_id: "892a100d2c7ffff",
              metric_value: 17,
              geometry: JSON.stringify({ type: "Point", coordinates: [-73.99, 40.74] }),
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const result = await runHttpWarehousePushdown(
      config,
      {
        bbox: { west: -74.1, south: 40.6, east: -73.9, north: 40.8 },
        zoom: 12,
        mode: "h3",
        aggregation: "count",
        limit: 500,
      },
      { bearerToken: "my-jwt", fetchImpl: mockFetch },
    );

    assert.equal(capturedAuth, "Bearer my-jwt");
    assert.equal(result.rowCount, 1);
    assert.equal(result.geojson.features.length, 1);
    assert.equal(result.geojson.features[0].id, "892a100d2c7ffff");
  });

  it("rejects HTTP errors from the SQL gateway", async () => {
    const transport = createHttpWarehouseTransport({
      fetchImpl: (async () =>
        new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch,
    });
    await assert.rejects(
      () =>
        transport(
          {
            dialect: "snowflake",
            sql: "SELECT 1",
            mode: "features",
            bbox: { west: 0, south: 0, east: 1, north: 1 },
            limit: 10,
          },
          {
            dialect: "snowflake",
            table: "db.sch.tbl",
            geometryColumn: "geom",
            endpointUrl: "https://gateway.example.com/query",
          },
        ),
      /HTTP 401/,
    );
  });

  it("redacts the credential it sent wherever the gateway echoes it", async () => {
    const secret = "sk_live_abc123XYZ";
    const failedRequestError = async (
      bearerToken: string,
      respond: (sentAuthorization: string) => string,
      contentType = "text/plain",
    ): Promise<string> => {
      const transport = createHttpWarehouseTransport({
        bearerToken,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const sent = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
          return new Response(respond(sent), {
            status: 401,
            headers: { "Content-Type": contentType },
          });
        }) as unknown as typeof fetch,
      });
      try {
        await transport(
          {
            dialect: "snowflake",
            sql: "SELECT 1",
            mode: "features",
            bbox: { west: 0, south: 0, east: 1, north: 1 },
            limit: 10,
          },
          {
            dialect: "snowflake",
            table: "db.sch.tbl",
            geometryColumn: "geom",
            endpointUrl: "https://gateway.example.com/query",
          },
        );
      } catch (err) {
        // The transport's own message, not re-sanitized, so a gap in the
        // transport's redaction cannot be hidden by the sanitizer.
        return err instanceof Error ? err.message : String(err);
      }
      return assert.fail("the gateway's 401 should reject");
    };

    // A token typed with its own scheme is sent as typed; the echoed header
    // keeps the scheme and loses the credential.
    assert.equal(
      await failedRequestError(`Token ${secret}`, (sent) => `Received Authorization: ${sent}`),
      "Warehouse query failed (HTTP 401): Received Authorization: Token [redacted]",
    );
    // An echo with no header name or scheme in front of it.
    assert.equal(
      await failedRequestError(secret, (sent) => `Invalid key ${sent.replace("Bearer ", "")}`),
      "Warehouse query failed (HTTP 401): Invalid key [redacted]",
    );
    // A secret with a space in it has no scheme to strip, so it goes whole.
    assert.equal(
      await failedRequestError("open sesame", (sent) => `Received Authorization: ${sent}`),
      "Warehouse query failed (HTTP 401): Received Authorization: [redacted]",
    );
    // A JSON field under an ordinary key, plain and with an escape in it.
    const json = await failedRequestError(
      `ApiKey ${secret}`,
      () => JSON.stringify({ detail: `key ${secret} expired` }),
      "application/json",
    );
    assert.equal(json, 'Warehouse query failed (HTTP 401): {"detail":"key [redacted] expired"}');
    const escaped = await failedRequestError(
      secret,
      () => `{"detail":"key ${secret.replaceAll("_", "\\u005f")} expired"}`,
      "application/json",
    );
    assert.equal(escaped, 'Warehouse query failed (HTTP 401): {"detail":"key [redacted] expired"}');
    // JSON writes a quote or a backslash in the credential escaped.
    const quoted = 'sk_live_"abc\\XYZ';
    assert.equal(
      await failedRequestError(
        quoted,
        () => JSON.stringify({ detail: `key ${quoted} expired` }),
        "application/json",
      ),
      'Warehouse query failed (HTTP 401): {"detail":"key [redacted] expired"}',
    );
    // Past the 240-character cut, no clipped prefix of it is left behind.
    const clipped = await failedRequestError(secret, () => `${"x".repeat(230)} ${secret}`);
    assert.equal(clipped.includes("sk_live"), false);
    // Percent-encoded, as a redirect URL or a form body carries it.
    const encodable = "sk_live/abc+XYZ=";
    assert.equal(
      await failedRequestError(
        encodable,
        () => `Retry at https://gateway.example.com/login?next=${encodeURIComponent(encodable)}`,
      ),
      "Warehouse query failed (HTTP 401): Retry at https://gateway.example.com/login?next=[redacted]",
    );
    assert.equal(
      await failedRequestError("ApiKey open sesame", () => "Rejected form: user=me&k=open+sesame"),
      "Warehouse query failed (HTTP 401): Rejected form: user=me&k=[redacted]",
    );
    // A token with a tab and no space is sent after "Bearer", so its first
    // word is part of the secret, not a scheme.
    assert.equal(
      await failedRequestError("Token\tabc123", () => "Invalid key Token\tabc123"),
      "Warehouse query failed (HTTP 401): Invalid key [redacted]",
    );
    // A large error page keeps its detail.
    const large = await failedRequestError(secret, () => `${secret} ${"x".repeat(300_000)}`);
    assert.match(large, /HTTP 401\): \[redacted\] x/);
    // A long token echoed in a long run of itself, overlapping at every
    // start, is redacted whole, and a body of near-copies that fail at the
    // last character is searched in linear time (a backtracking search would
    // take seconds on each).
    assert.equal(
      await failedRequestError("a".repeat(4096), () => "a".repeat(250_000)),
      "Warehouse query failed (HTTP 401): [redacted]",
    );
    assert.equal(
      await failedRequestError(`${"a".repeat(4095)}b`, () => `${"a".repeat(1_000_000)}%61`),
      `Warehouse query failed (HTTP 401): ${"a".repeat(240)}`,
    );
    // A token with an astral character is matched whole, in plain text and
    // in JSON.
    assert.equal(
      await failedRequestError("ab\u{1F600}cd-secret", () => "Invalid key ab\u{1F600}cd-secret"),
      "Warehouse query failed (HTTP 401): Invalid key [redacted]",
    );
    assert.equal(
      await failedRequestError(
        "ab\u{1F600}cd-secret",
        () => JSON.stringify({ detail: "key ab\u{1F600}cd-secret expired" }),
        "application/json",
      ),
      'Warehouse query failed (HTTP 401): {"detail":"key [redacted] expired"}',
    );
    // A body too large to search for the credential loses its detail.
    assert.equal(
      await failedRequestError(secret, () => "x".repeat(3_000_000)),
      "Warehouse query failed (HTTP 401).",
    );
    // Non-ASCII characters of a percent-encoded copy are matched by their
    // UTF-8 bytes, whether escaped or left as they are around the escapes.
    const accented = "p\u00e9\u4e2d\u{1F600}-secret+x";
    assert.equal(
      await failedRequestError(accented, () => `Retry ?k=${encodeURIComponent(accented)} later`),
      "Warehouse query failed (HTTP 401): Retry ?k=[redacted] later",
    );
    assert.equal(
      await failedRequestError(
        accented,
        () => "Retry ?k=p\u00e9%E4%B8%AD\u{1F600}%2Dsecret%2Bx later",
      ),
      "Warehouse query failed (HTTP 401): Retry ?k=[redacted] later",
    );
    // JSON inside an HTML page may escape `/` as `\/`.
    assert.equal(
      await failedRequestError(
        "sk_live/abc",
        () => '<html><script>var e={"key":"sk_live\\/abc"}</script></html>',
        "text/html",
      ),
      'Warehouse query failed (HTTP 401): <html><script>var e={"key":"[redacted]"}</script></html>',
    );
    // An encoder may escape more than encodeURIComponent does (`*` as %2A).
    assert.equal(
      await failedRequestError("sk_live*abc", () => "Rejected k=sk%5Flive%2Aabc"),
      "Warehouse query failed (HTTP 401): Rejected k=[redacted]",
    );
    // A long all-digit token echoed as a JSON number is rounded by parsing,
    // so the copy can't be matched after it; the detail is omitted instead.
    assert.equal(
      await failedRequestError(
        "12345678901234567",
        () => '{"detail":12345678901234567}',
        "application/json",
      ),
      "Warehouse query failed (HTTP 401).",
    );
    // Percent escapes with lowercase or mixed-case hex digits.
    assert.equal(
      await failedRequestError(
        encodable,
        () => "Retry at https://gateway.example.com/login?next=sk_live%2fabc%2BXYZ%3d",
      ),
      "Warehouse query failed (HTTP 401): Retry at https://gateway.example.com/login?next=[redacted]",
    );
    // URLSearchParams also escapes !'()~, which encodeURIComponent leaves.
    const formSecret = "sk_live!abc~XYZ'()";
    assert.equal(
      await failedRequestError(
        formSecret,
        () => `Rejected form: ${new URLSearchParams([["k", formSecret]]).toString()}`,
      ),
      "Warehouse query failed (HTTP 401): Rejected form: k=[redacted]",
    );
    // Several patterns that cut one credential into pieces leave no piece of
    // it between their markers.
    const pieces = await failedRequestError(
      "Token pre?token=one&nonce=secret-middle&token=two&tail=end",
      (sent) => `Rejected ${sent}`,
    );
    assert.equal(pieces, "Warehouse query failed (HTTP 401): Rejected Token [redacted]");
    // Only characters of a real copy of the credential go: text next to a
    // marker that merely looks like a piece of the token stays.
    assert.equal(
      await failedRequestError("Token hello world", () => "Rejected Bearer abc world peace"),
      "Warehouse query failed (HTTP 401): Rejected Bearer [redacted] world peace",
    );
    // The patterns run before the sent credential is replaced. Replaced first,
    // a one-word token inside a header name would hide the value after it.
    assert.equal(
      await failedRequestError("Key", () => "Upstream rejected X-Api-Key: upstream-secret-99"),
      "Warehouse query failed (HTTP 401): Upstream rejected X-Api-[redacted]: [redacted]",
    );
    // A pattern that stops at a space can end inside a spaced credential, and
    // the rest of the credential goes with it...
    assert.equal(
      await failedRequestError(
        `Token token=${secret}, nonce=n0nce`,
        (sent) => `Received Authorization: ${sent}`,
      ),
      "Warehouse query failed (HTTP 401): Received Authorization: Token [redacted]",
    );
    // ...or start inside one, here at the JWT after a first word that is not a
    // scheme, and the start of the credential goes with it.
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl";
    assert.equal(
      await failedRequestError(`Splunk ${jwt}`, (sent) => `Rejected ${sent}`),
      "Warehouse query failed (HTTP 401): Rejected [redacted-jwt]",
    );
    // The markers stay whole, though this token is part of one.
    assert.equal(
      await failedRequestError("act", () => `Upstream rejected ${jwt}`),
      "Warehouse query failed (HTTP 401): Upstream rejected [redacted-jwt]",
    );
    // A header echoed inside a JSON field keeps the fields after it.
    assert.equal(
      await failedRequestError(
        secret,
        () => JSON.stringify({ error: "Authorization: Token upstream-1", detail: "retry later" }),
        "application/json",
      ),
      'Warehouse query failed (HTTP 401): {"error":"Authorization: Token [redacted]","detail":"retry later"}',
    );
    // In a plain-text body the quote is part of the upstream credential.
    assert.equal(
      await failedRequestError(secret, () => 'Upstream rejected Authorization: Bearer ab"}suffix'),
      "Warehouse query failed (HTTP 401): Upstream rejected Authorization: Bearer [redacted]",
    );

    // Echoed headers under other schemes, or none, are redacted even when the
    // credential is not one this client sent.
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Authorization: Token abc123 rejected"),
      "HTTP 401: Authorization: Token [redacted] rejected",
    );
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Proxy-Authorization: ApiKey a1b2== rejected"),
      "HTTP 401: Proxy-Authorization: ApiKey [redacted] rejected",
    );
    // A first word that is not a known scheme is redacted with the word after
    // it, since it may be an unknown scheme (any HTTP token, digits included).
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Authorization: sk_live_abc123 rejected"),
      "HTTP 401: Authorization: [redacted]",
    );
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Authorization: Custom2 s3cr3t-value rejected"),
      "HTTP 401: Authorization: [redacted] rejected",
    );
    // A Digest parameter list goes whole, response included.
    assert.equal(
      sanitizeWarehouseErrorMessage(
        'HTTP 401: Authorization: Digest username="me", realm="r", nonce="n1", response="6629fae4" rejected',
      ),
      "HTTP 401: Authorization: Digest [redacted] rejected",
    );
    // Inside JSON the value ends before a non-string array item too.
    assert.equal(
      sanitizeWarehouseErrorMessage(
        '{"detail":["Authorization: Bearer upstream-1",42],"retry":"later"}',
      ),
      '{"detail":["Authorization: Bearer [redacted]",42],"retry":"later"}',
    );
    // A header rule stays on its line, so the next header keeps its name and
    // its own rule redacts it.
    assert.equal(
      sanitizeWarehouseErrorMessage("Authorization: abc123\nX-Api-Key: upstream-secret-99"),
      "Authorization: [redacted]\nX-Api-Key: [redacted]",
    );
    assert.equal(
      sanitizeWarehouseErrorMessage("upstream Bearer\nX-Api-Key: upstream-secret-99"),
      "upstream Bearer\nX-Api-Key: [redacted]",
    );
    assert.equal(
      sanitizeWarehouseErrorMessage("upstream Basic\ndXNlcjpwYXNz rejected"),
      "upstream Basic\n[redacted] rejected",
    );
    assert.equal(
      sanitizeWarehouseErrorMessage('{"error":"Cookie: sid=abc","detail":"retry later"}'),
      '{"error":"Cookie: [redacted]","detail":"retry later"}',
    );
    assert.equal(
      sanitizeWarehouseErrorMessage("upstream Bearer\n\nupstream-secret-99 rejected"),
      "upstream Bearer\n\n[redacted] rejected",
    );
    // A bare Bearer at the end of a line takes the first word of the next.
    assert.equal(
      sanitizeWarehouseErrorMessage("upstream Bearer\nupstream-secret-99 rejected"),
      "upstream Bearer\n[redacted] rejected",
    );
    // In plain text a quote does not end the value, under either rule, even
    // where it would close a JSON string.
    for (const value of ['ab"c,def', 'ab"}suffix', 'ab"]suffix', 'ab",42suffix', 'ab","suffix']) {
      assert.equal(
        sanitizeWarehouseErrorMessage(`HTTP 401: Authorization: Bearer ${value} rejected`),
        "HTTP 401: Authorization: Bearer [redacted] rejected",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage(`HTTP 401: upstream Bearer ${value} rejected`),
        "HTTP 401: upstream Bearer [redacted] rejected",
      );
    }
    // A first word that is not a known scheme may be the credential, or an
    // unknown scheme in front of it, so it goes with the word after it.
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Authorization: abcdef rejected"),
      "HTTP 401: Authorization: [redacted]",
    );
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Authorization: Splunk 3f2a-77 rejected"),
      "HTTP 401: Authorization: [redacted] rejected",
    );
    // Ordinary text after the header name goes the same way, which is the
    // safe side for a secret filter.
    assert.equal(
      sanitizeWarehouseErrorMessage("HTTP 401: Missing Authorization: header required"),
      "HTTP 401: Missing Authorization: [redacted]",
    );
    // Inside JSON the value ends at the quote that closes its string, after
    // the Bearer rule too, and a quote inside the credential stays part of it.
    assert.equal(
      sanitizeWarehouseErrorMessage('{"error":"Authorization: Bearer abc123","detail":"x"}'),
      '{"error":"Authorization: Bearer [redacted]","detail":"x"}',
    );
    assert.equal(
      sanitizeWarehouseErrorMessage('{"error":"Authorization: Token ab\\"c1","detail":"x"}'),
      '{"error":"Authorization: Token [redacted]","detail":"x"}',
    );
    assert.equal(
      sanitizeWarehouseErrorMessage('HTTP 401: Authorization: Token ab"c1 rejected'),
      "HTTP 401: Authorization: Token [redacted] rejected",
    );
  });

  it("leaves no piece of the sent credential across random echoes", async () => {
    // A small seeded PRNG keeps the cases the same on every run.
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.~+/=?&:";
    const contexts = [
      (v: string) => `Received Authorization: ${v} rejected`,
      (v: string) => `Invalid key ${v}`,
      (v: string) => `Retry at https://gateway.example.com/login?token=${v}&next=1`,
      (v: string) => `Upstream said Bearer ${v}, giving up`,
      (v: string) => `X-Api-Key: ${v}`,
      (v: string) => `${"x".repeat(Math.floor(random() * 260))} ${v} tail`,
    ];
    for (let round = 0; round < 200; round += 1) {
      const length = 12 + Math.floor(random() * 20);
      let secret = "";
      for (let k = 0; k < length; k += 1) secret += pick([...alphabet]);
      if (random() < 0.3) secret = `${secret.slice(0, 6)} ${secret.slice(6)}`;
      const scheme = pick(["", "Token ", "ApiKey ", "Splunk "]);
      const bearerToken = `${scheme}${secret}`.trim();
      const sent = bearerToken.includes(" ") ? bearerToken : `Bearer ${bearerToken}`;
      const echoed = pick([sent, bearerToken, secret.trim()]);
      const body = pick(contexts)(echoed);
      const transport = createHttpWarehouseTransport({
        bearerToken,
        fetchImpl: (async () =>
          new Response(body, {
            status: 401,
            headers: { "Content-Type": "text/plain" },
          })) as unknown as typeof fetch,
      });
      let message = "";
      await assert.rejects(
        transport(
          {
            dialect: "snowflake",
            sql: "SELECT 1",
            mode: "features",
            bbox: { west: 0, south: 0, east: 1, north: 1 },
            limit: 10,
          },
          {
            dialect: "snowflake",
            table: "db.sch.tbl",
            geometryColumn: "geom",
            endpointUrl: "https://gateway.example.com/query",
          },
        ),
        (err: unknown) => {
          message = err instanceof Error ? err.message : String(err);
          return true;
        },
      );
      // No run of 6 characters of any word of the secret survives.
      for (const word of secret.trim().split(/\s+/)) {
        for (let start = 0; start + 6 <= word.length; start += 1) {
          const piece = word.slice(start, start + 6);
          assert.equal(
            message.includes(piece),
            false,
            `round ${round}: "${piece}" of ${JSON.stringify(bearerToken)} survived in ${message}`,
          );
        }
      }
    }
  });

  it("does not quote a non-JSON success body in the parse error", async () => {
    const secret = "sk_live_abc123XYZ";
    const transport = createHttpWarehouseTransport({
      bearerToken: secret,
      fetchImpl: (async () =>
        new Response(`${secret} is not a valid session`, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        })) as unknown as typeof fetch,
    });
    await assert.rejects(
      transport(
        {
          dialect: "snowflake",
          sql: "SELECT 1",
          mode: "features",
          bbox: { west: 0, south: 0, east: 1, north: 1 },
          limit: 10,
        },
        {
          dialect: "snowflake",
          table: "db.sch.tbl",
          geometryColumn: "geom",
          endpointUrl: "https://gateway.example.com/query",
        },
      ),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        assert.equal(message.includes("sk_live"), false);
        assert.match(message, /not valid JSON/);
        return true;
      },
    );
  });

  it("safely parses persisted warehouse layer metadata", () => {
    assert.equal(parseWarehouseMetadata(undefined), null);
    assert.equal(
      parseWarehouseMetadata({ warehousePushdown: { config: { dialect: "unknown" } } }),
      null,
    );

    const parsed = parseWarehouseMetadata({
      warehousePushdown: {
        config: {
          dialect: "motherduck",
          table: "nyc_taxi",
          geometryColumn: "geom",
          endpointUrl: "https://md.example.com/sql",
        },
        mode: "h3",
        aggregation: "avg",
        metricColumn: "fare",
        limit: 1200,
        autoViewportRefresh: true,
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.config.dialect, "motherduck");
    assert.equal(parsed.mode, "h3");
    assert.equal(parsed.aggregation, "avg");
    assert.equal(parsed.limit, 1200);
    assert.equal(parsed.autoViewportRefresh, true);

    const parsedWithInspection = parseWarehouseMetadata({
      warehousePushdown: {
        config: {
          dialect: "bigquery",
          table: "p.d.t",
          geometryColumn: "geom",
          endpointUrl: "https://bq.example.com/sql",
        },
        mode: "features",
        limit: 500,
        autoViewportRefresh: true,
        lastSql: "SELECT * FROM p.d.t",
        lastRowCount: 42,
        lastError: "HTTP 401 Unauthorized",
        lastSyncedAt: "2026-06-01T12:00:00.000Z",
      },
    });
    assert.ok(parsedWithInspection);
    assert.equal(parsedWithInspection.lastSql, "SELECT * FROM p.d.t");
    assert.equal(parsedWithInspection.lastRowCount, 42);
    assert.equal(parsedWithInspection.lastError, "HTTP 401 Unauthorized");
    assert.equal(parsedWithInspection.lastSyncedAt, "2026-06-01T12:00:00.000Z");
  });

  it("tracks warehouse lifecycle state, re-approval, bearer tokens, and manual refresh metadata", async () => {
    const notifications: number[] = [];
    const unsubscribe = subscribeWarehouseSessionState(() => {
      notifications.push(getWarehouseSessionStateVersion());
    });
    try {
      const layer = {
        id: "wh-layer-1",
        metadata: {
          warehousePushdown: {
            config: {
              dialect: "bigquery",
              table: "proj.ds.places",
              geometryColumn: "geom",
              endpointUrl: "https://gateway.example.com/sql",
            },
            mode: "features",
            limit: 1000,
            autoViewportRefresh: true,
          },
        },
      };

      // After project reopen: autoViewportRefresh is true, but not yet approved in this session
      const reopened = getWarehouseLayerLifecycleState(layer);
      assert.ok(reopened);
      assert.equal(reopened.autoRefreshPendingApproval, true);
      assert.equal(reopened.autoRefreshApproved, false);
      assert.equal(reopened.hasSessionToken, false);

      // Setting an in-memory bearer token notifies subscribers without touching layer metadata
      setWarehouseBearerToken(layer.id, "session-jwt", "https://gateway.example.com/sql");
      assert.equal(
        getWarehouseBearerToken(layer.id, "https://gateway.example.com/sql"),
        "session-jwt",
      );
      assert.equal(getWarehouseLayerLifecycleState(layer)?.hasSessionToken, true);
      assert.ok(notifications.length >= 1);

      // Approving auto-refresh transitions pending -> approved
      approveWarehouseAutoRefresh(layer.id, reopened.metadata);
      const approved = getWarehouseLayerLifecycleState(layer);
      assert.equal(approved?.autoRefreshPendingApproval, false);
      assert.equal(approved?.autoRefreshApproved, true);

      // Revoking returns it to pending approval
      revokeWarehouseAutoRefresh(layer.id);
      assert.equal(getWarehouseLayerLifecycleState(layer)?.autoRefreshPendingApproval, true);

      // Manual refresh works even while auto-refresh is unapproved, using the session bearer token
      let seenAuth: string | undefined;
      const outcome = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: buildWarehouseErrorMetadata(reopened.metadata, "previous timeout"),
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        now: () => "2026-06-01T15:30:00.000Z",
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          seenAuth = (init?.headers as Record<string, string>)?.Authorization;
          return new Response(
            JSON.stringify({
              rows: [
                {
                  id: 1,
                  geometry: JSON.stringify({ type: "Point", coordinates: [-122.4, 37.78] }),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as unknown as typeof fetch,
      });

      assert.equal(seenAuth, "Bearer session-jwt");
      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(outcome.nextMetadata.lastRowCount, 1);
        assert.equal(outcome.nextMetadata.lastSyncedAt, "2026-06-01T15:30:00.000Z");
        assert.equal(outcome.nextMetadata.lastError, undefined);
        assert.match(outcome.nextMetadata.lastSql ?? "", /SELECT/);
      }

      // Failed manual refresh records lastError while keeping previous lastSql/lastRowCount
      const failed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: buildWarehouseSuccessMetadata(
          reopened.metadata,
          { sql: "SELECT 1", elapsedMs: 12, rowCount: 3, truncated: false },
          "2026-06-01T15:30:00.000Z",
        ),
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response("Forbidden", { status: 403 })) as unknown as typeof fetch,
      });
      assert.equal(failed.ok, false);
      assert.match(failed.nextMetadata.lastError ?? "", /HTTP 403/);
      assert.equal(failed.nextMetadata.lastSql, "SELECT 1");
      assert.equal(failed.nextMetadata.lastRowCount, 3);

      clearWarehouseBearerToken(layer.id);
      assert.equal(getWarehouseLayerLifecycleState(layer)?.hasSessionToken, false);

      // Shared request ownership aborts superseded refreshes and tracks inflight status
      const req1 = beginWarehouseLayerRequest(layer.id, 60_000);
      assert.equal(hasInflightWarehouseLayerRequest(layer.id), true);
      assert.equal(isCurrentWarehouseLayerRequest(layer.id, req1.controller), true);

      const req2 = beginWarehouseLayerRequest(layer.id, 60_000);
      assert.equal(req1.controller.signal.aborted, true);
      assert.equal(isCurrentWarehouseLayerRequest(layer.id, req1.controller), false);
      assert.equal(isCurrentWarehouseLayerRequest(layer.id, req2.controller), true);

      req1.release();
      assert.equal(isCurrentWarehouseLayerRequest(layer.id, req2.controller), true);
      req2.release();
      assert.equal(hasInflightWarehouseLayerRequest(layer.id), false);

      const req3 = beginWarehouseLayerRequest(layer.id, 60_000);
      assert.equal(getInflightWarehouseLayerIds().has(layer.id), true);
      abortAllWarehouseLayerRequests();
      assert.equal(req3.controller.signal.aborted, true);
      assert.equal(hasInflightWarehouseLayerRequest(layer.id), false);
      req3.release();

      // Deadline timeouts remain owned so callers surface timeout errors instead of ignoring them
      const timedReq = beginWarehouseLayerRequest(layer.id, 15);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(timedReq.isTimedOut(), true);
      assert.equal(isCurrentWarehouseLayerRequest(layer.id, timedReq.controller), true);
      timedReq.release();

      // Error sanitization strips echoed bearer/basic headers (including short credentials),
      // JWTs, and query-string tokens without over-redacting ordinary prose.
      const redacted = sanitizeWarehouseErrorMessage(
        "HTTP 401: Authorization: Bearer secret123456 failed for eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sig12345?access_token=tok999",
      );
      assert.equal(redacted.includes("secret123456"), false);
      assert.equal(redacted.includes("eyJhbGciOiJIUzI1NiJ9"), false);
      assert.equal(redacted.includes("tok999"), false);
      assert.match(redacted, /Bearer \[redacted\]/);
      assert.match(redacted, /\[redacted-jwt\]/);

      assert.equal(
        sanitizeWarehouseErrorMessage("HTTP 401: Authorization: Basic dTpw rejected"),
        "HTTP 401: Authorization: Basic [redacted] rejected",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage("HTTP 401: Basic dXNlcjpwYXNz rejected"),
        "HTTP 401: Basic [redacted] rejected",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage("HTTP 401: bearer dummy123456 rejected"),
        "HTTP 401: bearer [redacted] rejected",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage("HTTP 401: bearer abcdef rejected"),
        "HTTP 401: bearer [redacted] rejected",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage("HTTP 401: basic dTpw rejected"),
        "HTTP 401: basic [redacted] rejected",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage("X-Api-Key: secret-key-99\nCookie: sid=abc123; theme=dark"),
        "X-Api-Key: [redacted]\nCookie: [redacted]",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage('{"token":"tok_abc","password":"pw\\"123","ok":false}'),
        '{"token":"[redacted]","password":"[redacted]","ok":false}',
      );
      assert.equal(
        sanitizeWarehouseErrorMessage(
          '{"client_secret":"cs_123","private_key":"pk_456","x-api-key":"xk_789"}',
        ),
        '{"client_secret":"[redacted]","private_key":"[redacted]","x-api-key":"[redacted]"}',
      );
      assert.equal(
        sanitizeWarehouseErrorMessage('{"password":"very-long-unterminated-secret'),
        '{"password":"[redacted]"',
      );
      assert.equal(
        sanitizeWarehouseErrorMessage(
          "GET https://gw.example/q?password=pw1&secret=s2&X-Amz-Signature=deadbeef",
        ),
        "GET https://gw.example/q?password=[redacted]&secret=[redacted]&X-Amz-Signature=[redacted]",
      );
      assert.equal(
        sanitizeWarehouseErrorMessage("Basic configuration failed"),
        "Basic configuration failed",
      );

      // Long JSON credential bodies (>240 chars) and unparseable JSON bodies never leak secrets
      const longSecret = "s".repeat(260);
      const longJsonFailed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: reopened.metadata,
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ password: longSecret, message: "denied" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          })) as unknown as typeof fetch,
      });
      assert.equal(longJsonFailed.ok, false);
      assert.equal(longJsonFailed.nextMetadata.lastError?.includes("ssssss"), false);
      assert.match(longJsonFailed.nextMetadata.lastError ?? "", /\[redacted\]/);

      const brokenJsonFailed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: reopened.metadata,
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response('{"password":"unterminated-secret-value', {
            status: 401,
            headers: { "Content-Type": "application/json" },
          })) as unknown as typeof fetch,
      });
      assert.equal(brokenJsonFailed.ok, false);
      assert.equal(brokenJsonFailed.nextMetadata.lastError?.includes("unterminated-secret"), false);
      assert.match(brokenJsonFailed.nextMetadata.lastError ?? "", /HTTP 401/);

      // Deeply nested JSON (> depth 8) fails closed with "[redacted]" instead of leaking inner keys
      let deepPayload: unknown = { cookie: "session-cookie-secret" };
      for (let d = 0; d < 10; d += 1) deepPayload = [deepPayload];
      const deepJsonFailed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: reopened.metadata,
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response(JSON.stringify(deepPayload), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          })) as unknown as typeof fetch,
      });
      assert.equal(deepJsonFailed.ok, false);
      assert.equal(deepJsonFailed.nextMetadata.lastError?.includes("session-cookie-secret"), false);
      assert.match(deepJsonFailed.nextMetadata.lastError ?? "", /\[redacted\]/);

      // lastError redacts the transport's message again: a plain-text
      // credential with a quote in it still goes whole, and a header echoed
      // in a JSON field still keeps the fields after it.
      const plainQuoteFailed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: reopened.metadata,
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response('Upstream rejected Authorization: Bearer ab"}suffix', {
            status: 401,
            headers: { "Content-Type": "text/plain" },
          })) as unknown as typeof fetch,
      });
      assert.equal(plainQuoteFailed.ok, false);
      assert.equal(
        plainQuoteFailed.nextMetadata.lastError,
        "Warehouse query failed (HTTP 401): Upstream rejected Authorization: Bearer [redacted]",
      );
      const jsonFieldsFailed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: reopened.metadata,
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({ error: "Authorization: Bearer upstream-1", detail: "retry later" }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          )) as unknown as typeof fetch,
      });
      assert.equal(jsonFieldsFailed.ok, false);
      assert.equal(
        jsonFieldsFailed.nextMetadata.lastError,
        'Warehouse query failed (HTTP 401): {"error":"Authorization: Bearer [redacted]","detail":"retry later"}',
      );
      // The same for an API key or cookie header, whose plain-text value is
      // the rest of the line.
      const cookieFieldsFailed = await executeManualWarehouseRefresh({
        layerId: layer.id,
        metadata: reopened.metadata,
        bounds: [-122.5, 37.7, -122.3, 37.85],
        zoom: 12,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: "Cookie: sid=abc", detail: "retry later" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          })) as unknown as typeof fetch,
      });
      assert.equal(cookieFieldsFailed.ok, false);
      assert.equal(
        cookieFieldsFailed.nextMetadata.lastError,
        'Warehouse query failed (HTTP 401): {"error":"Cookie: [redacted]","detail":"retry later"}',
      );
    } finally {
      unsubscribe();
    }
  });
});
