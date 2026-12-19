import { scoreFuzzyText } from "@geolibre/core";

export const ATTRIBUTE_FUZZY_MIN_SCORE = 82;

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

/**
 * Quick-filter predicate for the Attribute Table search input.
 *
 * Matches strictly against `featureId` and property *values* (never property
 * names/keys) without `JSON.stringify`, so `BigInt` values never throw. Checks
 * fast case-insensitive substring matches first; when those miss and the
 * trimmed query has at least 3 characters, falls back to Unicode-aware fuzzy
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

  const values: string[] = [];
  for (const raw of Object.values(properties)) {
    const candidate = toSearchableAttributeValue(raw);
    if (!candidate) continue;
    if (candidate.toLowerCase().includes(filterLower)) return true;
    values.push(candidate);
  }

  const filterTrimmed = rawFilter.trim();
  if (filterTrimmed.length < 3) return false;

  if (scoreFuzzyText(filterTrimmed, featureId).score >= ATTRIBUTE_FUZZY_MIN_SCORE) {
    return true;
  }

  for (const candidate of values) {
    if (scoreFuzzyText(filterTrimmed, candidate).score >= ATTRIBUTE_FUZZY_MIN_SCORE) {
      return true;
    }
  }

  return false;
}
