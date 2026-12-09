import { documentLocale, resolveBasemapLabelLanguage, useAppStore } from "@geolibre/core";
import { useEffect, useState } from "react";

/**
 * The language the basemap labels should use, or `null` to keep the style's.
 *
 * Resolves the project's `basemapLabelLanguage` against the interface language
 * (the document's `lang`, which the app sets on every language switch), and
 * follows both, so labels change as soon as either does.
 */
export function useBasemapLabelLanguage(): string | null {
  const setting = useAppStore((s) => s.basemapLabelLanguage);
  const [interfaceLanguage, setInterfaceLanguage] = useState(documentLocale);

  useEffect(() => {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const observer = new MutationObserver(() => setInterfaceLanguage(documentLocale()));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["lang"],
    });
    // Catch a switch that landed between the first render and the observer.
    setInterfaceLanguage(documentLocale());
    return () => observer.disconnect();
  }, []);

  return resolveBasemapLabelLanguage(setting, interfaceLanguage);
}
