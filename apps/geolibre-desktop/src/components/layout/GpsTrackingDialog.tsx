import { updateGeoJsonSourceData } from "@geolibre/map/geojson-source-data";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Feature, FeatureCollection, Position } from "geojson";
import * as maplibregl from "maplibre-gl";
import type { MapEngine } from "@geolibre/map";
import { useAppStore } from "@geolibre/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  ScrollArea,
  Select,
  Separator,
} from "@geolibre/ui";
import {
  Bluetooth,
  Cable,
  Circle,
  Crosshair,
  Download,
  LocateFixed,
  MapPin,
  Maximize2,
  Pause,
  Play,
  Save,
  Square,
  Trash2,
  Unplug,
} from "lucide-react";
import {
  capturePointFeature,
  DEFAULT_GPS_SETTINGS,
  accuracyCircle,
  fixMeetsAccuracy,
  formatAccuracy,
  formatDistance,
  formatDuration,
  formatSpeedKmh,
  formatTrackName,
  GPS_CAPTURE_FLAG,
  type GpsFix,
  type GpsTrackSegments,
  type GpsTrackingSettings,
  isGpsCaptureLayer,
  lineSegments,
  normalizeGpsSettings,
  shouldLogFix,
  trackPointCount,
  trackPreview,
  trackSegmentCount,
  trackStats,
} from "../../lib/gps-tracking";
import {
  loadGpsTrackCheckpointRecord,
  type GpsCheckpointRecordingState,
  type GpsTrackCheckpoint,
  type GpsTrackCheckpointMeta,
} from "../../lib/gps-wake-lock";
import { logGpsFailure } from "../../lib/gps-diagnostics";
import {
  claimGpsRecordingOwnership,
  exportGpsTrackFile,
  GPS_RECORD_LIVE_PROBE_MS,
  hasOtherLiveGpsRecordingTab,
  onGpsTrackRecoveryRequest,
  readOtherGpsRecordingOwner,
  releaseGpsRecordingOwnership,
  saveGpsTrackLayer,
  singletonSegments,
  subscribeLiveGpsRecording,
  takePendingGpsTrackRecovery,
  type GpsTrackRecoveryAction,
} from "../../lib/gps-track-recovery";
import { useGpsBackgroundRecording } from "../../hooks/useGpsBackgroundRecording";
import type { NmeaStreamStats } from "../../lib/nmea";
import {
  androidBluetoothNmeaSupported,
  bluetoothNmeaSupported,
  desktopBleNmeaSupported,
  NMEA_BAUD_RATES,
  serialNmeaSupported,
  tcpNmeaSupported,
} from "../../lib/nmea-source";
import { AndroidBluetoothControls, DesktopBleControls } from "./GpsBluetoothReceiverControls";
import { TcpReceiverControls } from "./GpsTcpReceiverControls";
import { NtripControls } from "./GpsNtripControls";
import { createGpsOverlay, type GpsOverlay } from "../../lib/gps-overlay";
import { engineMarkerMap } from "../../lib/engine-style-map";
import { createAnnotationMarker } from "@geolibre/plugins/annotation-marker";
import { type AnnotationMarker } from "@geolibre/plugins";
import {
  useGpsPositionSource,
  type PositionSource,
  type NmeaTransport,
  type NmeaConnectTarget,
} from "../../hooks/useGpsPositionSource";

interface GpsTrackingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mapControllerRef: React.RefObject<MapEngine | null>;
  /** Bumped when the map engine is (re)created, so map subscriptions re-attach. */
  mapReadyGeneration?: number;
}

/** Transient map sources for the live position overlays (not store layers, so
 * per-fix updates stay off the undo history and the layer-sync loop). */
const ACCURACY_SOURCE = "__gps_accuracy__";
const TRACK_SOURCE = "__gps_track__";
/** Position marker/accuracy blue; readable on light and dark basemaps. */
const GPS_COLOR = "#2563eb";
/** Live track-log line red, matching the field-collection draw color. */
const TRACK_COLOR = "#ef4444";

const GPS_SETTINGS_STORAGE_KEY = "geolibre.gpsTracking.settings";
const EMPTY_FC: FeatureCollection = {
  type: "FeatureCollection",
  features: [],
};

function loadStoredSettings(): GpsTrackingSettings {
  try {
    const raw = window.localStorage.getItem(GPS_SETTINGS_STORAGE_KEY);
    if (raw) return normalizeGpsSettings(JSON.parse(raw));
  } catch {
    // Corrupt or unavailable storage falls through to the defaults.
  }
  return { ...DEFAULT_GPS_SETTINGS };
}

function storeSettings(settings: GpsTrackingSettings): void {
  try {
    window.localStorage.setItem(GPS_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Best-effort persistence; the session keeps the in-memory values.
  }
}

/** The track preview's line coordinates, for the overlay that draws them. */
function neutralTrackLines(segments: GpsTrackSegments): Position[][] {
  return trackPreview(segments).features.flatMap((feature) =>
    feature.geometry.type === "LineString" ? [feature.geometry.coordinates] : [],
  );
}

/** Position marker: a blue dot with a heading arrow, rotated per fix. */
function createMarkerElement(): { root: HTMLDivElement; arrow: HTMLDivElement } {
  const root = document.createElement("div");
  root.style.width = "22px";
  root.style.height = "22px";
  root.style.position = "relative";
  const arrow = document.createElement("div");
  arrow.style.position = "absolute";
  arrow.style.left = "50%";
  arrow.style.top = "-9px";
  arrow.style.transform = "translateX(-50%)";
  arrow.style.width = "0";
  arrow.style.height = "0";
  arrow.style.borderLeft = "6px solid transparent";
  arrow.style.borderRight = "6px solid transparent";
  arrow.style.borderBottom = `9px solid ${GPS_COLOR}`;
  arrow.style.display = "none";
  const dot = document.createElement("div");
  dot.style.position = "absolute";
  dot.style.inset = "3px";
  dot.style.borderRadius = "9999px";
  dot.style.background = GPS_COLOR;
  dot.style.border = "2px solid #ffffff";
  dot.style.boxShadow = "0 0 4px rgba(0, 0, 0, 0.35)";
  root.append(arrow, dot);
  return { root, arrow };
}

/** Lazily (re-)register the overlay sources/layers; heals basemap switches. */
function ensureGpsSources(map: maplibregl.Map): void {
  // addSource/addLayer throw while a replacement style is still loading; skip
  // and let the styledata subscription (or the next fix) register them once
  // the style has settled.
  if (!map.isStyleLoaded()) return;
  if (!map.getSource(ACCURACY_SOURCE)) {
    map.addSource(ACCURACY_SOURCE, { type: "geojson", data: EMPTY_FC });
  }
  if (!map.getLayer(`${ACCURACY_SOURCE}-fill`)) {
    map.addLayer({
      id: `${ACCURACY_SOURCE}-fill`,
      type: "fill",
      source: ACCURACY_SOURCE,
      paint: { "fill-color": GPS_COLOR, "fill-opacity": 0.15 },
    });
  }
  if (!map.getSource(TRACK_SOURCE)) {
    map.addSource(TRACK_SOURCE, { type: "geojson", data: EMPTY_FC });
  }
  if (!map.getLayer(`${TRACK_SOURCE}-line`)) {
    map.addLayer({
      id: `${TRACK_SOURCE}-line`,
      type: "line",
      source: TRACK_SOURCE,
      paint: {
        "line-color": TRACK_COLOR,
        "line-width": 3,
        "line-opacity": 0.9,
      },
    });
  }
}

function setSourceData(
  map: maplibregl.Map,
  sourceId: string,
  data: FeatureCollection | Feature,
): void {
  const src = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
  updateGeoJsonSourceData(src, data);
}

function removeGpsSources(map: maplibregl.Map): void {
  try {
    for (const id of [`${ACCURACY_SOURCE}-fill`, `${TRACK_SOURCE}-line`]) {
      if (map.getLayer(id)) map.removeLayer(id);
    }
    for (const id of [ACCURACY_SOURCE, TRACK_SOURCE]) {
      if (map.getSource(id)) map.removeSource(id);
    }
  } catch {
    // Mid-style-switch the overlays are already gone with the old style;
    // there is nothing left to tear down.
  }
}

type RecordingState = "off" | "recording" | "paused";

/**
 * GPS Tracking (issue #1316): stream a live position onto the map with an
 * accuracy circle and heading marker, optionally keep the map centered, record
 * a timestamped track log with distance/duration stats and min-distance /
 * min-time / accuracy filters, save the track as a layer or export it as
 * GPX/GeoJSON, and capture point features at the current position.
 *
 * Positions come from either the device's own Geolocation API or an external
 * NMEA 0183 receiver on a serial port or Bluetooth (issue #1617). Both produce
 * {@link GpsFix} records, so everything downstream of {@link handleFix} — the
 * marker, the track log, the exports — is identical either way.
 *
 * The live overlays are transient map sources — only saved tracks and captured
 * points become store layers, so per-fix updates never touch undo history.
 */
export function GpsTrackingDialog({
  open,
  onOpenChange,
  mapControllerRef,
  mapReadyGeneration = 0,
}: GpsTrackingDialogProps) {
  const { t } = useTranslation();
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);
  const updateLayer = useAppStore((s) => s.updateLayer);
  const setGpsStatus = useAppStore((s) => s.setGpsStatus);

  const [follow, setFollow] = useState(true);
  const [recording, setRecording] = useState<RecordingState>("off");
  const [lastFix, setLastFix] = useState<GpsFix | null>(null);
  const [fixCount, setFixCount] = useState(0);
  const [capturedCount, setCapturedCount] = useState(0);
  const [settings, setSettings] = useState<GpsTrackingSettings>(loadStoredSettings);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isRecoveredTrack, setIsRecoveredTrack] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  const markerRef = useRef<maplibregl.Marker | null>(null);
  const markerArrowRef = useRef<HTMLDivElement | null>(null);
  // Every other renderer: a projected DOM marker and an SVG overlay over the
  // engine's render surface (#2477). `neutralMarkerRoot` is what rotates with
  // the heading, inside the element the marker positions.
  const neutralMarkerRef = useRef<AnnotationMarker | null>(null);
  const neutralMarkerRoot = useRef<HTMLDivElement | null>(null);
  const neutralOverlayRef = useRef<GpsOverlay | null>(null);
  // The engine the overlay and marker were built on; a renderer swap during a
  // session rebuilds them on the new one.
  const neutralEngineRef = useRef<MapEngine | null>(null);
  // Logged track fixes as pause/resume segments; a ref so the high-frequency
  // watch callback appends in place without re-creating itself, with
  // `fixCount` mirroring the total for renders. Always holds >= 1 segment.
  const fixesRef = useRef<GpsTrackSegments>([[]]);
  const trackRevisionRef = useRef(0);
  const lastFixRef = useRef<GpsFix | null>(null);
  const recordingRef = useRef<RecordingState>("off");
  const startedAtRef = useRef<number | null>(null);
  const sourceRef = useRef<PositionSource>("device");
  // Receiver label belonging to the current recording, preserved across
  // disconnects and only replaced when a receiver connects or the track resets.
  const recordingReceiverLabelRef = useRef<string | null>(null);
  // True once this tab has adopted a non-live checkpoint or recorded fixes of
  // its own, so an idle sibling tab never clears another live tab's checkpoint.
  const ownsCheckpointRef = useRef(false);
  const otherTabRecordingRef = useRef(false);
  // Set when resuming a device checkpoint while the dialog was previously on NMEA,
  // so handleStart() runs on the render after changeSource("device") takes effect.
  const pendingDeviceResumeRef = useRef(false);
  // One-shot guard consumed by the tracking-stop effect so an NMEA-to-device
  // resume transition does not pause the recording on the same effect flush.
  const suppressResumePauseRef = useRef(false);
  const startRecordingGenRef = useRef(0);
  const followRef = useRef(true);
  const settingsRef = useRef(settings);
  // First fix after starting zooms the map in; later fixes only pan.
  const zoomedRef = useRef(false);

  const getCheckpointMeta = useCallback((): GpsTrackCheckpointMeta => {
    const recState: GpsCheckpointRecordingState =
      recordingRef.current === "recording" ? "recording" : "paused";
    return {
      recordingState: recState,
      startedAt: startedAtRef.current ?? fixesRef.current.flat()[0]?.timestamp ?? Date.now(),
      source: sourceRef.current,
      receiverLabel: recordingReceiverLabelRef.current,
      settings: settingsRef.current,
    };
  }, []);

  const { scheduleCheckpoint, flushCheckpoint, clearCheckpoint, reconcileAfterExport } =
    useGpsBackgroundRecording(recording, fixesRef, setFixCount, getCheckpointMeta);

  // Update the ref before the state so a fix arriving between a transition
  // and the re-render is logged (or not) under the new recording state.
  const changeRecording = useCallback((next: RecordingState) => {
    recordingRef.current = next;
    setRecording(next);
  }, []);
  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const getMap = useCallback(() => mapControllerRef.current?.getMap() ?? null, [mapControllerRef]);

  /**
   * Center the map on a fix. The first recenter of a session also zooms in;
   * later ones only pan, so following doesn't fight the user's chosen zoom.
   */
  const recenterOnFix = useCallback(
    (map: maplibregl.Map | null, fix: GpsFix) => {
      if (map) {
        map.easeTo({
          center: [fix.lng, fix.lat],
          duration: 500,
          ...(zoomedRef.current ? {} : { zoom: Math.max(map.getZoom(), 15) }),
        });
      } else {
        const engine = mapControllerRef.current;
        if (!engine) return;
        const view = engine.readView();
        engine.easeToView({
          ...view,
          center: [fix.lng, fix.lat],
          zoom: zoomedRef.current ? view.zoom : Math.max(view.zoom, 15),
        });
      }
      zoomedRef.current = true;
    },
    [mapControllerRef],
  );

  /**
   * Toggle follow mode. The ref moves first so a fix arriving before the
   * re-render doesn't recenter a map the user has just panned away from, and
   * switching it back on recenters immediately instead of leaving the map
   * where it was until the next fix.
   */
  const setFollowMode = useCallback(
    (next: boolean) => {
      followRef.current = next;
      setFollow(next);
      if (!next) return;
      const fix = lastFixRef.current;
      if (fix) recenterOnFix(getMap(), fix);
    },
    [getMap, recenterOnFix],
  );

  const handleFix = useCallback(
    (fix: GpsFix) => {
      lastFixRef.current = fix;
      setLastFix(fix);
      setError(null);
      setGpsStatus({
        lng: fix.lng,
        lat: fix.lat,
        accuracy: fix.accuracy,
        satellites: fix.satellites,
        speed: fix.speed,
        timestamp: fix.timestamp,
      });

      // Log to the track first: which fixes belong in the recording must not
      // depend on whether the map object happens to be available right now.
      let logged = false;
      if (recordingRef.current === "recording") {
        // Verify that no sibling tab holds the storage ownership lease before
        // logging fixes or writing to the shared checkpoint slot.
        if (readOtherGpsRecordingOwner() !== null) {
          otherTabRecordingRef.current = true;
          ownsCheckpointRef.current = false;
          changeRecording("off");
          setNotice(t("gps.otherTabRecording"));
        } else {
          const segment = fixesRef.current[fixesRef.current.length - 1];
          const prev = segment[segment.length - 1] ?? null;
          if (shouldLogFix(prev, fix, settingsRef.current)) {
            if (!claimGpsRecordingOwnership()) {
              const foreign = readOtherGpsRecordingOwner() !== null;
              otherTabRecordingRef.current = foreign;
              if (foreign) {
                ownsCheckpointRef.current = false;
                changeRecording("off");
              }
              setNotice(t(foreign ? "gps.otherTabRecording" : "gps.recoveryStorageUpdateFailed"));
            } else {
              segment.push(fix);
              trackRevisionRef.current += 1;
              ownsCheckpointRef.current = true;
              scheduleCheckpoint(fixesRef.current);
              setFixCount((n) => n + 1);
              logged = true;
            }
          }
        }
      }

      const map = getMap();
      if (map) {
        // A renderer swap from another engine leaves its overlay behind.
        if (neutralEngineRef.current) {
          neutralMarkerRef.current?.remove();
          neutralMarkerRef.current = null;
          neutralMarkerRoot.current = null;
          neutralOverlayRef.current?.remove();
          neutralOverlayRef.current = null;
          neutralEngineRef.current = null;
          // The new map's track source starts empty: draw the whole track.
          logged = true;
        }
        const hadTrackSource = Boolean(map.getSource(TRACK_SOURCE));
        ensureGpsSources(map);
        setSourceData(map, ACCURACY_SOURCE, accuracyCircle(fix));
        // Redraw the track when a fix was logged or the track source was just
        // created (for example after resuming a recovered recording).
        if (logged || (!hadTrackSource && lineSegments(fixesRef.current).length > 0)) {
          setSourceData(map, TRACK_SOURCE, trackPreview(fixesRef.current));
        }
        if (!markerRef.current) {
          const { root, arrow } = createMarkerElement();
          markerArrowRef.current = arrow;
          markerRef.current = new maplibregl.Marker({
            element: root,
            rotationAlignment: "map",
            pitchAlignment: "map",
          })
            .setLngLat([fix.lng, fix.lat])
            .addTo(map);
        } else {
          markerRef.current.setLngLat([fix.lng, fix.lat]);
        }
        if (markerArrowRef.current) {
          markerArrowRef.current.style.display = fix.heading != null ? "block" : "none";
        }
        if (fix.heading != null) markerRef.current.setRotation(fix.heading);

        if (followRef.current) recenterOnFix(map, fix);
      } else {
        const engine = mapControllerRef.current;
        if (engine?.getRenderSurface()) {
          if (neutralEngineRef.current !== engine) {
            // Nor may a MapLibre marker from before a swap outlive its map.
            markerRef.current?.remove();
            markerRef.current = null;
            neutralMarkerRef.current?.remove();
            neutralMarkerRef.current = null;
            neutralOverlayRef.current?.remove();
            neutralOverlayRef.current = null;
            neutralEngineRef.current = engine;
            // The rebuilt overlay starts from the whole track, not this fix.
            logged = true;
          }
          neutralOverlayRef.current ??= createGpsOverlay(engine, {
            accuracy: GPS_COLOR,
            track: TRACK_COLOR,
          });
          const overlay = neutralOverlayRef.current;
          overlay?.setAccuracy(accuracyCircle(fix).geometry.coordinates[0]);
          if (logged) overlay?.setTrack(neutralTrackLines(fixesRef.current));
          if (!neutralMarkerRef.current) {
            const host = engineMarkerMap(engine);
            if (host) {
              const { root, arrow } = createMarkerElement();
              markerArrowRef.current = arrow;
              neutralMarkerRoot.current = root;
              const element = document.createElement("div");
              // Above the track overlay, and transparent to the pointer so a
              // drag that starts on it still pans the map.
              element.style.zIndex = "5";
              element.style.pointerEvents = "none";
              element.append(root);
              neutralMarkerRef.current = createAnnotationMarker(host, {
                element,
                anchor: "center",
              });
            }
          }
          neutralMarkerRef.current?.setLngLat([fix.lng, fix.lat]);
          if (markerArrowRef.current)
            markerArrowRef.current.style.display = fix.heading != null ? "block" : "none";
          // The heading is a compass bearing; on screen it turns with the map.
          const bearing = engine.getRenderSurface()?.getBearing() ?? 0;
          if (neutralMarkerRoot.current)
            neutralMarkerRoot.current.style.transform =
              fix.heading != null ? `rotate(${fix.heading - bearing}deg)` : "";
          if (followRef.current) recenterOnFix(null, fix);
        }
      }
    },
    [changeRecording, getMap, mapControllerRef, recenterOnFix, scheduleCheckpoint, setGpsStatus, t],
  );

  const clearNotice = useCallback(() => setNotice(null), []);
  const {
    tracking,
    source,
    baudRate,
    nmeaLabel,
    nmeaStats,
    connecting,
    ntrip,
    nmeaHasCorrections,
    updateBaudRate,
    changeSource,
    canTrack,
    handleStart,
    handleStop,
    connectNmea,
    disconnectNmea,
  } = useGpsPositionSource({ onFix: handleFix, onError: setError, onActivity: clearNotice });

  const canTrackRef = useRef(canTrack);
  useEffect(() => {
    sourceRef.current = source;
    startRecordingGenRef.current += 1;
  }, [source]);
  useEffect(() => {
    canTrackRef.current = canTrack;
    if (!canTrack) startRecordingGenRef.current += 1;
  }, [canTrack]);
  // If resuming a device checkpoint while switching from NMEA, start tracking
  // as soon as the source flip commits; if device geolocation is unavailable,
  // pause explicitly so the dialog never stays stuck in "recording" with no source.
  useEffect(() => {
    if (!pendingDeviceResumeRef.current) return;
    if (source !== "device") return;
    pendingDeviceResumeRef.current = false;
    if (canTrack) {
      suppressResumePauseRef.current = true;
      if (!tracking) handleStart();
    } else if (recordingRef.current === "recording") {
      changeRecording("paused");
    }
  }, [source, canTrack, tracking, handleStart, changeRecording]);
  // Preserve the recording's saved receiver label across disconnects; only
  // update when an NMEA receiver actively connects.
  useEffect(() => {
    if (nmeaLabel) recordingReceiverLabelRef.current = nmeaLabel;
  }, [nmeaLabel]);

  // Listen in real time for sibling tabs starting or stopping GPS recordings
  // so a second tab blocks concurrent recording before any fix overwrites storage.
  useEffect(() => {
    return subscribeLiveGpsRecording((active) => {
      otherTabRecordingRef.current = active;
      if (active && recordingRef.current === "off") {
        setNotice(t("gps.otherTabRecording"));
      } else if (!active) {
        setNotice((prev) => (prev === t("gps.otherTabRecording") ? null : prev));
      }
    });
  }, [t]);

  // The first fix of every tracking session zooms in, whichever source it came
  // from; later fixes only pan.
  useEffect(() => {
    if (tracking) zoomedRef.current = false;
  }, [tracking]);

  // Ensure the non-MapLibre SVG overlay belongs to the current engine, tearing
  // down and recreating it whenever the renderer swaps (even while paused).
  const ensureNeutralOverlay = useCallback((engine: MapEngine): GpsOverlay | null => {
    if (neutralEngineRef.current !== engine) {
      markerRef.current?.remove();
      markerRef.current = null;
      neutralMarkerRef.current?.remove();
      neutralMarkerRef.current = null;
      neutralMarkerRoot.current = null;
      neutralOverlayRef.current?.remove();
      neutralOverlayRef.current = null;
      neutralEngineRef.current = engine;
    }
    neutralOverlayRef.current ??= createGpsOverlay(engine, {
      accuracy: GPS_COLOR,
      track: TRACK_COLOR,
    });
    return neutralOverlayRef.current;
  }, []);

  // Map subscriptions while tracking. Manual panning turns follow mode off,
  // QGIS-style, so the map stays where the user dragged it instead of snapping
  // back on the next fix; the styledata listener re-registers the overlay
  // sources after a basemap switch (map.setStyle wipes custom sources) and
  // re-seeds them from the recorded fixes. The map may not be mounted yet when
  // tracking starts, so retry until it is rather than silently skipping the
  // subscriptions for the whole session.
  useEffect(() => {
    if (!tracking) return;
    const onDragStart = () => setFollowMode(false);
    // Gated on the source actually being gone, so the frequent styledata
    // events fired by ordinary style mutations cost one getSource() check.
    const onStyleData = () => {
      const m = getMap();
      if (!m || m.getSource(TRACK_SOURCE)) return;
      ensureGpsSources(m);
      const fix = lastFixRef.current;
      if (fix) setSourceData(m, ACCURACY_SOURCE, accuracyCircle(fix));
      setSourceData(m, TRACK_SOURCE, trackPreview(fixesRef.current));
    };
    let map: maplibregl.Map | null = null;
    let timer: number | undefined;
    let detachDrag = () => {};
    const attach = () => {
      map = getMap();
      if (map) {
        map.on("dragstart", onDragStart);
        map.on("styledata", onStyleData);
        if (lineSegments(fixesRef.current).length > 0) {
          ensureGpsSources(map);
          setSourceData(map, TRACK_SOURCE, trackPreview(fixesRef.current));
        }
        return;
      }
      // Another renderer: a press that moves on the map is a drag.
      const container = mapControllerRef.current?.getRenderSurface()?.getContainer();
      if (container) {
        const engine = mapControllerRef.current;
        if (engine && lineSegments(fixesRef.current).length > 0) {
          ensureNeutralOverlay(engine)?.setTrack(neutralTrackLines(fixesRef.current));
        }
        let start: { x: number; y: number } | null = null;
        // Only a press on the map itself, not on a control inside the same
        // container (a zoom widget, a plugin panel's slider).
        const canvas = mapControllerRef.current?.getRenderSurface()?.getCanvas();
        // The canvas's own wrapper (the SDK's view surface) takes the press on
        // some engines; the controls sit outside it.
        const surfaceElement = canvas?.parentElement !== container ? canvas?.parentElement : null;
        const onDown = (event: PointerEvent) => {
          const target = event.target as Node | null;
          const onMap =
            target === canvas || (!!surfaceElement && !!target && surfaceElement.contains(target));
          start = onMap ? { x: event.clientX, y: event.clientY } : null;
        };
        const onMove = (event: PointerEvent) => {
          if (!start || !event.buttons) return;
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) return;
          start = null;
          onDragStart();
        };
        const onUp = () => {
          start = null;
        };
        container.addEventListener("pointerdown", onDown);
        container.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        detachDrag = () => {
          container.removeEventListener("pointerdown", onDown);
          container.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
        };
        return;
      }
      timer = window.setTimeout(attach, 500);
    };
    attach();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      detachDrag();
      map?.off("dragstart", onDragStart);
      map?.off("styledata", onStyleData);
    };
    // `mapReadyGeneration`: a renderer swap mid-session re-attaches to the new
    // map, as the ref alone does not re-run this effect.
  }, [tracking, getMap, mapControllerRef, ensureNeutralOverlay, setFollowMode, mapReadyGeneration]);

  const drawTrackOnMap = useCallback(() => {
    const drawable = lineSegments(fixesRef.current).length > 0;
    const map = getMap();
    if (map) {
      if (drawable) {
        ensureGpsSources(map);
        setSourceData(map, TRACK_SOURCE, trackPreview(fixesRef.current));
      } else {
        setSourceData(map, TRACK_SOURCE, EMPTY_FC);
      }
      return;
    }
    const engine = mapControllerRef.current;
    if (engine?.getRenderSurface()) {
      if (drawable) {
        ensureNeutralOverlay(engine)?.setTrack(neutralTrackLines(fixesRef.current));
      } else {
        neutralOverlayRef.current?.setTrack([]);
      }
    }
  }, [getMap, mapControllerRef, ensureNeutralOverlay]);

  // Keep a paused or recovered track visible on the map while live GPS
  // tracking is off (handleFix already draws on every logged fix while live).
  useEffect(() => {
    if (tracking || recording === "off" || fixCount < 2) return;
    drawTrackOnMap();
    const map = getMap();
    if (!map) return;
    const onStyleData = () => {
      if (!map.getSource(TRACK_SOURCE)) drawTrackOnMap();
    };
    map.on("styledata", onStyleData);
    return () => {
      map.off("styledata", onStyleData);
    };
  }, [tracking, recording, fixCount, drawTrackOnMap, getMap, mapReadyGeneration]);

  const clearPositionArtifacts = useCallback(() => {
    markerRef.current?.remove();
    markerRef.current = null;
    markerArrowRef.current = null;
    neutralMarkerRef.current?.remove();
    neutralMarkerRef.current = null;
    neutralMarkerRoot.current = null;
    const map = getMap();
    if (map) setSourceData(map, ACCURACY_SOURCE, EMPTY_FC);
    neutralOverlayRef.current?.setAccuracy(null);
  }, [getMap]);

  const clearMapArtifacts = useCallback(() => {
    clearPositionArtifacts();
    neutralOverlayRef.current?.remove();
    neutralOverlayRef.current = null;
    neutralEngineRef.current = null;
    const map = getMap();
    if (map) removeGpsSources(map);
  }, [clearPositionArtifacts, getMap]);

  // When tracking stops, clear the live marker/accuracy circle and status-bar
  // readout, while keeping any paused/recovered track line drawn until saved
  // or discarded.
  const wasTrackingRef = useRef(false);
  useEffect(() => {
    const wasTracking = wasTrackingRef.current;
    wasTrackingRef.current = tracking;
    const suppressPause = suppressResumePauseRef.current;
    suppressResumePauseRef.current = false;
    if (tracking) return;
    if (recordingRef.current === "off" || lineSegments(fixesRef.current).length === 0) {
      clearMapArtifacts();
    } else {
      clearPositionArtifacts();
    }
    setGpsStatus(null);
    setLastFix(null);
    lastFixRef.current = null;
    if (
      wasTracking &&
      !suppressPause &&
      !pendingDeviceResumeRef.current &&
      recordingRef.current === "recording"
    ) {
      changeRecording("paused");
    }
  }, [tracking, clearMapArtifacts, clearPositionArtifacts, setGpsStatus, changeRecording]);

  // Apply a recovered checkpoint handed off from the startup recovery dialog
  // or adopted on mount after confirming no sibling tab owns it.
  const applyRecovery = useCallback(
    (checkpoint: GpsTrackCheckpoint, action: GpsTrackRecoveryAction) => {
      // Invalidate any in-flight Record probe so it cannot later wipe this
      // adopted track.
      startRecordingGenRef.current += 1;
      if (readOtherGpsRecordingOwner() !== null || !claimGpsRecordingOwnership()) {
        const foreign = readOtherGpsRecordingOwner() !== null;
        otherTabRecordingRef.current = foreign;
        setNotice(t(foreign ? "gps.otherTabRecording" : "gps.recoveryStorageUpdateFailed"));
        return;
      }
      const cloned = checkpoint.segments.map((seg) => [...seg]);
      const count = trackPointCount(cloned);
      fixesRef.current = cloned.length > 0 ? cloned : [[]];
      trackRevisionRef.current += 1;
      ownsCheckpointRef.current = true;
      startedAtRef.current = checkpoint.startedAt;
      sourceRef.current = checkpoint.source;
      recordingReceiverLabelRef.current = checkpoint.receiverLabel;
      setIsRecoveredTrack(true);
      setConfirmingDiscard(false);
      if (checkpoint.settings) {
        const restoredSettings = normalizeGpsSettings(checkpoint.settings);
        settingsRef.current = restoredSettings;
        setSettings(restoredSettings);
      }
      setFixCount(count);
      drawTrackOnMap();
      if (checkpoint.source === "nmea") {
        changeSource("nmea");
        changeRecording("paused");
        flushCheckpoint(fixesRef.current);
        setNotice(
          t(action === "resume" ? "gps.recoveredReconnectNmea" : "gps.recoveredBanner", {
            count,
          }),
        );
        return;
      }
      const switchingFromNmea = source !== "device";
      if (action === "resume" && switchingFromNmea) {
        // Set before changeSource("device") drops tracking so the tracking-stop
        // effect does not pause the resumed device recording mid-transition.
        pendingDeviceResumeRef.current = true;
      }
      changeSource("device");
      if (action === "resume") {
        const segments = fixesRef.current;
        if (segments[segments.length - 1].length > 0) segments.push([]);
        changeRecording("recording");
        flushCheckpoint(fixesRef.current);
        if (!switchingFromNmea && !tracking) {
          handleStart();
        }
        setNotice(t("gps.recoveredResumed", { count }));
      } else {
        changeRecording("paused");
        flushCheckpoint(fixesRef.current);
        setNotice(t("gps.recoveredBanner", { count }));
      }
    },
    [
      source,
      changeSource,
      changeRecording,
      drawTrackOnMap,
      flushCheckpoint,
      tracking,
      handleStart,
      t,
    ],
  );

  const applyRecoveryRef = useRef(applyRecovery);
  useLayoutEffect(() => {
    applyRecoveryRef.current = applyRecovery;
  }, [applyRecovery]);

  useEffect(() => {
    let cancelled = false;
    const consumePending = (): boolean => {
      const pending = takePendingGpsTrackRecovery();
      if (!pending) return false;
      applyRecoveryRef.current(pending.checkpoint, pending.action);
      return true;
    };
    const unsubscribe = onGpsTrackRecoveryRequest(() => {
      consumePending();
    });
    if (!consumePending()) {
      // Check live-tab ownership before adopting a checkpoint from storage so
      // opening GPS in a second tab never overwrites an active recording tab.
      const stored = loadGpsTrackCheckpointRecord();
      if (stored) {
        void hasOtherLiveGpsRecordingTab()
          .then((otherLive) => {
            if (cancelled || recordingRef.current !== "off" || trackRevisionRef.current !== 0) {
              return;
            }
            if (otherLive || readOtherGpsRecordingOwner() !== null) {
              otherTabRecordingRef.current = true;
              setNotice(t("gps.otherTabRecording"));
              return;
            }
            const latest = loadGpsTrackCheckpointRecord();
            if (latest) applyRecoveryRef.current(latest, "review");
          })
          .catch((error) => {
            logGpsFailure("GPS: checking live-tab checkpoint ownership failed", error, "warning");
            if (cancelled || recordingRef.current !== "off" || trackRevisionRef.current !== 0) {
              return;
            }
            otherTabRecordingRef.current = true;
            setNotice(t("gps.otherTabRecording"));
          });
      }
    }
    return () => {
      cancelled = true;
      startRecordingGenRef.current += 1;
      unsubscribe();
    };
  }, [t]);

  // Full teardown on unmount (the component normally stays mounted for the
  // whole session; this covers shell re-composition).
  useEffect(
    () => () => {
      releaseGpsRecordingOwnership();
      clearMapArtifacts();
      useAppStore.getState().setGpsStatus(null);
    },
    [clearMapArtifacts],
  );

  const updateSettings = useCallback((patch: Partial<GpsTrackingSettings>) => {
    setSettings((prev) => {
      const next = normalizeGpsSettings({ ...prev, ...patch });
      storeSettings(next);
      return next;
    });
  }, []);

  const clearTrack = useCallback(
    (options?: { clearStorage?: boolean; releaseOwnership?: boolean }): boolean => {
      const shouldClearStorage = options?.clearStorage ?? ownsCheckpointRef.current;
      const shouldReleaseOwnership = options?.releaseOwnership ?? shouldClearStorage;
      pendingDeviceResumeRef.current = false;
      suppressResumePauseRef.current = false;
      fixesRef.current = [[]];
      startedAtRef.current = null;
      recordingReceiverLabelRef.current = null;
      trackRevisionRef.current += 1;
      setIsRecoveredTrack(false);
      setConfirmingDiscard(false);
      let storageCleared = true;
      if (shouldClearStorage) {
        storageCleared = clearCheckpoint();
        ownsCheckpointRef.current = !storageCleared;
      }
      if (shouldReleaseOwnership) {
        releaseGpsRecordingOwnership();
      }
      setFixCount(0);
      const map = getMap();
      if (map) setSourceData(map, TRACK_SOURCE, EMPTY_FC);
      neutralOverlayRef.current?.setTrack([]);
      return storageCleared;
    },
    [getMap, clearCheckpoint],
  );

  const beginRecording = useCallback(() => {
    if (readOtherGpsRecordingOwner() !== null || !claimGpsRecordingOwnership()) {
      const foreign = readOtherGpsRecordingOwner() !== null;
      otherTabRecordingRef.current = foreign;
      setNotice(t(foreign ? "gps.otherTabRecording" : "gps.recoveryStorageUpdateFailed"));
      return;
    }
    clearTrack({ clearStorage: ownsCheckpointRef.current, releaseOwnership: false });
    startedAtRef.current = Date.now();
    recordingReceiverLabelRef.current = sourceRef.current === "nmea" ? nmeaLabel : null;
    changeRecording("recording");
    setNotice(null);
    if (!tracking) handleStart();
  }, [clearTrack, nmeaLabel, changeRecording, tracking, handleStart, t]);

  const handleStartRecording = useCallback(() => {
    if (!canTrack) return;
    // Re-probe whenever another tab was reported active or holds an ownership
    // claim, or when an unowned checkpoint exists in storage.
    const hasOtherOwner = readOtherGpsRecordingOwner() !== null;
    const hasUnownedCheckpoint = !ownsCheckpointRef.current && loadGpsTrackCheckpointRecord();
    if (otherTabRecordingRef.current || hasOtherOwner || hasUnownedCheckpoint) {
      const gen = ++startRecordingGenRef.current;
      const startRevision = trackRevisionRef.current;
      const startSource = sourceRef.current;
      const isStale = () =>
        gen !== startRecordingGenRef.current ||
        recordingRef.current !== "off" ||
        trackRevisionRef.current !== startRevision ||
        sourceRef.current !== startSource ||
        !canTrackRef.current;
      void hasOtherLiveGpsRecordingTab(GPS_RECORD_LIVE_PROBE_MS)
        .then((otherLive) => {
          if (isStale()) return;
          if (otherLive || readOtherGpsRecordingOwner() !== null) {
            otherTabRecordingRef.current = true;
            setNotice(t("gps.otherTabRecording"));
            return;
          }
          otherTabRecordingRef.current = false;
          // If an unrecovered checkpoint sits in storage, adopt it in review
          // mode so the user explicitly decides whether to resume, save,
          // export, or discard it rather than silently overwriting it.
          const unowned = !ownsCheckpointRef.current ? loadGpsTrackCheckpointRecord() : null;
          if (unowned) {
            applyRecoveryRef.current(unowned, "review");
            return;
          }
          beginRecording();
        })
        .catch((error) => {
          logGpsFailure("GPS: checking live-tab recording ownership failed", error, "warning");
          if (isStale()) return;
          otherTabRecordingRef.current = true;
          setNotice(t("gps.otherTabRecording"));
        });
      return;
    }
    beginRecording();
  }, [canTrack, beginRecording, t]);

  const handleDiscardTrack = useCallback(() => {
    if (ownsCheckpointRef.current && !clearCheckpoint()) {
      setConfirmingDiscard(false);
      setNotice(t("gps.recoveryStorageUpdateFailed"));
      return;
    }
    const releaseOwnership = ownsCheckpointRef.current;
    ownsCheckpointRef.current = false;
    clearTrack({ clearStorage: false, releaseOwnership });
    changeRecording("off");
    setNotice(null);
  }, [clearCheckpoint, clearTrack, changeRecording, t]);

  const handleResumeRecording = useCallback(() => {
    if (!canTrack) return;
    setConfirmingDiscard(false);
    // A pause/resume boundary starts a new segment, so the stretch travelled
    // while paused is never drawn or measured as if it had been walked.
    const segments = fixesRef.current;
    if (segments[segments.length - 1].length > 0) segments.push([]);
    changeRecording("recording");
    if (!tracking) handleStart();
  }, [canTrack, changeRecording, tracking, handleStart]);

  const trackName = useCallback(
    () => formatTrackName(fixesRef.current, t("gps.trackLayerName")),
    [t],
  );

  const handleSaveTrack = useCallback(() => {
    if (lineSegments(fixesRef.current).length === 0) return;
    setConfirmingDiscard(false);
    const name = trackName();
    const omittedSingletons = singletonSegments(fixesRef.current);
    saveGpsTrackLayer(fixesRef.current, name, { addGeoJsonLayer, updateLayer });
    if (omittedSingletons.length > 0) {
      // Retain 1-point segments omitted by lineSegments() in memory and storage
      // so no recorded fix is silently lost on save.
      fixesRef.current = omittedSingletons.map((seg) => [...seg]);
      trackRevisionRef.current += 1;
      const remainingCount = trackPointCount(fixesRef.current);
      setFixCount(remainingCount);
      drawTrackOnMap();
      changeRecording("paused");
      flushCheckpoint(fixesRef.current);
      setNotice(t("gps.recoveryRemainingSingletons", { count: remainingCount }));
      return;
    }
    const cleared = clearTrack();
    changeRecording("off");
    setNotice(cleared ? t("gps.trackSaved", { name }) : t("gps.recoveryStorageUpdateFailed"));
  }, [
    trackName,
    addGeoJsonLayer,
    updateLayer,
    drawTrackOnMap,
    changeRecording,
    flushCheckpoint,
    clearTrack,
    t,
  ]);

  const handleExportTrack = useCallback(
    async (format: "gpx" | "geojson") => {
      if (lineSegments(fixesRef.current).length === 0) return;
      const exportRevision = trackRevisionRef.current;
      const name = trackName();
      const result = await exportGpsTrackFile(fixesRef.current, name, format);
      if (result === "exported") {
        const reconciled = reconcileAfterExport(trackRevisionRef.current === exportRevision);
        setNotice(reconciled ? t("gps.trackExported") : t("gps.recoveryStorageUpdateFailed"));
      } else if (result === "downloaded") {
        setNotice(t("gps.trackDownloaded"));
      } else if (result === "cancelled") {
        setNotice(t("gps.exportCancelled"));
      } else {
        setNotice(t("gps.exportFailed"));
      }
    },
    [trackName, t, reconcileAfterExport],
  );

  const handleCapturePoint = useCallback(() => {
    const fix = lastFixRef.current;
    if (!fix) return;
    if (!fixMeetsAccuracy(fix, settingsRef.current)) {
      setNotice(
        t("gps.captureBlocked", {
          accuracy: formatAccuracy(fix.accuracy, t("gps.notAvailable")),
          max: settingsRef.current.maxAccuracyM,
        }),
      );
      return;
    }
    // Read live state so captures after a layer rename/removal stay correct.
    const state = useAppStore.getState();
    let layer = state.layers.find((l) => isGpsCaptureLayer(l));
    if (!layer) {
      const id = state.addGeoJsonLayer(t("gps.captureLayerName"), {
        type: "FeatureCollection",
        features: [],
      });
      state.updateLayer(id, { metadata: { [GPS_CAPTURE_FLAG]: true } });
      layer = useAppStore.getState().layers.find((l) => l.id === id);
    }
    if (!layer) return;
    const fc = layer.geojson ?? { type: "FeatureCollection" as const, features: [] };
    useAppStore.getState().updateLayer(layer.id, {
      geojson: {
        type: "FeatureCollection",
        features: [...fc.features, capturePointFeature(fix)],
      },
    });
    setCapturedCount((n) => n + 1);
    setNotice(t("gps.pointCaptured", { layer: layer.name }));
  }, [t]);

  const stats = trackStats(fixesRef.current);
  const segmentCount = trackSegmentCount(fixesRef.current);
  // `fixCount` in the guard keeps this recomputed as fixes arrive.
  const canSaveTrack = fixCount >= 2 && lineSegments(fixesRef.current).length > 0;
  const showPanel = tracking && !open;

  return (
    <>
      {showPanel && (
        <FloatingPanel
          fix={lastFix}
          recording={recording}
          stats={stats}
          capturedCount={capturedCount}
          follow={follow}
          // Flip the ref, not the rendered `follow`: a drag that has just
          // turned follow off updates the ref synchronously but the state only
          // on the next render, so `!follow` could re-disable it instead.
          onToggleFollow={() => setFollowMode(!followRef.current)}
          onCapture={handleCapturePoint}
          onPause={() => changeRecording("paused")}
          onResume={handleResumeRecording}
          onOpen={() => onOpenChange(true)}
        />
      )}

      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t("gps.title")}</DialogTitle>
            <DialogDescription>{t("gps.description")}</DialogDescription>
          </DialogHeader>

          <ScrollArea className="max-h-[65vh] pe-3">
            <div className="space-y-4 py-1">
              {/* Position source */}
              <div className="space-y-2">
                <Label htmlFor="gps-source">{t("gps.source")}</Label>
                <Select
                  id="gps-source"
                  value={source}
                  onChange={(e) => changeSource(e.target.value as PositionSource)}
                >
                  <option value="device">{t("gps.sourceDevice")}</option>
                  <option value="nmea">{t("gps.sourceNmea")}</option>
                </Select>
                {source === "nmea" && (
                  <NmeaControls
                    baudRate={baudRate}
                    onBaudRateChange={updateBaudRate}
                    connecting={connecting}
                    connectedLabel={nmeaLabel}
                    stats={nmeaStats}
                    onConnect={(transport, device) => void connectNmea(transport, device)}
                  />
                )}
                {source === "nmea" && nmeaLabel && nmeaHasCorrections && (
                  <NtripControls
                    config={ntrip.settings.config}
                    onConfigChange={ntrip.setConfig}
                    status={ntrip.status}
                    onStart={ntrip.start}
                    onStop={ntrip.stop}
                  />
                )}
              </div>

              <Separator />

              {/* Live position */}
              <div className="space-y-2">
                {tracking ? (
                  <>
                    <FixReadout fix={lastFix} />
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={follow}
                        onChange={(e) => setFollowMode(e.target.checked)}
                      />
                      {t("gps.follow")}
                    </label>
                    <Button variant="outline" className="w-full" onClick={handleStop}>
                      {source === "nmea" ? (
                        <Unplug className="me-2 h-4 w-4" />
                      ) : (
                        <Square className="me-2 h-4 w-4" />
                      )}
                      {source === "nmea" ? t("gps.nmeaDisconnect") : t("gps.stop")}
                    </Button>
                  </>
                ) : source === "device" ? (
                  <Button className="w-full" onClick={handleStart}>
                    <LocateFixed className="me-2 h-4 w-4" />
                    {t("gps.start")}
                  </Button>
                ) : (
                  <p className="rounded-md bg-muted p-2 text-sm text-muted-foreground">
                    {t("gps.nmeaNotConnected")}
                  </p>
                )}
              </div>

              <Separator />

              {/* Track log */}
              <div className="space-y-2">
                <Label>{t("gps.trackLog")}</Label>
                {recording !== "off" && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-md bg-muted p-2 text-sm tabular-nums">
                    <span>{t("gps.points", { count: fixCount })}</span>
                    {segmentCount > 1 && <span>{t("gps.segments", { count: segmentCount })}</span>}
                    <span>{formatDistance(stats.distanceM)}</span>
                    <span>{formatDuration(stats.durationS)}</span>
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  {recording === "off" && (
                    <Button size="sm" disabled={!canTrack} onClick={handleStartRecording}>
                      <Circle className="me-1 h-3.5 w-3.5 fill-red-500 text-red-500" />
                      {t("gps.record")}
                    </Button>
                  )}
                  {recording === "recording" && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setConfirmingDiscard(false);
                        changeRecording("paused");
                      }}
                    >
                      <Pause className="me-1 h-3.5 w-3.5" />
                      {t("gps.pause")}
                    </Button>
                  )}
                  {recording === "paused" && (
                    <Button size="sm" disabled={!canTrack} onClick={handleResumeRecording}>
                      <Play className="me-1 h-3.5 w-3.5" />
                      {t("gps.resume")}
                    </Button>
                  )}
                  {recording !== "off" && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canSaveTrack}
                        onClick={handleSaveTrack}
                      >
                        <Save className="me-1 h-3.5 w-3.5" />
                        {t("gps.saveTrack")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canSaveTrack}
                        onClick={() => {
                          setConfirmingDiscard(false);
                          void handleExportTrack("gpx");
                        }}
                      >
                        <Download className="me-1 h-3.5 w-3.5" />
                        {t("gps.exportGpx")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canSaveTrack}
                        onClick={() => {
                          setConfirmingDiscard(false);
                          void handleExportTrack("geojson");
                        }}
                      >
                        <Download className="me-1 h-3.5 w-3.5" />
                        {t("gps.exportGeojson")}
                      </Button>
                      {isRecoveredTrack && confirmingDiscard ? (
                        <>
                          <Button size="sm" variant="destructive" onClick={handleDiscardTrack}>
                            <Trash2 className="me-1 h-3.5 w-3.5" />
                            {t("gps.confirmDiscard")}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setConfirmingDiscard(false)}
                          >
                            {t("common.cancel")}
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            if (isRecoveredTrack) setConfirmingDiscard(true);
                            else handleDiscardTrack();
                          }}
                        >
                          <Trash2 className="me-1 h-3.5 w-3.5" />
                          {t("gps.discard")}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </div>

              <Separator />

              {/* Capture */}
              <div className="space-y-2">
                <Label>{t("gps.capture")}</Label>
                <Button
                  variant="outline"
                  className="w-full"
                  disabled={!lastFix}
                  onClick={handleCapturePoint}
                >
                  <MapPin className="me-2 h-4 w-4" />
                  {t("gps.capturePoint")}
                </Button>
                {capturedCount > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {t("gps.captured", { count: capturedCount })}
                  </p>
                )}
              </div>

              <Separator />

              {/* Settings */}
              <div className="space-y-2">
                <Label>{t("gps.settings")}</Label>
                <div className="grid grid-cols-3 gap-2">
                  <SettingField
                    id="gps-min-distance"
                    label={t("gps.minDistance")}
                    value={settings.minDistanceM}
                    onChange={(v) => updateSettings({ minDistanceM: v })}
                  />
                  <SettingField
                    id="gps-min-time"
                    label={t("gps.minTime")}
                    value={settings.minTimeS}
                    onChange={(v) => updateSettings({ minTimeS: v })}
                  />
                  <SettingField
                    id="gps-max-accuracy"
                    label={t("gps.maxAccuracy")}
                    value={settings.maxAccuracyM}
                    onChange={(v) => updateSettings({ maxAccuracyM: v })}
                  />
                </div>
                <p className="text-xs text-muted-foreground">{t("gps.settingsHint")}</p>
              </div>

              {(notice ?? error) && (
                <p
                  aria-live="polite"
                  className="rounded-md bg-muted p-2 text-sm text-muted-foreground"
                >
                  {notice ?? error}
                </p>
              )}
            </div>
          </ScrollArea>

          <div className="flex justify-end">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function FixReadout({ fix }: { fix: GpsFix | null }) {
  const { t } = useTranslation();
  if (!fix) {
    return (
      <p className="rounded-md bg-muted p-2 text-sm text-muted-foreground">
        {t("gps.waitingForFix")}
      </p>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md bg-muted p-2 text-sm tabular-nums">
      <span>
        {fix.lng.toFixed(5)}, {fix.lat.toFixed(5)}
      </span>
      <span>±{formatAccuracy(fix.accuracy, t("gps.notAvailable"))}</span>
      <span>{t("gps.satellitesValue", { value: fix.satellites ?? t("gps.notAvailable") })}</span>
      {/* Not "ASL": GpsFix.altitude is height above the WGS84 ellipsoid, both
          from the Geolocation API and from NMEA (GGA's MSL altitude plus its
          geoid separation), which differs from sea level by tens of meters. */}
      {fix.altitude != null && (
        <span>{t("gps.altitudeValue", { value: Math.round(fix.altitude) })}</span>
      )}
      {fix.speed != null && (
        <span>{t("gps.speedValue", { value: formatSpeedKmh(fix.speed) })}</span>
      )}
      {fix.heading != null && (
        <span>{t("gps.headingValue", { value: Math.round(fix.heading) })}</span>
      )}
      <span className="text-muted-foreground">{new Date(fix.timestamp).toLocaleTimeString()}</span>
    </div>
  );
}

interface NmeaControlsProps {
  baudRate: number;
  onBaudRateChange: (value: number) => void;
  connecting: NmeaTransport | null;
  /** Device label while connected, null when not. */
  connectedLabel: string | null;
  stats: NmeaStreamStats | null;
  onConnect: (transport: NmeaTransport, target?: NmeaConnectTarget) => void;
}

/**
 * Connect controls for an external NMEA 0183 receiver (issue #1617).
 *
 * Serial is listed first and Bluetooth second on purpose: most Bluetooth GNSS
 * pucks speak classic Bluetooth (Serial Port Profile), which Web Bluetooth
 * cannot reach at all — they are paired in the OS and opened here as a virtual
 * serial port. The Bluetooth button is for Bluetooth Low Energy receivers only,
 * which the hint below spells out.
 */
function NmeaControls({
  baudRate,
  onBaudRateChange,
  connecting,
  connectedLabel,
  stats,
  onConnect,
}: NmeaControlsProps) {
  const { t } = useTranslation();
  const serialOk = serialNmeaSupported();
  const bluetoothOk = bluetoothNmeaSupported();
  const androidBtOk = androidBluetoothNmeaSupported();
  const desktopBleOk = desktopBleNmeaSupported();
  const tcpOk = tcpNmeaSupported();

  if (connectedLabel) {
    return (
      <div className="space-y-1 rounded-md bg-muted p-2 text-sm">
        <p>{t("gps.nmeaConnected", { device: connectedLabel })}</p>
        {stats && (
          <p className="text-xs text-muted-foreground tabular-nums">
            {stats.fixes > 0 || stats.parsed > 0
              ? t("gps.nmeaStats", { parsed: stats.parsed, fixes: stats.fixes })
              : t("gps.nmeaWaiting")}
            {stats.fixQuality ? ` · ${t(`gps.fixQuality.${stats.fixQuality}`)}` : ""}
          </p>
        )}
      </div>
    );
  }

  const hasNative = androidBtOk || desktopBleOk || tcpOk;
  const hasWebNmea = serialOk || bluetoothOk;

  if (!hasNative && !hasWebNmea) {
    return (
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">{t("gps.nmeaUnsupported")}</p>
        <p className="text-xs text-muted-foreground">{t("gps.nmeaTcpUnsupported")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {androidBtOk && (
        <AndroidBluetoothControls
          connecting={connecting === "android-bluetooth"}
          disabled={connecting !== null}
          onConnect={(target) => onConnect("android-bluetooth", target)}
        />
      )}
      {desktopBleOk && (
        <DesktopBleControls
          connecting={connecting === "desktop-ble"}
          disabled={connecting !== null}
          onConnect={(device) => onConnect("desktop-ble", device)}
        />
      )}
      {tcpOk && (
        <TcpReceiverControls
          connecting={connecting === "tcp"}
          disabled={connecting !== null}
          onConnect={(config) => onConnect("tcp", config)}
        />
      )}
      {hasWebNmea && (
        <div className="space-y-2">
          {serialOk && (
            <div className="space-y-1">
              <Label htmlFor="gps-nmea-baud" className="text-xs font-normal text-muted-foreground">
                {t("gps.nmeaBaudRate")}
              </Label>
              <Select
                id="gps-nmea-baud"
                value={baudRate}
                onChange={(e) => onBaudRateChange(Number(e.target.value))}
              >
                {NMEA_BAUD_RATES.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {(!hasNative || serialOk) && (
              <Button
                size="sm"
                disabled={!serialOk || connecting !== null}
                onClick={() => onConnect("serial")}
              >
                <Cable className="me-1 h-3.5 w-3.5" />
                {connecting === "serial" ? t("gps.nmeaConnecting") : t("gps.nmeaConnectSerial")}
              </Button>
            )}
            {(!hasNative || bluetoothOk) && (
              <Button
                size="sm"
                variant="outline"
                disabled={!bluetoothOk || connecting !== null}
                onClick={() => onConnect("bluetooth")}
              >
                <Bluetooth className="me-1 h-3.5 w-3.5" />
                {connecting === "bluetooth"
                  ? t("gps.nmeaConnecting")
                  : t("gps.nmeaConnectBluetooth")}
              </Button>
            )}
          </div>
          {!hasNative && (
            <>
              <p className="text-xs text-muted-foreground">{t("gps.nmeaBluetoothHint")}</p>
              {!serialOk && (
                <p className="text-xs text-muted-foreground">{t("gps.nmeaSerialUnsupported")}</p>
              )}
              {!bluetoothOk && (
                <p className="text-xs text-muted-foreground">{t("gps.nmeaBluetoothUnsupported")}</p>
              )}
              <p className="text-xs text-muted-foreground">{t("gps.nmeaTcpUnsupported")}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface SettingFieldProps {
  id: string;
  label: string;
  value: number;
  onChange: (value: number) => void;
}

function SettingField({ id, label, value, onChange }: SettingFieldProps) {
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        min={0}
        value={value}
        onChange={(e) => {
          const n = Number(e.target.value);
          onChange(Number.isFinite(n) && n >= 0 ? n : 0);
        }}
      />
    </div>
  );
}

interface FloatingPanelProps {
  fix: GpsFix | null;
  recording: RecordingState;
  stats: { distanceM: number; durationS: number; pointCount: number };
  capturedCount: number;
  follow: boolean;
  onToggleFollow: () => void;
  onCapture: () => void;
  onPause: () => void;
  onResume: () => void;
  onOpen: () => void;
}

/**
 * Compact live readout shown while GPS is on and the dialog is closed, so the
 * map stays fully visible in the field. Anchored to the trailing corner to
 * avoid the Field Collection quick-open button at bottom center.
 *
 * Carries its own follow toggle: panning the map turns follow off (QGIS-style),
 * and in the field the dialog is usually closed, so without it the only way
 * back is to reopen the dialog — which reads as "keep map centered does
 * nothing".
 */
function FloatingPanel({
  fix,
  recording,
  stats,
  capturedCount,
  follow,
  onToggleFollow,
  onCapture,
  onPause,
  onResume,
  onOpen,
}: FloatingPanelProps) {
  const { t } = useTranslation();
  return (
    <div className="fixed bottom-6 end-6 z-40 flex max-w-[95vw] flex-col gap-2 rounded-lg border bg-card p-3 shadow-xl">
      <div className="flex items-center gap-2 text-sm tabular-nums">
        <LocateFixed className="h-4 w-4 shrink-0 text-primary" />
        {fix ? (
          <span>
            {fix.lng.toFixed(5)}, {fix.lat.toFixed(5)} ±
            {formatAccuracy(fix.accuracy, t("gps.notAvailable"))}
            {" · "}
            {t("gps.satellitesShortValue", {
              value: fix.satellites ?? t("gps.notAvailable"),
            })}
          </span>
        ) : (
          <span className="text-muted-foreground">{t("gps.waitingForFix")}</span>
        )}
      </div>
      {/* Speed and heading over ground, the readout an external NMEA receiver
          makes meaningful (issue #1617). Hidden until the fix reports them, so
          a stationary device shows nothing rather than a row of dashes. */}
      {fix && (fix.speed != null || fix.heading != null) && (
        <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
          {fix.speed != null && (
            <span>{t("gps.speedValue", { value: formatSpeedKmh(fix.speed) })}</span>
          )}
          {fix.heading != null && (
            <span>{t("gps.headingValue", { value: Math.round(fix.heading) })}</span>
          )}
        </div>
      )}
      {recording !== "off" && (
        <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
          {recording === "recording" && (
            <Circle className="h-2.5 w-2.5 animate-pulse fill-red-500 text-red-500" />
          )}
          <span>{t("gps.points", { count: stats.pointCount })}</span>
          <span>{formatDistance(stats.distanceM)}</span>
          <span>{formatDuration(stats.durationS)}</span>
        </div>
      )}
      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={!fix} onClick={onCapture}>
          <MapPin className="me-1 h-3.5 w-3.5" />
          {t("gps.capturePoint")}
        </Button>
        <Button
          size="sm"
          variant={follow ? "default" : "outline"}
          aria-label={t("gps.follow")}
          aria-pressed={follow}
          onClick={onToggleFollow}
        >
          <Crosshair className="h-3.5 w-3.5" />
        </Button>
        {recording === "recording" && (
          <Button size="sm" variant="outline" aria-label={t("gps.pause")} onClick={onPause}>
            <Pause className="h-3.5 w-3.5" />
          </Button>
        )}
        {recording === "paused" && (
          <Button size="sm" variant="outline" aria-label={t("gps.resume")} onClick={onResume}>
            <Play className="h-3.5 w-3.5" />
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-label={t("gps.openDialog")} onClick={onOpen}>
          <Maximize2 className="h-3.5 w-3.5" />
        </Button>
      </div>
      {capturedCount > 0 && (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {t("gps.captured", { count: capturedCount })}
        </p>
      )}
    </div>
  );
}
