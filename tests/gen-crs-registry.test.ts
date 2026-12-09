import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { buildRegistryFromCatalog } from "../scripts/gen-crs-registry.mjs";
import type { CrsRegistryDocument } from "../apps/geolibre-desktop/src/lib/crs-registry";

// The `crs.json` of the `terrio-crs` npm package, in the shape its README documents.
const entry = (over: Record<string, unknown>) => ({
  authority: "EPSG",
  code: 1,
  name: "x",
  kind: "projected",
  deprecated: false,
  replaced_by: [],
  area_name: null,
  bounds: null,
  projection_method: null,
  celestial_body: "Earth",
  ...over,
});
const packageCatalog = [
  entry({
    code: 3116,
    name: "MAGNA-SIRGAS / Colombia Bogota zone",
    area_name: "Colombia - onshore",
    bounds: [-75.59, -2.51, -72.58, 11.82],
    projection_method: "Transverse Mercator",
  }),
  entry({ code: 4326, name: "WGS 84", kind: "geographic_2d", area_name: "No box area" }),
  entry({ code: 9999, name: "Deprecated one", deprecated: true }),
  entry({ code: 4978, name: "A geocentric one", kind: "geocentric" }),
  entry({ code: 5773, name: "A vertical one", kind: "vertical" }),
  entry({
    authority: "ESRI",
    code: 103000,
    name: "Esri projected",
    area_name: "With\ttab",
    bounds: [-10, 0, 10, 5],
    projection_method: "Transverse Mercator",
  }),
  entry({ authority: "IAU_2015", code: 49900, name: "A planetary one" }),
];

describe("buildRegistryFromCatalog (the npm package's crs.json)", () => {
  const doc = buildRegistryFromCatalog(packageCatalog, {
    version: "0.12.0",
  }) as CrsRegistryDocument;

  it("keeps active geographic 2D and projected systems of EPSG and ESRI only", () => {
    assert.deepEqual(
      doc.crs.map((row) => `${doc.authorities[row[0]]}:${row[1]}`),
      ["EPSG:3116", "EPSG:4326", "ESRI:103000"],
    );
  });

  it("carries the area, its box and the method", () => {
    const [bogota, wgs84, esri] = doc.crs;
    assert.deepEqual(doc.areas[bogota[3]], ["Colombia - onshore", -75.59, -2.51, -72.58, 11.82]);
    assert.deepEqual(doc.areas[wgs84[3]], ["No box area"]);
    assert.deepEqual(doc.areas[esri[3]], ["With\ttab", -10, 0, 10, 5]);
    assert.equal(doc.methods[bogota[4]], "Transverse Mercator");
    assert.equal(wgs84[4], -1);
  });

  it("says which package version it read", () => {
    assert.equal(doc.source.project, "terrio-crs");
    assert.equal(doc.source.version, "0.12.0");
  });

  it("sorts rows by authority then code", () => {
    const keys = doc.crs.map((row) => row[0] * 1e7 + row[1]);
    assert.deepEqual(
      keys,
      [...keys].sort((a, b) => a - b),
    );
  });

  it("refuses a file that is not a list of CRSs", () => {
    assert.throws(() => buildRegistryFromCatalog({} as never), /array/);
  });

  it("leaves out a malformed box rather than drawing a wrong one", () => {
    const bad = buildRegistryFromCatalog([
      entry({ code: 7, area_name: "Somewhere", bounds: [1, 2, 3] }),
    ]) as CrsRegistryDocument;
    assert.deepEqual(bad.areas, [["Somewhere"]]);
  });
});

describe("the committed crs-registry.json", () => {
  it("is what the installed terrio-crs package builds", () => {
    // Bumping terrio-crs without running `node scripts/gen-crs-registry.mjs` fails here.
    const dir = new URL("../node_modules/terrio-crs/", import.meta.url);
    const catalog = JSON.parse(readFileSync(new URL("crs.json", dir), "utf8"));
    const { version } = JSON.parse(readFileSync(new URL("package.json", dir), "utf8"));
    const committed = readFileSync(
      new URL("../apps/geolibre-desktop/src/data/crs-registry.json", import.meta.url),
      "utf8",
    );
    assert.equal(committed, `${JSON.stringify(buildRegistryFromCatalog(catalog, { version }))}\n`);
  });
});

describe("buildRegistryFromCatalog on a bad entry", () => {
  it("fails on a code that is not a number rather than writing null", () => {
    for (const code of ["x", null, "", false]) {
      assert.throws(
        () => buildRegistryFromCatalog([entry({ code, name: "Bad" })]),
        /no numeric code/,
        String(code),
      );
    }
    const ok = buildRegistryFromCatalog([
      entry({ code: "3116" }),
      entry({ code: 4326 }),
    ]) as CrsRegistryDocument;
    assert.deepEqual(
      ok.crs.map((row) => row[1]),
      [3116, 4326],
    );
  });
});
