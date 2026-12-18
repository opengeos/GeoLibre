import { CloudOff, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { dismissOfflineMapNotice, useOfflineMapStatus } from "../../lib/offline-map-status";

/**
 * Compact, non-blocking map-canvas pill shown when the browser is offline and
 * the user has panned into an area whose remote tiles are not cached locally
 * (issue #4140). Clears automatically once connectivity returns.
 */
export function OfflineMapIndicator() {
  const { t } = useTranslation();
  const { offline, unavailable, dismissed } = useOfflineMapStatus();

  if (!offline || !unavailable || dismissed) {
    return null;
  }

  const tooltip = t("map.offlineUnavailableAreaHint");

  return (
    <div className="pointer-events-none absolute start-1/2 top-3 z-10 -translate-x-1/2 rtl:translate-x-1/2">
      <div
        role="status"
        title={tooltip}
        data-testid="offline-map-indicator"
        className="pointer-events-auto flex max-w-[min(90vw,28rem)] items-center gap-1.5 rounded-full border map-glass px-3 py-1 text-xs font-medium text-foreground shadow-sm"
      >
        <CloudOff
          className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          aria-hidden="true"
        />
        <span className="truncate">{t("map.offlineUnavailableArea")}</span>
        <span className="sr-only">{tooltip}</span>
        <button
          type="button"
          onClick={dismissOfflineMapNotice}
          aria-label={t("common.close")}
          title={t("common.close")}
          className="ms-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
