import "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";

const { StoryMapPanel } =
  await import("../apps/geolibre-desktop/src/components/storymap/StoryMapPanel");

it("imports the deferred Story Map editor for coverage", () => {
  assert.equal(typeof StoryMapPanel, "function");
});
