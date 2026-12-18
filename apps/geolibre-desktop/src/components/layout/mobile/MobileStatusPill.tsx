import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { cn } from "@geolibre/ui";
import { Bug, Navigation } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  createProjectedReadout,
  formatCoordinate,
  nextCoordinateFormat,
  normalizeCoordinateEpsgCode,
  normalizeCoordinateFormat,
  type ProjectedReadout,
} from "../../../lib/coordinate-format";
import { formatAccuracy } from "../../../lib/gps-tracking";
import { useDiagnosticsCounts } from "../../../lib/diagnostics";
import { useMapCrsLabel } from "../../../hooks/useMapCrsLabel";

export interface MobileStatusPillProps {
  engineRef?: RefObject<MapEngine | null>;
  onOpenDiagnostics: () => void;
}

function MobileDiagnosticsButton({ onOpenDiagnostics }: { onOpenDiagnostics: () => void }) {
  const { t } = useTranslation();
  const { errorCount, warningCount } = useDiagnosticsCounts();
  const diagnosticsCount = errorCount + warningCount;
  if (diagnosticsCount <= 0) return null;
  return (
    <button
      type="button"
      onClick={onOpenDiagnostics}
      aria-label={t("mobileShell.status.diagnosticsLabel", { count: diagnosticsCount })}
      className={cn(
        "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded px-2 font-medium hover:bg-accent active:bg-accent",
        errorCount > 0 ? "text-red-700 dark:text-red-300" : "text-amber-700 dark:text-amber-300",
      )}
    >
      <Bug className="h-3.5 w-3.5" aria-hidden="true" />
      <span>{diagnosticsCount}</span>
    </button>
  );
}

/**
 * Compact bottom status strip replacing the full desktop StatusBar on phone
 * touch screens (GeoLibre#3537).
 *
 * Rendered in flow directly beneath the map canvas (above {@link MobileBottomNav})
 * so it never overlaps top-left map widgets, scale bars, or toasts. Shows either
 * the live GPS fix (when tracking) or the map center coordinate (since touch
 * screens have no hovering pointer). Tapping the coordinate cycles
 * DD → DMS → DDM → UTM → MGRS → USNG → EPSG just like desktop StatusBar.
 */
export function MobileStatusPill({ engineRef, onOpenDiagnostics }: MobileStatusPillProps) {
  const { t } = useTranslation();
  const mapView = useAppStore((s) => s.mapView);
  const gpsStatus = useAppStore((s) => s.gpsStatus);
  const mapCrsLabel = useMapCrsLabel(engineRef);
  const coordinateFormat = normalizeCoordinateFormat(
    useAppStore((s) => s.preferences.map.coordinateFormat),
  );
  const coordinateEpsgCode = normalizeCoordinateEpsgCode(
    useAppStore((s) => s.preferences.map.coordinateEpsgCode),
  );
  const setPreferences = useAppStore((s) => s.setPreferences);

  const [projected, setProjected] = useState<ProjectedReadout | null>(null);
  useEffect(() => {
    if (coordinateFormat !== "epsg") return;
    let cancelled = false;
    void createProjectedReadout(coordinateEpsgCode).then((readout) => {
      if (!cancelled) setProjected(readout);
    });
    return () => {
      cancelled = true;
    };
  }, [coordinateFormat, coordinateEpsgCode]);

  const cycleCoordinateFormat = () => {
    const current = useAppStore.getState().preferences;
    const next = nextCoordinateFormat(normalizeCoordinateFormat(current.map.coordinateFormat));
    setPreferences({ ...current, map: { ...current.map, coordinateFormat: next } });
  };

  const displayLng = gpsStatus ? gpsStatus.lng : mapView.center[0];
  const displayLat = gpsStatus ? gpsStatus.lat : mapView.center[1];
  const coordText = formatCoordinate(displayLng, displayLat, coordinateFormat, {
    projected: projected?.code === coordinateEpsgCode ? projected : null,
  });

  return (
    <div
      data-testid="mobile-status-pill"
      className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-t bg-muted/40 px-2 font-mono text-[11px] text-muted-foreground"
    >
      <button
        type="button"
        onClick={cycleCoordinateFormat}
        title={t("statusBar.coordinateFormatHint", {
          format: t(`statusBar.coordinateFormat.${coordinateFormat}`, {
            code: coordinateEpsgCode,
          }),
        })}
        className="inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded px-2 text-foreground hover:bg-accent active:bg-accent"
      >
        {gpsStatus ? (
          <Navigation className="h-3.5 w-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
        ) : null}
        <span className="truncate">
          {gpsStatus
            ? `${t("mobileShell.status.gpsLabel")}: ${coordText} ±${formatAccuracy(gpsStatus.accuracy, t("gps.notAvailable"))}`
            : coordText}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1 pe-1">
        <span
          role="note"
          aria-label={t("statusBar.mapCrsAria", {
            crs: mapCrsLabel,
            hint: t("statusBar.mapCrsHint"),
          })}
          className="block max-w-[8rem] truncate"
          title={t("statusBar.mapCrsHint")}
        >
          {mapCrsLabel}
        </span>
        <span>
          {t("statusBar.zoom")}: {mapView.zoom.toFixed(1)}
        </span>
        <MobileDiagnosticsButton onOpenDiagnostics={onOpenDiagnostics} />
      </div>
    </div>
  );
}
