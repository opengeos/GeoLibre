import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  explainS3ReadError,
  registerS3UrlSigner,
  resolveReadableUrl,
  unsignedSourceUrl,
} from "../packages/core/src/s3";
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
  nativeS3MediaOrigin,
  nativeS3MediaProtocolUrl,
  registerS3MediaObject,
  revokeS3MediaObject,
  type S3MediaInvokeFn,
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
    const networkErr = new TypeError("Failed to fetch");
    assert.equal(
      await explainS3ReadError("s3://private-geo/rasters/dem.tif", networkErr),
      networkErr,
    );

    // Invalidating the connection clears its native handles in Rust.
    signer.invalidateCredentials?.({ bucket: "private-geo" });
    assert.equal(
      calls.some(
        (call) => call.cmd === "clear_s3_media_objects" && call.args?.connectionId === "aws-sso",
      ),
      true,
    );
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
});
