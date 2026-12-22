// Keeps local files out of a deployment's Layer Library bundle.
//
// The user picked the files behind their own My Data entries, but a deployment
// bundle is written by whoever runs the deployment. Its entries must not be able
// to name a file on the user's machine that the desktop app then reads.

import { isTauri } from "./is-tauri";

/**
 * Fields that only ever hold a file opened from disk. They sit in different
 * places: these two on the entry itself, the rest in its `metadata`.
 */
const LOCAL_ENTRY_KEYS = ["sourcePath", "needsLocalFile"] as const;
const LOCAL_METADATA_KEYS = [
  "localFilePath",
  "localFileReloadable",
  "localBytesUrl",
  "mbtilesPath",
  "pmtilesPath",
  "filePath",
  "sourcePath",
] as const;

/** Inline feature payloads, whose attribute values are data and never fetched. */
const INLINE_DATA_KEYS: ReadonlySet<string> = new Set(["embeddedGeoJSON", "features"]);

/** Fields a renderer or reader fetches, such as `url`, `tileUrl`, or `tiles`. */
const URL_KEY = /^(?:data|tiles|urls|href|url|\w+Url)$/i;

/**
 * Schemes the desktop app serves from disk, plus `file:` and Android's `content:`. A
 * new protocol that takes a disk path must be added here.
 */
const LOCAL_SCHEME = /^(?:file|content|asset|mbtiles|geolibre-(?:native-)?mbtiles|local-[a-z]+):/i;

/**
 * The hosts those schemes take on Windows and Android. A `{s}` placeholder could
 * be filled in with one, so it counts too.
 */
const LOCAL_SCHEME_HOST = /^(?:asset|mbtiles|local-[a-z]+|.*\{.*)\.localhost\.?$/i;

/** MapLibre protocol prefixes that wrap another URL. */
const WRAPPER_SCHEME = /^(?:pmtiles|cog):\/\//i;

const WINDOWS_PATH = /^(?:[a-z]:[\\/]|\\\\)/i;
/** Tells `file:/a.tif` from a label such as "File: a.tif". */
const SCHEME_THEN_SLASH = /^[^:]+:[\\/]/;
const HAS_SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** Whether an HTTP URL's host, once decoded as a request would, serves local files. */
function hasLocalSchemeHost(text: string): boolean {
  if (!/^https?:/i.test(text)) return false;
  // `URL.canParse` is missing from the oldest iOS and macOS webviews supported.
  try {
    return LOCAL_SCHEME_HOST.test(new URL(text).hostname);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a string from a bundle resolves to a file on the user's machine.
 *
 * @param value - The string to test.
 * @param isUrl - Whether the field it came from is fetched. On the desktop a
 *   URL without a scheme is read from disk; in a browser it is app-relative.
 */
function isLocalReference(value: string, isUrl: boolean): boolean {
  // URL parsers ignore surrounding control characters and inner tabs/newlines.
  let text = value.replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+/, "");
  while (WRAPPER_SCHEME.test(text)) text = text.replace(WRAPPER_SCHEME, "");
  if (WINDOWS_PATH.test(text) || hasLocalSchemeHost(text)) return true;
  if (LOCAL_SCHEME.test(text) && (isUrl || SCHEME_THEN_SLASH.test(text))) return true;
  return isUrl && text !== "" && isTauri() && !HAS_SCHEME.test(text);
}

function hasLocalReference(value: unknown, isUrl = false): boolean {
  if (typeof value === "string") return isLocalReference(value, isUrl);
  if (Array.isArray(value)) return value.some((item) => hasLocalReference(item, isUrl));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, item]) => !INLINE_DATA_KEYS.has(key) && hasLocalReference(item, URL_KEY.test(key)),
  );
}

/**
 * Remove local file access from the raw entries of a deployment bundle.
 *
 * Path fields are dropped, so an entry that also embeds its features or names a
 * remote URL still works and `normalizeLayerLibraryEntries` discards one left
 * with nothing to load. An entry whose source or remaining metadata still points
 * at a local file is refused outright.
 *
 * @param entries - The bundle's raw entries, before normalization.
 * @returns The entries that remain, without their local path fields.
 */
export function withoutLocalFileAccess(entries: readonly unknown[]): unknown[] {
  return entries.flatMap((raw) => {
    if (!isRecord(raw)) return [raw];
    const entry = { ...raw };
    for (const key of LOCAL_ENTRY_KEYS) delete entry[key];
    if (isRecord(entry.metadata)) {
      const metadata = { ...entry.metadata };
      for (const key of LOCAL_METADATA_KEYS) delete metadata[key];
      entry.metadata = metadata;
    }
    if (hasLocalReference(entry.source) || hasLocalReference(entry.metadata)) {
      console.warn(
        `[deployment-layer-library] Ignored entry "${String(raw.id)}": it refers to a local file.`,
      );
      return [];
    }
    return [entry];
  });
}
