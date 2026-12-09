import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreLayer } from "@geolibre/core";
import {
  BROKER_ROUTES_ENV,
  BROKER_STATUS_HEADER,
  BrokerUnsupportedError,
  buildBrokeredLayerUrl,
  createBrokerCredential,
  isBrokerPathOrUrl,
  listBrokerCredentials,
  parseBrokerResponseStatus,
  readDeploymentBrokerRoutes,
  revokeBrokerCredential,
  updateBrokerCredential,
  type BrokerCredential,
} from "../apps/geolibre-desktop/src/lib/credential-broker";
import { createLayerFailureNotifier } from "../apps/geolibre-desktop/src/lib/layer-failure-notifier";
import { clearNotifications, useNotificationStore } from "../apps/geolibre-desktop/src/lib/notify";
import { readinessCopyKeys } from "../apps/geolibre-desktop/src/lib/share-project-dialog-model";
import {
  checkShareReadiness,
  collectShareSources,
} from "../apps/geolibre-desktop/src/lib/share-readiness";

function sampleCredential(overrides: Partial<BrokerCredential> = {}): BrokerCredential {
  return {
    id: "brk_abc123",
    name: "Mapbox Satellite",
    brokerUrl: "https://share.geolibre.app/broker/brk_abc123",
    upstreamBaseUrl: "https://api.mapbox.com/styles/v1/demo/",
    authType: "header",
    authName: "Authorization",
    authPrefix: "Bearer ",
    allowedOrigins: ["https://web.geolibre.app"],
    allowedMethods: ["GET", "HEAD"],
    rateLimitPerMinute: 120,
    monthlyCap: 50_000,
    usageMonth: "2026-11",
    monthRequests: 42,
    totalRequests: 42,
    capReached: false,
    status: "active",
    expiresAt: null,
    revokedAt: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    ...overrides,
  };
}

describe("credential broker client and helpers", () => {
  it("parses known broker status headers and ignores unknown values", () => {
    assert.equal(parseBrokerResponseStatus("cap-reached"), "cap-reached");
    assert.equal(parseBrokerResponseStatus("  REVOKED "), "revoked");
    assert.equal(parseBrokerResponseStatus("expired"), "expired");
    assert.equal(parseBrokerResponseStatus("origin-denied"), "origin-denied");
    assert.equal(parseBrokerResponseStatus("rate-limited"), "rate-limited");
    assert.equal(parseBrokerResponseStatus("not-found"), "not-found");
    assert.equal(parseBrokerResponseStatus("something-else"), null);
    assert.equal(parseBrokerResponseStatus(null), null);
  });

  it("recognizes same-origin and remote broker paths", () => {
    assert.equal(isBrokerPathOrUrl("/broker/brk_abc123/tiles/0/0/0"), true);
    assert.equal(
      isBrokerPathOrUrl("https://share.geolibre.app/broker/brk_abc123/tiles/0/0/0"),
      true,
    );
    assert.equal(isBrokerPathOrUrl("/tmp/local-file.tif"), false);
    assert.equal(isBrokerPathOrUrl("https://example.com/tiles/0/0/0"), false);
  });

  it("rewrites upstream URLs into brokered URLs while stripping credentials", () => {
    assert.equal(
      buildBrokeredLayerUrl(
        "https://share.geolibre.app/broker/brk_abc123",
        "https://api.mapbox.com/styles/v1/demo/tiles/{z}/{x}/{y}?access_token=sk.secret&v=1",
        "https://api.mapbox.com/styles/v1/demo/",
      ),
      "https://share.geolibre.app/broker/brk_abc123/tiles/%7Bz%7D/%7Bx%7D/%7By%7D?v=1",
    );
    // Rejects URL outside registered upstream host or prefix.
    assert.equal(
      buildBrokeredLayerUrl(
        "https://share.geolibre.app/broker/brk_abc123",
        "https://api.mapbox.com/styles/v1/other/tiles/0/0/0",
        "https://api.mapbox.com/styles/v1/demo/",
      ),
      null,
    );
    assert.equal(
      buildBrokeredLayerUrl(
        "https://share.geolibre.app/broker/brk_abc123",
        "https://evil.example/styles/v1/demo/tiles",
        "https://api.mapbox.com/styles/v1/demo/",
      ),
      null,
    );
  });

  it("reads non-secret self-hosted container broker routes from deployment env", () => {
    const routes = readDeploymentBrokerRoutes({
      [BROKER_ROUTES_ENV]: JSON.stringify([
        {
          id: "mapbox",
          brokerUrl: "/broker/mapbox",
          upstreamBaseUrl: "https://api.mapbox.com/styles/v1/demo/",
        },
        { bad: true },
      ]),
    });
    assert.deepEqual(routes, [
      {
        id: "mapbox",
        brokerUrl: "/broker/mapbox",
        upstreamBaseUrl: "https://api.mapbox.com/styles/v1/demo/",
      },
    ]);
    assert.deepEqual(readDeploymentBrokerRoutes({ [BROKER_ROUTES_ENV]: "not-json" }), []);
  });

  it("lists, creates, updates, and revokes broker credentials via the API", async () => {
    const calls: { url: string; method: string }[] = [];
    const cred = sampleCredential();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method === "GET") {
        return new Response(JSON.stringify({ credentials: [cred] }), { status: 200 });
      }
      if (method === "POST") {
        return new Response(JSON.stringify(cred), { status: 201 });
      }
      if (method === "PATCH") {
        return new Response(JSON.stringify({ ...cred, monthlyCap: 100_000 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ ...cred, status: "revoked", revokedAt: "2026-11-02T00:00:00Z" }),
        {
          status: 200,
        },
      );
    };

    const opts = { token: "glb_test", baseUrl: "https://share.example", fetchImpl };
    const listed = await listBrokerCredentials(opts);
    assert.equal(listed.length, 1);

    const created = await createBrokerCredential({
      ...opts,
      input: {
        name: "Mapbox",
        upstreamBaseUrl: "https://api.mapbox.com/styles/v1/demo/",
        authType: "header",
        authName: "Authorization",
        authPrefix: "Bearer ",
        credential: "sk.secret",
        allowedOrigins: ["https://web.geolibre.app"],
      },
    });
    assert.equal(created.id, "brk_abc123");

    const updated = await updateBrokerCredential({
      ...opts,
      id: "brk_abc123",
      patch: { monthlyCap: 100_000 },
    });
    assert.equal(updated.monthlyCap, 100_000);

    const revoked = await revokeBrokerCredential({ ...opts, id: "brk_abc123" });
    assert.equal(revoked.status, "revoked");
    assert.deepEqual(calls, [
      { url: "https://share.example/api/broker/credentials", method: "GET" },
      { url: "https://share.example/api/broker/credentials", method: "POST" },
      { url: "https://share.example/api/broker/credentials/brk_abc123", method: "PATCH" },
      { url: "https://share.example/api/broker/credentials/brk_abc123", method: "DELETE" },
    ]);
  });

  it("throws BrokerUnsupportedError on 404/405/501 from older servers", async () => {
    const fetchImpl: typeof fetch = async () => new Response("Not Found", { status: 404 });
    await assert.rejects(
      () => listBrokerCredentials({ token: "glb_test", baseUrl: "https://old.example", fetchImpl }),
      (err: unknown) => err instanceof BrokerUnsupportedError && err.host === "old.example",
    );
  });
});

describe("share readiness and layer failure notifications for brokered layers", () => {
  it("does not misclassify same-origin /broker/ routes as local files", () => {
    const layer = {
      id: "l1",
      name: "Brokered Tiles",
      type: "raster",
      source: { tiles: ["/broker/mapbox/tiles/{z}/{x}/{y}"] },
    } as unknown as GeoLibreLayer;
    assert.deepEqual(collectShareSources({ layers: [layer] }), []);
  });

  it("surfaces cap-reached and revoked broker statuses in share readiness", async () => {
    const layer = {
      id: "l1",
      name: "Brokered Satellite",
      type: "raster",
      source: { tiles: ["https://share.geolibre.app/broker/brk_1/tiles/{z}/{x}/{y}"] },
    } as unknown as GeoLibreLayer;

    const capReport = await checkShareReadiness(
      { layers: [layer] },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: "cap_reached" }), {
            status: 429,
            headers: { [BROKER_STATUS_HEADER]: "cap-reached" },
          }),
      },
    );
    assert.equal(capReport.problems.length, 1);
    assert.equal(capReport.problems[0]?.status, "credentialed");
    assert.equal(capReport.problems[0]?.reason, "broker-cap-reached");
    assert.deepEqual(readinessCopyKeys(capReport.problems[0]!), {
      reason: "share.readinessReasonBrokerCapReached",
      advice: "share.readinessAdviceBrokerCapReached",
    });

    const revokedReport = await checkShareReadiness(
      { layers: [layer] },
      {
        fetchImpl: async () =>
          new Response("revoked", {
            status: 403,
            headers: { [BROKER_STATUS_HEADER]: "revoked" },
          }),
      },
    );
    assert.equal(revokedReport.problems[0]?.reason, "broker-unavailable");
    assert.deepEqual(readinessCopyKeys(revokedReport.problems[0]!), {
      reason: "share.readinessReasonBrokerUnavailable",
      advice: "share.readinessAdviceBrokerUnavailable",
    });

    // A GET-only broker route returns 405 method-denied on HEAD and must fall back to ranged GET.
    const seenMethods: string[] = [];
    const getOnlyReport = await checkShareReadiness(
      { layers: [layer] },
      {
        fetchImpl: async (_url, init) => {
          const method = init?.method ?? "GET";
          seenMethods.push(method);
          if (method === "HEAD") {
            return new Response("method denied", {
              status: 405,
              headers: { [BROKER_STATUS_HEADER]: "method-denied" },
            });
          }
          return new Response("ok", { status: 200 });
        },
      },
    );
    assert.deepEqual(seenMethods, ["HEAD", "GET"]);
    assert.equal(getOnlyReport.problems.length, 0);
  });

  it("shows a persistent warning toast when a layer hits its broker cap or is revoked", () => {
    clearNotifications();
    const layers = [
      {
        id: "sat",
        name: "Satellite",
        type: "raster",
        source: { tiles: ["https://share.geolibre.app/broker/brk_1/{z}/{x}/{y}.png"] },
      },
      {
        id: "dem",
        name: "Elevation",
        type: "raster",
        source: { tiles: ["https://share.geolibre.app/broker/brk_2/{z}/{x}/{y}.png"] },
      },
    ] as unknown as GeoLibreLayer[];

    const notifier = createLayerFailureNotifier({
      getLayers: () => layers,
      t: (key, opts) => (opts?.name ? `${key}:${String(opts.name)}` : key),
    });

    notifier.handleNetworkResponse({
      url: "https://share.geolibre.app/broker/brk_1/5/10/12.png",
      method: "GET",
      status: 429,
      brokerStatus: "cap-reached",
    });
    // Second tile on same layer is deduped.
    notifier.handleNetworkResponse({
      url: "https://share.geolibre.app/broker/brk_1/5/10/13.png",
      method: "GET",
      status: 429,
      brokerStatus: "cap-reached",
    });
    notifier.handleNetworkResponse({
      url: "https://share.geolibre.app/broker/brk_2/5/10/12.png",
      method: "GET",
      status: 403,
      brokerStatus: "expired",
    });

    const items = useNotificationStore.getState().notifications;
    assert.equal(items.length, 2);
    assert.equal(items[0]?.message, "notifications.layerBrokerCapReached:Satellite");
    assert.equal(items[0]?.description, "notifications.layerBrokerCapReachedHint");
    assert.equal(items[1]?.message, "notifications.layerBrokerUnavailable:Elevation");
    assert.equal(items[1]?.description, "notifications.layerBrokerExpiredHint");
    clearNotifications();
  });
});
