import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import {
  getTimelineState,
  provideTimeSliderRuntime,
  setTimelinePlaying,
  setTimelineTime,
  subscribeTimeline,
  syncTimelineControl,
} from "../packages/plugins/src/time-slider-state";
import type {
  GeoLibreAppAPI,
  GeoLibrePlugin,
  GeoLibreTimelineState,
} from "../packages/plugins/src/types";

// A stand-in for the dock's TimeSliderControl: the slice of its API the
// timeline functions use, with the same `statechange` semantics (one event per
// change, emitted after the state moved).
class FakeControl {
  currentDate = new Date("2026-01-01T06:00:00Z");
  startDate = new Date("2026-01-01T00:00:00Z");
  endDate = new Date("2026-01-01T12:00:00Z");
  isPlaying = false;
  granularity = "hour";
  handlers = new Set<() => void>();
  getState() {
    return {
      currentDate: this.currentDate,
      startDate: this.startDate,
      endDate: this.endDate,
      isPlaying: this.isPlaying,
      granularity: this.granularity,
    };
  }
  goTo(date: Date) {
    if (date.getTime() === this.currentDate.getTime()) return;
    this.currentDate = date;
    this.emit();
  }
  play() {
    this.isPlaying = true;
    this.emit();
  }
  pause() {
    this.isPlaying = false;
    this.emit();
  }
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
  syncTimelineControl();
};

// Every subscription a test makes, released after it so tests stay independent.
const subscriptions: Array<() => void> = [];
const follow = (listener: (state: GeoLibreTimelineState) => void) => {
  const unsubscribe = subscribeTimeline(listener);
  subscriptions.push(unsubscribe);
  return unsubscribe;
};

afterEach(() => {
  for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
});

beforeEach(() => {
  provideTimeSliderRuntime({
    getActiveTimeSliderControl: () => control as never,
    getMountedTimeSliderControl: () => control as never,
    applyTimeSliderConfig: async () => true,
  });
  open(null);
});

describe("timeline API", () => {
  it("reports null while the dock is closed and rejects writes", () => {
    assert.equal(getTimelineState(), null);
    assert.equal(setTimelineTime(new Date()), false);
    assert.equal(setTimelinePlaying(true), false);
  });

  it("reads the state as plain copies", () => {
    open(new FakeControl());
    const state = getTimelineState();
    assert.deepEqual(state, {
      time: new Date("2026-01-01T06:00:00Z"),
      start: new Date("2026-01-01T00:00:00Z"),
      end: new Date("2026-01-01T12:00:00Z"),
      playing: false,
      granularity: "hour",
    });
    state!.time.setUTCHours(0);
    assert.equal(control!.currentDate.getUTCHours(), 6, "mutating the copy leaves the dock alone");
  });

  it("moves the marker, clamped to the range", () => {
    open(new FakeControl());
    assert.equal(setTimelineTime(new Date("2026-01-01T09:00:00Z")), true);
    assert.equal(control!.currentDate.toISOString(), "2026-01-01T09:00:00.000Z");
    setTimelineTime(new Date("2030-01-01T00:00:00Z"));
    assert.equal(control!.currentDate.toISOString(), "2026-01-01T12:00:00.000Z");
    setTimelineTime(new Date("2000-01-01T00:00:00Z"));
    assert.equal(control!.currentDate.toISOString(), "2026-01-01T00:00:00.000Z");
    assert.equal(setTimelineTime(new Date("nope")), false);
    assert.equal(setTimelineTime("2026-01-01" as never), false);
  });

  it("plays and pauses without re-triggering an unchanged state", () => {
    open(new FakeControl());
    const seen: boolean[] = [];
    follow((state) => seen.push(state.playing));
    assert.equal(setTimelinePlaying(true), true);
    assert.equal(setTimelinePlaying(true), true);
    assert.equal(setTimelinePlaying(false), true);
    assert.deepEqual(seen, [true, false], "the repeated play is a no-op");
  });

  it("notifies once per change and not after unsubscribe", () => {
    open(new FakeControl());
    const times: string[] = [];
    const unsubscribe = follow((state) => times.push(state.time.toISOString()));
    assert.deepEqual(times, [], "subscribing does not call the listener");
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    assert.deepEqual(times, ["2026-01-01T07:00:00.000Z"]);
    unsubscribe();
    assert.equal(control!.handlers.size, 0, "the control handler is released");
    setTimelineTime(new Date("2026-01-01T08:00:00Z"));
    assert.equal(times.length, 1);
  });

  it("gives each listener its own copy of the state", () => {
    open(new FakeControl());
    const seen: GeoLibreTimelineState[] = [];
    follow((state) => {
      state.time.setUTCHours(0);
      state.start.setUTCFullYear(1999);
      state.end.setUTCFullYear(1999);
    });
    follow((state) => seen.push(state));
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    assert.equal(seen[0].time.toISOString(), "2026-01-01T07:00:00.000Z");
    assert.equal(seen[0].start.getUTCFullYear(), 2026);
    assert.equal(seen[0].end.getUTCFullYear(), 2026);
  });

  it("delivers nested updates after the current pass, in order", () => {
    open(new FakeControl());
    const seen: string[] = [];
    let moved = false;
    follow((state) => {
      if (!moved) {
        moved = true;
        setTimelineTime(new Date("2026-01-01T08:00:00Z"));
      }
      void state;
    });
    follow((state) => seen.push(state.time.toISOString()));
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    assert.deepEqual(seen, ["2026-01-01T07:00:00.000Z", "2026-01-01T08:00:00.000Z"]);
  });

  it("does not deliver changes queued before a listener subscribed mid-pass", () => {
    open(new FakeControl());
    const late: string[] = [];
    let moved = false;
    follow(() => {
      if (moved) return;
      moved = true;
      setTimelineTime(new Date("2026-01-01T08:00:00Z"));
      setTimelineTime(new Date("2026-01-01T09:00:00Z"));
      follow((state) => late.push(state.time.toISOString()));
    });
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    assert.deepEqual(late, [], "08:00 and 09:00 happened before the late listener subscribed");
    setTimelineTime(new Date("2026-01-01T10:00:00Z"));
    assert.deepEqual(late, ["2026-01-01T10:00:00.000Z"]);
  });

  it("stops a listener that keeps moving the timeline", () => {
    open(new FakeControl());
    const warn = console.warn;
    const warnings: unknown[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
      let calls = 0;
      const stop = follow((state) => {
        calls++;
        // Ping-pong between two hours forever.
        const hour = state.time.getUTCHours() === 7 ? 8 : 7;
        setTimelineTime(new Date(Date.UTC(2026, 0, 1, hour)));
      });
      setTimelineTime(new Date("2026-01-01T07:00:00Z"));
      assert.equal(calls, 1000);
      assert.equal(warnings.length, 1);
      stop();
    } finally {
      console.warn = warn;
    }
    const later: string[] = [];
    follow((state) => later.push(state.time.toISOString()));
    setTimelineTime(new Date("2026-01-01T03:00:00Z"));
    assert.deepEqual(
      later,
      ["2026-01-01T03:00:00.000Z"],
      "delivery recovers after the guard trips",
    );
  });

  it("keeps a failing listener from blocking the others", () => {
    open(new FakeControl());
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const seen: number[] = [];
      follow(() => {
        throw new Error("boom");
      });
      follow(() => seen.push(1));
      setTimelineTime(new Date("2026-01-01T08:00:00Z"));
      assert.deepEqual(seen, [1]);
    } finally {
      console.warn = warn;
    }
  });

  it("follows the dock across a replaced control and a closed dock", () => {
    const first = new FakeControl();
    open(first);
    const seen: GeoLibreTimelineState[] = [];
    const unsubscribe = follow((state) => seen.push(state));

    open(null);
    assert.equal(first.handlers.size, 0, "the closed dock's handler is released");
    assert.equal(seen.length, 0, "closing does not call the listener");

    const second = new FakeControl();
    second.currentDate = new Date("2026-01-01T03:00:00Z");
    open(second);
    assert.equal(seen.length, 1, "a newly opened dock announces its state");
    assert.equal(seen[0].time.toISOString(), "2026-01-01T03:00:00.000Z");
    setTimelineTime(new Date("2026-01-01T04:00:00Z"));
    assert.equal(seen.length, 2);

    unsubscribe();
    assert.equal(second.handlers.size, 0);
  });

  it("skips dock events that leave the timeline unchanged", () => {
    open(new FakeControl());
    const seen: string[] = [];
    follow((state) => seen.push(state.time.toISOString()));
    control!.emit(); // e.g. a speed, theme or collapse change
    assert.deepEqual(seen, []);
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    control!.emit();
    assert.deepEqual(seen, ["2026-01-01T07:00:00.000Z"]);
    control!.granularity = "day";
    control!.emit();
    assert.equal(seen.length, 2, "a granularity change is delivered");
  });

  it("announces a replacement dock even when its state is unchanged", () => {
    open(new FakeControl());
    const seen: GeoLibreTimelineState[] = [];
    follow((state) => seen.push(state));
    open(new FakeControl());
    assert.equal(seen.length, 1);
  });

  it("does not compare against a state from before it was watching", () => {
    const first = new FakeControl();
    open(first);
    const unsubscribe = follow(() => undefined);
    unsubscribe(); // unwatched from here
    first.currentDate = new Date("2026-01-01T09:00:00Z");
    const seen: string[] = [];
    follow((state) => seen.push(state.time.toISOString()));
    setTimelineTime(new Date("2026-01-01T06:00:00Z"));
    assert.deepEqual(seen, ["2026-01-01T06:00:00.000Z"]);
  });

  it("treats a control its map already removed as closed", () => {
    const removed = new FakeControl();
    open(removed);
    const seen: GeoLibreTimelineState[] = [];
    follow((state) => seen.push(state));
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => removed as never,
      getMountedTimeSliderControl: () => null,
      applyTimeSliderConfig: async () => true,
    });
    syncTimelineControl();
    assert.equal(getTimelineState(), null);
    assert.equal(setTimelineTime(new Date("2026-01-01T07:00:00Z")), false);
    assert.equal(setTimelinePlaying(true), false);
    assert.equal(removed.handlers.size, 0, "listeners leave the removed control");
  });

  it("subscribing while the dock is closed attaches when it opens", () => {
    const seen: GeoLibreTimelineState[] = [];
    const unsubscribe = follow((state) => seen.push(state));
    open(new FakeControl());
    assert.equal(seen.length, 1);
    unsubscribe();
  });
});

function plugin(id: string, activate: GeoLibrePlugin["activate"]): GeoLibrePlugin {
  return { id, name: id, version: "0.1.0", activate, deactivate: () => undefined };
}

describe("PluginManager timeline scoping", () => {
  const hostApp = {
    getTimelineState,
    onTimelineChange: subscribeTimeline,
    setTimelineTime,
    setTimelinePlaying,
  } as unknown as GeoLibreAppAPI;

  it("drops a plugin's listeners when it deactivates, and only its own", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    const calls: string[] = [];
    for (const id of ["tl-a", "tl-b"]) {
      manager.register(
        plugin(id, (api) => {
          api.onTimelineChange?.(() => calls.push(id));
        }),
      );
      manager.activate(id, hostApp);
    }
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    assert.deepEqual(calls, ["tl-a", "tl-b"]);

    manager.deactivate("tl-a", hostApp);
    setTimelineTime(new Date("2026-01-01T08:00:00Z"));
    assert.deepEqual(calls, ["tl-a", "tl-b", "tl-b"]);

    manager.deactivate("tl-b", hostApp);
    assert.equal(control!.handlers.size, 0, "no handler is left on the control");
  });

  it("gives a plugin that is not active a no-op subscription", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    let scoped: GeoLibreAppAPI | undefined;
    manager.register(plugin("tl-late", (api) => void (scoped = api)));
    manager.activate("tl-late", hostApp);
    manager.deactivate("tl-late", hostApp);
    const calls: number[] = [];
    // A late call (a timer or pending promise) after deactivation.
    scoped!.onTimelineChange?.(() => calls.push(1))();
    setTimelineTime(new Date("2026-01-01T07:00:00Z"));
    assert.deepEqual(calls, []);
    assert.equal(control!.handlers.size, 0);
  });

  it("ignores timeline writes from a plugin that is no longer active", () => {
    open(new FakeControl());
    const manager = new PluginManager();
    let scoped: GeoLibreAppAPI | undefined;
    manager.register(plugin("tl-stale", (api) => void (scoped = api)));
    manager.activate("tl-stale", hostApp);
    assert.equal(scoped!.setTimelineTime?.(new Date("2026-01-01T07:00:00Z")), true);
    manager.deactivate("tl-stale", hostApp);
    assert.equal(scoped!.setTimelineTime?.(new Date("2026-01-01T09:00:00Z")), false);
    assert.equal(scoped!.setTimelinePlaying?.(true), false);
    assert.equal(control!.currentDate.toISOString(), "2026-01-01T07:00:00.000Z");
    assert.equal(control!.isPlaying, false);
  });

  it("accepts a Date from another realm", async () => {
    open(new FakeControl());
    const { runInNewContext } = await import("node:vm");
    const foreign = runInNewContext('new Date("2026-01-01T05:00:00Z")') as Date;
    assert.equal(foreign instanceof Date, false);
    assert.equal(setTimelineTime(foreign), true);
    assert.equal(control!.currentDate.toISOString(), "2026-01-01T05:00:00.000Z");
  });
});
