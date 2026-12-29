/**
 * Project format migration chain.
 *
 * `.geolibre.json` files carry a `version`. Two have been written so far:
 *
 * - `0.1.0` (May 2026 MVP): `version, name, mapView, basemapStyleUrl, layers,
 *   styles, metadata`; a layer's style was written both inline and in the
 *   top-level `styles` map keyed by layer id, and some producers wrote only
 *   the map.
 * - `0.2.0` (June 2026, layer groups): adds `layerGroups` and `layer.groupId`;
 *   every later field is optional and defaults when absent, so the version has
 *   not moved since. The Python package writes the same constant.
 *
 * The parser in `@geolibre/core` accepts any version string and normalizes
 * field by field. What it cannot do is reason about *which* producer wrote
 * the file: a 0.1.0 layer whose style lives only in `styles` opens with the
 * default style, a file from a newer GeoLibre than this build opens silently
 * and loses the fields this build does not know on the next save, and a file
 * without a version (hand-made, or a very old Python export) is refused.
 *
 * This module runs on the raw JSON before parsing, as an ordered chain:
 *
 * ```text
 * (missing) ──assume──▶ 0.1.0 ──step──▶ 0.2.0
 *                                           ▲
 *                 newer than 0.2.0 ─────────┘ left untouched, reported
 * ```
 *
 * Each step is idempotent and records what it changed, so a migrated file
 * opened again migrates to nothing.
 */
import { PROJECT_VERSION } from "@geolibre/core";

/** The newest format this build writes and fully understands. */
export const SUPPORTED_PROJECT_VERSION: string = PROJECT_VERSION;
/** The version assumed for a file that has none (the first format ever written). */
export const ASSUMED_LEGACY_VERSION = "0.1.0";

export type ProjectMigrationCode =
  | "version-assumed"
  | "style-recovered"
  | "version-upgraded"
  | "newer-version"
  | "unknown-version";

export interface ProjectMigrationDiagnostic {
  code: ProjectMigrationCode;
  /** JSON path of the field concerned (`$.version`, `$.layers[2].style`). */
  path: string;
  message: string;
}

type JsonObject = Record<string, unknown>;

export interface ProjectMigrationStep {
  id: string;
  from: string;
  to: string;
  /** Mutate `document`; return true when anything changed. */
  apply: (document: JsonObject, report: (d: ProjectMigrationDiagnostic) => void) => boolean;
}

export interface ProjectMigrationResult {
  document: unknown;
  changed: boolean;
  /** Ids of the steps that changed something, in order. */
  applied: string[];
  diagnostics: ProjectMigrationDiagnostic[];
  fromVersion: string | null;
  toVersion: string | null;
  /** The file was written by a newer format than this build supports; it was left as is. */
  newerThanSupported: boolean;
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Dotted numeric versions only (`0.2.0`); `null` for anything else. */
export function parseDottedVersion(version: unknown): number[] | null {
  if (typeof version !== "string") return null;
  const match = /^v?(\d+(?:\.\d+)*)$/.exec(version.trim());
  if (!match) return null;
  return match[1].split(".").map(Number);
}

/** Negative when `a` is older than `b`, positive when newer, 0 when equal. */
export function compareDottedVersions(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * 0.1.0 → 0.2.0. The only structural addition in 0.2.0 (`layerGroups`) is
 * optional, so the work is recovering what 0.1.0 producers put elsewhere: a
 * layer with no inline `style` takes its entry from the `styles` map.
 */
const STEP_0_1_TO_0_2: ProjectMigrationStep = {
  id: "0.1.0→0.2.0",
  from: "0.1.0",
  to: "0.2.0",
  apply(document, report) {
    const styles = isObject(document.styles) ? document.styles : null;
    if (Array.isArray(document.layers) && styles) {
      document.layers.forEach((layer, index) => {
        if (!isObject(layer) || typeof layer.id !== "string") return;
        if (isObject(layer.style)) return;
        const mapped = styles[layer.id];
        if (!isObject(mapped)) return;
        layer.style = { ...mapped };
        report({
          code: "style-recovered",
          path: `$.layers[${index}].style`,
          message: `Layer "${layer.id}" had no inline style; copied it from the 0.1.0 "styles" map.`,
        });
      });
    }
    document.version = this.to;
    report({
      code: "version-upgraded",
      path: "$.version",
      message: `Upgraded project format ${this.from} → ${this.to}.`,
    });
    return true;
  },
};

/** Steps in order; each `to` is the next step's `from`. */
export const PROJECT_MIGRATION_STEPS: readonly ProjectMigrationStep[] = [STEP_0_1_TO_0_2];

/**
 * Run the chain on a parsed JSON value. The value is mutated when a step
 * applies; a non-object or a newer-than-supported file comes back untouched.
 */
export function migrateProjectDocument(raw: unknown): ProjectMigrationResult {
  const diagnostics: ProjectMigrationDiagnostic[] = [];
  const applied: string[] = [];
  const report = (d: ProjectMigrationDiagnostic) => diagnostics.push(d);
  if (!isObject(raw)) {
    return {
      document: raw,
      changed: false,
      applied,
      diagnostics,
      fromVersion: null,
      toVersion: null,
      newerThanSupported: false,
    };
  }
  const document = raw;
  const originalVersion = typeof document.version === "string" ? document.version : null;
  let changed = false;

  if (originalVersion === null || !originalVersion.trim()) {
    document.version = ASSUMED_LEGACY_VERSION;
    changed = true;
    report({
      code: "version-assumed",
      path: "$.version",
      message: `The project has no format version; assuming ${ASSUMED_LEGACY_VERSION}.`,
    });
  }

  const supported = parseDottedVersion(SUPPORTED_PROJECT_VERSION)!;
  const current = parseDottedVersion(document.version);
  let newerThanSupported = false;
  if (!current) {
    report({
      code: "unknown-version",
      path: "$.version",
      message: `Unrecognized project format version "${String(document.version)}"; opened as is.`,
    });
  } else if (compareDottedVersions(current, supported) > 0) {
    newerThanSupported = true;
    report({
      code: "newer-version",
      path: "$.version",
      message: `The project was written by a newer format (${String(document.version)}) than this build supports (${SUPPORTED_PROJECT_VERSION}); settings this build does not know may be lost on save.`,
    });
  } else {
    // Walk the chain from wherever the file is.
    for (const step of PROJECT_MIGRATION_STEPS) {
      if (document.version !== step.from) continue;
      if (step.apply(document, report)) {
        changed = true;
        applied.push(step.id);
      }
    }
  }

  return {
    document,
    changed,
    applied,
    diagnostics,
    fromVersion: originalVersion,
    toVersion: typeof document.version === "string" ? document.version : null,
    newerThanSupported,
  };
}

export interface ProjectTextMigrationResult extends ProjectMigrationResult {
  /** The text to parse: the input when nothing changed, else the migrated document. */
  text: string;
}

/**
 * Migrate a project file's text. Invalid JSON comes back untouched so the
 * parser reports it the way it always has.
 */
export function migrateProjectText(text: string): ProjectTextMigrationResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      text,
      document: undefined,
      changed: false,
      applied: [],
      diagnostics: [],
      fromVersion: null,
      toVersion: null,
      newerThanSupported: false,
    };
  }
  const result = migrateProjectDocument(raw);
  return {
    ...result,
    text: result.changed ? JSON.stringify(result.document, null, 2) : text,
  };
}
