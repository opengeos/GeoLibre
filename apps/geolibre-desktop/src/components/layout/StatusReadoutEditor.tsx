import { MAP_DISPLAY_CRS_EVENT, useAppStore, type MapScaleUnit } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { Button, cn, Input, Label, Select } from "@geolibre/ui";
import { X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  COORDINATE_FORMATS,
  createProjectedReadout,
  parseEpsgCodeInput,
  type CoordinateFormat,
  type ProjectedReadout,
} from "../../lib/coordinate-format";
import {
  ALTITUDE_UNITS,
  createStatusReadoutDraft,
  defaultAltitudeUnit,
  formatAltitudeValueForInput,
  hasEditableCameraAltitude,
  normalizeReadoutBounds,
  parseAltitudeInput,
  resolveActiveMapEpsgCode,
  resolveCoordinateInput,
  seedCoordinateInput,
  syncLinkedZoomAltitude,
  tryResolveCoordinateLatitude,
  validateStatusReadoutDraft,
  type AltitudeUnit,
  type StatusReadoutDraft,
  type StatusReadoutField,
  type StatusReadoutFieldError,
  type StatusReadoutSnapshot,
} from "../../lib/status-readout-editor";

export interface StatusReadoutEditorProps {
  open: boolean;
  activeField: StatusReadoutField;
  focusRequestKey: number;
  onClose: (restoreFocus?: boolean) => void;
  triggerContainerRef: RefObject<HTMLElement | null>;
  engineRef?: RefObject<MapEngine | null>;
  coordinateFormat: CoordinateFormat;
  coordinateEpsgCode: number;
  projected: ProjectedReadout | null;
  scaleUnit: MapScaleUnit;
  onChangeCoordinateFormat: (format: CoordinateFormat, epsgCode?: number) => void;
}

const FIELD_ORDER: readonly StatusReadoutField[] = [
  "coords",
  "zoom",
  "altitude",
  "bearing",
  "pitch",
];

function readLiveSnapshot(engineRef?: RefObject<MapEngine | null>): StatusReadoutSnapshot {
  const store = useAppStore.getState();
  const engine = engineRef?.current ?? null;
  const view = engine?.readView() ?? store.mapView;
  const altitude = engine ? engine.readCameraAltitude() : store.cameraAltitude;
  // Engines that omit readTerrainElevation (such as Cesium, whose
  // readCameraAltitude already subtracts ground under the eye) need zero
  // additional center offset; null is preserved when terrain is active but
  // the elevation sample is currently unavailable.
  const sampledElevation = engine?.readTerrainElevation?.();
  const centerElevation =
    sampledElevation === undefined
      ? 0
      : typeof sampledElevation === "number" && Number.isFinite(sampledElevation)
        ? sampledElevation
        : null;
  return {
    center: [view.center[0], view.center[1]],
    zoom: view.zoom,
    bearing: view.bearing,
    pitch: view.pitch,
    cameraAltitude: typeof altitude === "number" && Number.isFinite(altitude) ? altitude : null,
    centerElevation,
    latitudeScaledAltitude: engine?.usesLatitudeScaledAltitude?.() ?? true,
    supportsOrientation: engine?.supportsOrientation?.() ?? true,
  };
}

export function StatusReadoutEditor(props: StatusReadoutEditorProps) {
  if (!props.open || typeof document === "undefined") return null;
  return <StatusReadoutEditorContent {...props} />;
}

function StatusReadoutEditorContent({
  activeField,
  focusRequestKey,
  onClose,
  triggerContainerRef,
  engineRef,
  coordinateFormat,
  coordinateEpsgCode,
  projected,
  scaleUnit,
  onChangeCoordinateFormat,
}: StatusReadoutEditorProps) {
  const { t } = useTranslation();
  const mapPrefs = useAppStore((s) => s.preferences.map);
  const primaryRenderer = useAppStore((s) => s.primaryRenderer);
  const storeCameraAltitude = useAppStore((s) => s.cameraAltitude);

  const bounds = useMemo(
    () =>
      normalizeReadoutBounds({
        minZoom: mapPrefs.minZoom,
        maxZoom: mapPrefs.maxZoom,
        maxPitch: mapPrefs.maxPitch,
      }),
    [mapPrefs.minZoom, mapPrefs.maxZoom, mapPrefs.maxPitch],
  );

  // Snapshot the live camera synchronously on mount so every open starts with
  // fresh values and pointer moves never overwrite in-progress typing.
  const [snapshot, setSnapshot] = useState<StatusReadoutSnapshot>(() =>
    readLiveSnapshot(engineRef),
  );
  const initialProjected = projected?.code === coordinateEpsgCode ? projected : null;
  const [draft, setDraft] = useState<StatusReadoutDraft>(() =>
    createStatusReadoutDraft(
      snapshot,
      coordinateFormat,
      coordinateEpsgCode,
      initialProjected,
      scaleUnit,
    ),
  );
  const [errors, setErrors] = useState<
    Partial<Record<StatusReadoutField, StatusReadoutFieldError>>
  >({});
  const [resolvedProjected, setResolvedProjected] = useState<ProjectedReadout | null>(
    () => initialProjected,
  );
  const [resolvingProjection, setResolvingProjection] = useState(false);
  const [switchingFormat, setSwitchingFormat] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const coordsXRef = useRef<HTMLInputElement | null>(null);
  const coordsTextRef = useRef<HTMLInputElement | null>(null);
  const zoomRef = useRef<HTMLInputElement | null>(null);
  const altitudeRef = useRef<HTMLInputElement | null>(null);
  const bearingRef = useRef<HTMLInputElement | null>(null);
  const pitchRef = useRef<HTMLInputElement | null>(null);

  const baseCenterRef = useRef<[number, number]>(snapshot.center);
  const exactEditedCenterRef = useRef<[number, number] | null>(null);
  const submitSeqRef = useRef(0);
  const formatSeqRef = useRef(0);

  const supportsOrientation = snapshot.supportsOrientation ?? true;

  const readElevation = useCallback(
    (center: [number, number]): number | null => {
      const fn = engineRef?.current?.readTerrainElevation;
      if (!fn) return 0;
      const sampled = fn.call(engineRef.current, center);
      return typeof sampled === "number" && Number.isFinite(sampled) ? sampled : null;
    },
    [engineRef],
  );

  const activeMapEpsg = useMemo(
    () => resolveActiveMapEpsgCode(engineRef?.current, { map: mapPrefs }, primaryRenderer),
    [engineRef, mapPrefs, primaryRenderer],
  );

  const focusField = useCallback(
    (field: StatusReadoutField) => {
      let input: HTMLInputElement | null = null;
      if (field === "coords") {
        input = coordsXRef.current ?? coordsTextRef.current;
      } else if (field === "zoom") {
        input = zoomRef.current;
      } else if (field === "altitude") {
        input = altitudeRef.current ?? zoomRef.current;
      } else if (field === "bearing") {
        input = supportsOrientation ? bearingRef.current : zoomRef.current;
      } else if (field === "pitch") {
        input = supportsOrientation ? pitchRef.current : zoomRef.current;
      }
      if (input) {
        input.focus();
        input.select();
      }
    },
    [supportsOrientation],
  );

  // Cancel any in-flight async validation or format conversion on unmount.
  useEffect(() => {
    return () => {
      submitSeqRef.current += 1;
      formatSeqRef.current += 1;
    };
  }, []);

  // Focus and select the clicked readout's input immediately on mount (after
  // synchronously seeded values are in the DOM) and whenever the user clicks a
  // different readout trigger while open.
  useEffect(() => {
    focusField(activeField);
  }, [activeField, focusRequestKey, focusField]);

  // Resolve EPSG projection when editing in "epsg" format so X/Y values can be
  // seeded and unprojected cleanly back to WGS84.
  const draftCoordFormat = draft.coords.format;
  const epsgText = draft.coords.epsgText;
  useEffect(() => {
    if (draftCoordFormat !== "epsg") {
      setResolvingProjection(false);
      return;
    }
    const parsedCode = parseEpsgCodeInput(epsgText);
    if (parsedCode === null) {
      setResolvedProjected(null);
      setResolvingProjection(false);
      return;
    }
    if (projected && projected.code === parsedCode) {
      setResolvedProjected(projected);
      setResolvingProjection(false);
      setDraft((current) => {
        if (current.coords.format !== "epsg" || current.dirty.coords) return current;
        if (
          current.coords.x !== "" &&
          current.coords.y !== "" &&
          current.coords.epsgCode === parsedCode
        ) {
          return current;
        }
        return {
          ...current,
          coords: seedCoordinateInput(baseCenterRef.current, "epsg", parsedCode, projected),
        };
      });
      return;
    }
    let cancelled = false;
    setResolvingProjection(true);
    void createProjectedReadout(parsedCode).then((next) => {
      if (cancelled) return;
      setResolvedProjected(next);
      setResolvingProjection(false);
      if (next) {
        setDraft((current) => {
          if (current.coords.format !== "epsg") return current;
          if (parseEpsgCodeInput(current.coords.epsgText) !== parsedCode) return current;
          if (current.dirty.coords || current.coords.x !== "" || current.coords.y !== "") {
            const nextDraft: StatusReadoutDraft = {
              ...current,
              coords: { ...current.coords, epsgCode: parsedCode },
            };
            return {
              ...nextDraft,
              ...syncLinkedZoomAltitude(nextDraft, snapshot, bounds, next, null, readElevation),
            };
          }
          const nextDraft: StatusReadoutDraft = {
            ...current,
            coords: seedCoordinateInput(baseCenterRef.current, "epsg", parsedCode, next),
          };
          return {
            ...nextDraft,
            ...syncLinkedZoomAltitude(nextDraft, snapshot, bounds, next, null, readElevation),
          };
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [draftCoordFormat, epsgText, projected, snapshot, bounds, readElevation]);

  // Refresh live capability flags (e.g. after a 2D/3D morph finishes) and
  // initially-unavailable terrain elevation readiness without resetting any
  // fields the user has already edited.
  const waitingForTerrain = snapshot.centerElevation === null;
  useEffect(() => {
    const syncCapabilitiesAndTerrain = () => {
      const live = readLiveSnapshot(engineRef);
      setSnapshot((prev) => {
        const elevationReady = prev.centerElevation === null && live.centerElevation !== null;
        const orientationChanged = prev.supportsOrientation !== live.supportsOrientation;
        const scaleChanged = prev.latitudeScaledAltitude !== live.latitudeScaledAltitude;
        if (!elevationReady && !orientationChanged && !scaleChanged) return prev;
        return {
          ...prev,
          supportsOrientation: live.supportsOrientation,
          latitudeScaledAltitude: live.latitudeScaledAltitude,
          ...(elevationReady
            ? {
                centerElevation: live.centerElevation,
                cameraAltitude: live.cameraAltitude ?? prev.cameraAltitude,
              }
            : {}),
        };
      });
      if (
        waitingForTerrain &&
        live.centerElevation !== null &&
        hasEditableCameraAltitude(live) &&
        live.cameraAltitude !== null
      ) {
        const liveAlt = live.cameraAltitude;
        setDraft((current) => {
          if (current.dirty.altitude || current.altitude !== "") return current;
          const unit = defaultAltitudeUnit(liveAlt, scaleUnit);
          return {
            ...current,
            altitudeUnit: unit,
            altitude: formatAltitudeValueForInput(liveAlt, unit),
            altitudeMeters: liveAlt,
          };
        });
      }
    };

    syncCapabilitiesAndTerrain();
    window.addEventListener(MAP_DISPLAY_CRS_EVENT, syncCapabilitiesAndTerrain);
    const shouldPoll = waitingForTerrain || Boolean(engineRef?.current?.isMorphing?.());
    const intervalId = shouldPoll ? window.setInterval(syncCapabilitiesAndTerrain, 250) : null;
    return () => {
      window.removeEventListener(MAP_DISPLAY_CRS_EVENT, syncCapabilitiesAndTerrain);
      if (intervalId !== null) window.clearInterval(intervalId);
    };
  }, [engineRef, scaleUnit, storeCameraAltitude, waitingForTerrain]);

  // Dismiss on Escape or clicking outside both the popover and trigger buttons.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        const active = document.activeElement;
        const withinEditor =
          !active ||
          active === document.body ||
          popoverRef.current?.contains(active) ||
          triggerContainerRef.current?.contains(active);
        if (!withinEditor) return;
        event.preventDefault();
        onClose(true);
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerContainerRef.current?.contains(target)) return;
      onClose(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [onClose, triggerContainerRef]);

  const clearError = (field: StatusReadoutField) => {
    setErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  const activeProjected =
    resolvedProjected && resolvedProjected.code === draft.coords.epsgCode
      ? resolvedProjected
      : projected && projected.code === draft.coords.epsgCode
        ? projected
        : null;

  // When edited coordinates require async projection resolution (such as
  // explicit-EPSG text like "2600000, 1200000 (EPSG:2056)"), resolve the target
  // latitude asynchronously and update the linked zoom/altitude preview so it
  // stays consistent with Apply.
  useEffect(() => {
    if (!draft.dirty.coords || draft.zoomSource === null || !hasEditableCameraAltitude(snapshot)) {
      return;
    }
    if (tryResolveCoordinateLatitude(draft.coords, activeProjected) !== null) {
      return;
    }
    let cancelled = false;
    void resolveCoordinateInput(draft.coords, activeProjected).then((resolved) => {
      if (cancelled || !resolved.ok) return;
      const targetCenter = resolved.center;
      setDraft((current) => {
        const synced = syncLinkedZoomAltitude(
          current,
          snapshot,
          bounds,
          activeProjected,
          targetCenter,
          readElevation,
        );
        if (
          synced.zoom === current.zoom &&
          synced.altitude === current.altitude &&
          synced.altitudeMeters === current.altitudeMeters
        ) {
          return current;
        }
        return { ...current, ...synced };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    draft.dirty.coords,
    draft.coords,
    draft.zoomSource,
    snapshot,
    bounds,
    activeProjected,
    readElevation,
  ]);

  const handleCoordinateFormatChange = async (
    nextFormat: CoordinateFormat,
    explicitEpsgCode?: number,
  ) => {
    submitSeqRef.current += 1;
    const seq = ++formatSeqRef.current;
    const nextEpsgCode = explicitEpsgCode ?? draft.coords.epsgCode;
    setSubmitError(null);
    setSwitchingFormat(true);

    try {
      // Preserve any valid coordinate the user already typed when switching format/CRS.
      // If the user's edited input is invalid, report the error instead of silently
      // overwriting their text with the opening center.
      let centerForSeed = baseCenterRef.current;
      if (draft.dirty.coords) {
        if (exactEditedCenterRef.current) {
          centerForSeed = exactEditedCenterRef.current;
        } else {
          const resolved = await resolveCoordinateInput(draft.coords, activeProjected);
          if (seq !== formatSeqRef.current) return;
          if (!resolved.ok) {
            setErrors((current) => ({ ...current, coords: resolved.error }));
            return;
          }
          centerForSeed = resolved.center;
          baseCenterRef.current = resolved.center;
          exactEditedCenterRef.current = resolved.center;
        }
      }

      clearError("coords");

      let targetProjected: ProjectedReadout | null = null;
      if (nextFormat === "epsg") {
        if (activeProjected?.code === nextEpsgCode) {
          targetProjected = activeProjected;
        } else {
          setResolvingProjection(true);
          targetProjected = await createProjectedReadout(nextEpsgCode);
          if (seq !== formatSeqRef.current) {
            setResolvingProjection(false);
            return;
          }
          setResolvedProjected(targetProjected);
          setResolvingProjection(false);
        }
      }

      if (seq !== formatSeqRef.current) return;
      setDraft((current) => ({
        ...current,
        coords: seedCoordinateInput(centerForSeed, nextFormat, nextEpsgCode, targetProjected),
      }));
    } finally {
      if (seq === formatSeqRef.current) setSwitchingFormat(false);
    }
  };

  const handleEpsgTextChange = (nextText: string) => {
    submitSeqRef.current += 1;
    formatSeqRef.current += 1;
    setSwitchingFormat(false);
    setSubmitError(null);
    exactEditedCenterRef.current = null;
    clearError("coords");
    const parsedCode = parseEpsgCodeInput(nextText);
    setDraft((current) => ({
      ...current,
      coords: {
        ...current.coords,
        epsgText: nextText,
        ...(parsedCode !== null ? { epsgCode: parsedCode } : {}),
        ...(!current.dirty.coords && parsedCode !== null && parsedCode !== current.coords.epsgCode
          ? { x: "", y: "" }
          : {}),
      },
    }));
  };

  const handleCoordAxisChange = (axis: "x" | "y", value: string) => {
    submitSeqRef.current += 1;
    formatSeqRef.current += 1;
    setSwitchingFormat(false);
    setSubmitError(null);
    exactEditedCenterRef.current = null;
    clearError("coords");
    setDraft((current) => {
      const nextDraft: StatusReadoutDraft = {
        ...current,
        coords: { ...current.coords, [axis]: value },
        dirty: { ...current.dirty, coords: true },
      };
      return {
        ...nextDraft,
        ...syncLinkedZoomAltitude(
          nextDraft,
          snapshot,
          bounds,
          activeProjected,
          null,
          readElevation,
        ),
      };
    });
  };

  const handleCoordTextChange = (value: string) => {
    submitSeqRef.current += 1;
    formatSeqRef.current += 1;
    setSwitchingFormat(false);
    setSubmitError(null);
    exactEditedCenterRef.current = null;
    clearError("coords");
    setDraft((current) => {
      const nextDraft: StatusReadoutDraft = {
        ...current,
        coords: { ...current.coords, text: value },
        dirty: { ...current.dirty, coords: true },
      };
      return {
        ...nextDraft,
        ...syncLinkedZoomAltitude(
          nextDraft,
          snapshot,
          bounds,
          activeProjected,
          null,
          readElevation,
        ),
      };
    });
  };

  const handleZoomChange = (value: string) => {
    submitSeqRef.current += 1;
    setSubmitError(null);
    clearError("zoom");
    clearError("altitude");
    setDraft((current) => {
      const nextDraft: StatusReadoutDraft = {
        ...current,
        zoom: value,
        dirty: { ...current.dirty, zoom: true },
        zoomSource: "zoom",
      };
      return {
        ...nextDraft,
        ...syncLinkedZoomAltitude(
          nextDraft,
          snapshot,
          bounds,
          activeProjected,
          null,
          readElevation,
        ),
      };
    });
  };

  const handleAltitudeChange = (value: string) => {
    submitSeqRef.current += 1;
    setSubmitError(null);
    clearError("altitude");
    clearError("zoom");
    setDraft((current) => {
      const parsed = parseAltitudeInput(value, current.altitudeUnit);
      const nextDraft: StatusReadoutDraft = {
        ...current,
        altitude: value,
        altitudeMeters: parsed ? parsed.meters : null,
        dirty: { ...current.dirty, altitude: true },
        zoomSource: "altitude",
      };
      return {
        ...nextDraft,
        ...syncLinkedZoomAltitude(
          nextDraft,
          snapshot,
          bounds,
          activeProjected,
          null,
          readElevation,
        ),
      };
    });
  };

  const handleAltitudeUnitChange = (nextUnit: AltitudeUnit) => {
    submitSeqRef.current += 1;
    setSubmitError(null);
    setDraft((current) => {
      const meters =
        current.altitudeMeters ??
        parseAltitudeInput(current.altitude, current.altitudeUnit)?.meters ??
        null;
      const nextDraft: StatusReadoutDraft = {
        ...current,
        altitudeUnit: nextUnit,
        altitudeMeters: meters,
        altitude:
          meters !== null && Number.isFinite(meters)
            ? formatAltitudeValueForInput(meters, nextUnit)
            : current.altitude,
      };
      if (current.zoomSource === "altitude") {
        return {
          ...nextDraft,
          ...syncLinkedZoomAltitude(
            nextDraft,
            snapshot,
            bounds,
            activeProjected,
            null,
            readElevation,
          ),
        };
      }
      return nextDraft;
    });
  };

  const handleBearingChange = (value: string) => {
    submitSeqRef.current += 1;
    setSubmitError(null);
    clearError("bearing");
    setDraft((current) => ({
      ...current,
      bearing: value,
      dirty: { ...current.dirty, bearing: true },
    }));
  };

  const handlePitchChange = (value: string) => {
    submitSeqRef.current += 1;
    setSubmitError(null);
    clearError("pitch");
    setDraft((current) => {
      const nextDraft: StatusReadoutDraft = {
        ...current,
        pitch: value,
        dirty: { ...current.dirty, pitch: true },
      };
      return {
        ...nextDraft,
        ...syncLinkedZoomAltitude(
          nextDraft,
          snapshot,
          bounds,
          activeProjected,
          null,
          readElevation,
        ),
      };
    });
  };

  const formatFieldError = (error: StatusReadoutFieldError | undefined): string | null => {
    if (!error) return null;
    switch (error.code) {
      case "invalidLongitude":
        return t("statusBar.editor.errors.invalidLongitude");
      case "invalidLatitude":
        return t("statusBar.editor.errors.invalidLatitude");
      case "invalidProjectedCoordinates":
        return t("statusBar.editor.errors.invalidProjectedCoordinates", { crs: error.crs });
      case "unknownEpsg":
        return t("statusBar.editor.errors.unknownEpsg", { crs: error.crs });
      case "invalidCoordinateText":
        return t("statusBar.editor.errors.invalidCoordinateText");
      case "invalidZoom":
        return t("statusBar.editor.errors.invalidZoom", { min: error.min, max: error.max });
      case "invalidAltitude":
        return t("statusBar.editor.errors.invalidAltitude");
      case "altitudeOutOfRange":
        return t("statusBar.editor.errors.altitudeOutOfRange");
      case "terrainElevationUnavailable":
        return t("statusBar.editor.errors.terrainElevationUnavailable");
      case "invalidBearing":
        return t("statusBar.editor.errors.invalidBearing");
      case "invalidPitch":
        return t("statusBar.editor.errors.invalidPitch", { max: error.max });
    }
  };

  const coordsPreferenceChanged =
    draft.coords.format !== coordinateFormat ||
    (draft.coords.format === "epsg" && draft.coords.epsgText.trim() !== String(coordinateEpsgCode));

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (switchingFormat) return;
    setSubmitError(null);
    const seq = ++submitSeqRef.current;

    const needsEpsgValidation =
      draft.coords.format === "epsg" && (draft.dirty.coords || coordsPreferenceChanged);
    const pendingEpsgCode = needsEpsgValidation ? parseEpsgCodeInput(draft.coords.epsgText) : null;
    const pendingEpsgReadout =
      needsEpsgValidation && pendingEpsgCode !== null
        ? activeProjected?.code === pendingEpsgCode
          ? activeProjected
          : await createProjectedReadout(pendingEpsgCode)
        : activeProjected;
    if (seq !== submitSeqRef.current) return;

    // Resolve coordinates BEFORE reading the live camera so an asynchronous
    // projection lookup cannot let the live camera snapshot go stale before
    // altitude-to-zoom conversion.
    let resolvedCenter: [number, number] | null = exactEditedCenterRef.current;
    let preResolvedCoordError: StatusReadoutFieldError | null = null;
    if (draft.dirty.coords && !resolvedCenter) {
      const coordResult = await resolveCoordinateInput(draft.coords, pendingEpsgReadout);
      if (seq !== submitSeqRef.current) return;
      if (coordResult.ok) {
        resolvedCenter = coordResult.center;
      } else {
        preResolvedCoordError = coordResult.error;
      }
    }

    // Read live camera state synchronously right before final validation and
    // altitude-to-zoom conversion so untouched camera fields (such as live
    // pitch or latitude) reflect the current camera.
    const liveSnapshot = readLiveSnapshot(engineRef);
    if (
      liveSnapshot.supportsOrientation !== snapshot.supportsOrientation ||
      liveSnapshot.latitudeScaledAltitude !== snapshot.latitudeScaledAltitude
    ) {
      setSnapshot((prev) => ({
        ...prev,
        supportsOrientation: liveSnapshot.supportsOrientation,
        latitudeScaledAltitude: liveSnapshot.latitudeScaledAltitude,
      }));
    }

    // If orientation editing became unsupported (e.g. a morph to 2D finished
    // while the editor was open) and the user edited bearing or pitch, retain
    // the draft and report the error instead of silently skipping the edit.
    if (liveSnapshot.supportsOrientation === false && (draft.dirty.bearing || draft.dirty.pitch)) {
      setSubmitError(t("statusBar.editor.orientationUnavailable"));
      return;
    }

    const submitSnapshot: StatusReadoutSnapshot =
      liveSnapshot.cameraAltitude !== null
        ? liveSnapshot
        : {
            ...snapshot,
            supportsOrientation: liveSnapshot.supportsOrientation,
          };

    const draftForValidation: StatusReadoutDraft = preResolvedCoordError
      ? { ...draft, dirty: { ...draft.dirty, coords: false } }
      : draft;

    const result = await validateStatusReadoutDraft(
      draftForValidation,
      submitSnapshot,
      bounds,
      pendingEpsgReadout,
      resolvedCenter,
      readElevation,
    );
    if (seq !== submitSeqRef.current) return;

    const nextErrors: Partial<Record<StatusReadoutField, StatusReadoutFieldError>> = result.ok
      ? {}
      : { ...result.errors };
    if (preResolvedCoordError) {
      nextErrors.coords = preResolvedCoordError;
    }

    if (
      needsEpsgValidation &&
      !nextErrors.coords &&
      (pendingEpsgCode === null || pendingEpsgReadout === null)
    ) {
      nextErrors.coords = {
        code: "unknownEpsg",
        crs:
          pendingEpsgCode !== null
            ? `EPSG:${pendingEpsgCode}`
            : draft.coords.epsgText.trim() || "EPSG",
      };
    }

    if (Object.keys(nextErrors).length > 0 || !result.ok) {
      setErrors(nextErrors);
      const firstInvalid = FIELD_ORDER.find((field) => Boolean(nextErrors[field]));
      if (firstInvalid) focusField(firstInvalid);
      return;
    }

    const patch = result.cameraPatch;
    const hasChanges =
      patch.center !== undefined ||
      patch.zoom !== undefined ||
      patch.bearing !== undefined ||
      patch.pitch !== undefined;

    const engine = engineRef?.current;
    if (hasChanges && engine?.isMorphing?.()) {
      setSubmitError(t("statusBar.editor.errors.cameraMorphing"));
      return;
    }

    const formatChanged =
      draft.coords.format !== coordinateFormat ||
      (needsEpsgValidation &&
        draft.coords.format === "epsg" &&
        pendingEpsgCode !== null &&
        pendingEpsgCode !== coordinateEpsgCode);
    if (formatChanged) {
      onChangeCoordinateFormat(
        draft.coords.format,
        draft.coords.format === "epsg" && pendingEpsgCode !== null ? pendingEpsgCode : undefined,
      );
    }

    if (hasChanges) {
      if (engine) {
        engine.flyTo(patch);
      } else {
        const store = useAppStore.getState();
        store.setMapView({
          ...store.mapView,
          ...(patch.center ? { center: patch.center } : {}),
          ...(patch.zoom !== undefined ? { zoom: patch.zoom } : {}),
          ...(patch.bearing !== undefined ? { bearing: patch.bearing } : {}),
          ...(patch.pitch !== undefined ? { pitch: patch.pitch } : {}),
        });
      }
    }
    onClose(true);
  };

  const isGeographicEpsg = draft.coords.format === "epsg" && activeProjected?.geographic === true;
  const showUseMapCrs =
    activeMapEpsg !== null &&
    (draft.coords.format === "epsg"
      ? activeMapEpsg !== draft.coords.epsgCode
      : activeMapEpsg !== 4326 && activeMapEpsg !== 3857);
  const showAltitude = hasEditableCameraAltitude(snapshot);

  const parsedEpsgTextCode =
    draft.coords.format === "epsg" ? parseEpsgCodeInput(draft.coords.epsgText) : null;
  const epsgUnknown =
    draft.coords.format === "epsg" &&
    !resolvingProjection &&
    (parsedEpsgTextCode === null || activeProjected?.code !== parsedEpsgTextCode);

  const coordsErrorText =
    formatFieldError(errors.coords) ??
    (epsgUnknown
      ? t("statusBar.editor.errors.unknownEpsg", {
          crs:
            parsedEpsgTextCode !== null
              ? `EPSG:${parsedEpsgTextCode}`
              : draft.coords.epsgText.trim() || "EPSG",
        })
      : null);
  const zoomErrorText = formatFieldError(errors.zoom);
  const altitudeErrorText = formatFieldError(errors.altitude);
  const bearingErrorText = formatFieldError(errors.bearing);
  const pitchErrorText = formatFieldError(errors.pitch);

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-modal="false"
      aria-label={t("statusBar.editor.title")}
      data-testid="status-readout-editor"
      className="fixed bottom-8 start-2 z-50 w-[min(24rem,calc(100vw-1rem))] rounded-md border bg-popover p-3 text-popover-foreground shadow-lg"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-foreground">{t("statusBar.editor.title")}</h2>
        <button
          type="button"
          onClick={() => onClose(true)}
          aria-label={t("common.close")}
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <form className="space-y-2.5" noValidate onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <Label
              htmlFor={
                draft.coords.format === "dd" || draft.coords.format === "epsg"
                  ? "status-edit-coord-x"
                  : "status-edit-coord-text"
              }
              className="text-xs"
            >
              {t("statusBar.editor.coordinates")}
            </Label>
            <div className="flex items-center gap-1.5">
              {showUseMapCrs && activeMapEpsg !== null ? (
                <button
                  type="button"
                  data-testid="status-edit-use-map-crs"
                  onClick={() => void handleCoordinateFormatChange("epsg", activeMapEpsg)}
                  className="rounded border border-input bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {t("statusBar.editor.useMapCrs", { crs: `EPSG:${activeMapEpsg}` })}
                </button>
              ) : null}
              <Select
                aria-label={t("statusBar.editor.coordinateFormat")}
                data-testid="status-edit-coord-format"
                className="h-7 w-auto min-w-[6.5rem] px-2 text-xs"
                value={draft.coords.format}
                onChange={(event) =>
                  void handleCoordinateFormatChange(event.target.value as CoordinateFormat)
                }
              >
                {COORDINATE_FORMATS.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {t(`statusBar.coordinateFormat.${fmt}`, { code: draft.coords.epsgCode })}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {draft.coords.format === "epsg" ? (
            <div className="flex items-center gap-2">
              <Label
                htmlFor="status-edit-epsg-code"
                className="shrink-0 text-xs text-muted-foreground"
              >
                {t("statusBar.editor.epsgCode")}
              </Label>
              <Input
                id="status-edit-epsg-code"
                data-testid="status-edit-epsg-code"
                type="text"
                inputMode="numeric"
                className="h-7 font-mono text-xs"
                value={draft.coords.epsgText}
                onChange={(event) => handleEpsgTextChange(event.target.value)}
              />
            </div>
          ) : null}

          {draft.coords.format === "dd" || draft.coords.format === "epsg" ? (
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label htmlFor="status-edit-coord-x" className="text-[11px] text-muted-foreground">
                  {draft.coords.format === "dd" || isGeographicEpsg
                    ? t("statusBar.editor.longitude")
                    : t("statusBar.editor.eastingX")}
                </Label>
                <Input
                  ref={coordsXRef}
                  id="status-edit-coord-x"
                  data-testid="status-edit-coord-x"
                  type="text"
                  inputMode="decimal"
                  className="h-7 font-mono text-xs"
                  aria-invalid={Boolean(coordsErrorText) || undefined}
                  aria-describedby={coordsErrorText ? "status-edit-coords-error" : undefined}
                  value={draft.coords.x}
                  onChange={(event) => handleCoordAxisChange("x", event.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="status-edit-coord-y" className="text-[11px] text-muted-foreground">
                  {draft.coords.format === "dd" || isGeographicEpsg
                    ? t("statusBar.editor.latitude")
                    : t("statusBar.editor.northingY")}
                </Label>
                <Input
                  id="status-edit-coord-y"
                  data-testid="status-edit-coord-y"
                  type="text"
                  inputMode="decimal"
                  className="h-7 font-mono text-xs"
                  aria-invalid={Boolean(coordsErrorText) || undefined}
                  aria-describedby={coordsErrorText ? "status-edit-coords-error" : undefined}
                  value={draft.coords.y}
                  onChange={(event) => handleCoordAxisChange("y", event.target.value)}
                />
              </div>
            </div>
          ) : (
            <Input
              ref={coordsTextRef}
              id="status-edit-coord-text"
              data-testid="status-edit-coord-text"
              type="text"
              className="h-7 font-mono text-xs"
              aria-label={t("statusBar.editor.coordinateInput")}
              aria-invalid={Boolean(coordsErrorText) || undefined}
              aria-describedby={coordsErrorText ? "status-edit-coords-error" : undefined}
              value={draft.coords.text}
              onChange={(event) => handleCoordTextChange(event.target.value)}
            />
          )}

          {resolvingProjection ? (
            <p className="text-[11px] text-muted-foreground">
              {t("statusBar.editor.resolvingCrs", { crs: `EPSG:${draft.coords.epsgCode}` })}
            </p>
          ) : null}
          {coordsErrorText ? (
            <p id="status-edit-coords-error" role="alert" className="text-[11px] text-destructive">
              {coordsErrorText}
            </p>
          ) : null}
        </div>

        <div className={cn("grid gap-2", showAltitude ? "grid-cols-2" : "grid-cols-1")}>
          <div className="space-y-1">
            <Label htmlFor="status-edit-zoom" className="text-xs">
              {t("statusBar.editor.zoom")}
            </Label>
            <Input
              ref={zoomRef}
              id="status-edit-zoom"
              data-testid="status-edit-zoom"
              type="text"
              inputMode="decimal"
              className="h-7 font-mono text-xs"
              aria-invalid={Boolean(zoomErrorText) || undefined}
              aria-describedby={zoomErrorText ? "status-edit-zoom-error" : undefined}
              value={draft.zoom}
              onChange={(event) => handleZoomChange(event.target.value)}
            />
            {zoomErrorText ? (
              <p id="status-edit-zoom-error" role="alert" className="text-[11px] text-destructive">
                {zoomErrorText}
              </p>
            ) : null}
          </div>

          {showAltitude ? (
            <div className="space-y-1">
              <Label htmlFor="status-edit-altitude" className="text-xs">
                {t("statusBar.editor.altitude")}
              </Label>
              <div className="flex items-center gap-1">
                <Input
                  ref={altitudeRef}
                  id="status-edit-altitude"
                  data-testid="status-edit-altitude"
                  type="text"
                  inputMode="decimal"
                  className="h-7 min-w-0 flex-1 font-mono text-xs"
                  aria-invalid={Boolean(altitudeErrorText) || undefined}
                  aria-describedby={altitudeErrorText ? "status-edit-altitude-error" : undefined}
                  value={draft.altitude}
                  onChange={(event) => handleAltitudeChange(event.target.value)}
                />
                <Select
                  aria-label={t("statusBar.editor.altitudeUnit")}
                  data-testid="status-edit-altitude-unit"
                  className="h-7 w-16 shrink-0 px-1.5 font-mono text-xs"
                  value={draft.altitudeUnit}
                  onChange={(event) => handleAltitudeUnitChange(event.target.value as AltitudeUnit)}
                >
                  {ALTITUDE_UNITS.map((unit) => (
                    <option key={unit} value={unit}>
                      {unit}
                    </option>
                  ))}
                </Select>
              </div>
              {altitudeErrorText ? (
                <p
                  id="status-edit-altitude-error"
                  role="alert"
                  className="text-[11px] text-destructive"
                >
                  {altitudeErrorText}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="space-y-1">
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="status-edit-bearing" className="text-xs">
                {t("statusBar.editor.bearing")}
              </Label>
              <Input
                ref={bearingRef}
                id="status-edit-bearing"
                data-testid="status-edit-bearing"
                type="text"
                inputMode="decimal"
                disabled={!supportsOrientation}
                className="h-7 font-mono text-xs"
                aria-invalid={Boolean(bearingErrorText) || undefined}
                aria-describedby={bearingErrorText ? "status-edit-bearing-error" : undefined}
                value={draft.bearing}
                onChange={(event) => handleBearingChange(event.target.value)}
              />
              {bearingErrorText ? (
                <p
                  id="status-edit-bearing-error"
                  role="alert"
                  className="text-[11px] text-destructive"
                >
                  {bearingErrorText}
                </p>
              ) : null}
            </div>

            <div className="space-y-1">
              <Label htmlFor="status-edit-pitch" className="text-xs">
                {t("statusBar.editor.pitch")}
              </Label>
              <Input
                ref={pitchRef}
                id="status-edit-pitch"
                data-testid="status-edit-pitch"
                type="text"
                inputMode="decimal"
                disabled={!supportsOrientation}
                className="h-7 font-mono text-xs"
                aria-invalid={Boolean(pitchErrorText) || undefined}
                aria-describedby={pitchErrorText ? "status-edit-pitch-error" : undefined}
                value={draft.pitch}
                onChange={(event) => handlePitchChange(event.target.value)}
              />
              {pitchErrorText ? (
                <p
                  id="status-edit-pitch-error"
                  role="alert"
                  className="text-[11px] text-destructive"
                >
                  {pitchErrorText}
                </p>
              ) : null}
            </div>
          </div>
          {!supportsOrientation ? (
            <p className="text-[11px] text-muted-foreground">
              {t("statusBar.editor.orientationUnavailable")}
            </p>
          ) : null}
        </div>

        {submitError ? (
          <p
            id="status-edit-submit-error"
            data-testid="status-edit-submit-error"
            role="alert"
            className="text-[11px] text-destructive"
          >
            {submitError}
          </p>
        ) : null}

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => onClose(true)}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={
              switchingFormat ||
              (resolvingProjection && (draft.dirty.coords || coordsPreferenceChanged))
            }
          >
            {t("statusBar.editor.apply")}
          </Button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
