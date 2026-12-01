// Client retrieval, strict validation, and lifecycle management for
// group-specific deployment policies (issue #2934).
//
// Before sign-in, the app uses the normal base deployment policy loaded from
// deployment.json at startup. After sign-in to the projects server (OAuth or
// personal API token), this module fetches `GET /api/deployment-policy/effective`,
// validates the returned complete deployment.json v1 policy strictly, and
// applies it dynamically across capabilities, interface profile, plugins,
// curated service catalogs, basemaps, branding, and endpoints.
//
// On sign-out, account switch, or retrieval/validation failure, any previous
// identity's policy is immediately cleared back to the normal base policy so
// no stale policy or layout state ever persists across identities.

import {
  ALL_DEPLOYMENT_CAPABILITIES,
  parseDeploymentCapabilities,
  useAppStore,
} from "@geolibre/core";
import { SERVICE_LIBRARY_CHANGED_EVENT } from "../components/layout/add-data/service-library";
import { readConfiguredAppName } from "./app-name";
import { readBodyBytesWithCap } from "./capped-body";
import {
  getBaseDeploymentPolicy,
  getDeploymentPolicy,
  getGroupDeploymentPolicy,
  readBaseDeploymentEnvValue,
  readDeploymentEnvValue,
  setGroupDeploymentPolicy,
} from "./deployment-env";
import { validateStrictDeploymentPolicy, type DeploymentPolicy } from "./deployment-policy";
import { EXPECTED_STATUS_HEADER } from "./diagnostics";
import { installRegionalBasemapPolicy } from "./regional-basemap-policy";
import { getShareFetch } from "./share-fetch";
import { resolveShareBaseUrl } from "./share-geolibre";

/** Request timeout for effective group policy retrieval. */
export const EFFECTIVE_GROUP_POLICY_TIMEOUT_MS = 10_000;

/** Upper bound on the effective policy response body (512 KiB). */
export const MAX_EFFECTIVE_POLICY_BYTES = 512 * 1024;

export interface GroupDeploymentPolicyAssignment {
  groupId: string;
  groupName: string;
  organizationId: string | null;
  priority: number;
  updatedAt: string | null;
}

export type GroupPolicyWarningReason = "fetch-failed" | "invalid-policy";

export type FetchEffectiveGroupPolicyResult =
  | {
      status: "matched";
      policy: DeploymentPolicy;
      assignment: GroupDeploymentPolicyAssignment | null;
    }
  | { status: "none" }
  | { status: "unsupported" }
  | { status: "error"; reason: GroupPolicyWarningReason; detail: string };

let initialDocumentTitle: string | null = null;

/** Record index.html's initial title once before branding overrides it. */
export function captureInitialDocumentTitle(): void {
  if (typeof document === "undefined" || initialDocumentTitle !== null) return;
  initialDocumentTitle = document.title;
}

/** Apply `branding.appName` to `document.title`, restoring the initial title when unset. */
export function applyConfiguredDocumentTitle(): void {
  if (typeof document === "undefined") return;
  captureInitialDocumentTitle();
  try {
    const configuredAppName = readConfiguredAppName();
    if (configuredAppName) {
      document.title = configuredAppName;
    } else if (initialDocumentTitle !== null) {
      document.title = initialDocumentTitle;
    }
  } catch (error) {
    console.error("[GeoLibre] Failed to apply the configured app name", error);
  }
}

/**
 * Apply deployment capabilities for the active policy (startup or dynamic switch).
 *
 * Precedence: active policy `capabilities` (an explicit list in a group policy
 * replaces the base list so signed-in groups can widen or narrow a restrictive
 * pre-sign-in policy) > base `deployment.json` `capabilities` (so a group
 * policy that omits `capabilities` keeps the startup restriction instead of
 * resetting to the default full grant) > runtime/build
 * `VITE_GEOLIBRE_CAPABILITIES` > default full grant (`ALL_DEPLOYMENT_CAPABILITIES`).
 */
export function applyDeploymentCapabilities(policy: DeploymentPolicy | null): void {
  if (policy?.capabilities !== undefined) {
    useAppStore.getState().setDeploymentCapabilities(policy.capabilities);
    return;
  }
  const baseCapabilities = getBaseDeploymentPolicy()?.capabilities;
  if (baseCapabilities !== undefined) {
    useAppStore.getState().setDeploymentCapabilities(baseCapabilities);
    return;
  }
  const configuredCapabilities = readDeploymentEnvValue("VITE_GEOLIBRE_CAPABILITIES");
  if (configuredCapabilities) {
    useAppStore
      .getState()
      .setDeploymentCapabilities(parseDeploymentCapabilities(configuredCapabilities));
    return;
  }
  useAppStore.getState().setDeploymentCapabilities(ALL_DEPLOYMENT_CAPABILITIES);
}

/**
 * Resolve the projects server base URL from the base startup deployment policy
 * and runtime/build env, bypassing any active group policy overlay (so a group
 * policy with `sharing.shareUrl: "off"` never clears the base projects server
 * URL used for auth/policy sync).
 */
export function resolveBaseShareUrl(): string | null {
  return resolveShareBaseUrl(readBaseDeploymentEnvValue("VITE_GEOLIBRE_SHARE_URL") ?? "");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAssignment(raw: unknown): GroupDeploymentPolicyAssignment | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.groupId !== "string" || !raw.groupId.trim()) return null;
  const groupName = typeof raw.groupName === "string" ? raw.groupName : "";
  const organizationId = typeof raw.organizationId === "string" ? raw.organizationId : null;
  const priority =
    typeof raw.priority === "number" && Number.isInteger(raw.priority) ? raw.priority : 0;
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : null;
  return {
    groupId: raw.groupId,
    groupName,
    organizationId,
    priority,
    updatedAt,
  };
}

/** Build the effective group policy endpoint URL, preserving any base path. */
export function effectiveGroupPolicyUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  return new URL("api/deployment-policy/effective", `${normalized}/`).toString();
}

export interface FetchEffectiveGroupPolicyOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Fetch and strictly validate the signed-in user's effective group deployment
 * policy from the projects server. Never throws on network, HTTP, or schema
 * failures; returns a structured status so the caller can fall back cleanly.
 */
export async function fetchEffectiveGroupPolicy(
  options: FetchEffectiveGroupPolicyOptions,
): Promise<FetchEffectiveGroupPolicyResult> {
  const url = effectiveGroupPolicyUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? getShareFetch();
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? EFFECTIVE_GROUP_POLICY_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: "application/json",
        [EXPECTED_STATUS_HEADER]: "404",
      },
      signal: controller.signal,
    });
    if (response.status === 404) {
      return { status: "unsupported" };
    }
    if (!response.ok) {
      return {
        status: "error",
        reason: "fetch-failed",
        detail: `HTTP ${response.status}`,
      };
    }

    const bytes = await readBodyBytesWithCap(
      response,
      MAX_EFFECTIVE_POLICY_BYTES,
      "group deployment policy",
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return {
        status: "error",
        reason: "invalid-policy",
        detail: "response body is not valid JSON",
      };
    }

    if (!isPlainObject(parsed) || !("policy" in parsed)) {
      return {
        status: "error",
        reason: "invalid-policy",
        detail: "response body must be an object with a 'policy' field",
      };
    }
    if (parsed.policy === null) {
      return { status: "none" };
    }

    const verdict = validateStrictDeploymentPolicy(parsed.policy);
    if (!verdict.ok) {
      return {
        status: "error",
        reason: "invalid-policy",
        detail: verdict.error,
      };
    }

    return {
      status: "matched",
      policy: verdict.policy,
      assignment: parseAssignment(parsed.assignment),
    };
  } catch (error) {
    if (options.signal?.aborted) {
      return {
        status: "error",
        reason: "fetch-failed",
        detail: "aborted",
      };
    }
    return {
      status: "error",
      reason: "fetch-failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export interface RuntimePolicySyncHooks {
  onPolicyApplied?: (policy: DeploymentPolicy | null) => void | Promise<void>;
}

/**
 * Re-apply all runtime-configurable subsystems for the currently active
 * deployment policy (capabilities, regional basemaps, branding, curated
 * service catalogs, and optional plugin/UI hooks).
 */
export async function syncRuntimeForActivePolicy(
  hooks: RuntimePolicySyncHooks = {},
): Promise<void> {
  const active = getDeploymentPolicy();
  applyDeploymentCapabilities(active);
  installRegionalBasemapPolicy();
  applyConfiguredDocumentTitle();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SERVICE_LIBRARY_CHANGED_EVENT));
  }
  await hooks.onPolicyApplied?.(active);
}

export interface GroupPolicyAuthSnapshot {
  /** Stable key representing the current signed-in identity, or null when signed out. */
  identityKey: string | null;
  /** Projects server base URL to query, or null when sharing is disabled. */
  baseUrl: string | null;
  /** Resolves the Bearer token for this identity, or "" if signed out. */
  resolveToken: () => Promise<string>;
}

export interface GroupPolicyControllerDeps {
  fetchPolicy?: typeof fetchEffectiveGroupPolicy;
  syncRuntime?: (policy: DeploymentPolicy | null) => void | Promise<void>;
  onWarning?: (reason: GroupPolicyWarningReason, detail: string) => void;
}

export interface GroupPolicyController {
  syncAuthState: (snapshot: GroupPolicyAuthSnapshot) => Promise<void>;
  getActiveAssignment: () => GroupDeploymentPolicyAssignment | null;
  dispose: () => void;
}

/**
 * Stateful lifecycle coordinator for group deployment policies.
 *
 * Ensures:
 * - Before sign-in, no group policy is active and no request is made.
 * - On account switch or sign-out, any previous identity's group policy is
 *   immediately cleared back to the normal base deployment policy before
 *   waiting on network I/O.
 * - Stale in-flight responses from earlier identities or sessions are ignored.
 * - Retrieval or validation failures retain the normal base policy and emit a
 *   user-visible warning.
 */
export function createGroupDeploymentPolicyController(
  deps: GroupPolicyControllerDeps = {},
): GroupPolicyController {
  const fetchPolicy = deps.fetchPolicy ?? fetchEffectiveGroupPolicy;
  const syncRuntime = deps.syncRuntime ?? (() => syncRuntimeForActivePolicy());

  let generation = 0;
  let activeController: AbortController | null = null;
  let activeAssignment: GroupDeploymentPolicyAssignment | null = null;
  let lastIdentityKey: string | null = null;

  const clearToBasePolicy = async (hadGroupPolicy: boolean): Promise<void> => {
    activeAssignment = null;
    setGroupDeploymentPolicy(null);
    if (hadGroupPolicy) {
      try {
        await syncRuntime(getDeploymentPolicy());
      } catch (error) {
        console.warn("[deployment-policy] failed to resync runtime for base policy:", error);
      }
    }
  };

  return {
    getActiveAssignment: () => activeAssignment,

    dispose: () => {
      generation += 1;
      activeController?.abort();
      activeController = null;
    },

    syncAuthState: async (snapshot: GroupPolicyAuthSnapshot): Promise<void> => {
      if (snapshot.identityKey === lastIdentityKey && snapshot.identityKey === null) {
        return;
      }

      const myGeneration = ++generation;
      activeController?.abort();
      activeController = null;
      lastIdentityKey = snapshot.identityKey;

      const hadGroupPolicy = getGroupDeploymentPolicy() !== null || activeAssignment !== null;

      // Signed out or sharing disabled: restore base deployment policy immediately.
      if (!snapshot.identityKey || !snapshot.baseUrl) {
        await clearToBasePolicy(hadGroupPolicy);
        return;
      }

      // Account switch or new sign-in: never retain a previous identity's policy
      // while the new identity's group policy is being fetched.
      if (hadGroupPolicy) {
        await clearToBasePolicy(true);
        if (myGeneration !== generation) return;
      }

      let token: string;
      try {
        token = (await snapshot.resolveToken()).trim();
      } catch (error) {
        if (myGeneration !== generation) return;
        const detail = error instanceof Error ? error.message : String(error);
        console.warn("[deployment-policy] failed to resolve auth token for group policy:", detail);
        deps.onWarning?.("fetch-failed", detail);
        return;
      }

      if (myGeneration !== generation) return;
      if (!token) {
        // Credential disappeared (for example expired refresh grant signed out).
        await clearToBasePolicy(getGroupDeploymentPolicy() !== null);
        return;
      }

      const controller = new AbortController();
      activeController = controller;

      const result = await fetchPolicy({
        baseUrl: snapshot.baseUrl,
        token,
        signal: controller.signal,
      });

      if (activeController === controller) {
        activeController = null;
      }
      if (myGeneration !== generation) return;

      if (result.status === "matched") {
        activeAssignment = result.assignment;
        setGroupDeploymentPolicy(result.policy);
        try {
          await syncRuntime(getDeploymentPolicy());
        } catch (error) {
          if (myGeneration !== generation) return;
          const detail = error instanceof Error ? error.message : String(error);
          await clearToBasePolicy(true);
          if (myGeneration !== generation) return;
          console.warn(
            `[deployment-policy] failed to apply group policy; falling back to normal deployment policy: ${detail}`,
          );
          deps.onWarning?.("fetch-failed", detail);
        }
        return;
      }

      if (result.status === "none" || result.status === "unsupported") {
        await clearToBasePolicy(getGroupDeploymentPolicy() !== null);
        return;
      }

      // Retrieval or validation failed: keep the base policy and warn the user.
      await clearToBasePolicy(getGroupDeploymentPolicy() !== null);
      if (myGeneration !== generation) return;
      console.warn(
        `[deployment-policy] group policy ${result.reason}; falling back to normal deployment policy: ${result.detail}`,
      );
      deps.onWarning?.(result.reason, result.detail);
    },
  };
}
