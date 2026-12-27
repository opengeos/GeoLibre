/**
 * The app's {@link S3UrlSigner}: resolves a connection's credentials (access
 * keys, AWS profiles including SSO, or the environment), finds each bucket's
 * region, and presigns with `@geolibre/core`. Installed once at startup by
 * {@link installS3Signer}; every reader then gets signed URLs through
 * `resolveReadableUrl`.
 */
import {
  parseS3Error,
  presignS3Url,
  registerS3UrlSigner,
  s3ObjectHttpsUrl,
  type S3Credentials,
  type S3PresignRequest,
  type S3SignedUrl,
  type S3UrlSigner,
} from "@geolibre/core";
import { invoke } from "@tauri-apps/api/core";
import { abortReason, untilAborted } from "./abortable";
import { isTauri } from "./is-tauri";
import type { NativeMediaPlatform } from "./local-media-url";
import {
  isS3ConnectionComplete,
  isS3ConnectionPublicUrl,
  matchS3Connection,
  s3ConnectionPublicUrl,
  needsDesktopResolution,
  presignLifetimeSeconds,
  type S3Connection,
} from "./s3-connections";
import {
  buildS3MediaRegistrationRequest,
  buildS3SignedXmlRequest,
  clearS3MediaObjects,
  executeS3SignedXmlRequest,
  extractNativeS3MediaHandle,
  registerS3MediaObject,
  type RegisteredS3MediaObject,
  type S3MediaInvokeFn,
} from "./tauri-s3-media";

/** How long a presigned read URL lives when the credentials do not expire sooner. */
const PRESIGN_SECONDS = 12 * 60 * 60;
/** Signed URLs and credentials this close to expiry are minted again. */
const EXPIRY_MARGIN_MS = 10 * 60 * 1000;
/** Non-expiring profile/environment credentials are re-read after this long. */
const STATIC_CREDENTIAL_TTL_MS = 15 * 60 * 1000;
const DEFAULT_REGION = "us-east-1";
const SIGNED_URL_CACHE_LIMIT = 500;

interface ResolvedCredentials extends S3Credentials {
  region?: string;
}

interface CachedCredentials {
  /** The connection fields the credentials were resolved from. */
  fingerprint: string;
  credentials: Promise<ResolvedCredentials>;
  /** Epoch ms after which the entry is resolved again. */
  refreshAt: number;
}

const credentialCache = new Map<string, CachedCredentials>();
const signedUrlCache = new Map<string, S3SignedUrl>();
/** Coalesces concurrent native registrations for the same cache key so overlapping reads mint one handle. */
const pendingNativeRegistrations = new Map<string, Promise<RegisteredS3MediaObject>>();
/** Serializes native `clear_s3_media_objects` calls ahead of subsequent registrations so clears cannot race and revoke a freshly registered handle. */
let pendingNativeClear: Promise<void> | null = null;

function scheduleNativeClear(
  connectionId?: string,
  invokeOptions?: { invokeFn?: S3MediaInvokeFn },
): void {
  const run = () =>
    clearS3MediaObjects(connectionId, invokeOptions).then(
      () => undefined,
      () => undefined,
    );
  const next = pendingNativeClear ? pendingNativeClear.then(run) : run();
  pendingNativeClear = next;
  void next.finally(() => {
    if (pendingNativeClear === next) pendingNativeClear = null;
  });
}
/**
 * Region learned from S3's wrong-region errors, keyed by {@link regionKey}: the
 * same bucket name on two endpoints (AWS and a MinIO, say) is two buckets.
 */
const bucketRegions = new Map<string, string>();
/**
 * When to probe a bucket again after a probe failed to name its region, keyed
 * like {@link bucketRegions}, so reads do not each pay for a probe while their
 * URLs stay uncached. S3 declining to say (no list permission) holds for
 * minutes; a network error, timeout or non-S3 answer only backs off briefly.
 */
const failedRegionProbes = new Map<string, number>();
const DECLINED_PROBE_RETRY_MS = 5 * 60 * 1000;
const TRANSIENT_PROBE_RETRY_MS = 30 * 1000;
/** Bumped by every invalidation, so a presign already in flight does not cache its stale result. */
let cacheGeneration = 0;
const pendingRegionProbes = new Map<string, Promise<string | null>>();

function regionKey(connection: S3Connection, bucket: string): string {
  return `${connection.endpoint}\u0000${bucket}`;
}

function connectionFingerprint(connection: S3Connection): string {
  return [
    connection.source,
    connection.profile,
    connection.accessKeyId,
    connection.secretAccessKey,
    connection.sessionToken,
    connection.endpoint,
    connection.pathStyle,
    connection.region,
    connection.roleArn,
    connection.externalId,
  ].join("\u0000");
}

async function resolveUncached(connection: S3Connection): Promise<ResolvedCredentials> {
  if (!isS3ConnectionComplete(connection)) {
    throw new Error(
      connection.source === "keys" && !connection.secretAccessKey
        ? `S3 connection "${connection.name}" has no access key.`
        : `S3 connection "${connection.name}" has an invalid role ARN.`,
    );
  }
  if (!needsDesktopResolution(connection)) {
    return {
      accessKeyId: connection.accessKeyId,
      secretAccessKey: connection.secretAccessKey,
      ...(connection.sessionToken ? { sessionToken: connection.sessionToken } : {}),
    };
  }
  if (!isTauri()) {
    throw new Error(
      `S3 connection "${connection.name}" uses an AWS profile, the environment, an instance role, or assumes an IAM role, which only the desktop app can do.`,
    );
  }
  throw new Error(
    `S3 connection "${connection.name}" uses native desktop credentials that stay inside Rust; use native geolibre-s3 reads or s3_signed_xml_request instead of browser presigning.`,
  );
}

/**
 * The connection's credentials, resolved once and shared until they near
 * expiry. A failed resolution is not cached, so signing in (or fixing the
 * profile) takes effect on the next read.
 */
export function resolveS3ConnectionCredentials(
  connection: S3Connection,
): Promise<ResolvedCredentials> {
  const fingerprint = connectionFingerprint(connection);
  const cached = credentialCache.get(connection.id);
  if (cached && cached.fingerprint === fingerprint && cached.refreshAt > Date.now()) {
    return cached.credentials;
  }
  const credentials = resolveUncached(connection);
  const entry: CachedCredentials = {
    fingerprint,
    credentials,
    // Provisional until the credentials resolve and say when they expire.
    refreshAt: Date.now() + STATIC_CREDENTIAL_TTL_MS,
  };
  credentialCache.set(connection.id, entry);
  credentials.then(
    (resolved) => {
      if (resolved.expiresAt) entry.refreshAt = resolved.expiresAt - EXPIRY_MARGIN_MS;
      else if (connection.source === "keys") entry.refreshAt = Number.POSITIVE_INFINITY;
    },
    () => {
      if (credentialCache.get(connection.id) === entry) credentialCache.delete(connection.id);
    },
  );
  return credentials;
}

/** Forgets cached credentials and signed URLs (after a sign-in or a settings change). */
export function clearS3SignerCaches(): void {
  cacheGeneration += 1;
  credentialCache.clear();
  signedUrlCache.clear();
  pendingNativeRegistrations.clear();
  failedRegionProbes.clear();
  if (isTauri()) {
    scheduleNativeClear();
  }
}

function dropEvictedHandles(evictedHandles: readonly string[]): void {
  if (evictedHandles.length === 0) return;
  const evicted = new Set(evictedHandles);
  for (const [key, entry] of [...signedUrlCache.entries()]) {
    const handle = extractNativeS3MediaHandle(entry.href);
    if (handle && evicted.has(handle)) {
      signedUrlCache.delete(key);
    }
  }
}

async function fetchText(
  url: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: string }> {
  if (isTauri()) {
    const { fetchUrlResponse } = await import("./native-http");
    const response = await fetchUrlResponse(url, { context: "S3", timeoutSecs: 30 });
    return { status: response.status, body: new TextDecoder().decode(response.body) };
  }
  const response = await fetch(url, { signal });
  return { status: response.status, body: await response.text() };
}

function presignFor(
  connection: S3Connection,
  credentials: ResolvedCredentials,
  request: S3PresignRequest,
  region: string,
  expiresIn: number,
): Promise<string> {
  const unsigned = new URL(
    s3ObjectHttpsUrl(
      { bucket: request.bucket, key: request.key },
      { region, endpoint: connection.endpoint, pathStyle: connection.pathStyle },
    ),
  );
  for (const [name, value] of Object.entries(request.query ?? {})) {
    unsigned.searchParams.set(name, value);
  }
  return presignS3Url({ url: unsigned.href, region, credentials, expiresIn });
}

/**
 * Learns an AWS bucket's region with one signed, empty listing: S3 answers a
 * request signed for the wrong region with an error naming the right one.
 * Resolves null when S3 does not say (no list permission, no network), and the
 * caller falls back to its default. Callers share the probe, so it takes no
 * signal: one caller cancelling must not turn the others' answer into null.
 */
function probeBucketRegion(
  connection: S3Connection,
  credentials: ResolvedCredentials,
  bucket: string,
): Promise<string | null> {
  const cacheKey = regionKey(connection, bucket);
  const known = bucketRegions.get(cacheKey);
  if (known) return Promise.resolve(known);
  const pending = pendingRegionProbes.get(cacheKey);
  if (pending) return pending;
  const probe = (async () => {
    const url = await presignFor(
      connection,
      credentials,
      { bucket, key: "", query: { "list-type": "2", "max-keys": "0" } },
      DEFAULT_REGION,
      300,
    );
    // Bounded, since no caller can cancel it: a stalled probe would hold the bucket's pending entry.
    const response = await fetchText(url, AbortSignal.timeout(30_000));
    if (response.status === 200) return DEFAULT_REGION;
    // A body that is no S3 error (a gateway's HTML 504) is transient too.
    const error = parseS3Error(response.body);
    return error ? error.region || null : undefined;
  })()
    // `null`: S3 answered without naming the region. `undefined`: a network
    // error, timeout or non-S3 answer, which says nothing about the bucket.
    .catch(() => undefined)
    .then((region) => {
      // Recorded here, not by a waiting caller, so it holds when every caller cancelled.
      if (region) bucketRegions.set(cacheKey, region);
      else {
        const retryMs = region === null ? DECLINED_PROBE_RETRY_MS : TRANSIENT_PROBE_RETRY_MS;
        failedRegionProbes.set(cacheKey, Date.now() + retryMs);
      }
      return region || null;
    })
    .finally(() => pendingRegionProbes.delete(cacheKey));
  pendingRegionProbes.set(cacheKey, probe);
  return probe;
}

/**
 * The region to sign for. `guessed` marks a fallback taken because the probe
 * could not say (no list permission, a timeout): a URL signed for it may be
 * wrong, so it is not cached and the next read probes again.
 */
async function regionFor(
  connection: S3Connection,
  credentials: ResolvedCredentials,
  request: S3PresignRequest,
  signal?: AbortSignal,
): Promise<{ region: string; guessed: boolean }> {
  const settled = (region: string) => ({ region, guessed: false });
  if (request.region) return settled(request.region);
  if (connection.region) return settled(connection.region);
  // ListBuckets is answered by the global endpoint, signed for us-east-1.
  if (!request.bucket) return settled(DEFAULT_REGION);
  const key = regionKey(connection, request.bucket);
  const known = bucketRegions.get(key);
  if (known) return settled(known);
  // A custom endpoint has no region errors to learn from; `us-east-1` is what
  // MinIO and most S3-compatible stores expect by default.
  if (connection.endpoint) return settled(credentials.region || DEFAULT_REGION);
  const guess = { region: credentials.region ?? DEFAULT_REGION, guessed: true };
  if (Date.now() < (failedRegionProbes.get(key) ?? 0)) {
    return guess;
  }
  const probed = await untilAborted(
    probeBucketRegion(connection, credentials, request.bucket),
    signal,
  );
  return probed ? settled(probed) : guess;
}

function cacheKey(connection: S3Connection, request: S3PresignRequest): string | null {
  // Listings carry continuation tokens and are signed per call.
  if (!request.bucket || (request.query && Object.keys(request.query).length > 0)) return null;
  // The request's region wins over the connection's, so it is part of the URL.
  return `${connection.id}\u0000${request.bucket}\u0000${request.key}\u0000${request.region ?? ""}`;
}

function rememberSignedUrl(key: string, signed: S3SignedUrl): void {
  if (signedUrlCache.size >= SIGNED_URL_CACHE_LIMIT) {
    const oldest = signedUrlCache.keys().next().value;
    if (oldest !== undefined) signedUrlCache.delete(oldest);
  }
  signedUrlCache.set(key, signed);
}

export interface CreateS3SignerOptions {
  /** Override whether object reads use Tauri's native `geolibre-s3` protocol. Defaults to `isTauri()`. */
  useNativeProtocol?: boolean;
  /** Injectable Tauri `invoke` function for tests. */
  invokeFn?: S3MediaInvokeFn;
  /** Platform override for formatting native `geolibre-s3` URLs in tests. */
  platform?: NativeMediaPlatform;
}

/**
 * Builds the signer over a live view of the configured connections.
 *
 * @param getConnections Returns the current connections (read on every call,
 *   so settings edits apply without reinstalling).
 */
export function createS3Signer(
  getConnections: () => readonly S3Connection[],
  defaultLocation?: { get(): string; set(location: string): void },
  options?: CreateS3SignerOptions,
): S3UrlSigner {
  const shouldUseNativeProtocol = () => options?.useNativeProtocol ?? isTauri();
  const invokeOptions = options?.invokeFn ? { invokeFn: options.invokeFn } : undefined;

  const presignOnce = async (
    request: S3PresignRequest,
    signal?: AbortSignal,
  ): Promise<S3SignedUrl | null> => {
    const connection = request.connectionId
      ? (getConnections().find((candidate) => candidate.id === request.connectionId) ?? null)
      : matchS3Connection(getConnections(), request.bucket);
    if (!connection) return null;

    const hasQuery = Boolean(request.query && Object.keys(request.query).length > 0);
    const isObjectRead = Boolean(request.bucket && request.key && !hasQuery);
    const useNativeForRead =
      shouldUseNativeProtocol() &&
      isObjectRead &&
      (connection.source !== "anonymous" || Boolean(connection.endpoint.trim()));

    if (useNativeForRead) {
      if (connection.source !== "anonymous" && !isS3ConnectionComplete(connection)) {
        throw new Error(
          connection.source === "keys" && !connection.secretAccessKey
            ? `S3 connection "${connection.name}" has no access key.`
            : `S3 connection "${connection.name}" has an invalid role ARN.`,
        );
      }
      if (request.key.split("/").some((segment) => segment === "." || segment === "..")) {
        throw new Error(
          `S3 object key has a "." or ".." segment a URL cannot address: ${request.key}`,
        );
      }
      const generation = cacheGeneration;
      const key = cacheKey(connection, request);
      const cached = key ? signedUrlCache.get(key) : undefined;
      if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached;

      if (signal?.aborted) throw abortReason(signal);
      let inFlight = key ? pendingNativeRegistrations.get(key) : undefined;
      if (!inFlight) {
        const knownRegion =
          request.region ||
          connection.region ||
          bucketRegions.get(regionKey(connection, request.bucket));
        const payload = buildS3MediaRegistrationRequest(connection, {
          bucket: request.bucket,
          key: request.key,
          ...(knownRegion ? { region: knownRegion } : {}),
          ttlSecs: PRESIGN_SECONDS,
        });
        const clearBarrier = pendingNativeClear;
        const doRegister = () =>
          registerS3MediaObject(payload, {
            platform: options?.platform,
            invokeFn: options?.invokeFn,
          });
        // Wait for any in-flight native clear before registering, and process
        // `evictedHandles` on the shared registration promise before any caller
        // abort signal so LRU evictions are never lost when a waiter aborts.
        const registration = (clearBarrier ? clearBarrier.then(doRegister) : doRegister()).then(
          (registered) => {
            dropEvictedHandles(registered.evictedHandles);
            return registered;
          },
        );
        inFlight = registration;
        if (key) {
          pendingNativeRegistrations.set(key, registration);
          void registration
            .catch(() => undefined)
            .finally(() => {
              if (pendingNativeRegistrations.get(key) === registration) {
                pendingNativeRegistrations.delete(key);
              }
            });
        }
      }
      const registered = await untilAborted(inFlight, signal);
      if (signal?.aborted) throw abortReason(signal);
      const signed: S3SignedUrl = {
        href: registered.url,
        expiresAt: registered.expiresAtMs,
      };
      if (key && generation === cacheGeneration) rememberSignedUrl(key, signed);
      return signed;
    }

    if (connection.source === "anonymous") {
      const href = s3ObjectHttpsUrl(
        { bucket: request.bucket, key: request.key },
        {
          region: request.region || connection.region,
          endpoint: connection.endpoint,
          pathStyle: connection.pathStyle,
        },
      );
      const url = new URL(href);
      for (const [name, value] of Object.entries(request.query ?? {})) {
        url.searchParams.set(name, value);
      }
      return { href: url.href, expiresAt: Number.POSITIVE_INFINITY };
    }
    const generation = cacheGeneration;
    const key = cacheKey(connection, request);
    const cached = key ? signedUrlCache.get(key) : undefined;
    if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached;

    // A cancelled caller should not start an SSO refresh either.
    if (signal?.aborted) throw abortReason(signal);
    const credentials = await resolveS3ConnectionCredentials(connection);
    // The lookup takes no signal; a cancelled caller gets no URL.
    if (signal?.aborted) throw abortReason(signal);
    const lifetime = () => {
      const seconds = presignLifetimeSeconds(credentials.expiresAt, Date.now(), PRESIGN_SECONDS);
      if (seconds === null) {
        // Say so now rather than sign (or probe a region with) credentials S3
        // will refuse; the next read resolves them afresh.
        credentialCache.delete(connection.id);
        throw new Error(`The credentials of S3 connection "${connection.name}" have expired.`);
      }
      return seconds;
    };
    lifetime();
    const { region, guessed } = await regionFor(connection, credentials, request, signal);
    // Again: the credentials may have expired during the region probe.
    const expiresIn = lifetime();
    const href = await presignFor(connection, credentials, request, region, expiresIn);
    const signed = { href, expiresAt: Date.now() + expiresIn * 1000 };
    if (key && !guessed && generation === cacheGeneration) rememberSignedUrl(key, signed);
    return signed;
  };

  return {
    ...(defaultLocation
      ? {
          defaultLocation: () => defaultLocation.get(),
          setDefaultLocation: (location: string) => defaultLocation.set(location),
        }
      : {}),
    covers: (bucket) => matchS3Connection(getConnections(), bucket) !== null,
    publicUrl: (location) => s3ConnectionPublicUrl(getConnections(), location),
    isPublicUrl: (url, bucket) => isS3ConnectionPublicUrl(getConnections(), url, bucket),
    connections: () =>
      getConnections().map(({ id, name, buckets }) => ({ id, name, buckets: [...buckets] })),
    fetchText,
    ...(shouldUseNativeProtocol()
      ? {
          async signedXmlRequest(request: S3PresignRequest, signal?: AbortSignal) {
            const connection = request.connectionId
              ? (getConnections().find((candidate) => candidate.id === request.connectionId) ??
                null)
              : matchS3Connection(getConnections(), request.bucket);
            if (!connection) return null;
            if (connection.source !== "anonymous" && !isS3ConnectionComplete(connection)) {
              throw new Error(
                connection.source === "keys" && !connection.secretAccessKey
                  ? `S3 connection "${connection.name}" has no access key.`
                  : `S3 connection "${connection.name}" has an invalid role ARN.`,
              );
            }
            if (signal?.aborted) throw abortReason(signal);
            const knownRegion =
              request.region ||
              connection.region ||
              (request.bucket ? bucketRegions.get(regionKey(connection, request.bucket)) : "");
            const payload = buildS3SignedXmlRequest(connection, {
              bucket: request.bucket,
              key: request.key,
              ...(knownRegion ? { region: knownRegion } : {}),
              ...(request.query ? { query: request.query } : {}),
            });
            const response = await untilAborted(
              executeS3SignedXmlRequest(payload, invokeOptions),
              signal,
            );
            if (signal?.aborted) throw abortReason(signal);
            if (response.region && request.bucket) {
              bucketRegions.set(regionKey(connection, request.bucket), response.region);
            }
            return { status: response.status, body: response.body };
          },
        }
      : {}),
    invalidateCredentials({ bucket, connectionId }) {
      const connection = connectionId
        ? getConnections().find((candidate) => candidate.id === connectionId)
        : matchS3Connection(getConnections(), bucket ?? "");
      if (!connection) return;
      cacheGeneration += 1;
      credentialCache.delete(connection.id);
      const prefix = `${connection.id}\u0000`;
      for (const key of [...signedUrlCache.keys()]) {
        if (key.startsWith(prefix)) signedUrlCache.delete(key);
      }
      for (const key of [...pendingNativeRegistrations.keys()]) {
        if (key.startsWith(prefix)) pendingNativeRegistrations.delete(key);
      }
      if (shouldUseNativeProtocol()) {
        scheduleNativeClear(connection.id, invokeOptions);
      }
      // A probe signed with the refused credentials may have failed for that
      // reason alone, so let the next read probe again.
      if (bucket) failedRegionProbes.delete(regionKey(connection, bucket));
      else {
        const endpoint = regionKey(connection, "");
        for (const key of [...failedRegionProbes.keys()]) {
          if (key.startsWith(endpoint)) failedRegionProbes.delete(key);
        }
      }
    },
    async presign(request, signal) {
      const generation = cacheGeneration;
      try {
        const signed = await presignOnce(request, signal);
        // Credentials were invalidated mid-flight (S3 refused them), so this URL
        // carries the rejected ones: sign again with freshly resolved credentials.
        return generation === cacheGeneration ? signed : presignOnce(request, signal);
      } catch (error) {
        // A native registration that was cancelled by a concurrent settings
        // clear/invalidation should retry once with the updated generation,
        // while caller aborts and unrelated errors propagate immediately.
        if (generation !== cacheGeneration && !signal?.aborted) {
          return presignOnce(request, signal);
        }
        throw error;
      }
    },
  };
}

/**
 * Installs the signer for the app's lifetime. Connection edits change what it
 * signs with immediately; cached credentials and URLs are dropped whenever the
 * connection list changes.
 *
 * @param getConnections Returns the current connections.
 * @param subscribe Registers a listener for connection changes; returns an unsubscribe.
 * @param defaultLocation Reads and persists the S3 browser's default location.
 * @returns A function that uninstalls the signer.
 */
export function installS3Signer(
  getConnections: () => readonly S3Connection[],
  subscribe: (listener: () => void) => () => void,
  defaultLocation?: { get(): string; set(location: string): void },
): () => void {
  registerS3UrlSigner({
    ...createS3Signer(getConnections, defaultLocation),
    onConnectionsChange: subscribe,
  });
  const unsubscribe = subscribe(clearS3SignerCaches);
  return () => {
    unsubscribe();
    registerS3UrlSigner(null);
  };
}

/** What {@link testS3Connection} found. */
export type S3ConnectionTestResult =
  | { kind: "listed"; bucket: string; objectCount: number }
  | { kind: "credentials"; accessKeyHint: string };

/**
 * Checks a (possibly unsaved) connection: resolves its credentials and, when
 * it names a concrete bucket, lists one key from it.
 *
 * @param connection The connection as edited in Settings.
 * @returns What worked.
 * @throws With S3's own error message when the listing is refused.
 */
export async function testS3Connection(connection: S3Connection): Promise<S3ConnectionTestResult> {
  const probe = { ...connection, id: `test-${connection.id}` };
  credentialCache.delete(probe.id);
  const bucket = connection.buckets.find((pattern) => !pattern.includes("*"));
  if (!bucket) {
    if (connection.source === "anonymous") return { kind: "credentials", accessKeyHint: "" };
    if (isTauri()) {
      if (!isS3ConnectionComplete(probe)) {
        throw new Error(
          probe.source === "keys" && !probe.secretAccessKey
            ? `S3 connection "${probe.name}" has no access key.`
            : `S3 connection "${probe.name}" has an invalid role ARN.`,
        );
      }
      const tested = await invoke<{ accessKeyHint: string; region?: string }>(
        "aws_test_credentials",
        {
          source: probe.source,
          profile: probe.profile || null,
          keys:
            probe.source === "keys"
              ? {
                  accessKeyId: probe.accessKeyId,
                  secretAccessKey: probe.secretAccessKey,
                  sessionToken: probe.sessionToken || null,
                }
              : null,
          role: probe.roleArn
            ? { roleArn: probe.roleArn, externalId: probe.externalId || null }
            : null,
          region: probe.region || null,
        },
      );
      return { kind: "credentials", accessKeyHint: tested.accessKeyHint };
    }
    const credentials = await resolveS3ConnectionCredentials(probe);
    return { kind: "credentials", accessKeyHint: credentials.accessKeyId.slice(-4) };
  }
  if (isTauri()) {
    if (probe.source !== "anonymous" && !isS3ConnectionComplete(probe)) {
      throw new Error(
        probe.source === "keys" && !probe.secretAccessKey
          ? `S3 connection "${probe.name}" has no access key.`
          : `S3 connection "${probe.name}" has an invalid role ARN.`,
      );
    }
    const payload = buildS3SignedXmlRequest(probe, {
      bucket,
      key: "",
      query: { "list-type": "2", "max-keys": "1" },
    });
    const response = await executeS3SignedXmlRequest(payload);
    if (response.status !== 200) {
      const error = parseS3Error(response.body);
      throw new Error(
        error ? `${error.code}: ${error.message}` : `S3 answered HTTP ${response.status}.`,
      );
    }
    const count = Number(response.body.match(/<KeyCount>(\d+)<\/KeyCount>/)?.[1] ?? 0);
    return { kind: "listed", bucket, objectCount: count };
  }
  const signer = createS3Signer(() => [{ ...probe, buckets: [] }]);
  const signed = await signer.presign({
    bucket,
    key: "",
    query: { "list-type": "2", "max-keys": "1" },
  });
  if (!signed) throw new Error("The connection does not cover this bucket.");
  const response = await fetchText(signed.href);
  if (response.status !== 200) {
    const error = parseS3Error(response.body);
    throw new Error(
      error ? `${error.code}: ${error.message}` : `S3 answered HTTP ${response.status}.`,
    );
  }
  const count = Number(response.body.match(/<KeyCount>(\d+)<\/KeyCount>/)?.[1] ?? 0);
  return { kind: "listed", bucket, objectCount: count };
}

/** A profile from the shared AWS config files. */
export interface AwsProfileSummary {
  name: string;
  kind: "static" | "sso" | "process" | "role" | "other";
  region?: string;
}

/** The profiles in `~/.aws/config` and `~/.aws/credentials` (desktop only). */
export async function listAwsProfiles(): Promise<AwsProfileSummary[]> {
  if (!isTauri()) return [];
  return invoke<AwsProfileSummary[]>("aws_list_profiles");
}

interface SsoLoginStart {
  loginId: string;
  verificationUri: string;
  userCode: string;
  interval: number;
  expiresIn: number;
}

/**
 * Signs in to IAM Identity Center for an SSO profile with the device flow,
 * the same way `aws sso login` does, and caches the token where the AWS CLI
 * keeps it.
 *
 * @param profile The SSO profile name.
 * @param onCode Called with the page to open and the code the user confirms there.
 * @param signal Stops polling.
 */
export async function signInWithAwsSso(
  profile: string,
  onCode: (verificationUri: string, userCode: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const start = await invoke<SsoLoginStart>("aws_sso_login_start", { profile });
  onCode(start.verificationUri, start.userCode);
  let interval = Math.max(1, start.interval) * 1000;
  const deadline = Date.now() + start.expiresIn * 1000;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, interval);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new DOMException("Sign-in cancelled", "AbortError"));
        },
        { once: true },
      );
    });
    const status = await invoke<string>("aws_sso_login_poll", { loginId: start.loginId });
    if (status === "complete") {
      clearS3SignerCaches();
      return;
    }
    if (status === "slow_down") interval += 5000;
  }
  throw new Error("The AWS sign-in code expired. Start the sign-in again.");
}
