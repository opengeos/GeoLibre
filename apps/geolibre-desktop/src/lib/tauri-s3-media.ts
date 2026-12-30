/**
 * Client helper for Tauri's native S3/MinIO SigV4 range-streaming protocol
 * (`geolibre-s3://`).
 *
 * Credentials resolved natively from `profile`, `environment`, `instance`, and
 * STS `AssumeRole` sources stay strictly inside Rust and never enter webview
 * JavaScript. For `keys` connections (access keys entered in Settings), the
 * frontend sends those keys once during registration; Rust stores them in
 * process memory and returns only an opaque session-scoped handle URL
 * (`geolibre-s3://localhost/object/<handle>/<filename>` on macOS/Linux/iOS, or
 * `http://geolibre-s3.localhost/object/<handle>/<filename>` on Windows/Android)
 * with no secrets or signatures in the URL. Readers (`geotiff.js`, `pmtiles`,
 * `@loaders.gl`/`copc`, DuckDB-WASM, `hyparquet`) then stream byte ranges
 * directly through Rust with SigV4 signing and full CORS/Range headers.
 */

import { invoke } from "@tauri-apps/api/core";
import { assertNetworkAllowed } from "./network-policy";
import { usesLocalhostCustomSchemeOrigin, type NativeMediaPlatform } from "./local-media-url";
import {
  isCustomNonAwsS3Endpoint,
  type S3Connection,
  type S3CredentialSource,
} from "./s3-connections";

export const S3_MEDIA_PROTOCOL_SCHEME = "geolibre-s3";

export type S3MediaInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface RegisterS3MediaKeysInput {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface RegisterS3MediaRoleInput {
  roleArn: string;
  externalId?: string;
  sessionName?: string;
}

export interface RegisterS3MediaObjectInput {
  bucket: string;
  key: string;
  region?: string;
  endpoint?: string;
  pathStyle?: boolean;
  requesterPays?: boolean;
  allowPrivateEndpoint?: boolean;
  connectionId?: string;
  source: S3CredentialSource;
  profile?: string;
  keys?: RegisterS3MediaKeysInput;
  role?: RegisterS3MediaRoleInput;
  ttlSecs?: number;
}

export interface S3SignedXmlRequestInput {
  bucket: string;
  key?: string;
  query?: Array<[string, string]>;
  region?: string;
  endpoint?: string;
  pathStyle?: boolean;
  allowPrivateEndpoint?: boolean;
  source: S3CredentialSource;
  profile?: string;
  keys?: RegisterS3MediaKeysInput;
  role?: RegisterS3MediaRoleInput;
}

export interface S3SignedXmlResponse {
  status: number;
  body: string;
  region?: string;
}

interface NativeRegisteredS3MediaObject {
  handle: string;
  path: string;
  expiresAtMs: number;
  region: string;
  evictedHandles?: string[];
}

/** Opaque handle metadata returned after registering an S3 object in Rust. */
export interface RegisteredS3MediaObject {
  handle: string;
  path: string;
  expiresAtMs: number;
  region: string;
  /** Handles evicted by Rust (expiry or LRU capacity) during this registration. */
  evictedHandles: string[];
  /** Platform-formatted `geolibre-s3` protocol URL ready for range readers. */
  url: string;
}

export interface S3MediaTarget {
  bucket: string;
  key: string;
  region?: string;
  requesterPays?: boolean;
  ttlSecs?: number;
}

/**
 * Platform-aware origin for the `geolibre-s3` custom URI scheme handler.
 * Windows (WebView2) and Android use `http://geolibre-s3.localhost`; macOS,
 * Linux, and iOS use `geolibre-s3://localhost`.
 */
export function nativeS3MediaOrigin(platform?: NativeMediaPlatform): string {
  return usesLocalhostCustomSchemeOrigin(platform)
    ? `http://${S3_MEDIA_PROTOCOL_SCHEME}.localhost`
    : `${S3_MEDIA_PROTOCOL_SCHEME}://localhost`;
}

function sanitizeObjectBasename(key?: string): string | null {
  if (!key) return null;
  const trimmed = key.replace(/\/+$/, "");
  const lastSlash = trimmed.lastIndexOf("/");
  const basename = (lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1)).trim();
  if (
    !basename ||
    basename === "." ||
    basename === ".." ||
    basename.length > 255 ||
    /[\x00-\x1f\x7f]/.test(basename)
  ) {
    return null;
  }
  return basename;
}

function encodeRfc3986Component(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Build a `geolibre-s3` custom-protocol URL for a registered capability handle.
 * When `options.key` has a safe filename basename (e.g. `dem.tif`,
 * `tiles.pmtiles`, `cloud.copc.laz`, `buildings.parquet`), it is appended as a
 * cosmetic suffix so format-sniffing readers preserve extension detection.
 */
export function nativeS3MediaProtocolUrl(
  handle: string,
  options?: { key?: string; platform?: NativeMediaPlatform },
): string {
  const origin = nativeS3MediaOrigin(options?.platform);
  const encodedHandle = encodeURIComponent(handle);
  const basename = sanitizeObjectBasename(options?.key);
  return basename
    ? `${origin}/object/${encodedHandle}/${encodeRfc3986Component(basename)}`
    : `${origin}/object/${encodedHandle}`;
}

/** Whether `url` targets the native Tauri `geolibre-s3` custom protocol. */
export function isNativeS3MediaUrl(url: string): boolean {
  return extractNativeS3MediaHandle(url) !== null;
}

/**
 * Extract the opaque capability handle from a `geolibre-s3` protocol URL, or
 * return `null` when `url` is not a valid `geolibre-s3` object URL.
 */
export function extractNativeS3MediaHandle(url: string): string | null {
  try {
    const parsed = new URL(url);
    const validOrigin =
      (parsed.protocol === `${S3_MEDIA_PROTOCOL_SCHEME}:` && parsed.host === "localhost") ||
      ((parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.host === `${S3_MEDIA_PROTOCOL_SCHEME}.localhost`);
    if (!validOrigin) return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length !== 2 && segments.length !== 3) return null;
    if (segments[0] !== "object") return null;
    const handle = segments[1];
    return /^[0-9a-f]{32,128}$/i.test(handle) ? handle : null;
  } catch {
    return null;
  }
}

/**
 * Convert an app {@link S3Connection} and object target into the registration
 * payload accepted by Rust's `register_s3_media_object` command.
 *
 * Profile, environment, and instance-role sources never pass secrets across
 * IPC; Rust resolves and refreshes them natively. When a user configures a
 * custom endpoint (such as local or LAN MinIO), `allowPrivateEndpoint` is
 * implicitly enabled for that connection; default AWS endpoints always leave it
 * `false`.
 */
export function buildS3MediaRegistrationRequest(
  connection: S3Connection,
  target: S3MediaTarget,
): RegisterS3MediaObjectInput {
  const endpoint = connection.endpoint.trim();
  const region = (target.region || connection.region || "").trim().toLowerCase();
  return {
    bucket: target.bucket,
    key: target.key,
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint } : {}),
    pathStyle: connection.pathStyle,
    requesterPays: target.requesterPays ?? false,
    allowPrivateEndpoint: isCustomNonAwsS3Endpoint(endpoint),
    connectionId: connection.id,
    source: connection.source,
    ...(connection.source === "profile" && connection.profile.trim()
      ? { profile: connection.profile.trim() }
      : {}),
    ...(connection.source === "keys"
      ? {
          keys: {
            accessKeyId: connection.accessKeyId,
            secretAccessKey: connection.secretAccessKey,
            ...(connection.sessionToken ? { sessionToken: connection.sessionToken } : {}),
          },
        }
      : {}),
    ...(connection.source !== "anonymous" && connection.roleArn.trim()
      ? {
          role: {
            roleArn: connection.roleArn.trim(),
            ...(connection.externalId.trim() ? { externalId: connection.externalId.trim() } : {}),
          },
        }
      : {}),
    ...(target.ttlSecs !== undefined ? { ttlSecs: target.ttlSecs } : {}),
  };
}

/**
 * Register an S3/MinIO object in Rust and return its session-scoped
 * `geolibre-s3` protocol URL.
 */
/**
 * The HTTPS endpoint an S3 request will reach: the connection's own endpoint,
 * or the regional AWS one. Used to ask the network policy before Rust signs
 * and sends anything.
 */
export function s3RequestUrl(request: { endpoint?: string; region?: string }): string {
  const endpoint = request.endpoint?.trim();
  if (endpoint) return endpoint;
  const region = request.region?.trim().toLowerCase() || "us-east-1";
  return `https://s3.${region}.amazonaws.com/`;
}

export async function registerS3MediaObject(
  request: RegisterS3MediaObjectInput,
  options?: { platform?: NativeMediaPlatform; invokeFn?: S3MediaInvokeFn },
): Promise<RegisteredS3MediaObject> {
  assertNetworkAllowed(s3RequestUrl(request), "native");
  const invokeFn = options?.invokeFn ?? invoke;
  const registered = await invokeFn<NativeRegisteredS3MediaObject>("register_s3_media_object", {
    request,
  });
  const origin = nativeS3MediaOrigin(options?.platform);
  const url = registered.path.startsWith("/object/")
    ? `${origin}${registered.path}`
    : nativeS3MediaProtocolUrl(registered.handle, {
        key: request.key,
        platform: options?.platform,
      });
  return {
    handle: registered.handle,
    path: registered.path,
    expiresAtMs: registered.expiresAtMs,
    region: registered.region,
    evictedHandles: Array.isArray(registered.evictedHandles) ? registered.evictedHandles : [],
    url,
  };
}

/** Revoke a single registered `geolibre-s3` capability handle in Rust. */
export async function revokeS3MediaObject(
  handle: string,
  options?: { invokeFn?: S3MediaInvokeFn },
): Promise<boolean> {
  const invokeFn = options?.invokeFn ?? invoke;
  return invokeFn<boolean>("revoke_s3_media_object", { handle });
}

/**
 * Revoke registered `geolibre-s3` capability handles in Rust, either for a
 * single `connectionId` or across all connections when omitted.
 */
export async function clearS3MediaObjects(
  connectionId?: string,
  options?: { invokeFn?: S3MediaInvokeFn },
): Promise<number> {
  const invokeFn = options?.invokeFn ?? invoke;
  return invokeFn<number>("clear_s3_media_objects", {
    connectionId: connectionId ?? null,
  });
}

/**
 * Build the payload for Rust's `s3_signed_xml_request` command from an app
 * {@link S3Connection}.
 */
export function buildS3SignedXmlRequest(
  connection: S3Connection,
  target: {
    bucket: string;
    key?: string;
    region?: string;
    query?: Record<string, string>;
  },
): S3SignedXmlRequestInput {
  const endpoint = connection.endpoint.trim();
  const region = (target.region || connection.region || "").trim().toLowerCase();
  const queryEntries = target.query ? Object.entries(target.query) : [];
  return {
    bucket: target.bucket,
    ...(target.key ? { key: target.key } : {}),
    ...(queryEntries.length > 0 ? { query: queryEntries } : {}),
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint } : {}),
    pathStyle: connection.pathStyle,
    allowPrivateEndpoint: isCustomNonAwsS3Endpoint(endpoint),
    source: connection.source,
    ...(connection.source === "profile" && connection.profile.trim()
      ? { profile: connection.profile.trim() }
      : {}),
    ...(connection.source === "keys"
      ? {
          keys: {
            accessKeyId: connection.accessKeyId,
            secretAccessKey: connection.secretAccessKey,
            ...(connection.sessionToken ? { sessionToken: connection.sessionToken } : {}),
          },
        }
      : {}),
    ...(connection.source !== "anonymous" && connection.roleArn.trim()
      ? {
          role: {
            roleArn: connection.roleArn.trim(),
            ...(connection.externalId.trim() ? { externalId: connection.externalId.trim() } : {}),
          },
        }
      : {}),
  };
}

/** Execute a signed S3 XML request (`ListBuckets`, `ListObjectsV2`) natively inside Rust. */
export async function executeS3SignedXmlRequest(
  request: S3SignedXmlRequestInput,
  options?: { invokeFn?: S3MediaInvokeFn },
): Promise<S3SignedXmlResponse> {
  assertNetworkAllowed(s3RequestUrl(request), "native");
  const invokeFn = options?.invokeFn ?? invoke;
  return invokeFn<S3SignedXmlResponse>("s3_signed_xml_request", { request });
}

/**
 * Add or remove a custom non-AWS endpoint origin in Rust's persisted ambient
 * AWS credential allowlist (`s3-ambient-endpoints.json`).
 */
export async function setS3AmbientCustomEndpointAllowed(
  endpoint: string,
  allowed: boolean,
  options?: { invokeFn?: S3MediaInvokeFn },
): Promise<string[]> {
  const invokeFn = options?.invokeFn ?? invoke;
  return invokeFn<string[]>("s3_set_ambient_custom_endpoint_allowed", {
    endpoint,
    allowed,
  });
}

/** List custom non-AWS endpoint origins currently allowed for ambient AWS credentials. */
export async function listS3AmbientCustomEndpoints(options?: {
  invokeFn?: S3MediaInvokeFn;
}): Promise<string[]> {
  const invokeFn = options?.invokeFn ?? invoke;
  return invokeFn<string[]>("s3_list_ambient_custom_endpoints");
}
