import "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";

const { PrintLayoutDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/PrintLayoutDialog");

it("exports PrintLayoutDialog component", () => {
  assert.equal(typeof PrintLayoutDialog, "function");
});
