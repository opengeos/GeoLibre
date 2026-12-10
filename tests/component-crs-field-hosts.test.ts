import { fireEvent, render, screen } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderAddDataSource } from "./helpers/add-data-shell";

// The explorer is meant to be reachable from every field that asks for a CRS.
// These render real hosts (an Add Data source and the print layout's info
// block) and check each one carries the globe button, named for what it sets.
const { CityJsonSource } =
  await import("../apps/geolibre-desktop/src/components/layout/add-data/sources/CityJsonSource");
const { InfoBlockEditor } =
  await import("../apps/geolibre-desktop/src/components/layout/print-layout/InfoBlockEditor");

describe("CRS fields carry the explorer", () => {
  it("an Add Data source (CityJSON / CityGML)", () => {
    renderAddDataSource(createElement(CityJsonSource));
    assert.ok(
      screen.getByRole("button", {
        name: "Browse coordinate systems: Coordinate system of the source data",
      }),
    );
  });

  it("the print layout's info block, which stores a printable name", () => {
    const patches: unknown[] = [];
    render(
      createElement(InfoBlockEditor, {
        layout: { author: "", projectNumber: "", crs: "", revision: "" } as never,
        dispatch: (action: unknown) => patches.push(action),
      }),
    );
    const open = screen.getByRole("button", {
      name: "Browse coordinate systems: Coordinate system shown on the layout",
    });
    assert.ok(open);
    // The text box still takes typing.
    fireEvent.change(document.getElementById("layout-crs") as HTMLInputElement, {
      target: { value: "EPSG:3116" },
    });
    assert.equal(patches.length, 1);
  });
});
