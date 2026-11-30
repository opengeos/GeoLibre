import { createInstance } from "i18next";
import {
  DEFAULT_LANGUAGE,
  languageDirection,
  resolveLanguage,
  type LanguageDirection,
} from "../../geolibre-desktop/src/i18n/languages";
import { mcpPreview as ar } from "../../geolibre-desktop/src/i18n/locales/ar.json";
import { mcpPreview as az } from "../../geolibre-desktop/src/i18n/locales/az.json";
import { mcpPreview as de } from "../../geolibre-desktop/src/i18n/locales/de.json";
import { mcpPreview as en } from "../../geolibre-desktop/src/i18n/locales/en.json";
import { mcpPreview as es } from "../../geolibre-desktop/src/i18n/locales/es.json";
import { mcpPreview as fa } from "../../geolibre-desktop/src/i18n/locales/fa.json";
import { mcpPreview as fr } from "../../geolibre-desktop/src/i18n/locales/fr.json";
import { mcpPreview as he } from "../../geolibre-desktop/src/i18n/locales/he.json";
import { mcpPreview as hi } from "../../geolibre-desktop/src/i18n/locales/hi.json";
import { mcpPreview as id } from "../../geolibre-desktop/src/i18n/locales/id.json";
import { mcpPreview as it } from "../../geolibre-desktop/src/i18n/locales/it.json";
import { mcpPreview as ja } from "../../geolibre-desktop/src/i18n/locales/ja.json";
import { mcpPreview as ka } from "../../geolibre-desktop/src/i18n/locales/ka.json";
import { mcpPreview as ko } from "../../geolibre-desktop/src/i18n/locales/ko.json";
import { mcpPreview as nl } from "../../geolibre-desktop/src/i18n/locales/nl.json";
import { mcpPreview as pt } from "../../geolibre-desktop/src/i18n/locales/pt.json";
import { mcpPreview as ru } from "../../geolibre-desktop/src/i18n/locales/ru.json";
import { mcpPreview as th } from "../../geolibre-desktop/src/i18n/locales/th.json";
import { mcpPreview as tr } from "../../geolibre-desktop/src/i18n/locales/tr.json";
import { mcpPreview as vi } from "../../geolibre-desktop/src/i18n/locales/vi.json";
import { mcpPreview as zhHK } from "../../geolibre-desktop/src/i18n/locales/zh-HK.json";
import { mcpPreview as zhMO } from "../../geolibre-desktop/src/i18n/locales/zh-MO.json";
import { mcpPreview as zhTW } from "../../geolibre-desktop/src/i18n/locales/zh-TW.json";
import { mcpPreview as zh } from "../../geolibre-desktop/src/i18n/locales/zh.json";

const CATALOGS: Record<string, Record<string, unknown>> = {
  en,
  ar,
  az,
  de,
  es,
  fa,
  fr,
  he,
  hi,
  id,
  it,
  ja,
  ka,
  ko,
  nl,
  pt,
  ru,
  th,
  tr,
  vi,
  zh,
  "zh-HK": zhHK,
  "zh-MO": zhMO,
  "zh-TW": zhTW,
};

export const PREVIEW_LOCALE_CODES: readonly string[] = Object.freeze(Object.keys(CATALOGS));

const resources = Object.fromEntries(
  Object.entries(CATALOGS).map(([code, mcpPreview]) => [code, { translation: { mcpPreview } }]),
);

/** Preview messages share the desktop's `mcpPreview` catalogs with English fallback. */
export const previewI18n = createInstance();
void previewI18n.init({
  lng: DEFAULT_LANGUAGE,
  fallbackLng: DEFAULT_LANGUAGE,
  initAsync: false,
  resources,
  interpolation: { escapeValue: false },
});

let activeLocaleTag = DEFAULT_LANGUAGE;
const localeListeners = new Set<(locale: string) => void>();

/** Validate and clean a raw BCP-47 locale tag, or return null if unusable. */
function normalizeLocaleTag(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/_/g, "-");
  if (!trimmed || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Resolve a host or browser locale tag to a shipped catalog code and writing
 * direction. Keeps the original BCP-47 tag for `document.documentElement.lang`
 * so `Intl` number/date formatting respects regional conventions (e.g. `en-GB`).
 */
export function resolvePreviewLocale(raw?: string | null): {
  catalog: string;
  tag: string;
  dir: LanguageDirection;
} {
  const candidates: Array<string | null | undefined> = [raw];
  if (!raw && typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
    candidates.push(navigator.language);
  }
  let chosenTag: string | null = null;
  let chosenCatalog: string | null = null;
  for (const candidate of candidates) {
    const tag = normalizeLocaleTag(candidate);
    if (!tag) continue;
    if (!chosenTag) chosenTag = tag;
    const match = resolveLanguage(tag, PREVIEW_LOCALE_CODES);
    if (match) {
      chosenCatalog = match;
      chosenTag = tag;
      break;
    }
  }
  const catalog = chosenCatalog ?? DEFAULT_LANGUAGE;
  const tag = chosenTag ?? catalog;
  return { catalog, tag, dir: languageDirection(tag) };
}

/**
 * Apply the host locale to i18next and the document root (`lang` + `dir`),
 * notifying subscribers when the active locale or catalog changes.
 */
export function setPreviewLocale(raw?: string | null): {
  catalog: string;
  tag: string;
  dir: LanguageDirection;
} {
  const resolved = resolvePreviewLocale(raw);
  const changed = previewI18n.language !== resolved.catalog || activeLocaleTag !== resolved.tag;
  activeLocaleTag = resolved.tag;
  if (previewI18n.language !== resolved.catalog) {
    void previewI18n.changeLanguage(resolved.catalog);
  }
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = resolved.tag;
    document.documentElement.dir = resolved.dir;
  }
  if (changed) {
    for (const listener of localeListeners) listener(resolved.tag);
  }
  return resolved;
}

/** Current BCP-47 locale tag active in the preview. */
export function getPreviewLocale(): string {
  return activeLocaleTag;
}

/** Subscribe to preview locale updates (returns an unsubscribe function). */
export function onPreviewLocaleChange(listener: (locale: string) => void): () => void {
  localeListeners.add(listener);
  return () => {
    localeListeners.delete(listener);
  };
}
