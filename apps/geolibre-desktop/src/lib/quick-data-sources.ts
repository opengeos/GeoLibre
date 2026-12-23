/**
 * Cross-project Quick Data sources: local/mounted-network file paths and
 * geospatial URLs registered by the user for one-click access from the Add Data
 * Hub.
 *
 * Pure string/validation logic and localStorage persistence with no Tauri or
 * React dependencies so it unit-tests cleanly in Node.
 */

import { hasPathTraversal, urlHasCredentials } from "@geolibre/core";
import { fileBaseName, fileExtension, isLoadableFilePath, isRasterFileName } from "./file-io/paths";
import { isSniffableDataUrl } from "./url-sniffer";

export const QUICK_DATA_STORAGE_KEY = "geolibre.quickData.sources";
export const QUICK_DATA_CHANGED_EVENT = "geolibre:quick-data-changed";
export const MAX_QUICK_DATA_ENTRIES = 100;

export type QuickDataSourceType = "url" | "file";

export interface QuickDataEntry {
  /** Stable unique identifier. */
  id: string;
  /** User-facing display name (custom or derived from filename/URL). */
  name: string;
  /** Whether this entry opens a remote URL or a local file path. */
  type: QuickDataSourceType;
  /** Normalized URL (`http(s)`/`ws(s)`) or absolute local file path. */
  location: string;
}

export type QuickDataValidationError =
  | "empty"
  | "pathTraversal"
  | "uncPathBlocked"
  | "masMultiFileDataset"
  | "urlCredentialsNotAllowed"
  | "unsupportedFileType"
  | "invalidLocation"
  | "limitReached";

export type QuickDataLocationClassification =
  | {
      ok: true;
      type: QuickDataSourceType;
      location: string;
    }
  | {
      ok: false;
      error: QuickDataValidationError;
    };

export interface QuickDataPathOptions {
  /** Whether running in the sandboxed Mac App Store build. */
  masBuild?: boolean;
}

export interface SniffedLocalFileMatch {
  readonly path: string;
  readonly fileName: string;
  readonly kind: "vector" | "raster";
  readonly isNetworkPath: boolean;
  readonly supported: boolean;
  readonly blockedReason?: "uncPathBlocked" | "masMultiFileDataset" | "unsupportedFileType";
}

export type QuickDataLoadErrorKind =
  | "desktopOnly"
  | "notFound"
  | "networkPathBlocked"
  | "permissionDenied"
  | "notAFile"
  | "unsupportedFormat"
  | "generic";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const UNC_PREFIX = /^(?:\\\\|\/\/|\/\\|\\\/)/;
const UNC_SHARE_FILE_PATH = /^(?:\\\\|\/\/|\/\\|\\\/)[^\\/\s]+[\\/][^\\/]+[\\/].+/;
const WINDOWS_DRIVE_FILE_PATH = /^[A-Za-z]:[\\/].+/;

const URL_FILE_EXTENSIONS = [
  ".geoparquet",
  ".flatgeobuf",
  ".city.json",
  ".osm.pbf",
  ".copc.laz",
  ".geojson",
  ".pmtiles",
  ".parquet",
  ".cityjson",
  ".topojson",
  ".geotiff",
  ".zarr",
  ".tiff",
  ".tif",
  ".cog",
  ".gpkg",
  ".fgb",
  ".kml",
  ".kmz",
  ".gpx",
  ".csv",
  ".tsv",
  ".gml",
  ".dxf",
  ".tab",
  ".shp",
  ".zip",
  ".czml",
  ".las",
  ".laz",
  ".vpc",
  ".glb",
  ".gltf",
  ".vtpk",
  ".tpkx",
  ".nc4",
  ".nc",
  ".splat",
  ".spz",
  ".ply",
  ".json",
];

const ARCGIS_SERVICE_SEGMENT =
  /^(?:MapServer|FeatureServer|ImageServer|VectorTileServer|SceneServer)$/i;

/**
 * In-memory fallback populated only when `localStorage.setItem` throws (quota
 * exceeded or private mode), so session-only edits survive closing and
 * reopening the Add Data Hub without being clobbered by stale storage reads.
 * Cross-window `storage` events merge newly persisted entries from other
 * windows into this fallback (respecting ids explicitly removed in this
 * session) so recovering from a transient quota failure never drops another
 * window's entries.
 */
let sessionFallbackEntries: QuickDataEntry[] | null = null;
const sessionDeletedIds = new Set<string>();

/** Reset the in-memory session fallback (intended for unit/component tests). */
export function resetQuickDataSessionFallbackForTests(): void {
  sessionFallbackEntries = null;
  sessionDeletedIds.clear();
}

function createQuickDataId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Strip one matching pair of surrounding single or double quotes after trimming
 * whitespace (handles paths copied via Explorer "Copy as path" or terminals).
 */
export function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Whether `path` uses a raw UNC network share prefix (`\\server\share...`,
 * `//server/share...`, or mixed `/\server\share...`). GeoLibre's backend
 * intentionally blocks raw UNC reads for NTLM hash-capture protection; mounted
 * network drives (`Z:\...`, `/mnt/...`, `/Volumes/...`) are normal local paths.
 */
export function isUncNetworkPath(path: string): boolean {
  const trimmed = stripSurroundingQuotes(path);
  return UNC_PREFIX.test(trimmed);
}

/**
 * Convert a `file://` URI into a POSIX, Windows drive, or raw UNC path string.
 * Returns `null` when the URI is malformed or carries no file path.
 */
export function parseFileUrlToPath(raw: string): string | null {
  const trimmed = stripSurroundingQuotes(raw);
  if (!/^file:\/\//i.test(trimmed)) return null;
  const rest = trimmed.slice("file://".length);
  if (!rest || CONTROL_CHARS.test(rest)) return null;

  const withoutHash = rest.split(/[?#]/, 1)[0];
  if (!withoutHash) return null;

  let pathPart: string | null = null;
  if (withoutHash.startsWith("/")) {
    pathPart = withoutHash;
  } else if (/^localhost\//i.test(withoutHash)) {
    pathPart = withoutHash.slice("localhost".length);
  } else if (/^[A-Za-z]:[\\/]/.test(withoutHash)) {
    // Windows drive-letter form `file://C:/data/roads.tif` (two slashes instead of three).
    pathPart = `/${withoutHash}`;
  } else {
    // `file://server/share/path` -> UNC `\\server\share\path` (explicitly blocked as UNC).
    const slashIndex = withoutHash.indexOf("/");
    if (slashIndex <= 0) return null;
    const host = safeDecodeUriComponent(withoutHash.slice(0, slashIndex));
    const shareAndFile = safeDecodeUriComponent(withoutHash.slice(slashIndex));
    if (!host || /\s/.test(host) || CONTROL_CHARS.test(host) || CONTROL_CHARS.test(shareAndFile)) {
      return null;
    }
    const unc = `\\\\${host}${shareAndFile.replace(/\//g, "\\")}`;
    return UNC_SHARE_FILE_PATH.test(unc) && !/[\\/]$/.test(unc) ? unc : null;
  }

  const decoded = safeDecodeUriComponent(pathPart);
  if (!decoded || CONTROL_CHARS.test(decoded)) return null;

  // `file:///C:/data/file.geojson` or `file://C:/data/file.geojson` -> `C:/data/file.geojson`
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) {
    const winPath = decoded.slice(1);
    return winPath.length > 3 && !/[\\/]$/.test(winPath) ? winPath : null;
  }
  return decoded.length > 1 && !/[\\/]$/.test(decoded) ? decoded : null;
}

/**
 * Normalize a raw local or mounted-network file path (POSIX, Windows
 * drive-letter, or `file://` URI). Rejects raw UNC network paths, relative
 * paths, directory-only paths, control characters, and `..` traversal segments.
 */
export function normalizeQuickDataFilePath(raw: string): string | null {
  const candidate = stripSurroundingQuotes(raw);
  if (!candidate || CONTROL_CHARS.test(candidate)) return null;

  const resolved = /^file:/i.test(candidate) ? parseFileUrlToPath(candidate) : candidate;
  if (!resolved || CONTROL_CHARS.test(resolved)) return null;
  if (hasPathTraversal(resolved)) return null;
  if (/[\\/]$/.test(resolved)) return null;
  if (UNC_PREFIX.test(resolved)) return null;

  if (WINDOWS_DRIVE_FILE_PATH.test(resolved)) {
    return resolved.length > 3 ? resolved : null;
  }
  if (resolved.startsWith("/") && resolved.length > 1) {
    return resolved;
  }
  return null;
}

const MAS_BLOCKED_MULTI_FILE_EXTENSIONS: ReadonlySet<string> = new Set(["shp", "tab"]);

function isMasBlockedMultiFileDataset(path: string, options?: QuickDataPathOptions): boolean {
  return Boolean(options?.masBuild) && MAS_BLOCKED_MULTI_FILE_EXTENSIONS.has(fileExtension(path));
}

/**
 * Validate and classify a user-entered Quick Data location (URL or local /
 * mounted-network file path).
 */
export function classifyQuickDataLocation(
  raw: string,
  options?: QuickDataPathOptions,
): QuickDataLocationClassification {
  const trimmed = stripSurroundingQuotes(raw);
  if (!trimmed) {
    return { ok: false, error: "empty" };
  }
  if (CONTROL_CHARS.test(trimmed)) {
    return { ok: false, error: "invalidLocation" };
  }
  if (isSniffableDataUrl(trimmed)) {
    if (urlHasCredentials(trimmed)) {
      return { ok: false, error: "urlCredentialsNotAllowed" };
    }
    return {
      ok: true,
      type: "url",
      location: trimmed,
    };
  }
  if (/^file:/i.test(trimmed)) {
    const parsed = parseFileUrlToPath(trimmed);
    if (!parsed) {
      return { ok: false, error: "invalidLocation" };
    }
    if (UNC_PREFIX.test(parsed)) {
      return { ok: false, error: "uncPathBlocked" };
    }
    if (hasPathTraversal(parsed)) {
      return { ok: false, error: "pathTraversal" };
    }
    if (isMasBlockedMultiFileDataset(parsed, options)) {
      return { ok: false, error: "masMultiFileDataset" };
    }
    if (!isLoadableFilePath(parsed)) {
      return { ok: false, error: "unsupportedFileType" };
    }
    return {
      ok: true,
      type: "file",
      location: parsed,
    };
  }
  if (UNC_PREFIX.test(trimmed)) {
    return { ok: false, error: "uncPathBlocked" };
  }
  if (hasPathTraversal(trimmed)) {
    return { ok: false, error: "pathTraversal" };
  }
  const normalized = normalizeQuickDataFilePath(trimmed);
  if (!normalized) {
    return { ok: false, error: "invalidLocation" };
  }
  if (isMasBlockedMultiFileDataset(normalized, options)) {
    return { ok: false, error: "masMultiFileDataset" };
  }
  if (!isLoadableFilePath(normalized)) {
    return { ok: false, error: "unsupportedFileType" };
  }
  return {
    ok: true,
    type: "file",
    location: normalized,
  };
}

/**
 * Detect whether a search/paste box input looks like a local or network file
 * path. Returns `null` for regular search queries and `http(s)`/`ws(s)` URLs.
 */
export function detectLocalFilePathInput(
  raw: string,
  options?: QuickDataPathOptions,
): SniffedLocalFileMatch | null {
  const candidate = stripSurroundingQuotes(raw);
  if (!candidate || CONTROL_CHARS.test(candidate) || isSniffableDataUrl(candidate)) return null;

  // Detect raw UNC paths (direct or via `file://server/share/...`) so the hub
  // can explain why UNC shares are blocked instead of silently ignoring them.
  const maybeFileUrl = /^file:/i.test(candidate) ? parseFileUrlToPath(candidate) : candidate;
  if (maybeFileUrl && UNC_SHARE_FILE_PATH.test(maybeFileUrl) && !/[\\/]$/.test(maybeFileUrl)) {
    return {
      path: maybeFileUrl,
      fileName: fileBaseName(maybeFileUrl),
      kind: isRasterFileName(maybeFileUrl) ? "raster" : "vector",
      isNetworkPath: true,
      supported: false,
      blockedReason: "uncPathBlocked",
    };
  }

  const normalized = normalizeQuickDataFilePath(candidate);
  if (!normalized) return null;
  const fileName = fileBaseName(normalized);
  if (isMasBlockedMultiFileDataset(normalized, options)) {
    return {
      path: normalized,
      fileName,
      kind: "vector",
      isNetworkPath: false,
      supported: false,
      blockedReason: "masMultiFileDataset",
    };
  }
  const supported = isLoadableFilePath(normalized);
  return {
    path: normalized,
    fileName,
    kind: isRasterFileName(normalized) ? "raster" : "vector",
    isNetworkPath: false,
    supported,
    ...(supported ? {} : { blockedReason: "unsupportedFileType" as const }),
  };
}

function stripKnownFileExtension(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".geoparquet") && name.length > ".geoparquet".length) {
    return name.slice(0, -".geoparquet".length);
  }
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex > 0) {
    return name.slice(0, dotIndex);
  }
  return name;
}

/**
 * Derive a sensible default display name from a local file path or URL when the
 * user has not supplied a custom name.
 */
export function defaultQuickDataName(location: string, type: QuickDataSourceType): string {
  if (type === "file") {
    const base = fileBaseName(location);
    const stem = stripKnownFileExtension(base).trim();
    return stem || base || location;
  }
  try {
    const parsed = new URL(location);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length > 0) {
      const lastDecoded = safeDecodeUriComponent(segments[segments.length - 1]);
      const lowerLast = lastDecoded.toLowerCase();
      for (const ext of URL_FILE_EXTENSIONS) {
        if (lowerLast.endsWith(ext) && lastDecoded.length > ext.length) {
          return lastDecoded.slice(0, -ext.length);
        }
      }
      // For ArcGIS REST URLs like .../Roads/FeatureServer/0, name after the service (`Roads`).
      for (let i = segments.length - 1; i >= 1; i -= 1) {
        if (ARCGIS_SERVICE_SEGMENT.test(segments[i])) {
          const serviceName = safeDecodeUriComponent(segments[i - 1]).trim();
          if (serviceName && serviceName.toLowerCase() !== "services") {
            return serviceName;
          }
        }
      }
    }
    return parsed.hostname || location;
  } catch {
    return location;
  }
}

/**
 * Strip occurrences of `path` (and its slash/backslash variants) from an error
 * message before matching reason patterns so directory names like
 * `/data/not found/dem.tif` cannot misclassify a permission denial as not-found.
 */
function stripPathFromErrorDetail(detail: string, path: string): string {
  if (!detail || !path) return detail;
  const variants = new Set([path, path.replace(/\\/g, "/"), path.replace(/\//g, "\\")]);
  let sanitized = detail;
  for (const variant of variants) {
    if (!variant) continue;
    const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    sanitized = sanitized.replace(new RegExp(escaped, "gi"), "");
  }
  return sanitized;
}

/**
 * Classify a local file load failure into an actionable error category so the
 * UI can explain missing files, permission/scope denials, UNC blocks, and
 * browser-runtime limits clearly.
 */
export function classifyLocalFileLoadError(
  error: unknown,
  path: string,
  context: { isDesktop: boolean; isNetworkPath?: boolean },
): { kind: QuickDataLoadErrorKind; detail: string } {
  const detail =
    error instanceof Error ? error.message.trim() : typeof error === "string" ? error.trim() : "";
  if (!context.isDesktop) {
    return { kind: "desktopOnly", detail };
  }
  const lower = stripPathFromErrorDetail(detail, path).toLowerCase();
  const isNetwork = context.isNetworkPath ?? isUncNetworkPath(path);

  if (
    /no such file|not found|enoent|\bos error 2\b|\bos error 3\b|cannot find the file|cannot find the path|could not be found|system cannot find/.test(
      lower,
    )
  ) {
    return { kind: "notFound", detail };
  }
  if (/not a file|is a directory|eisdir|\bos error 21\b/.test(lower)) {
    return { kind: "notAFile", detail };
  }
  if (
    /network path|\bunc\b|network name cannot be found|\bos error 53\b|\bos error 67\b/.test(
      lower,
    ) ||
    (isNetwork &&
      /not authorized|refusing to|forbidden|not allowed on the configured scope|permission denied|access is denied/.test(
        lower,
      ))
  ) {
    return { kind: "networkPathBlocked", detail };
  }
  if (
    /not an absolute local|non-vector|not valid geojson|unsupported|not an absolute geotiff/.test(
      lower,
    )
  ) {
    return { kind: "unsupportedFormat", detail };
  }
  if (
    /permission denied|access is denied|eacces|eperm|\bos error 5\b|\bos error 13\b|not authorized|forbidden|not allowed on the configured scope|restricted runtime directory|refusing to read|refusing to expose/.test(
      lower,
    )
  ) {
    return { kind: "permissionDenied", detail };
  }
  return { kind: "generic", detail };
}

function normalizeEntry(value: unknown): QuickDataEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rawLocation = typeof record.location === "string" ? record.location : "";
  const classified = classifyQuickDataLocation(rawLocation);
  if (!classified.ok) return null;
  if (record.type !== undefined && record.type !== classified.type) {
    return null;
  }
  const rawName = typeof record.name === "string" ? record.name.trim() : "";
  const name = rawName || defaultQuickDataName(classified.location, classified.type);
  const id =
    typeof record.id === "string" && record.id.trim() ? record.id.trim() : createQuickDataId();
  return {
    id,
    name,
    type: classified.type,
    location: classified.location,
  };
}

/**
 * Validate and sanitize a persisted entry list: drops malformed items, ensures
 * unique ids, and caps at {@link MAX_QUICK_DATA_ENTRIES}.
 */
export function normalizeQuickDataEntries(value: unknown): QuickDataEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: QuickDataEntry[] = [];
  const seenIds = new Set<string>();
  for (const item of value) {
    const entry = normalizeEntry(item);
    if (!entry) continue;
    if (seenIds.has(entry.id)) {
      entry.id = createQuickDataId();
    }
    seenIds.add(entry.id);
    entries.push(entry);
    if (entries.length >= MAX_QUICK_DATA_ENTRIES) break;
  }
  return entries;
}

function readStoredQuickDataEntriesRaw(): QuickDataEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(QUICK_DATA_STORAGE_KEY);
    if (!raw) return [];
    return normalizeQuickDataEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

function mergeSessionFallbackWithStored(
  localEntries: readonly QuickDataEntry[],
  storedEntries: readonly QuickDataEntry[],
): QuickDataEntry[] {
  const localIds = new Set(localEntries.map((entry) => entry.id));
  const merged = [...localEntries];
  for (const stored of storedEntries) {
    if (localIds.has(stored.id) || sessionDeletedIds.has(stored.id)) continue;
    merged.push(stored);
    if (merged.length >= MAX_QUICK_DATA_ENTRIES) break;
  }
  return merged;
}

/** Read saved Quick Data entries from session fallback or localStorage (best-effort). */
export function readQuickDataEntries(): QuickDataEntry[] {
  if (sessionFallbackEntries !== null) {
    return [...sessionFallbackEntries];
  }
  return readStoredQuickDataEntriesRaw();
}

/**
 * Reconcile Quick Data entries on a cross-window `storage` event. When an
 * in-memory session fallback is active after a transient write failure, merges
 * newly saved entries from the other window into the fallback (preserving this
 * window's session edits and deletions) so a later successful write never drops
 * another window's entries.
 */
export function syncQuickDataFromStorageEvent(): QuickDataEntry[] {
  const stored = readStoredQuickDataEntriesRaw();
  if (sessionFallbackEntries === null) {
    return stored;
  }
  const merged = mergeSessionFallbackWithStored(sessionFallbackEntries, stored);
  sessionFallbackEntries = merged;
  return [...merged];
}

/**
 * Persist Quick Data entries to localStorage and announce the update. When
 * `localStorage.setItem` fails (quota or private mode), keeps the updated list
 * in a session-scoped in-memory fallback so reopening the hub preserves the
 * user's changes for the current session. When recovering from an active
 * fallback, merges any entries persisted by other windows before writing.
 */
export function writeQuickDataEntries(entries: readonly QuickDataEntry[]): boolean {
  const sanitized = normalizeQuickDataEntries(entries).slice(0, MAX_QUICK_DATA_ENTRIES);
  if (typeof window === "undefined") {
    sessionFallbackEntries = null;
    sessionDeletedIds.clear();
    return true;
  }
  const previous = sessionFallbackEntries ?? readStoredQuickDataEntriesRaw();
  const nextIds = new Set(sanitized.map((entry) => entry.id));
  for (const prev of previous) {
    if (!nextIds.has(prev.id)) {
      sessionDeletedIds.add(prev.id);
    }
  }
  for (const entry of sanitized) {
    sessionDeletedIds.delete(entry.id);
  }
  const toPersist =
    sessionFallbackEntries !== null
      ? mergeSessionFallbackWithStored(sanitized, readStoredQuickDataEntriesRaw())
      : sanitized;
  try {
    window.localStorage.setItem(QUICK_DATA_STORAGE_KEY, JSON.stringify(toPersist));
    sessionFallbackEntries = null;
    sessionDeletedIds.clear();
    window.dispatchEvent(new Event(QUICK_DATA_CHANGED_EVENT));
    return true;
  } catch {
    sessionFallbackEntries = toPersist;
    window.dispatchEvent(new Event(QUICK_DATA_CHANGED_EVENT));
    return false;
  }
}

/** Construct a Quick Data entry, filling in a default name when omitted or blank. */
export function createQuickDataEntry(input: {
  id?: string;
  name?: string;
  type: QuickDataSourceType;
  location: string;
}): QuickDataEntry {
  const trimmedName = input.name?.trim() ?? "";
  return {
    id: input.id?.trim() || createQuickDataId(),
    name: trimmedName || defaultQuickDataName(input.location, input.type),
    type: input.type,
    location: input.location,
  };
}

/**
 * Whether adding a new entry is blocked because {@link MAX_QUICK_DATA_ENTRIES}
 * are already stored. Editing an existing entry (`editingId` present in
 * `entries`) is always allowed.
 */
export function isQuickDataLimitReached(
  entries: readonly QuickDataEntry[],
  editingId?: string | null,
): boolean {
  if (editingId && entries.some((existing) => existing.id === editingId)) {
    return false;
  }
  return entries.length >= MAX_QUICK_DATA_ENTRIES;
}

/**
 * Insert a new entry at the top of the list, or replace an existing entry in
 * place when its `id` already exists. Refuses to silently evict existing
 * entries once {@link MAX_QUICK_DATA_ENTRIES} is reached.
 */
export function tryUpsertQuickDataEntry(
  entries: readonly QuickDataEntry[],
  entry: QuickDataEntry,
): { ok: true; entries: QuickDataEntry[] } | { ok: false; error: "limitReached" } {
  const index = entries.findIndex((existing) => existing.id === entry.id);
  if (index >= 0) {
    const next = [...entries];
    next[index] = entry;
    return { ok: true, entries: next };
  }
  if (entries.length >= MAX_QUICK_DATA_ENTRIES) {
    return { ok: false, error: "limitReached" };
  }
  return { ok: true, entries: [entry, ...entries] };
}

/**
 * Insert a new entry at the top of the list or update an existing entry in
 * place. When {@link MAX_QUICK_DATA_ENTRIES} is already full for a new entry,
 * returns a shallow copy of the existing list without evicting any entry.
 */
export function upsertQuickDataEntry(
  entries: readonly QuickDataEntry[],
  entry: QuickDataEntry,
): QuickDataEntry[] {
  const result = tryUpsertQuickDataEntry(entries, entry);
  return result.ok ? result.entries : [...entries];
}

/** Remove the entry with the given id. */
export function removeQuickDataEntry(
  entries: readonly QuickDataEntry[],
  id: string,
): QuickDataEntry[] {
  return entries.filter((entry) => entry.id !== id);
}

/** Filter Quick Data entries by case-insensitive substring match on name or location. */
export function filterQuickDataEntries(
  entries: readonly QuickDataEntry[],
  query: string,
): QuickDataEntry[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...entries];
  return entries.filter(
    (entry) =>
      entry.name.toLowerCase().includes(normalized) ||
      entry.location.toLowerCase().includes(normalized),
  );
}
