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

const SCOPE_REAUTH_CANCEL_PHRASES = [
  "re-authorization of the revoked folder was cancelled",
  "plugin directory authorization was cancelled",
  "allowing ambient aws credentials for this custom s3 endpoint was cancelled",
];

/**
 * Whether an error reflects an explicit user cancellation of one of the native
 * Rust scope or credential confirmation prompts (rather than an unrelated
 * failure such as a cancelled download).
 */
export function isScopeReauthCancelledError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return SCOPE_REAUTH_CANCEL_PHRASES.some((phrase) => message.includes(phrase));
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

function isRestartRequiredError(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "SCOPE_RESTART_REQUIRED"
  ) {
    return true;
  }
  const message = (
    typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "")
  ).trim();
  // Match ONLY the leading structured native error code so filenames containing
  // words like "requires restarting" can never spoof restart-only status.
  return /^\[SCOPE_RESTART_REQUIRED\]/.test(message);
}

/**
 * When the caller provides `options.getPendingPaths`, treat its result as the
 * authoritative live pending list so removed layers are never re-offered from
 * a stale `fallbackPaths` snapshot. Fall back to `fallbackPaths` only for
 * callers that do not pass a live getter.
 */
function resolvePendingPaths(
  fallbackPaths: readonly string[],
  options?: LocalArchiveReauthOptions,
  exclude?: ReadonlySet<string>,
): string[] {
  const source = options?.getPendingPaths ? options.getPendingPaths() : fallbackPaths;
  const resolved = new Set<string>();
  for (const p of source) {
    if (!exclude?.has(p)) resolved.add(p);
  }
  return [...resolved];
}

async function verifyAuthorizedLocalPaths(
  unauthorizedPaths: readonly string[],
  state: VerifyAuthorizedState,
  onAuthorized?: (authorizedPaths: string[]) => void,
  options?: LocalArchiveReauthOptions,
): Promise<boolean> {
  const pathsToCheck = resolvePendingPaths(unauthorizedPaths, options);
  if (!isTauri() || options?.isCancelled?.()) return false;
  if (pathsToCheck.length === 0) {
    dismissLocalArchiveReauthPrompt();
    return false;
  }
  const invokeFn = options?.invokeFn ?? invoke;

  const failedGeoTiffs = new Set<string>();
  const restartBlockedGeoTiffs = new Set<string>();
  for (const path of pathsToCheck) {
    if (isGeoTiffPath(path)) {
      try {
        await invokeFn<void>("allow_raster_asset", { path, importProjectPath: null });
      } catch (error) {
        failedGeoTiffs.add(path);
        if (isRestartRequiredError(error)) {
          restartBlockedGeoTiffs.add(path);
        }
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
    const retryPaths = resolvePendingPaths(pathsToCheck, options);
    if (retryPaths.length === 0) {
      dismissLocalArchiveReauthPrompt();
      return false;
    }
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
  // For GeoTIFFs, rely on the verified per-TIFF `[SCOPE_RESTART_REQUIRED]`
  // result from `allow_raster_asset` (which confirms the canonical file exists,
  // matches an authorized grant, has no active revocation on disk, and is
  // blocked solely by a live session exclusion), even when a parent folder was
  // selected so `state.restartRequiredDir` is unset. For non-GeoTIFFs, require
  // `state.restartRequiredDir` containment.
  const restartPending = remaining.filter((path) => {
    if (isGeoTiffPath(path)) {
      return restartBlockedGeoTiffs.has(path);
    }
    return Boolean(
      state.restartRequiredDir && isPathWithinDirectory(path, state.restartRequiredDir),
    );
  });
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
    // retains its retry action while removed layers are not re-offered.
    const resolvedSet = new Set<string>([...newlyAuthorizedSet, ...restartPendingSet]);
    const effectiveRemaining = resolvePendingPaths(otherRemaining, options, resolvedSet);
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

  const mismatchPaths = resolvePendingPaths(pathsToCheck, options);
  if (mismatchPaths.length === 0) {
    dismissLocalArchiveReauthPrompt();
    return false;
  }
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
  if (!isTauri() || options?.isCancelled?.()) return false;
  const activePaths = resolvePendingPaths(unauthorizedPaths, options);
  if (activePaths.length === 0) {
    dismissLocalArchiveReauthPrompt();
    return false;
  }
  const invokeFn = options?.invokeFn ?? invoke;
  let pickedDir: string | null = null;
  let restartRequiredDir: string | undefined;
  let sessionOnly = false;
  try {
    const defaultPath = parentDirectoryOf(activePaths[0]);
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
      const retryPaths = resolvePendingPaths(activePaths, options);
      if (retryPaths.length === 0) {
        dismissLocalArchiveReauthPrompt();
        return false;
      }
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
      const remainingOnCancel = resolvePendingPaths(activePaths, options);
      if (remainingOnCancel.length > 0) {
        promptReauthorizeLocalPaths(remainingOnCancel, onAuthorized, options);
      } else {
        dismissLocalArchiveReauthPrompt();
      }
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
        const remainingOnCancel = resolvePendingPaths(activePaths, options);
        if (remainingOnCancel.length > 0) {
          promptReauthorizeLocalPaths(remainingOnCancel, onAuthorized, options);
        } else {
          dismissLocalArchiveReauthPrompt();
        }
      }
      return false;
    }
    console.warn(
      "[GeoLibre] Could not open folder picker for local archive re-authorization",
      error,
    );
    if (options?.isCancelled?.()) return false;
    const retryPaths = resolvePendingPaths(activePaths, options);
    if (retryPaths.length === 0) {
      dismissLocalArchiveReauthPrompt();
      return false;
    }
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
    activePaths,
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
            const invokeFn = options?.invokeFn ?? invoke;
            const unauthorizedSet = new Set(unauthorized);
            const isStillLivePending = (path: string) =>
              !options?.getPendingPaths || new Set(options.getPendingPaths()).has(path);
            // Classify ONLY paths from the checked snapshot (`allLocalPaths`)
            // as authorized; never mark paths added outside this snapshot, and
            // skip any layer removed while the check was in flight.
            const lexicallyAuthorized = allLocalPaths.filter((p) => !unauthorizedSet.has(p));
            const authorized: string[] = [];
            const restartPending: string[] = [];
            for (const path of lexicallyAuthorized) {
              if (!isStillLivePending(path)) continue;
              if (isGeoTiffPath(path)) {
                try {
                  await invokeFn<void>("allow_raster_asset", { path, importProjectPath: null });
                } catch (error) {
                  if (options?.isCancelled?.()) return;
                  if (isRestartRequiredError(error)) {
                    restartPending.push(path);
                  } else {
                    unauthorizedSet.add(path);
                  }
                  continue;
                }
                if (options?.isCancelled?.()) return;
              }
              authorized.push(path);
            }
            // Re-check live pending paths before emitting callbacks or notices
            // so a layer removed mid-verification cannot trigger a stale notice.
            const liveNow = options?.getPendingPaths ? new Set(options.getPendingPaths()) : null;
            const liveAuthorized = liveNow ? authorized.filter((p) => liveNow.has(p)) : authorized;
            const liveRestartPending = liveNow
              ? restartPending.filter((p) => liveNow.has(p))
              : restartPending;
            const resolvedSet = new Set([...liveAuthorized, ...liveRestartPending]);
            dismissLocalArchiveReauthPrompt();
            if (liveAuthorized.length > 0) {
              onAuthorized?.(liveAuthorized);
            }
            if (liveRestartPending.length > 0) {
              options?.onRestartPending?.(liveRestartPending);
              notify.info(
                i18next.t("notifications.localArchiveReauthRestartRequired", {
                  count: liveRestartPending.length,
                }),
                {
                  dedupeKey: "local-archive-reauth-restart",
                },
              );
            }
            const stillUnauthorized = allLocalPaths.filter((p) => unauthorizedSet.has(p));
            const remainingPending = resolvePendingPaths(stillUnauthorized, options, resolvedSet);
            if (remainingPending.length > 0) {
              promptReauthorizeLocalPaths(remainingPending, onAuthorized, options);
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
