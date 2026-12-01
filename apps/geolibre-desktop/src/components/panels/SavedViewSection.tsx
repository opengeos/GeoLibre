import { layerSavedViewRef, supportsServerSavedViews, type GeoLibreLayer } from "@geolibre/core";
import { ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";

interface SavedViewSectionProps {
  layer: GeoLibreLayer;
}

/**
 * Displays honest, read-only status for server-enforced saved views on
 * server-backed per-request layers (issue #1675).
 *
 * Intentionally returns null for client-resident layers (local files, embedded
 * GeoJSON, COG, PMTiles, Martin tiles, DuckDB/SQL queries) where a runtime
 * saved view predicate cannot be enforced.
 */
export function SavedViewSection({ layer }: SavedViewSectionProps) {
  const { t } = useTranslation();

  if (!supportsServerSavedViews(layer)) {
    return null;
  }

  const viewRef = layerSavedViewRef(layer);
  const view = viewRef && layer.savedView?.name === viewRef ? layer.savedView : undefined;

  return (
    <div className="space-y-2.5" data-testid="saved-view-section">
      <div className="flex items-center gap-1.5">
        <ShieldCheck className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <p className="text-sm font-semibold">{t("style.savedView.heading")}</p>
      </div>
      {viewRef ? (
        <div className="space-y-2 rounded-md border border-border bg-muted/40 p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-medium text-foreground">{view?.label ?? viewRef}</span>
            <span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">
              {t("style.savedView.serverEnforcedBadge")}
            </span>
          </div>
          {view?.description ? <p className="text-muted-foreground">{view.description}</p> : null}
          {view?.filterSummary ? (
            <div className="space-y-1">
              <p className="font-medium text-muted-foreground">
                {t("style.savedView.filterLabel")}
              </p>
              <p className="break-words rounded bg-background px-2 py-1 font-mono text-[11px] text-foreground">
                {view.filterSummary}
              </p>
            </div>
          ) : null}
          {view?.ownFeaturesOnly ? (
            <p className="text-muted-foreground">
              {view.ownFeaturesExempt
                ? t("style.savedView.ownFeaturesExempt", {
                    column: view.creatorColumn ?? "created_by",
                  })
                : t("style.savedView.ownFeaturesActive", {
                    column: view.creatorColumn ?? "created_by",
                  })}
            </p>
          ) : null}
          {view?.fields?.length ? (
            <div className="space-y-0.5">
              <p className="font-medium text-muted-foreground">
                {t("style.savedView.allowedFieldsLabel")}
              </p>
              <p className="break-words font-mono text-[11px] text-muted-foreground">
                {view.fields.join(", ")}
              </p>
            </div>
          ) : null}
          <p className="text-[11px] text-muted-foreground">{t("style.savedView.enforcedNotice")}</p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t("style.savedView.unfilteredNotice")}</p>
      )}
    </div>
  );
}
