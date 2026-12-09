import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import { TimeSliderControl, type TimeSliderConfig } from "maplibre-gl-time-slider";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import {
  __reconcileBoundLayersForTests,
  applyTimeSliderConfig,
  getActiveTimeSliderControl,
  getMountedTimeSliderControl,
  maplibreTimeSliderPlugin,
} from "../packages/plugins/src/plugins/maplibre-time-slider";
import { offerGranularity } from "../packages/plugins/src/temporal-layers";
import { pickGranularity } from "../packages/plugins/src/time-slider-binding";
import {
  clearTimelineRange,
  getTimelineState,
  hasTimelineRangeOverride,
  provideTimeSliderRuntime,
  resetTimelineRangeOverride,
  setTimelineGranularity,
  setTimelineRange,
  subscribeTimeline,
  syncTimelineControl,
} from "../packages/plugins/src/time-slider-state";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../packages/plugins/src/types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("pickGranularity", () => {
  it("steps by second below 5 minutes and by minute below 2 hours", () => {
    assert.equal(pickGranularity(1), "second");
    assert.equal(pickGranularity(5 * MINUTE - 1), "second");
    assert.equal(pickGranularity(5 * MINUTE), "minute");
    assert.equal(pickGranularity(HOUR), "minute");
    assert.equal(pickGranularity(2 * HOUR - 1), "minute");
  });

  it("keeps the existing hour, day, month and year choices", () => {
    assert.equal(pickGranularity(2 * HOUR), "hour");
    assert.equal(pickGranularity(2 * DAY), "hour");
    assert.equal(pickGranularity(2 * DAY + 1), "day");
    assert.equal(pickGranularity(120 * DAY), "day");
    assert.equal(pickGranularity(121 * DAY), "month");
    assert.equal(pickGranularity(3 * 365 * DAY), "month");
    assert.equal(pickGranularity(3 * 365 * DAY + 1), "year");
  });

  it("keeps the hour default for a single instant or a bad span", () => {
    assert.equal(pickGranularity(0), "hour");
    assert.equal(pickGranularity(-5), "hour");
    assert.equal(pickGranularity(Number.NaN), "hour");
  });
});

describe("offerGranularity", () => {
  it("adds the needed unit in front and leaves an offered one alone", () => {
    assert.deepEqual(offerGranularity(["year", "month", "day"], "hour"), [
      "hour",
      "year",
      "month",
      "day",
    ]);
    assert.deepEqual(offerGranularity(["year", "month", "day"], "day"), ["year", "month", "day"]);
  });

  it("brings the coarser sub-hour units along", () => {
    assert.deepEqual(offerGranularity(["year", "day"], "minute"), [
      "minute",
      "hour",
      "year",
      "day",
    ]);
    assert.deepEqual(offerGranularity(["hour", "day"], "second"), [
      "second",
      "minute",
      "hour",
      "day",
    ]);
  });
});

// The slice of the dock's TimeSliderControl the range API uses.
class FakeControl {
  config = {
    startDate: "2020-01-01T00:00:00.000Z",
    endDate: "2030-01-01T00:00:00.000Z" as string | undefined,
    interval: 1 as number | undefined,
    granularity: "year",
    granularities: ["year", "month", "day"],
  };
  currentDate = new Date("2020-01-01T00:00:00Z");
  isPlaying = false;
  handlers = new Set<() => void>();
  calls: string[] = [];
  getConfig() {
    return this.config;
  }
  getState() {
    return {
      currentDate: this.currentDate,
      startDate: new Date(this.config.startDate),
      endDate: new Date(this.config.endDate ?? Date.now()),
      isPlaying: this.isPlaying,
      granularity: this.config.granularity,
    };
  }
  setRange(start: Date | string, end?: Date | string, interval?: number, granularity?: string) {
    this.calls.push("setRange");
    this.config.startDate = new Date(start).toISOString();
    this.config.endDate = end === undefined ? undefined : new Date(end).toISOString();
    if (interval !== undefined) this.config.interval = interval;
    if (granularity) this.config.granularity = granularity;
    this.emit();
  }
  setGranularities(units: string[]) {
    this.calls.push("setGranularities");
    this.config.granularities = [...units];
  }
  setGranularity(unit: string) {
    this.calls.push("setGranularity");
    this.config.granularity = unit;
    this.emit();
  }
  goTo() {}
  play() {}
  pause() {}
  on(_event: string, handler: () => void) {
    this.handlers.add(handler);
  }
  off(_event: string, handler: () => void) {
    this.handlers.delete(handler);
  }
  emit() {
    for (const handler of [...this.handlers]) handler();
  }
}

let control: FakeControl | null = null;
const open = (next: FakeControl | null) => {
  control = next;
  resetTimelineRangeOverride();
  syncTimelineControl();
};

beforeEach(() => {
  provideTimeSliderRuntime({
    getActiveTimeSliderControl: () => control as never,
    getMountedTimeSliderControl: () => control as never,
    applyTimeSliderConfig: async () => true,
    reconcileTimelineRange: (target) => __reconcileBoundLayersForTests(target),
  });
  open(null);
});

afterEach(() => {
  resetTimelineRangeOverride();
});

const range = (startIso: string, endIso: string, extra = {}) => ({
  start: new Date(startIso),
  end: new Date(endIso),
  ...extra,
});

describe("setTimelineRange", () => {
  it("returns false without a dock and never opens one", () => {
    assert.equal(setTimelineRange(range("2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z")), false);
    assert.equal(setTimelineGranularity("minute"), false);
    assert.equal(clearTimelineRange(), false);
    assert.equal(hasTimelineRangeOverride(), false);
  });

  it("sets a sub-hour range, deriving and offering the unit", () => {
    open(new FakeControl());
    assert.equal(setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z")), true);
    assert.equal(control!.config.startDate, "2026-01-01T08:00:00.000Z");
    assert.equal(control!.config.endDate, "2026-01-01T09:00:00.000Z");
    assert.equal(control!.config.granularity, "minute");
    assert.deepEqual(control!.config.granularities, ["minute", "hour", "year", "month", "day"]);
    assert.deepEqual(control!.calls, ["setGranularities", "setRange"], "the unit is offered first");
    assert.equal(getTimelineState()?.granularity, "minute");
  });

  it("honours an explicit unit and interval", () => {
    open(new FakeControl());
    assert.equal(
      setTimelineRange(
        range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z", {
          granularity: "second",
          interval: 15,
        }),
      ),
      true,
    );
    assert.equal(control!.config.granularity, "second");
    assert.equal(control!.config.interval, 15);
    assert.deepEqual(control!.config.granularities.slice(0, 3), ["second", "minute", "hour"]);
    // Omitting interval resets the step size to 1 rather than keeping 15.
    assert.equal(
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z")),
      true,
    );
    assert.equal(control!.config.interval, 1);
  });

  it("rejects invalid requests without touching the dock", () => {
    open(new FakeControl());
    const ok = range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z");
    assert.equal(setTimelineRange({ ...ok, start: new Date("nope") }), false);
    assert.equal(setTimelineRange({ ...ok, start: "2026-01-01" as never }), false);
    assert.equal(setTimelineRange({ start: ok.end, end: ok.start }), false);
    assert.equal(setTimelineRange({ start: ok.start, end: ok.start }), false);
    assert.equal(setTimelineRange({ ...ok, granularity: "week" as never }), false);
    assert.equal(setTimelineRange({ ...ok, interval: 0 }), false);
    assert.equal(setTimelineRange({ ...ok, interval: 1.5 }), false);
    assert.equal(
      setTimelineRange({ ...ok, granularity: "second", interval: Number.MAX_SAFE_INTEGER }),
      false,
    );
    assert.equal(setTimelineRange(null as never), false);
    assert.deepEqual(control!.calls, []);
    assert.equal(hasTimelineRangeOverride(), false);
  });

  it("notifies timeline listeners like any other change", () => {
    open(new FakeControl());
    const seen: Array<[string, string, string]> = [];
    const stop = subscribeTimeline((state) =>
      seen.push([state.start.toISOString(), state.end.toISOString(), state.granularity]),
    );
    try {
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"));
      assert.deepEqual(seen.at(-1), [
        "2026-01-01T08:00:00.000Z",
        "2026-01-01T09:00:00.000Z",
        "minute",
      ]);
    } finally {
      stop();
    }
  });

  it("restores the previous range when cleared, and only for the holder", () => {
    open(new FakeControl());
    const before = { ...control!.config, granularities: [...control!.config.granularities] };
    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    assert.equal(clearTimelineRange("plugin-b"), false, "another plugin cannot release it");
    assert.equal(hasTimelineRangeOverride(), true);
    assert.equal(clearTimelineRange("plugin-a"), true);
    assert.equal(hasTimelineRangeOverride(), false);
    assert.deepEqual(control!.config, before);
    assert.equal(clearTimelineRange("plugin-a"), false, "nothing left to release");
  });

  it("keeps the first snapshot across repeated sets and lets a later caller take over", () => {
    open(new FakeControl());
    const before = { ...control!.config, granularities: [...control!.config.granularities] };
    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    setTimelineRange(range("2026-01-01T08:10:00Z", "2026-01-01T08:20:00Z"), "plugin-b");
    assert.equal(clearTimelineRange("plugin-a"), false);
    assert.equal(clearTimelineRange("plugin-b"), true);
    assert.deepEqual(control!.config, before);
  });

  it("drops a range held for a dock that was replaced", () => {
    open(new FakeControl());
    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    const replacement = new FakeControl();
    open(replacement);
    assert.equal(hasTimelineRangeOverride(), false);
    assert.equal(clearTimelineRange("plugin-a"), false);
    assert.deepEqual(replacement.calls, [], "a replacement dock is left alone");
  });
});

describe("setTimelineGranularity", () => {
  it("changes the unit, offering it first, and rejects unknown units", () => {
    open(new FakeControl());
    assert.equal(setTimelineGranularity("minute"), true);
    assert.equal(control!.config.granularity, "minute");
    assert.ok(control!.config.granularities.includes("minute"));
    assert.deepEqual(control!.calls, ["setGranularities", "setGranularity"]);
    assert.equal(setTimelineGranularity("week"), false);
    assert.equal(setTimelineGranularity(1 as never), false);
    assert.equal(control!.config.granularity, "minute");
  });
});

describe("a held range and bound-layer reconciliation", () => {
  const frame = (id: string, begin: number): GeoLibreLayer => ({
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: { timeSpan: { begin, end: begin + 15 * MINUTE } },
  });
  const frames = () => [
    frame("f0", Date.UTC(2024, 0, 1)),
    frame("f1", Date.UTC(2024, 0, 1, 0, 45)),
  ];
  let previousLayers: GeoLibreLayer[] = [];
  beforeEach(() => {
    previousLayers = useAppStore.getState().layers;
  });
  afterEach(() => {
    useAppStore.setState({ layers: previousLayers });
    if (control) __reconcileBoundLayersForTests(control as never);
  });

  it("derives a minute step from sub-hour frames when nothing is held", () => {
    open(new FakeControl());
    useAppStore.setState({ layers: frames() });
    __reconcileBoundLayersForTests(control as never);
    assert.equal(control!.config.granularity, "minute");
    assert.equal(control!.config.startDate, "2024-01-01T00:00:00.000Z");
  });

  it("leaves a held range alone, then re-derives the range from the layers on release", () => {
    open(new FakeControl());
    setTimelineRange(range("2026-06-01T10:00:00Z", "2026-06-01T10:30:00Z"), "plugin-a");
    control!.calls.length = 0;
    useAppStore.setState({ layers: frames() });
    __reconcileBoundLayersForTests(control as never);
    assert.deepEqual(control!.calls, [], "reconcile did not touch the range");
    assert.equal(control!.config.startDate, "2026-06-01T10:00:00.000Z");

    assert.equal(clearTimelineRange("plugin-a"), true);
    assert.equal(control!.config.startDate, "2024-01-01T00:00:00.000Z", "bound layers apply again");
    assert.equal(control!.config.granularity, "minute");
  });

  it("restores the pre-binding range once a held range ends and the layers are gone", () => {
    open(new FakeControl());
    useAppStore.setState({ layers: frames() });
    __reconcileBoundLayersForTests(control as never);
    setTimelineRange(range("2026-06-01T10:00:00Z", "2026-06-01T10:30:00Z"), "plugin-a");
    useAppStore.setState({ layers: [] });
    __reconcileBoundLayersForTests(control as never);
    assert.equal(control!.config.startDate, "2026-06-01T10:00:00.000Z", "still held");
    clearTimelineRange("plugin-a");
    assert.equal(control!.config.startDate, "2020-01-01T00:00:00.000Z");
    assert.equal(control!.config.granularity, "year");
    assert.deepEqual(control!.config.granularities, ["year", "month", "day"]);
  });
});

function plugin(id: string, activate: GeoLibrePlugin["activate"]): GeoLibrePlugin {
  return { id, name: id, version: "0.1.0", activate, deactivate: () => undefined };
}

describe("PluginManager timeline range scoping", () => {
  const hostApp = {
    getTimelineState,
    setTimelineRange,
    clearTimelineRange,
    setTimelineGranularity,
  } as unknown as GeoLibreAppAPI;

  it("releases a plugin's range when it deactivates, and only its own", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    let scopedA: GeoLibreAppAPI | undefined;
    manager.register(plugin("rg-a", (api) => void (scopedA = api)));
    manager.register(plugin("rg-b", () => undefined));
    manager.activate("rg-a", hostApp);
    manager.activate("rg-b", hostApp);
    assert.equal(
      scopedA!.setTimelineRange?.(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z")),
      true,
    );
    manager.deactivate("rg-b", hostApp);
    assert.equal(hasTimelineRangeOverride(), true, "another plugin's deactivation keeps it");
    manager.deactivate("rg-a", hostApp);
    assert.equal(hasTimelineRangeOverride(), false);
    assert.equal(control!.config.startDate, "2020-01-01T00:00:00.000Z");
  });

  it("scopes clearTimelineRange to the caller", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    const scoped: Record<string, GeoLibreAppAPI> = {};
    for (const id of ["rg-c", "rg-d"]) {
      manager.register(plugin(id, (api) => void (scoped[id] = api)));
      manager.activate(id, hostApp);
    }
    scoped["rg-c"].setTimelineRange?.(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"));
    assert.equal(scoped["rg-d"].clearTimelineRange?.(), false);
    assert.equal(scoped["rg-c"].clearTimelineRange?.(), true);
    manager.deactivate("rg-c", hostApp);
    manager.deactivate("rg-d", hostApp);
  });

  it("ignores range writes from a plugin that is no longer active", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    let scoped: GeoLibreAppAPI | undefined;
    manager.register(plugin("rg-stale", (api) => void (scoped = api)));
    manager.activate("rg-stale", hostApp);
    manager.deactivate("rg-stale", hostApp);
    assert.equal(
      scoped!.setTimelineRange?.(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z")),
      false,
    );
    assert.equal(scoped!.setTimelineGranularity?.("minute"), false);
    assert.equal(scoped!.clearTimelineRange?.(), false);
    assert.deepEqual(control!.calls, []);
  });

  it("keeps a deactivated activation's timeline scope invalid after reactivation", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    const scopes: GeoLibreAppAPI[] = [];
    manager.register(plugin("rg-reopen", (api) => void scopes.push(api)));
    manager.activate("rg-reopen", hostApp);
    manager.deactivate("rg-reopen", hostApp);
    manager.activate("rg-reopen", hostApp);
    const [stale, live] = scopes;

    assert.equal(
      live.setTimelineRange?.(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z")),
      true,
    );
    assert.equal(stale.clearTimelineRange?.(), false);
    assert.equal(
      stale.setTimelineRange?.(range("2026-02-01T08:00:00Z", "2026-02-01T09:00:00Z")),
      false,
    );
    assert.equal(stale.setTimelineGranularity?.("second"), false);
    assert.equal(hasTimelineRangeOverride(), true);
    assert.equal(control!.config.startDate, "2026-01-01T08:00:00.000Z");
    assert.equal(control!.config.granularity, "minute");

    manager.deactivate("rg-reopen", hostApp);
    assert.equal(hasTimelineRangeOverride(), false);
  });
});

describe("ordinal date lists and reentrant release", () => {
  it("clears explicit dates for a continuous range and restores them on release", () => {
    const real = new TimeSliderControl({
      startDate: "2024-01-01T00:00:00Z",
      endDate: "2024-06-01T00:00:00Z",
      dates: ["2024-01-01T00:00:00Z", "2024-03-15T00:00:00Z", "2024-06-01T00:00:00Z"],
      granularity: "day",
      granularities: ["year", "month", "day"],
    });
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => real,
      getMountedTimeSliderControl: () => real,
      applyTimeSliderConfig: async () => true,
    });
    syncTimelineControl();

    assert.equal(
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a"),
      true,
    );
    assert.equal(getTimelineState()?.start.toISOString(), "2026-01-01T08:00:00.000Z");
    assert.equal(getTimelineState()?.end.toISOString(), "2026-01-01T09:00:00.000Z");
    assert.equal(getTimelineState()?.granularity, "minute");
    assert.equal(real.getDates(), undefined);

    assert.equal(clearTimelineRange("plugin-a"), true);
    assert.deepEqual(
      real.getDates()?.map((d) => d.toISOString()),
      ["2024-01-01T00:00:00.000Z", "2024-03-15T00:00:00.000Z", "2024-06-01T00:00:00.000Z"],
    );
    assert.equal(real.getState().granularity, "day");
  });

  it("restores both dates and datesUrl when an ordinal timeline was loaded from a URL", () => {
    const real = new TimeSliderControl({
      startDate: "2024-01-01T00:00:00Z",
      endDate: "2024-06-01T00:00:00Z",
      granularity: "day",
      granularities: ["year", "month", "day"],
    });
    real.setConfig({
      ...real.getConfig(),
      dates: ["2024-01-01T00:00:00.000Z", "2024-06-01T00:00:00.000Z"],
      datesUrl: "https://example.com/dates.json",
    });
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => real,
      getMountedTimeSliderControl: () => real,
      applyTimeSliderConfig: async () => true,
    });
    syncTimelineControl();

    assert.equal(
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a"),
      true,
    );
    assert.equal(getTimelineState()?.start.toISOString(), "2026-01-01T08:00:00.000Z");
    assert.equal(real.getDatesUrl(), undefined);

    assert.equal(clearTimelineRange("plugin-a"), true);
    assert.equal(real.getDatesUrl(), "https://example.com/dates.json");
    assert.deepEqual(
      real.getDates()?.map((d) => d.toISOString()),
      ["2024-01-01T00:00:00.000Z", "2024-06-01T00:00:00.000Z"],
    );
  });

  it("preserves playback when restoring a URL-backed ordinal timeline", () => {
    const real = new TimeSliderControl({
      startDate: "2024-01-01T00:00:00Z",
      endDate: "2024-06-01T00:00:00Z",
      granularity: "day",
      granularities: ["year", "month", "day"],
    });
    real.setConfig({
      ...real.getConfig(),
      dates: ["2024-01-01T00:00:00.000Z", "2024-06-01T00:00:00.000Z"],
      datesUrl: "https://example.com/dates.json",
    });
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => real,
      getMountedTimeSliderControl: () => real,
      applyTimeSliderConfig: async () => true,
    });
    syncTimelineControl();

    try {
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
      real.play();
      assert.equal(real.getState().isPlaying, true);
      assert.equal(clearTimelineRange("plugin-a"), true);
      assert.equal(real.getState().isPlaying, true);
      assert.equal(real.getDatesUrl(), "https://example.com/dates.json");
    } finally {
      real.pause();
    }
  });

  it("restores continuous mode when dates were added while a range was held", () => {
    const real = new TimeSliderControl({
      startDate: "2024-01-01T00:00:00Z",
      endDate: "2024-12-31T00:00:00Z",
      granularity: "day",
      granularities: ["year", "month", "day"],
    });
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => real,
      getMountedTimeSliderControl: () => real,
      applyTimeSliderConfig: async () => true,
    });
    syncTimelineControl();

    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    real.setDates(["2024-03-01T00:00:00Z", "2024-04-01T00:00:00Z"]);
    assert.equal(real.getDates()?.length, 2);

    assert.equal(clearTimelineRange("plugin-a"), true);
    assert.equal(real.getDates(), undefined);
    assert.equal(real.getState().startDate.toISOString(), "2024-01-01T00:00:00.000Z");
    assert.equal(real.getState().endDate.toISOString(), "2024-12-31T00:00:00.000Z");
  });

  it("keeps original ordinal dates when another plugin takes over mid-restore", () => {
    const real = new TimeSliderControl({
      startDate: "2024-01-01T00:00:00Z",
      endDate: "2024-06-01T00:00:00Z",
      dates: ["2024-01-01T00:00:00Z", "2024-03-15T00:00:00Z", "2024-06-01T00:00:00Z"],
      granularity: "day",
      granularities: ["year", "month", "day"],
    });
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => real,
      getMountedTimeSliderControl: () => real,
      applyTimeSliderConfig: async () => true,
    });
    syncTimelineControl();

    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    let claimed = false;
    const stop = subscribeTimeline(() => {
      if (claimed) return;
      claimed = true;
      setTimelineRange(range("2027-05-01T12:00:00Z", "2027-05-01T12:03:00Z"), "plugin-b");
    });
    try {
      assert.equal(clearTimelineRange("plugin-a"), true);
      assert.equal(getTimelineState()?.start.toISOString(), "2027-05-01T12:00:00.000Z");
      assert.equal(clearTimelineRange("plugin-b"), true);
      assert.deepEqual(
        real.getDates()?.map((d) => d.toISOString()),
        ["2024-01-01T00:00:00.000Z", "2024-03-15T00:00:00.000Z", "2024-06-01T00:00:00.000Z"],
      );
      assert.deepEqual(real.getGranularities(), ["day", "month", "year"]);
    } finally {
      stop();
    }
  });

  it("does not overwrite a range acquired synchronously by a listener during release", () => {
    open(new FakeControl());
    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    let claimed = false;
    const stop = subscribeTimeline(() => {
      if (claimed) return;
      claimed = true;
      setTimelineRange(range("2027-05-01T12:00:00Z", "2027-05-01T12:03:00Z"), "plugin-b");
    });
    try {
      assert.equal(clearTimelineRange("plugin-a"), true);
      assert.equal(hasTimelineRangeOverride(), true);
      assert.equal(control!.config.startDate, "2027-05-01T12:00:00.000Z");
      assert.equal(control!.config.endDate, "2027-05-01T12:03:00.000Z");
      assert.equal(control!.config.granularity, "second");
      assert.ok(control!.config.granularities.includes("second"));
      assert.equal(clearTimelineRange("plugin-a"), false);
      assert.equal(clearTimelineRange("plugin-b"), true);
    } finally {
      stop();
    }
  });

  it("stops restoration if an in-place config replacement clears the hold mid-restore", () => {
    open(new FakeControl());
    setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a");
    let replaced = false;
    const stop = subscribeTimeline(() => {
      if (replaced) return;
      replaced = true;
      resetTimelineRangeOverride();
      control!.setGranularities(["second", "minute", "hour", "day"]);
      control!.setGranularity("second");
    });
    try {
      assert.equal(clearTimelineRange("plugin-a"), true);
      assert.equal(control!.config.granularity, "second");
      assert.ok(control!.config.granularities.includes("second"));
    } finally {
      stop();
    }
  });
});

describe("Time Slider project save and load with a held range", () => {
  const host = {
    addMapControl: () => true,
    removeMapControl: () => {},
    getMapRenderer: () => "maplibre",
  } as unknown as GeoLibreAppAPI;

  beforeEach(() => {
    provideTimeSliderRuntime({
      getActiveTimeSliderControl,
      getMountedTimeSliderControl,
      applyTimeSliderConfig,
      reconcileTimelineRange: __reconcileBoundLayersForTests,
    });
  });

  afterEach(() => {
    maplibreTimeSliderPlugin.deactivate(host);
    resetTimelineRangeOverride();
  });

  it("serializes the pre-hold range in getProjectState while a hold is active", () => {
    assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
    const live = getActiveTimeSliderControl()!;
    live.setRange(new Date("2022-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"), 2, "month");
    live.setSpeed(750);

    assert.equal(
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a"),
      true,
    );
    const state = maplibreTimeSliderPlugin.getProjectState?.() as TimeSliderConfig;
    assert.equal(state.startDate, "2022-01-01T00:00:00.000Z");
    assert.equal(state.endDate, "2025-01-01T00:00:00.000Z");
    assert.equal(state.interval, 2);
    assert.equal(state.granularity, "month");
    assert.equal(state.speed, 750, "non-range live settings stay intact");
  });

  it("drops a held range on an in-place project load without restoring the old snapshot", () => {
    assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
    const live = getActiveTimeSliderControl()!;
    live.setRange(new Date("2022-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"), 1, "year");
    assert.equal(
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a"),
      true,
    );

    const nextProject: TimeSliderConfig = {
      ...live.getConfig(),
      startDate: "2021-06-01T00:00:00.000Z",
      endDate: "2021-06-15T00:00:00.000Z",
      granularity: "day",
      granularities: ["year", "month", "day"],
      interval: 1,
    };
    assert.equal(
      maplibreTimeSliderPlugin.applyProjectState?.(host, JSON.parse(JSON.stringify(nextProject))),
      true,
    );
    assert.equal(hasTimelineRangeOverride(), false);
    assert.equal(clearTimelineRange("plugin-a"), false);
    assert.equal(live.getConfig().startDate, "2021-06-01T00:00:00.000Z");
    assert.equal(live.getConfig().endDate, "2021-06-15T00:00:00.000Z");
  });

  it("drops a held range when applyTimeSliderConfig replaces the dock config", async () => {
    assert.notEqual(maplibreTimeSliderPlugin.activate(host), false);
    const live = getActiveTimeSliderControl()!;
    live.setRange(new Date("2022-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"), 1, "year");
    assert.equal(
      setTimelineRange(range("2026-01-01T08:00:00Z", "2026-01-01T09:00:00Z"), "plugin-a"),
      true,
    );

    let seenStart: string | undefined;
    const applied = await applyTimeSliderConfig(host, (current) => {
      seenStart = current?.startDate;
      return {
        ...current!,
        startDate: "2023-01-01T00:00:00.000Z",
        endDate: "2023-02-01T00:00:00.000Z",
        granularity: "day",
      };
    });
    assert.equal(applied, true);
    assert.equal(seenStart, "2022-01-01T00:00:00.000Z", "build sees the pre-hold range");
    assert.equal(hasTimelineRangeOverride(), false);
    assert.equal(clearTimelineRange("plugin-a"), false);
    assert.equal(live.getConfig().startDate, "2023-01-01T00:00:00.000Z");
  });
});
