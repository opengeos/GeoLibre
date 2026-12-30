import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  createEmptyProject,
  explainS3ReadError,
  registerS3UrlSigner,
  resolveReadableUrl,
  unsignedSourceUrl,
  useAppStore,
} from "../packages/core/src/index";
import { openProjectFromUrlForPlugin } from "../apps/geolibre-desktop/src/lib/plugin-open-project";
import {
  NetworkBlockedError,
  resetNetworkPolicyForTests,
  setNetworkPolicy,
} from "../apps/geolibre-desktop/src/lib/network-policy";
import {
  createS3Connection,
  type S3Connection,
} from "../apps/geolibre-desktop/src/lib/s3-connections";
import { clearS3SignerCaches, createS3Signer } from "../apps/geolibre-desktop/src/lib/s3-signer";
import { resolveCloudUrls } from "../apps/geolibre-desktop/src/lib/sql-cloud-urls";
import {
  buildS3MediaRegistrationRequest,
  clearS3MediaObjects,
  extractNativeS3MediaHandle,
  isNativeS3MediaUrl,
  listS3AmbientCustomEndpoints,
  nativeS3MediaOrigin,
  nativeS3MediaProtocolUrl,
  registerS3MediaObject,
  revokeS3MediaObject,
  setS3AmbientCustomEndpointAllowed,
  type S3MediaInvokeFn,
  executeS3SignedXmlRequest,
  s3RequestUrl,
} from "../apps/geolibre-desktop/src/lib/tauri-s3-media";

const SAMPLE_HANDLE = "a".repeat(64);

function makeConnection(id: string, patch: Partial<S3Connection> = {}): S3Connection {
  return { ...createS3Connection(id, id), ...patch };
}

describe("tauri-s3-media URL helpers", () => {
  it("formats platform-aware origins and object URLs with cosmetic filenames", () => {
    assert.equal(nativeS3MediaOrigin("macos"), "geolibre-s3://localhost");
    assert.equal(nativeS3MediaOrigin("linux"), "geolibre-s3://localhost");
    assert.equal(nativeS3MediaOrigin("ios"), "geolibre-s3://localhost");
    assert.equal(nativeS3MediaOrigin("windows"), "http://geolibre-s3.localhost");
    assert.equal(nativeS3MediaOrigin("android"), "http://geolibre-s3.localhost");

    assert.equal(
      nativeS3MediaProtocolUrl(SAMPLE_HANDLE, { key: "rasters/dem 3dep.tif", platform: "linux" }),
      `geolibre-s3://localhost/object/${SAMPLE_HANDLE}/dem%203dep.tif`,
    );
    assert.equal(
      nativeS3MediaProtocolUrl(SAMPLE_HANDLE, {
        key: "tiles/world.pmtiles",
        platform: "windows",
      }),
      `http://geolibre-s3.localhost/object/${SAMPLE_HANDLE}/world.pmtiles`,
    );
    assert.equal(
      nativeS3MediaProtocolUrl(SAMPLE_HANDLE, {
        key: "lidar/autzen.copc.laz",
        platform: "macos",
      }),
      `geolibre-s3://localhost/object/${SAMPLE_HANDLE}/autzen.copc.laz`,
    );
    assert.equal(
      nativeS3MediaProtocolUrl(SAMPLE_HANDLE, {
        key: "vectors/buildings.parquet",
        platform: "android",
      }),
      `http://geolibre-s3.localhost/object/${SAMPLE_HANDLE}/buildings.parquet`,
    );
    assert.equal(
      nativeS3MediaProtocolUrl(SAMPLE_HANDLE, { platform: "macos" }),
      `geolibre-s3://localhost/object/${SAMPLE_HANDLE}`,
    );
  });

  it("recognizes valid native geolibre-s3 URLs and extracts handles", () => {
    const macUrl = `geolibre-s3://localhost/object/${SAMPLE_HANDLE}/dem.tif`;
    const winUrl = `http://geolibre-s3.localhost/object/${SAMPLE_HANDLE}/tiles.pmtiles`;
    const bareUrl = `geolibre-s3://localhost/object/${SAMPLE_HANDLE}`;

    assert.equal(isNativeS3MediaUrl(macUrl), true);
    assert.equal(isNativeS3MediaUrl(winUrl), true);
    assert.equal(isNativeS3MediaUrl(bareUrl), true);
    assert.equal(extractNativeS3MediaHandle(macUrl), SAMPLE_HANDLE);
    assert.equal(extractNativeS3MediaHandle(winUrl), SAMPLE_HANDLE);
    assert.equal(extractNativeS3MediaHandle(bareUrl), SAMPLE_HANDLE);

    assert.equal(isNativeS3MediaUrl("https://bucket.s3.amazonaws.com/dem.tif"), false);
    assert.equal(isNativeS3MediaUrl("geolibre-s3://localhost/object/short"), false);
    assert.equal(isNativeS3MediaUrl(`https://evil.example/object/${SAMPLE_HANDLE}`), false);
    assert.equal(isNativeS3MediaUrl("not a url"), false);
  });
});

describe("tauri-s3-media registration and revocation lifecycle", () => {
  it("builds registration requests without sending secrets for profile/env/instance sources", () => {
    const profileConn = makeConnection("corp-sso", {
      source: "profile",
      profile: "geospatial-dev",
      region: "us-west-2",
      roleArn: "arn:aws:iam::123456789012:role/DataReader",
      externalId: "ext-1",
    });
    const req = buildS3MediaRegistrationRequest(profileConn, {
      bucket: "private-cogs",
      key: "2026/dem.tif",
      requesterPays: true,
    });
    assert.deepEqual(req, {
      bucket: "private-cogs",
      key: "2026/dem.tif",
      region: "us-west-2",
      pathStyle: false,
      requesterPays: true,
      allowPrivateEndpoint: false,
      connectionId: "corp-sso",
      source: "profile",
      profile: "geospatial-dev",
      role: {
        roleArn: "arn:aws:iam::123456789012:role/DataReader",
        externalId: "ext-1",
      },
    });
    assert.equal("keys" in req, false);

    const minioConn = makeConnection("local-minio", {
      source: "keys",
      endpoint: "http://127.0.0.1:9000",
      pathStyle: true,
      accessKeyId: "minioadmin",
      secretAccessKey: "miniosecret",
      sessionToken: "tok",
    });
    const minioReq = buildS3MediaRegistrationRequest(minioConn, {
      bucket: "gis",
      key: "parcels.parquet",
    });
    assert.equal(minioReq.endpoint, "http://127.0.0.1:9000");
    assert.equal(minioReq.pathStyle, true);
    assert.equal(minioReq.allowPrivateEndpoint, true);
    assert.deepEqual(minioReq.keys, {
      accessKeyId: "minioadmin",
      secretAccessKey: "miniosecret",
      sessionToken: "tok",
    });

    // Standard AWS endpoints must NOT waive private/loopback IP blocking.
    const awsEndpointConn = makeConnection("aws-explicit", {
      source: "profile",
      profile: "default",
      endpoint: "https://s3.us-west-2.amazonaws.com",
    });
    const awsEndpointReq = buildS3MediaRegistrationRequest(awsEndpointConn, {
      bucket: "public-cogs",
      key: "dem.tif",
    });
    assert.equal(awsEndpointReq.allowPrivateEndpoint, false);
  });

  it("invokes register, revoke, and clear Tauri commands cleanly", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "register_s3_media_object") {
        return {
          handle: SAMPLE_HANDLE,
          path: `/object/${SAMPLE_HANDLE}/dem.tif`,
          expiresAtMs: 1_900_000_000_000,
          region: "us-west-2",
        } as T;
      }
      if (cmd === "revoke_s3_media_object") return true as T;
      if (cmd === "clear_s3_media_objects") return 2 as T;
      throw new Error(`Unexpected command ${cmd}`);
    };

    const registered = await registerS3MediaObject(
      {
        bucket: "private-cogs",
        key: "rasters/dem.tif",
        source: "profile",
        profile: "default",
      },
      { platform: "windows", invokeFn },
    );
    assert.equal(registered.url, `http://geolibre-s3.localhost/object/${SAMPLE_HANDLE}/dem.tif`);
    assert.equal(registered.handle, SAMPLE_HANDLE);
    assert.equal(registered.region, "us-west-2");

    assert.equal(await revokeS3MediaObject(SAMPLE_HANDLE, { invokeFn }), true);
    assert.equal(await clearS3MediaObjects("corp-sso", { invokeFn }), 2);
    assert.equal(await clearS3MediaObjects(undefined, { invokeFn }), 2);

    assert.deepEqual(
      calls.map((c) => c.cmd),
      [
        "register_s3_media_object",
        "revoke_s3_media_object",
        "clear_s3_media_objects",
        "clear_s3_media_objects",
      ],
    );
    assert.deepEqual(calls[1].args, { handle: SAMPLE_HANDLE });
    assert.deepEqual(calls[2].args, { connectionId: "corp-sso" });
    assert.deepEqual(calls[3].args, { connectionId: null });
  });
});

describe("desktop S3 signer native protocol resolution and web fallback", () => {
  afterEach(() => {
    registerS3UrlSigner(null);
    clearS3SignerCaches();
  });

  it("routes private COG, PMTiles, COPC, and GeoParquet reads through geolibre-s3 in Tauri", async () => {
    let counter = 0;
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "register_s3_media_object") {
        counter += 1;
        const req = args?.request as { key: string; region?: string };
        const handle = counter.toString(16).padStart(64, "a");
        const basename = req.key.split("/").pop() ?? "file";
        return {
          handle,
          path: `/object/${handle}/${encodeURIComponent(basename)}`,
          expiresAtMs: Date.now() + 3_600_000,
          region: req.region ?? "us-west-2",
        } as T;
      }
      if (cmd === "clear_s3_media_objects") return 4 as T;
      throw new Error(`Unexpected command ${cmd}`);
    };

    const profileConn = makeConnection("aws-sso", {
      source: "profile",
      profile: "prod",
      buckets: ["private-geo"],
      region: "us-west-2",
    });
    const minioConn = makeConnection("minio", {
      source: "keys",
      endpoint: "http://127.0.0.1:9000",
      pathStyle: true,
      buckets: ["local-minio"],
      accessKeyId: "minio",
      secretAccessKey: "minio-secret",
    });

    const signer = createS3Signer(() => [profileConn, minioConn], undefined, {
      useNativeProtocol: true,
      invokeFn,
      platform: "linux",
    });
    registerS3UrlSigner(signer);

    const cogUrl = await resolveReadableUrl("s3://private-geo/rasters/dem.tif");
    const pmtilesUrl = await resolveReadableUrl("s3://private-geo/tiles/basemap.pmtiles");
    const copcUrl = await resolveReadableUrl("s3://private-geo/lidar/scan.copc.laz");
    const parquetSql = await resolveCloudUrls(
      "SELECT * FROM read_parquet('s3://local-minio/vectors/roads.parquet')",
    );

    assert.equal(isNativeS3MediaUrl(cogUrl), true);
    assert.ok(cogUrl.endsWith("/dem.tif"));
    assert.equal(unsignedSourceUrl(cogUrl), "s3://private-geo/rasters/dem.tif");

    assert.equal(isNativeS3MediaUrl(pmtilesUrl), true);
    assert.ok(pmtilesUrl.endsWith("/basemap.pmtiles"));
    assert.equal(unsignedSourceUrl(pmtilesUrl), "s3://private-geo/tiles/basemap.pmtiles");

    assert.equal(isNativeS3MediaUrl(copcUrl), true);
    assert.ok(copcUrl.endsWith("/scan.copc.laz"));
    assert.equal(unsignedSourceUrl(copcUrl), "s3://private-geo/lidar/scan.copc.laz");

    assert.match(
      parquetSql,
      /^SELECT \* FROM read_parquet\('geolibre-s3:\/\/localhost\/object\/[0-9a-f]{64}\/roads\.parquet'\)$/,
    );

    // Repeating a cached object read reuses the handle without re-registering.
    assert.equal(await resolveReadableUrl("s3://private-geo/rasters/dem.tif"), cogUrl);
    assert.equal(counter, 4);

    // aws_resolve_credentials was never invoked: credentials stayed inside Rust.
    assert.equal(
      calls.some((call) => call.cmd === "aws_resolve_credentials"),
      false,
    );

    // explainS3ReadError never treats a native geolibre-s3 failure as a browser CORS error.
    const previousWindow = globalThis.window;
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    try {
      Object.defineProperty(globalThis, "window", {
        value: { location: { origin: "tauri://localhost" } },
        configurable: true,
        writable: true,
      });
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return new Response("");
      }) as typeof fetch;

      const networkErr = new TypeError("Failed to fetch");
      assert.equal(
        await explainS3ReadError("s3://private-geo/rasters/dem.tif", networkErr),
        networkErr,
      );
      assert.equal(fetchCalls, 0);
    } finally {
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", {
          value: previousWindow,
          configurable: true,
          writable: true,
        });
      }
      globalThis.fetch = previousFetch;
    }

    // Invalidating the connection clears its native handles in Rust.
    signer.invalidateCredentials?.({ bucket: "private-geo" });
    assert.equal(
      calls.some(
        (call) => call.cmd === "clear_s3_media_objects" && call.args?.connectionId === "aws-sso",
      ),
      true,
    );
  });

  it("coalesces overlapping native registrations and drops handles evicted by Rust", async () => {
    let counter = 0;
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const issuedHandles: string[] = [];

    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "register_s3_media_object") return 0 as T;
      counter += 1;
      const seq = counter;
      const req = args?.request as { key: string };
      if (seq === 1) await firstGate;
      const handle = seq.toString(16).padStart(64, "b");
      issuedHandles.push(handle);
      const basename = req.key.split("/").pop() ?? "file";
      // Simulate Rust LRU-evicting handle #1 when handle #2 is registered.
      const evictedHandles = seq === 2 ? [issuedHandles[0]] : [];
      return {
        handle,
        path: `/object/${handle}/${basename}`,
        expiresAtMs: Date.now() + 3_600_000,
        region: "us-east-1",
        evictedHandles,
      } as T;
    };

    const conn = makeConnection("lru-conn", {
      source: "profile",
      buckets: ["bkt"],
    });
    const signer = createS3Signer(() => [conn], undefined, {
      useNativeProtocol: true,
      invokeFn,
      platform: "macos",
    });
    registerS3UrlSigner(signer);

    // Two overlapping reads of the same object coalesce into one IPC registration.
    const pendingA1 = resolveReadableUrl("s3://bkt/a.pmtiles");
    const pendingA2 = resolveReadableUrl("s3://bkt/a.pmtiles");
    releaseFirst();
    const [urlA1, urlA2] = await Promise.all([pendingA1, pendingA2]);
    assert.equal(urlA1, urlA2);
    assert.equal(counter, 1);

    // Registering b.pmtiles reports that a.pmtiles's handle was LRU-evicted.
    const urlB = await resolveReadableUrl("s3://bkt/b.pmtiles");
    assert.equal(counter, 2);
    assert.notEqual(urlB, urlA1);

    // Next read of a.pmtiles detects the eviction and registers a fresh handle.
    const urlA3 = await resolveReadableUrl("s3://bkt/a.pmtiles");
    assert.equal(counter, 3);
    assert.notEqual(urlA3, urlA1);
  });

  it("opens private S3 projects via fetch for native geolibre-s3 URLs without remembering them", async () => {
    const conn = makeConnection("proj-conn", {
      source: "profile",
      buckets: ["private-projects"],
      region: "us-west-2",
    });
    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string) => {
      if (cmd === "register_s3_media_object") {
        return {
          handle: SAMPLE_HANDLE,
          path: `/object/${SAMPLE_HANDLE}/map.geolibre.json`,
          expiresAtMs: Date.now() + 3_600_000,
          region: "us-west-2",
          evictedHandles: [],
        } as T;
      }
      return 0 as T;
    };
    const signer = createS3Signer(() => [conn], undefined, {
      useNativeProtocol: true,
      invokeFn,
      platform: "linux",
    });
    registerS3UrlSigner(signer);

    const previousWindow = globalThis.window;
    const previousFetch = globalThis.fetch;
    const originalLoadProject = useAppStore.getState().loadProject;
    let fetchedUrl = "";
    let rememberedArg: string | null | undefined = "unset";
    try {
      Object.defineProperty(globalThis, "window", {
        value: {
          __TAURI_INTERNALS__: {},
          location: { origin: "tauri://localhost" },
        },
        configurable: true,
        writable: true,
      });
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        fetchedUrl = typeof input === "string" ? input : input.toString();
        return new Response(JSON.stringify(createEmptyProject("Private S3 Project")), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      useAppStore.setState({
        loadProject: (_project, url) => {
          rememberedArg = url;
        },
      });

      await openProjectFromUrlForPlugin("s3://private-projects/dir/map.geolibre.json");
      assert.equal(fetchedUrl, `geolibre-s3://localhost/object/${SAMPLE_HANDLE}/map.geolibre.json`);
      assert.equal(rememberedArg, null);

      // A direct geolibre-s3 handle URL passed by a plugin must also never be remembered.
      rememberedArg = "unset";
      await openProjectFromUrlForPlugin(
        `geolibre-s3://localhost/object/${SAMPLE_HANDLE}/direct.geolibre.json`,
      );
      assert.equal(
        fetchedUrl,
        `geolibre-s3://localhost/object/${SAMPLE_HANDLE}/direct.geolibre.json`,
      );
      assert.equal(rememberedArg, null);
    } finally {
      useAppStore.setState({ loadProject: originalLoadProject });
      if (previousWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, "window", {
          value: previousWindow,
          configurable: true,
          writable: true,
        });
      }
      globalThis.fetch = previousFetch;
    }
  });

  it("processes evictedHandles even when the last waiter aborts and orders clears before new registrations", async () => {
    let counter = 0;
    let releaseAbortedReg: () => void = () => undefined;
    const abortedRegGate = new Promise<void>((resolve) => {
      releaseAbortedReg = resolve;
    });
    let releaseClear: () => void = () => undefined;
    const clearGate = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    const events: string[] = [];
    const issuedHandles: string[] = [];

    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "clear_s3_media_objects") {
        events.push("clear:start");
        await clearGate;
        events.push("clear:end");
        return 1 as T;
      }
      if (cmd !== "register_s3_media_object") return 0 as T;
      counter += 1;
      const seq = counter;
      const req = args?.request as { key: string };
      events.push(`register:${req.key}`);
      if (seq === 2) {
        await abortedRegGate;
      }
      const handle = seq.toString(16).padStart(64, "c");
      issuedHandles.push(handle);
      const basename = req.key.split("/").pop() ?? "file";
      // Registration #2 (whose waiter aborts) evicts handle #1 on completion.
      const evictedHandles = seq === 2 ? [issuedHandles[0]] : [];
      return {
        handle,
        path: `/object/${handle}/${basename}`,
        expiresAtMs: Date.now() + 3_600_000,
        region: "us-east-1",
        evictedHandles,
      } as T;
    };

    const conn = makeConnection("abort-order-conn", {
      source: "profile",
      buckets: ["bkt"],
    });
    const signer = createS3Signer(() => [conn], undefined, {
      useNativeProtocol: true,
      invokeFn,
      platform: "macos",
    });
    registerS3UrlSigner(signer);

    const urlA1 = await resolveReadableUrl("s3://bkt/a.tif");
    const controller = new AbortController();
    const abortedCall = resolveReadableUrl("s3://bkt/b.tif", controller.signal);
    controller.abort();
    await assert.rejects(abortedCall, (error: Error) => error.name === "AbortError");

    // Let the aborted Rust registration complete and report handle #1 evicted.
    releaseAbortedReg();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Even though the waiter for b.tif aborted, handle #1 was purged from signedUrlCache.
    const urlA2 = await resolveReadableUrl("s3://bkt/a.tif");
    assert.notEqual(urlA2, urlA1);
    assert.equal(counter, 3);

    // Invalidating credentials orders clear_s3_media_objects ahead of the next registration.
    events.length = 0;
    signer.invalidateCredentials?.({ bucket: "bkt" });
    const afterClear = resolveReadableUrl("s3://bkt/c.tif");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(events, ["clear:start"]);
    releaseClear();
    await afterClear;
    assert.deepEqual(events, ["clear:start", "clear:end", "register:c.tif"]);
  });

  it("retries native registration once when a concurrent clear cancels the first attempt", async () => {
    let attempts = 0;
    let triggerClear: () => void = () => undefined;
    const clearReady = new Promise<void>((resolve) => {
      triggerClear = resolve;
    });

    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string) => {
      if (cmd === "clear_s3_media_objects") return 0 as T;
      attempts += 1;
      if (attempts === 1) {
        triggerClear();
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error("S3 media registration was cancelled because credentials were cleared.");
      }
      const handle = "d".repeat(64);
      return {
        handle,
        path: `/object/${handle}/retry.tif`,
        expiresAtMs: Date.now() + 3_600_000,
        region: "us-east-1",
        evictedHandles: [],
      } as T;
    };

    const conn = makeConnection("retry-clear-conn", {
      source: "profile",
      buckets: ["bkt"],
    });
    const signer = createS3Signer(() => [conn], undefined, {
      useNativeProtocol: true,
      invokeFn,
      platform: "macos",
    });
    registerS3UrlSigner(signer);

    const pending = resolveReadableUrl("s3://bkt/retry.tif");
    await clearReady;
    signer.invalidateCredentials?.({ bucket: "bkt" });
    const resolved = await pending;
    assert.equal(attempts, 2);
    assert.equal(resolved, `geolibre-s3://localhost/object/${"d".repeat(64)}/retry.tif`);
  });

  it("keeps browser presigned HTTPS fallback intact when not running in Tauri", async () => {
    const keysConn = makeConnection("web-keys", {
      source: "keys",
      buckets: ["web-private"],
      region: "us-east-1",
      accessKeyId: "AKIAWEBEXAMPLE",
      secretAccessKey: "web-secret-key",
    });

    const signer = createS3Signer(() => [keysConn], undefined, {
      useNativeProtocol: false,
    });
    registerS3UrlSigner(signer);

    const url = await resolveReadableUrl("s3://web-private/rasters/dem.tif");
    assert.equal(isNativeS3MediaUrl(url), false);
    assert.match(
      url,
      /^https:\/\/web-private\.s3\.amazonaws\.com\/rasters\/dem\.tif\?.*X-Amz-Signature=/,
    );
    assert.equal(unsignedSourceUrl(url), "s3://web-private/rasters/dem.tif");
  });

  it("routes desktop ListBuckets and ListObjectsV2 through s3_signed_xml_request without exposing credentials", async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const invokeFn: S3MediaInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "s3_signed_xml_request") {
        return {
          status: 200,
          body: "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
          region: "eu-west-1",
        } as T;
      }
      return 0 as T;
    };

    const profileConn = makeConnection("corp-profile", {
      source: "profile",
      profile: "prod",
      buckets: ["corp-bucket"],
      endpoint: "https://minio.corp.example",
      allowAmbientCustomEndpoint: true,
    });
    const signer = createS3Signer(() => [profileConn], undefined, {
      useNativeProtocol: true,
      invokeFn,
      platform: "linux",
    });

    assert.ok(signer.signedXmlRequest);
    const resp = await signer.signedXmlRequest({
      bucket: "corp-bucket",
      key: "",
      query: { "list-type": "2", prefix: "tiles/" },
    });
    assert.equal(resp?.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, "s3_signed_xml_request");
    const req = calls[0].args?.request as Record<string, unknown>;
    assert.equal(req.bucket, "corp-bucket");
    assert.equal(req.source, "profile");
    // Ambient custom-endpoint opt-in is enforced via Rust's allowlist, not a per-request flag.
    assert.equal("allowAmbientCustomEndpoint" in req, false);
    assert.equal(
      calls.some((call) => call.cmd === "aws_resolve_credentials"),
      false,
    );

    // Rust allowlist commands invoke cleanly.
    const allowlistCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const allowInvoke: S3MediaInvokeFn = async <T>(cmd: string, args?: Record<string, unknown>) => {
      allowlistCalls.push({ cmd, args });
      return ["https://minio.corp.example"] as T;
    };
    assert.deepEqual(
      await setS3AmbientCustomEndpointAllowed("https://minio.corp.example", true, {
        invokeFn: allowInvoke,
      }),
      ["https://minio.corp.example"],
    );
    assert.deepEqual(await listS3AmbientCustomEndpoints({ invokeFn: allowInvoke }), [
      "https://minio.corp.example",
    ]);
    assert.deepEqual(
      allowlistCalls.map((c) => c.cmd),
      ["s3_set_ambient_custom_endpoint_allowed", "s3_list_ambient_custom_endpoints"],
    );
  });
});

describe("S3 native commands under the network policy", () => {
  afterEach(() => resetNetworkPolicyForTests());

  it("derives the endpoint the request reaches", () => {
    assert.equal(s3RequestUrl({ region: "EU-WEST-1" }), "https://s3.eu-west-1.amazonaws.com/");
    assert.equal(s3RequestUrl({}), "https://s3.us-east-1.amazonaws.com/");
    assert.equal(s3RequestUrl({ endpoint: " http://minio.lan:9000 " }), "http://minio.lan:9000");
  });

  it("refuses to register or list under strict offline before invoking Rust", async () => {
    setNetworkPolicy({ mode: "strict-offline", allowedOrigins: [], source: "deployment" });
    let invoked = 0;
    const invokeFn = (async () => {
      invoked += 1;
      return {} as never;
    }) as never;
    await assert.rejects(
      registerS3MediaObject(
        { bucket: "b", key: "k", pathStyle: false, requesterPays: false } as never,
        { invokeFn },
      ),
      (error: unknown) => error instanceof NetworkBlockedError,
    );
    await assert.rejects(
      executeS3SignedXmlRequest({ bucket: "b", region: "us-east-1" } as never, { invokeFn }),
      (error: unknown) => error instanceof NetworkBlockedError,
    );
    assert.equal(invoked, 0);
    // A listed endpoint is still reachable.
    setNetworkPolicy({
      mode: "strict-offline",
      allowedOrigins: ["http://minio.lan:9000"],
      source: "deployment",
    });
    await executeS3SignedXmlRequest({ bucket: "b", endpoint: "http://minio.lan:9000" } as never, {
      invokeFn,
    });
    assert.equal(invoked, 1);
  });
});
