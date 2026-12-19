import {
  passesFuzzyPrefilter,
  prepareFuzzyQuery,
  scorePreparedFuzzyText,
  type PreparedFuzzyQuery,
} from "@geolibre/core";
import { attributeValuesMatchQuery } from "./attribute-columns";

/**
 * Minimum fuzzy score for Attribute Table filtering. Kept stricter than
 * `feature-search.ts`'s `FUZZY_MIN_SCORE` (76) because the table is a boolean
 * row filter across the whole dataset rather than a ranked top-N suggestion list.
 */
export const ATTRIBUTE_FUZZY_MIN_SCORE = 82;

/** Minimum normalized query length required before fuzzy fallback activates. */
export const ATTRIBUTE_FUZZY_MIN_QUERY_LENGTH = 3;

/**
 * Per-pass time budget (ms) for fuzzy fallback across large attribute tables.
 * Exact/substring checks always scan 100% of rows; only the fuzzy fallback
 * yields when a large table exhausts this budget so typing stays responsive.
 */
export const ATTRIBUTE_FUZZY_BUDGET_MS = 40;

/** Precomputed Attribute Table quick-filter state reused across all rows in a pass. */
export interface PreparedAttributeFilter {
  readonly filterLower: string;
  readonly preparedFuzzy: PreparedFuzzyQuery | null;
}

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
 * Prepare a raw Attribute Table quick-filter string once before scanning rows
 * so normalization, tokenization, and digit extraction are not repeated per row.
 */
export function prepareAttributeFilter(rawFilter: string): PreparedAttributeFilter {
  const filterLower = rawFilter.toLowerCase();
  if (!filterLower) {
    return { filterLower: "", preparedFuzzy: null };
  }
  const prepared = prepareFuzzyQuery(rawFilter);
  const preparedFuzzy =
    prepared.normalized.length >= ATTRIBUTE_FUZZY_MIN_QUERY_LENGTH ? prepared : null;
  return { filterLower, preparedFuzzy };
}

/**
 * Fuzzy-only fallback predicate for Attribute Table rows whose fast substring
 * check (`featureId` / `attributeValuesMatchQuery`) already missed.
 *
 * Uses the shared `@geolibre/core` pre-filter and prepared query scoring, and
 * never allocates per-row value arrays or touches property names/keys (`BigInt`-safe).
 */
export function matchesAttributeFuzzyFallback(
  featureId: string,
  properties: Record<string, unknown>,
  filter: string | PreparedFuzzyQuery,
): boolean {
  const prepared = typeof filter === "string" ? prepareFuzzyQuery(filter) : filter;
  if (prepared.normalized.length < ATTRIBUTE_FUZZY_MIN_QUERY_LENGTH) return false;

  if (
    passesFuzzyPrefilter(featureId, prepared) &&
    scorePreparedFuzzyText(prepared, featureId).score >= ATTRIBUTE_FUZZY_MIN_SCORE
  ) {
    return true;
  }

  for (const raw of Object.values(properties)) {
    const candidate = toSearchableAttributeValue(raw);
    if (!candidate || !passesFuzzyPrefilter(candidate, prepared)) continue;
    if (scorePreparedFuzzyText(prepared, candidate).score >= ATTRIBUTE_FUZZY_MIN_SCORE) {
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
 * fast case-insensitive substring matches first (delegating to
 * {@link attributeValuesMatchQuery}); when those miss and `allowFuzzy` is true
 * for a query with at least 3 normalized characters, falls back to Unicode-aware
 * fuzzy matching (`score >= 82`).
 */
export function matchesAttributeQuickFilter(
  featureId: string,
  properties: Record<string, unknown>,
  filter: string | PreparedAttributeFilter,
  allowFuzzy = true,
): boolean {
  const prepared = typeof filter === "string" ? prepareAttributeFilter(filter) : filter;
  if (!prepared.filterLower) return true;
  if (featureId.toLowerCase().includes(prepared.filterLower)) return true;
  if (attributeValuesMatchQuery(properties, prepared.filterLower)) return true;
  if (!allowFuzzy || !prepared.preparedFuzzy) return false;
  return matchesAttributeFuzzyFallback(featureId, properties, prepared.preparedFuzzy);
}
