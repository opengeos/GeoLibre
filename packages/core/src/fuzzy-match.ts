import { transliterateIndic } from "./indic-input";
/**
 * Fast, dependency-free toponym normalization, Indic phonetic folding, banded
 * Damerau-Levenshtein edit distance, and geospatial proximity fuzzy ranking.
 *
 * Designed to stay well within tight UI budgets (e.g. 40ms/layer scans across
 * 50k features) by keeping string passes allocation-light and using a banded
 * DP buffer with early exit.
 */

export type FuzzyMatchKind = "exact" | "prefix" | "contains" | "phonetic" | "fuzzy" | "none";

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

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const APOSTROPHE_RE = /['’]/g;
const NON_ALNUM_RE = /[^a-z0-9]+/g;
const NUMERIC_TOKEN_RE = /\d+/g;

/**
 * Normalize a toponym or label for matching: NFKD decomposition, strip diacritics,
 * lowercase, drop apostrophes, and collapse non-alphanumeric separators to single spaces.
 */
const states: Record<string, string> = {
  mh: "maharashtra",
  rj: "rajasthan",
  raj: "rajasthan",
  jh: "jharkhand",
  wb: "west bengal",
  ka: "karnataka",
  up: "uttar pradesh",
  mp: "madhya pradesh",
  ap: "andhra pradesh",
  tg: "telangana",
  ts: "telangana",
  od: "odisha",
  or: "odisha",
  cg: "chhattisgarh",
  uk: "uttarakhand",
  as: "assam",
  jk: "jammu kashmir",
  gj: "gujarat",
  br: "bihar",
  tn: "tamil nadu",
  kl: "kerala",
  pb: "punjab",
  hr: "haryana",
  hp: "himachal pradesh",
  dl: "delhi",
  ga: "goa",
  ar: "arunachal pradesh",
  ml: "meghalaya",
  mn: "manipur",
  mz: "mizoram",
  nl: "nagaland",
  sk: "sikkim",
  tr: "tripura",
  la: "ladakh",
  py: "puducherry",
  ch: "chandigarh",
};
const aliases: Record<string, string> = {
  bombay: "mumbai",
  calcutta: "kolkata",
  madras: "chennai",
  bangalore: "bengaluru",
  mysore: "mysuru",
  gurgaon: "gurugram",
  allahabad: "prayagraj",
  banaras: "varanasi",
  benares: "varanasi",
  poona: "pune",
  baroda: "vadodara",
  cochin: "kochi",
  trivandrum: "thiruvananthapuram",
  orissa: "odisha",
  vizag: "visakhapatnam",
  nasik: "nashik",
  pondicherry: "puducherry",
  dilli: "delhi",
  ahmadanagar: "ahmednagar",
  ahamadanagar: "ahmednagar",
  amadavad: "ahmedabad",
  darjiling: "darjeeling",
  dumaka: "dumka",
  masaliya: "masalia",
};
const ordinals = "i ii iii iv v vi vii viii ix x xi xii xiii xiv xv xvi xvii xviii xix xx".split(
  " ",
);
export function normalizeToponym(text: string): string {
  if (typeof text !== "string" || !text) return "";
  const normalized = transliterateIndic(text)
    .normalize("NFKD")
    .replace(COMBINING_MARKS_RE, "")
    .toLowerCase()
    .replace(APOSTROPHE_RE, "")
    .replace(/\bp\s*\.\s*([os])\b/g, "p$1")
    .replace(/\bj\s*&\s*k\b/g, "jk")
    .replace(/\bjammu\s+and\s+kashmir\b/g, "jammu kashmir")
    .replace(/\b([1-9]\d\d)[ -](\d{3})\b/g, "$1$2")
    .replace(NON_ALNUM_RE, " ")
    .trim();
  const words = normalized.split(" ");
  const filtered = words.filter(
    (word) =>
      !/^(vill|village|vpo|po|ps|at|teh|tehsil|tal|taluka|prakhand|mandal|dist|distt|district|zila|pin|pincode)$/.test(
        word,
      ),
  );
  return (filtered.length ? filtered : words)
    .map((word, i, all) => {
      const ordinal = ordinals.indexOf(word);
      if (ordinal >= 0 && i > 0) return String(ordinal + 1);
      if ((i === all.length - 1 || /^\d{6}$/.test(all[i + 1])) && Object.hasOwn(states, word))
        return states[word];
      return Object.hasOwn(aliases, word) ? aliases[word] : word;
    })
    .join(" ");
}

function foldTokenIndic(token: string): string {
  if (!token) return "";
  // Apply toponym suffix normalizations before digraph collapse so `gadh` -> `garh`
  // before `dh` -> `d`.
  let t = token
    .replace(/gadh$/g, "garh")
    .replace(/gunj$/g, "ganj")
    .replace(/palli$/g, "halli")
    .replace(/gram$/g, "gaon")
    .replace(/p[ou]ra$/g, "pur");

  // Indic aspirated digraphs and sibilants.
  t = t
    .replace(/chh/g, "ch")
    .replace(/ph/g, "f")
    .replace(/bh/g, "b")
    .replace(/dh/g, "d")
    .replace(/gh/g, "g")
    .replace(/jh/g, "j")
    .replace(/kh/g, "k")
    .replace(/th/g, "t")
    .replace(/sh/g, "s");

  // Long-vowel and consonant transliteration equivalences.
  t = t
    .replace(/aa/g, "a")
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/w/g, "v")
    .replace(/q/g, "k")
    .replace(/z/g, "j")
    .replace(/y/g, "i");

  // Collapse repeated letters (`tt` -> `t`) while keeping digits (`1001`) intact.
  return t.replace(/([a-z])\1+/g, "$1");
}

/**
 * Normalize and apply Indic phonetic transliteration folding:
 * `chh->ch`, `ph->f`, `bh->b`, `dh->d`, `gh->g`, `jh->j`, `kh->k`, `th->t`, `sh->s`,
 * `aa->a`, `ee->i`, `oo->u`, `w->v`, `q->k`, `z->j`, `y->i`,
 * `pura->pur`, `gadh->garh`, `gunj->ganj`, `palli->halli`, `gram->gaon`,
 * plus repeated-letter collapse while preserving numeric tokens.
 */
export function foldIndicPhonetic(text: string): string {
  const norm = normalizeToponym(text);
  if (!norm) return "";
  const parts = norm.split(" ");
  for (let i = 0; i < parts.length; i += 1) {
    parts[i] = foldTokenIndic(parts[i]);
  }
  return parts.join(" ");
}

function extractNumericTokens(normalized: string): string[] {
  const matches = normalized.match(NUMERIC_TOKEN_RE);
  if (!matches) return [];
  return matches.map((m) => m.replace(/^0+(?=\d)/, ""));
}

function consonantSkeleton(folded: string): string {
  return folded.replace(/[aeiou\s0-9]/g, "");
}

/**
 * Check whether numeric/ordinal tokens in `normQ` conflict with `normC`.
 * Returns `false` when the query specifies an ordinal/number (`"Amritsar 1"`)
 * that is absent or contradicted by the candidate (`"Amritsar 2"`).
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

/**
 * Restricted Damerau-Levenshtein (Optimal String Alignment) distance with
 * optional `maxDist` banded early-exit. When `maxDist` is exceeded, returns a
 * value strictly greater than `maxDist` (`maxDist + 1`).
 */
export function damerauLevenshtein(a: string, b: string, maxDist?: number): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (maxDist !== undefined && maxDist < 0) return 1;
  if (m === 0) return maxDist !== undefined && n > maxDist ? maxDist + 1 : n;
  if (n === 0) return maxDist !== undefined && m > maxDist ? maxDist + 1 : m;
  if (maxDist !== undefined && Math.abs(m - n) > maxDist) return maxDist + 1;

  // Keep shorter string as `a` to minimize outer iterations when unbounded,
  // or keep `b` length bounded.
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
    const ai = a.charCodeAt(i - 1);
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : 0;

    for (let j = jStart; j <= jEnd; j += 1) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;

      const del = buf[offPrev + j] + 1;
      const ins = buf[offCurr + j - 1] + 1;
      const sub = buf[offPrev + j - 1] + cost;
      let best = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;

      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && aiPrev === bj) {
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

function scorePairEdit(
  a: string,
  b: string,
  kind: "fuzzy" | "phonetic",
  penalty = 0,
): FuzzyScoreResult {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 3) return { score: 0, kind: "none" };
  const maxDist = Math.max(1, Math.floor(maxLen * 0.38));
  if (Math.abs(a.length - b.length) > maxDist) return { score: 0, kind: "none" };
  const dist = damerauLevenshtein(a, b, maxDist);
  if (dist > maxDist) return { score: 0, kind: "none" };
  const base = kind === "phonetic" ? 96 : 100;
  const score = Math.round((1 - dist / (maxLen + 1)) * base) - penalty;
  return score >= 55 ? { score, kind } : { score: 0, kind: "none" };
}

function scoreConsonantSkeleton(foldQ: string, foldC: string, penalty = 0): FuzzyScoreResult {
  if (!foldQ || !foldC || foldQ[0] !== foldC[0]) return { score: 0, kind: "none" };
  const skelQ = consonantSkeleton(foldQ);
  const skelC = consonantSkeleton(foldC);
  if (skelQ.length < 3 || skelQ !== skelC) return { score: 0, kind: "none" };
  const maxLen = Math.max(foldQ.length, foldC.length);
  const maxDist = Math.max(1, Math.ceil(maxLen * 0.45));
  const dist = damerauLevenshtein(foldQ, foldC, maxDist);
  if (dist > maxDist) return { score: 0, kind: "none" };
  const score = Math.round(85 + 5 * (1 - dist / maxLen)) - penalty;
  return score >= 55 ? { score, kind: "phonetic" } : { score: 0, kind: "none" };
}

function pickBetter(a: FuzzyScoreResult, b: FuzzyScoreResult): FuzzyScoreResult {
  return b.score > a.score ? b : a;
}

/**
 * Score `query` against `candidate` on a `[0, 100]` scale with match kind
 * `"exact" | "prefix" | "contains" | "phonetic" | "fuzzy" | "none"`.
 */
export function scoreFuzzyText(query: string, candidate: string): FuzzyScoreResult {
  const normQ = normalizeToponym(query);
  const normC = normalizeToponym(candidate);
  if (!normQ || !normC) return { score: 0, kind: "none" };
  if (!passesNumericGuard(normQ, normC)) return { score: 0, kind: "none" };

  if (normQ === normC) return { score: 100, kind: "exact" };

  const lenRatio = Math.min(1, normQ.length / normC.length);
  if (normC.startsWith(normQ)) {
    return { score: Math.round(93 + 4 * lenRatio), kind: "prefix" };
  }

  const cWords = normC.split(" ");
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

  // Indic phonetic pass
  const foldQ = foldIndicPhonetic(normQ);
  const foldC = foldIndicPhonetic(normC);
  if (!foldQ || !foldC) return { score: 0, kind: "none" };

  if (foldQ === foldC) {
    return { score: 94, kind: "phonetic" };
  }
  const foldRatio = Math.min(1, foldQ.length / foldC.length);
  if (foldC.startsWith(foldQ)) {
    return { score: Math.round(88 + 3 * foldRatio), kind: "phonetic" };
  }
  if (foldC.includes(foldQ)) {
    return { score: Math.round(84 + 4 * foldRatio), kind: "phonetic" };
  }

  let best: FuzzyScoreResult = { score: 0, kind: "none" };
  best = pickBetter(best, scoreConsonantSkeleton(foldQ, foldC));
  best = pickBetter(best, scorePairEdit(normQ, normC, "fuzzy"));
  if (foldQ !== normQ || foldC !== normC) {
    best = pickBetter(best, scorePairEdit(foldQ, foldC, "phonetic"));
  }

  // Multi-word candidate window matching (e.g. "Anantapur" vs "Ananthapur District").
  const qWords = normQ.split(" ");
  if (cWords.length > qWords.length) {
    const fWords = foldC.split(" ");
    const winLen = qWords.length;
    for (let i = 0; i <= cWords.length - winLen; i += 1) {
      const sliceNorm = winLen === 1 ? cWords[i] : cWords.slice(i, i + winLen).join(" ");
      const sliceFold = winLen === 1 ? fWords[i] : fWords.slice(i, i + winLen).join(" ");
      if (sliceFold === foldQ) {
        best = pickBetter(best, { score: 91, kind: "phonetic" });
      } else {
        best = pickBetter(best, scoreConsonantSkeleton(foldQ, sliceFold, 2));
        best = pickBetter(best, scorePairEdit(normQ, sliceNorm, "fuzzy", 2));
        if (sliceFold !== sliceNorm || foldQ !== normQ) {
          best = pickBetter(best, scorePairEdit(foldQ, sliceFold, "phonetic", 2));
        }
      }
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
      // Slight preference for earlier fields (e.g. title over description) on ties.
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
