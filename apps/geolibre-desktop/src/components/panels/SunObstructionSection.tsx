import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  analyzeSunObstruction,
  evaluateSunObstruction,
  sunPosition,
  type LineOfSightPoint,
  type SunObstructionResult,
  type SunObstructionStatus,
  type SunObstructionUndeterminedReason,
  type TerrainElevationProvider,
} from "@geolibre/processing";
import { Button } from "@geolibre/ui";
import {
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Layers,
  Loader2,
  MapPin,
  Moon,
  Mountain,
  RotateCcw,
  Settings2,
  ShieldAlert,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import { unitFormatter } from "../../lib/line-of-sight-chart";
import {
  getTerrainSourceRevision,
  resolveQuickAnalysisDemProvider,
  subscribeTerrainSourceRevision,
  translateQuickAnalysisDemError,
} from "../../lib/quick-analysis-dem";
import {
  createSunObstructionOverlay,
  describeConfiguredTerrainSource,
  formatTerrainSourceProvenance,
  SUN_BELOW_HORIZON_COLOR,
  SUN_BLOCKED_COLOR,
  SUN_UNDETERMINED_COLOR,
  SUN_VISIBLE_COLOR,
  sunObstructionLayerCollection,
  sunObstructionOverlayCollection,
  type SunObstructionOverlay,
} from "../../lib/sun-obstruction-layer";
import { useTerrainVisibility } from "../../lib/terrain-visibility-settings";
import { openSettingsSection } from "../layout/settings/settings-sections";

/** Debounce window for rapid time-slider drags while paused. */
const DEFAULT_DATE_DEBOUNCE_MS = 200;

export interface SunObstructionSectionProps {
  dateMs: number;
  playing: boolean;
  mapControllerRef?: RefObject<MapEngine | null>;
  mapReadyGeneration?: number;
  /** Test seam to inject a synthetic elevation provider without global fetch stubs. */
  resolveProvider?: typeof resolveQuickAnalysisDemProvider;
  /** Optional override for paused time-change debounce in milliseconds. */
  dateDebounceMs?: number;
}

interface CachedProviderEntry {
  generation: number;
  promise: Promise<TerrainElevationProvider>;
  provider: TerrainElevationProvider | null;
  disposed: boolean;
}

const STATUS_COLORS: Record<SunObstructionStatus, string> = {
  visible: SUN_VISIBLE_COLOR,
  "terrain-blocked": SUN_BLOCKED_COLOR,
  "below-horizon": SUN_BELOW_HORIZON_COLOR,
  undetermined: SUN_UNDETERMINED_COLOR,
};

function statusLabelKey(status: SunObstructionStatus) {
  switch (status) {
    case "visible":
      return "toolbar.sun.obstruction.status.visible" as const;
    case "terrain-blocked":
      return "toolbar.sun.obstruction.status.terrainBlocked" as const;
    case "below-horizon":
      return "toolbar.sun.obstruction.status.belowHorizon" as const;
    case "undetermined":
      return "toolbar.sun.obstruction.status.undetermined" as const;
  }
}

function undeterminedReasonKey(reason: SunObstructionUndeterminedReason | null) {
  switch (reason) {
    case "missing-observer-elevation":
      return "toolbar.sun.obstruction.reason.missingObserverElevation" as const;
    case "missing-ray-elevation":
      return "toolbar.sun.obstruction.reason.missingRayElevation" as const;
    case "incomplete-ray-elevation":
      return "toolbar.sun.obstruction.reason.incompleteRayElevation" as const;
    case "out-of-bounds":
      return "toolbar.sun.obstruction.reason.outOfBounds" as const;
    case "no-terrain-data":
    default:
      return "toolbar.sun.obstruction.reason.noTerrainData" as const;
  }
}

function StatusIcon({ status }: { status: SunObstructionStatus }) {
  const color = STATUS_COLORS[status];
  switch (status) {
    case "visible":
      return <CheckCircle2 className="h-4 w-4 shrink-0" style={{ color }} aria-hidden />;
    case "terrain-blocked":
      return <ShieldAlert className="h-4 w-4 shrink-0" style={{ color }} aria-hidden />;
    case "below-horizon":
      return <Moon className="h-4 w-4 shrink-0" style={{ color }} aria-hidden />;
    case "undetermined":
      return <AlertTriangle className="h-4 w-4 shrink-0" style={{ color }} aria-hidden />;
  }
}

/**
 * Terrain obstruction checker embedded in the Sun panel (issue #4178).
 *
 * Evaluates whether surrounding terrain blocks the Sun from a chosen observer
 * location at the Sun panel's active date and time, using the configured Quick
 * Analysis DEM source and recording full provenance with the result.
 */
export function SunObstructionSection({
  dateMs,
  playing,
  mapControllerRef,
  mapReadyGeneration = 0,
  resolveProvider = resolveQuickAnalysisDemProvider,
  dateDebounceMs = DEFAULT_DATE_DEBOUNCE_MS,
}: SunObstructionSectionProps) {
  const { t, i18n } = useTranslation();
  const scaleUnit = useAppStore((s) => s.preferences.map.scaleUnit);
  const projectTerrainSource = useAppStore((s) => s.preferences.map.terrainSource);
  const terrainFillOutside = useAppStore((s) => s.preferences.map.terrainFillOutside);
  const quickAnalysisDem = useDesktopSettingsStore((s) => s.desktopSettings.quickAnalysisDem);
  // Subscribe only to the configured DEM layer when mode === "layer" so adding
  // unrelated layers (including "Save as layer") never triggers a re-fetch.
  const selectedDemLayer = useAppStore((s) =>
    quickAnalysisDem.mode === "layer"
      ? (s.layers.find((entry) => entry.id === quickAnalysisDem.layerId) ?? null)
      : null,
  );
  const terrainRevision = useSyncExternalStore(
    subscribeTerrainSourceRevision,
    getTerrainSourceRevision,
    getTerrainSourceRevision,
  );
  const curvature = useTerrainVisibility((s) => s.curvature);
  const refractionCoefficient = useTerrainVisibility((s) => s.refractionCoefficient);
  const earthRadiusMeters = useTerrainVisibility((s) => s.earthRadiusMeters);

  const [observer, setObserver] = useState<LineOfSightPoint | null>(null);
  const [picking, setPicking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<SunObstructionResult | null>(null);
  const [demErrorMessage, setDemErrorMessage] = useState<string | null>(null);
  const [savedResult, setSavedResult] = useState<SunObstructionResult | null>(null);

  const units = useMemo(
    () => unitFormatter(scaleUnit === "imperial", i18n.language, t),
    [scaleUnit, i18n.language, t],
  );
  const angleFormat = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    [i18n.language],
  );
  const coordFormat = useMemo(
    () =>
      new Intl.NumberFormat(i18n.language, {
        minimumFractionDigits: 4,
        maximumFractionDigits: 4,
      }),
    [i18n.language],
  );

  // Interactive map click picker. Uses MapEngine.onMapClick so it works across
  // all map renderers, and disarms after one pick so normal map clicks resume.
  useEffect(() => {
    if (!picking) return;
    const controller = mapControllerRef?.current;
    if (!controller) return;
    const canvas = controller.getRenderSurface()?.getCanvas() ?? null;
    const previousCursor = canvas ? canvas.style.cursor : "";
    if (canvas) canvas.style.cursor = "crosshair";
    const unsubscribe = controller.onMapClick(([lng, lat]) => {
      setObserver({ lng, lat });
      setPicking(false);
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      setPicking(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unsubscribe();
      window.removeEventListener("keydown", onKeyDown);
      if (canvas) canvas.style.cursor = previousCursor;
    };
  }, [picking, mapControllerRef, mapReadyGeneration]);

  // Transient MapLibre preview overlay: created per map, removed when the Sun
  // panel closes or the map is replaced.
  const overlayRef = useRef<SunObstructionOverlay | null>(null);
  useEffect(() => {
    const map = mapControllerRef?.current?.getMap?.() ?? null;
    if (!map) return;
    const overlay = createSunObstructionOverlay(map);
    overlayRef.current = overlay;
    return () => {
      overlay.remove();
      if (overlayRef.current === overlay) overlayRef.current = null;
    };
  }, [mapControllerRef, mapReadyGeneration]);

  useEffect(() => {
    overlayRef.current?.setData(sunObstructionOverlayCollection({ observer, result, loading }));
  }, [observer, result, loading, mapReadyGeneration]);

  // Reuse the resolved elevation provider across paused time-slider scrubs
  // until the DEM configuration changes, the observer is cleared, or unmount.
  const cachedProviderRef = useRef<CachedProviderEntry | null>(null);
  const demGenerationRef = useRef(0);
  const lastEvalKeyRef = useRef<{
    observer: LineOfSightPoint | null;
    dateMs: number;
    demGeneration: number;
    curvatureKey: string;
    wasPlaying: boolean;
  } | null>(null);

  const disposeCachedProvider = useCallback(() => {
    const entry = cachedProviderRef.current;
    cachedProviderRef.current = null;
    if (!entry || entry.disposed) return;
    entry.disposed = true;
    if (entry.provider) {
      entry.provider.dispose?.();
      entry.provider = null;
    }
  }, []);

  // Invalidate and dispose any cached DEM provider whenever the configured DEM
  // source, active 3D terrain, or map engine generation changes, or on unmount.
  useEffect(() => {
    demGenerationRef.current += 1;
    disposeCachedProvider();
    return () => {
      demGenerationRef.current += 1;
      disposeCachedProvider();
    };
  }, [
    quickAnalysisDem,
    selectedDemLayer,
    projectTerrainSource,
    terrainFillOutside,
    terrainRevision,
    mapReadyGeneration,
    resolveProvider,
    disposeCachedProvider,
  ]);

  // Re-evaluate whenever observer, timestamp, DEM settings, or Earth model changes.
  // Skip live fetches while clock playback is animating so we do not flood tile
  // requests every frame; pausing immediately evaluates the active timestamp.
  useEffect(() => {
    if (!observer) {
      disposeCachedProvider();
      lastEvalKeyRef.current = null;
      setResult(null);
      setDemErrorMessage(null);
      setLoading(false);
      return;
    }
    if (playing) {
      setLoading(false);
      if (lastEvalKeyRef.current) {
        lastEvalKeyRef.current = { ...lastEvalKeyRef.current, wasPlaying: true };
      }
      return;
    }

    const controller = new AbortController();
    const demGeneration = demGenerationRef.current;
    const curvatureKey = `${curvature}:${refractionCoefficient}:${earthRadiusMeters}`;
    const prev = lastEvalKeyRef.current;
    const isDateOnlyScrub =
      prev !== null &&
      !prev.wasPlaying &&
      prev.observer === observer &&
      prev.demGeneration === demGeneration &&
      prev.curvatureKey === curvatureKey &&
      prev.dateMs !== dateMs;
    lastEvalKeyRef.current = {
      observer,
      dateMs,
      demGeneration,
      curvatureKey,
      wasPlaying: false,
    };

    const currentLayers = selectedDemLayer ? [selectedDemLayer] : useAppStore.getState().layers;
    const fallbackSource = describeConfiguredTerrainSource({
      settings: quickAnalysisDem,
      mapController: mapControllerRef?.current ?? null,
      layers: currentLayers,
      projectTerrainSource,
    });
    const sun = sunPosition(dateMs, observer.lat, observer.lng);

    if (sun.elevation <= 0) {
      setLoading(false);
      setDemErrorMessage(null);
      setResult(
        evaluateSunObstruction({
          observer,
          profile: [],
          timestampMs: dateMs,
          sun,
          terrainSource: fallbackSource,
          curvature,
          refractionCoefficient,
          earthRadiusMeters,
        }),
      );
      return () => controller.abort();
    }

    const getOrResolveProvider = (): Promise<TerrainElevationProvider> => {
      const existing = cachedProviderRef.current;
      if (existing && !existing.disposed && existing.generation === demGeneration) {
        return existing.promise;
      }
      disposeCachedProvider();
      const entry: CachedProviderEntry = {
        generation: demGeneration,
        promise: Promise.resolve() as unknown as Promise<TerrainElevationProvider>,
        provider: null,
        disposed: false,
      };
      entry.promise = resolveProvider({
        settings: quickAnalysisDem,
        mapController: mapControllerRef?.current ?? null,
        layers: currentLayers,
        projectTerrainSource,
      })
        .then((provider) => {
          if (entry.disposed || demGenerationRef.current !== demGeneration) {
            provider.dispose?.();
          } else {
            entry.provider = provider;
          }
          return provider;
        })
        .catch((error: unknown) => {
          if (cachedProviderRef.current === entry) {
            cachedProviderRef.current = null;
          }
          throw error;
        });
      cachedProviderRef.current = entry;
      return entry.promise;
    };

    const runEvaluation = () => {
      setLoading(true);
      setDemErrorMessage(null);
      void (async () => {
        const terrainSource = await getOrResolveProvider();
        if (controller.signal.aborted || demGenerationRef.current !== demGeneration) {
          return null;
        }
        return analyzeSunObstruction({
          observer,
          date: dateMs,
          terrainSource,
          curvature,
          refractionCoefficient,
          earthRadiusMeters,
          signal: controller.signal,
        });
      })()
        .then((next) => {
          if (controller.signal.aborted || !next) return;
          setResult(next);
          setLoading(false);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setDemErrorMessage(translateQuickAnalysisDemError(error, t));
          setResult(
            evaluateSunObstruction({
              observer,
              profile: [],
              timestampMs: dateMs,
              sun,
              terrainSource: fallbackSource,
              curvature,
              refractionCoefficient,
              earthRadiusMeters,
            }),
          );
          setLoading(false);
        });
    };

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    if (isDateOnlyScrub && dateDebounceMs > 0) {
      debounceTimer = setTimeout(runEvaluation, dateDebounceMs);
    } else {
      runEvaluation();
    }

    return () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      controller.abort();
    };
  }, [
    observer,
    dateMs,
    playing,
    quickAnalysisDem,
    selectedDemLayer,
    projectTerrainSource,
    terrainFillOutside,
    terrainRevision,
    curvature,
    refractionCoefficient,
    earthRadiusMeters,
    mapControllerRef,
    resolveProvider,
    dateDebounceMs,
    disposeCachedProvider,
    t,
  ]);

  const useMapCenter = useCallback(() => {
    const view = mapControllerRef?.current?.readView();
    if (!view) return;
    const [lng, lat] = view.center;
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
    setPicking(false);
    setObserver({ lng, lat });
  }, [mapControllerRef]);

  const clearObserver = useCallback(() => {
    setPicking(false);
    setObserver(null);
    setResult(null);
    setDemErrorMessage(null);
    setLoading(false);
  }, []);

  const sourceProvenance = useMemo(
    () => (result ? formatTerrainSourceProvenance(result.terrainSource, t) : null),
    [result, t],
  );

  const saveAsLayer = useCallback(() => {
    if (!result) return;
    const statusText = t(statusLabelKey(result.status));
    useAppStore
      .getState()
      .addGeoJsonLayer(
        t("toolbar.sun.obstruction.layerName", { status: statusText }),
        sunObstructionLayerCollection(result, sourceProvenance?.label),
      );
    setSavedResult(result);
  }, [result, sourceProvenance, t]);

  const hasMapEngine = Boolean(mapControllerRef?.current);

  const horizonText = useMemo(() => {
    if (!result || result.horizonAngleDeg === null) return null;
    const angle = angleFormat.format(result.horizonAngleDeg);
    if (result.status === "visible" && result.clearanceDeg !== null) {
      return t("toolbar.sun.obstruction.terrainHorizonClear", {
        angle,
        margin: angleFormat.format(Math.max(0, result.clearanceDeg)),
      });
    }
    if (result.status === "terrain-blocked" && result.clearanceDeg !== null) {
      return t("toolbar.sun.obstruction.terrainHorizonBlocked", {
        angle,
        margin: angleFormat.format(Math.abs(result.clearanceDeg)),
      });
    }
    return t("toolbar.sun.obstruction.terrainHorizonAngle", { angle });
  }, [result, angleFormat, t]);

  const resolutionText = useMemo(() => {
    if (!result) return "";
    if (result.sampling.resolutionMeters === null || result.sampling.zoom === null) {
      return t("toolbar.sun.obstruction.samplingNotRun");
    }
    return t("toolbar.sun.obstruction.samplingResolutionValue", {
      resolution: units.distance(result.sampling.resolutionMeters),
      zoom: result.sampling.zoom,
    });
  }, [result, units, t]);

  const observerText = useMemo(() => {
    if (!result) return "";
    const lat = coordFormat.format(result.observer.lat);
    const lng = coordFormat.format(result.observer.lng);
    if (result.observer.groundMeters !== null) {
      return t("toolbar.sun.obstruction.observerCoordinatesWithElevation", {
        lat,
        lng,
        elevation: units.elevation(result.observer.groundMeters),
      });
    }
    return t("toolbar.sun.obstruction.observerCoordinates", { lat, lng });
  }, [result, coordFormat, units, t]);

  const formattedTime = useMemo(() => {
    if (!result) return "";
    return new Date(result.timestampMs).toLocaleString(i18n.language, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  }, [result, i18n.language]);

  return (
    <div className="space-y-2.5 border-t border-border pt-3" data-testid="sun-terrain-obstruction">
      <div className="flex items-center gap-1.5">
        <Mountain className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <h3 className="flex-1 text-xs font-medium text-foreground">
          {t("toolbar.sun.obstruction.title")}
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-6 w-6"
          title={t("toolbar.sun.obstruction.configureDem")}
          aria-label={t("toolbar.sun.obstruction.configureDem")}
          onClick={() => openSettingsSection("terrainAnalysis")}
        >
          <Settings2 className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant={picking ? "secondary" : "outline"}
          className="h-7 px-2 text-xs"
          disabled={!hasMapEngine}
          aria-pressed={picking}
          onClick={() => setPicking((current) => !current)}
        >
          <MapPin className="me-1 h-3.5 w-3.5" />
          {picking
            ? t("toolbar.sun.obstruction.pickingOnMap")
            : t("toolbar.sun.obstruction.pickOnMap")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          disabled={!hasMapEngine}
          onClick={useMapCenter}
        >
          <Crosshair className="me-1 h-3.5 w-3.5" />
          {t("toolbar.sun.obstruction.useMapCenter")}
        </Button>
        {observer && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ms-auto h-7 px-2 text-xs"
            onClick={clearObserver}
          >
            <RotateCcw className="me-1 h-3.5 w-3.5" />
            {t("toolbar.sun.obstruction.clear")}
          </Button>
        )}
      </div>

      {picking && (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {t("toolbar.sun.obstruction.pickingHint")}
        </p>
      )}

      {!observer && !picking && (
        <p className="text-xs text-muted-foreground">{t("toolbar.sun.obstruction.pickHint")}</p>
      )}

      {observer && loading && (
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground" aria-live="polite">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
          {t("toolbar.sun.obstruction.loading")}
        </p>
      )}

      {observer && playing && (
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {t("toolbar.sun.obstruction.pausedDuringPlayback")}
        </p>
      )}

      {result && sourceProvenance && (
        <div
          className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
          data-testid="sun-obstruction-result"
          data-status={result.status}
        >
          <div className="flex items-center gap-1.5 font-medium">
            <StatusIcon status={result.status} />
            <span style={{ color: STATUS_COLORS[result.status] }}>
              {t(statusLabelKey(result.status))}
            </span>
          </div>

          {result.status === "undetermined" && (
            <p className="text-muted-foreground">
              {demErrorMessage ?? t(undeterminedReasonKey(result.undeterminedReason))}
            </p>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-muted-foreground">{t("toolbar.sun.obstruction.sunPosition")}</dt>
            <dd className="text-end tabular-nums">
              {t("toolbar.sun.obstruction.sunPositionValue", {
                azimuth: angleFormat.format(result.sun.azimuth),
                elevation: angleFormat.format(result.sun.elevation),
              })}
            </dd>

            {horizonText && (
              <>
                <dt className="text-muted-foreground">
                  {t("toolbar.sun.obstruction.terrainHorizon")}
                </dt>
                <dd className="text-end tabular-nums">{horizonText}</dd>
              </>
            )}

            {result.blockingPoint && (
              <>
                <dt className="text-muted-foreground">
                  {t("toolbar.sun.obstruction.blockingRidge")}
                </dt>
                <dd className="text-end tabular-nums">
                  {t("toolbar.sun.obstruction.blockingRidgeValue", {
                    distance: units.distance(result.blockingPoint.distanceMeters),
                    elevation: units.elevation(result.blockingPoint.elevationMeters),
                  })}
                </dd>
              </>
            )}

            <dt className="text-muted-foreground">{t("toolbar.sun.obstruction.terrainSource")}</dt>
            <dd
              className="truncate text-end"
              title={sourceProvenance.detail ?? sourceProvenance.label}
            >
              {sourceProvenance.label}
            </dd>

            <dt className="text-muted-foreground">{t("toolbar.sun.obstruction.searchRadius")}</dt>
            <dd className="text-end tabular-nums">
              {units.distance(result.sampling.distanceMeters)}
            </dd>

            <dt className="text-muted-foreground">
              {t("toolbar.sun.obstruction.samplingResolution")}
            </dt>
            <dd className="text-end tabular-nums">{resolutionText}</dd>

            <dt className="text-muted-foreground">
              {t("toolbar.sun.obstruction.observerLocation")}
            </dt>
            <dd className="text-end tabular-nums">{observerText}</dd>

            <dt className="text-muted-foreground">{t("toolbar.sun.obstruction.analysisTime")}</dt>
            <dd
              className="text-end tabular-nums"
              title={result.timestampIso}
              data-timestamp-iso={result.timestampIso}
            >
              {formattedTime}
            </dd>
          </dl>

          <div className="flex items-center justify-end pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              disabled={savedResult === result}
              onClick={saveAsLayer}
            >
              <Layers className="me-1 h-3.5 w-3.5" />
              {savedResult === result
                ? t("toolbar.sun.obstruction.saved")
                : t("toolbar.sun.obstruction.saveLayer")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
