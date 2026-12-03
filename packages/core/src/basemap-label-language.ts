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

const LANGUAGE_TAG = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;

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

/** Coerce a stored value to a valid setting, `"auto"` when unknown. */
export function normalizeBasemapLabelLanguage(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_BASEMAP_LABEL_LANGUAGE;
  const trimmed = value.trim();
  if (trimmed === BASEMAP_LABEL_LANGUAGE_AUTO || trimmed === BASEMAP_LABEL_LANGUAGE_STYLE) {
    return trimmed;
  }
  return LANGUAGE_TAG.test(trimmed) ? trimmed : DEFAULT_BASEMAP_LABEL_LANGUAGE;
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
  return tag && LANGUAGE_TAG.test(tag) ? tag : null;
}

/**
 * Feature properties that hold the name in `language`, most specific first.
 * Covers the OpenStreetMap / OpenMapTiles / Protomaps `name:xx` keys and the
 * `name_xx` keys of the older OpenMapTiles and Mapbox Streets schemas. Chinese
 * picks the script OpenStreetMap uses: Traditional for Taiwan, Hong Kong and
 * Macau, Simplified otherwise.
 */
export function basemapLabelNameKeys(language: string): string[] {
  const [base = "", ...subtags] = language.trim().split(/[-_]/);
  const lang = base.toLowerCase();
  if (!lang) return [];
  const keys: string[] = [];
  if (lang === "zh") {
    const lower = subtags.map((tag) => tag.toLowerCase());
    const traditional =
      lower.includes("hant") || lower.some((tag) => ["tw", "hk", "mo"].includes(tag));
    keys.push(`name:zh-${traditional ? "Hant" : "Hans"}`);
  } else if (subtags.length > 0) {
    keys.push(`name:${lang}-${subtags.join("-")}`);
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

/** Whether a text-field (token string or expression) reads a default name field. */
function readsDefaultName(value: unknown): boolean {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\{([^{}]+)\}/g)) {
      if (DEFAULT_NAME_FIELDS.has(match[1])) return true;
    }
    return false;
  }
  if (!Array.isArray(value)) return false;
  if (value[0] === "get" && typeof value[1] === "string" && value.length === 2) {
    return DEFAULT_NAME_FIELDS.has(value[1]);
  }
  return value.some(readsDefaultName);
}

/**
 * Rewrite a symbol layer's `text-field` to show names in `language`.
 *
 * Features that carry a name in that language show it alone; the rest keep
 * exactly what the style showed. Returns `undefined` when the text-field does
 * not read a name (so the layer is left untouched).
 *
 * Args:
 *   textField: The layer's current `text-field` (token string or expression).
 *   language: A BCP-47 tag, as returned by {@link resolveBasemapLabelLanguage}.
 */
export function localizeBasemapTextField(
  textField: unknown,
  language: string,
): Expression | undefined {
  if (textField === undefined || textField === null || !readsDefaultName(textField)) {
    return undefined;
  }
  const keys = basemapLabelNameKeys(language);
  if (keys.length === 0) return undefined;
  const original = typeof textField === "string" ? tokenStringToExpression(textField) : textField;
  const hasTranslation = ["any", ...keys.map((key) => ["has", key])];
  const translation = ["to-string", ["coalesce", ...keys.map((key) => ["get", key])]];
  return ["case", hasTranslation, translation, original];
}
