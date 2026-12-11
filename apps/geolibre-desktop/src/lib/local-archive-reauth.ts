/**
 * Desktop local-archive re-authorization helper.
 *
 * When a saved `.geolibre.json` project is opened on desktop and references
 * local `.mbtiles`, `.pmtiles`, GeoTIFF, or vector files whose paths are not
 * yet granted in Tauri's persisted filesystem or asset scopes, this module
 * detects those unauthorized paths via `check_local_paths_authorized` and
 * surfaces an actionable notification toast so the user can grant folder
 * access instead of encountering silent tile or metadata read failures.
 */

import type { GeoLibreLayer } from "@geolibre/core";
import { invoke } from "@tauri-apps/api/core";
import i18next from "i18next";
import { isTauri } from "./is-tauri";
import { dismissNotification, notify } from "./notify";

export type LocalPathsInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface LocalArchiveReauthOptions {
  /** Returns true once the project this check belongs to has been replaced. */
  isCancelled?: () => boolean;
  /** Optional invoke override for unit tests. */
  invokeFn?: LocalPathsInvokeFn;
  /**
   * Returns the latest project-scoped pending unauthorized paths so paths
   * denied while a folder picker or verification IPC is in flight are retained
   * in the next retry prompt.
   */
  getPendingPaths?: () => readonly string[];
  /**
   * Notifies the caller when one or more pending paths were unrevoked and now
   * only require an app restart (no further folder picking in this session).
   */
  onRestartPending?: (paths: string[]) => void;
}

/** Tracks the currently visible re-authorization toast so project switches can dismiss it. */
let activeReauthToastId: string | null = null;

/** Dismiss any pending local-archive re-authorization toast (e.g. on project switch). */
export function dismissLocalArchiveReauthPrompt(): void {
  if (activeReauthToastId !== null) {
    dismissNotification(activeReauthToastId);
    activeReauthToastId = null;
  }
}

const LOCAL_PROTOCOL_SCHEMES = new Set([
  "geolibre-mbtiles",
  "mbtiles",
  "local-pmtiles",
  "local-cog",
  "local-vector",
  "local-lidar",
]);

const LOCAL_PROTOCOL_HOSTS = new Set([
  "mbtiles.localhost",
  "local-pmtiles.localhost",
  "local-cog.localhost",
  "local-vector.localhost",
  "local-lidar.localhost",
]);

function isAbsoluteLocalFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return /^[a-z]:[\\/]/i.test(trimmed);
}

function decodePathComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Extract a local filesystem path from a GeoLibre local-archive protocol URL
 * (`geolibre-mbtiles://`, `mbtiles://`, `local-pmtiles://`, `local-cog://`,
 * `local-vector://`, `local-lidar://`, or their Windows `http://<scheme>.localhost`
 * forms) or return `value` directly when it is already an absolute local path.
 */
export function extractLocalPathFromReference(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (isAbsoluteLocalFilePath(trimmed)) {
    return trimmed;
  }

  // Handle `geolibre-mbtiles://<path>` or `geolibre-mbtiles://localhost/...?path=...`
  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1].toLowerCase();

  try {
    const parsed = new URL(trimmed);
    const isLocalProtocol =
      LOCAL_PROTOCOL_SCHEMES.has(scheme) ||
      ((scheme === "http" || scheme === "https") &&
        LOCAL_PROTOCOL_HOSTS.has(parsed.host.toLowerCase()));
    if (!isLocalProtocol) return null;

    const queryPath = parsed.searchParams.get("path");
    if (queryPath) {
      // `URLSearchParams.get` already decodes the query value once; decoding
      // again would corrupt literal `%20` sequences in file names.
      const trimmedQueryPath = queryPath.trim();
      return isAbsoluteLocalFilePath(trimmedQueryPath) ? trimmedQueryPath : null;
    }

    // Legacy or bare `geolibre-mbtiles:///abs/path.mbtiles` or `mbtiles:///abs/path.mbtiles`
    if (LOCAL_PROTOCOL_SCHEMES.has(scheme)) {
      const rest = trimmed.slice(schemeMatch[0].length).split(/[?#]/)[0];
      const decoded = decodePathComponent(rest).trim();
      // Check Windows `/C:/...` form BEFORE generic POSIX leading-slash check
      // so `mbtiles:///C:/data/a.mbtiles` normalizes to `C:/data/a.mbtiles`.
      if (decoded.startsWith("/") && /^[a-z]:[\\/]/i.test(decoded.slice(1))) {
        return decoded.slice(1);
      }
      if (isAbsoluteLocalFilePath(decoded)) {
        return decoded;
      }
    }
  } catch {
    if (LOCAL_PROTOCOL_SCHEMES.has(scheme)) {
      const rest = trimmed.slice(schemeMatch[0].length).split(/[?#]/)[0];
      const decoded = decodePathComponent(rest).trim();
      if (decoded.startsWith("/") && /^[a-z]:[\\/]/i.test(decoded.slice(1))) {
        return decoded.slice(1);
      }
      if (isAbsoluteLocalFilePath(decoded)) {
        return decoded;
      }
    }
  }

  return null;
}

function collectStringValues(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") out.push(item);
    }
  }
}

/**
 * Inspect all layers in a project and return every deduplicated absolute local
 * file path referenced via `sourcePath`, `metadata.localFilePath`, or local
 * custom-protocol URLs (`geolibre-mbtiles://`, `mbtiles://`, `local-pmtiles://`,
 * `local-cog://`, `local-vector://`, `local-lidar://`).
 */
export function extractProjectLocalPaths(layers: readonly GeoLibreLayer[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const pushCandidate = (raw: string) => {
    const extracted = extractLocalPathFromReference(raw);
    if (extracted && !seen.has(extracted)) {
      seen.add(extracted);
      result.push(extracted);
    }
  };

  for (const layer of layers) {
    if (typeof layer.sourcePath === "string") {
      pushCandidate(layer.sourcePath);
    }
    const sourceCandidates: string[] = [];
    collectStringValues(layer.source?.tiles, sourceCandidates);
    collectStringValues(layer.source?.url, sourceCandidates);
    for (const candidate of sourceCandidates) {
      pushCandidate(candidate);
    }
    const meta = layer.metadata as Record<string, unknown> | undefined;
    if (!meta || typeof meta !== "object") continue;

    const candidates: string[] = [];
    for (const key of [
      "localFilePath",
      "mbtilesPath",
      "pmtilesPath",
      "sourcePath",
      "filePath",
      "url",
      "sourceUrl",
      "tileUrl",
      "pmtilesUrl",
      "cogUrl",
      "tiles",
    ]) {
      collectStringValues(meta[key], candidates);
    }
    for (const candidate of candidates) {
      pushCandidate(candidate);
    }
  }

  return result;
}

/**
 * Query Tauri's `check_local_paths_authorized` command for the project's local
 * file references and return only those paths not currently authorized in
 * either the filesystem or asset-protocol scopes.
 */
export async function findUnauthorizedProjectLocalPaths(
  layers: readonly GeoLibreLayer[],
  options?: { invokeFn?: LocalPathsInvokeFn },
): Promise<string[]> {
  const paths = extractProjectLocalPaths(layers);
  if (paths.length === 0) return [];
  const invokeFn = options?.invokeFn ?? invoke;
  return invokeFn<string[]>("check_local_paths_authorized", { paths });
}

function parentDirectoryOf(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  if (lastSlash <= 0) return normalized;
  return normalized.slice(0, lastSlash);
}

function baseNameOf(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
}

/** Whether a Tauri scope-reauthorization error reflects user cancellation. */
export function isScopeReauthCancelledError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bcancell?ed\b/i.test(message);
}

function normalizePathForPrefixCheck(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const canonical = normalized === "" ? "/" : normalized;
  return /^[a-z]:/i.test(canonical) ? canonical.toLowerCase() : canonical;
}

function isPathWithinDirectory(filePath: string, directoryPath: string): boolean {
  const fileNorm = normalizePathForPrefixCheck(filePath);
  const dirNorm = normalizePathForPrefixCheck(directoryPath);
  if (fileNorm === dirNorm) return true;
  if (dirNorm === "/") return fileNorm.startsWith("/");
  return fileNorm.startsWith(`${dirNorm}/`);
}

function isGeoTiffPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".tif") || lower.endsWith(".tiff");
}

interface VerifyAuthorizedState {
  unrevokeFailed: boolean;
  restartRequiredDir?: string;
}

function mergeCurrentPendingPaths(
  fallbackPaths: readonly string[],
  options?: LocalArchiveReauthOptions,
  exclude?: ReadonlySet<string>,
): string[] {
  const merged = new Set<string>();
  const livePending = options?.getPendingPaths?.();
  if (livePending) {
    for (const p of livePending) {
      if (!exclude?.has(p)) merged.add(p);
    }
  }
  for (const p of fallbackPaths) {
    if (!exclude?.has(p)) merged.add(p);
  }
  return [...merged];
}

async function verifyAuthorizedLocalPaths(
  unauthorizedPaths: readonly string[],
  state: VerifyAuthorizedState,
  onAuthorized?: (authorizedPaths: string[]) => void,
  options?: LocalArchiveReauthOptions,
): Promise<boolean> {
  const pathsToCheck = mergeCurrentPendingPaths(unauthorizedPaths, options);
  if (!isTauri() || pathsToCheck.length === 0 || options?.isCancelled?.()) return false;
  const invokeFn = options?.invokeFn ?? invoke;

  const failedGeoTiffs = new Set<string>();
  for (const path of pathsToCheck) {
    if (isGeoTiffPath(path)) {
      try {
        await invokeFn<void>("allow_raster_asset", { path, importProjectPath: null });
      } catch {
        failedGeoTiffs.add(path);
      }
      if (options?.isCancelled?.()) return false;
    }
  }

  let scopeRemaining: string[];
  try {
    scopeRemaining = await invokeFn<string[]>("check_local_paths_authorized", {
      paths: [...pathsToCheck],
    });
  } catch (error) {
    console.warn("[GeoLibre] Could not verify local archive scope authorization", error);
    if (options?.isCancelled?.()) return false;
    const retryPaths = mergeCurrentPendingPaths(pathsToCheck, options);
    // Do not misreport a rejected verification IPC as a folder mismatch; keep
    // paths pending and let the user retry verification without re-picking.
    activeReauthToastId = notify.warning(
      i18next.t("notifications.localArchiveReauthVerifyFailed"),
      {
        durationMs: null,
        pinned: true,
        dedupeKey: "local-archive-reauth",
        action: {
          label: i18next.t("notifications.localArchiveReauthRetryCheck"),
          onClick: () => {
            void verifyAuthorizedLocalPaths(retryPaths, state, onAuthorized, options).catch(
              () => {},
            );
          },
        },
      },
    );
    return false;
  }
  if (options?.isCancelled?.()) return false;

  const remainingSet = new Set(scopeRemaining);
  for (const failed of failedGeoTiffs) {
    remainingSet.add(failed);
  }
  const remaining = pathsToCheck.filter((path) => remainingSet.has(path));
  const newlyAuthorized = pathsToCheck.filter((path) => !remainingSet.has(path));
  const newlyAuthorizedSet = new Set(newlyAuthorized);
  const restartPending = state.restartRequiredDir
    ? remaining.filter((path) => isPathWithinDirectory(path, state.restartRequiredDir!))
    : [];
  const restartPendingSet = new Set(restartPending);
  const otherRemaining = remaining.filter((path) => !restartPendingSet.has(path));

  if (newlyAuthorized.length > 0 || restartPending.length > 0) {
    dismissLocalArchiveReauthPrompt();
    if (newlyAuthorized.length > 0) {
      onAuthorized?.(newlyAuthorized);
    }
    if (restartPending.length > 0) {
      options?.onRestartPending?.(restartPending);
    }
    // Re-read project-scoped pending paths AFTER `onAuthorized` updates them
    // so any path denied while the picker or verification IPC was in flight
    // retains its retry action instead of being dropped.
    const resolvedSet = new Set<string>([...newlyAuthorizedSet, ...restartPendingSet]);
    const effectiveRemaining = mergeCurrentPendingPaths(otherRemaining, options, resolvedSet);
    if (restartPending.length > 0) {
      notify.info(
        i18next.t("notifications.localArchiveReauthRestartRequired", {
          count: restartPending.length,
        }),
        {
          dedupeKey: "local-archive-reauth-restart",
        },
      );
    } else if (state.unrevokeFailed) {
      notify.warning(i18next.t("notifications.localArchiveReauthSessionOnly"), {
        dedupeKey: "local-archive-reauth-session-only",
      });
    } else if (effectiveRemaining.length === 0) {
      notify.success(i18next.t("notifications.localArchiveReauthDone"), {
        dedupeKey: "local-archive-reauth-done",
      });
    }
    if (effectiveRemaining.length > 0) {
      promptReauthorizeLocalPaths(effectiveRemaining, onAuthorized, options);
    }
    return newlyAuthorized.length > 0;
  }

  const mismatchPaths = mergeCurrentPendingPaths(pathsToCheck, options);
  // Keep the retry button directly on the mismatch notice so the user can pick
  // a different folder after NotificationRegion dismissed the prior toast.
  activeReauthToastId = notify.warning(i18next.t("notifications.localArchiveReauthMismatch"), {
    description: i18next.t("notifications.localArchiveReauthMismatchHint", {
      file: baseNameOf(mismatchPaths[0]),
    }),
    durationMs: null,
    pinned: true,
    dedupeKey: "local-archive-reauth",
    action: {
      label: i18next.t("notifications.localArchiveReauthAction"),
      onClick: () => {
        void reauthorizeLocalPaths(mismatchPaths, onAuthorized, options).catch(() => {});
      },
    },
  });
  return false;
}

/**
 * Open a native folder picker rooted at the unauthorized files' directory so
 * Tauri extends its persisted filesystem scope, clear any revocation entry,
 * authorize GeoTIFF asset scopes, and invoke `onAuthorized` if access was
 * granted for one or more previously unauthorized paths.
 */
export async function reauthorizeLocalPaths(
  unauthorizedPaths: readonly string[],
  onAuthorized?: (authorizedPaths: string[]) => void,
  options?: LocalArchiveReauthOptions,
): Promise<boolean> {
  if (!isTauri() || unauthorizedPaths.length === 0 || options?.isCancelled?.()) return false;
  const invokeFn = options?.invokeFn ?? invoke;
  let pickedDir: string | null = null;
  let restartRequiredDir: string | undefined;
  let sessionOnly = false;
  try {
    const defaultPath = parentDirectoryOf(unauthorizedPaths[0]);
    // Use Rust's `pick_and_authorize_folder` so picking NEVER widens scopes
    // before re-authorization confirmation succeeds (and rejects children of a
    // still-revoked ancestor before granting access).
    const res = await invokeFn<{
      path?: string | null;
      cancelled?: boolean;
      restartRequired?: boolean;
      sessionOnly?: boolean;
      blockedByRevokedAncestor?: string | null;
    }>("pick_and_authorize_folder", {
      defaultPath,
      title: i18next.t("notifications.localArchiveReauthDialogTitle"),
    });
    if (options?.isCancelled?.()) return false;
    if (res.blockedByRevokedAncestor) {
      const retryPaths = mergeCurrentPendingPaths(unauthorizedPaths, options);
      activeReauthToastId = notify.warning(
        i18next.t("notifications.localArchiveReauthBlockedByParent", {
          parent: res.blockedByRevokedAncestor,
        }),
        {
          durationMs: null,
          pinned: true,
          dedupeKey: "local-archive-reauth",
          action: {
            label: i18next.t("notifications.localArchiveReauthAction"),
            onClick: () => {
              void reauthorizeLocalPaths(retryPaths, onAuthorized, options).catch(() => {});
            },
          },
        },
      );
      return false;
    }
    if (res.cancelled || !res.path) {
      promptReauthorizeLocalPaths(
        mergeCurrentPendingPaths(unauthorizedPaths, options),
        onAuthorized,
        options,
      );
      return false;
    }
    pickedDir = res.path;
    if (res.restartRequired) {
      restartRequiredDir = pickedDir;
    }
    sessionOnly = Boolean(res.sessionOnly);
  } catch (error) {
    if (isScopeReauthCancelledError(error)) {
      if (!options?.isCancelled?.()) {
        promptReauthorizeLocalPaths(
          mergeCurrentPendingPaths(unauthorizedPaths, options),
          onAuthorized,
          options,
        );
      }
      return false;
    }
    console.warn(
      "[GeoLibre] Could not open folder picker for local archive re-authorization",
      error,
    );
    if (options?.isCancelled?.()) return false;
    const retryPaths = mergeCurrentPendingPaths(unauthorizedPaths, options);
    const errorDesc =
      typeof error === "string" && error.trim()
        ? error.trim()
        : error instanceof Error && error.message
          ? error.message
          : undefined;
    activeReauthToastId = notify.warning(
      i18next.t("notifications.localArchiveReauthPickerFailed"),
      {
        description: errorDesc,
        durationMs: null,
        pinned: true,
        dedupeKey: "local-archive-reauth",
        action: {
          label: i18next.t("notifications.localArchiveReauthAction"),
          onClick: () => {
            void reauthorizeLocalPaths(retryPaths, onAuthorized, options).catch(() => {});
          },
        },
      },
    );
    return false;
  }
  if (options?.isCancelled?.()) return false;

  return verifyAuthorizedLocalPaths(
    unauthorizedPaths,
    { unrevokeFailed: sessionOnly, restartRequiredDir },
    onAuthorized,
    options,
  );
}

/**
 * Show a pinned warning toast offering an actionable button to re-authorize
 * local files referenced by the opened project.
 */
export function promptReauthorizeLocalPaths(
  unauthorizedPaths: readonly string[],
  onAuthorized?: (authorizedPaths: string[]) => void,
  options?: LocalArchiveReauthOptions,
): void {
  if (unauthorizedPaths.length === 0 || options?.isCancelled?.()) return;
  const preview = unauthorizedPaths.slice(0, 3).map(baseNameOf).join(", ");
  const extraCount = unauthorizedPaths.length - 3;
  const description =
    extraCount > 0
      ? i18next.t("notifications.localArchiveReauthMore", {
          files: preview,
          count: extraCount,
        })
      : preview;

  activeReauthToastId = notify.warning(
    i18next.t("notifications.localArchiveReauth", { count: unauthorizedPaths.length }),
    {
      description,
      durationMs: null,
      pinned: true,
      dedupeKey: "local-archive-reauth",
      action: {
        label: i18next.t("notifications.localArchiveReauthAction"),
        onClick: () => {
          void reauthorizeLocalPaths(unauthorizedPaths, onAuthorized, options).catch(() => {});
        },
      },
    },
  );
}

/**
 * Offer a retry prompt when the initial `check_local_paths_authorized` call
 * failed on project load, keeping unchecked local rasters deferred until the
 * check succeeds.
 */
export function promptRetryLocalArchiveScopeCheck(
  layers: readonly GeoLibreLayer[],
  onAuthorized?: (authorizedPaths: string[]) => void,
  options?: LocalArchiveReauthOptions,
): void {
  const allLocalPaths = extractProjectLocalPaths(layers);
  if (!isTauri() || allLocalPaths.length === 0 || options?.isCancelled?.()) return;
  activeReauthToastId = notify.warning(i18next.t("notifications.localArchiveReauthVerifyFailed"), {
    durationMs: null,
    pinned: true,
    dedupeKey: "local-archive-reauth",
    action: {
      label: i18next.t("notifications.localArchiveReauthRetryCheck"),
      onClick: () => {
        void (async () => {
          try {
            const unauthorized = await findUnauthorizedProjectLocalPaths(layers, {
              invokeFn: options?.invokeFn,
            });
            if (options?.isCancelled?.()) return;
            const unauthorizedSet = new Set(unauthorized);
            const authorized = allLocalPaths.filter((p) => !unauthorizedSet.has(p));
            dismissLocalArchiveReauthPrompt();
            if (authorized.length > 0) {
              onAuthorized?.(authorized);
            }
            if (unauthorized.length > 0) {
              promptReauthorizeLocalPaths(unauthorized, onAuthorized, options);
            }
          } catch (error) {
            console.warn("[GeoLibre] Could not verify local archive scope authorization", error);
            if (!options?.isCancelled?.()) {
              promptRetryLocalArchiveScopeCheck(layers, onAuthorized, options);
            }
          }
        })();
      },
    },
  });
}

/**
 * Check a restored project's layers on desktop and prompt the user if any
 * local file or archive references are outside the current Tauri scope.
 */
export async function checkAndPromptLocalArchiveReauth(
  layers: readonly GeoLibreLayer[],
  onAuthorized?: (authorizedPaths: string[]) => void,
  options?: LocalArchiveReauthOptions,
): Promise<string[]> {
  if (!isTauri()) return [];
  const unauthorized = await findUnauthorizedProjectLocalPaths(layers, {
    invokeFn: options?.invokeFn,
  });
  if (options?.isCancelled?.() || unauthorized.length === 0) {
    return unauthorized;
  }
  promptReauthorizeLocalPaths(unauthorized, onAuthorized, options);
  return unauthorized;
}
