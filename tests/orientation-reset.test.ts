import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ORIENTATION_RESET_MS, resetOrientation } from "../packages/map/src/orientation-reset";

/**
 * A map whose `easeTo` behaves like MapLibre's and Mapbox's: it ends the running
 * animation with a `moveend` carrying that animation's own event data.
 */
function makeMap({ instant = false } = {}) {
  const listeners = new Set<(event: object) => void>();
  const eases: Record<string, unknown>[] = [];
  let current: object | null = null;
  const end = () => {
    if (!current) return;
    const data = current;
    current = null;
    for (const listener of [...listeners]) listener({ type: "moveend", ...data });
  };
  return {
    listeners,
    eases,
    end,
    isMoving: () => current !== null,
    on: (_type: "moveend", listener: (event: object) => void) => listeners.add(listener),
    off: (_type: "moveend", listener: (event: object) => void) => listeners.delete(listener),
    easeTo(options: object, eventData: object = {}) {
      end();
      eases.push({ ...options });
      current = eventData;
      if (instant) end();
    },
  };
}

const duration = ORIENTATION_RESET_MS;

describe("resetOrientation (#4137)", () => {
  it("finishes a running bearing reset when the pitch reset starts, and vice versa", () => {
    for (const [first, second] of [
      [{ bearing: 0 }, { pitch: 0 }],
      [{ pitch: 0 }, { bearing: 0 }],
    ] as const) {
      const map = makeMap();
      resetOrientation(map, first);
      resetOrientation(map, second);
      assert.deepEqual(map.eases, [
        { ...first, duration },
        { bearing: 0, pitch: 0, duration },
      ]);
    }
  });

  it("keeps carrying both angles through further presses", () => {
    const map = makeMap();
    resetOrientation(map, { bearing: 0 });
    resetOrientation(map, { pitch: 0 });
    resetOrientation(map, { bearing: 0 });
    assert.deepEqual(map.eases.at(-1), { bearing: 0, pitch: 0, duration });
  });

  it("carries nothing once the reset has landed", () => {
    const map = makeMap();
    resetOrientation(map, { bearing: 0 });
    map.end();
    resetOrientation(map, { pitch: 0 });
    assert.deepEqual(map.eases.at(-1), { pitch: 0, duration });
  });

  it("carries nothing once another camera move has cancelled the reset", () => {
    const map = makeMap();
    resetOrientation(map, { bearing: 0 });
    map.easeTo({ zoom: 5 });
    resetOrientation(map, { pitch: 0 });
    assert.deepEqual(map.eases.at(-1), { pitch: 0, duration });
  });

  it("leaves no listener behind, including when the reset ends synchronously", () => {
    const animated = makeMap();
    resetOrientation(animated, { bearing: 0 });
    resetOrientation(animated, { pitch: 0 });
    animated.end();
    assert.equal(animated.listeners.size, 0);

    const instant = makeMap({ instant: true });
    resetOrientation(instant, { bearing: 0 });
    assert.equal(instant.listeners.size, 0);
    resetOrientation(instant, { pitch: 0 });
    assert.deepEqual(instant.eases.at(-1), { pitch: 0, duration });
  });
});
