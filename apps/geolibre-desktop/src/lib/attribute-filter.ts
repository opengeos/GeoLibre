import { scoreFuzzyText } from "@geolibre/core";

export const ATTRIBUTE_FUZZY_MIN_SCORE = 82;

/**
 * Quick-filter predicate for the Attribute Table search input.
 * Checks fast strict substring matches against `featureId` and serialized
 * properties first; when those miss and the query has at least 3 characters,
 * falls back to Indic-phonetic / fuzzy token matching (`score >= 82`).
 */
export function matchesAttributeQuickFilter(
  featureId: string,
  properties: Record<string, unknown>,
  rawFilter: string,
): boolean {
  const filterLower = rawFilter.toLowerCase();
  if (!filterLower) return true;
  if (featureId.toLowerCase().includes(filterLower)) return true;
  const propsJson = JSON.stringify(properties).toLowerCase();
  if (propsJson.includes(filterLower)) return true;

  const filterTrimmed = rawFilter.trim();
  if (filterTrimmed.length < 3) return false;

  if (scoreFuzzyText(filterTrimmed, featureId).score >= ATTRIBUTE_FUZZY_MIN_SCORE) {
    return true;
  }

  for (const raw of Object.values(properties)) {
    let candidate: string | null = null;
    if (typeof raw === "string") {
      if (raw.slice(0, 5).toLowerCase() === "data:") continue;
      candidate = raw;
    } else if (typeof raw === "number") {
      if (Number.isFinite(raw)) candidate = String(raw);
    } else if (typeof raw === "boolean" || typeof raw === "bigint") {
      candidate = String(raw);
    }
    if (!candidate) continue;
    if (scoreFuzzyText(filterTrimmed, candidate).score >= ATTRIBUTE_FUZZY_MIN_SCORE) {
      return true;
    }
  }

  return false;
}
