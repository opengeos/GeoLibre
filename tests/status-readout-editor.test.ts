import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProjectedReadout } from "../apps/geolibre-desktop/src/lib/coordinate-format";
import {
  altitudeMetersToUnit,
  altitudeToZoom,
  altitudeUnitToMeters,
  createStatusReadoutDraft,
  defaultAltitudeUnit,
  formatAltitudeValueForInput,
  hasEditableCameraAltitude,
  MAX_CAMERA_ALTITUDE_METERS,
  normalizeBearingDegrees,
  normalizeReadoutBounds,
  parseAltitudeInput,
  parseStrictNumber,
  resolveActiveMapEpsgCode,
  resolveCoordinateInput,
  roundDisplayNumber,
  seedCoordinateInput,
  syncLinkedZoomAltitude,
  tryResolveCoordinateLatitude,
  validateStatusReadoutDraft,
  wrapLongitude,
  zoomToAltitude,
  type StatusReadoutSnapshot,
} from "../apps/geolibre-desktop/src/lib/status-readout-editor";

const SNAPSHOT: StatusReadoutSnapshot = {
  center: [-0.12775, 51.507351],
  zoom: 10,
  bearing: -15,
  pitch: 30,
  cameraAltitude: 12_000,
};

describe("status-readout-editor numeric & bearing helpers", () => {
  it("normalizes bearings into [-180, 180] without negative zero", () => {
    assert.equal(normalizeBearingDegrees(0), 0);
    assert.equal(Object.is(normalizeBearingDegrees(-0), -0), false);
    assert.equal(normalizeBearingDegrees(360), 0);
    assert.equal(normalizeBearingDegrees(270), -90);
    assert.equal(normalizeBearingDegrees(-270), 90);
    assert.equal(normalizeBearingDegrees(540), 180);
    assert.equal(normalizeBearingDegrees(-180), -180);
    assert.equal(normalizeBearingDegrees(725), 5);
  });

  it("wraps longitudes cleanly and rounds display numbers", () => {
    assert.equal(wrapLongitude(190), -170);
    assert.equal(wrapLongitude(-190), 170);
    assert.equal(wrapLongitude(Number.NaN), 0);
    assert.equal(roundDisplayNumber(12.3456, 2), "12.35");
    assert.equal(roundDisplayNumber(-0.0001, 2), "0");
    assert.equal(roundDisplayNumber(Number.NaN, 2), "");
  });

  it("parses strict numbers and rejects blanks or garbage", () => {
    assert.equal(parseStrictNumber(" 42.5 "), 42.5);
    assert.equal(parseStrictNumber("-180"), -180);
    assert.equal(parseStrictNumber("2'600'000.25", true), 2_600_000.25);
    assert.equal(parseStrictNumber("2'60'0000", true), null);
    assert.equal(parseStrictNumber("2600'00", true), null);
    assert.equal(parseStrictNumber("'600'000", true), null);
    assert.equal(parseStrictNumber("2'600'000", false), null);
    assert.equal(parseStrictNumber(""), null);
    assert.equal(parseStrictNumber("   "), null);
    assert.equal(parseStrictNumber("12abc"), null);
    assert.equal(parseStrictNumber("Infinity"), null);
  });

  it("normalizes readout zoom and pitch bounds safely", () => {
    assert.deepEqual(normalizeReadoutBounds(undefined), { minZoom: 0, maxZoom: 24, maxPitch: 85 });
    assert.deepEqual(normalizeReadoutBounds({ minZoom: 2, maxZoom: 18, maxPitch: 60 }), {
      minZoom: 2,
      maxZoom: 18,
      maxPitch: 60,
    });
    assert.deepEqual(normalizeReadoutBounds({ minZoom: -5, maxZoom: 10, maxPitch: 120 }), {
      minZoom: 0,
      maxZoom: 10,
      maxPitch: 85,
    });
  });
});

describe("status-readout-editor altitude math & units", () => {
  it("picks default units matching the scale unit denomination", () => {
    assert.equal(defaultAltitudeUnit(500, "metric"), "m");
    assert.equal(defaultAltitudeUnit(2500, "metric"), "km");
    assert.equal(defaultAltitudeUnit(300, "imperial"), "ft");
    assert.equal(defaultAltitudeUnit(5000, "imperial"), "mi");
    assert.equal(defaultAltitudeUnit(5000, "nautical"), "nmi");
  });

  it("converts and formats altitudes across metric, imperial, and nautical units", () => {
    assert.equal(altitudeUnitToMeters(2.5, "km"), 2500);
    assert.ok(Math.abs(altitudeMetersToUnit(1609.344, "mi") - 1) < 1e-9);
    assert.equal(formatAltitudeValueForInput(12_340, "km"), "12.3");
    assert.equal(formatAltitudeValueForInput(4_250, "km"), "4.25");
    assert.equal(formatAltitudeValueForInput(850, "m"), "850");
    assert.equal(formatAltitudeValueForInput(4, "km"), "0.004");
  });

  it("parses plain numbers with fallback unit and explicit inline suffixes", () => {
    assert.deepEqual(parseAltitudeInput("12.5", "km"), { meters: 12_500, unit: "km" });
    assert.deepEqual(parseAltitudeInput("500 m", "km"), { meters: 500, unit: "m" });
    assert.deepEqual(parseAltitudeInput("2.5 km", "m"), { meters: 2500, unit: "km" });
    const feet = parseAltitudeInput("1000 ft", "m");
    assert.ok(feet !== null);
    assert.equal(feet.unit, "ft");
    assert.ok(Math.abs(feet.meters - 304.8) < 1e-9);
    const miles = parseAltitudeInput("2 mi", "m");
    assert.ok(miles !== null && miles.unit === "mi" && Math.abs(miles.meters - 3218.688) < 1e-6);
    const nmi = parseAltitudeInput("3 nm", "m");
    assert.ok(nmi !== null && nmi.unit === "nmi" && Math.abs(nmi.meters - 5556) < 1e-6);
    assert.equal(parseAltitudeInput("", "m"), null);
    assert.equal(parseAltitudeInput("500 parsecs", "m"), null);
  });

  it("round-trips altitudeToZoom and zoomToAltitude accurately across pitch and latitude", () => {
    const context = {
      referenceZoom: 10,
      referenceAltitudeMeters: 10_000,
      referenceLat: 0,
      referencePitch: 0,
    };
    // Halving altitude adds +1 zoom level.
    assert.ok(Math.abs(altitudeToZoom(5_000, context)! - 11) < 1e-9);
    // Doubling altitude subtracts 1 zoom level.
    assert.ok(Math.abs(altitudeToZoom(20_000, context)! - 9) < 1e-9);

    // Changing pitch to 60 deg (cos 60 = 0.5) at the same altitude reduces zoom by 1.
    const tiltedZoom = altitudeToZoom(10_000, { ...context, targetPitch: 60 });
    assert.ok(tiltedZoom !== null && Math.abs(tiltedZoom - 9) < 1e-9);

    // Inverse recovers the exact target altitude.
    const recoveredAlt = zoomToAltitude(tiltedZoom, { ...context, targetPitch: 60 });
    assert.ok(recoveredAlt !== null && Math.abs(recoveredAlt - 10_000) < 1e-6);

    // Moving latitude from 0 to 60 deg (cos 60 = 0.5) at same altitude reduces zoom by 1.
    const northZoom = altitudeToZoom(10_000, { ...context, targetLat: 60 });
    assert.ok(northZoom !== null && Math.abs(northZoom - 9) < 1e-9);

    // Invalid inputs return null.
    assert.equal(altitudeToZoom(0, context), null);
    assert.equal(altitudeToZoom(-100, context), null);
    assert.equal(zoomToAltitude(Number.NaN, context), null);

    // Terrain elevation offset: 2000 m readout over 1000 m terrain has 1000 m
    // zoom-dependent height; requesting 4000 m needs 3000 m vertical height
    // (zoom = 10 - log2(3)), and zoomToAltitude recovers 4000 m.
    const terrainCtx = {
      referenceZoom: 10,
      referenceAltitudeMeters: 2_000,
      referenceLat: 0,
      referencePitch: 0,
      referenceElevationMeters: 1_000,
      targetElevationMeters: 1_000,
    };
    const terrainZoom = altitudeToZoom(4_000, terrainCtx);
    assert.ok(terrainZoom !== null && Math.abs(terrainZoom - (10 - Math.log2(3))) < 1e-9);
    const recoveredTerrainAlt = zoomToAltitude(terrainZoom, terrainCtx);
    assert.ok(recoveredTerrainAlt !== null && Math.abs(recoveredTerrainAlt - 4_000) < 1e-6);
    // Target altitude at or below terrain surface returns null.
    assert.equal(altitudeToZoom(1_000, terrainCtx), null);

    // Below-datum camera (e.g. Dead Sea at -430 m terrain, camera at -230 m -> 200 m AGL).
    const belowDatumCtx = {
      referenceZoom: 12,
      referenceAltitudeMeters: -230,
      referenceLat: 31.5,
      referencePitch: 0,
      referenceElevationMeters: -430,
      targetElevationMeters: -430,
    };
    // Doubling height above ground (-230 -> -30 m, 200 m -> 400 m AGL) subtracts 1 zoom.
    const belowDatumZoom = altitudeToZoom(-30, belowDatumCtx);
    assert.ok(belowDatumZoom !== null && Math.abs(belowDatumZoom - 11) < 1e-9);
    const recoveredBelowDatum = zoomToAltitude(11, belowDatumCtx);
    assert.ok(recoveredBelowDatum !== null && Math.abs(recoveredBelowDatum - -30) < 1e-6);
    assert.equal(altitudeToZoom(-500, belowDatumCtx), null);

    // Columbus view scale (latitudeScaled: false): latitude change does not alter zoom.
    const columbusZoom = altitudeToZoom(10_000, {
      ...context,
      targetLat: 60,
      latitudeScaled: false,
    });
    assert.ok(columbusZoom !== null && Math.abs(columbusZoom - 10) < 1e-9);
  });
});

describe("status-readout-editor active CRS & coordinate parsing", () => {
  it("resolves active map EPSG code from engine CRS, display WKID, or preferences", () => {
    assert.equal(
      resolveActiveMapEpsgCode({
        getMapCrs: () => ({ id: "epsg-2056", code: "EPSG:2056" }),
      }),
      2056,
    );
    assert.equal(
      resolveActiveMapEpsgCode({
        readDisplayWkid: () => 3035,
      }),
      3035,
    );
    // ESRI authority WKIDs >= 32768 are not EPSG codes.
    assert.equal(
      resolveActiveMapEpsgCode({
        readDisplayWkid: () => 54030,
      }),
      null,
    );
    assert.equal(
      resolveActiveMapEpsgCode(null, { map: { mapCrs: "EPSG:27700" } as never }, "maplibre"),
      27700,
    );
    assert.equal(
      resolveActiveMapEpsgCode(null, { map: { arcgisWkid: 2056 } as never }, "arcgis"),
      2056,
    );
    assert.equal(
      resolveActiveMapEpsgCode(null, { map: { mapCrs: "EPSG:2056" } as never }, "cesium"),
      null,
    );
  });

  it("seeds and resolves DD coordinates with strict lon/lat validation", async () => {
    const seeded = seedCoordinateInput([2.3522, 48.8566], "dd", 3857, null);
    assert.equal(seeded.x, "2.3522");
    assert.equal(seeded.y, "48.8566");

    const ok = await resolveCoordinateInput(seeded);
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.deepEqual(ok.center, [2.3522, 48.8566]);
    }

    const badLon = await resolveCoordinateInput({ ...seeded, x: "181" });
    assert.deepEqual(badLon, { ok: false, error: { code: "invalidLongitude" } });

    const badLat = await resolveCoordinateInput({ ...seeded, y: "-91" });
    assert.deepEqual(badLat, { ok: false, error: { code: "invalidLatitude" } });
  });

  it("round-trips projected EPSG:2056 (Swiss LV95) and EPSG:3857 coordinates back to WGS84", async () => {
    const lv95 = await createProjectedReadout(2056);
    assert.ok(lv95 !== null && typeof lv95.inverse === "function");

    // Bern, Switzerland (~7.438632 E, 46.951083 N -> ~2600000, 1200000 in LV95)
    const seeded = seedCoordinateInput([7.438632, 46.951083], "epsg", 2056, lv95);
    assert.ok(Math.abs(Number(seeded.x) - 2_600_000) < 50, seeded.x);
    assert.ok(Math.abs(Number(seeded.y) - 1_200_000) < 50, seeded.y);

    const parsed = await resolveCoordinateInput(
      { ...seeded, x: "2'600'000", y: "1'200'000" },
      lv95,
    );
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.ok(Math.abs(parsed.center[0] - 7.438632) < 1e-4, String(parsed.center[0]));
      assert.ok(Math.abs(parsed.center[1] - 46.951083) < 1e-4, String(parsed.center[1]));
    }

    // Web Mercator round-trip
    const merc = await createProjectedReadout(3857);
    assert.ok(merc !== null);
    const seededMerc = seedCoordinateInput([-74.006, 40.7128], "epsg", 3857, merc);
    const parsedMerc = await resolveCoordinateInput(seededMerc, merc);
    assert.equal(parsedMerc.ok, true);
    if (parsedMerc.ok) {
      assert.ok(Math.abs(parsedMerc.center[0] - -74.006) < 1e-4);
      assert.ok(Math.abs(parsedMerc.center[1] - 40.7128) < 1e-4);
    }

    // Reject unknown EPSG and non-invertible extreme projected coordinates
    const unknown = await resolveCoordinateInput({
      format: "epsg",
      epsgCode: 999999,
      epsgText: "999999",
      x: "100",
      y: "200",
      text: "",
    });
    assert.deepEqual(unknown, { ok: false, error: { code: "unknownEpsg", crs: "EPSG:999999" } });

    const outOfDomain = await resolveCoordinateInput(
      {
        format: "epsg",
        epsgCode: 3857,
        epsgText: "3857",
        x: "99999999999",
        y: "99999999999",
        text: "",
      },
      merc,
    );
    assert.deepEqual(outOfDomain, {
      ok: false,
      error: { code: "invalidProjectedCoordinates", crs: "EPSG:3857" },
    });

    // EPSG:4807 (NTF Paris grads, conversionFactors = 0.9): 50 grads -> 45 deg, 100 grads -> 90 deg, 101 grads rejected.
    const grads = await createProjectedReadout(4807);
    assert.ok(grads !== null);
    const fiftyGrads = await resolveCoordinateInput(
      { format: "epsg", epsgCode: 4807, epsgText: "4807", x: "0", y: "50", text: "" },
      grads,
    );
    assert.equal(fiftyGrads.ok, true);
    if (fiftyGrads.ok) {
      assert.ok(Math.abs(fiftyGrads.center[1] - 45) < 0.05, String(fiftyGrads.center[1]));
    }
    const hundredGrads = await resolveCoordinateInput(
      { format: "epsg", epsgCode: 4807, epsgText: "4807", x: "0", y: "100", text: "" },
      grads,
    );
    assert.equal(hundredGrads.ok, true);
    const overPoleGrads = await resolveCoordinateInput(
      { format: "epsg", epsgCode: 4807, epsgText: "4807", x: "0", y: "101", text: "" },
      grads,
    );
    assert.deepEqual(overPoleGrads, { ok: false, error: { code: "invalidLatitude" } });
  });

  it("resolves DMS, UTM, MGRS, and explicit EPSG coordinate strings", async () => {
    const dms = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: `51°30'26"N 0°07'39"W`,
    });
    assert.equal(dms.ok, true);
    if (dms.ok) {
      assert.ok(Math.abs(dms.center[0] - -0.1275) < 1e-3);
      assert.ok(Math.abs(dms.center[1] - 51.5072) < 1e-3);
    }

    const utm = await resolveCoordinateInput({
      format: "utm",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "18S 323394mE 4307395mN",
    });
    assert.equal(utm.ok, true);

    const mgrs = await resolveCoordinateInput({
      format: "mgrs",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "18SUJ2337106519",
    });
    assert.equal(mgrs.ok, true);

    const explicitEpsg = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "2600000, 1200000 (EPSG:2056)",
    });
    assert.equal(explicitEpsg.ok, true);
    if (explicitEpsg.ok) {
      assert.ok(Math.abs(explicitEpsg.center[0] - 7.4386) < 1e-3);
      assert.ok(Math.abs(explicitEpsg.center[1] - 46.9511) < 1e-3);
    }

    const invalid = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "not a coordinate",
    });
    assert.deepEqual(invalid, { ok: false, error: { code: "invalidCoordinateText" } });

    // Reject unparsed trailing or embedded garbage characters.
    const trailingGarbage = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "12abc, 34",
    });
    assert.deepEqual(trailingGarbage, { ok: false, error: { code: "invalidCoordinateText" } });

    const embeddedGarbage = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: `51°30'26"N foo 0°07'39"W`,
    });
    assert.deepEqual(embeddedGarbage, { ok: false, error: { code: "invalidCoordinateText" } });

    // Reject long malformed digit runs without exponential backtracking.
    const longMalformed = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: `${"1".repeat(500)}N 0E`,
    });
    assert.deepEqual(longMalformed, { ok: false, error: { code: "invalidCoordinateText" } });

    // Preserve leading decimal points in bare coordinate pairs (".5, 10" -> lat 0.5, lon 10).
    const leadingDot = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: ".5, 10",
    });
    assert.equal(leadingDot.ok, true);
    if (leadingDot.ok) {
      assert.deepEqual(leadingDot.center, [10, 0.5]);
    }
    const zeroDot = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "0.5, 10",
    });
    assert.equal(zeroDot.ok, true);
    if (zeroDot.ok) {
      assert.deepEqual(zeroDot.center, [10, 0.5]);
    }

    // Reject malformed bare pairs and UTM-like strings containing long whitespace runs cleanly.
    const longSpacesMalformed = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: `12${" ".repeat(4096)}abc`,
    });
    assert.deepEqual(longSpacesMalformed, { ok: false, error: { code: "invalidCoordinateText" } });
    const longUtmSpacesMalformed = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: `18S 323394${" ".repeat(4096)}abc`,
    });
    assert.deepEqual(longUtmSpacesMalformed, {
      ok: false,
      error: { code: "invalidCoordinateText" },
    });

    // Validate 3-digit apostrophe grouping in tagged EPSG text.
    const badTaggedGrouping = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "2'60'0000, 1200000 (EPSG:2056)",
    });
    assert.deepEqual(badTaggedGrouping, { ok: false, error: { code: "invalidCoordinateText" } });
    const goodTaggedGrouping = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "2'600'000, 1'200'000 (EPSG:2056)",
    });
    assert.equal(goodTaggedGrouping.ok, true);

    // Pasted EPSG:4807 (grads) tagged readout text resolves to latitude 45 deg.
    const pastedGrads = await resolveCoordinateInput({
      format: "dms",
      epsgCode: 3857,
      epsgText: "3857",
      x: "",
      y: "",
      text: "0.000000, 50.000000 (EPSG:4807)",
    });
    assert.equal(pastedGrads.ok, true);
    if (pastedGrads.ok) {
      assert.ok(Math.abs(pastedGrads.center[1] - 45) < 0.05, String(pastedGrads.center[1]));
    }

    // Polar fallback for MGRS/UTM/USNG uses hemisphere-tagged DMS so editing round-trips cleanly.
    for (const gridFmt of ["mgrs", "utm", "usng"] as const) {
      const polarSeed = seedCoordinateInput([10, 85], gridFmt, 3857, null);
      assert.match(polarSeed.text, /[NS].*[EW]/);
      const polarParsed = await resolveCoordinateInput(polarSeed);
      assert.equal(polarParsed.ok, true);
      if (polarParsed.ok) {
        assert.ok(Math.abs(polarParsed.center[0] - 10) < 1e-3, String(polarParsed.center[0]));
        assert.ok(Math.abs(polarParsed.center[1] - 85) < 1e-3, String(polarParsed.center[1]));
      }
    }
  });
});

describe("validateStatusReadoutDraft", () => {
  it("emits an empty cameraPatch when no field was edited", async () => {
    const draft = createStatusReadoutDraft(SNAPSHOT, "dd", 3857, null, "metric");
    const result = await validateStatusReadoutDraft(draft, SNAPSHOT);
    assert.deepEqual(result, { ok: true, cameraPatch: {} });
  });

  it("emits only the edited field when a single camera value is changed", async () => {
    const draft = createStatusReadoutDraft(SNAPSHOT, "dd", 3857, null, "metric");
    draft.bearing = "270";
    draft.dirty.bearing = true;

    const result = await validateStatusReadoutDraft(draft, SNAPSHOT);
    assert.deepEqual(result, { ok: true, cameraPatch: { bearing: -90 } });
  });

  it("converts edited eye altitude to target zoom while accounting for edited pitch", async () => {
    const draft = createStatusReadoutDraft(SNAPSHOT, "dd", 3857, null, "metric");
    // Reference altitude is 12 km at zoom 10, pitch 30.
    // Cutting altitude to 6 km at same pitch -> zoom 11.
    draft.altitude = "6";
    draft.altitudeUnit = "km";
    draft.dirty.altitude = true;
    draft.zoomSource = "altitude";

    const result = await validateStatusReadoutDraft(draft, SNAPSHOT);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.cameraPatch.center, undefined);
      assert.ok(Math.abs(result.cameraPatch.zoom! - 11) < 1e-9);
    }
  });

  it("reports per-field validation errors without throwing", async () => {
    const draft = createStatusReadoutDraft(SNAPSHOT, "dd", 3857, null, "metric");
    draft.coords.x = "200";
    draft.dirty.coords = true;
    draft.zoom = "30";
    draft.dirty.zoom = true;
    draft.zoomSource = "zoom";
    draft.bearing = "north";
    draft.dirty.bearing = true;
    draft.pitch = "95";
    draft.dirty.pitch = true;

    const result = await validateStatusReadoutDraft(draft, SNAPSHOT, {
      minZoom: 0,
      maxZoom: 22,
      maxPitch: 60,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.deepEqual(result.errors.coords, { code: "invalidLongitude" });
      assert.deepEqual(result.errors.zoom, { code: "invalidZoom", min: 0, max: 22 });
      assert.deepEqual(result.errors.bearing, { code: "invalidBearing" });
      assert.deepEqual(result.errors.pitch, { code: "invalidPitch", max: 60 });
    }
  });

  it("rejects non-positive and out-of-range eye altitudes", async () => {
    const draft = createStatusReadoutDraft(SNAPSHOT, "dd", 3857, null, "metric");
    draft.altitude = "0";
    draft.dirty.altitude = true;
    draft.zoomSource = "altitude";
    const zeroResult = await validateStatusReadoutDraft(draft, SNAPSHOT);
    assert.deepEqual(zeroResult, { ok: false, errors: { altitude: { code: "invalidAltitude" } } });

    draft.altitude = `${MAX_CAMERA_ALTITUDE_METERS + 1} m`;
    const hugeResult = await validateStatusReadoutDraft(draft, SNAPSHOT);
    assert.deepEqual(hugeResult, {
      ok: false,
      errors: { altitude: { code: "altitudeOutOfRange" } },
    });

    // Altitude mapping above maxZoom (e.g. 1 m from 12 km at zoom 10 -> zoom ~23.55 > maxZoom 18)
    // or below minZoom (e.g. 100 km from 12 km at zoom 10 -> zoom ~6.94 < minZoom 8) must fail
    // with altitudeOutOfRange rather than silently clamping.
    draft.altitude = "1 m";
    const tooClose = await validateStatusReadoutDraft(draft, SNAPSHOT, { minZoom: 8, maxZoom: 18 });
    assert.deepEqual(tooClose, {
      ok: false,
      errors: { altitude: { code: "altitudeOutOfRange" } },
    });
    assert.equal(syncLinkedZoomAltitude(draft, SNAPSHOT, { minZoom: 8, maxZoom: 18 }).zoom, "10");

    draft.altitude = "100 km";
    const tooFar = await validateStatusReadoutDraft(draft, SNAPSHOT, { minZoom: 8, maxZoom: 18 });
    assert.deepEqual(tooFar, {
      ok: false,
      errors: { altitude: { code: "altitudeOutOfRange" } },
    });
  });

  it("syncs linked zoom/altitude previews using the edited target latitude", async () => {
    const equatorSnapshot: StatusReadoutSnapshot = {
      center: [0, 0],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      cameraAltitude: 10_000,
    };
    const draft = createStatusReadoutDraft(equatorSnapshot, "dd", 3857, null, "metric");
    // Edit altitude to 10 km, then move latitude from 0 to 60 deg (cos 60 = 0.5 -> zoom 9).
    draft.altitude = "10";
    draft.altitudeUnit = "km";
    draft.dirty.altitude = true;
    draft.zoomSource = "altitude";
    draft.coords.y = "60";
    draft.dirty.coords = true;

    assert.equal(tryResolveCoordinateLatitude(draft.coords), 60);
    const synced = syncLinkedZoomAltitude(draft, equatorSnapshot);
    assert.equal(synced.zoom, "9");

    const validated = await validateStatusReadoutDraft(draft, equatorSnapshot);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.ok(Math.abs((validated.cameraPatch.zoom ?? 0) - 9) < 1e-9);
    }

    // Conversely, editing zoom to 10 while latitude is 60 deg halves altitude to 5 km.
    draft.zoom = "10";
    draft.dirty.zoom = true;
    draft.zoomSource = "zoom";
    const syncedFromZoom = syncLinkedZoomAltitude(draft, equatorSnapshot);
    assert.equal(syncedFromZoom.altitude, "5");
  });

  it("distinguishes missing terrain elevation (null) from known zero elevation", async () => {
    const missingRefSnapshot: StatusReadoutSnapshot = {
      center: [0, 0],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      cameraAltitude: 2000,
      centerElevation: null,
    };
    assert.equal(hasEditableCameraAltitude(missingRefSnapshot), false);

    const terrainSnapshot: StatusReadoutSnapshot = {
      center: [0, 0],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      cameraAltitude: 2000,
      centerElevation: 1000,
    };
    const draft = createStatusReadoutDraft(terrainSnapshot, "dd", 3857, null, "metric");
    draft.coords.x = "10";
    draft.coords.y = "10";
    draft.dirty.coords = true;
    draft.altitude = "1500";
    draft.altitudeUnit = "m";
    draft.altitudeMeters = 1500;
    draft.dirty.altitude = true;
    draft.zoomSource = "altitude";

    // When destination DEM tile is not loaded (returns null), preview does not
    // fabricate a 0 m terrain zoom and Apply reports terrainElevationUnavailable.
    const syncedMissing = syncLinkedZoomAltitude(
      draft,
      terrainSnapshot,
      undefined,
      null,
      null,
      () => null,
    );
    assert.equal(syncedMissing.zoom, "10");
    const validatedMissing = await validateStatusReadoutDraft(
      draft,
      terrainSnapshot,
      undefined,
      null,
      null,
      () => null,
    );
    assert.deepEqual(validatedMissing, {
      ok: false,
      errors: { altitude: { code: "terrainElevationUnavailable" } },
    });

    // When destination terrain elevation is known to be 2000 m, 1500 m is rejected.
    const validatedBelowGround = await validateStatusReadoutDraft(
      draft,
      terrainSnapshot,
      undefined,
      null,
      null,
      () => 2000,
    );
    assert.deepEqual(validatedBelowGround, {
      ok: false,
      errors: { altitude: { code: "invalidAltitude" } },
    });
  });

  it("uses retained exact altitude metres after switching display units", async () => {
    const nearTerrainSnapshot: StatusReadoutSnapshot = {
      center: [0, 0],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      cameraAltitude: 2001,
      centerElevation: 1001,
    };
    const draft = createStatusReadoutDraft(nearTerrainSnapshot, "dd", 3857, null, "metric");
    // User typed 1004 m above 1001 m terrain, then switched unit to km (displays "1").
    draft.altitudeUnit = "km";
    draft.altitude = "1";
    draft.altitudeMeters = 1004;
    draft.dirty.altitude = true;
    draft.zoomSource = "altitude";

    // Must use exact 1004 m (3 m above 1001 m terrain), not rounded 1000 m.
    const validated = await validateStatusReadoutDraft(draft, nearTerrainSnapshot);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.ok(validated.cameraPatch.zoom! > 10);
    }

    // Detour over higher terrain (2000 m) must NOT discard exact altitudeMeters (1004);
    // restoring coordinates over 1001 m terrain keeps 1004 m valid on Apply.
    draft.coords.x = "10";
    draft.coords.y = "10";
    draft.dirty.coords = true;
    const syncedHighTerrain = syncLinkedZoomAltitude(
      draft,
      nearTerrainSnapshot,
      undefined,
      null,
      null,
      ([lon]) => (lon === 10 ? 2000 : 1001),
    );
    assert.equal(syncedHighTerrain.altitudeMeters, 1004);
    draft.altitudeMeters = syncedHighTerrain.altitudeMeters;
    draft.coords.x = "0";
    draft.coords.y = "0";
    const validatedAfterDetour = await validateStatusReadoutDraft(
      draft,
      nearTerrainSnapshot,
      undefined,
      null,
      null,
      ([lon]) => (lon === 10 ? 2000 : 1001),
    );
    assert.equal(validatedAfterDetour.ok, true);

    // 5432 m switched to km ("5.43") solves for 5432 m, not 5430 m.
    const flatSnapshot: StatusReadoutSnapshot = {
      center: [0, 0],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      cameraAltitude: 10_000,
      centerElevation: 0,
    };
    const flatDraft = createStatusReadoutDraft(flatSnapshot, "dd", 3857, null, "metric");
    flatDraft.altitudeUnit = "km";
    flatDraft.altitude = "5.43";
    flatDraft.altitudeMeters = 5432;
    flatDraft.dirty.altitude = true;
    flatDraft.zoomSource = "altitude";
    const exactResult = await validateStatusReadoutDraft(flatDraft, flatSnapshot);
    assert.equal(exactResult.ok, true);
    if (exactResult.ok) {
      const expectedZoom = 10 + Math.log2(10_000 / 5432);
      assert.ok(Math.abs(exactResult.cameraPatch.zoom! - expectedZoom) < 1e-9);
    }
  });

  it("ignores bearing and pitch edits when supportsOrientation is false", async () => {
    const flat2dSnapshot: StatusReadoutSnapshot = {
      ...SNAPSHOT,
      bearing: 0,
      pitch: 0,
      supportsOrientation: false,
    };
    const draft = createStatusReadoutDraft(flat2dSnapshot, "dd", 3857, null, "metric");
    draft.bearing = "45";
    draft.dirty.bearing = true;
    draft.pitch = "30";
    draft.dirty.pitch = true;
    draft.zoom = "12";
    draft.dirty.zoom = true;
    draft.zoomSource = "zoom";

    const result = await validateStatusReadoutDraft(draft, flat2dSnapshot);
    assert.deepEqual(result, { ok: true, cameraPatch: { zoom: 12 } });
  });
});
