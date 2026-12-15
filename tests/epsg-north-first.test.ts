import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  isEpsgNorthFirst,
  isNorthFirstDefinition,
  resolveEpsgProjection,
} from "../packages/map/src/epsg-proj4";
import {
  buildModule,
  encodeRuns,
  northFirstFromWkt,
  parseWkt,
} from "../scripts/gen-epsg-north-first.mjs";

describe("isEpsgNorthFirst", () => {
  it("reads north-first geographic, projected and compound CRSs in EPSG's order", () => {
    // WGS 84, NAD83, ETRS89, PL-1992, Stereo 70, DHDN / Gauss-Kruger zone 3,
    // and ETRS89 + EVRF2000 (compound).
    for (const code of [4326, 4269, 4258, 2180, 3844, 31467, 7409]) {
      assert.equal(isEpsgNorthFirst(code), true, `EPSG:${code}`);
    }
  });

  it("keeps polar grids whose northing comes first, whatever it points at", () => {
    // UPS North and South "(N,E)", RSRGD2000 / RSPS2000, and LUREF /
    // Luxembourg TM (3D): PROJJSON writes the first three east first.
    for (const code of [32661, 32761, 5482, 9895]) {
      assert.equal(isEpsgNorthFirst(code), true, `EPSG:${code}`);
    }
  });

  it("reads dynamic CRSs, which have no PROJJSON, in their WKT order", () => {
    // WGS 72, ITRF2014 (3D), and the compounds SRGI2013 + INAGeoid2020 and
    // ITRF2005 + SA LLD height, plus the Laborde grids.
    for (const code of [4322, 7912, 9529, 9543, 10659, 20043, 8441, 29701]) {
      assert.equal(isEpsgNorthFirst(code), true, `EPSG:${code}`);
    }
  });

  it("keeps east-first CRSs and unknown codes east-first", () => {
    // Web Mercator, its deprecated 3785 (whose base CRS is latitude first),
    // UTM 33N, ETRS89 / UTM 32N, RGSPM06 (lon-lat), and codes EPSG does not use.
    for (const code of [3857, 3785, 32633, 25832, 7035, 0, 1, 999999]) {
      assert.equal(isEpsgNorthFirst(code), false, `EPSG:${code}`);
    }
  });

  it("reports the order through resolveEpsgProjection without +axis=ne", async () => {
    assert.equal((await resolveEpsgProjection(2180))?.northFirst, true);
    assert.equal((await resolveEpsgProjection(4326))?.northFirst, true);
    assert.equal((await resolveEpsgProjection(32633))?.northFirst, false);
  });

  it("still honours +axis=ne if the tables carry it again", () => {
    assert.equal(isNorthFirstDefinition(32633, "+proj=utm +zone=33 +axis=ne +no_defs"), true);
    assert.equal(isNorthFirstDefinition(32633, "+proj=utm +zone=33 +no_defs"), false);
    assert.equal(isNorthFirstDefinition(2180, "+proj=tmerc +no_defs"), true);
  });
});

describe("gen-epsg-north-first", () => {
  it("encodes ascending codes as runs", () => {
    assert.equal(encodeRuns([1, 2, 3, 5, 7, 8]), "1-3,5,7-8");
    assert.equal(encodeRuns([]), "");
  });

  it("parses WKT 1 and 2 into nested nodes", () => {
    const tree = parseWkt('PROJCS["A ""quoted"" name",GEOGCS["B"],AXIS["Northing",NORTH]] \n');
    assert.equal(tree?.keyword, "PROJCS");
    assert.deepEqual(tree?.values, ['A "quoted" name']);
    assert.deepEqual(
      tree?.children.map((node) => node.keyword),
      ["GEOGCS", "AXIS"],
    );
    assert.deepEqual(tree?.children[1].values, ["Northing", "NORTH"]);
    // Unbalanced brackets parse to nothing rather than a partial tree.
    assert.equal(parseWkt('PROJCS["x"]]'), null);
  });

  it("decides on the CRS's own first axis", () => {
    // A projected CRS whose base geographic CRS carries axes of its own.
    assert.equal(
      northFirstFromWkt(
        'PROJCS["x",GEOGCS["g",AXIS["Latitude",NORTH],AXIS["Longitude",EAST]],AXIS["Easting",EAST],AXIS["Northing",NORTH]]',
      ),
      false,
    );
    // UPS North: the northing comes first and points south.
    assert.equal(
      northFirstFromWkt('PROJCS["ups",AXIS["Northing",SOUTH],AXIS["Easting",SOUTH]]'),
      true,
    );
    // A compound CRS: its horizontal part.
    assert.equal(
      northFirstFromWkt(
        'COMPD_CS["c",GEOGCS["g",AXIS["Latitude",NORTH],AXIS["Longitude",EAST]],VERT_CS["v",AXIS["Up",UP]]]',
      ),
      true,
    );
    // WKT 2 names, and a generic name that falls back to the direction.
    assert.equal(
      northFirstFromWkt('GEOGCRS["g",CS[ellipsoidal,2],AXIS["geodetic latitude (Lat)",north]]'),
      true,
    );
    assert.equal(northFirstFromWkt('PROJCRS["p",AXIS["easting (X)",east]]'), false);
    assert.equal(northFirstFromWkt('PROJCRS["p",AXIS["x",north]]'), true);
    assert.equal(northFirstFromWkt('PROJCS["p",AXIS["Westing",WEST]]'), false);
    // No axes at all.
    assert.equal(northFirstFromWkt('PROJCS["p"]'), null);
    assert.equal(northFirstFromWkt(undefined), null);
  });

  it("normalizes EPSG codes and lists defaults and skipped kinds", () => {
    const wkt: Record<string, string> = {
      "EPSG:4326": 'GEOGCS["a",AXIS["Latitude",NORTH]]',
      "EPSG:4327": 'GEOGCRS["b",AXIS["geodetic latitude (Lat)",north]]',
      "EPSG:3857": 'PROJCS["c",AXIS["Easting",EAST]]',
      "EPSG:5773": 'VERT_CS["d",AXIS["Up",UP]]',
    };
    const { source, defaulted, errors, skipped } = buildModule(
      [
        { authority: "EPSG", code: "4326", kind: "geographic_2d" },
        { authority: "EPSG", code: "4327", kind: "geographic_3d" },
        { authority: "EPSG", code: 5773, kind: "vertical" },
        { authority: "EPSG", code: 5703, kind: "vertical" },
        { authority: "EPSG", code: 4978, kind: "geocentric" },
        { authority: "ESRI", code: 104000, kind: "geographic_2d" },
        { authority: "EPSG", code: 3857, kind: "projected" },
        // No WKT: a geographic CRS defaults to latitude first, a projected one does not.
        { authority: "EPSG", code: 4328, kind: "geographic_2d" },
        { authority: "EPSG", code: 9999, kind: "projected" },
      ],
      (crs) => {
        if (!(crs in wkt)) throw new Error("no such CRS");
        return wkt[crs];
      },
      { version: "0.0.0", epsg: "v0" },
    );
    assert.match(source, /"4326-4328";/);
    assert.match(source, /\(3 codes\)/);
    assert.deepEqual(defaulted, [4328, 9999]);
    assert.deepEqual([...errors.keys()], [4328, 9999]);
    assert.deepEqual(
      [...skipped],
      [
        ["vertical", 2],
        ["geocentric", 1],
      ],
    );
  });

  it("rejects EPSG rows whose code is not a positive integer", () => {
    for (const code of ["abc", "", 0]) {
      assert.throws(
        () => buildModule([{ authority: "EPSG", code, kind: "geographic_2d" }], () => undefined),
        /invalid code/,
      );
    }
  });

  it("matches the committed module", () => {
    const script = fileURLToPath(new URL("../scripts/gen-epsg-north-first.mjs", import.meta.url));
    execFileSync(process.execPath, [script, "--check"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
  });
});
