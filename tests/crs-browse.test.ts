import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  browsePathOf,
  buildBrowseRows,
  placeOfArea,
  type BrowseRow,
} from "../apps/geolibre-desktop/src/lib/crs-browse";
import { buildCrsRegistry } from "../apps/geolibre-desktop/src/lib/crs-registry";

const registry = buildCrsRegistry({
  version: 1,
  source: { project: "t", file: "f" },
  authorities: ["EPSG", "ESRI"],
  kinds: ["geographic", "projected"],
  areas: [["World."], ["Colombia - onshore", -75, -2, -72, 11]],
  methods: ["Transverse Mercator", "Mercator"],
  crs: [
    [0, 3116, 1, 1, 0, "MAGNA-SIRGAS / Colombia Bogota zone"],
    [0, 3857, 1, 0, 1, "WGS 84 / Pseudo-Mercator"],
    [0, 4326, 0, 0, -1, "WGS 84"],
    [1, 53001, 1, 0, -1, "Sphere_Plate_Carree"],
  ],
});
const labels = {
  byType: "By type",
  byPlace: "By place",
  geographic: "Geographic",
  projected: "Projected",
  noMethod: "Other",
};
const lines = (rows: BrowseRow[]) =>
  rows.map((row) =>
    row.type === "header"
      ? `${"  ".repeat(row.level - 1)}${row.expanded ? "-" : "+"} ${row.label} (${row.count})`
      : `${"  ".repeat(row.level - 1)}${row.record.id}`,
  );
const build = (expanded: string[], records = registry.records) =>
  buildBrowseRows(records, new Set(expanded), labels);

describe("buildBrowseRows", () => {
  it("starts with the two sections closed", () => {
    assert.deepEqual(lines(build([])), ["+ By type (4)", "+ By place (4)"]);
  });

  it("opens by type into geographic and projected groups by method", () => {
    const path = browsePathOf(registry.byId.get("EPSG:3116")!);
    assert.deepEqual(lines(build(path)), [
      "- By type (4)",
      "  + Geographic (1)",
      "  - Projected (3)",
      // Same size, so by name; the systems without a method go last.
      "    + Mercator (1)",
      "    - Transverse Mercator (1)",
      "      EPSG:3116",
      "    + Other (1)",
      "+ By place (4)",
    ]);
  });

  it("numbers each row among its siblings, for assistive technology", () => {
    const rows = build(["type", "type/projected"]);
    assert.deepEqual(
      rows.map((row) => [row.level, row.position, row.size]),
      [
        [1, 1, 2],
        [2, 1, 2],
        [2, 2, 2],
        [3, 1, 3],
        [3, 2, 3],
        [3, 3, 3],
        [1, 2, 2],
      ],
    );
  });

  it("groups by the place the area name opens with", () => {
    assert.deepEqual(lines(build(["place", "place/Colombia"])).slice(1), [
      "- By place (4)",
      "  - Colombia (1)",
      "    EPSG:3116",
      "  + World (3)",
    ]);
  });

  it("leaves out a group a field cannot take, so none opens on nothing", () => {
    const projected = registry.records.filter((record) => record.kind === "projected");
    assert.ok(!lines(build(["type"], projected)).some((line) => line.includes("Geographic")));
  });

  it("returns nothing for no records", () => {
    assert.deepEqual(build(["type"], []), []);
  });
});

describe("placeOfArea", () => {
  it("reads only the place a name opens with", () => {
    assert.equal(placeOfArea("Colombia - onshore between 1°30'W and 1°30'E"), "Colombia");
    assert.equal(placeOfArea("World."), "World");
    assert.equal(placeOfArea("Germany, Poland"), "Germany");
    assert.equal(placeOfArea("Between 12°E and 18°E"), "Between 12°E and 18°E");
  });
});
