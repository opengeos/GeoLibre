import { LocalizedError, localizedMessage } from "./localized-error";

/**
 * Canonical SemVer version of the GeoLibre host plugin API.
 *
 * Versioned independently of the GeoLibre application version so external
 * plugins can declare compatibility with the plugin API contract separately
 * from `minGeoLibreVersion`.
 */
export const PLUGIN_API_VERSION = "1.0.0";

/**
 * Resolve the host's plugin API version from a {@link GeoLibreAppAPI}-like
 * object or an explicit version string, falling back to
 * {@link PLUGIN_API_VERSION}.
 */
export function resolveHostPluginApiVersion(
  source?: string | { readonly getPluginApiVersion?: () => string } | null,
): string {
  if (typeof source === "string") return source;
  return source?.getPluginApiVersion?.() ?? PLUGIN_API_VERSION;
}

/** Maximum length accepted for a declared `pluginApiVersion` range string. */
export const MAX_PLUGIN_API_VERSION_LENGTH = 128;

/** Why a plugin's declared API version failed compatibility checks. */
export type PluginApiIncompatibilityReason = "incompatible" | "invalid-declaration";

/** Result of checking a plugin's `pluginApiVersion` declaration against a host API version. */
export type PluginApiCompatibilityResult =
  | {
      readonly compatible: true;
      readonly hostApiVersion: string;
      readonly declaredApiVersion?: string;
    }
  | {
      readonly compatible: false;
      readonly reason: PluginApiIncompatibilityReason;
      readonly hostApiVersion: string;
      readonly declaredApiVersion: string;
    };

interface ParsedSemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

interface PartialSemVer {
  readonly major: number | null;
  readonly minor: number | null;
  readonly patch: number | null;
  readonly prerelease: readonly (number | string)[];
}

type ComparatorOp = "=" | ">" | ">=" | "<" | "<=";

interface PrimitiveComparator {
  readonly op: ComparatorOp;
  readonly version: ParsedSemVer;
  /** True only when the author explicitly wrote a prerelease tag on this comparator. */
  readonly explicitPrerelease: boolean;
}

const NUMERIC_PART_RE = /^(?:0|[1-9]\d*)$/;
const PRERELEASE_IDENT_RE = /^[0-9A-Za-z-]+$/;
const BUILD_IDENT_RE = /^[0-9A-Za-z-]+$/;
const WILDCARD_RE = /^[xX*]$/;
const COMPARATOR_TOKEN_RE = /^(>=|<=|>|<|=|\^|~)?(.*)$/;

function parsePrerelease(raw: string): readonly (number | string)[] | null {
  if (!raw) return null;
  const parts = raw.split(".");
  const parsed: (number | string)[] = [];
  for (const part of parts) {
    if (!part || !PRERELEASE_IDENT_RE.test(part)) return null;
    if (/^\d+$/.test(part)) {
      if (!NUMERIC_PART_RE.test(part)) return null;
      const numeric = Number(part);
      if (!Number.isSafeInteger(numeric)) return null;
      parsed.push(numeric);
    } else {
      parsed.push(part);
    }
  }
  return parsed;
}

function isValidBuildMetadata(raw: string): boolean {
  if (!raw) return false;
  return raw.split(".").every((part) => part.length > 0 && BUILD_IDENT_RE.test(part));
}

function parseStrictSemVer(raw: string): ParsedSemVer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutV = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  const plusIndex = withoutV.indexOf("+");
  const withoutBuild = plusIndex >= 0 ? withoutV.slice(0, plusIndex) : withoutV;
  if (plusIndex >= 0 && !isValidBuildMetadata(withoutV.slice(plusIndex + 1))) return null;

  const dashIndex = withoutBuild.indexOf("-");
  const core = dashIndex >= 0 ? withoutBuild.slice(0, dashIndex) : withoutBuild;
  let prerelease: readonly (number | string)[] = [];
  if (dashIndex >= 0) {
    const parsedPre = parsePrerelease(withoutBuild.slice(dashIndex + 1));
    if (!parsedPre) return null;
    prerelease = parsedPre;
  }

  const segments = core.split(".");
  if (segments.length !== 3) return null;
  const numbers: number[] = [];
  for (const segment of segments) {
    if (!NUMERIC_PART_RE.test(segment)) return null;
    const value = Number(segment);
    if (!Number.isSafeInteger(value)) return null;
    numbers.push(value);
  }
  return { major: numbers[0], minor: numbers[1], patch: numbers[2], prerelease };
}

function parsePartialSemVer(raw: string): PartialSemVer | null {
  if (!raw) return null;
  const withoutV = raw.startsWith("v") ? raw.slice(1) : raw;
  if (!withoutV) return null;
  const plusIndex = withoutV.indexOf("+");
  const withoutBuild = plusIndex >= 0 ? withoutV.slice(0, plusIndex) : withoutV;
  if (plusIndex >= 0 && !isValidBuildMetadata(withoutV.slice(plusIndex + 1))) return null;

  const dashIndex = withoutBuild.indexOf("-");
  const core = dashIndex >= 0 ? withoutBuild.slice(0, dashIndex) : withoutBuild;
  let prerelease: readonly (number | string)[] = [];
  if (dashIndex >= 0) {
    const parsedPre = parsePrerelease(withoutBuild.slice(dashIndex + 1));
    if (!parsedPre) return null;
    prerelease = parsedPre;
  }

  const segments = core.split(".");
  if (segments.length < 1 || segments.length > 3) return null;

  let seenWildcard = false;
  const values: (number | null)[] = [];
  for (const segment of segments) {
    if (WILDCARD_RE.test(segment)) {
      seenWildcard = true;
      values.push(null);
    } else if (seenWildcard || !NUMERIC_PART_RE.test(segment)) {
      return null;
    } else {
      const value = Number(segment);
      if (!Number.isSafeInteger(value)) return null;
      values.push(value);
    }
  }

  const major = values[0] ?? null;
  const minor = values[1] ?? null;
  const patch = values[2] ?? null;

  // Prerelease identifiers are only meaningful on a full major.minor.patch tuple.
  if (prerelease.length > 0 && (major === null || minor === null || patch === null)) {
    return null;
  }

  return { major, minor, patch, prerelease };
}

function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aHasPre = a.prerelease.length > 0;
  const bHasPre = b.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre) return 1;
  if (!bHasPre) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === bi) continue;
    const aIsNum = typeof ai === "number";
    const bIsNum = typeof bi === "number";
    if (aIsNum && bIsNum) return ai - bi;
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

function semver(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly (number | string)[] = [],
): ParsedSemVer {
  return { major, minor, patch, prerelease };
}

function exclusiveUpper(major: number, minor: number, patch: number): PrimitiveComparator {
  return {
    op: "<",
    version: semver(major, minor, patch, [0]),
    explicitPrerelease: false,
  };
}

function expandCaret(version: PartialSemVer): PrimitiveComparator[] {
  if (version.major === null) {
    return [{ op: ">=", version: semver(0, 0, 0), explicitPrerelease: false }];
  }
  const major = version.major;
  const minor = version.minor ?? 0;
  const patch = version.patch ?? 0;
  const lower: PrimitiveComparator = {
    op: ">=",
    version: semver(major, minor, patch, version.prerelease),
    explicitPrerelease: version.prerelease.length > 0,
  };

  if (major > 0 || version.minor === null) {
    return [lower, exclusiveUpper(major + 1, 0, 0)];
  }
  if (minor > 0 || version.patch === null) {
    return [lower, exclusiveUpper(0, minor + 1, 0)];
  }
  return [lower, exclusiveUpper(0, 0, patch + 1)];
}

function expandTilde(version: PartialSemVer): PrimitiveComparator[] {
  if (version.major === null) {
    return [{ op: ">=", version: semver(0, 0, 0), explicitPrerelease: false }];
  }
  const major = version.major;
  if (version.minor === null) {
    return [
      { op: ">=", version: semver(major, 0, 0), explicitPrerelease: false },
      exclusiveUpper(major + 1, 0, 0),
    ];
  }
  const minor = version.minor;
  const patch = version.patch ?? 0;
  return [
    {
      op: ">=",
      version: semver(major, minor, patch, version.prerelease),
      explicitPrerelease: version.prerelease.length > 0,
    },
    exclusiveUpper(major, minor + 1, 0),
  ];
}

function expandComparatorToken(token: string): PrimitiveComparator[] | null {
  const match = COMPARATOR_TOKEN_RE.exec(token);
  if (!match) return null;
  const op = match[1];
  const rawVersion = match[2];
  if (!rawVersion) return null;

  const parsed = parsePartialSemVer(rawVersion);
  if (!parsed) return null;

  if (op === "^") return expandCaret(parsed);
  if (op === "~") return expandTilde(parsed);

  if (op === undefined || op === "=") {
    if (parsed.major === null) {
      return [{ op: ">=", version: semver(0, 0, 0), explicitPrerelease: false }];
    }
    if (parsed.minor === null) {
      return [
        { op: ">=", version: semver(parsed.major, 0, 0), explicitPrerelease: false },
        exclusiveUpper(parsed.major + 1, 0, 0),
      ];
    }
    if (parsed.patch === null) {
      return [
        { op: ">=", version: semver(parsed.major, parsed.minor, 0), explicitPrerelease: false },
        exclusiveUpper(parsed.major, parsed.minor + 1, 0),
      ];
    }
    return [
      {
        op: "=",
        version: semver(parsed.major, parsed.minor, parsed.patch, parsed.prerelease),
        explicitPrerelease: parsed.prerelease.length > 0,
      },
    ];
  }

  if (parsed.major === null) {
    // Wildcards with inequality operators: `>=*` and `<=*` match everything;
    // `>*` and `<*` match nothing.
    if (op === ">=" || op === "<=") {
      return [{ op: ">=", version: semver(0, 0, 0), explicitPrerelease: false }];
    }
    return [{ op: "<", version: semver(0, 0, 0, [0]), explicitPrerelease: false }];
  }

  if (op === ">=") {
    return [
      {
        op: ">=",
        version: semver(parsed.major, parsed.minor ?? 0, parsed.patch ?? 0, parsed.prerelease),
        explicitPrerelease: parsed.prerelease.length > 0,
      },
    ];
  }

  if (op === "<") {
    if (parsed.minor === null) return [exclusiveUpper(parsed.major, 0, 0)];
    if (parsed.patch === null) return [exclusiveUpper(parsed.major, parsed.minor, 0)];
    return [
      {
        op: "<",
        version: semver(parsed.major, parsed.minor, parsed.patch, parsed.prerelease),
        explicitPrerelease: parsed.prerelease.length > 0,
      },
    ];
  }

  if (op === "<=") {
    if (parsed.minor === null) return [exclusiveUpper(parsed.major + 1, 0, 0)];
    if (parsed.patch === null) return [exclusiveUpper(parsed.major, parsed.minor + 1, 0)];
    return [
      {
        op: "<=",
        version: semver(parsed.major, parsed.minor, parsed.patch, parsed.prerelease),
        explicitPrerelease: parsed.prerelease.length > 0,
      },
    ];
  }

  // op === ">"
  if (parsed.minor === null) {
    return [{ op: ">=", version: semver(parsed.major + 1, 0, 0), explicitPrerelease: false }];
  }
  if (parsed.patch === null) {
    return [
      { op: ">=", version: semver(parsed.major, parsed.minor + 1, 0), explicitPrerelease: false },
    ];
  }
  return [
    {
      op: ">",
      version: semver(parsed.major, parsed.minor, parsed.patch, parsed.prerelease),
      explicitPrerelease: parsed.prerelease.length > 0,
    },
  ];
}

function expandHyphenRange(lowRaw: string, highRaw: string): PrimitiveComparator[] | null {
  if (/^(?:>=|<=|>|<|=|\^|~)/.test(lowRaw) || /^(?:>=|<=|>|<|=|\^|~)/.test(highRaw)) {
    return null;
  }
  const low = parsePartialSemVer(lowRaw);
  const high = parsePartialSemVer(highRaw);
  if (!low || !high) return null;

  const comparators: PrimitiveComparator[] = [];
  if (low.major === null) {
    comparators.push({ op: ">=", version: semver(0, 0, 0), explicitPrerelease: false });
  } else {
    comparators.push({
      op: ">=",
      version: semver(low.major, low.minor ?? 0, low.patch ?? 0, low.prerelease),
      explicitPrerelease: low.prerelease.length > 0,
    });
  }

  if (high.major === null) {
    // Upper bound is wildcard, so no upper cap needed.
  } else if (high.minor === null) {
    comparators.push(exclusiveUpper(high.major + 1, 0, 0));
  } else if (high.patch === null) {
    comparators.push(exclusiveUpper(high.major, high.minor + 1, 0));
  } else {
    comparators.push({
      op: "<=",
      version: semver(high.major, high.minor, high.patch, high.prerelease),
      explicitPrerelease: high.prerelease.length > 0,
    });
  }

  return comparators;
}

const STANDALONE_OPERATORS = new Set([">=", "<=", ">", "<", "=", "^", "~"]);

function tokenizeComparatorSet(branch: string): string[] | null {
  const rawTokens = branch.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return null;
  const merged: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i];
    if (STANDALONE_OPERATORS.has(token)) {
      const next = rawTokens[i + 1];
      if (!next || STANDALONE_OPERATORS.has(next) || next === "-") return null;
      merged.push(`${token}${next}`);
      i += 1;
    } else {
      merged.push(token);
    }
  }
  return merged;
}

function parseComparatorSet(branch: string): PrimitiveComparator[] | null {
  const tokens = tokenizeComparatorSet(branch);
  if (!tokens) return null;

  const comparators: PrimitiveComparator[] = [];
  for (let i = 0; i < tokens.length;) {
    if (tokens[i] === "-") return null;
    if (tokens[i + 1] === "-") {
      const high = tokens[i + 2];
      if (!high || high === "-") return null;
      const expanded = expandHyphenRange(tokens[i], high);
      if (!expanded) return null;
      comparators.push(...expanded);
      i += 3;
      continue;
    }
    const expanded = expandComparatorToken(tokens[i]);
    if (!expanded) return null;
    comparators.push(...expanded);
    i += 1;
  }

  return comparators.length > 0 ? comparators : null;
}

function parseRange(raw: string): PrimitiveComparator[][] | null {
  if (raw.length === 0 || raw.length > MAX_PLUGIN_API_VERSION_LENGTH || raw.trim() !== raw) {
    return null;
  }
  const branches = raw.split("||");
  const sets: PrimitiveComparator[][] = [];
  for (const branch of branches) {
    const trimmed = branch.trim();
    if (!trimmed) return null;
    const set = parseComparatorSet(trimmed);
    if (!set) return null;
    sets.push(set);
  }
  return sets.length > 0 ? sets : null;
}

function matchesComparator(host: ParsedSemVer, comparator: PrimitiveComparator): boolean {
  const diff = compareSemVer(host, comparator.version);
  switch (comparator.op) {
    case "=":
      return diff === 0;
    case ">":
      return diff > 0;
    case ">=":
      return diff >= 0;
    case "<":
      return diff < 0;
    case "<=":
      return diff <= 0;
  }
}

function matchesComparatorSet(host: ParsedSemVer, set: readonly PrimitiveComparator[]): boolean {
  for (const comparator of set) {
    if (!matchesComparator(host, comparator)) return false;
  }
  // SemVer prerelease rule: a host prerelease version only satisfies a
  // comparator set if at least one comparator in that set explicitly carries a
  // prerelease tag on the same [major, minor, patch] tuple.
  if (host.prerelease.length > 0) {
    const allowsPrerelease = set.some(
      (comparator) =>
        comparator.explicitPrerelease &&
        comparator.version.major === host.major &&
        comparator.version.minor === host.minor &&
        comparator.version.patch === host.patch,
    );
    if (!allowsPrerelease) return false;
  }
  return true;
}

/**
 * Type guard validating a plugin's declared `pluginApiVersion` SemVer version
 * or range (for example `"1.0.0"`, `"^1.0.0"`, `"~1.2.0"`, `">=1.0.0 <2.0.0"`,
 * `"1.x"`, `"1.0.0 - 1.5.0"`, or `"^1.0.0 || ^2.0.0"`).
 */
export function isValidPluginApiVersionRange(value: unknown): value is string {
  return typeof value === "string" && parseRange(value) !== null;
}

/**
 * Test whether a host plugin API version satisfies a plugin's declared
 * `pluginApiVersion` version or SemVer range.
 *
 * Omitting `declaredRange` (`undefined`) returns `true` for backwards
 * compatibility with plugins written before API version declarations existed.
 */
export function satisfiesPluginApiVersion(hostApiVersion: string, declaredRange?: string): boolean {
  if (declaredRange === undefined) return true;
  const host = parseStrictSemVer(hostApiVersion);
  if (!host) return false;
  const sets = parseRange(declaredRange.trim());
  if (!sets) return false;
  return sets.some((set) => matchesComparatorSet(host, set));
}

/**
 * Check whether a plugin (or manifest / registry entry) is compatible with the
 * host's plugin API version.
 */
export function checkPluginApiCompatibility(
  plugin: { readonly pluginApiVersion?: string } | null | undefined,
  hostApiVersion: string = PLUGIN_API_VERSION,
): PluginApiCompatibilityResult {
  const declaredApiVersion = plugin?.pluginApiVersion;
  if (declaredApiVersion === undefined) {
    return { compatible: true, hostApiVersion };
  }
  if (!isValidPluginApiVersionRange(declaredApiVersion)) {
    return {
      compatible: false,
      reason: "invalid-declaration",
      hostApiVersion,
      declaredApiVersion,
    };
  }
  if (!satisfiesPluginApiVersion(hostApiVersion, declaredApiVersion)) {
    return {
      compatible: false,
      reason: "incompatible",
      hostApiVersion,
      declaredApiVersion,
    };
  }
  return {
    compatible: true,
    hostApiVersion,
    declaredApiVersion,
  };
}

const API_INCOMPATIBLE_KEY = "managePlugins.apiIncompatible";
const API_INCOMPATIBLE_TEMPLATE =
  'Plugin "{{name}}" requires plugin API {{required}}, but this GeoLibre host provides plugin API {{host}}.';
const API_VERSION_INVALID_KEY = "managePlugins.apiVersionInvalid";
const API_VERSION_INVALID_TEMPLATE =
  'Plugin "{{name}}" declares an invalid plugin API version "{{required}}" (host provides plugin API {{host}}).';

/**
 * Format a localized explanation of why a plugin's declared `pluginApiVersion`
 * is incompatible with the host plugin API, naming the plugin and both versions.
 */
export function formatPluginApiIncompatibility(
  pluginName: string,
  declaredApiVersion: string,
  hostApiVersion: string = PLUGIN_API_VERSION,
  reason: PluginApiIncompatibilityReason = "incompatible",
): string {
  const key = reason === "invalid-declaration" ? API_VERSION_INVALID_KEY : API_INCOMPATIBLE_KEY;
  const template =
    reason === "invalid-declaration" ? API_VERSION_INVALID_TEMPLATE : API_INCOMPATIBLE_TEMPLATE;
  return localizedMessage(key, template, {
    name: pluginName,
    required: declaredApiVersion,
    host: hostApiVersion,
  });
}

/**
 * Error raised when a plugin declares a `pluginApiVersion` that is incompatible
 * with (or invalid for) the host's plugin API version.
 */
export class PluginApiIncompatibleError extends LocalizedError {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly declaredApiVersion: string;
  readonly hostApiVersion: string;
  readonly reason: PluginApiIncompatibilityReason;

  constructor(details: {
    pluginId: string;
    pluginName: string;
    declaredApiVersion: string;
    hostApiVersion: string;
    reason?: PluginApiIncompatibilityReason;
  }) {
    const reason = details.reason ?? "incompatible";
    const key = reason === "invalid-declaration" ? API_VERSION_INVALID_KEY : API_INCOMPATIBLE_KEY;
    const template =
      reason === "invalid-declaration" ? API_VERSION_INVALID_TEMPLATE : API_INCOMPATIBLE_TEMPLATE;
    super(key, template, {
      name: details.pluginName,
      required: details.declaredApiVersion,
      host: details.hostApiVersion,
    });
    this.name = "PluginApiIncompatibleError";
    this.pluginId = details.pluginId;
    this.pluginName = details.pluginName;
    this.declaredApiVersion = details.declaredApiVersion;
    this.hostApiVersion = details.hostApiVersion;
    this.reason = reason;
  }
}

/**
 * Throw a {@link PluginApiIncompatibleError} when a plugin (or manifest) is not
 * compatible with `hostApiVersion`.
 */
export function assertPluginApiCompatible(
  plugin: {
    readonly id: string;
    readonly name: string;
    readonly pluginApiVersion?: string;
  },
  hostApiVersion: string = PLUGIN_API_VERSION,
): void {
  const result = checkPluginApiCompatibility(plugin, hostApiVersion);
  if (!result.compatible) {
    throw new PluginApiIncompatibleError({
      pluginId: plugin.id,
      pluginName: plugin.name,
      declaredApiVersion: result.declaredApiVersion,
      hostApiVersion: result.hostApiVersion,
      reason: result.reason,
    });
  }
}
