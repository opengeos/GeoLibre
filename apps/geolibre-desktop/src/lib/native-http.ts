/**
 * Thin wrappers around the native Tauri HTTP commands (`fetch_url_bytes`,
 * `fetch_url_response`, and `resolve_url_redirect`) that record every call in
 * the Diagnostics network log.
 *
 * These commands run in Rust and never pass through `window.fetch`, so the
 * diagnostics fetch interceptor cannot see them; their failures used to surface
 * only in the UI that started the request. Routing every native call through
 * here makes them visible in the Diagnostics panel — success entries are gated
 * behind "Log all network requests" like ordinary fetches, while failures are
 * always recorded and classified with an actionable hint (issue #1175).
 */

import { invoke } from "@tauri-apps/api/core";
import { isCredentialUrlParam, redactUrlCredentials } from "@geolibre/core";
import { appendDiagnostic, formatUnknown, type DiagnosticInput } from "./diagnostics";
import { classifyFetchFailure } from "./fetch-error";
import { assertNetworkAllowed } from "./network-policy";
import { decodeProcessBase64 } from "./ogc-process-base64";

// Diagnostics URL/detail text is redacted for every native command so a fetch of
// a token-bearing WFS, tile, or archive URL never records the secret. The key
// registry is @geolibre/core's (the one `redactUrlCredentials` uses), so a
// credential name added there is covered here too.

/** The native HTTP commands exposed by the Tauri backend. */
export type NativeHttpCommand =
  | "fetch_url_bytes"
  | "fetch_url_response"
  | "resolve_url_redirect"
  | "ogc_process_http_request";
type NativeHttpMethod = "GET" | "POST" | "DELETE";

interface NativeHttpOptions {
  /** Short feature label (e.g. "WFS GetCapabilities") added to the record. */
  context?: string;
}

/**
 * Options for {@link fetchUrlBytes}. `timeoutSecs` lives here rather than on
 * {@link NativeHttpOptions} because only the `fetch_url_bytes` command accepts
 * a timeout argument; `resolve_url_redirect` hardcodes its own, so offering the
 * field there would invite a caller to set it and silently have no effect.
 */
interface FetchUrlBytesOptions extends NativeHttpOptions {
  /**
   * Request budget in seconds, overriding the command's tile-sized default.
   * Set it for calls that carry a whole dataset rather than a tile. The backend
   * clamps it into `[8, 600]`, so a smaller value is raised to 8 and a larger
   * one is capped at 600; the timeout can be raised but never removed.
   */
  timeoutSecs?: number;
  /** Optional response byte limit, enforced while the native body is read. */
  maxBytes?: number;
}

interface FetchUrlResponseOptions extends FetchUrlBytesOptions {
  /** Content negotiation for protocols whose representations share one URL. */
  accept?: string;
  /** Preserve non-2xx status without reading its body; defaults to false. */
  discardErrorBody?: boolean;
}

function diagnosticUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    const keys = [...parsed.searchParams.keys()];
    for (const key of keys) {
      if (isCredentialUrlParam(key)) {
        parsed.searchParams.set(key, "[redacted]");
      }
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function diagnosticError(error: unknown): string {
  return formatUnknown(error)
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => redactUrlCredentials(url))
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1[credentials]@");
}

function recordSource(command: NativeHttpCommand, context?: string): string {
  return context ? `native ${command} — ${context}` : `native ${command}`;
}

/**
 * Builds the info-level diagnostics record for a successful native HTTP call.
 * Exported for testing (the wrapper cannot run without the Tauri runtime).
 */
export function nativeHttpSuccessRecord(
  command: NativeHttpCommand,
  url: string,
  durationMs: number,
  context?: string,
  method: NativeHttpMethod = "GET",
): DiagnosticInput {
  return {
    category: "network",
    level: "info",
    message: `${method} ${command}`,
    durationMs,
    method,
    source: recordSource(command, context),
    url: diagnosticUrl(url),
  };
}

/**
 * Builds the error-level diagnostics record for a failed native HTTP call,
 * classifying the failure and prepending an actionable hint to the raw error.
 * Exported for testing (the wrapper cannot run without the Tauri runtime).
 */
export function nativeHttpFailureRecord(
  command: NativeHttpCommand,
  url: string,
  error: unknown,
  durationMs: number,
  context?: string,
  method: NativeHttpMethod = "GET",
): DiagnosticInput {
  const { kind, label, hint } = classifyFetchFailure(error);
  const rawError = diagnosticError(error);
  return {
    category: "network",
    level: "error",
    // Only append the classification when it says something useful; an ordinary
    // non-2xx status is "unknown" (label "request failed"), and appending it
    // would read as the redundant "failed (request failed)".
    message:
      kind !== "unknown" ? `${method} ${command} failed (${label})` : `${method} ${command} failed`,
    detail: hint ? `${hint}\n\n${rawError}` : rawError,
    durationMs,
    method,
    source: recordSource(command, context),
    url: diagnosticUrl(url),
  };
}

async function invokeNativeHttp<T>(
  command: NativeHttpCommand,
  url: string,
  options?: FetchUrlResponseOptions,
  payload?: { method: NativeHttpMethod; body?: string; accept?: string; preferAsync?: boolean },
): Promise<T> {
  // Strict offline mode: refused before the Rust side opens a socket.
  assertNetworkAllowed(url);
  const startedAt = performance.now();
  try {
    // `timeoutSecs` is omitted rather than sent as undefined so the Rust side
    // sees an absent argument and applies its own default.
    const result = await invoke<T>(command, {
      url,
      ...(options?.timeoutSecs === undefined ? {} : { timeoutSecs: options.timeoutSecs }),
      ...(options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options?.accept === undefined ? {} : { accept: options.accept }),
      ...(options?.discardErrorBody === undefined
        ? {}
        : { discardErrorBody: options.discardErrorBody }),
      ...payload,
    });
    appendDiagnostic(
      nativeHttpSuccessRecord(
        command,
        url,
        Math.round(performance.now() - startedAt),
        options?.context,
        payload?.method,
      ),
    );
    return result;
  } catch (error) {
    appendDiagnostic(
      nativeHttpFailureRecord(
        command,
        url,
        error,
        Math.round(performance.now() - startedAt),
        options?.context,
        payload?.method,
      ),
    );
    throw error;
  }
}

/**
 * Normalizes a native binary IPC response (`ArrayBuffer`, `Uint8Array`, or
 * legacy `number[]`) into a `Uint8Array` without unnecessary copies.
 */
export function normalizeNativeBytes(raw: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return Uint8Array.from(raw);
}

/**
 * Fetches a URL's bytes through the native `fetch_url_bytes` command (not
 * subject to browser CORS), recording the request in the diagnostics log.
 *
 * @param url - The absolute HTTP(S) URL to fetch.
 * @param options - Optional context label for the diagnostics record, and an
 *   optional request budget for callers downloading more than a tile.
 * @returns The response body bytes normalized to a `Uint8Array`.
 */
export async function fetchUrlBytes(
  url: string,
  options?: FetchUrlBytesOptions,
): Promise<Uint8Array> {
  const raw = await invokeNativeHttp<ArrayBuffer | Uint8Array | number[]>(
    "fetch_url_bytes",
    url,
    options,
  );
  return normalizeNativeBytes(raw);
}

/** A native response that keeps the status and body of a non-2xx answer. */
export interface NativeHttpResponse {
  url: string;
  status: number;
  contentType: string | null;
  body: Uint8Array;
}

/**
 * Fetches a URL through the native `fetch_url_response` command (not subject to
 * browser CORS), keeping the status, content type and body even when the
 * status is not a success. Use it where an error answer carries a body the
 * caller must read, such as an OGC `ExceptionReport` on a 400; plain downloads
 * should keep using {@link fetchUrlBytes}.
 *
 * @param url - The absolute HTTP(S) URL to fetch.
 * @param options - Diagnostics context, request budget and body limit.
 * @returns The status, content type and body bytes.
 */
export async function fetchUrlResponse(
  url: string,
  options?: FetchUrlResponseOptions,
): Promise<NativeHttpResponse> {
  const raw = await invokeNativeHttp<{
    status: number;
    final_url?: string;
    content_type: string | null;
    body: number[] | Uint8Array;
  }>("fetch_url_response", url, options);
  return {
    status: raw.status,
    url: raw.final_url ?? url,
    contentType: raw.content_type,
    body: raw.body instanceof Uint8Array ? raw.body : new Uint8Array(raw.body),
  };
}

/**
 * Resolves a redirecting/short URL to its final XYZ template through the native
 * `resolve_url_redirect` command, recording the request in the diagnostics log.
 *
 * @param url - The short or redirecting HTTP(S) URL to resolve.
 * @param options - Optional context label for the diagnostics record.
 * @returns The resolved URL.
 */
export function resolveUrlRedirect(url: string, options?: NativeHttpOptions): Promise<string> {
  return invokeNativeHttp<string>("resolve_url_redirect", url, options);
}

/** Status and routing headers needed by asynchronous OGC process jobs. */
export interface NativeProcessHttpResponse extends NativeHttpResponse {
  url: string;
  location: string | null;
  retryAfter: string | null;
  link: string | null;
  bodyReadFailed?: boolean;
}

/** Execute a bounded OGC process request through the guarded native command. */
export async function requestOgcProcess(
  url: string,
  options: FetchUrlBytesOptions & {
    method: NativeHttpMethod;
    body?: string;
    accept?: string;
    preferAsync?: boolean;
  },
): Promise<NativeProcessHttpResponse> {
  const { method, body, accept, preferAsync, ...limits } = options;
  const raw = await invokeNativeHttp<{
    status: number;
    final_url: string;
    content_type: string | null;
    location: string | null;
    retry_after: string | null;
    link: string | null;
    body_base64: string;
    body_read_failed?: boolean;
  }>(
    "ogc_process_http_request",
    url,
    { ...limits, context: limits.context ?? "OGC API Processes" },
    { method, body, accept, preferAsync },
  );
  return {
    status: raw.status,
    url: raw.final_url,
    contentType: raw.content_type,
    location: raw.location,
    retryAfter: raw.retry_after,
    link: raw.link ?? null,
    body: decodeProcessBase64(raw.body_base64),
    ...(raw.body_read_failed ? { bodyReadFailed: true } : {}),
  };
}
