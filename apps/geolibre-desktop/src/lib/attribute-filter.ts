import { normalizeSearchText, scoreFuzzyText } from "@geolibre/core";

export const ATTRIBUTE_FUZZY_MIN_SCORE = 82;

const TOKEN_BOUNDARY_RE = /[^\p{L}\p{M}\p{N}]/u;

function toSearchableAttributeValue(raw: unknown): string | null {
  if (typeof raw === "string") {
    if (raw.slice(0, 5).toLowerCase() === "data:") return null;
    return raw;
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? String(raw) : null;
  }
  if (typeof raw === "boolean" || typeof raw === "bigint") {
    return String(raw);
  }
  return null;
}

function passesAttributeFuzzyPrefilter(text: string, queryLength: number): boolean {
  if (text.length === 0 || text.length > Math.max(160, queryLength * 8)) return false;
  if (!TOKEN_BOUNDARY_RE.test(text)) {
    const maxLenDiff = Math.max(3, Math.ceil(queryLength * 0.45));
    if (Math.abs(text.length - queryLength) > maxLenDiff) return false;
  }
  return true;
}

/**
 * Fuzzy-only fallback predicate for Attribute Table rows whose fast substring
 * check (`featureId` / `attributeValuesMatchQuery`) already missed.
 *
 * Applies a cheap length/token-boundary pre-filter and never allocates per-row
 * value arrays or touches property names/keys (`BigInt`-safe).
 */
export function matchesAttributeFuzzyFallback(
  featureId: string,
  properties: Record<string, unknown>,
  rawFilter: string,
): boolean {
  const normFilter = normalizeSearchText(rawFilter);
  if (normFilter.length < 3) return false;

  if (
    passesAttributeFuzzyPrefilter(featureId, normFilter.length) &&
    scoreFuzzyText(normFilter, featureId).score >= ATTRIBUTE_FUZZY_MIN_SCORE
  ) {
    return true;
  }

  for (const raw of Object.values(properties)) {
    const candidate = toSearchableAttributeValue(raw);
    if (!candidate || !passesAttributeFuzzyPrefilter(candidate, normFilter.length)) continue;
    if (scoreFuzzyText(normFilter, candidate).score >= ATTRIBUTE_FUZZY_MIN_SCORE) {
      return true;
    }
  }

  return false;
}

/**
 * Quick-filter predicate for the Attribute Table search input.
 *
 * Matches strictly against `featureId` and property *values* (never property
 * names/keys) without `JSON.stringify`, so `BigInt` values never throw. Checks
 * fast case-insensitive substring matches first; when those miss and the
 * normalized query has at least 3 characters, falls back to Unicode-aware fuzzy
 * matching (`score >= 82`).
 */
export function matchesAttributeQuickFilter(
  featureId: string,
  properties: Record<string, unknown>,
  rawFilter: string,
): boolean {
  const filterLower = rawFilter.toLowerCase();
  if (!filterLower) return true;
  if (featureId.toLowerCase().includes(filterLower)) return true;

  for (const raw of Object.values(properties)) {
    const candidate = toSearchableAttributeValue(raw);
    if (candidate && candidate.toLowerCase().includes(filterLower)) return true;
  }

  return matchesAttributeFuzzyFallback(featureId, properties, rawFilter);
}
