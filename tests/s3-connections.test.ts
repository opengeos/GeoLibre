import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  isCredentialedS3Url,
  registerS3UrlSigner,
  resolveReadableUrl,
} from "../packages/core/src/s3";
import {
  createS3Connection,
  isCustomNonAwsS3Endpoint,
  isS3ConnectionComplete,
  matchS3Connection,
  needsDesktopResolution,
  normalizeS3Connections,
  normalizeS3DefaultLocation,
  normalizeS3EndpointOrigin,
  optedInAmbientS3EndpointOrigins,
  parseBucketPatterns,
  presignLifetimeSeconds,
  s3PublicUrlBaseProblem,
  type S3Connection,
} from "../apps/geolibre-desktop/src/lib/s3-connections";
import {
  desktopSettingsSecretAccounts,
  mergeDesktopSettingsSecrets,
  splitDesktopSettingsSecrets,
} from "../apps/geolibre-desktop/src/lib/desktop-settings-secrets";
import { normalizeDesktopSettings } from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import { resolveCloudUrls } from "../apps/geolibre-desktop/src/lib/sql-cloud-urls";
import { mergeEditedS3Connection } from "../apps/geolibre-desktop/src/lib/desktop-settings-sync";
import { createS3Signer } from "../apps/geolibre-desktop/src/lib/s3-signer";

function connection(id: string, patch: Partial<S3Connection> = {}): S3Connection {
  return { ...createS3Connection(id, id), ...patch };
}

describe("S3 connections", () => {
  it("parses bucket lists in any separator and s3:// form", () => {
    assert.deepEqual(parseBucketPatterns("a, s3://b/prefix  c-*\nbad/name a"), [
      "a",
      "b",
      "c-*",
      "bad",
    ]);
  });

  it("normalizes stored connections, dropping invalid and duplicate ids", () => {
    const normalized = normalizeS3Connections([
      { id: "one", name: " One ", source: "profile", buckets: ["x"], region: "US-WEST-2" },
      { id: "one", name: "dup" },
      { id: "bad id!" },
      { id: "two", source: "nonsense", roleArn: " arn:aws:iam::123456789012:role/R " },
      "junk",
    ]);
    assert.equal(normalized.length, 2);
    assert.equal(normalized[0].name, "One");
    assert.equal(normalized[0].region, "us-west-2");
    assert.equal(normalized[1].source, "keys");
    assert.equal(normalized[1].roleArn, "arn:aws:iam::123456789012:role/R");
  });

  it("prefers exact bucket names, then wildcards, then the catch-all", () => {
    const connections = [
      connection("all"),
      connection("wild", { buckets: ["data-*"] }),
      connection("exact", { buckets: ["data-prod"] }),
    ];
    assert.equal(matchS3Connection(connections, "data-prod")?.id, "exact");
    assert.equal(matchS3Connection(connections, "DATA-dev")?.id, "wild");
    assert.equal(matchS3Connection(connections, "other")?.id, "all");
    assert.equal(matchS3Connection([connection("x", { buckets: ["y"] })], "z"), null);
  });

  it("knows which connections need the desktop app", () => {
    assert.equal(needsDesktopResolution(connection("k")), false);
    assert.equal(needsDesktopResolution(connection("p", { source: "profile" })), true);
    assert.equal(needsDesktopResolution(connection("i", { source: "instance" })), true);
    assert.equal(
      needsDesktopResolution(connection("r", { roleArn: "arn:aws:iam::123456789012:role/R" })),
      true,
    );
    assert.equal(
      needsDesktopResolution(connection("a", { source: "anonymous", roleArn: "arn:x" })),
      false,
    );
  });

  it("checks keys and role ARNs before resolving", () => {
    assert.equal(isS3ConnectionComplete(connection("k")), false);
    const keys = connection("k", { accessKeyId: "A", secretAccessKey: "S" });
    assert.equal(isS3ConnectionComplete(keys), true);
    assert.equal(isS3ConnectionComplete({ ...keys, roleArn: "not-an-arn" }), false);
    assert.equal(
      isS3ConnectionComplete({ ...keys, roleArn: "arn:aws:iam::123456789012:role/path/R" }),
      true,
    );
  });

  it("normalizes the default browser location to a folder URI", () => {
    assert.equal(normalizeS3DefaultLocation("my-bucket/data"), "s3://my-bucket/data/");
    assert.equal(normalizeS3DefaultLocation(" s3://my-bucket "), "s3://my-bucket/");
    assert.equal(normalizeS3DefaultLocation("s3://bkt/x/"), "s3://bkt/x/");
    assert.equal(normalizeS3DefaultLocation("!!"), "");
    assert.equal(normalizeS3DefaultLocation(42), "");
  });
});

describe("S3 public URL base", () => {
  const plain = "https://pub-x.r2.dev";

  it("applies a plain base only to a connection naming one bucket", () => {
    const problem = (patch: Partial<S3Connection>) =>
      s3PublicUrlBaseProblem(connection("c", patch));
    assert.equal(problem({}), null);
    assert.equal(problem({ buckets: ["b"], publicUrlBase: plain }), null);
    assert.equal(problem({ publicUrlBase: plain }), "ambiguous");
    assert.equal(problem({ buckets: ["a", "b"], publicUrlBase: plain }), "ambiguous");
    assert.equal(problem({ buckets: ["b-*"], publicUrlBase: plain }), "ambiguous");
    assert.equal(problem({ publicUrlBase: "https://cdn.test/{bucket}" }), null);
    assert.equal(problem({ buckets: ["b"], publicUrlBase: "cdn.test" }), "invalid");
  });

  it("resolves through the connection that covers the bucket", () => {
    const signer = createS3Signer(() => [
      connection("one", { buckets: ["one"], publicUrlBase: plain }),
      connection("private", { buckets: ["private"] }),
      connection("many", { buckets: ["m-*"], publicUrlBase: "https://cdn.test/{bucket}" }),
      connection("rest", { publicUrlBase: plain }),
    ]);
    assert.equal(signer.publicUrl?.({ bucket: "one", key: "a b.tif" }), `${plain}/a%20b.tif`);
    assert.equal(signer.publicUrl?.({ bucket: "m-1", key: "k" }), "https://cdn.test/m-1/k");
    assert.equal(signer.publicUrl?.({ bucket: "private", key: "k" }), null);
    assert.equal(signer.publicUrl?.({ bucket: "other", key: "k" }), null);
  });

  it("reads an AWS-hosted public URL unsigned, and still signs the s3:// URI", async () => {
    const keyed = connection("aws", {
      buckets: ["maps"],
      region: "us-west-2",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
      publicUrlBase: "https://maps.s3.us-west-2.amazonaws.com",
    });
    const publicUrl = `${keyed.publicUrlBase}/a%20b.tif`;
    try {
      registerS3UrlSigner(createS3Signer(() => [keyed]));
      assert.equal(isCredentialedS3Url(publicUrl), false);
      assert.equal(await resolveReadableUrl(publicUrl), publicUrl);
      assert.equal(isCredentialedS3Url("s3://maps/a b.tif"), true);
      assert.match(await resolveReadableUrl("s3://maps/a b.tif"), /X-Amz-Signature=/);

      // A base with a path: that path is part of the parsed key.
      const prefixed = { ...keyed, publicUrlBase: `${keyed.publicUrlBase}/public` };
      registerS3UrlSigner(createS3Signer(() => [prefixed]));
      const inside = `${prefixed.publicUrlBase}/a%20b.tif`;
      assert.equal(await resolveReadableUrl(inside), inside);
      // Outside the base, or in another connection's bucket, still signed.
      for (const url of [publicUrl, `${prefixed.publicUrlBase}-not/a.tif`]) {
        assert.match(await resolveReadableUrl(url), /X-Amz-Signature=/);
      }
      // {bucket} in the path matches the bucket's own name only.
      const nested = { ...keyed, publicUrlBase: `${keyed.publicUrlBase}/{bucket}` };
      registerS3UrlSigner(createS3Signer(() => [nested]));
      const own = `${keyed.publicUrlBase}/maps/a.tif`;
      assert.equal(await resolveReadableUrl(own), own);
      assert.match(
        await resolveReadableUrl(`${keyed.publicUrlBase}/private/a.tif`),
        /X-Amz-Signature=/,
      );
      const template = { ...keyed, publicUrlBase: "https://{bucket}.s3.us-west-2.amazonaws.com" };
      const other = { ...keyed, id: "other", buckets: ["private"], publicUrlBase: "" };
      registerS3UrlSigner(createS3Signer(() => [template, other]));
      assert.equal(await resolveReadableUrl(publicUrl), publicUrl);
      assert.match(
        await resolveReadableUrl("https://private.s3.us-west-2.amazonaws.com/a.tif"),
        /X-Amz-Signature=/,
      );

      registerS3UrlSigner(createS3Signer(() => [{ ...keyed, publicUrlBase: "" }]));
      assert.equal(isCredentialedS3Url(publicUrl), true);
      assert.match(await resolveReadableUrl(publicUrl), /X-Amz-Signature=/);
    } finally {
      registerS3UrlSigner(null);
    }
  });

  it("survives storage and a merge with another window's edit", () => {
    const [stored] = normalizeS3Connections([{ id: "c", publicUrlBase: ` ${plain} ` }]);
    assert.equal(stored.publicUrlBase, plain);
    assert.equal(normalizeS3Connections([{ id: "c" }])[0].publicUrlBase, "");
    const before = connection("c");
    const merged = mergeEditedS3Connection({ ...before, name: "Renamed" }, before, {
      ...before,
      publicUrlBase: plain,
    });
    assert.equal(merged.name, "Renamed");
    assert.equal(merged.publicUrlBase, plain);
  });
});

describe("S3 signing region", () => {
  it("prefers an AWS URL region over a connection default", async () => {
    const regionalConnection = connection("regional", {
      source: "keys",
      region: "eu-west-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
    });
    const signer = createS3Signer(() => [regionalConnection]);
    const signed = await signer.presign({ bucket: "bucket", key: "key", region: "us-west-2" });
    assert.ok(signed);
    assert.match(
      signed.href,
      /X-Amz-Credential=AKIAEXAMPLE%2F[^&]*%2Fus-west-2%2Fs3%2Faws4_request/,
    );
    // The same object named through another region must not reuse that URL.
    const other = await signer.presign({ bucket: "bucket", key: "key", region: "ap-southeast-2" });
    assert.ok(other);
    assert.match(other.href, /%2Fap-southeast-2%2Fs3%2Faws4_request/);
  });

  it("uses an AWS URL region ahead of the default for anonymous connections", async () => {
    const anonymousConnection = connection("anonymous", {
      source: "anonymous",
      region: "eu-west-1",
    });
    const signer = createS3Signer(() => [anonymousConnection]);
    const signed = await signer.presign({ bucket: "bucket", key: "key", region: "us-west-2" });
    assert.ok(signed);
    assert.equal(new URL(signed.href).hostname, "bucket.s3.us-west-2.amazonaws.com");
  });

  it("keeps a cancelled caller from caching a fallback or failing a shared probe", async (t) => {
    let answerProbe: (response: Response) => void = () => undefined;
    let fetchStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (fetchStarted = resolve));
    t.mock.method(globalThis, "fetch", (_url: string, init?: RequestInit) => {
      fetchStarted();
      // Honor the signal, so a caller's abort leaking into the shared probe fails the test.
      return new Promise<Response>((resolve, reject) => {
        answerProbe = resolve;
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    });
    const keysConnection = connection("probe", {
      source: "keys",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
    });
    const signer = createS3Signer(() => [keysConnection]);
    const controller = new AbortController();
    const cancelled = signer.presign({ bucket: "probed", key: "a.tif" }, controller.signal);
    const waiting = signer.presign({ bucket: "probed", key: "b.tif" });
    await started;
    controller.abort();
    await assert.rejects(cancelled, (error: Error) => error.name === "AbortError");

    answerProbe(
      new Response(
        "<Error><Code>AuthorizationHeaderMalformed</Code><Region>eu-central-1</Region></Error>",
        {
          status: 400,
        },
      ),
    );
    const other = await waiting;
    assert.match(other?.href ?? "", /%2Feu-central-1%2Fs3%2Faws4_request/);
    // The cancelled object was not cached under the default region.
    const retried = await signer.presign({ bucket: "probed", key: "a.tif" });
    assert.match(retried?.href ?? "", /%2Feu-central-1%2Fs3%2Faws4_request/);
  });

  it("refuses to sign a key that climbs out of the covered bucket", async () => {
    const pathStyle = connection("path", {
      source: "keys",
      buckets: ["private"],
      endpoint: "https://minio.test",
      pathStyle: true,
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
    });
    const signer = createS3Signer(() => [pathStyle]);
    await assert.rejects(
      signer.presign({ bucket: "private", key: "../other/secret.bin" }),
      /"\." or "\.\." segment/,
    );
  });

  it("backs off only briefly after a timeout or a non-S3 answer", async (t) => {
    const answers: Array<() => Response> = [
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      () => new Response("<html>504 Gateway Timeout</html>", { status: 504 }),
      () =>
        new Response(
          "<Error><Code>AuthorizationHeaderMalformed</Code><Region>ap-south-1</Region></Error>",
          {
            status: 400,
          },
        ),
    ];
    let probes = 0;
    t.mock.method(globalThis, "fetch", async () => answers[probes++]());
    const keysConnection = connection("flaky", {
      source: "keys",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
    });
    const signer = createS3Signer(() => [keysConnection]);
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start);
    await signer.presign({ bucket: "flaky", key: "a.tif" });
    await signer.presign({ bucket: "flaky", key: "b.tif" });
    // A timeout holds off the next probe for a moment, not for minutes...
    assert.equal(probes, 1);
    clock.mock.mockImplementation(() => start + 31_000);
    await signer.presign({ bucket: "flaky", key: "a.tif" });
    assert.equal(probes, 2);
    // ...and so does a gateway's HTML error page.
    clock.mock.mockImplementation(() => start + 62_000);
    const signed = await signer.presign({ bucket: "flaky", key: "a.tif" });
    assert.equal(probes, 3);
    assert.match(signed?.href ?? "", /%2Fap-south-1%2Fs3%2Faws4_request/);
  });

  it("does not cache a URL signed for a guessed region", async (t) => {
    let probes = 0;
    // No list permission: S3 refuses without naming the region.
    t.mock.method(globalThis, "fetch", async () => {
      probes += 1;
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    });
    const keysConnection = connection("guess", {
      source: "keys",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret",
    });
    const signer = createS3Signer(() => [keysConnection]);
    const first = await signer.presign({ bucket: "unlisted", key: "a.tif" });
    assert.match(first?.href ?? "", /%2Fus-east-1%2Fs3%2Faws4_request/);
    const second = await signer.presign({ bucket: "unlisted", key: "b.tif" });
    assert.match(second?.href ?? "", /%2Fus-east-1%2Fs3%2Faws4_request/);
    // The failed probe is remembered for a while, so other reads skip it...
    assert.equal(probes, 1);
    // ...and nothing signed for the guess was cached: once that wears off, the
    // same object probes again rather than reusing its first URL.
    const now = Date.now();
    t.mock.method(Date, "now", () => now + 6 * 60 * 1000);
    await signer.presign({ bucket: "unlisted", key: "a.tif" });
    assert.equal(probes, 2);
  });
});

describe("presign lifetime", () => {
  it("caps at the maximum, follows expiring credentials, and refuses expired ones", () => {
    assert.equal(presignLifetimeSeconds(undefined, 0, 43_200), 43_200);
    assert.equal(presignLifetimeSeconds(3_600_000, 0, 43_200), 3_600);
    assert.equal(presignLifetimeSeconds(10_000, 0, 43_200), 60);
    assert.equal(presignLifetimeSeconds(1_000, 1_000, 43_200), null);
    assert.equal(presignLifetimeSeconds(500, 1_000, 43_200), null);
  });
});

describe("S3 connection secrets", () => {
  it("keeps secret keys and session tokens out of the stored settings blob", () => {
    const settings = normalizeDesktopSettings({
      s3Connections: [
        {
          id: "s3-a",
          name: "A",
          accessKeyId: "AKIA",
          secretAccessKey: "secret",
          sessionToken: "token",
          roleArn: "arn:aws:iam::123456789012:role/R",
        },
      ],
      s3DefaultLocation: "bucket/prefix",
    });
    assert.equal(settings.s3DefaultLocation, "s3://bucket/prefix/");
    const { publicSettings, secrets } = splitDesktopSettingsSecrets(settings);
    assert.equal(publicSettings.s3Connections[0].secretAccessKey, "");
    assert.equal(publicSettings.s3Connections[0].sessionToken, "");
    assert.equal(publicSettings.s3Connections[0].accessKeyId, "AKIA");
    assert.equal(publicSettings.s3Connections[0].roleArn, "arn:aws:iam::123456789012:role/R");
    assert.deepEqual(secrets, {
      "s3.s3-a.secretAccessKey": "secret",
      "s3.s3-a.sessionToken": "token",
    });
    assert.ok(desktopSettingsSecretAccounts(settings).includes("s3.s3-a.secretAccessKey"));
    const merged = mergeDesktopSettingsSecrets(publicSettings, secrets);
    assert.equal(merged.s3Connections[0].secretAccessKey, "secret");
    assert.equal(merged.s3Connections[0].sessionToken, "token");
  });
});

describe("S3 ambient endpoint origin normalization", () => {
  it("normalizes custom endpoints to canonical origins and deduplicates across paths", () => {
    assert.equal(
      normalizeS3EndpointOrigin("https://MinIO.Example.com:443/bucket-a/"),
      "https://minio.example.com",
    );
    assert.equal(
      normalizeS3EndpointOrigin("http://127.0.0.1:9000/bucket-b"),
      "http://127.0.0.1:9000",
    );
    assert.equal(normalizeS3EndpointOrigin("minio.example.com/sub"), "https://minio.example.com");
    assert.equal(normalizeS3EndpointOrigin("https://user:pass@minio.example.com"), null);
    assert.equal(normalizeS3EndpointOrigin(""), null);

    // Standard AWS S3 service endpoints require `s3` or `s3-*` as the FIRST
    // label before `.amazonaws.com`; bucket-prefixed hosts must be treated as
    // custom endpoints so ambient credentials are not sent without opt-in.
    assert.equal(isCustomNonAwsS3Endpoint("https://s3.amazonaws.com"), false);
    assert.equal(isCustomNonAwsS3Endpoint("https://s3.us-west-2.amazonaws.com"), false);
    assert.equal(isCustomNonAwsS3Endpoint("https://s3.dualstack.eu-west-1.amazonaws.com"), false);
    assert.equal(isCustomNonAwsS3Endpoint("https://s3-fips.us-east-1.amazonaws.com"), false);
    assert.equal(
      isCustomNonAwsS3Endpoint("https://s3-fips.dualstack.us-gov-west-1.amazonaws.com"),
      false,
    );
    assert.equal(isCustomNonAwsS3Endpoint("https://s3-us-west-2.amazonaws.com"), false);
    assert.equal(isCustomNonAwsS3Endpoint("https://s3.cn-north-1.amazonaws.com.cn"), false);
    assert.equal(isCustomNonAwsS3Endpoint("https://attacker-bucket.s3.amazonaws.com"), true);
    assert.equal(
      isCustomNonAwsS3Endpoint("https://attacker-bucket.s3.us-east-1.amazonaws.com"),
      true,
    );
    assert.equal(isCustomNonAwsS3Endpoint("https://s3-owned.s3.us-east-1.amazonaws.com"), true);
    assert.equal(isCustomNonAwsS3Endpoint("https://s3-owned.amazonaws.com"), true);
    assert.equal(isCustomNonAwsS3Endpoint("https://minio.example.com"), true);

    const origins = optedInAmbientS3EndpointOrigins([
      connection("a", {
        source: "profile",
        endpoint: "https://minio.example.com/bucket-a",
        allowAmbientCustomEndpoint: true,
      }),
      connection("b", {
        source: "environment",
        endpoint: "https://MINIO.EXAMPLE.COM:443/bucket-b",
        allowAmbientCustomEndpoint: true,
      }),
      connection("c", {
        source: "keys",
        endpoint: "https://keys-only.example.com",
        allowAmbientCustomEndpoint: true,
      }),
      connection("d", {
        source: "profile",
        endpoint: "https://s3.us-west-2.amazonaws.com",
        allowAmbientCustomEndpoint: true,
      }),
    ]);
    assert.deepEqual([...origins], ["https://minio.example.com"]);
  });
});

describe("SQL cloud URLs", () => {
  it("leaves cloud URLs in quoted identifiers and comments alone", async () => {
    const sql = `SELECT 1 AS "s3://not-a-source/key" -- s3://nor/this`;
    assert.equal(await resolveCloudUrls(sql), sql);
  });

  afterEach(() => registerS3UrlSigner(null));

  it("signs covered buckets and rewrites the rest to public HTTPS", async () => {
    registerS3UrlSigner({
      covers: (bucket) => bucket === "private",
      connections: () => [],
      presign: async ({ key }) => ({
        href: `https://private.s3.amazonaws.com/${key}?X-Amz-Signature=sig`,
        expiresAt: Date.now() + 60_000,
      }),
    });
    const sql = await resolveCloudUrls(
      "SELECT * FROM read_parquet('s3://private/a.parquet') JOIN read_parquet('s3://pub/b.parquet') USING (id) -- s3://private/c",
    );
    assert.equal(
      sql,
      "SELECT * FROM read_parquet('https://private.s3.amazonaws.com/a.parquet?X-Amz-Signature=sig') JOIN read_parquet('https://pub.s3.amazonaws.com/b.parquet') USING (id) -- s3://private/c",
    );
  });
});
