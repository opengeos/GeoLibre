import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { isEpsgNorthFirst, resolveEpsgProjection } from "../packages/map/src/epsg-proj4";
import { buildModule, encodeRuns, isNorthFirst } from "../scripts/gen-epsg-north-first.mjs";

describe("isEpsgNorthFirst", () => {
  it("reads north-first geographic, projected and compound CRSs from PROJ's order", () => {
    // WGS 84, NAD83, ETRS89, PL-1992, Stereo 70, DHDN / Gauss-Kruger zone 3,
    // and ETRS89 + EVRF2000 (compound).
    for (const code of [4326, 4269, 4258, 2180, 3844, 31467, 7409]) {
      assert.equal(isEpsgNorthFirst(code), true, `EPSG:${code}`);
    }
  });

  it("keeps east-first CRSs and unknown codes east-first", () => {
    // Web Mercator, UTM 33N, ETRS89 / UTM 32N, RGSPM06 (lon-lat), and codes
    // EPSG does not use.
    for (const code of [3857, 32633, 25832, 7035, 0, 1, 999999]) {
      assert.equal(isEpsgNorthFirst(code), false, `EPSG:${code}`);
    }
  });

  it("gives dynamic geographic CRSs, which have no PROJJSON, latitude first", () => {
    // WGS 72 and ITRF2014.
    assert.equal(isEpsgNorthFirst(4322), true);
    assert.equal(isEpsgNorthFirst(7912), true);
  });

  it("reports the order through resolveEpsgProjection whatever the proj4 string says", async () => {
    assert.equal((await resolveEpsgProjection(2180))?.northFirst, true);
    assert.equal((await resolveEpsgProjection(4326))?.northFirst, true);
    assert.equal((await resolveEpsgProjection(32633))?.northFirst, false);
  });
});

describe("gen-epsg-north-first", () => {
  it("encodes ascending codes as runs", () => {
    assert.equal(encodeRuns([1, 2, 3, 5, 7, 8]), "1-3,5,7-8");
    assert.equal(encodeRuns([]), "");
  });

  it("takes the first axis, a compound CRS's horizontal part, or the geographic default", () => {
    const axes = (...dirs: string[]) =>
      JSON.stringify({ coordinate_system: { axis: dirs.map((direction) => ({ direction })) } });
    assert.equal(
      isNorthFirst("projected", () => axes("north", "east")),
      true,
    );
    assert.equal(
      isNorthFirst("projected", () => axes("east", "north")),
      false,
    );
    assert.equal(
      isNorthFirst("compound", () =>
        JSON.stringify({ components: [JSON.parse(axes("north", "east")), JSON.parse(axes("up"))] }),
      ),
      true,
    );
    const fails = () => {
      throw new Error("no PROJJSON for a dynamic CRS");
    };
    assert.equal(isNorthFirst("geographic_2d", fails), true);
    assert.equal(isNorthFirst("projected", fails), false);
  });

  it("keeps only EPSG rows of the kinds that carry a horizontal order", () => {
    const source = buildModule(
      [
        { authority: "EPSG", code: 4326, kind: "geographic_2d" },
        { authority: "EPSG", code: 4327, kind: "geographic_3d" },
        { authority: "EPSG", code: 5773, kind: "vertical" },
        { authority: "ESRI", code: 104000, kind: "geographic_2d" },
        { authority: "EPSG", code: 3857, kind: "projected" },
      ],
      (crs) =>
        JSON.stringify({
          coordinate_system: {
            axis: [{ direction: crs === "EPSG:3857" ? "east" : "north" }],
          },
        }),
      { version: "0.0.0", epsg: "v0" },
    );
    assert.match(source, /"4326-4327";/);
    assert.match(source, /\(2 codes\)/);
  });

  it("matches the committed module", () => {
    execFileSync(process.execPath, ["scripts/gen-epsg-north-first.mjs", "--check"], {
      stdio: "pipe",
    });
  });
});
