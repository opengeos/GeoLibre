import { useEffect, useState } from "react";

function readFullscreenElement(): Element | null {
  if (typeof document === "undefined") return null;
  return (
    document.fullscreenElement ??
    (document as Document & { webkitFullscreenElement?: Element | null }).webkitFullscreenElement ??
    document.querySelector(".maplibregl-pseudo-fullscreen") ??
    null
  );
}

/**
 * The element shown fullscreen, or null: native fullscreen
 * (`document.fullscreenElement`) or MapLibre's CSS fallback
 * (`.maplibregl-pseudo-fullscreen`, used on iOS Safari). Portal a control into it
 * to keep the control reachable, since nothing outside that element is shown.
 *
 * @param active - Whether the caller shows anything; the maps on the page are
 *   looked up again when it changes.
 */
export function useFullscreenElement(active: boolean): Element | null {
  const [fullscreenEl, setFullscreenEl] = useState<Element | null>(readFullscreenElement);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setFullscreenEl(readFullscreenElement());
    sync();
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    if (observer) {
      for (const el of document.querySelectorAll(".maplibregl-map")) {
        observer.observe(el, { attributes: true, attributeFilter: ["class"] });
      }
    }
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
      observer?.disconnect();
    };
  }, [active]);

  return fullscreenEl;
}
