/**
 * Basemap label language.
 *
 * Vector basemaps label places from OpenStreetMap name fields. Most styles read
 * a fixed field (`name`, `name_en`, `name:latin`…), so Padova reads "Padua"
 * whatever the interface language is. The project setting chooses the label
 * language, and {@link localizeBasemapTextField} rewrites a symbol layer's
 * `text-field` to prefer the name in that language, falling back to what the
 * style showed before for features without a translated name.
 *
 * The setting is one of:
 * - `"auto"` (default): the interface language;
 * - `"style"`: leave the basemap labels as the style defines them;
 * - a BCP-47 tag such as `"it"` or `"zh-TW"`.
 */

export const BASEMAP_LABEL_LANGUAGE_AUTO = "auto";
export const BASEMAP_LABEL_LANGUAGE_STYLE = "style";
export const DEFAULT_BASEMAP_LABEL_LANGUAGE = BASEMAP_LABEL_LANGUAGE_AUTO;

// Language, then subtags of 1–8 characters (a one-letter subtag opens an
// extension or private-use section, such as `de-DE-u-co-phonebk`).
const LANGUAGE_TAG = /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/i;

/**
 * Name fields a basemap style reads to label a feature in its "default"
 * language. A `text-field` that reads none of these (a road `ref`, a house
 * number, an elevation) is left alone.
 */
const DEFAULT_NAME_FIELDS = new Set([
  "name",
  "name_en",
  "name:en",
  "name_int",
  "name:latin",
  "name:nonlatin",
]);

/**
 * A BCP-47 tag in its canonical case: lowercase language, title-case script,
 * uppercase region (`"pt-br"` → `"pt-BR"`, `"sr-latn"` → `"sr-Latn"`). Tags
 * are case-insensitive, but OpenStreetMap name keys use this form. Subtags
 * after an extension or private-use singleton are lowercased.
 */
function canonicalizeLanguageTag(tag: string): string {
  const [language = "", ...subtags] = tag.split("-");
  let inExtension = false;
  const rest = subtags.map((subtag) => {
    if (subtag.length === 1) inExtension = true;
    if (inExtension) return subtag.toLowerCase();
    if (subtag.length === 4 && /^[a-z]+$/i.test(subtag)) {
      return subtag[0].toUpperCase() + subtag.slice(1).toLowerCase();
    }
    if (subtag.length === 2) return subtag.toUpperCase();
    return subtag.toLowerCase();
  });
  return [language.toLowerCase(), ...rest].join("-");
}

/** Coerce a stored value to a valid setting, `"auto"` when unknown. */
export function normalizeBasemapLabelLanguage(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_BASEMAP_LABEL_LANGUAGE;
  const trimmed = value.trim();
  if (trimmed === BASEMAP_LABEL_LANGUAGE_AUTO || trimmed === BASEMAP_LABEL_LANGUAGE_STYLE) {
    return trimmed;
  }
  return LANGUAGE_TAG.test(trimmed)
    ? canonicalizeLanguageTag(trimmed)
    : DEFAULT_BASEMAP_LABEL_LANGUAGE;
}

/**
 * The language to label the basemap in, or `null` to keep the style's labels.
 *
 * Args:
 *   setting: The project setting (see the module docs).
 *   interfaceLanguage: The UI language, used when the setting is `"auto"`.
 */
export function resolveBasemapLabelLanguage(
  setting: string,
  interfaceLanguage: string | undefined,
): string | null {
  const normalized = normalizeBasemapLabelLanguage(setting);
  if (normalized === BASEMAP_LABEL_LANGUAGE_STYLE) return null;
  const tag = normalized === BASEMAP_LABEL_LANGUAGE_AUTO ? interfaceLanguage?.trim() : normalized;
  return tag && LANGUAGE_TAG.test(tag) ? canonicalizeLanguageTag(tag) : null;
}

/**
 * Feature properties that hold the name in `language`, most specific first.
 * Covers the OpenStreetMap / OpenMapTiles / Protomaps `name:xx` keys and the
 * `name_xx` keys of the older OpenMapTiles and Mapbox Streets schemas. Chinese
 * picks the script OpenStreetMap uses: Traditional for Taiwan, Hong Kong and
 * Macau, Simplified otherwise.
 */
export function basemapLabelNameKeys(language: string): string[] {
  const [base = "", ...allSubtags] = language.trim().split(/[-_]/);
  const lang = base.toLowerCase();
  if (!lang) return [];
  // Extension and private-use sections (after a one-letter subtag) never
  // appear in OpenStreetMap name keys.
  const singleton = allSubtags.findIndex((tag) => tag.length === 1);
  const subtags = singleton === -1 ? allSubtags : allSubtags.slice(0, singleton);
  const keys: string[] = [];
  if (lang === "zh") {
    const lower = subtags.map((tag) => tag.toLowerCase());
    const traditional =
      lower.includes("hant") || lower.some((tag) => ["tw", "hk", "mo"].includes(tag));
    keys.push(`name:zh-${traditional ? "Hant" : "Hans"}`);
  } else {
    // Most specific first, then each shorter prefix, so `sr-Latn-RS` still
    // finds `name:sr-Latn` before the base-language `name:sr`.
    for (let end = subtags.length; end > 0; end -= 1) {
      keys.push(`name:${lang}-${subtags.slice(0, end).join("-")}`);
    }
  }
  keys.push(`name:${lang}`, `name_${lang}`);
  return keys;
}

type Expression = unknown[];

/**
 * A legacy `{token}` text-field string as an expression, so it can sit inside
 * a `case` (a plain string there would be shown literally, braces included).
 */
function tokenStringToExpression(text: string): unknown {
  const parts: unknown[] = [];
  const pattern = /\{([^{}]+)\}/g;
  let last = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(["to-string", ["get", match[1]]]);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  if (parts.length === 0) return "";
  return parts.length === 1 ? parts[0] : ["concat", ...parts];
}

/**
 * Whether a text-field reads a default name field. `{token}` strings count only
 * as a whole text-field (the legacy syntax); inside an expression a string is a
 * literal, so only `["get", field]` counts there.
 */
function readsDefaultName(value: unknown, allowTokens: boolean): boolean {
  if (typeof value === "string") {
    if (!allowTokens) return false;
    for (const match of value.matchAll(/\{([^{}]+)\}/g)) {
      if (DEFAULT_NAME_FIELDS.has(match[1])) return true;
    }
    return false;
  }
  if (!Array.isArray(value)) return false;
  if (value[0] === "get" && typeof value[1] === "string" && value.length === 2) {
    return DEFAULT_NAME_FIELDS.has(value[1]);
  }
  return value.some((item) => readsDefaultName(item, false));
}

/** Whether an expression reads a feature property other than a name field. */
function readsOtherField(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value[0] === "get" && typeof value[1] === "string" && value.length === 2) {
    return !DEFAULT_NAME_FIELDS.has(value[1]);
  }
  // `["get", key, object]` reads from an explicit object such as `["properties"]`.
  if (value[0] === "get" && value.length === 3) return true;
  return value.some(readsOtherField);
}

/**
 * How many times an expression shows a default name field. Reads that only
 * select a branch are skipped, as in {@link substituteNames}.
 */
function countNameReads(value: unknown): number {
  if (!Array.isArray(value)) return 0;
  const [operator] = value;
  if (operator === "get" && typeof value[1] === "string" && value.length === 2) {
    return DEFAULT_NAME_FIELDS.has(value[1]) ? 1 : 0;
  }
  if (typeof operator === "string" && PREDICATE_OPERATORS.has(operator)) return 0;
  return value.reduce(
    (total: number, item, i) =>
      isSelector(operator, i, value.length) ? total : total + countNameReads(item),
    0,
  );
}

/**
 * Whether item `i` of a `case`, `match`, `step` or `interpolate` only selects
 * an output (a condition, a match input or label, a stop input or value).
 */
function isSelector(operator: unknown, i: number, length: number): boolean {
  if (operator === "case") return i > 0 && i % 2 === 1 && i !== length - 1;
  if (operator === "match") return i === 1 || (i > 1 && i % 2 === 0 && i !== length - 1);
  // ["step", input, out0, stop, out, ...]: the input and the stops.
  if (operator === "step") return i === 1 || (i > 2 && i % 2 === 1);
  // ["interpolate", type, input, stop, out, ...]: the type, input and stops.
  if (
    operator === "interpolate" ||
    operator === "interpolate-hcl" ||
    operator === "interpolate-lab"
  ) {
    return i === 1 || i === 2 || (i > 2 && i % 2 === 1);
  }
  return false;
}

/** Operators whose name reads test the feature rather than display it. */
const PREDICATE_OPERATORS = new Set([
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "!",
  "all",
  "any",
  "has",
  "in",
  "index-of",
  "length",
]);

/**
 * `value` with every displayed read of a default name field replaced by
 * `translation`. Reads that only select a branch (a `case` condition, a
 * `match` input, a comparison) keep the style's own name, so the label takes
 * the same branch it did before.
 */
function substituteNames(value: unknown, translation: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const [operator] = value;
  if (operator === "get" && typeof value[1] === "string" && value.length === 2) {
    return DEFAULT_NAME_FIELDS.has(value[1]) ? translation : value;
  }
  if (typeof operator === "string" && PREDICATE_OPERATORS.has(operator)) return value;
  if (
    operator === "case" ||
    operator === "match" ||
    operator === "step" ||
    operator === "interpolate" ||
    operator === "interpolate-hcl" ||
    operator === "interpolate-lab"
  ) {
    // ["case", cond, out, ..., fallback] and ["match", input, labels, out, ...,
    // fallback]: only the outputs display.
    return value.map((item, i) =>
      i === 0 || isSelector(operator, i, value.length) ? item : substituteNames(item, translation),
    );
  }
  if (operator === "concat" || operator === "format") {
    // Only the first part that shows a name is translated, so a label such as
    // `{name} ({name_en})` does not repeat the translated name.
    let translated = false;
    return value.map((item, i) => {
      if (i === 0 || translated || !readsDefaultName(item, false)) return item;
      translated = true;
      return substituteNames(item, translation);
    });
  }
  return value.map((item) => substituteNames(item, translation));
}

function isZoom(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === "zoom";
}

function usesZoom(value: unknown): boolean {
  return Array.isArray(value) && (isZoom(value) || value.some(usesZoom));
}

/**
 * Rewrite a symbol layer's `text-field` to show names in `language`.
 *
 * Features that carry a non-empty name in that language show it in place of
 * the style's name (literal text and other fields in the label, such as an
 * elevation, are kept); the rest keep exactly what the style showed. A
 * top-level zoom `step` keeps its stops and has each output rewritten. Returns `undefined` when the text-field
 * does not read a name, or uses zoom elsewhere (the layer is left untouched).
 *
 * Args:
 *   textField: The layer's current `text-field` (token string or expression).
 *   language: A BCP-47 tag, as returned by {@link resolveBasemapLabelLanguage}.
 */
export function localizeBasemapTextField(
  textField: unknown,
  language: string,
): Expression | undefined {
  if (textField === undefined || textField === null) return undefined;
  const keys = basemapLabelNameKeys(language);
  if (keys.length === 0) return undefined;
  return localizeLabel(textField, keys, true);
}

function localizeLabel(label: unknown, keys: string[], topLevel: boolean): Expression | undefined {
  // MapLibre allows `["zoom"]` only as the input of a top-level `step` (text
  // cannot be interpolated), so rewrite each of its outputs and keep the step
  // on top. Any other use of zoom is left alone.
  if (topLevel && Array.isArray(label) && label[0] === "step" && isZoom(label[1])) {
    const next = [...label];
    let changed = false;
    for (let i = 2; i < next.length; i += 2) {
      const output = localizeLabel(next[i], keys, false);
      if (output) {
        next[i] = output;
        changed = true;
      }
    }
    return changed ? next : undefined;
  }
  if (usesZoom(label) || !readsDefaultName(label, topLevel)) return undefined;
  const original = typeof label === "string" ? tokenStringToExpression(label) : label;
  // `to-string` turns a missing name into "", so an absent or empty translated
  // name both fall back to the style's own label.
  const translation = ["to-string", ["coalesce", ...keys.map((key) => ["get", key])]];
  // A label that reads several names and nothing else (often a bilingual
  // `name:latin` + `name:nonlatin` pair) becomes the translated name alone, so
  // it is not shown twice. Any other label keeps its literal text and other
  // fields (`{name}\n{ele}`, `{name} station`, a name plus a `ref`), with its
  // displayed name swapped for the translation.
  const translated =
    countNameReads(original) > 1 && !readsOtherField(original)
      ? translation
      : substituteNames(original, translation);
  return ["case", ["!=", translation, ""], translated, original];
}
