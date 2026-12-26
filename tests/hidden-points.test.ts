import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keepNearestHiddenPoints } from "../packages/map/src/hidden-points";

const HIDDEN = { "circle-opacity": 0, "circle-stroke-width": 0 };

/** A point as `queryRenderedFeatures` returns it. */
function point(name: string, lng: number, lat: number, paint = HIDDEN, layer = "wind") {
  return {
    name,
    geometry: { type: "Point", coordinates: [lng, lat] as unknown },
    layer: { id: layer, paint: paint as Record<string, unknown> },
  };
}

function shape(name: string, type: string, paint: Record<string, unknown>) {
  return { name, geometry: { type, coordinates: [] as unknown }, layer: { id: "wind", paint } };
}

const names = (features: { name: string }[]) => features.map(({ name }) => name);

describe("clicks on points that do not show", () => {
  it("finds the nearest one, whichever is on top", () => {
    const far = point("far", 12, 45);
    const near = point("near", 10.5, 45);
    const farther = point("farther", 10, 47);
    const click = { lng: 10, lat: 45 };
    assert.deepEqual(names(keepNearestHiddenPoints([far, near, farther], click)), ["near"]);
    assert.deepEqual(names(keepNearestHiddenPoints([near, farther, far], click)), ["near"]);
    assert.deepEqual(keepNearestHiddenPoints([], click), []);
  });

  it("measures on the ground, where a degree of longitude is short up north", () => {
    const east = point("east", 11.5, 70);
    const north = point("north", 10, 71);
    assert.deepEqual(names(keepNearestHiddenPoints([north, east], { lng: 10, lat: 70 })), ["east"]);
  });

  it("measures across 180 degrees and on every copy of a flat world", () => {
    const beyond = point("beyond", -179.5, 0);
    const before = point("before", 178, 0);
    for (const lng of [179.9, -180.1, 539.9]) {
      const found = keepNearestHiddenPoints([before, beyond], { lng, lat: 0 });
      assert.deepEqual(names(found), ["beyond"], String(lng));
    }
  });

  it("keeps points at the same place, and one for each layer", () => {
    const click = { lng: 0, lat: 0 };
    const twins = [point("a", 1, 1), point("b", 1, 1), point("c", 2, 2)];
    assert.deepEqual(names(keepNearestHiddenPoints(twins, click)), ["a", "b"]);
    const layers = [point("a", 2, 2), point("b", 3, 3, HIDDEN, "current"), point("c", 1, 1)];
    assert.deepEqual(names(keepNearestHiddenPoints(layers, click)), ["b", "c"]);
  });

  it("can be told which features do not show, where they do not say so themselves", () => {
    const place = (name: string, lng: number) => ({
      name,
      geometry: { type: "Point", coordinates: [lng, 0] },
    });
    const found = [
      place("far", 2),
      place("near", 1),
      place("shows", 3),
      { name: "no place", geometry: null },
    ];
    const layerOf = ({ name }: { name: string }) => (name === "shows" ? null : "wind");
    const kept = keepNearestHiddenPoints(found, { lng: 0, lat: 0 }, layerOf);
    assert.deepEqual(names(kept), ["near", "shows", "no place"]);
  });

  it("leaves everything else as it was", () => {
    const click = { lng: 0, lat: 0 };
    const others = [
      point("filled", 3, 3, { "circle-opacity": 0.5, "circle-stroke-width": 0 }),
      point("outlined", 2, 2, { "circle-opacity": 0, "circle-stroke-width": 1 }),
      shape("label", "Point", { "text-opacity": 1 }),
      shape("area", "Polygon", { "fill-opacity": 0 }),
      // Which of its places is the nearest is not looked for.
      shape("places", "MultiPoint", HIDDEN),
    ];
    const hidden = [point("far", 2, 2, HIDDEN), point("near", 1, 1, HIDDEN)];
    assert.deepEqual(names(keepNearestHiddenPoints([...others, ...hidden], click)), [
      ...names(others),
      "near",
    ]);
  });
});
