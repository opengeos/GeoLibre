import type {
  ProviderType,
  StreetViewEvent,
  StreetViewEventData,
  StreetViewEventHandler,
  StreetViewState,
} from "maplibre-gl-streetview";
import { createPluginTranslator } from "../plugin-i18n";
import type { GeoLibreAppAPI } from "../types";

export const STREET_VIEW_PLUGIN_ID = "maplibre-gl-streetview";

const LOCATION_EASE_MS = 300;
const HEADING_EASE_MS = 120;
const RAPID_HEADING_WINDOW_MS = 120;
const COORD_EPSILON_DEG = 1e-7;
const BEARING_EPSILON_DEG = 0.25;
const STOP_PROPAGATION_EVENTS = ["click", "dblclick", "mousedown", "touchstart", "wheel"] as const;

/**
 * Live navigation signals a Street View provider exposes while the user moves
 * or looks around inside a panorama.
 */
export interface StreetViewSyncCapabilities {
  /** Provider emits updated panorama coordinates during in-viewer navigation. */
  readonly location: boolean;
  /** Provider emits updated panorama heading during in-viewer navigation. */
  readonly heading: boolean;
}

export type StreetViewSyncMode = "full" | "location-only" | "heading-only" | "unsupported";

/**
 * Known live-navigation capabilities per upstream `maplibre-gl-streetview`
 * provider.
 *
 * Mapillary uses MapillaryJS (`Viewer`), which emits both `image` (location)
 * and `bearing` (heading) events as the user navigates. Google uses the
 * cross-origin Maps Embed iframe, which exposes neither value during
 * navigation.
 */
export const STREET_VIEW_PROVIDER_CAPABILITIES: Record<ProviderType, StreetViewSyncCapabilities> = {
  google: { location: false, heading: false },
  mapillary: { location: true, heading: true },
};

/** Resolve live panorama sync capabilities for a Street View provider. */
export function getStreetViewProviderCapabilities(
  provider: ProviderType,
): StreetViewSyncCapabilities {
  return STREET_VIEW_PROVIDER_CAPABILITIES[provider] ?? { location: false, heading: false };
}

/** Classify provider sync capabilities into a discrete sync mode. */
export function getStreetViewSyncMode(
  capabilities: StreetViewSyncCapabilities,
): StreetViewSyncMode {
  if (capabilities.location && capabilities.heading) return "full";
  if (capabilities.location) return "location-only";
  if (capabilities.heading) return "heading-only";
  return "unsupported";
}

/** Normalize an angle in degrees into `[0, 360)`. */
export function normalizeDegrees(angle: number): number {
  const normalized = ((angle % 360) + 360) % 360;
  return normalized === 0 ? 0 : normalized;
}

/** Shortest angular separation in degrees between two headings (`[0, 180]`). */
export function angularDistanceDegrees(a: number, b: number): number {
  const diff = Math.abs(normalizeDegrees(a) - normalizeDegrees(b));
  return diff > 180 ? 360 - diff : diff;
}

export type StreetViewSyncMapEvent = "rotate" | "moveend" | "dragstart" | "zoomstart";

/** Minimal map surface needed to synchronize camera and marker orientation. */
export interface StreetViewSyncMap {
  getContainer(): HTMLElement;
  getCenter?: () => { lng: number; lat: number } | null | undefined;
  getBearing?: () => number;
  isMoving?: () => boolean;
  easeTo?: (options: { center?: [number, number]; bearing?: number; duration?: number }) => unknown;
  jumpTo?: (options: { center?: [number, number]; bearing?: number }) => unknown;
  on?: (event: StreetViewSyncMapEvent, listener: () => void) => unknown;
  off?: (event: StreetViewSyncMapEvent, listener: () => void) => unknown;
}

/** Minimal `StreetViewControl` surface needed by the sync controller. */
export interface StreetViewSyncControl {
  getState(): StreetViewState;
  getPanelElement(): HTMLElement | null;
  on(event: StreetViewEvent, handler: StreetViewEventHandler): unknown;
  off(event: StreetViewEvent, handler: StreetViewEventHandler): unknown;
}

export interface AttachStreetViewMapSyncOptions {
  app: Pick<GeoLibreAppAPI, "translate" | "onLocaleChange"> | null | undefined;
  control: StreetViewSyncControl;
  map: StreetViewSyncMap;
  /** Initial opt-in follow preference (defaults to `false`). */
  initialFollow?: boolean;
  /** Notified whenever the user toggles the Follow on map checkbox. */
  onFollowChange?: (enabled: boolean) => void;
  /** Override provider capabilities (primarily for testing partial-capability providers). */
  getCapabilities?: (provider: ProviderType) => StreetViewSyncCapabilities;
  /** Monotonic clock in milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

export interface StreetViewMapSyncHandle {
  /** Remove injected UI and unsubscribe all control, map, DOM, and locale listeners. */
  dispose(): void;
  /** Whether the user has opted into following on capable providers. */
  isFollowEnabled(): boolean;
  /** Programmatically update the follow preference and refresh UI/camera sync. */
  setFollowEnabled(enabled: boolean): void;
}

type LngLatPair = [number, number];

function extractLocation(
  value: { lng: number; lat: number } | null | undefined,
): LngLatPair | null {
  if (!value) return null;
  const { lng, lat } = value;
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  return [lng, lat];
}

function extractInitialHeading(state: StreetViewState): number | null {
  // When imagery loads from a map click without explicit ViewOptions,
  // `StreetViewControl` initializes `state.heading` to 0 while
  // `state.imagery.heading` holds the panorama's compass heading. Keep a
  // non-zero `state.heading` (explicitly requested view heading) over the
  // image's default compass heading. A literal requested heading of 0 also
  // falls back to `state.imagery.heading` briefly on `load` until the provider
  // emits its live `headingchange(0)` event.
  if (Number.isFinite(state.heading) && state.heading !== 0) {
    return normalizeDegrees(state.heading);
  }
  const imageryHeading = state.imagery?.heading;
  if (typeof imageryHeading === "number" && Number.isFinite(imageryHeading)) {
    return normalizeDegrees(imageryHeading);
  }
  if (Number.isFinite(state.heading)) {
    return normalizeDegrees(state.heading);
  }
  return null;
}

function centersMatch(a: LngLatPair, b: LngLatPair): boolean {
  return Math.abs(a[0] - b[0]) < COORD_EPSILON_DEG && Math.abs(a[1] - b[1]) < COORD_EPSILON_DEG;
}

function bearingsMatch(a: number, b: number): boolean {
  return angularDistanceDegrees(a, b) < BEARING_EPSILON_DEG;
}

function stopEventPropagation(event: Event): void {
  event.stopPropagation();
}

/**
 * Attach an explicit opt-in "Follow on map" toggle and camera/marker sync
 * controller to a mounted `StreetViewControl`.
 *
 * Only providers that expose live panorama location and/or heading can be
 * followed; unsupported providers disable the toggle and state their
 * limitation honestly instead of showing a misleading active sync state.
 */
export function attachStreetViewMapSync(
  options: AttachStreetViewMapSyncOptions,
): StreetViewMapSyncHandle {
  const { app, control, map, onFollowChange } = options;
  const resolveCapabilities = options.getCapabilities ?? getStreetViewProviderCapabilities;
  const now = options.now ?? (() => Date.now());
  const tr = createPluginTranslator(app, STREET_VIEW_PLUGIN_ID);

  let disposed = false;
  // Guards against synchronous `moveend` events emitted when a new `easeTo`
  // supersedes a prior animation and against any re-entrant callbacks fired
  // inside `easeTo`/`jumpTo`.
  let syncingMap = false;
  let compensatedMarkerHeading: number | null = null;
  let locationEaseActive = false;

  const initialState = control.getState();
  const initialCapabilities = resolveCapabilities(initialState.activeProvider);
  let followRequested =
    Boolean(options.initialFollow) && (initialCapabilities.location || initialCapabilities.heading);
  if (options.initialFollow && !followRequested) {
    onFollowChange?.(false);
  }
  let currentLocation: LngLatPair | null = extractLocation(
    initialState.imagery?.location ?? initialState.location,
  );
  let currentHeading: number | null = initialState.imagery
    ? extractInitialHeading(initialState)
    : null;
  let hasActivePanorama = Boolean(initialState.imagery && !initialState.loading);

  let lastSyncedCenter: LngLatPair | null = null;
  let lastSyncedBearing: number | null = null;
  let easeUntilMs = 0;
  let locationEaseUntilMs = 0;
  let lastHeadingSyncMs = -Infinity;

  // --- Panel UI injection ---------------------------------------------------

  const panel = control.getPanelElement();
  const panelContent = panel?.querySelector<HTMLElement>(".streetview-panel-content") ?? null;
  const tabsEl = panelContent?.querySelector<HTMLElement>(".streetview-provider-tabs") ?? null;
  const viewerEl = panelContent?.querySelector<HTMLElement>(".streetview-viewer") ?? null;

  if (viewerEl?.querySelector(".streetview-viewer-initial, .streetview-no-data")) {
    hasActivePanorama = false;
  }

  let barEl: HTMLDivElement | null = null;
  let toggleLabelEl: HTMLLabelElement | null = null;
  let checkboxEl: HTMLInputElement | null = null;
  let labelTextEl: HTMLSpanElement | null = null;
  let statusEl: HTMLSpanElement | null = null;
  let viewerObserver: MutationObserver | null = null;

  const getStatusText = (
    provider: ProviderType,
    mode: StreetViewSyncMode,
    active: boolean,
  ): string => {
    switch (mode) {
      case "full":
        return active
          ? tr("syncFollowingFull", "Following location and heading")
          : tr("syncAvailableFull", "Syncs marker, center, and bearing");
      case "location-only":
        return active
          ? tr("syncFollowingLocationOnly", "Following location only (heading unavailable)")
          : tr("syncAvailableLocationOnly", "Location only (heading unavailable)");
      case "heading-only":
        return active
          ? tr("syncFollowingHeadingOnly", "Following heading only (location unavailable)")
          : tr("syncAvailableHeadingOnly", "Heading only (location unavailable)");
      case "unsupported":
        return provider === "google"
          ? tr(
              "syncUnsupportedGoogle",
              "Google Street View embed does not expose panorama location or heading.",
            )
          : tr(
              "syncUnsupportedProvider",
              "This provider does not expose panorama location or heading.",
            );
    }
  };

  const syncBarVisibility = (): void => {
    if (!barEl) return;
    // Hide the sync bar while the Keys form replaces the imagery viewer.
    barEl.hidden = Boolean(viewerEl?.hidden);
  };

  const renderUi = (): void => {
    if (disposed || !barEl || !toggleLabelEl || !checkboxEl || !labelTextEl || !statusEl) return;
    const state = control.getState();
    const capabilities = resolveCapabilities(state.activeProvider);
    const mode = getStreetViewSyncMode(capabilities);
    const supported = mode !== "unsupported";
    const active = supported && followRequested;
    const statusText = getStatusText(state.activeProvider, mode, active);

    barEl.dataset.syncMode = mode;
    barEl.dataset.syncActive = String(active);

    labelTextEl.textContent = tr("followOnMap", "Follow on map");
    checkboxEl.disabled = !supported;
    checkboxEl.checked = active;
    if (supported) {
      checkboxEl.removeAttribute("aria-disabled");
      toggleLabelEl.classList.remove("disabled");
      toggleLabelEl.removeAttribute("title");
    } else {
      checkboxEl.setAttribute("aria-disabled", "true");
      toggleLabelEl.classList.add("disabled");
      toggleLabelEl.title = statusText;
    }

    statusEl.textContent = statusText;
    syncBarVisibility();
  };

  /**
   * Restore the upstream marker direction transform (`rotate(heading)`) after
   * Follow on map is disabled, state is cleared, or the controller is torn
   * down so Follow-off retains upstream default marker behavior.
   */
  const restoreMarkerDirection = (): void => {
    if (compensatedMarkerHeading === null) return;
    const restoreHeading = currentHeading ?? compensatedMarkerHeading;
    compensatedMarkerHeading = null;
    const mapContainer = map.getContainer();
    const directionEl = mapContainer?.querySelector<HTMLElement>(".streetview-marker-direction");
    if (!directionEl) return;
    directionEl.style.transform = `translateX(-50%) rotate(${normalizeDegrees(restoreHeading)}deg)`;
  };

  /**
   * While Follow on map is active, compensate the upstream marker's direction
   * arrow for the map's current bearing so the arrow continues to point in the
   * true geographic direction when the map rotates to match the panorama
   * heading. When Follow is off, leave the upstream marker transform intact.
   */
  const syncMarkerDirection = (): void => {
    if (disposed) return;
    const state = control.getState();
    if (!followRequested || state.collapsed || !hasActivePanorama || !state.imagery) return;
    const capabilities = resolveCapabilities(state.activeProvider);
    if (!capabilities.heading || currentHeading === null) return;

    const mapContainer = map.getContainer();
    const directionEl = mapContainer?.querySelector<HTMLElement>(".streetview-marker-direction");
    if (!directionEl) return;

    const rawBearing = typeof map.getBearing === "function" ? map.getBearing() : 0;
    const mapBearing = Number.isFinite(rawBearing) ? rawBearing : 0;
    const screenHeading = normalizeDegrees(currentHeading - mapBearing);
    directionEl.style.transform = `translateX(-50%) rotate(${screenHeading}deg)`;
    compensatedMarkerHeading = currentHeading;
  };

  const clearInFlightEase = (): void => {
    locationEaseActive = false;
    locationEaseUntilMs = 0;
    easeUntilMs = 0;
  };

  const isLocationEaseRunning = (timestamp: number): boolean => {
    if (!locationEaseActive || timestamp >= locationEaseUntilMs) {
      locationEaseActive = false;
      return false;
    }
    if (typeof map.isMoving === "function" && !map.isMoving()) {
      clearInFlightEase();
      return false;
    }
    return true;
  };

  const applyCameraSync = (reason: "load" | "location" | "heading" | "toggle" | "expand"): void => {
    if (disposed || syncingMap) return;
    const state = control.getState();
    if (state.collapsed || state.loading || !hasActivePanorama || !state.imagery) return;
    const capabilities = resolveCapabilities(state.activeProvider);
    if (!followRequested || (!capabilities.location && !capabilities.heading)) return;

    const timestamp = now();
    const locationEaseInFlight = isLocationEaseRunning(timestamp);
    // Recenter on load, location navigation, panel expansion, or enabling
    // Follow. On standalone heading changes (after any location animation
    // completes or is interrupted), rotate bearing only so manual map pans are
    // not undone.
    const shouldSyncCenter = reason !== "heading" || locationEaseInFlight;

    const targetCenter = shouldSyncCenter && capabilities.location ? currentLocation : null;
    const targetBearing =
      capabilities.heading && currentHeading !== null ? normalizeDegrees(currentHeading) : null;
    if (!targetCenter && targetBearing === null) return;

    const easeInFlight =
      timestamp < easeUntilMs && (typeof map.isMoving !== "function" || map.isMoving());

    // Compare against the in-flight ease target if one is running (to avoid
    // restarting an identical animation on back-to-back load/location events),
    // otherwise compare against the live map camera.
    const refCenter = easeInFlight
      ? lastSyncedCenter
      : (extractLocation(map.getCenter?.()) ?? lastSyncedCenter);
    const liveBearing = typeof map.getBearing === "function" ? map.getBearing() : undefined;
    const refBearing = easeInFlight
      ? lastSyncedBearing
      : typeof liveBearing === "number" && Number.isFinite(liveBearing)
        ? normalizeDegrees(liveBearing)
        : lastSyncedBearing;

    const centerNeedsUpdate = Boolean(
      targetCenter && (!refCenter || !centersMatch(targetCenter, refCenter)),
    );
    const bearingNeedsUpdate = Boolean(
      targetBearing !== null && (refBearing === null || !bearingsMatch(targetBearing, refBearing)),
    );

    if (!centerNeedsUpdate && !bearingNeedsUpdate) {
      syncMarkerDirection();
      return;
    }

    const cameraTarget: { center?: LngLatPair; bearing?: number } = {};
    if (targetCenter && (centerNeedsUpdate || locationEaseInFlight)) {
      cameraTarget.center = targetCenter;
    }
    if (targetBearing !== null) cameraTarget.bearing = targetBearing;

    let duration: number;
    if (reason === "location" || reason === "load" || reason === "toggle" || reason === "expand") {
      duration = LOCATION_EASE_MS;
      locationEaseUntilMs = timestamp + duration;
      easeUntilMs = timestamp + duration;
    } else if (locationEaseInFlight) {
      duration = Math.max(80, locationEaseUntilMs - timestamp);
      easeUntilMs = Math.max(easeUntilMs, timestamp + duration);
      lastHeadingSyncMs = timestamp;
    } else if (timestamp - lastHeadingSyncMs < RAPID_HEADING_WINDOW_MS) {
      duration = 0;
      easeUntilMs = 0;
      lastHeadingSyncMs = timestamp;
    } else {
      duration = HEADING_EASE_MS;
      easeUntilMs = timestamp + duration;
      lastHeadingSyncMs = timestamp;
    }

    if (cameraTarget.center) {
      lastSyncedCenter = [cameraTarget.center[0], cameraTarget.center[1]];
    }
    if (cameraTarget.bearing !== undefined) {
      lastSyncedBearing = cameraTarget.bearing;
    }

    const startsAnimatedLocationMove =
      duration > 0 && typeof map.easeTo === "function" && cameraTarget.center !== undefined;
    locationEaseActive = startsAnimatedLocationMove;

    syncingMap = true;
    try {
      if (duration > 0 && typeof map.easeTo === "function") {
        map.easeTo({ ...cameraTarget, duration });
      } else if (typeof map.jumpTo === "function") {
        map.jumpTo(cameraTarget);
      } else if (typeof map.easeTo === "function") {
        map.easeTo({ ...cameraTarget, duration: 0 });
      }
    } finally {
      syncingMap = false;
    }

    // Some engines (such as Cesium's control facade, where easeTo delegates
    // synchronously to jumpTo, or MapLibre under reduced motion) complete the
    // camera update immediately rather than animating asynchronously. Clear
    // in-flight tracking right away so a subsequent manual pan is never undone.
    if (startsAnimatedLocationMove && cameraTarget.center) {
      const centerAfter = extractLocation(map.getCenter?.());
      const finishedSynchronously =
        (typeof map.isMoving === "function" && !map.isMoving()) ||
        (centerAfter !== null && centersMatch(centerAfter, cameraTarget.center));
      if (finishedSynchronously) {
        clearInFlightEase();
      }
    } else if (!startsAnimatedLocationMove) {
      locationEaseActive = false;
      locationEaseUntilMs = 0;
    }

    syncMarkerDirection();
  };

  const setFollowEnabled = (enabled: boolean): void => {
    const state = control.getState();
    const capabilities = resolveCapabilities(state.activeProvider);
    if (!capabilities.location && !capabilities.heading) {
      if (followRequested) {
        followRequested = false;
        restoreMarkerDirection();
        onFollowChange?.(false);
      }
      renderUi();
      return;
    }
    if (followRequested !== enabled) {
      followRequested = enabled;
      onFollowChange?.(enabled);
    }
    if (!enabled) {
      restoreMarkerDirection();
    }
    renderUi();
    if (enabled) {
      // Clear cached targets so toggling ON always syncs against the live map.
      lastSyncedCenter = null;
      lastSyncedBearing = null;
      clearInFlightEase();
      applyCameraSync("toggle");
    }
  };

  const handleCheckboxChange = (): void => {
    if (!checkboxEl || checkboxEl.disabled) return;
    setFollowEnabled(checkboxEl.checked);
  };

  const handlePanelContentClick = (): void => {
    syncBarVisibility();
  };

  if (panel && panelContent) {
    const doc = panel.ownerDocument;
    barEl = doc.createElement("div");
    barEl.className = "streetview-sync-bar";

    toggleLabelEl = doc.createElement("label");
    toggleLabelEl.className = "streetview-sync-toggle";

    checkboxEl = doc.createElement("input");
    checkboxEl.type = "checkbox";
    checkboxEl.className = "streetview-sync-checkbox";
    checkboxEl.addEventListener("change", handleCheckboxChange);

    labelTextEl = doc.createElement("span");
    labelTextEl.className = "streetview-sync-label";

    toggleLabelEl.appendChild(checkboxEl);
    toggleLabelEl.appendChild(labelTextEl);

    statusEl = doc.createElement("span");
    statusEl.className = "streetview-sync-status";
    statusEl.setAttribute("role", "status");
    statusEl.setAttribute("aria-live", "polite");

    barEl.appendChild(toggleLabelEl);
    barEl.appendChild(statusEl);

    for (const eventName of STOP_PROPAGATION_EVENTS) {
      barEl.addEventListener(eventName, stopEventPropagation);
    }

    if (tabsEl && tabsEl.parentNode === panelContent) {
      panelContent.insertBefore(barEl, tabsEl.nextSibling);
    } else if (panelContent.firstChild) {
      panelContent.insertBefore(barEl, panelContent.firstChild);
    } else {
      panelContent.appendChild(barEl);
    }

    if (viewerEl && typeof MutationObserver !== "undefined") {
      viewerObserver = new MutationObserver(() => syncBarVisibility());
      viewerObserver.observe(viewerEl, { attributes: true, attributeFilter: ["hidden"] });
    }
    panelContent.addEventListener("click", handlePanelContentClick);
  }

  // --- Control & map event wiring -------------------------------------------

  const handleLoad: StreetViewEventHandler = (event: StreetViewEventData) => {
    if (disposed) return;
    hasActivePanorama = Boolean(event.state.imagery);
    const nextLocation = extractLocation(event.state.imagery?.location ?? event.state.location);
    if (nextLocation) currentLocation = nextLocation;
    currentHeading = extractInitialHeading(event.state);
    syncMarkerDirection();
    applyCameraSync("load");
    renderUi();
  };

  const handleLocationChange: StreetViewEventHandler = (event: StreetViewEventData) => {
    if (disposed) return;
    // `showStreetView` emits `locationchange` with `loading: true` immediately
    // on map click before checking whether imagery exists. Mark the previous
    // panorama inactive until `load` confirms imagery at the new location.
    if (event.state.loading) {
      hasActivePanorama = false;
      return;
    }
    if (!hasActivePanorama || !event.state.imagery) return;
    const nextLocation = extractLocation(event.state.location);
    if (!nextLocation) return;
    currentLocation = nextLocation;
    applyCameraSync("location");
  };

  const handleHeadingChange: StreetViewEventHandler = (event: StreetViewEventData) => {
    if (disposed) return;
    if (event.state.loading || !hasActivePanorama || !event.state.imagery) return;
    if (!Number.isFinite(event.state.heading)) return;
    currentHeading = normalizeDegrees(event.state.heading);
    syncMarkerDirection();
    applyCameraSync("heading");
  };

  const handleError: StreetViewEventHandler = () => {
    if (disposed) return;
    hasActivePanorama = false;
    renderUi();
  };

  const handleProviderChange: StreetViewEventHandler = (event: StreetViewEventData) => {
    if (disposed) return;
    lastSyncedCenter = null;
    lastSyncedBearing = null;
    clearInFlightEase();
    const capabilities = resolveCapabilities(event.state.activeProvider);
    if (!capabilities.location && !capabilities.heading && followRequested) {
      followRequested = false;
      restoreMarkerDirection();
      onFollowChange?.(false);
    }
    if (!event.state.imagery) {
      restoreMarkerDirection();
      hasActivePanorama = false;
      currentLocation = null;
      currentHeading = null;
    }
    renderUi();
  };

  const handleStateChange: StreetViewEventHandler = (event: StreetViewEventData) => {
    if (disposed) return;
    if (!event.state.imagery && !event.state.location) {
      restoreMarkerDirection();
      hasActivePanorama = false;
      currentLocation = null;
      currentHeading = null;
      lastSyncedCenter = null;
      lastSyncedBearing = null;
      clearInFlightEase();
    }
    renderUi();
  };

  const handleExpand: StreetViewEventHandler = () => {
    if (disposed) return;
    syncMarkerDirection();
    applyCameraSync("expand");
    renderUi();
  };

  const handleMapRotate = (): void => {
    if (disposed) return;
    syncMarkerDirection();
  };

  const handleMapMoveEnd = (): void => {
    if (disposed || syncingMap) return;
    clearInFlightEase();
  };

  const handleUserMapInteraction = (): void => {
    if (disposed) return;
    clearInFlightEase();
  };

  control.on("load", handleLoad);
  control.on("locationchange", handleLocationChange);
  control.on("headingchange", handleHeadingChange);
  control.on("error", handleError);
  control.on("providerchange", handleProviderChange);
  control.on("statechange", handleStateChange);
  control.on("expand", handleExpand);
  map.on?.("rotate", handleMapRotate);
  map.on?.("moveend", handleMapMoveEnd);
  map.on?.("dragstart", handleUserMapInteraction);
  map.on?.("zoomstart", handleUserMapInteraction);

  const stopLocaleSync = app?.onLocaleChange?.(() => renderUi()) ?? null;

  renderUi();
  syncMarkerDirection();

  return {
    dispose: () => {
      if (disposed) return;
      restoreMarkerDirection();
      disposed = true;
      control.off("load", handleLoad);
      control.off("locationchange", handleLocationChange);
      control.off("headingchange", handleHeadingChange);
      control.off("error", handleError);
      control.off("providerchange", handleProviderChange);
      control.off("statechange", handleStateChange);
      control.off("expand", handleExpand);
      map.off?.("rotate", handleMapRotate);
      map.off?.("moveend", handleMapMoveEnd);
      map.off?.("dragstart", handleUserMapInteraction);
      map.off?.("zoomstart", handleUserMapInteraction);
      stopLocaleSync?.();
      viewerObserver?.disconnect();
      viewerObserver = null;
      panelContent?.removeEventListener("click", handlePanelContentClick);
      if (checkboxEl) {
        checkboxEl.removeEventListener("change", handleCheckboxChange);
      }
      if (barEl) {
        for (const eventName of STOP_PROPAGATION_EVENTS) {
          barEl.removeEventListener(eventName, stopEventPropagation);
        }
        barEl.remove();
      }
      barEl = null;
      toggleLabelEl = null;
      checkboxEl = null;
      labelTextEl = null;
      statusEl = null;
    },
    isFollowEnabled: () => followRequested,
    setFollowEnabled,
  };
}
