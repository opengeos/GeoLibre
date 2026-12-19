/**
 * Fast, dependency-free Unicode text normalization, banded Damerau-Levenshtein
 * edit distance, and optional geospatial proximity fuzzy ranking.
 *
 * Designed to stay well within tight UI budgets (e.g. 40ms/layer scans across
 * 50k features) by keeping string passes allocation-light and using a banded
 * DP buffer with early exit.
 */

export type FuzzyMatchKind = "exact" | "prefix" | "contains" | "fuzzy" | "none";

export interface FuzzyScoreResult {
  score: number;
  kind: FuzzyMatchKind;
}

export interface SpatialFuzzyOptions {
  /** Reference center as `[lon, lat]` for radial proximity bias. */
  biasCenter?: [number, number] | null;
  /** Candidate center as `[lon, lat]`. */
  candidateCenter?: [number, number] | null;
  /** Weight in `[0, 1]` applied to proximity vs text score (default `0.15`). */
  spatialWeight?: number;
  /** Distance in km at which spatial proximity decays to 50% (default `100`). */
  scaleKm?: number;
}

export interface SpatialFuzzyScoreResult extends FuzzyScoreResult {
  textScore: number;
  spatialScore: number;
  distanceKm: number | null;
}

export interface RankFuzzyOptions<T> {
  limit?: number;
  minScore?: number;
  /** Reference center as `[lon, lat]`. */
  biasCenter?: [number, number] | null;
  /** Extract candidate center as `[lon, lat]`. */
  getCenter?: (item: T) => [number, number] | null | undefined;
  spatialWeight?: number;
  scaleKm?: number;
}

export interface RankedFuzzyItem<T> {
  item: T;
  score: number;
  kind: FuzzyMatchKind;
  matchedText: string;
  distanceKm: number | null;
}

// Strip only Latin/Greek/Cyrillic combining diacritics (U+0300..U+036F) so
// accents fold ("São Paulo" -> "sao paulo") while Indic/Thai vowel signs and
// Japanese dakuten (recomposed via NFC) remain distinct.
const COMBINING_DIACRITICS_RE = /[\u0300-\u036f]+/g;
const APOSTROPHE_RE = /['’\u2018\u2019]/g;
const NON_ALNUM_UNICODE_RE = /[^\p{L}\p{M}\p{N}]+/gu;
const NUMERIC_TOKEN_RE = /\d+/g;
const MAX_FUZZY_EDIT_CODEPOINTS = 64;

// Unicode decimal digit block zeros (ASCII, Arabic-Indic, Extended Arabic-Indic,
// NKo, Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada,
// Malayalam, Sinhala, Thai, Lao, Tibetan, Myanmar, Khmer, Mongolian, Fullwidth).
const UNICODE_DIGIT_ZEROS = [
  0x0660, 0x06f0, 0x07c0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66,
  0x0de6, 0x0e50, 0x0ed0, 0x0f20, 0x1040, 0x1090, 0x17e0, 0x1810, 0xff10,
] as const;

function foldUnicodeDecimalDigits(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let mapped = false;
    if (code >= 0x0660) {
      for (let z = 0; z < UNICODE_DIGIT_ZEROS.length; z += 1) {
        const zero = UNICODE_DIGIT_ZEROS[z];
        if (code >= zero && code <= zero + 9) {
          out += String(code - zero);
          mapped = true;
          break;
        }
      }
    }
    if (!mapped) out += text[i];
  }
  return out;
}

/**
 * Normalize text for global Unicode-aware search matching: NFKD decomposition,
 * strip combining diacritics (`U+0300..U+036F`), NFC recomposition (preserving
 * Indic/Thai vowel signs and Japanese dakuten), lowercase, drop apostrophes,
 * and collapse non-alphanumeric separators to single spaces.
 *
 * Strictly idempotent: `normalizeSearchText(normalizeSearchText(x)) === normalizeSearchText(x)`.
 */
export function normalizeSearchText(text: string): string {
  if (typeof text !== "string" || !text) return "";
  return text
    .normalize("NFKD")
    .replace(COMBINING_DIACRITICS_RE, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(APOSTROPHE_RE, "")
    .replace(NON_ALNUM_UNICODE_RE, " ")
    .trim();
}

function extractNumericTokens(normalized: string): string[] {
  const folded = foldUnicodeDecimalDigits(normalized);
  const matches = folded.match(NUMERIC_TOKEN_RE);
  if (!matches) return [];
  return matches.map((m) => m.replace(/^0+(?=\d)/, ""));
}

/**
 * Check whether numeric tokens in `normQ` conflict with `normC`.
 * Returns `false` when the query specifies a number (`"Ward 1"`) that is absent
 * or contradicted by the candidate (`"Ward 2"`).
 */
function passesNumericGuard(normQ: string, normC: string): boolean {
  const qNums = extractNumericTokens(normQ);
  if (qNums.length === 0) return true;
  const cNums = extractNumericTokens(normC);
  if (cNums.length === 0) return false;

  // Pure numeric prefix lookup (e.g. "2746" matching "2746000").
  if (qNums.length === 1 && normQ === qNums[0]) {
    const qVal = qNums[0];
    return cNums.some((n) => n === qVal || n.startsWith(qVal));
  }

  for (let i = 0; i < qNums.length; i += 1) {
    if (!cNums.includes(qNums[i])) return false;
  }
  return true;
}

// Reusable 3-row Int32Array buffer for synchronous banded Damerau-Levenshtein.
let dlBuffer = new Int32Array(256 * 3);

function ensureDlBuffer(rowLen: number): Int32Array {
  const needed = rowLen * 3;
  if (dlBuffer.length < needed) {
    dlBuffer = new Int32Array(Math.max(needed, dlBuffer.length * 2));
  }
  return dlBuffer;
}

function toCodePoints(str: string): number[] {
  const out: number[] = [];
  for (const ch of str) {
    out.push(ch.codePointAt(0) ?? 0);
  }
  return out;
}

/**
 * Restricted Damerau-Levenshtein (Optimal String Alignment) distance over
 * Unicode code points with optional `maxDist` banded early-exit. When `maxDist`
 * is exceeded, returns a value strictly greater than `maxDist` (`maxDist + 1`).
 */
export function damerauLevenshtein(a: string, b: string, maxDist?: number): number {
  if (a === b) return 0;
  const aCodes = toCodePoints(a);
  const bCodes = toCodePoints(b);
  const m = aCodes.length;
  const n = bCodes.length;
  if (maxDist !== undefined && maxDist < 0) return 1;
  if (m === 0) return maxDist !== undefined && n > maxDist ? maxDist + 1 : n;
  if (n === 0) return maxDist !== undefined && m > maxDist ? maxDist + 1 : m;
  if (maxDist !== undefined && Math.abs(m - n) > maxDist) return maxDist + 1;

  const limit = maxDist !== undefined ? maxDist : Math.max(m, n);
  const inf = limit + 1;
  const stride = n + 1;
  const buf = ensureDlBuffer(stride);

  let offPrevPrev = 0;
  let offPrev = stride;
  let offCurr = stride * 2;

  const initLimit = Math.min(n, limit + 1);
  for (let j = 0; j <= initLimit; j += 1) {
    buf[offPrev + j] = j <= limit ? j : inf;
  }

  for (let i = 1; i <= m; i += 1) {
    const jStart = Math.max(1, i - limit);
    const jEnd = Math.min(n, i + limit);

    buf[offCurr + jStart - 1] = jStart === 1 ? i : inf;
    if (jEnd + 1 <= n) {
      buf[offCurr + jEnd + 1] = inf;
    }

    let rowMin = jStart === 1 ? i : inf;
    const ai = aCodes[i - 1];
    const aiPrev = i > 1 ? aCodes[i - 2] : 0;

    for (let j = jStart; j <= jEnd; j += 1) {
      const bj = bCodes[j - 1];
      const cost = ai === bj ? 0 : 1;

      const del = buf[offPrev + j] + 1;
      const ins = buf[offCurr + j - 1] + 1;
      const sub = buf[offPrev + j - 1] + cost;
      let best = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;

      if (i > 1 && j > 1 && ai === bCodes[j - 2] && aiPrev === bj) {
        const trans = buf[offPrevPrev + j - 2] + 1;
        if (trans < best) best = trans;
      }

      buf[offCurr + j] = best;
      if (best < rowMin) rowMin = best;
    }

    if (maxDist !== undefined && rowMin > maxDist) {
      return maxDist + 1;
    }

    const tmp = offPrevPrev;
    offPrevPrev = offPrev;
    offPrev = offCurr;
    offCurr = tmp;
  }

  const result = buf[offPrev + n];
  return maxDist !== undefined && result > maxDist ? maxDist + 1 : result;
}

function scorePairEdit(a: string, b: string, penalty = 0): FuzzyScoreResult {
  const lenA = toCodePoints(a).length;
  const lenB = toCodePoints(b).length;
  const maxLen = Math.max(lenA, lenB);
  if (maxLen < 3 || maxLen > MAX_FUZZY_EDIT_CODEPOINTS) return { score: 0, kind: "none" };
  const maxDist = Math.max(1, Math.floor(maxLen * 0.38));
  if (Math.abs(lenA - lenB) > maxDist) return { score: 0, kind: "none" };
  const dist = damerauLevenshtein(a, b, maxDist);
  if (dist > maxDist) return { score: 0, kind: "none" };
  const score = Math.round((1 - dist / (maxLen + 1)) * 100) - penalty;
  return score >= 55 ? { score, kind: "fuzzy" } : { score: 0, kind: "none" };
}

function pickBetter(a: FuzzyScoreResult, b: FuzzyScoreResult): FuzzyScoreResult {
  return b.score > a.score ? b : a;
}

/**
 * Score `query` against `candidate` on a `[0, 100]` scale with match kind
 * `"exact" | "prefix" | "contains" | "fuzzy" | "none"`.
 */
export function scoreFuzzyText(query: string, candidate: string): FuzzyScoreResult {
  const normQ = normalizeSearchText(query);
  const normC = normalizeSearchText(candidate);
  if (!normQ || !normC) return { score: 0, kind: "none" };
  if (!passesNumericGuard(normQ, normC)) return { score: 0, kind: "none" };

  if (normQ === normC) return { score: 100, kind: "exact" };

  const lenRatio = Math.min(1, normQ.length / normC.length);
  if (normC.startsWith(normQ)) {
    return { score: Math.round(93 + 4 * lenRatio), kind: "prefix" };
  }

  const cWords = normC.split(" ").filter(Boolean);
  for (let i = 1; i < cWords.length; i += 1) {
    if (cWords[i].startsWith(normQ)) {
      return {
        score: Math.round(90 + 4 * (normQ.length / cWords[i].length)),
        kind: "prefix",
      };
    }
  }

  if (normC.includes(normQ)) {
    return { score: Math.round(86 + 5 * lenRatio), kind: "contains" };
  }

  let best = scorePairEdit(normQ, normC);

  // Multi-word candidate sliding window matching (e.g. "Missisippi" vs "Mississippi River Basin").
  const qWords = normQ.split(" ").filter(Boolean);
  if (qWords.length > 0 && cWords.length > qWords.length) {
    const winLen = qWords.length;
    for (let i = 0; i <= cWords.length - winLen; i += 1) {
      const sliceNorm = winLen === 1 ? cWords[i] : cWords.slice(i, i + winLen).join(" ");
      if (!sliceNorm || !passesNumericGuard(normQ, sliceNorm)) continue;
      best = pickBetter(best, scorePairEdit(normQ, sliceNorm, 2));
    }
  }

  return best;
}

const EARTH_RADIUS_KM = 6371.0088;

/** Great-circle Haversine distance in kilometers between two WGS84 points. */
export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const rLat1 = lat1 * toRad;
  const rLat2 = lat2 * toRad;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const a = sinDLat * sinDLat + Math.cos(rLat1) * Math.cos(rLat2) * sinDLon * sinDLon;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

function isValidCenter(center: [number, number] | null | undefined): center is [number, number] {
  return (
    Array.isArray(center) &&
    center.length >= 2 &&
    Number.isFinite(center[0]) &&
    Number.isFinite(center[1])
  );
}

/**
 * Combine text similarity with optional radial proximity to `biasCenter` (`[lon, lat]`).
 */
export function scoreSpatialFuzzy(
  query: string,
  candidate: string,
  options: SpatialFuzzyOptions = {},
): SpatialFuzzyScoreResult {
  const text = scoreFuzzyText(query, candidate);
  if (text.kind === "none" || text.score <= 0) {
    return {
      score: 0,
      kind: "none",
      textScore: 0,
      spatialScore: 0,
      distanceKm: null,
    };
  }

  if (!isValidCenter(options.biasCenter) || !isValidCenter(options.candidateCenter)) {
    return {
      score: text.score,
      kind: text.kind,
      textScore: text.score,
      spatialScore: 0,
      distanceKm: null,
    };
  }

  const distanceKm = haversineKm(
    options.biasCenter[1],
    options.biasCenter[0],
    options.candidateCenter[1],
    options.candidateCenter[0],
  );
  const scaleKm = options.scaleKm && options.scaleKm > 0 ? options.scaleKm : 100;
  const spatialWeight = Math.min(1, Math.max(0, options.spatialWeight ?? 0.15));
  const spatialScore = 100 / (1 + distanceKm / scaleKm);
  const combined = (1 - spatialWeight) * text.score + spatialWeight * spatialScore;

  return {
    score: Math.round(combined * 100) / 100,
    kind: text.kind,
    textScore: text.score,
    spatialScore,
    distanceKm,
  };
}

/**
 * Rank items by fuzzy text similarity (with optional spatial proximity bias).
 * When `getText` returns an array of fields, the primary field (index 0) takes
 * tie-break precedence over secondary fields (description, field names).
 */
export function rankFuzzyItems<T>(
  query: string,
  items: readonly T[],
  getText: (item: T) => string | string[],
  options: RankFuzzyOptions<T> = {},
): RankedFuzzyItem<T>[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const limit = options.limit ?? 10;
  const minScore = options.minScore ?? 60;
  const hasBias = isValidCenter(options.biasCenter) && typeof options.getCenter === "function";

  const scored: Array<RankedFuzzyItem<T> & { fieldIndex: number; textScore: number }> = [];

  for (const item of items) {
    const raw = getText(item);
    const texts = Array.isArray(raw) ? raw : [raw];
    let bestText: FuzzyScoreResult = { score: 0, kind: "none" };
    let bestFieldIndex = 0;
    let bestMatchedText = "";

    for (let i = 0; i < texts.length; i += 1) {
      const candidate = texts[i];
      if (!candidate) continue;
      const res = scoreFuzzyText(trimmed, candidate);
      if (res.score > bestText.score) {
        bestText = res;
        bestFieldIndex = i;
        bestMatchedText = candidate;
      }
    }

    if (bestText.kind === "none" || bestText.score < minScore) continue;

    let finalScore = bestText.score;
    let distanceKm: number | null = null;
    if (hasBias) {
      const center = options.getCenter!(item);
      if (isValidCenter(center)) {
        const spatial = scoreSpatialFuzzy(trimmed, bestMatchedText, {
          biasCenter: options.biasCenter,
          candidateCenter: center,
          spatialWeight: options.spatialWeight,
          scaleKm: options.scaleKm,
        });
        finalScore = spatial.score;
        distanceKm = spatial.distanceKm;
      }
    }

    scored.push({
      item,
      score: finalScore,
      kind: bestText.kind,
      matchedText: bestMatchedText,
      distanceKm,
      fieldIndex: bestFieldIndex,
      textScore: bestText.score,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.fieldIndex - b.fieldIndex ||
      b.textScore - a.textScore ||
      (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity) ||
      a.matchedText.length - b.matchedText.length,
  );

  return scored.slice(0, limit).map(({ item, score, kind, matchedText, distanceKm }) => ({
    item,
    score,
    kind,
    matchedText,
    distanceKm,
  }));
}
