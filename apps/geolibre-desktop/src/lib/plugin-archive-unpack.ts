// Pure, browser/Node-safe helpers for turning a plugin `.zip` into a validated
// bundle. Kept free of Tauri and DOM imports so it stays unit-testable and can
// be shared by the URL loader (manifest validation) and the web "install from
// file" flow (in-browser unzip). The heavier external-plugin loader re-exports
// what it needs from here.

import type {
  GeoLibreExternalPluginManifest,
  GeoLibrePluginAssistantInfo,
  GeoLibrePluginCapability,
  GeoLibrePluginPermissionManifest,
  GeoLibrePluginRuntimeMode,
  GeoLibreSandboxCapability,
} from "@geolibre/plugins";
import { unzipBounded } from "./bounded-unzip";

export interface ExternalPluginBundle {
  archiveName: string;
  sourceUrl?: string;
  manifest: GeoLibreExternalPluginManifest;
  entrySource: string;
  styleSource?: string | null;
}

// Mirrors MAX_PLUGIN_ENTRY_BYTES in the Rust filesystem loader so plugin assets
// (whether fetched, read from disk, or unzipped in the browser) cannot buffer an
// unbounded amount of data into memory.
export const MAX_PLUGIN_ASSET_BYTES = 50 * 1024 * 1024;
export const MAX_PLUGIN_ARCHIVE_ENTRIES = 512;
export const MAX_PLUGIN_ARCHIVE_BYTES = 100 * 1024 * 1024;

// Matches the Rust validate_required_manifest_string: non-empty with no leading
// or trailing whitespace.
function isRequiredManifestString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

/**
 * Type guard for a declared renderer list: an array whose every entry is a
 * known renderer kind (`"maplibre"` or `"cesium"`). Shared by the manifest
 * check below and the external-plugin loader, which validates the same field
 * on the plugin a bundle exports.
 *
 * @param value - The unknown value to validate.
 * @returns `true` when the value is a valid engines array, otherwise `false`.
 */
export function isPluginEngineList(
  value: unknown,
): value is ("maplibre" | "cesium" | "mapbox" | "arcgis")[] {
  return (
    Array.isArray(value) &&
    value.every(
      (engine) =>
        engine === "maplibre" || engine === "cesium" || engine === "mapbox" || engine === "arcgis",
    )
  );
}

/** Longest assistant description an external plugin may declare. */
export const MAX_PLUGIN_ASSISTANT_DESCRIPTION_LENGTH = 300;

/**
 * Whether a value is a valid plugin `assistant` declaration.
 *
 * @param value The declared value, from `plugin.json` or the exported plugin.
 * @returns True when it has a non-empty description within the length limit.
 */
export function isPluginAssistantInfo(value: unknown): value is GeoLibrePluginAssistantInfo {
  if (!value || typeof value !== "object") return false;
  const { description } = value as Partial<GeoLibrePluginAssistantInfo>;
  return (
    typeof description === "string" &&
    description.trim().length > 0 &&
    description.length <= MAX_PLUGIN_ASSISTANT_DESCRIPTION_LENGTH
  );
}

/** Valid capability identifiers a plugin may declare in `plugin.json`. */
export const PLUGIN_CAPABILITIES: readonly GeoLibrePluginCapability[] = [
  "network",
  "filesystem",
  "sidecar",
  "mapWrite",
  "ui",
] as const;

const PLUGIN_CAPABILITY_SET: ReadonlySet<string> = new Set(PLUGIN_CAPABILITIES);

/**
 * Type guard for a plugin's optional `capabilities` array.
 *
 * Capabilities are advisory metadata, so unknown future capability strings are
 * accepted as valid strings rather than rejecting the manifest. Call
 * {@link normalizePluginCapabilities} to keep only capabilities recognized by
 * this build.
 */
export function isPluginCapabilityList(value: unknown): value is GeoLibrePluginCapability[] {
  return Array.isArray(value) && value.every((cap) => isRequiredManifestString(cap));
}

/**
 * Filter a manifest's advisory `capabilities` array to the capabilities known
 * by this build, warning once per unrecognized label.
 */
export function normalizePluginCapabilities(
  capabilities: readonly string[] | undefined,
  pluginLabel?: string,
): GeoLibrePluginCapability[] | undefined {
  if (!capabilities) return undefined;
  const known: GeoLibrePluginCapability[] = [];
  const unknown: string[] = [];
  for (const cap of capabilities) {
    if (PLUGIN_CAPABILITY_SET.has(cap)) {
      known.push(cap as GeoLibrePluginCapability);
    } else {
      unknown.push(cap);
    }
  }
  if (unknown.length > 0) {
    console.warn(
      `Ignoring unrecognized plugin capabilities${
        pluginLabel ? ` in '${pluginLabel}'` : ""
      }: ${unknown.join(", ")}`,
    );
  }
  return known;
}

const SANDBOX_CAPABILITY_RECORD: Record<GeoLibreSandboxCapability, true> = {
  mapRead: true,
  mapWrite: true,
  layersRead: true,
  layersWrite: true,
  ui: true,
  network: true,
  storage: true,
};

/** Runtime-enforced capability identifiers for sandboxed external plugins. */
export const SANDBOX_PLUGIN_CAPABILITIES: readonly GeoLibreSandboxCapability[] = Object.keys(
  SANDBOX_CAPABILITY_RECORD,
) as GeoLibreSandboxCapability[];

const SANDBOX_CAPABILITY_SET: ReadonlySet<string> = new Set(SANDBOX_PLUGIN_CAPABILITIES);

export function isPluginRuntimeMode(value: unknown): value is GeoLibrePluginRuntimeMode {
  return value === "host" || value === "worker" || value === "iframe";
}

export function isPluginPermissionManifest(
  value: unknown,
): value is GeoLibrePluginPermissionManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const perms = value as Partial<GeoLibrePluginPermissionManifest>;
  if (
    !Array.isArray(perms.capabilities) ||
    !perms.capabilities.every((c) => typeof c === "string" && SANDBOX_CAPABILITY_SET.has(c))
  ) {
    return false;
  }
  if (
    perms.allowedHosts !== undefined &&
    (!Array.isArray(perms.allowedHosts) ||
      !perms.allowedHosts.every(
        (h) => isRequiredManifestString(h) && !h.includes("/") && !h.includes("*"),
      ))
  ) {
    return false;
  }
  if (
    perms.maxUiNodes !== undefined &&
    (!Number.isInteger(perms.maxUiNodes) || perms.maxUiNodes <= 0 || perms.maxUiNodes > 2000)
  ) {
    return false;
  }
  return true;
}

/**
 * Type guard validating that a candidate object conforms to the GeoLibre external plugin manifest schema.
 *
 * @param value - The unknown value to validate.
 * @returns `true` if the value is a valid {@link GeoLibreExternalPluginManifest}, otherwise `false`.
 */
export function isExternalPluginManifest(value: unknown): value is GeoLibreExternalPluginManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<GeoLibreExternalPluginManifest>;
  return (
    isRequiredManifestString(manifest.id) &&
    isRequiredManifestString(manifest.name) &&
    isRequiredManifestString(manifest.version) &&
    isRequiredManifestString(manifest.entry) &&
    (manifest.entry.endsWith(".js") || manifest.entry.endsWith(".mjs")) &&
    // Accept any string here so malformed SemVer ranges reach
    // assertPluginApiCompatible and produce the localized apiVersionInvalid error.
    (manifest.pluginApiVersion === undefined || typeof manifest.pluginApiVersion === "string") &&
    (manifest.description === undefined || typeof manifest.description === "string") &&
    (manifest.style === undefined ||
      (typeof manifest.style === "string" && manifest.style.endsWith(".css"))) &&
    (manifest.runtime === undefined || isPluginRuntimeMode(manifest.runtime)) &&
    (manifest.permissions === undefined || isPluginPermissionManifest(manifest.permissions)) &&
    !(manifest.runtime === "host" && manifest.permissions !== undefined) &&
    (manifest.activeByDefault === undefined || typeof manifest.activeByDefault === "boolean") &&
    (manifest.engines === undefined || isPluginEngineList(manifest.engines)) &&
    (manifest.capabilities === undefined || isPluginCapabilityList(manifest.capabilities)) &&
    (manifest.assistant === undefined || isPluginAssistantInfo(manifest.assistant))
  );
}

function unzipToRecord(bytes: Uint8Array): Promise<Record<string, Uint8Array>> {
  return unzipBounded(bytes, {
    maxEntries: MAX_PLUGIN_ARCHIVE_ENTRIES,
    maxEntryBytes: MAX_PLUGIN_ASSET_BYTES,
    maxTotalBytes: MAX_PLUGIN_ARCHIVE_BYTES,
  });
}

// Decode a zip entry to text, enforcing the 50 MB cap so a malicious archive
// cannot exhaust memory.
function decodePluginText(bytes: Uint8Array, label: string): string {
  if (bytes.byteLength > MAX_PLUGIN_ASSET_BYTES) {
    throw new Error(`Could not read ${label}: exceeds the 50 MB size limit.`);
  }
  return new TextDecoder().decode(bytes);
}

// Mirror the Rust validate_external_plugin_path rules so a manifest entry/style
// path cannot reference anything outside the archive's own files.
function assertSafeArchivePath(field: string, value: string): void {
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes(":") ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Plugin manifest ${field} must be a relative safe path.`);
  }
}

// Locate plugin.json inside the archive, tolerating a wrapping folder: zipping a
// plugin directory commonly yields `my-plugin/plugin.json` rather than a root
// `plugin.json`. Prefer a root manifest, otherwise pick the shallowest
// `*/plugin.json`, ignoring the `__MACOSX/` metadata folder macOS adds. Returns
// the manifest's full key, or null when no plugin.json is present. The entry and
// style paths in the manifest resolve against the manifest's own directory.
function findManifestPath(files: Record<string, Uint8Array>): string | null {
  if (files["plugin.json"]) return "plugin.json";
  let best: string | null = null;
  let bestDepth = Number.POSITIVE_INFINITY;
  for (const key of Object.keys(files)) {
    if (key.startsWith("__MACOSX/")) continue;
    if (!key.endsWith("/plugin.json")) continue;
    const depth = key.split("/").length;
    if (depth < bestDepth || (depth === bestDepth && (best === null || key < best))) {
      best = key;
      bestDepth = depth;
    }
  }
  return best;
}

/**
 * Unzip an uploaded plugin archive in the browser and validate it into an
 * ExternalPluginBundle: locates plugin.json (at the root or inside a single
 * wrapping folder), enforces the manifest rules and safe relative paths, and
 * pulls the entry (and optional style) out of the archive relative to the
 * manifest's directory. Does NOT execute the entry; the caller imports it.
 */
export async function bundleFromZipBytes(
  archiveName: string,
  bytes: Uint8Array,
): Promise<ExternalPluginBundle> {
  const files = await unzipToRecord(bytes);
  const manifestPath = findManifestPath(files);
  if (!manifestPath) {
    throw new Error("Plugin archive is missing a plugin.json.");
  }
  // The directory that contains plugin.json ("" at the root, or "my-plugin/"
  // for a wrapped archive); entry/style resolve against it.
  const prefix = manifestPath.slice(0, manifestPath.length - "plugin.json".length);

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(decodePluginText(files[manifestPath], "plugin manifest"));
  } catch {
    throw new Error("Could not parse plugin.json.");
  }
  if (!isExternalPluginManifest(rawManifest)) {
    throw new Error("Plugin manifest is invalid.");
  }
  const manifest: GeoLibreExternalPluginManifest =
    rawManifest.capabilities !== undefined
      ? {
          ...rawManifest,
          capabilities: normalizePluginCapabilities(rawManifest.capabilities, rawManifest.id),
        }
      : rawManifest;

  assertSafeArchivePath("entry", manifest.entry);
  const entryBytes = files[prefix + manifest.entry];
  if (!entryBytes) {
    throw new Error(`Plugin entry '${manifest.entry}' is missing from the archive.`);
  }
  const entrySource = decodePluginText(entryBytes, "plugin entry");

  let styleSource: string | null = null;
  if (manifest.style) {
    assertSafeArchivePath("style", manifest.style);
    const styleBytes = files[prefix + manifest.style];
    if (!styleBytes) {
      throw new Error(`Plugin style '${manifest.style}' is missing from the archive.`);
    }
    styleSource = decodePluginText(styleBytes, "plugin style");
  }

  return { archiveName, manifest, entrySource, styleSource };
}
