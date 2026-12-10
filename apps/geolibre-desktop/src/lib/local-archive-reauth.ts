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
import { notify } from "./notify";

export type LocalPathsInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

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
      const decoded = decodePathComponent(queryPath).trim();
      return isAbsoluteLocalFilePath(decoded) ? decoded : null;
    }

    // Legacy or bare `geolibre-mbtiles:///abs/path.mbtiles` or `mbtiles:///abs/path.mbtiles`
    if (LOCAL_PROTOCOL_SCHEMES.has(scheme)) {
      const rest = trimmed.slice(schemeMatch[0].length).split(/[?#]/)[0];
      const decoded = decodePathComponent(rest).trim();
      if (isAbsoluteLocalFilePath(decoded)) {
        return decoded;
      }
      // On Windows `geolibre-mbtiles:///C:/data/a.mbtiles` has a leading slash before drive letter.
      if (decoded.startsWith("/") && /^[a-z]:[\\/]/i.test(decoded.slice(1))) {
        return decoded.slice(1);
      }
    }
  } catch {
    if (LOCAL_PROTOCOL_SCHEMES.has(scheme)) {
      const rest = trimmed.slice(schemeMatch[0].length).split(/[?#]/)[0];
      const decoded = decodePathComponent(rest).trim();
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

function isGeoTiffPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".tif") || lower.endsWith(".tiff");
}

/**
 * Open a native folder picker rooted at the unauthorized files' directory so
 * Tauri extends its persisted filesystem scope, clear any revocation entry,
 * authorize GeoTIFF asset scopes, and invoke `onAuthorized` if access was
 * granted for one or more previously unauthorized paths.
 */
export async function reauthorizeLocalPaths(
  unauthorizedPaths: readonly string[],
  onAuthorized?: () => void,
): Promise<boolean> {
  if (!isTauri() || unauthorizedPaths.length === 0) return false;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const defaultPath = parentDirectoryOf(unauthorizedPaths[0]);
  const selected = await open({
    directory: true,
    multiple: false,
    defaultPath,
    title: i18next.t("notifications.localArchiveReauthDialogTitle"),
  });
  const pickedDir = typeof selected === "string" ? selected : null;
  if (!pickedDir) return false;

  void invoke("unrevoke_persisted_scope_path", { path: pickedDir }).catch(() => {});

  for (const path of unauthorizedPaths) {
    if (isGeoTiffPath(path)) {
      await invoke("allow_raster_asset", { path, importProjectPath: null }).catch(() => {});
    }
  }

  const remaining = await invoke<string[]>("check_local_paths_authorized", {
    paths: [...unauthorizedPaths],
  }).catch(() => [...unauthorizedPaths]);

  if (remaining.length < unauthorizedPaths.length) {
    onAuthorized?.();
    if (remaining.length === 0) {
      notify.success(i18next.t("notifications.localArchiveReauthDone"), {
        dedupeKey: "local-archive-reauth-done",
      });
    } else {
      promptReauthorizeLocalPaths(remaining, onAuthorized);
    }
    return true;
  }

  notify.warning(i18next.t("notifications.localArchiveReauthMismatch"), {
    description: i18next.t("notifications.localArchiveReauthMismatchHint", {
      file: baseNameOf(unauthorizedPaths[0]),
    }),
    dedupeKey: "local-archive-reauth-mismatch",
  });
  return false;
}

/**
 * Show a pinned warning toast offering an actionable button to re-authorize
 * local files referenced by the opened project.
 */
export function promptReauthorizeLocalPaths(
  unauthorizedPaths: readonly string[],
  onAuthorized?: () => void,
): void {
  if (unauthorizedPaths.length === 0) return;
  const preview = unauthorizedPaths.slice(0, 3).map(baseNameOf).join(", ");
  const extraCount = unauthorizedPaths.length - 3;
  const description =
    extraCount > 0
      ? i18next.t("notifications.localArchiveReauthMore", {
          files: preview,
          count: extraCount,
        })
      : preview;

  notify.warning(
    i18next.t("notifications.localArchiveReauth", { count: unauthorizedPaths.length }),
    {
      description,
      durationMs: null,
      pinned: true,
      dedupeKey: "local-archive-reauth",
      action: {
        label: i18next.t("notifications.localArchiveReauthAction"),
        onClick: () => {
          void reauthorizeLocalPaths(unauthorizedPaths, onAuthorized);
        },
      },
    },
  );
}

/**
 * Check a restored project's layers on desktop and prompt the user if any
 * local file or archive references are outside the current Tauri scope.
 */
export async function checkAndPromptLocalArchiveReauth(
  layers: readonly GeoLibreLayer[],
  onAuthorized?: () => void,
  options?: { isCancelled?: () => boolean; invokeFn?: LocalPathsInvokeFn },
): Promise<string[]> {
  if (!isTauri()) return [];
  const unauthorized = await findUnauthorizedProjectLocalPaths(layers, {
    invokeFn: options?.invokeFn,
  });
  if (options?.isCancelled?.() || unauthorized.length === 0) {
    return unauthorized;
  }
  promptReauthorizeLocalPaths(unauthorized, onAuthorized);
  return unauthorized;
}
