import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  FEET_PER_METER,
  formatCameraAltitude,
  useAppStore,
  type MapScaleUnit,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  createProjectedReadout,
  formatCoordinate,
  normalizeCoordinateEpsgCode,
  normalizeCoordinateFormat,
  type CoordinateFormat,
  type ProjectedReadout,
} from "../../lib/coordinate-format";
import { cn } from "@geolibre/ui";
import { Bug, DatabaseZap, Smartphone, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { setTouchUiMode, useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import { getIsCoarsePointer } from "../../hooks/useTouchUi";
import { formatAccuracy, formatSpeedKmh } from "../../lib/gps-tracking";
import { isMobile } from "../../lib/is-mobile";
import { autosavePausedMessage } from "../../lib/autosave-status";
import { useMapCrsLabel } from "../../hooks/useMapCrsLabel";
import type { StatusReadoutField } from "../../lib/status-readout-editor";
import { EditOutboxStatus } from "./EditOutboxStatus";
import { MountWhenOpened, StatusReadoutEditor } from "./toolbar/LazyDialogs";
import { useDiagnosticsCounts } from "../../lib/diagnostics";

function StatusBarDiagnosticsButton({
  compact,
  onOpenDiagnostics,
}: {
  compact: boolean;
  onOpenDiagnostics: () => void;
}) {
  const { t } = useTranslation();
  const { errorCount, warningCount } = useDiagnosticsCounts();
  const diagnosticsCount = errorCount + warningCount;
  return (
    <button
      type="button"
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent hover:text-accent-foreground",
        errorCount > 0 && "text-red-700 dark:text-red-300",
        errorCount === 0 && warningCount > 0 && "text-amber-700 dark:text-amber-300",
      )}
      onClick={onOpenDiagnostics}
    >
      <Bug className="h-3 w-3" />
      {compact ? "Diag" : t("diagnostics.title")}: {diagnosticsCount}
    </button>
  );
}

/**
 * Ground elevation for the readout, in the scale bar's unit family: feet for
 * imperial, metres otherwise (nautical miles are a horizontal unit only, so
 * nautical falls through to metres). Rounded to the metre/foot because neither
 * source — terrain tiles or Open-Meteo — is meaningfully precise beyond that.
 * Matches the Measure tool's terrain rows so the two never disagree.
 */
export function formatPointerElevation(meters: number, unit: MapScaleUnit): string {
  return unit === "imperial"
    ? `${Math.round(meters * FEET_PER_METER).toLocaleString()} ft`
    : `${Math.round(meters).toLocaleString()} m`;
}

interface StatusBarProps {
  /** True while autosave is skipping snapshots because the project is too large. */
  autosavePaused?: boolean;
  /**
   * True when the browser refuses IndexedDB, so autosave cannot keep any
   * snapshot at all. Takes precedence over `autosavePaused`.
   */
  autosaveUnavailable?: boolean;
  compact?: boolean;
  engineRef?: RefObject<MapEngine | null>;
  onOpenDiagnostics: () => void;
}

export function StatusBar({
  autosavePaused = false,
  autosaveUnavailable = false,
  compact = false,
  engineRef,
  onOpenDiagnostics,
}: StatusBarProps) {
  const { t, i18n } = useTranslation();
  const pointerCoords = useAppStore((s) => s.pointerCoords);
  const pointerElevation = useAppStore((s) => s.pointerElevation);
  const cameraAltitude = useAppStore((s) => s.cameraAltitude);
  const scaleUnit = useAppStore((s) => s.preferences.map.scaleUnit);
  const mapCrsLabel = useMapCrsLabel(engineRef);
  const coordinateFormat = normalizeCoordinateFormat(
    useAppStore((s) => s.preferences.map.coordinateFormat),
  );
  const coordinateEpsgCode = normalizeCoordinateEpsgCode(
    useAppStore((s) => s.preferences.map.coordinateEpsgCode),
  );
  const setPreferences = useAppStore((s) => s.setPreferences);
  const gpsStatus = useAppStore((s) => s.gpsStatus);
  const mapView = useAppStore((s) => s.mapView);
  const touchUiMode = useDesktopSettingsStore((s) => s.desktopSettings.layout.touchUiMode);
  const switchToTouchUi = () => {
    setTouchUiMode(getIsCoarsePointer() || isMobile() ? "auto" : "touch");
  };
  // The pointer readout re-renders this bar on every mouse move; build the
  // autosave notice only when its inputs change (#2860).
  const autosaveNotice = useMemo(() => {
    if (autosaveUnavailable) {
      return {
        label: t("statusBar.autosaveUnavailable"),
        detail: t("statusBar.autosaveUnavailableDetail"),
        unavailable: true,
      };
    }
    if (autosavePaused) {
      return {
        label: t("statusBar.autosavePaused"),
        detail: autosavePausedMessage(t, i18n.language),
        unavailable: false,
      };
    }
    return null;
  }, [autosaveUnavailable, autosavePaused, t, i18n.language]);

  // Re-render every few seconds while a GPS fix is shown so its age stays live.
  const [, setGpsTick] = useState(0);
  const gpsActive = gpsStatus != null;
  useEffect(() => {
    if (!gpsActive) return;
    const id = setInterval(() => setGpsTick((n) => n + 1), 5000);
    return () => clearInterval(id);
  }, [gpsActive]);

  const gpsAgeS = gpsStatus
    ? Math.max(0, Math.round((Date.now() - gpsStatus.timestamp) / 1000))
    : 0;
  const gpsCoords = gpsStatus ? `${gpsStatus.lng.toFixed(5)}, ${gpsStatus.lat.toFixed(5)}` : null;
  // Compact status bars get coordinates only; the full form matches the GPS
  // dialog's readout formatting (space before the units).
  const gpsText = gpsStatus
    ? compact
      ? gpsCoords
      : `${gpsCoords} ±${formatAccuracy(gpsStatus.accuracy, t("gps.notAvailable"))}` +
        ` ${t("gps.satellitesShortValue", {
          value: gpsStatus.satellites ?? t("gps.notAvailable"),
        })}` +
        (gpsStatus.speed != null ? ` ${formatSpeedKmh(gpsStatus.speed)} km/h` : "") +
        (gpsAgeS >= 10 ? ` (${gpsAgeS}s)` : "")
    : null;

  // The EPSG readout's projection loads the EPSG tables and proj4 on first use,
  // so it resolves here, off the pointer-move path, and only while that format
  // is selected. Until it lands (or for a code the tables do not know) the
  // readout shows decimal degrees.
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

  const coordText = pointerCoords
    ? formatCoordinate(pointerCoords[0], pointerCoords[1], coordinateFormat, {
        // Ignore a readout left over from a previously chosen code.
        projected: projected?.code === coordinateEpsgCode ? projected : null,
      })
    : "—";

  // Only shown once a value resolves: an "Elev: —" that is empty most of the
  // time (terrain off, mid-lookup, off-Earth) would read as broken rather than
  // as "not applicable here".
  const elevationText =
    pointerElevation !== null ? formatPointerElevation(pointerElevation, scaleUnit) : null;

  const [editorOpen, setEditorOpen] = useState(false);
  const [activeField, setActiveField] = useState<StatusReadoutField>("coords");
  const [focusRequestKey, setFocusRequestKey] = useState(0);
  const readoutGroupRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Partial<Record<StatusReadoutField, HTMLButtonElement | null>>>({});

  const openEditorField = (field: StatusReadoutField) => {
    if (editorOpen && activeField === field) {
      setEditorOpen(false);
      return;
    }
    setActiveField(field);
    setEditorOpen(true);
    setFocusRequestKey((n) => n + 1);
  };

  const closeEditor = useCallback(
    (restoreFocus = false) => {
      setEditorOpen(false);
      if (restoreFocus) {
        triggerRefs.current[activeField]?.focus();
      }
    },
    [activeField],
  );

  const handleChangeCoordinateFormat = useCallback(
    (nextFormat: CoordinateFormat, epsgCode?: number) => {
      const current = useAppStore.getState().preferences;
      setPreferences({
        ...current,
        map: {
          ...current.map,
          coordinateFormat: nextFormat,
          ...(epsgCode !== undefined ? { coordinateEpsgCode: epsgCode } : {}),
        },
      });
    },
    [setPreferences],
  );

  // Google Earth Pro's "Eye alt": how high the camera is, as opposed to how
  // high the ground under the cursor is. Sits beside Zoom because it answers
  // the same question in a unit a person can actually reason about.
  const altitudeText =
    cameraAltitude !== null ? formatCameraAltitude(cameraAltitude, scaleUnit) : null;

  const bboxText = mapView.bbox ? mapView.bbox.map((n) => n.toFixed(4)).join(", ") : "—";

  const readoutButtonClass = (field: StatusReadoutField) =>
    cn(
      "shrink-0 rounded px-1 hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
      editorOpen && activeField === field && "bg-accent text-accent-foreground",
    );

  const coordsHint = t("statusBar.editCoordsHint", {
    format: t(`statusBar.coordinateFormat.${coordinateFormat}`, {
      code: coordinateEpsgCode,
    }),
  });
  const coordsReadoutLabel = `${compact ? "XY" : t("statusBar.coords")}: ${coordText}`;

  return (
    <footer
      className={cn(
        "flex h-7 shrink-0 items-center gap-4 overflow-y-hidden whitespace-nowrap border-t bg-muted/40 px-3 font-mono text-xs text-muted-foreground",
        compact ? "overflow-hidden" : "overflow-x-auto",
      )}
    >
      {/* First in the compact footer, which clips its overflow: pending edits
          must stay visible on a narrow screen. */}
      {compact ? <EditOutboxStatus compact /> : null}
      {!compact && touchUiMode === "desktop" ? (
        <button
          type="button"
          data-testid="status-bar-switch-to-touch"
          onClick={switchToTouchUi}
          className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 font-sans text-[11px] font-medium text-primary hover:bg-primary/20"
        >
          <Smartphone className="h-3 w-3" aria-hidden="true" />
          <span>{t("mobileShell.more.switchToTouchUi")}</span>
        </button>
      ) : null}
      <div ref={readoutGroupRef} className="inline-flex shrink-0 items-center gap-4">
        <button
          ref={(el) => {
            triggerRefs.current.coords = el;
          }}
          type="button"
          data-testid="status-bar-edit-coords"
          aria-haspopup="dialog"
          aria-expanded={editorOpen && activeField === "coords"}
          aria-label={`${coordsReadoutLabel}. ${coordsHint}`}
          className={readoutButtonClass("coords")}
          onClick={() => openEditorField("coords")}
          title={coordsHint}
        >
          {coordsReadoutLabel}
        </button>
        {elevationText && (
          <span className="shrink-0" title={t("statusBar.elevationLong")}>
            {t("statusBar.elevation")}: {elevationText}
          </span>
        )}
        {gpsText && <span className="shrink-0">GPS: {gpsText}</span>}
        <button
          ref={(el) => {
            triggerRefs.current.zoom = el;
          }}
          type="button"
          data-testid="status-bar-edit-zoom"
          aria-haspopup="dialog"
          aria-expanded={editorOpen && activeField === "zoom"}
          className={readoutButtonClass("zoom")}
          onClick={() => openEditorField("zoom")}
          title={t("statusBar.editZoomHint")}
        >
          {t("statusBar.zoom")}: {mapView.zoom.toFixed(2)}
        </button>
        {altitudeText && (
          <button
            ref={(el) => {
              triggerRefs.current.altitude = el;
            }}
            type="button"
            data-testid="status-bar-edit-altitude"
            aria-haspopup="dialog"
            aria-expanded={editorOpen && activeField === "altitude"}
            className={readoutButtonClass("altitude")}
            onClick={() => openEditorField("altitude")}
            title={`${t("statusBar.cameraAltitudeLong")}. ${t("statusBar.editAltitudeHint")}`}
          >
            {t("statusBar.cameraAltitude")}: {altitudeText}
          </button>
        )}
        <button
          ref={(el) => {
            triggerRefs.current.bearing = el;
          }}
          type="button"
          data-testid="status-bar-edit-bearing"
          aria-haspopup="dialog"
          aria-expanded={editorOpen && activeField === "bearing"}
          className={readoutButtonClass("bearing")}
          onClick={() => openEditorField("bearing")}
          title={t("statusBar.editBearingHint")}
        >
          {t("statusBar.bearing")}: {mapView.bearing.toFixed(1)}°
        </button>
        <button
          ref={(el) => {
            triggerRefs.current.pitch = el;
          }}
          type="button"
          data-testid="status-bar-edit-pitch"
          aria-haspopup="dialog"
          aria-expanded={editorOpen && activeField === "pitch"}
          className={readoutButtonClass("pitch")}
          onClick={() => openEditorField("pitch")}
          title={t("statusBar.editPitchHint")}
        >
          {t("statusBar.pitch")}: {mapView.pitch.toFixed(1)}°
        </button>
      </div>
      <MountWhenOpened open={editorOpen}>
        <StatusReadoutEditor
          open={editorOpen}
          activeField={activeField}
          focusRequestKey={focusRequestKey}
          onClose={closeEditor}
          triggerContainerRef={readoutGroupRef}
          engineRef={engineRef}
          coordinateFormat={coordinateFormat}
          coordinateEpsgCode={coordinateEpsgCode}
          projected={projected}
          scaleUnit={scaleUnit}
          onChangeCoordinateFormat={handleChangeCoordinateFormat}
        />
      </MountWhenOpened>
      {compact ? null : (
        <span className="min-w-0 flex-1 truncate">
          {t("statusBar.bbox")}: {bboxText}
        </span>
      )}
      {/* Always mounted so screen readers announce the pause when it starts,
          with the full explanation (the visible label's tooltip is not
          keyboard-reachable). */}
      <span role="status" className="sr-only">
        {autosaveNotice?.detail ?? ""}
      </span>
      {autosaveNotice ? (
        <span
          aria-hidden="true"
          className="ms-auto inline-flex shrink-0 items-center gap-1 text-amber-700 dark:text-amber-300"
          title={autosaveNotice.detail}
          data-testid={autosaveNotice.unavailable ? "autosave-unavailable" : "autosave-paused"}
        >
          {autosaveNotice.unavailable ? (
            <DatabaseZap className="h-3 w-3" />
          ) : (
            <TriangleAlert className="h-3 w-3" />
          )}
          {autosaveNotice.label}
        </span>
      ) : null}
      {compact ? null : (
        <span
          role="note"
          aria-label={t("statusBar.mapCrsAria", {
            crs: mapCrsLabel,
            hint: t("statusBar.mapCrsHint"),
          })}
          className={cn("shrink-0", !autosaveNotice && "ms-auto")}
          title={t("statusBar.mapCrsHint")}
        >
          {t("statusBar.mapCrs")}: {mapCrsLabel}
        </span>
      )}
      <div
        className={cn("inline-flex shrink-0 items-center", compact && !autosaveNotice && "ms-auto")}
      >
        <StatusBarDiagnosticsButton compact={compact} onOpenDiagnostics={onOpenDiagnostics} />
      </div>
      {compact ? null : <EditOutboxStatus />}
    </footer>
  );
}
