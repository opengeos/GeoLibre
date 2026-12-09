import { useAppStore } from "@geolibre/core";
import type { SourceSpec, TimeSliderConfig, TimeSliderState } from "maplibre-gl-time-slider";
import type { GeoLibreAppAPI, GeoLibreTimelineState } from "./types";
import { TIME_SLIDER_PLUGIN_ID } from "./plugin-ids";
import { pickGranularity, type TimeBinding, type TimeGranularity } from "./time-slider-binding";
import {
  ALL_TIME_GRANULARITIES,
  isSelectorTimeBinding,
  offerGranularity,
  TIME_GRANULARITIES,
  type SelectorTimeBinding,
} from "./temporal-layers";

type TimeSliderModule = typeof import("./plugins/maplibre-time-slider");
type TimeSliderRuntime = Pick<
  TimeSliderModule,
  "getActiveTimeSliderControl" | "applyTimeSliderConfig"
> &
  Partial<Pick<TimeSliderModule, "getMountedTimeSliderControl">> & {
    /** Re-derives the dock range from the bound layers (after an override is released). */
    reconcileTimelineRange?: (control: NonNullable<TimeSliderRuntimeControl>) => void;
  };
type TimeSliderRuntimeControl = ReturnType<TimeSliderRuntime["getActiveTimeSliderControl"]>;
let runtime: TimeSliderRuntime | undefined;

/** Publish the live dock helpers after either a catalog or SDK import. */
export function provideTimeSliderRuntime(provider: TimeSliderRuntime): void {
  runtime = provider;
}

/** Reading an unopened dock does not load its implementation. */
export function getActiveTimeSliderControl(): ReturnType<
  TimeSliderRuntime["getActiveTimeSliderControl"]
> {
  return runtime?.getActiveTimeSliderControl() ?? null;
}

// The control the plugin timeline API works on: the active one while it is
// still on the map (see getMountedTimeSliderControl).
function getTimelineControl(): ReturnType<TimeSliderRuntime["getActiveTimeSliderControl"]> {
  return runtime?.getMountedTimeSliderControl
    ? runtime.getMountedTimeSliderControl()
    : getActiveTimeSliderControl();
}

function toTimelineState(state: TimeSliderState): GeoLibreTimelineState {
  return {
    time: new Date(state.currentDate),
    start: new Date(state.startDate),
    end: new Date(state.endDate),
    playing: state.isPlaying,
    granularity: state.granularity,
  };
}

/**
 * The Time Slider's position as plain values, for plugins.
 *
 * @returns The state, or null when the dock is not open.
 */
export function getTimelineState(): GeoLibreTimelineState | null {
  const control = getTimelineControl();
  return control ? toTimelineState(control.getState()) : null;
}

// Not `instanceof`, which rejects a Date from another realm (an iframe).
const isValidDate = (value: unknown): value is Date =>
  Object.prototype.toString.call(value) === "[object Date]" &&
  !Number.isNaN((value as Date).getTime());

/**
 * Moves the Time Slider marker, clamped to the range (the control then snaps it
 * to the nearest step). Never opens the dock.
 *
 * @param time - The target time.
 * @returns False when the dock is not open or `time` is not a valid date.
 */
export function setTimelineTime(time: Date): boolean {
  const control = getTimelineControl();
  if (!control || !isValidDate(time)) return false;
  const { startDate, endDate } = control.getState();
  control.goTo(
    new Date(Math.min(Math.max(time.getTime(), startDate.getTime()), endDate.getTime())),
  );
  return true;
}

/**
 * Starts or pauses Time Slider playback. Never opens the dock.
 *
 * @param playing - True to play, false to pause.
 * @returns False when the dock is not open.
 */
export function setTimelinePlaying(playing: boolean): boolean {
  const control = getTimelineControl();
  if (!control) return false;
  if (control.getState().isPlaying !== Boolean(playing)) {
    if (playing) control.play();
    else control.pause();
  }
  return true;
}

const isGranularity = (value: unknown): value is TimeGranularity =>
  ALL_TIME_GRANULARITIES.includes(value as TimeGranularity);

// Upper bound on one granularity unit in milliseconds, used to reject an
// interval so large that stepping from `start` or `end` overflows JS `Date`.
const MAX_DATE_MS = 8.64e15;
const UNIT_UPPER_MS: Record<TimeGranularity, number> = {
  second: 1_000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  month: 31 * 86_400_000,
  year: 366 * 86_400_000,
};

/** Pre-override range fields captured before a plugin calls {@link setTimelineRange}. */
export interface TimelineRangeSnapshot {
  start: string;
  end: string | undefined;
  interval: number | undefined;
  granularity: TimeGranularity;
  granularities: TimeGranularity[];
  dates?: string[];
  datesUrl?: string;
}

// A range a plugin set with setTimelineRange, held until released. While it is
// held the dock's own range reconciliation (from bound layers, selectors and
// time-overlay frames) leaves the range alone. `snapshot` is the range the dock
// had before the first override, put back on release.
interface TimelineRangeOverride {
  ownerPluginId: string | undefined;
  control: NonNullable<TimeSliderRuntimeControl>;
  snapshot: TimelineRangeSnapshot;
}
let rangeOverride: TimelineRangeOverride | null = null;
// Active while `clearTimelineRange` is restoring `snapshot` onto `control`. If a
// synchronous listener calls `setTimelineRange` mid-restore, the takeover keeps
// this original snapshot instead of snapshotting the partially restored dock.
let restoringSnapshot: {
  control: NonNullable<TimeSliderRuntimeControl>;
  snapshot: TimelineRangeSnapshot;
} | null = null;

/** Whether a plugin currently holds the dock's range (see {@link setTimelineRange}). */
export function hasTimelineRangeOverride(): boolean {
  return rangeOverride !== null;
}

/**
 * Returns the pre-hold range snapshot while a plugin holds the dock's range for
 * `control`, so project serialization persists the underlying timeline rather
 * than a temporary plugin override.
 *
 * @param control - The live control being serialized.
 * @returns A shallow copy of the snapshot, or null when no hold applies to `control`.
 */
export function getTimelineRangeSnapshot(
  control: NonNullable<TimeSliderRuntimeControl>,
): TimelineRangeSnapshot | null {
  if (!rangeOverride || rangeOverride.control !== control) return null;
  const { snapshot } = rangeOverride;
  return {
    ...snapshot,
    granularities: [...snapshot.granularities],
    ...(snapshot.dates ? { dates: [...snapshot.dates] } : {}),
  };
}

/**
 * Forgets a held range without touching the dock. Called by the Time Slider
 * plugin when the control it belongs to is attached or torn down, so a range set
 * for one control never leaks onto the next (a project load, or reactivation).
 */
export function resetTimelineRangeOverride(): void {
  rangeOverride = null;
  restoringSnapshot = null;
}

/** Options of {@link setTimelineRange}, as the plugin API declares them. */
export interface TimelineRangeRequest {
  start: Date;
  end: Date;
  granularity?: string;
  interval?: number;
}

/**
 * Sets the Time Slider's range, and optionally its step. The range is held
 * against the dock's own reconciliation from bound layers until
 * {@link clearTimelineRange} or the owning plugin deactivates. Never opens the
 * dock. When `granularity` is omitted it is derived from the span with
 * `pickGranularity`.
 *
 * @param range - The new range, step unit and step size.
 * @param ownerPluginId - The plugin the range belongs to, injected by the
 *   plugin manager so it can be released on deactivation.
 * @returns False, changing nothing, when the dock is not open or the request is
 *   invalid (bad dates, `start` not before `end`, unknown unit, `interval` not a
 *   positive integer).
 */
export function setTimelineRange(range: TimelineRangeRequest, ownerPluginId?: string): boolean {
  const control = getTimelineControl();
  if (!control || !range || !isValidDate(range.start) || !isValidDate(range.end)) return false;
  const start = range.start.getTime();
  const end = range.end.getTime();
  if (start >= end) return false;
  const granularity = range.granularity ?? pickGranularity(end - start);
  if (!isGranularity(granularity)) return false;
  const { interval } = range;
  if (interval !== undefined && !(Number.isInteger(interval) && interval > 0)) return false;
  const step = interval ?? 1;
  const stepSpanMs = step * UNIT_UPPER_MS[granularity];
  if (
    !Number.isFinite(stepSpanMs) ||
    Math.abs(start) + stepSpanMs > MAX_DATE_MS ||
    Math.abs(end) + stepSpanMs > MAX_DATE_MS
  ) {
    return false;
  }
  const config = control.getConfig();
  const inheritedSnapshot =
    rangeOverride && rangeOverride.control === control
      ? rangeOverride.snapshot
      : restoringSnapshot && restoringSnapshot.control === control
        ? restoringSnapshot.snapshot
        : null;
  const override: TimelineRangeOverride = inheritedSnapshot
    ? {
        // A later call (from any plugin, including a synchronous takeover
        // during restore) keeps the original pre-hold snapshot.
        ownerPluginId,
        control,
        snapshot: inheritedSnapshot,
      }
    : {
        ownerPluginId,
        control,
        snapshot: {
          start: config.startDate,
          end: config.endDate,
          interval: config.interval,
          granularity: config.granularity,
          granularities: [...(config.granularities ?? TIME_GRANULARITIES)],
          ...(config.dates ? { dates: [...config.dates] } : {}),
          ...(config.datesUrl ? { datesUrl: config.datesUrl } : {}),
        },
      };
  // Set before the control changes, so the `statechange` it fires does not
  // reconcile the range back from the bound layers.
  rangeOverride = override;
  // Clear an existing explicit date list first: on an ordinal timeline,
  // `setRange` only clips the date list instead of establishing a continuous range.
  if (config.dates?.length && typeof control.setDates === "function") {
    control.setDates(null);
    if (rangeOverride !== override || getTimelineControl() !== control) return false;
  }
  control.setGranularities(
    offerGranularity(control.getConfig().granularities ?? TIME_GRANULARITIES, granularity),
  );
  if (rangeOverride !== override || getTimelineControl() !== control) return false;
  control.setRange(new Date(start), new Date(end), step, granularity);
  return true;
}

/**
 * Releases a range held by {@link setTimelineRange}: the range the dock had
 * before is put back, then re-derived from the bound layers (when there are
 * any). Never opens the dock.
 *
 * @param ownerPluginId - The calling plugin. A range another plugin holds is
 *   left alone; omitted for a host-side release of any range.
 * @returns True when a range held for the caller was released.
 */
export function clearTimelineRange(ownerPluginId?: string): boolean {
  const held = rangeOverride;
  if (!held || (ownerPluginId !== undefined && held.ownerPluginId !== ownerPluginId)) return false;
  rangeOverride = null;
  // The dock that held it may be gone (closed, or replaced by a project load).
  if (getTimelineControl() !== held.control) return true;
  const { control, snapshot } = held;
  const restore = { control, snapshot };
  let aborted = false;
  const superseded = () => {
    if (
      rangeOverride !== null ||
      restoringSnapshot !== restore ||
      getTimelineControl() !== control
    ) {
      aborted = true;
    }
    return aborted;
  };
  restoringSnapshot = restore;
  try {
    if (snapshot.datesUrl && typeof control.setConfig === "function") {
      // `setDates` clears `datesUrl`; `setConfig` restores both the explicit date
      // list and its source URL without refetching. Preserve live playback, which
      // `setConfig` pauses.
      const wasPlaying = control.getState().isPlaying;
      const live = control.getConfig();
      const restored: TimeSliderConfig = {
        ...live,
        startDate: snapshot.start,
        interval: snapshot.interval ?? live.interval,
        granularity: snapshot.granularity,
        granularities: [...snapshot.granularities],
        dates: snapshot.dates ? [...snapshot.dates] : undefined,
        datesUrl: snapshot.datesUrl,
      };
      if (snapshot.end === undefined) delete restored.endDate;
      else restored.endDate = snapshot.end;
      control.setConfig(restored);
      if (wasPlaying && !superseded() && !control.getState().isPlaying) control.play();
    } else {
      // If an explicit date list was added while held and the snapshot was
      // continuous, clear it first so `setRange` restores the full range.
      if (
        !snapshot.dates?.length &&
        control.getConfig().dates?.length &&
        typeof control.setDates === "function"
      ) {
        control.setDates(null);
        if (superseded()) return true;
      }
      // Restore range + granularity before shrinking the pill list so
      // `setGranularities` does not first snap to an unrelated pill, and stop if
      // a synchronous timeline listener claims a new range mid-restore.
      control.setRange(snapshot.start, snapshot.end, snapshot.interval, snapshot.granularity);
      if (superseded()) return true;
      control.setGranularities(snapshot.granularities);
      if (superseded()) return true;
      if (snapshot.dates?.length && typeof control.setDates === "function") {
        control.setDates(snapshot.dates);
        if (superseded()) return true;
        // `setDates` drops any start/end clip; re-apply the snapped bounds and interval.
        control.setRange(snapshot.start, snapshot.end, snapshot.interval, snapshot.granularity);
      }
    }
    superseded();
  } finally {
    if (restoringSnapshot === restore) restoringSnapshot = null;
  }
  if (aborted) return true;
  runtime?.reconcileTimelineRange?.(control);
  return true;
}

/** Releases the range a plugin holds, when it deactivates. */
export function releaseTimelineRangeByOwner(ownerPluginId: string): void {
  clearTimelineRange(ownerPluginId);
}

/**
 * Changes the Time Slider's step unit, offering it if the dock does not yet.
 * Like a click on the dock's own unit pills it is not held: a later change to
 * the bound layers may reset it, unless a range is held by
 * {@link setTimelineRange}. Never opens the dock.
 *
 * @param granularity - "second", "minute", "hour", "day", "month" or "year".
 * @returns False when the dock is not open or the unit is unknown.
 */
export function setTimelineGranularity(granularity: string): boolean {
  const control = getTimelineControl();
  if (!control || !isGranularity(granularity)) return false;
  control.setGranularities(
    offerGranularity(control.getConfig().granularities ?? TIME_GRANULARITIES, granularity),
  );
  control.setGranularity(granularity);
  return true;
}

interface TimelineSubscription {
  listener: (state: GeoLibreTimelineState) => void;
  ownerPluginId?: string;
}
const timelineSubscriptions = new Set<TimelineSubscription>();
// The control the shared `statechange` handler is attached to, if any.
let watchedControl: ReturnType<typeof getActiveTimeSliderControl> = null;

const cloneTimelineState = (state: GeoLibreTimelineState): GeoLibreTimelineState => ({
  ...state,
  time: new Date(state.time),
  start: new Date(state.start),
  end: new Date(state.end),
});

// States waiting for delivery, each with the subscriptions that existed when it
// happened, and whether a delivery pass is running. A listener that moves the
// slider re-enters the handler mid-pass; queueing keeps every listener seeing
// the states in the order they happened, and the recipient snapshot keeps a
// listener added mid-pass from receiving changes that preceded it.
interface PendingTimelineState {
  state: GeoLibreTimelineState;
  recipients: TimelineSubscription[];
}
const pendingTimelineStates: PendingTimelineState[] = [];
let emittingTimeline = false;
// States one delivery pass may deliver before it gives up, so a listener that
// moves the timeline on every call cannot freeze the page.
const MAX_TIMELINE_STATES_PER_PASS = 1000;

// The last state queued for delivery while a control is watched. The dock's
// `statechange` also fires for edits that leave the timeline alone (collapse,
// speed, loop, theme, source properties), so states equal to it are skipped.
let lastTimelineState: GeoLibreTimelineState | null = null;

const sameTimelineState = (a: GeoLibreTimelineState, b: GeoLibreTimelineState): boolean =>
  a.time.getTime() === b.time.getTime() &&
  a.start.getTime() === b.start.getTime() &&
  a.end.getTime() === b.end.getTime() &&
  a.playing === b.playing &&
  a.granularity === b.granularity;

function emitTimelineState(force = false): void {
  const state = getTimelineState();
  if (!state) return;
  if (!force && lastTimelineState && sameTimelineState(lastTimelineState, state)) return;
  lastTimelineState = state;
  pendingTimelineStates.push({ state, recipients: [...timelineSubscriptions] });
  if (emittingTimeline) return;
  emittingTimeline = true;
  try {
    let delivered = 0;
    for (let next = pendingTimelineStates.shift(); next; next = pendingTimelineStates.shift()) {
      if (++delivered > MAX_TIMELINE_STATES_PER_PASS) {
        pendingTimelineStates.length = 0;
        console.warn(
          "[GeoLibre] timeline listeners kept moving the Time Slider; dropped the remaining notifications",
        );
        break;
      }
      for (const subscription of next.recipients) {
        // Skip a subscription dropped since this state was queued.
        if (!timelineSubscriptions.has(subscription)) continue;
        try {
          subscription.listener(cloneTimelineState(next.state));
        } catch (error) {
          console.warn("[GeoLibre] timeline listener", error);
        }
      }
    }
  } finally {
    emittingTimeline = false;
  }
}

// The control's `statechange` handler; it ignores any event arguments.
const onTimelineStateChange = (): void => emitTimelineState();

function watchTimelineControl(announce: boolean): void {
  const wanted = timelineSubscriptions.size > 0 ? getTimelineControl() : null;
  if (wanted === watchedControl) return;
  watchedControl?.off("statechange", onTimelineStateChange);
  watchedControl = wanted;
  watchedControl?.on("statechange", onTimelineStateChange);
  // Changes made while unwatched never reached the handler, so start the
  // comparison from the control's current state.
  lastTimelineState = getTimelineState();
  if (announce && wanted) emitTimelineState(true);
}

/**
 * Follows the Time Slider: `listener` runs after every change while the dock is
 * open, and moves to a replacement dock (a project load) by itself.
 *
 * @param listener - Called with the new state.
 * @param ownerPluginId - The plugin the subscription belongs to, injected by the
 *   plugin manager so it can be dropped on deactivation.
 * @returns An unsubscribe function.
 */
export function subscribeTimeline(
  listener: (state: GeoLibreTimelineState) => void,
  ownerPluginId?: string,
): () => void {
  const subscription: TimelineSubscription = { listener, ownerPluginId };
  timelineSubscriptions.add(subscription);
  watchTimelineControl(false);
  return () => {
    timelineSubscriptions.delete(subscription);
    watchTimelineControl(false);
  };
}

/** Drops every timeline subscription a plugin owns (on deactivation). */
export function unsubscribeTimelineByOwner(ownerPluginId: string): void {
  for (const subscription of [...timelineSubscriptions]) {
    if (subscription.ownerPluginId === ownerPluginId) timelineSubscriptions.delete(subscription);
  }
  watchTimelineControl(false);
}

/**
 * Re-points timeline subscriptions after the dock's control was created,
 * replaced or removed. Called by the Time Slider plugin.
 */
export function syncTimelineControl(): void {
  watchTimelineControl(true);
}

/** Activate through the host so lazy setup, policy, and saved state precede edits. */
export async function applyTimeSliderConfig(
  app: GeoLibreAppAPI,
  build: (current: TimeSliderConfig | null) => TimeSliderConfig,
): Promise<boolean> {
  const generation = useAppStore.getState().projectGeneration;
  const renderer = app.getMapRenderer?.() ?? useAppStore.getState().primaryRenderer;
  if (!getActiveTimeSliderControl() && !(await app.activatePlugin?.(TIME_SLIDER_PLUGIN_ID)))
    return false;
  if (
    generation !== useAppStore.getState().projectGeneration ||
    renderer !== (app.getMapRenderer?.() ?? useAppStore.getState().primaryRenderer)
  )
    return false;
  return runtime?.applyTimeSliderConfig(app, build) ?? false;
}

/**
 * Marker placed on every GeoLibre store layer that mirrors a time-slider
 * source, used to reconcile and prune the plugin's layers without touching any
 * others (mirrors the Esri Wayback `sourceKind` convention).
 *
 * Exported as {@link TIME_SLIDER_SOURCE_KIND} so the Style panel can recognize
 * these layers and offer the symbology their dock source supports.
 */
export const TIME_SLIDER_SOURCE_KIND = "time-slider";

/**
 * Rebuilds the parts of a saved source that JSON cannot carry.
 *
 * @param spec - A source read back from a saved project.
 * @returns The source with its runtime parts restored, the source unchanged
 *   when it is not the rehydrator's, or null to drop a source that cannot be
 *   rebuilt.
 */
export type TimeSliderSourceRehydrator = (spec: SourceSpec) => SourceSpec | null | undefined;

const sourceRehydrators = new Set<TimeSliderSourceRehydrator>();

/**
 * Lets another plugin restore a source whose URL is a resolver function.
 *
 * The library accepts a function for a source's `url`/`tiles` (one URL per
 * date), and a function does not survive the project file. A plugin that adds
 * such a source also stores a serializable description on the spec and
 * registers a rehydrator here to turn that description back into the resolver
 * when the project is reopened (the Planetary Computer panel's dated stacks).
 *
 * @param rehydrator - Recognizes the plugin's sources and restores them.
 * @returns A function that unregisters the rehydrator.
 */
export function registerTimeSliderSourceRehydrator(
  rehydrator: TimeSliderSourceRehydrator,
): () => void {
  sourceRehydrators.add(rehydrator);
  return () => sourceRehydrators.delete(rehydrator);
}

export function rehydrateTimeSliderSources(sources: SourceSpec[]): SourceSpec[] {
  const restored: SourceSpec[] = [];
  for (const source of sources) {
    let next: SourceSpec | null = source;
    for (const rehydrator of sourceRehydrators) {
      const result: SourceSpec | null | undefined = rehydrator(next);
      if (result === null) {
        next = null;
        break;
      }
      if (result) next = result;
    }
    if (next) restored.push(next);
  }
  return restored;
}

/**
 * Read the binding stored on a layer's metadata, if any. Used by the Layers
 * panel to decide between the Bind and Unbind actions, and by
 * {@link isTimeSliderIdle}. Returns either kind: a vector-filter
 * {@link TimeBinding} or a data cube's {@link SelectorTimeBinding}.
 *
 * @param layer - A store layer.
 * @returns The binding, or `undefined` when the layer is not time-bound.
 */
export function getLayerTimeBinding(layer: {
  metadata?: Record<string, unknown>;
}): TimeBinding | SelectorTimeBinding | undefined {
  const binding = layer.metadata?.timeBinding;
  if (isSelectorTimeBinding(binding)) return binding;
  const filterBinding = binding as TimeBinding | undefined;
  return filterBinding && typeof filterBinding.property === "string" ? filterBinding : undefined;
}

/**
 * Whether the Time Slider has nothing left to drive. The Layers panel calls
 * this after removing a binding so the plugin switches itself off once the last
 * one is gone, rather than leaving the dock over a map it no longer affects.
 *
 * The slider drives three unrelated things, and all three have to be clear
 * before it is safe to switch off:
 *
 * - store layers carrying a binding, of either kind: a vector
 *   {@link TimeBinding} or a data cube's {@link SelectorTimeBinding};
 * - the dock's own sources (COG stacks, mosaics, tile templates added through
 *   its "Add data" form), which are mirrored into the store under
 *   {@link TIME_SLIDER_SOURCE_KIND};
 * - KML `<TimeSpan>` / `<TimeStamp>` ground overlays and placemark layers, which
 *   the slider animates by visibility rather than by filter.
 *
 * The last two matter because the dock is the only way to reach them: turning
 * the plugin off while either exists would take the user's own timeline data
 * with it.
 *
 * @returns True when no bindings, dock sources, or timespan overlays remain.
 */
export function isTimeSliderIdle(): boolean {
  for (const layer of useAppStore.getState().layers) {
    if (getLayerTimeBinding(layer)) return false;
    if (layer.metadata?.sourceKind === TIME_SLIDER_SOURCE_KIND) return false;
    const span = layer.metadata?.timeSpan as { begin?: unknown } | undefined;
    if (span && typeof span.begin === "number") return false;
  }
  return true;
}
