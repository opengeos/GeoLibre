/**
 * Client for the server-side credential broker API (`/api/broker/credentials`)
 * and helpers for brokered layer URLs and error headers (issue #1679).
 */

import { redactUrlCredentials } from "@geolibre/core";
import { readDeploymentEnvValue, type EnvRecord } from "./deployment-env";
import { EXPECTED_STATUS_HEADER } from "./diagnostics";
import { getShareFetch } from "./share-fetch";
import { resolveShareBaseUrl, shareHostLabel } from "./share-geolibre";

export const BROKER_STATUS_HEADER = "x-geolibre-broker-status";
export const BROKER_ROUTES_ENV = "VITE_GEOLIBRE_BROKER_ROUTES";

export type BrokerAuthType = "header" | "query";
export type BrokerAllowedMethod = "GET" | "HEAD" | "POST";
export type BrokerCredentialStatus = "active" | "cap_reached" | "expired" | "revoked";
export type BrokerResponseStatus =
  | "cap-reached"
  | "rate-limited"
  | "expired"
  | "revoked"
  | "origin-denied"
  | "not-found";

const KNOWN_BROKER_STATUSES = new Set<BrokerResponseStatus>([
  "cap-reached",
  "rate-limited",
  "expired",
  "revoked",
  "origin-denied",
  "not-found",
]);

export interface BrokerCredential {
  id: string;
  name: string;
  brokerUrl: string;
  upstreamBaseUrl: string;
  authType: BrokerAuthType;
  authName: string;
  authPrefix: string;
  allowedOrigins: string[];
  allowedMethods: BrokerAllowedMethod[];
  rateLimitPerMinute: number;
  monthlyCap: number;
  usageMonth: string;
  monthRequests: number;
  totalRequests: number;
  capReached: boolean;
  status: BrokerCredentialStatus;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBrokerCredentialInput {
  name: string;
  upstreamBaseUrl: string;
  authType: BrokerAuthType;
  authName: string;
  authPrefix?: string;
  credential: string;
  allowedOrigins: string[];
  allowedMethods?: BrokerAllowedMethod[];
  rateLimitPerMinute?: number;
  monthlyCap?: number;
  expiresAt?: string | null;
}

export interface UpdateBrokerCredentialInput {
  name?: string;
  credential?: string;
  allowedOrigins?: string[];
  allowedMethods?: BrokerAllowedMethod[];
  rateLimitPerMinute?: number;
  monthlyCap?: number;
  expiresAt?: string | null;
  clearExpiry?: boolean;
}

export interface DeploymentBrokerRoute {
  id: string;
  brokerUrl: string;
  upstreamBaseUrl: string;
}

export interface BrokerRequestOptions {
  token: string;
  baseUrl?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export class BrokerUnsupportedError extends Error {
  readonly host: string;

  constructor(host: string) {
    super(`Credential broker is not supported by ${host}`);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "BrokerUnsupportedError";
    this.host = host;
  }
}

/** Parse the `X-GeoLibre-Broker-Status` response header, if present and recognized. */
export function parseBrokerResponseStatus(
  value: string | null | undefined,
): BrokerResponseStatus | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase() as BrokerResponseStatus;
  return KNOWN_BROKER_STATUSES.has(normalized) ? normalized : null;
}

/** Whether a URL or path points at a same-origin or remote `/broker/<id>` route. */
export function isBrokerPathOrUrl(url: string): boolean {
  const trimmed = url.trim();
  if (/^\/broker\/[A-Za-z0-9_-]+(?:\/|$|[?#])/.test(trimmed)) return true;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return /^\/broker\/[A-Za-z0-9_-]+(?:\/|$)/.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Rewrite an upstream layer URL to its brokered equivalent when the upstream
 * URL falls under `upstreamBaseUrl`, stripping any credential query parameters.
 */
export function buildBrokeredLayerUrl(
  brokerUrl: string,
  upstreamUrl: string,
  upstreamBaseUrl: string,
): string | null {
  const cleanUpstream = redactUrlCredentials(upstreamUrl.trim());
  let target: URL;
  let base: URL;
  try {
    target = new URL(cleanUpstream);
    base = new URL(upstreamBaseUrl.trim());
  } catch {
    return null;
  }
  if (target.origin !== base.origin) return null;
  const normalizedBasePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  let restPath: string;
  if (target.pathname === base.pathname || target.pathname === normalizedBasePath.slice(0, -1)) {
    restPath = "";
  } else if (target.pathname.startsWith(normalizedBasePath)) {
    restPath = target.pathname.slice(normalizedBasePath.length);
  } else {
    return null;
  }
  const cleanBroker = brokerUrl.trim().replace(/\/+$/, "");
  const suffix = restPath ? `/${restPath}` : "";
  return `${cleanBroker}${suffix}${target.search}`;
}

/** Read non-secret self-hosted container broker routes published in deployment env. */
export function readDeploymentBrokerRoutes(deploymentEnv?: EnvRecord): DeploymentBrokerRoute[] {
  const raw = readDeploymentEnvValue(BROKER_ROUTES_ENV, deploymentEnv);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DeploymentBrokerRoute =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>).id === "string" &&
        typeof (item as Record<string, unknown>).brokerUrl === "string" &&
        typeof (item as Record<string, unknown>).upstreamBaseUrl === "string",
    );
  } catch {
    return [];
  }
}

function resolveBrokerBase(explicitBase?: string): { baseUrl: string; host: string } {
  const baseUrl = (explicitBase ?? resolveShareBaseUrl() ?? "").replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error("No share server is configured.");
  }
  let host: string;
  try {
    host = new URL(baseUrl).host;
  } catch {
    host = shareHostLabel();
  }
  return { baseUrl, host };
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as { error?: string };
    if (typeof data.error === "string" && data.error.trim()) return data.error;
  } catch {
    // Fall back to HTTP status text.
  }
  return `Broker request failed (HTTP ${response.status})`;
}

async function brokerRequest<T>(
  path: string,
  options: BrokerRequestOptions & { method?: string; body?: unknown },
): Promise<T> {
  const { baseUrl, host } = resolveBrokerBase(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? getShareFetch();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    [EXPECTED_STATUS_HEADER]: "404, 405, 501",
  };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await fetchImpl(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    throw new BrokerUnsupportedError(host);
  }
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  return (await response.json()) as T;
}

export async function listBrokerCredentials(
  options: BrokerRequestOptions,
): Promise<BrokerCredential[]> {
  const data = await brokerRequest<{ credentials?: BrokerCredential[] }>(
    "/api/broker/credentials",
    options,
  );
  return Array.isArray(data.credentials) ? data.credentials : [];
}

export async function createBrokerCredential(
  options: BrokerRequestOptions & { input: CreateBrokerCredentialInput },
): Promise<BrokerCredential> {
  return brokerRequest<BrokerCredential>("/api/broker/credentials", {
    ...options,
    method: "POST",
    body: options.input,
  });
}

export async function updateBrokerCredential(
  options: BrokerRequestOptions & { id: string; patch: UpdateBrokerCredentialInput },
): Promise<BrokerCredential> {
  return brokerRequest<BrokerCredential>(
    `/api/broker/credentials/${encodeURIComponent(options.id)}`,
    {
      ...options,
      method: "PATCH",
      body: options.patch,
    },
  );
}

export async function revokeBrokerCredential(
  options: BrokerRequestOptions & { id: string },
): Promise<BrokerCredential> {
  return brokerRequest<BrokerCredential>(
    `/api/broker/credentials/${encodeURIComponent(options.id)}`,
    {
      ...options,
      method: "DELETE",
    },
  );
}
