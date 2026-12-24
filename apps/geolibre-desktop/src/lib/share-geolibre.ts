// Uploads a serialized GeoLibre project to a share server via its
// `POST /api/projects` endpoint, authenticated with an OAuth access token or
// a personal API token. Used by the Project > Share action.
//
// The host is share.geolibre.app unless the deployment names another one; see
// `resolveShareHost` for the precedence and for why a rejected value disables
// sharing instead of falling back to the hosted service.

import {
  DEFAULT_PROJECT_NAME,
  parseProject,
  redactCredentials,
  serializeProject,
} from "@geolibre/core";
import { withoutEmbeddedProjectRaster } from "@geolibre/plugins/raster-layer-sync";
import { readDeploymentEnvValue, type EnvRecord } from "./deployment-env";
import { EXPECTED_STATUS_HEADER } from "./diagnostics";
import { isSerializationTooLargeError } from "./project-serialization-limits";
import { getShareFetch } from "./share-fetch";

/** `organization` is readable by every signed-in member of the owning organization. */
export type ShareVisibility = "public" | "unlisted" | "private" | "organization";

/**
 * Machine-readable cause for an upload failure the dialog can react to. Only
 * conditions that warrant dedicated UI (beyond showing the message) get a code.
 * `username-required` directs the user to account settings; `unauthorized`
 * prompts a fresh sign-in or replacement personal token.
 */
export type ShareUploadErrorCode = "username-required" | "unauthorized";

/**
 * Error thrown by {@link uploadProjectToShare}. Carries a human-readable message
 * plus an optional {@link ShareUploadErrorCode} so the dialog can render targeted
 * guidance (e.g. a deep link to account settings) instead of a bare string.
 */
export class ShareUploadError extends Error {
  readonly code?: ShareUploadErrorCode;

  constructor(message: string, code?: ShareUploadErrorCode) {
    super(message);
    // Restore the prototype chain so `instanceof ShareUploadError` holds even if
    // this is ever transpiled to a target where `extends Error` loses it; the
    // dialog's error branching depends on that check.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "ShareUploadError";
    this.code = code;
  }
}

// Sentinel the share server returns (as a plain 400 body) when an authenticated
// account has no username yet. Kept as a named constant so the one coupling
// point to the server's error vocabulary is obvious and easy to update.
const USERNAME_REQUIRED_PATTERN = /username required/i;

export type ShareRole = "view" | "comment" | "edit";
export type ShareExpiry = "24h" | "7d" | "30d" | "never";

export interface ActiveShare {
  id: string;
  projectSlug: string;
  title?: string;
  visibility: ShareVisibility;
  role: ShareRole;
  expiresAt: string | null;
  hasPassword: boolean;
  createdAt: string;
  projectUrl: string;
  viewerUrl: string;
}

export interface ShareUploadResult {
  id?: string;
  username: string;
  slug: string;
  projectUrl: string;
  viewerUrl: string;
  rawJsonUrl: string;
  role?: ShareRole;
  expiresAt?: string | null;
  hasPassword?: boolean;
  /**
   * Link settings the caller requested but the server's response did not
   * confirm. A server that predates these settings ignores the fields and
   * returns a plain link, so the UI must not present them as applied.
   */
  unconfirmedSettings: ShareLinkSetting[];
  /** Authoritative version count on the server (>= 1, defaulting to 1). */
  versionCount: number;
}

/** A link setting whose application the server must confirm in its response. */
export type ShareLinkSetting = "role" | "expiry" | "password";

export interface ShareUploadOptions {
  token: string;
  filename: string;
  content: string;
  visibility: ShareVisibility;
  /** Optional owning organization. Required by the server for `organization` visibility. */
  organizationId?: string;
  /** Groups that may read this project even when it is private. */
  groupIds?: string[];
  role?: ShareRole;
  expiresIn?: ShareExpiry;
  password?: string;
  /** Override the share host; defaults to the configured/production URL. */
  baseUrl?: string;
  signal?: AbortSignal;
  /** Injected for testing; defaults to the share fetch (see share-fetch.ts). */
  fetchImpl?: typeof fetch;
}

export interface SharedProjectUpdateOptions {
  token: string;
  projectId: string;
  content: string;
  expectedVersion: number;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface SharedProjectUpdateResult {
  version: number;
  versionCount: number;
  warning: string | null;
  /** Exact sanitized project content sent in the PUT request. */
  savedContent: string;
}

export interface SharedProjectVersion {
  number: number;
  createdAt: string;
  rawUrl: string;
}

export interface FetchSharedProjectVersionsOptions {
  token: string;
  projectId: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_SHARE_BASE_URL = "https://share.geolibre.app";

// Upload deadline; a hung connection rejects with a TimeoutError rather than
// spinning forever.
const UPLOAD_TIMEOUT_MS = 30_000;

// The placeholder name a project gets before the user names it, sourced from
// @geolibre/core so the Share guard stays in sync with the save fallback.
// Sharing under this title is unhelpful, so the Share dialog requires a real
// title first.
export const DEFAULT_PROJECT_TITLE = DEFAULT_PROJECT_NAME;

// Upper bound on a project title, shared with the dialog's input so the gate and
// the widget stay in sync. Matches the server's title length limit.
export const MAX_PROJECT_TITLE_LENGTH = 100;

/**
 * A title is shareable when it is non-empty, within the length limit, and not
 * the default placeholder. The length check keeps the predicate self-contained
 * rather than relying on the input's `maxLength` attribute alone.
 */
export function isShareableTitle(title: string): boolean {
  const trimmed = title.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_PROJECT_TITLE_LENGTH &&
    trimmed !== DEFAULT_PROJECT_TITLE
  );
}

/** Canonicalize and redact project content exactly as the share write path does. */
export function sanitizeSharedProjectContent(content: string): string {
  const project = parseProject(content);
  return serializeProject(
    redactCredentials({ ...project, layers: project.layers.map(withoutEmbeddedProjectRaster) }),
  );
}

/** True only when the live project still equals the exact content sent remotely. */
export function sharedProjectContentMatches(savedContent: string, liveContent: string): boolean {
  try {
    return sanitizeSharedProjectContent(savedContent) === sanitizeSharedProjectContent(liveContent);
  } catch {
    return false;
  }
}

/**
 * Deployment variable naming the share host. Settable at build time or, on a
 * prebuilt Docker image, with `-e GEOLIBRE_SHARE_URL=…` (the entrypoint copies it
 * into the runtime config under this name).
 */
export const SHARE_URL_ENV = "VITE_GEOLIBRE_SHARE_URL";

/** Value of {@link SHARE_URL_ENV} that turns project sharing off entirely. */
export const SHARE_DISABLED_VALUE = "off";

/**
 * Why the share host is (or is not) what it is.
 *
 * - `default` — nothing configured, so the hosted service applies.
 * - `configured` — a deployment named a host and it was accepted.
 * - `disabled` — the deployment set {@link SHARE_DISABLED_VALUE}.
 * - `invalid` — a deployment named a host and it was **rejected**. Sharing is
 *   unavailable; it deliberately does not degrade to the hosted service.
 */
export type ShareHostStatus = "default" | "configured" | "disabled" | "invalid";

export interface ShareHost {
  status: ShareHostStatus;
  /** Host to talk to, or null when sharing is unavailable. */
  baseUrl: string | null;
  /** The configured value, kept for the `invalid` message. Null when unset. */
  configured: string | null;
}

/**
 * Whether a URL is safe to send a Bearer token to: HTTPS anywhere, or HTTP on
 * loopback for local development. Share base URLs cannot include credentials,
 * query strings, or fragments.
 *
 * The hostname is matched exactly rather than by prefix — `startsWith(
 * "http://localhost")` would also accept `http://localhost.evil.com`. A
 * self-hosted server on a private network therefore needs TLS; see
 * `docs/getting-started.md`.
 */
function isSafeShareUrl(url: URL): boolean {
  if (url.username || url.password || url.href.includes("?") || url.href.includes("#"))
    return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

/**
 * Resolve the share host, preferring the deployment env over the build env.
 *
 * A configured-but-rejected value resolves to `invalid` with a null `baseUrl`
 * rather than falling back to {@link DEFAULT_SHARE_BASE_URL}. That fallback used
 * to mean a self-hosted deployment with a typo'd or plaintext host silently
 * uploaded its users' projects to the public hosted service — the one outcome a
 * private deployment must never produce. The hosted default now applies only
 * when nothing is configured at all.
 *
 * @param configured - The raw value; read from the env when omitted.
 * @param deploymentEnv - Runtime env override, for tests.
 * @returns The resolved host and why.
 */
export function resolveShareHost(configured?: unknown, deploymentEnv?: EnvRecord): ShareHost {
  const raw =
    configured !== undefined ? configured : readDeploymentEnvValue(SHARE_URL_ENV, deploymentEnv);
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      status: "default",
      baseUrl: DEFAULT_SHARE_BASE_URL,
      configured: null,
    };
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.toLowerCase() === SHARE_DISABLED_VALUE) {
    return { status: "disabled", baseUrl: null, configured: trimmed };
  }
  try {
    const url = new URL(trimmed);
    if (isSafeShareUrl(url)) {
      return { status: "configured", baseUrl: trimmed, configured: trimmed };
    }
  } catch {
    // Unparseable; falls through to `invalid` below.
  }
  return { status: "invalid", baseUrl: null, configured: trimmed };
}

/**
 * The share host to talk to, or null when sharing is unavailable.
 *
 * Callers that need to explain *why* it is unavailable should use
 * {@link resolveShareHost} instead.
 */
export function resolveShareBaseUrl(configured?: unknown): string | null {
  return resolveShareHost(configured).baseUrl;
}

/**
 * A base URL's host, plus its path when it has one, falling back to the hosted
 * default's host when unparseable.
 *
 * The path is kept so a server hosted under a subpath
 * (`https://example.test/geolibre`) is named the way the links built from the
 * same base URL resolve — dropping it would show `example.test` next to a link to
 * `https://example.test/geolibre/settings`.
 */
function hostOf(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    return path ? `${url.host}${path}` : url.host;
  } catch {
    return new URL(DEFAULT_SHARE_BASE_URL).host;
  }
}

/**
 * Hostname to name in UI copy — the `{{shareHost}}` interpolation in the message
 * catalogues ("Sign in to {{shareHost}}") — so a self-hosted deployment reads its
 * own host instead of share.geolibre.app.
 *
 * Falls back to the hosted default's hostname when no usable host is configured.
 * Callers must not render host-bearing copy in that state — see
 * `shareHostStatus`; the fallback exists so this never returns an empty string,
 * not as a licence to advertise the hosted service on a deployment that opted
 * out.
 */
export function shareHostLabel(): string {
  return hostOf(resolveShareBaseUrl() ?? DEFAULT_SHARE_BASE_URL);
}

interface ShareProjectResponse {
  project?: {
    id?: string;
    username?: string;
    slug?: string;
    projectUrl?: string;
    viewerUrl?: string;
    rawJsonUrl?: string;
    role?: ShareRole;
    expiresAt?: string | null;
    hasPassword?: boolean;
    versionCount?: number;
  };
}

export async function uploadProjectToShare(
  options: ShareUploadOptions,
): Promise<ShareUploadResult> {
  const token = options.token.trim();
  if (!token) {
    throw new Error("Add a share API token in Settings before sharing.");
  }

  // Null means the deployment disabled sharing or named a host that was
  // rejected. The dialog gates on the same state, so reaching here is a bug
  // rather than something a user can do — fail loudly instead of falling back to
  // the hosted service with the user's project.
  const resolved = options.baseUrl ?? resolveShareBaseUrl();
  if (!resolved) {
    throw new Error("No share server is configured for this deployment.");
  }
  const base = resolved.replace(/\/+$/, "");
  // Named in the failure messages below so a self-hosted deployment does not
  // report an outage at share.geolibre.app.
  const hostLabel = hostOf(base);
  // Defaults to the share fetch, which the desktop build routes through Tauri's
  // native HTTP client to bypass WebView CORS (see share-fetch.ts).
  const fetchImpl = options.fetchImpl ?? getShareFetch();

  // Bound the request so a stalled server can't leave the dialog spinning
  // forever; combine it with the caller's abort signal (dialog close).
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let safeContent: string;
  try {
    safeContent = sanitizeSharedProjectContent(options.content);
  } catch (error) {
    // A project past the engine's string cap is a size problem the dialog
    // explains, not a validation failure.
    if (isSerializationTooLargeError(error)) throw error;
    throw new Error("The project could not be validated before sharing.");
  }

  // Built before the request rather than inline: the content is escaped into a
  // JSON string, so the body is longer than the project text and can pass the
  // engine's string cap on its own. Thrown inside the request's try block, that
  // read as a network failure (GeoLibre#3025).
  const body = JSON.stringify({
    filename: options.filename,
    content: safeContent,
    visibility: options.visibility,
    ...(options.organizationId ? { organizationId: options.organizationId } : {}),
    ...(options.groupIds?.length ? { groupIds: options.groupIds } : {}),
    ...(options.role ? { role: options.role } : {}),
    ...(options.expiresIn ? { expiresIn: options.expiresIn } : {}),
    ...(options.password ? { password: options.password } : {}),
  });

  let response: Response;
  try {
    response = await fetchImpl(`${base}/api/projects`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body,
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException) {
      // Caller-initiated abort (dialog closed): propagate so the UI ignores it.
      if (error.name === "AbortError") throw error;
      if (error.name === "TimeoutError") {
        throw new Error("Upload timed out. Please try again.");
      }
    }
    throw new Error(`Could not reach ${hostLabel}. Check your internet connection.`);
  }

  if (!response.ok) {
    const { message, code } = await uploadErrorInfo(response);
    throw new ShareUploadError(message, code);
  }

  const payload = (await response.json().catch(() => ({}))) as ShareProjectResponse;
  const project = payload.project;
  if (!project?.projectUrl || !project.rawJsonUrl) {
    throw new Error(`${hostLabel} returned an unexpected response.`);
  }
  // Normalized like the Active Shares list, so an unknown role from the server
  // fails closed to "view" rather than flowing through unchecked.
  const role = project.role === undefined ? undefined : normalizeShareRole(project.role);
  // "edit" is the full-access default, so a server that ignores the role field
  // still honors it; a restricted role, an expiry, or a password must be echoed.
  const unconfirmedSettings: ShareLinkSetting[] = [];
  // Compared on the raw value: an unknown role normalizes to "view", which
  // must not read as confirming a requested "view".
  if (options.role && options.role !== "edit" && project.role !== options.role) {
    unconfirmedSettings.push("role");
  }
  if (options.expiresIn && !project.expiresAt) unconfirmedSettings.push("expiry");
  if (options.password && project.hasPassword !== true) unconfirmedSettings.push("password");
  const versionCount =
    typeof project.versionCount === "number" &&
    Number.isInteger(project.versionCount) &&
    project.versionCount >= 1
      ? project.versionCount
      : 1;
  return {
    id: project.id,
    username: project.username ?? "",
    slug: project.slug ?? "",
    projectUrl: project.projectUrl,
    viewerUrl: project.viewerUrl ?? "",
    rawJsonUrl: project.rawJsonUrl,
    role,
    expiresAt: project.expiresAt,
    hasPassword: project.hasPassword,
    unconfirmedSettings,
    versionCount,
  };
}

export function normalizeShareRole(value: unknown): ShareRole {
  return value === "view" || value === "comment" || value === "edit" ? value : "view";
}

export interface FetchSharesOptions {
  token: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * The share server has no share-link management API. The hosted
 * share.geolibre.app publishes projects but only the self-hosted GeoLibre
 * server lists and revokes share links, so a 404 here means "not supported",
 * not "your links are gone".
 */
export class ShareLinksUnsupportedError extends Error {
  readonly host: string;

  constructor(host: string) {
    super(`${host} does not manage share links.`);
    this.name = "ShareLinksUnsupportedError";
    this.host = host;
  }
}

export async function fetchProjectShares(options: FetchSharesOptions): Promise<ActiveShare[]> {
  const token = options.token.trim();
  if (!token) {
    throw new Error("Add a share API token in Settings before managing shares.");
  }

  const resolved = options.baseUrl ?? resolveShareBaseUrl();
  if (!resolved) {
    throw new Error("No share server is configured for this deployment.");
  }
  const base = resolved.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? getShareFetch();
  const MAX_SHARE_PAGES = 100;
  const rawShares: unknown[] = [];
  const seenIds = new Set<string>();
  let offset = 0;
  let limit = 100;
  let completed = false;

  for (let page = 0; page < MAX_SHARE_PAGES; page += 1) {
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const url =
      offset === 0 ? `${base}/api/shares` : `${base}/api/shares?limit=${limit}&offset=${offset}`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          // A 404 means "not supported" (ShareLinksUnsupportedError above), so
          // Diagnostics records it as info. The Diagnostics fetch wrapper strips
          // this client-only marker before the request leaves.
          [EXPECTED_STATUS_HEADER]: "404",
        },
        signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new Error(`Could not reach ${hostOf(base)}. Check your internet connection.`);
    }

    if (response.status === 401 || response.status === 403) {
      throw new Error("Invalid or expired API token.");
    }
    if (response.status === 404) {
      throw new ShareLinksUnsupportedError(hostOf(base));
    }
    if (!response.ok) {
      throw new Error(`Failed to fetch shares (HTTP ${response.status}).`);
    }

    const payload = (await response.json().catch(() => ({}))) as {
      shares?: unknown[];
      total?: unknown;
      limit?: unknown;
    };
    const pageShares = Array.isArray(payload.shares) ? payload.shares : [];
    for (const raw of pageShares) {
      const id = String(((raw ?? {}) as Record<string, unknown>).id || "");
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);
      rawShares.push(raw);
    }
    const total = typeof payload.total === "number" ? payload.total : null;
    if (typeof payload.limit === "number" && payload.limit > 0) {
      limit = payload.limit;
    }
    offset += pageShares.length;
    if (total === null || pageShares.length === 0 || offset >= total) {
      completed = true;
      break;
    }
  }
  if (!completed) {
    throw new Error("Too many shares to fetch; pagination limit reached.");
  }

  return rawShares
    .map((raw) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      // Unparseable access-control metadata fails closed to the least
      // privileged role, so a server that adds a role this build doesn't know
      // never gets displayed as full edit access.
      const role = normalizeShareRole(item.role);
      const visibility: ShareVisibility =
        item.visibility === "public" ||
        item.visibility === "private" ||
        item.visibility === "organization"
          ? item.visibility
          : "unlisted";
      const projectUrl = String(
        item.projectUrl || `${base}/u/${encodeURIComponent(String(item.slug ?? ""))}`,
      );
      return {
        id: String(item.id || ""),
        projectSlug: String(item.projectSlug || item.slug || ""),
        title: String(item.title || ""),
        visibility,
        role,
        expiresAt: item.expiresAt ? String(item.expiresAt) : null,
        hasPassword: Boolean(item.hasPassword || item.passwordProtected),
        createdAt: String(item.createdAt || ""),
        projectUrl,
        // The project URL becomes a query *value* here, so it has to be
        // percent-encoded: a raw `&` or `#` in it would otherwise truncate the
        // viewer link at that character.
        viewerUrl: String(item.viewerUrl || `${base}/viewer?url=${encodeURIComponent(projectUrl)}`),
      };
    })
    .filter((s) => s.id !== "");
}

export interface RevokeShareOptions {
  token: string;
  shareId: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function revokeShare(options: RevokeShareOptions): Promise<void> {
  const token = options.token.trim();
  if (!token) {
    throw new Error("API token required to revoke share.");
  }

  const resolved = options.baseUrl ?? resolveShareBaseUrl();
  if (!resolved) {
    throw new Error("No share server is configured for this deployment.");
  }
  const base = resolved.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? getShareFetch();
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetchImpl(`${base}/api/shares/${encodeURIComponent(options.shareId)}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error(`Could not reach ${hostOf(base)} to revoke share.`);
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error("Invalid or expired API token.");
  }
  if (!response.ok) {
    throw new Error(`Failed to revoke share (HTTP ${response.status}).`);
  }
}

export interface VerifySharePasswordOptions {
  shareUrl: string;
  password: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function verifySharePassword(
  options: VerifySharePasswordOptions,
): Promise<{ projectContent: string; role?: ShareRole }> {
  const fetchImpl = options.fetchImpl ?? getShareFetch();
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetchImpl(`${options.shareUrl.replace(/\/+$/, "")}/access`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      // The password travels in the request body only. Sending it a second time
      // as a custom header would widen its exposure for nothing: proxy and
      // logging layers routinely capture headers separately from bodies.
      body: JSON.stringify({ password: options.password }),
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new Error("Could not reach share server.");
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error("Incorrect password.");
  }
  if (!response.ok) {
    throw new Error(`Password verification failed (HTTP ${response.status}).`);
  }

  const data = (await response.json()) as { content?: string; role?: unknown };
  return {
    projectContent: typeof data.content === "string" ? data.content : JSON.stringify(data),
    role: data.role === undefined ? undefined : normalizeShareRole(data.role),
  };
}

/** Save a new version of an editable project already hosted by the share server. */
export async function updateSharedProjectContent(
  options: SharedProjectUpdateOptions,
): Promise<SharedProjectUpdateResult> {
  const token = options.token.trim();
  if (!token) throw new Error("Add a share API token in Settings before saving.");
  const resolved = options.baseUrl ?? resolveShareBaseUrl();
  if (!resolved) throw new Error("No share server is configured for this deployment.");
  const base = resolved.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? getShareFetch();
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  let safeContent: string;
  try {
    safeContent = sanitizeSharedProjectContent(options.content);
  } catch (error) {
    if (isSerializationTooLargeError(error)) throw error;
    throw new Error("The project could not be validated before saving.");
  }
  // Built outside the request's try block, as in uploadProjectToShare, so a
  // body past the string cap is not reported as a network failure.
  const body = JSON.stringify({
    content: safeContent,
    expectedVersion: options.expectedVersion,
  });

  let response: Response;
  try {
    response = await fetchImpl(
      `${base}/api/projects/${encodeURIComponent(options.projectId)}/content`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body,
        signal,
      },
    );
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === "AbortError") throw error;
      if (error.name === "TimeoutError") throw new Error("Save timed out. Please try again.");
    }
    throw new Error(`Could not reach ${hostOf(base)}. Check your internet connection.`);
  }
  if (!response.ok) {
    const { message, code } = await uploadErrorInfo(response);
    throw new ShareUploadError(message, code);
  }
  const payload = (await response.json().catch(() => null)) as {
    project?: { versionCount?: unknown };
    version?: unknown;
    warning?: unknown;
  } | null;
  if (typeof payload?.version !== "number" || !Number.isFinite(payload.version)) {
    throw new Error(`${hostOf(base)} returned an unexpected response.`);
  }
  return {
    version: payload.version,
    versionCount:
      typeof payload.project?.versionCount === "number" &&
      Number.isFinite(payload.project.versionCount)
        ? payload.project.versionCount
        : payload.version,
    warning: typeof payload.warning === "string" && payload.warning ? payload.warning : null,
    savedContent: safeContent,
  };
}

/** Fetch the authoritative version history retained by the share server. */
export async function fetchSharedProjectVersions(
  options: FetchSharedProjectVersionsOptions,
): Promise<SharedProjectVersion[]> {
  const token = options.token.trim();
  if (!token) throw new Error("Add a share API token in Settings before loading versions.");
  const resolved = options.baseUrl ?? resolveShareBaseUrl();
  if (!resolved) throw new Error("No share server is configured for this deployment.");
  const base = resolved.replace(/\/+$/, "");
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const url = `${base}/api/projects/${encodeURIComponent(options.projectId)}/versions`;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? getShareFetch())(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === "AbortError") throw error;
      if (error.name === "TimeoutError") throw new Error("Load timed out. Please try again.");
    }
    throw new Error(`Could not reach ${hostOf(base)}. Check your internet connection.`);
  }
  if (!response.ok) {
    const { message, code } = await uploadErrorInfo(response);
    throw new ShareUploadError(message, code);
  }
  const payload = (await response.json().catch(() => null)) as { versions?: unknown } | null;
  if (!Array.isArray(payload?.versions)) {
    throw new Error(`${hostOf(base)} returned an unexpected response.`);
  }
  return payload.versions
    .map((value): SharedProjectVersion | null => {
      if (!value || typeof value !== "object") return null;
      const raw = value as Record<string, unknown>;
      const number =
        typeof raw.number === "number"
          ? raw.number
          : typeof raw.version === "number"
            ? raw.version
            : null;
      if (number === null || !Number.isFinite(number)) return null;
      return {
        number,
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
        rawUrl: `${url}/${number}`,
      };
    })
    .filter((version): version is SharedProjectVersion => version !== null)
    .sort((a, b) => b.number - a.number);
}

async function uploadErrorInfo(
  response: Response,
): Promise<{ message: string; code?: ShareUploadErrorCode }> {
  if (response.status === 401) {
    return { message: "unauthorized", code: "unauthorized" };
  }
  if (response.status === 403) {
    return { message: "This API token is not allowed to upload projects." };
  }
  if (response.status === 429) {
    return { message: "Too many uploads. Please wait a while and try again." };
  }
  const body = (await response.json().catch(() => null)) as {
    error?: string;
  } | null;
  // Cap the server-provided string so a misconfigured host or MITM on a
  // non-HTTPS share URL cannot render a wall of text in the dialog. Slice by
  // code point so the cap can't orphan a UTF-16 surrogate pair.
  if (typeof body?.error === "string" && body.error.trim()) {
    const message = [...body.error].slice(0, 300).join("");
    // The share server returns this on a generic 400 when the account has no
    // username yet. Flag it so the dialog can point the user at the website's
    // account settings (where usernames are set), not the local app settings.
    // This substring must stay in sync with the server's error text: if the
    // server rephrases or localizes the message, the code falls back to
    // undefined and the dialog shows the raw server string instead.
    const code = USERNAME_REQUIRED_PATTERN.test(message)
      ? ("username-required" as const)
      : undefined;
    return { message, code };
  }
  return { message: `Upload failed (HTTP ${response.status}).` };
}
