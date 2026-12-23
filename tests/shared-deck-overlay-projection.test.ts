import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { _GlobeView as GlobeView, MapView, type View } from "@deck.gl/core";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { MAP_DISPLAY_CRS_EVENT } from "@geolibre/core";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

// The module listens on `window`, and only when there is one as it loads.
const target = new EventTarget();
Object.defineProperty(globalThis, "window", { configurable: true, value: target });
const { ensureSharedDeckOverlay, setSharedDeckLayers } =
  await import("../packages/plugins/src/plugins/shared-deck-overlay");

/** The real `MapboxOverlay` with a layer on a globe, and the view it has deck.gl draw with. */
async function overlayOnGlobe() {
  const projection = { type: "globe" };
  const map = { getProjection: () => projection };
  const drawn: { view?: View } = {};
  const deck = {
    setProps: ({ views }: { views: View }) => {
      drawn.view = views;
    },
  };
  const app = {
    getDeckGL: async () => ({ mapbox: { MapboxOverlay } }),
    getMap: () => map,
    // What `onAdd` leaves behind, without the WebGL context it needs.
    addMapControl: (overlay: object) => Boolean(Object.assign(overlay, { _map: map, _deck: deck })),
    removeMapControl: () => {},
  } as unknown as GeoLibreAppAPI;
  await ensureSharedDeckOverlay(app);
  setSharedDeckLayers("deckviz", [{ id: "points", props: {} }] as never);
  assert.ok(drawn.view instanceof GlobeView);
  return {
    drawn,
    /** A switch on the map: the new projection and the app's event for it, but no `styledata`. */
    setProjection: (type: string) => {
      projection.type = type;
      target.dispatchEvent(new Event(MAP_DISPLAY_CRS_EVENT));
    },
  };
}

describe("shared deck overlay and the map projection", () => {
  it("draws flat on the flat map and round on the globe after each switch", async () => {
    const { drawn, setProjection } = await overlayOnGlobe();
    setProjection("mercator");
    assert.ok(drawn.view instanceof MapView, "flat after leaving the globe");
    setProjection("globe");
    assert.ok(drawn.view instanceof GlobeView, "round after going back");
  });

  it("does not ask deck.gl for a view of a custom CRS, which it has none for", async () => {
    const { drawn, setProjection } = await overlayOnGlobe();
    setProjection("EPSG:2056");
    // An EventTarget rethrows what a listener throws on the next tick.
    await setImmediate();
    assert.ok(drawn.view instanceof GlobeView);
  });
});
