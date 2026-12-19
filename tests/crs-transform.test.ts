import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeProj4Transform,
  buildCrsTransformRecord,
  createEmptyProject,
  datumShiftInfoFor,
  datumShiftInfoForWkt,
  DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS,
  effectiveCrsTransformAccuracyThreshold,
  normalizeCrsTransformAccuracyThreshold,
  parseCrsTransformMetadata,
  parseProject,
  serializeProject,
  shouldWarnForCrsTransform,
  withWktDatumShift,
  type GeoLibreLayer,
  DEFAULT_LAYER_STYLE,
} from "@geolibre/core";
import { evaluateCrsTransform, extractTopLevelWktEpsgCode } from "@geolibre/map/epsg-proj4";
import {
  confirmCrsTransformGuard,
  VectorLoadCancelledError,
} from "../apps/geolibre-desktop/src/lib/duckdb-vector-guard";
import { parseGeoJsonValueWithMetadata } from "../apps/geolibre-desktop/src/lib/file-io/vector-text-formats";
import { MONTE_MARIO_ITALY_1 } from "./helpers/monte-mario-prj";

describe("CRS transform accuracy threshold preferences", () => {
  it("normalizes valid numbers, null, and invalid values", () => {
    assert.equal(normalizeCrsTransformAccuracyThreshold(undefined), undefined);
    assert.equal(normalizeCrsTransformAccuracyThreshold("2"), undefined);
    assert.equal(normalizeCrsTransformAccuracyThreshold(-1), undefined);
    assert.equal(normalizeCrsTransformAccuracyThreshold(Number.NaN), undefined);
    assert.equal(normalizeCrsTransformAccuracyThreshold(Number.POSITIVE_INFINITY), undefined);
    assert.equal(normalizeCrsTransformAccuracyThreshold(0), 0);
    assert.equal(normalizeCrsTransformAccuracyThreshold(2.5), 2.5);
    assert.equal(normalizeCrsTransformAccuracyThreshold(null), null);
  });

  it("resolves effective threshold from map preferences", () => {
    assert.equal(
      effectiveCrsTransformAccuracyThreshold(undefined),
      DEFAULT_CRS_TRANSFORM_ACCURACY_THRESHOLD_METERS,
    );
    assert.equal(
      effectiveCrsTransformAccuracyThreshold({ crsTransformAccuracyThresholdMeters: undefined }),
      1,
    );
    assert.equal(
      effectiveCrsTransformAccuracyThreshold({ crsTransformAccuracyThresholdMeters: 0 }),
      0,
    );
    assert.equal(
      effectiveCrsTransformAccuracyThreshold({ crsTransformAccuracyThresholdMeters: 5 }),
      5,
    );
    assert.equal(
      effectiveCrsTransformAccuracyThreshold({ crsTransformAccuracyThresholdMeters: null }),
      null,
    );
  });

  it("applies warning rules for exact, approximate, ballpark, and unavailable transforms", () => {
    assert.equal(shouldWarnForCrsTransform("none", 0, 0), false);
    assert.equal(shouldWarnForCrsTransform("exact", 0, 0), false);
    assert.equal(shouldWarnForCrsTransform("approximate", 1, 1), false);
    assert.equal(shouldWarnForCrsTransform("approximate", 2, 1), true);
    assert.equal(shouldWarnForCrsTransform("approximate", 2, 5), false);
    assert.equal(shouldWarnForCrsTransform("approximate", 0.5, 0), true);
    // Ballpark (unknown accuracy) warns under every finite threshold, off only when null.
    assert.equal(shouldWarnForCrsTransform("approximate", null, 100), true);
    assert.equal(shouldWarnForCrsTransform("approximate", null, null), false);
    // Unavailable always warns, even when approximate warnings are disabled.
    assert.equal(shouldWarnForCrsTransform("unavailable", null, null), true);
  });
});

describe("datumShiftInfoFor and datumShiftInfoForWkt", () => {
  it("exposes operation name, code, accuracy, and missing grid for bundled shifts", () => {
    const osgb = datumShiftInfoFor(27700);
    assert.ok(osgb);
    assert.equal(osgb.operationCode, "EPSG:1314");
    assert.equal(osgb.accuracyMeters, 2);
    assert.equal(osgb.preferredGrid, "OSTN15");

    // NAD27 UTM zones span Canada (e.g. Ontario) as well as CONUS: unknown accuracy
    // by default, 10 m only when extent is verified inside the EPSG:1173 CONUS area.
    const nad27UnknownExtent = datumShiftInfoFor(26717);
    assert.ok(nad27UnknownExtent);
    assert.equal(nad27UnknownExtent.operationCode, "EPSG:1173");
    assert.equal(nad27UnknownExtent.accuracyMeters, null);
    assert.equal(nad27UnknownExtent.preferredGrid, "NADCON");

    const nad27Conus = datumShiftInfoFor(26717, null, { extentInOperationArea: true });
    assert.ok(nad27Conus);
    assert.equal(nad27Conus.accuracyMeters, 10);

    // Quoted parentheses and doubled quotes inside a SPHEROID name must not corrupt TOWGS84 insertion.
    const quotedParenWkt =
      'GEOGCS("OSGB 1936",DATUM("OSGB_1936",SPHEROID("Airy ) ""1830""",6377563.396,299.3249646)),PRIMEM("Greenwich",0),UNIT("degree",0.0174532925199433))';
    const shiftedQuoted = withWktDatumShift(quotedParenWkt);
    assert.ok(
      shiftedQuoted.includes('SPHEROID("Airy ) ""1830""",6377563.396,299.3249646),TOWGS84('),
      shiftedQuoted,
    );

    const monteMario = datumShiftInfoForWkt(MONTE_MARIO_ITALY_1);
    assert.ok(monteMario);
    assert.equal(monteMario.operationCode, "EPSG:1660");
    assert.equal(monteMario.accuracyMeters, 4);
    assert.equal(monteMario.preferredGrid, "IGM");
    assert.equal(monteMario.method, "helmert-7");

    // Verify corrected EPSG codes, methods, and accuracies from geodetic review.
    const amersfoort = datumShiftInfoFor(28992);
    assert.ok(amersfoort);
    assert.equal(amersfoort.operationCode, "EPSG:4833");
    assert.equal(amersfoort.accuracyMeters, 1.5);
    assert.equal(amersfoort.method, "helmert-7");

    const ch1903 = datumShiftInfoFor(21781);
    assert.ok(ch1903);
    assert.equal(ch1903.operationCode, undefined);
    assert.equal(ch1903.method, "helmert-3");

    const sjtsk = datumShiftInfoFor(5514);
    assert.ok(sjtsk);
    assert.equal(sjtsk.accuracyMeters, null);
    assert.equal(sjtsk.method, "helmert-7");

    const hd72 = datumShiftInfoFor(23700);
    assert.ok(hd72);
    assert.equal(hd72.operationCode, "EPSG:1242");
    assert.equal(hd72.accuracyMeters, 1);
    assert.equal(hd72.method, "helmert-3");

    const ggrs87 = datumShiftInfoFor(2100);
    assert.ok(ggrs87);
    assert.equal(ggrs87.operationCode, "EPSG:1272");
    assert.equal(ggrs87.accuracyMeters, 1);
    assert.equal(ggrs87.method, "helmert-3");
  });
});

describe("evaluateCrsTransform", () => {
  it("treats WGS 84 and CRS84 as no-op transforms", async () => {
    for (const input of ["", "EPSG:4326", "CRS84", "OGC:CRS84", "urn:ogc:def:crs:EPSG::4326"]) {
      const result = await evaluateCrsTransform(input);
      assert.equal(result.status, "none", input);
      assert.equal(result.requiresConfirmation, false, input);
    }
  });

  it("classifies WGS 84 projections as exact even at a 0 m threshold", async () => {
    for (const code of ["EPSG:3857", "EPSG:32618", "EPSG:3413", "ESRI:102100"]) {
      const result = await evaluateCrsTransform(code, { thresholdMeters: 0 });
      assert.equal(result.status, "exact", code);
      assert.equal(result.accuracyMeters, 0, code);
      assert.equal(result.requiresConfirmation, false, code);
    }
  });

  it("classifies verified geocentric datums with datum-specific accuracy (ETRS89 1 m, GDA2020 3 m)", async () => {
    const defaultCheck = await evaluateCrsTransform("EPSG:25832", { thresholdMeters: 1 });
    assert.equal(defaultCheck.status, "approximate");
    assert.equal(defaultCheck.reasonCode, "geocentric-null-shift");
    assert.equal(defaultCheck.operationCode, "EPSG:1149");
    assert.equal(defaultCheck.accuracyMeters, 1);
    assert.equal(defaultCheck.requiresConfirmation, false);

    const strictCheck = await evaluateCrsTransform("EPSG:25832", { thresholdMeters: 0.5 });
    assert.equal(strictCheck.requiresConfirmation, true);

    // GDA2020 (GRS80) uses EPSG:8450 (~3 m null shift), not 1 m.
    const gda2020 = await evaluateCrsTransform("EPSG:7844", { thresholdMeters: 1 });
    assert.equal(gda2020.status, "approximate");
    assert.equal(gda2020.reasonCode, "geocentric-null-shift");
    assert.equal(gda2020.operationCode, "EPSG:8450");
    assert.equal(gda2020.accuracyMeters, 3);
    assert.equal(gda2020.requiresConfirmation, true);

    // S-JTSK (EPSG:5514) covers Czechia and Slovakia, so accuracy is unknown and warns at 1 m.
    const sjtsk = await evaluateCrsTransform("EPSG:5514", { thresholdMeters: 1 });
    assert.equal(sjtsk.status, "approximate");
    assert.equal(sjtsk.accuracyMeters, null);
    assert.equal(sjtsk.requiresConfirmation, true);

    // GGRS87 (EPSG:2100) uses a 3-parameter shift (EPSG:1272, 1 m), not 7-parameter.
    const ggrs87 = await evaluateCrsTransform("EPSG:2100", { thresholdMeters: 0.5 });
    assert.equal(ggrs87.status, "approximate");
    assert.equal(ggrs87.reasonCode, "helmert-3param");
    assert.equal(ggrs87.operationCode, "EPSG:1272");
    assert.equal(ggrs87.accuracyMeters, 1);
    assert.equal(ggrs87.requiresConfirmation, true);
  });

  it("warns for OSGB36 (EPSG:27700) and NAD27 (EPSG:26717) with missing grid details", async () => {
    const osgb = await evaluateCrsTransform("EPSG:27700", {
      thresholdMeters: 1,
      resolveLabel: (id) =>
        id === "EPSG:27700" ? "OSGB36 / British National Grid (EPSG:27700)" : undefined,
    });
    assert.equal(osgb.status, "approximate");
    assert.equal(osgb.reasonCode, "grid-unavailable-helmert-fallback");
    assert.equal(osgb.sourceCrsLabel, "OSGB36 / British National Grid (EPSG:27700)");
    assert.equal(osgb.targetCrs, "EPSG:4326");
    assert.equal(osgb.operationCode, "EPSG:1314");
    assert.equal(osgb.accuracyMeters, 2);
    assert.equal(osgb.missingGrid, "OSTN15");
    assert.equal(osgb.requiresConfirmation, true);

    // Relaxed threshold accepts OSGB36 automatically.
    const relaxed = await evaluateCrsTransform("EPSG:27700", { thresholdMeters: 5 });
    assert.equal(relaxed.requiresConfirmation, false);

    // NAD27 UTM zone 17N spans Ontario and CONUS: unknown extent warns even at 10 m,
    // while verified in-scope CONUS data retains the 10 m estimate.
    const nad27Unknown = await evaluateCrsTransform("EPSG:26717", { thresholdMeters: 10 });
    assert.equal(nad27Unknown.accuracyMeters, null);
    assert.equal(nad27Unknown.missingGrid, "NADCON");
    assert.equal(nad27Unknown.requiresConfirmation, true);

    const nad27ConusAt5 = await evaluateCrsTransform("EPSG:26717", {
      thresholdMeters: 5,
      extentInOperationArea: true,
    });
    assert.equal(nad27ConusAt5.accuracyMeters, 10);
    assert.equal(nad27ConusAt5.requiresConfirmation, true);
    const nad27ConusAt10 = await evaluateCrsTransform("EPSG:26717", {
      thresholdMeters: 10,
      extentInOperationArea: true,
    });
    assert.equal(nad27ConusAt10.requiresConfirmation, false);
  });

  it("classifies ED50 (+towgs84 3-parameter shift) as ~10 m approximate", async () => {
    const ed50 = await evaluateCrsTransform("EPSG:23032", { thresholdMeters: 1 });
    assert.equal(ed50.status, "approximate");
    assert.equal(ed50.reasonCode, "helmert-3param");
    assert.equal(ed50.accuracyMeters, 10);
    assert.equal(ed50.requiresConfirmation, true);
  });

  it("flags unshifted legacy datums (e.g. EPSG:4267 NAD27 geographic) as ballpark", async () => {
    const ballpark = await evaluateCrsTransform("EPSG:4267", { thresholdMeters: 50 });
    assert.equal(ballpark.status, "approximate");
    assert.equal(ballpark.reasonCode, "ballpark-no-datum-shift");
    assert.equal(ballpark.accuracyMeters, null);
    assert.equal(ballpark.isBallpark, true);
    assert.equal(ballpark.requiresConfirmation, true);

    const disabled = await evaluateCrsTransform("EPSG:4267", { thresholdMeters: null });
    assert.equal(disabled.requiresConfirmation, false);
  });

  it("marks unknown codes, unsupported projections, required missing grids, and planetary mismatches as unavailable", async () => {
    const unknown = await evaluateCrsTransform("EPSG:999999", { thresholdMeters: null });
    assert.equal(unknown.status, "unavailable");
    assert.equal(unknown.reasonCode, "crs-not-found");
    assert.equal(unknown.operationName, null);
    assert.equal(unknown.requiresConfirmation, true);

    const unsupported = await evaluateCrsTransform(
      "+proj=unsupported_method_xyz +ellps=WGS84 +no_defs",
      { thresholdMeters: null },
    );
    assert.equal(unsupported.status, "unavailable");
    assert.equal(unsupported.reasonCode, "projection-unsupported");
    assert.equal(unsupported.requiresConfirmation, true);

    const reqGrid = await evaluateCrsTransform(
      "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +nadgrids=OSTN15_NTv2.gsb +units=m +no_defs",
      { thresholdMeters: null },
    );
    assert.equal(reqGrid.status, "unavailable");
    assert.equal(reqGrid.reasonCode, "grid-required-unavailable");
    assert.equal(reqGrid.missingGrid, "OSTN15_NTv2.gsb");
    assert.equal(reqGrid.requiresConfirmation, true);

    // Optional grid without a null fallback fails in Proj4 (unavailable).
    const optGridNoFallback = await evaluateCrsTransform(
      "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +nadgrids=@OSTN15_NTv2.gsb +units=m +no_defs",
      { thresholdMeters: 5 },
    );
    assert.equal(optGridNoFallback.status, "unavailable");
    assert.equal(optGridNoFallback.reasonCode, "grid-required-unavailable");
    assert.equal(optGridNoFallback.missingGrid, "OSTN15_NTv2.gsb");
    assert.equal(optGridNoFallback.requiresConfirmation, true);

    // Optional grid WITH a null fallback falls back to an unshifted ballpark transform.
    const optGridWithNull = await evaluateCrsTransform(
      "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +nadgrids=@OSTN15_NTv2.gsb,null +units=m +no_defs",
      { thresholdMeters: 5 },
    );
    assert.equal(optGridWithNull.status, "approximate");
    assert.equal(optGridWithNull.reasonCode, "missing-grid-ballpark");
    assert.equal(optGridWithNull.missingGrid, "OSTN15_NTv2.gsb");
    assert.equal(optGridWithNull.isBallpark, true);
    assert.equal(optGridWithNull.requiresConfirmation, true);

    // Leading @null before another grid executes as a null shift (no missing grid).
    const leadingNullGrid = await evaluateCrsTransform(
      "+proj=merc +a=6378137 +b=6378137 +nadgrids=@null,unused.gsb +units=m +no_defs",
      { thresholdMeters: 0 },
    );
    assert.equal(leadingNullGrid.status, "exact");

    // Malformed +towgs84 numeric fields are rejected as invalid-crs-definition.
    const badTowgs84 = await evaluateCrsTransform(
      "+proj=tmerc +ellps=airy +towgs84=0,0,0,bad,0,0,0 +no_defs",
      { thresholdMeters: null },
    );
    assert.equal(badTowgs84.status, "unavailable");
    assert.equal(badTowgs84.reasonCode, "invalid-crs-definition");

    const mars = await evaluateCrsTransform("IAU_2015:49900", { thresholdMeters: null });
    assert.equal(mars.status, "unavailable");
    assert.equal(mars.reasonCode, "planetary-body-mismatch");
    assert.equal(mars.requiresConfirmation, true);
  });

  it("evaluates WKT .prj strings including bundled datum shifts and top-level EPSG codes", async () => {
    const mm = await evaluateCrsTransform(MONTE_MARIO_ITALY_1, { thresholdMeters: 1 });
    assert.equal(mm.status, "approximate");
    assert.equal(mm.operationCode, "EPSG:1660");
    assert.equal(mm.accuracyMeters, 4);
    assert.equal(mm.missingGrid, "IGM");
    assert.equal(mm.requiresConfirmation, true);

    const wktWithTopLevelEpsg =
      'PROJCS["OSGB 1936 / British National Grid",GEOGCS["OSGB 1936",DATUM["OSGB_1936",SPHEROID["Airy 1830",6377563.396,299.3249646,AUTHORITY["EPSG","7001"]],AUTHORITY["EPSG","6277"]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",49],PARAMETER["central_meridian",-2],PARAMETER["scale_factor",0.9996012717],PARAMETER["false_easting",400000],PARAMETER["false_northing",-100000],UNIT["metre",1,AUTHORITY["EPSG","9001"]],AUTHORITY["EPSG","27700"]]';
    assert.equal(extractTopLevelWktEpsgCode(wktWithTopLevelEpsg), 27700);
    const evaluated = await evaluateCrsTransform(wktWithTopLevelEpsg, { thresholdMeters: 1 });
    assert.equal(evaluated.sourceCrs, "EPSG:27700");
    assert.equal(evaluated.operationCode, "EPSG:1314");
    assert.equal(evaluated.requiresConfirmation, true);

    // WKT without EPSG: WGS 84 -> exact, GRS80 -> 1 m geocentric, unshifted Bessel -> ballpark, explicit 7-param TOWGS84 -> 2 m.
    const wktWgs84 =
      'PROJCS["UTM_18N",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["central_meridian",-75],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["Meter",1]]';
    const resWgs84 = await evaluateCrsTransform(wktWgs84, { thresholdMeters: 0 });
    assert.equal(resWgs84.status, "exact");
    assert.equal(resWgs84.requiresConfirmation, false);

    const wktGrs80 =
      'PROJCS["NAD83_UTM_18N",GEOGCS["GCS_North_American_1983",DATUM["D_North_American_1983",SPHEROID["GRS_1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["central_meridian",-75],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["Meter",1]]';
    const resGrs80 = await evaluateCrsTransform(wktGrs80, { thresholdMeters: 0.5 });
    assert.equal(resGrs80.status, "approximate");
    assert.equal(resGrs80.reasonCode, "geocentric-null-shift");
    assert.equal(resGrs80.requiresConfirmation, true);

    const wktBallpark =
      'PROJCS["Custom_Bessel",GEOGCS["GCS_Custom",DATUM["D_Custom_Local",SPHEROID["Bessel_1841",6377397.155,299.1528128]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["central_meridian",10],PARAMETER["scale_factor",1],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["Meter",1]]';
    const resBallpark = await evaluateCrsTransform(wktBallpark, { thresholdMeters: 10 });
    assert.equal(resBallpark.status, "approximate");
    assert.equal(resBallpark.reasonCode, "ballpark-no-datum-shift");
    assert.equal(resBallpark.isBallpark, true);
    assert.equal(resBallpark.requiresConfirmation, true);

    const wktTowgs84 =
      'PROJCS["Custom_Helmert",GEOGCS["GCS_Custom",DATUM["D_Custom_Local",SPHEROID["Bessel_1841",6377397.155,299.1528128],TOWGS84[100,200,300,0.5,-0.2,1.1,2.0]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["central_meridian",10],PARAMETER["scale_factor",1],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["Meter",1]]';
    const resHelmert = await evaluateCrsTransform(wktTowgs84, { thresholdMeters: 1 });
    assert.equal(resHelmert.status, "approximate");
    assert.equal(resHelmert.reasonCode, "helmert-7param");
    assert.equal(resHelmert.accuracyMeters, null);
    assert.equal(resHelmert.requiresConfirmation, true);

    // WKT with both root EPSG:27700 AND explicit TOWGS84[0,0,0] classifies the explicit zero shift, not EPSG:1314.
    const wktOsgbZeroShift =
      'PROJCS["OSGB 1936 / British National Grid",GEOGCS["OSGB 1936",DATUM["OSGB_1936",SPHEROID["Airy 1830",6377563.396,299.3249646],TOWGS84[0,0,0,0,0,0,0]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",49],PARAMETER["central_meridian",-2],PARAMETER["scale_factor",0.9996012717],PARAMETER["false_easting",400000],PARAMETER["false_northing",-100000],UNIT["metre",1],AUTHORITY["EPSG","27700"]]';
    const resOsgbZero = await evaluateCrsTransform(wktOsgbZeroShift, { thresholdMeters: 5 });
    assert.equal(resOsgbZero.sourceCrs, "EPSG:27700");
    assert.equal(resOsgbZero.reasonCode, "ballpark-no-datum-shift");
    assert.equal(resOsgbZero.operationCode, undefined);
    assert.equal(resOsgbZero.isBallpark, true);

    // Untrusted WKT display name "EPSG:4326" with a non-WGS84 datum never short-circuits to identity.
    const spoofedWkt =
      'GEOGCS["EPSG:4326",DATUM["OSGB_1936",SPHEROID["Airy 1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
    const resSpoofed = await evaluateCrsTransform(spoofedWkt, { thresholdMeters: 1 });
    assert.equal(resSpoofed.status, "approximate");
    assert.notEqual(resSpoofed.reasonCode, "same-crs");

    // Parenthesized WKT and whitespace before AUTHORITY bracket are parsed cleanly.
    const parenWkt =
      'GEOGCS("OSGB 1936",DATUM("OSGB_1936",SPHEROID("Airy 1830",6377563.396,299.3249646),TOWGS84(446.448,-125.157,542.06,0.15,0.247,0.842,-20.489)),PRIMEM("Greenwich",0),UNIT("degree",0.0174532925199433),AUTHORITY ("EPSG","4277"))';
    assert.equal(extractTopLevelWktEpsgCode(parenWkt), 4277);
    const resParen = await evaluateCrsTransform(parenWkt, { thresholdMeters: 1 });
    assert.equal(resParen.status, "approximate");
    assert.equal(resParen.sourceCrs, "EPSG:4277");

    // Root AUTHORITY["EPSG","4326"] must NOT skip explicit WKT TOWGS84 or non-Greenwich PRIMEM.
    const wkt4326WithShift =
      'GEOGCS("WGS 84 Shifted",DATUM("WGS_1984",SPHEROID("WGS 84",6378137,298.257223563),TOWGS84(100,200,300)),PRIMEM("Greenwich",0),UNIT("degree",0.0174532925199433),AUTHORITY("EPSG","4326"))';
    const res4326Shift = await evaluateCrsTransform(wkt4326WithShift, { thresholdMeters: 1 });
    assert.equal(res4326Shift.status, "approximate");
    assert.equal(res4326Shift.reasonCode, "helmert-3param");

    const wkt4326ParisPm =
      'GEOGCS["WGS 84 Paris",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Paris",2.33722917],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]';
    const res4326Paris = await evaluateCrsTransform(wkt4326ParisPm, { thresholdMeters: 0 });
    assert.equal(res4326Paris.status, "exact");
    assert.equal(res4326Paris.operationName, "Prime meridian shift on WGS 84");

    // NAD83(2011) WKT must NOT inherit EPSG:1188 (4 m) from original NAD83.
    const nad832011Wkt =
      'PROJCS["NAD83(2011) / UTM 18N",GEOGCS["NAD83(2011)",DATUM["NAD83_2011",SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["central_meridian",-75],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["metre",1]]';
    const resNad832011 = await evaluateCrsTransform(nad832011Wkt, { thresholdMeters: 4 });
    assert.equal(resNad832011.status, "approximate");
    assert.equal(resNad832011.operationCode, undefined);
    assert.equal(resNad832011.accuracyMeters, null);
    assert.equal(resNad832011.requiresConfirmation, true);

    const invalidWkt = 'PROJCS["Broken",PROJECTION["Not_A_Real_Projection_XYZ"]]';
    const resInvalid = await evaluateCrsTransform(invalidWkt, { thresholdMeters: null });
    assert.equal(resInvalid.status, "unavailable");
    assert.equal(resInvalid.reasonCode, "invalid-crs-definition");

    // Root EPSG:4326 with a resolution error must still report unavailable.
    const errWith4326 = analyzeProj4Transform({
      sourceCrs: "EPSG:4326",
      epsgCode: 4326,
      wkt: "BROKEN",
      resolutionError: "invalid-crs-definition",
      thresholdMeters: null,
    });
    assert.equal(errWith4326.status, "unavailable");
    assert.equal(errWith4326.reasonCode, "invalid-crs-definition");
  });

  it("handles PROJ parameter boundaries, duplicates, empty assignments, incomplete Helmert, and +from_greenwich", async () => {
    // Spaces inside +towgs84 values are preserved.
    const spacedTowgs = await evaluateCrsTransform(
      "+proj=utm +zone=18 +ellps=WGS84 +towgs84=0, 0, 0 +units=m +no_defs",
      { thresholdMeters: 0 },
    );
    assert.equal(spacedTowgs.status, "exact");

    // Duplicate +towgs84 uses last-wins precedence like Proj4.
    const duplicateTowgs = await evaluateCrsTransform(
      "+proj=longlat +ellps=WGS84 +towgs84=0,0,0 +towgs84=0,0,0,0,0,1,0 +no_defs",
      { thresholdMeters: 1 },
    );
    assert.equal(duplicateTowgs.status, "approximate");
    assert.equal(duplicateTowgs.reasonCode, "helmert-7param");

    // Empty +towgs84= and empty +nadgrids= are rejected as invalid.
    const emptyTowgs = await evaluateCrsTransform("+proj=longlat +ellps=WGS84 +towgs84= +no_defs", {
      thresholdMeters: null,
    });
    assert.equal(emptyTowgs.status, "unavailable");
    assert.equal(emptyTowgs.reasonCode, "invalid-crs-definition");

    const emptyNadgrids = await evaluateCrsTransform(
      "+proj=longlat +ellps=WGS84 +nadgrids= +no_defs",
      { thresholdMeters: null },
    );
    assert.equal(emptyNadgrids.status, "unavailable");
    assert.equal(emptyNadgrids.reasonCode, "invalid-crs-definition");

    // Incomplete Helmert parameter lists (4 parameters) are rejected, not classified as exact.
    const fourParam = await evaluateCrsTransform(
      "+proj=utm +zone=18 +ellps=WGS84 +towgs84=0,0,0,0 +no_defs",
      { thresholdMeters: null },
    );
    assert.equal(fourParam.status, "unavailable");
    assert.equal(fourParam.reasonCode, "invalid-crs-definition");

    // +from_greenwich shifts longitude and must be recorded as exact, not identity "none".
    const fromGreenwich = await evaluateCrsTransform(
      "+proj=longlat +ellps=WGS84 +from_greenwich=2 +no_defs",
      { thresholdMeters: 0 },
    );
    assert.equal(fromGreenwich.status, "exact");
    assert.equal(fromGreenwich.operationName, "Prime meridian shift on WGS 84");
  });

  it("evaluates non-Greenwich prime meridians, versioned URNs, and non-WGS84 target CRSes", async () => {
    const parisWgs84 = await evaluateCrsTransform("+proj=longlat +ellps=WGS84 +pm=paris +no_defs", {
      thresholdMeters: 0,
    });
    assert.equal(parisWgs84.status, "exact");
    assert.notEqual(parisWgs84.reasonCode, "same-crs");

    // Versioned WGS 84 URN target matches EPSG:4326 as identity no-op while preserving targetCrs.
    const versionedUrn = await evaluateCrsTransform("EPSG:4326", {
      targetCrs: "urn:ogc:def:crs:EPSG:9.9:4326",
      thresholdMeters: 0,
    });
    assert.equal(versionedUrn.status, "none");
    assert.equal(versionedUrn.targetCrs, "urn:ogc:def:crs:EPSG:9.9:4326");
    assert.equal(versionedUrn.requiresConfirmation, false);

    // Forward projection direction and explicit targetCrsLabel override for non-WGS84 target.
    const toMercator = await evaluateCrsTransform("EPSG:4326", {
      targetCrs: "EPSG:3857",
      targetCrsLabel: "Project grid",
      thresholdMeters: 0,
    });
    assert.equal(toMercator.status, "exact");
    assert.equal(toMercator.operationName, "Pseudo-Mercator on WGS 84");
    assert.equal(toMercator.targetCrsLabel, "Project grid");

    // Exact source (EPSG:3857) -> approximate target (EPSG:27700) describes target leg in reverse
    // and omits the forward authority code EPSG:1314.
    const toOsgb = await evaluateCrsTransform("EPSG:3857", {
      targetCrs: "EPSG:27700",
      thresholdMeters: 1,
    });
    assert.equal(toOsgb.targetCrs, "EPSG:27700");
    assert.equal(toOsgb.status, "approximate");
    assert.equal(toOsgb.operationCode, undefined);
    assert.ok(toOsgb.operationName?.includes("Inverse OSGB36 to WGS 84"));
    assert.equal(toOsgb.accuracyMeters, 2);
    assert.equal(toOsgb.requiresConfirmation, true);

    // Two approximate legs retain missing grids and limitations from both legs.
    const osgbToDhdn = await evaluateCrsTransform("EPSG:27700", {
      targetCrs: "EPSG:31467",
      thresholdMeters: 1,
    });
    assert.equal(osgbToDhdn.status, "approximate");
    assert.ok(osgbToDhdn.missingGrid?.includes("OSTN15"));
    assert.ok(osgbToDhdn.missingGrid?.includes("BETA2007"));
    assert.ok(osgbToDhdn.limitation?.includes("OSTN15"));
    assert.ok(osgbToDhdn.limitation?.includes("BETA2007"));

    // Unknown identical pair must report unavailable, never "none".
    const unknownPair = await evaluateCrsTransform("EPSG:999999", {
      targetCrs: "EPSG:999999",
      thresholdMeters: null,
    });
    assert.equal(unknownPair.status, "unavailable");
    assert.equal(unknownPair.reasonCode, "crs-not-found");
    assert.equal(unknownPair.requiresConfirmation, true);

    // Exact source -> unavailable target reports unavailable.
    const toUnknown = await evaluateCrsTransform("EPSG:3857", {
      targetCrs: "EPSG:999999",
      thresholdMeters: null,
    });
    assert.equal(toUnknown.status, "unavailable");
    assert.equal(toUnknown.reasonCode, "crs-not-found");
  });

  it("classifies zero +towgs84 parameters according to verified datum identity", () => {
    const zeroWgs = analyzeProj4Transform({
      sourceCrs: "+proj=utm +zone=18 +ellps=WGS84 +towgs84=0,0,0,0,0,0,0",
      proj4Definition: "+proj=utm +zone=18 +ellps=WGS84 +towgs84=0,0,0,0,0,0,0",
      thresholdMeters: 0,
    });
    assert.equal(zeroWgs.status, "exact");

    // Bare GRS80 without a known datum identity is ballpark (unknown accuracy), not 1 m.
    const zeroUnverifiedGrs = analyzeProj4Transform({
      sourceCrs: "+proj=utm +zone=18 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0",
      proj4Definition: "+proj=utm +zone=18 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0",
      thresholdMeters: 0.5,
    });
    assert.equal(zeroUnverifiedGrs.status, "approximate");
    assert.equal(zeroUnverifiedGrs.reasonCode, "ballpark-no-datum-shift");
    assert.equal(zeroUnverifiedGrs.accuracyMeters, null);
    assert.equal(zeroUnverifiedGrs.isBallpark, true);

    // Known ETRS89 datum with zero shift reports EPSG:1149 (~1 m).
    const zeroEtrs = analyzeProj4Transform({
      sourceCrs: "EPSG:25832",
      epsgCode: 25832,
      proj4Definition: "+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0",
      thresholdMeters: 0.5,
    });
    assert.equal(zeroEtrs.status, "approximate");
    assert.equal(zeroEtrs.reasonCode, "geocentric-null-shift");
    assert.equal(zeroEtrs.operationCode, "EPSG:1149");
    assert.equal(zeroEtrs.accuracyMeters, 1);

    const zeroBessel = analyzeProj4Transform({
      sourceCrs: "+proj=tmerc +ellps=bessel +towgs84=0,0,0,0,0,0,0",
      proj4Definition: "+proj=tmerc +ellps=bessel +towgs84=0,0,0,0,0,0,0",
      thresholdMeters: 5,
    });
    assert.equal(zeroBessel.status, "approximate");
    assert.equal(zeroBessel.reasonCode, "ballpark-no-datum-shift");
    assert.equal(zeroBessel.isBallpark, true);
  });
});

describe("CrsTransformMetadataRecord persistence and project round-trip", () => {
  it("builds, parses, and round-trips CRS transform records and preferences in .geolibre.json", () => {
    const evaluation = analyzeProj4Transform({
      sourceCrs: "EPSG:27700",
      sourceCrsLabel: "OSGB36 / British National Grid (EPSG:27700)",
      targetCrs: "EPSG:4326",
      targetCrsLabel: "WGS 84 (EPSG:4326)",
      epsgCode: 27700,
      proj4Definition:
        "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +no_defs",
      thresholdMeters: 1,
    });
    const record = buildCrsTransformRecord(
      evaluation,
      "continued-approximate",
      "2026-12-18T12:00:00.000Z",
    );
    assert.ok(record);
    assert.equal(record.userApprovedApproximation, true);
    assert.equal(record.decision, "continued-approximate");

    const project = createEmptyProject("CRS Test");
    project.preferences.map.crsTransformAccuracyThresholdMeters = 2.5;
    const layer: GeoLibreLayer = {
      id: "layer-1",
      name: "UK Parcels",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: { crsTransform: record },
      geojson: { type: "FeatureCollection", features: [] },
    };
    project.layers = [layer];

    const restored = parseProject(serializeProject(project));
    assert.equal(restored.preferences.map.crsTransformAccuracyThresholdMeters, 2.5);
    const parsedMeta = parseCrsTransformMetadata(restored.layers[0].metadata);
    assert.deepEqual(parsedMeta, record);

    // Malformed metadata returns null rather than throwing.
    assert.equal(parseCrsTransformMetadata({ crsTransform: "corrupt" }), null);
    assert.equal(parseCrsTransformMetadata({ crsTransform: { status: "bogus" } }), null);

    // Missing/malformed thresholdMeters parses as undefined (unknown), not null (Off),
    // and userApprovedApproximation is derived consistently from decision.
    const sanitized = parseCrsTransformMetadata({
      crsTransform: {
        ...record,
        thresholdMeters: "bad",
        decision: "automatic",
        userApprovedApproximation: true,
      },
    });
    assert.ok(sanitized);
    assert.equal(sanitized.thresholdMeters, undefined);
    assert.equal(sanitized.userApprovedApproximation, false);
  });
});

describe("vector loader CRS guard integration", () => {
  it("aborts with VectorLoadCancelledError when declined and returns record when approved", async () => {
    const evalOsgb = await evaluateCrsTransform("EPSG:27700", { thresholdMeters: 1 });
    const approvedRecord = buildCrsTransformRecord(evalOsgb, "continued-approximate");

    await assert.rejects(
      () =>
        confirmCrsTransformGuard("EPSG:27700", "uk.shp", async () => ({
          proceed: false,
          record: null,
        })),
      (error: unknown) => error instanceof VectorLoadCancelledError,
    );

    const record = await confirmCrsTransformGuard("EPSG:27700", "uk.shp", async () => ({
      proceed: true,
      record: approvedRecord,
    }));
    assert.deepEqual(record, approvedRecord);
  });

  it("cancels projected GeoJSON placement before invoking DuckDB reprojection", async () => {
    const projectedGeoJson = {
      type: "FeatureCollection",
      crs: { type: "name", properties: { name: "urn:ogc:def:crs:EPSG::27700" } },
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [530000, 180000] },
          properties: {},
        },
      ],
    };
    let seenCrs = "";
    await assert.rejects(
      () =>
        parseGeoJsonValueWithMetadata(projectedGeoJson, {
          name: "london.geojson",
          onCrsTransform: async (sourceCrs) => {
            seenCrs = sourceCrs;
            return { proceed: false, record: null };
          },
        }),
      (error: unknown) => error instanceof VectorLoadCancelledError,
    );
    assert.equal(seenCrs, "EPSG:27700");
  });

  it("handles Round-3 PROJ/WKT edge cases (adjacent params, quoted TOWGS84, nadgrids precedence, WKT2 ensemble, BNG space)", async () => {
    // 1. Adjacent PROJ parameters without intervening space (+type=crs+towgs84=...)
    const adj = analyzeProj4Transform({
      sourceCrs:
        "+proj=tmerc +ellps=airy +type=crs+towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489+no_defs",
      proj4Definition:
        "+proj=tmerc +ellps=airy +type=crs+towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489+no_defs",
      thresholdMeters: 1,
    });
    assert.equal(adj.status, "approximate");
    assert.equal(adj.reasonCode, "helmert-7param");

    // 2. Quoted TOWGS84 text with non-zero parameters inside a WKT CRS name must be ignored
    // (if parsed as a shift, this would produce helmert-3param instead of ballpark-no-datum-shift).
    const quotedNameWkt =
      'GEOGCS["Custom TOWGS84(100,200,300) CRS",DATUM["Custom_Datum",SPHEROID["Clarke 1866",6378206.4,294.9786982]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
    const quotedRes = analyzeProj4Transform({
      sourceCrs: quotedNameWkt,
      wkt: quotedNameWkt,
      thresholdMeters: 1,
    });
    assert.equal(quotedRes.status, "approximate");
    assert.equal(quotedRes.reasonCode, "ballpark-no-datum-shift");

    // 3. Literal +nadgrids=null overrides +towgs84 (no-shift), while +nadgrids=@null preserves +towgs84.
    const requiredNull = analyzeProj4Transform({
      sourceCrs: "custom",
      proj4Definition:
        "+proj=tmerc +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +nadgrids=null",
      thresholdMeters: 1,
    });
    assert.equal(requiredNull.reasonCode, "ballpark-no-datum-shift");
    assert.equal(requiredNull.isBallpark, true);

    const optionalNull = analyzeProj4Transform({
      sourceCrs: "custom",
      proj4Definition:
        "+proj=tmerc +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +nadgrids=@null",
      thresholdMeters: 1,
    });
    assert.equal(optionalNull.reasonCode, "helmert-7param");

    // 4. Space after comma in +nadgrids=@missing, null is NOT a valid null fallback in Proj4.
    const spacedGrid = await evaluateCrsTransform(
      "+proj=longlat +ellps=GRS80 +nadgrids=@missing, null +no_defs",
      { thresholdMeters: 1 },
    );
    assert.equal(spacedGrid.status, "unavailable");
    assert.equal(spacedGrid.reasonCode, "grid-required-unavailable");

    // 5. WKT2 geographic EPSG:4326 with WGS 84 ENSEMBLE classifies as same-crs (none).
    const wkt2Wgs84 =
      'GEOGCRS["WGS 84",ENSEMBLE["World Geodetic System 1984 ensemble",MEMBER["World Geodetic System 1984 (Transit)"],ELLIPSOID["WGS 84",6378137,298.257223563,LENGTHUNIT["metre",1]]],PRIMEM["Greenwich",0,ANGLEUNIT["degree",0.0174532925199433]],CS[ellipsoidal,2],AXIS["geodetic latitude (Lat)",north,ORDER[1],ANGLEUNIT["degree",0.0174532925199433]],AXIS["geodetic longitude (Lon)",east,ORDER[2],ANGLEUNIT["degree",0.0174532925199433]],ID["EPSG",4326]]';
    const wkt2Res = analyzeProj4Transform({
      sourceCrs: "EPSG:4326",
      epsgCode: 4326,
      wkt: wkt2Wgs84,
      thresholdMeters: 1,
    });
    assert.equal(wkt2Res.status, "none");
    assert.equal(wkt2Res.reasonCode, "same-crs");

    // 6. BNG WKT with DATUM["OSGB 1936"] (space, no TOWGS84) must NOT claim bundled EPSG:1314 accuracy.
    const bngSpaceWkt =
      'PROJCS["OSGB36 / British National Grid",GEOGCS["OSGB36",DATUM["OSGB 1936",SPHEROID["Airy 1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",49],PARAMETER["central_meridian",-2],PARAMETER["scale_factor",0.9996012717],PARAMETER["false_easting",400000],PARAMETER["false_northing",-100000],UNIT["metre",1],AUTHORITY["EPSG","27700"]]';
    const bngSpaceRes = await evaluateCrsTransform(bngSpaceWkt, { thresholdMeters: 1 });
    assert.equal(bngSpaceRes.status, "approximate");
    assert.equal(bngSpaceRes.reasonCode, "ballpark-no-datum-shift");
    assert.equal(bngSpaceRes.accuracyMeters, null);

    // 7. Multi-leg evaluation emits structured legLimitations for localized formatting.
    const multiLeg = await evaluateCrsTransform("EPSG:27700", {
      targetCrs: "EPSG:31467",
      thresholdMeters: 1,
    });
    assert.equal(multiLeg.status, "approximate");
    assert.equal(multiLeg.legLimitations?.length, 2);
    assert.equal(multiLeg.legLimitations?.[0].missingGrid, "OSTN15");
    assert.equal(multiLeg.legLimitations?.[1].missingGrid, "BETA2007");
    const rec = buildCrsTransformRecord(multiLeg, "continued-approximate");
    const parsed = parseCrsTransformMetadata({ crsTransform: rec });
    assert.equal(parsed?.legLimitations?.length, 2);
  });

  it("handles Round-4 edge cases (WGS84 alias, empty nadgrids, hex towgs84, sphere, zero-scale, target labels)", async () => {
    // 1. Supported WGS84 alias resolves to same-crs no-op.
    const wgsAlias = await evaluateCrsTransform("WGS84", { thresholdMeters: 1 });
    assert.equal(wgsAlias.status, "none");
    assert.equal(wgsAlias.reasonCode, "same-crs");

    // 2. Empty grid entry before fallback is rejected as invalid.
    const emptyGrid = await evaluateCrsTransform(
      "+proj=longlat +ellps=GRS80 +nadgrids=,null +no_defs",
      { thresholdMeters: 1 },
    );
    assert.equal(emptyGrid.status, "unavailable");
    assert.equal(emptyGrid.reasonCode, "invalid-crs-definition");

    // 3. Hex shift values that Proj4 parseFloat misparses are rejected.
    const hexTowgs = analyzeProj4Transform({
      sourceCrs: "custom",
      proj4Definition: "+proj=tmerc +ellps=airy +towgs84=0x0,0,0",
      thresholdMeters: 1,
    });
    assert.equal(hexTowgs.status, "unavailable");
    assert.equal(hexTowgs.reasonCode, "invalid-crs-definition");

    // 4. Custom geographic sphere with zero towgs84 is NOT classified as WGS 84 none.
    const customSphere = analyzeProj4Transform({
      sourceCrs: "custom-sphere",
      proj4Definition: "+proj=longlat +a=6378137 +b=6378137 +towgs84=0,0,0",
      thresholdMeters: 1,
    });
    assert.equal(customSphere.status, "approximate");
    assert.equal(customSphere.reasonCode, "ballpark-no-datum-shift");
    assert.equal(customSphere.requiresConfirmation, true);

    // 5. Degenerate zero-scale projection is rejected instead of reported exact.
    const zeroScale = await evaluateCrsTransform("+proj=tmerc +k=0 +datum=WGS84", {
      thresholdMeters: 1,
    });
    assert.equal(zeroScale.status, "unavailable");
    assert.equal(zeroScale.reasonCode, "projection-unsupported");

    // 6. Unavailable source with non-WGS84 target clears intermediate WGS 84 targetCrsLabel.
    const unavailTarget = await evaluateCrsTransform("EPSG:999999", {
      targetCrs: "EPSG:27700",
      thresholdMeters: 1,
    });
    assert.equal(unavailTarget.status, "unavailable");
    assert.equal(unavailTarget.targetCrs, "EPSG:27700");
    assert.notEqual(unavailTarget.targetCrsLabel, "WGS 84 (EPSG:4326)");

    // 7. Single-approximate-leg 2-leg transform carries structured legLimitations.
    const oneApproxLeg = await evaluateCrsTransform("EPSG:3857", {
      targetCrs: "EPSG:27700",
      thresholdMeters: 1,
    });
    assert.equal(oneApproxLeg.status, "approximate");
    assert.equal(oneApproxLeg.legLimitations?.length, 1);
    assert.equal(oneApproxLeg.legLimitations?.[0].missingGrid, "OSTN15");
  });

  it("handles Round-5 edge cases (ortho domain, conflicting ellipsoid, WKT authority null-shift, identical explicit PROJ, contradictory metadata)", async () => {
    // 1. Orthographic projection where [0, 0] is out of domain but [20000000, 0] is valid must succeed as exact.
    const ortho = await evaluateCrsTransform(
      "+proj=ortho +lat_0=0 +lon_0=0 +x_0=20000000 +datum=WGS84",
      { thresholdMeters: 0 },
    );
    assert.equal(ortho.status, "exact");
    assert.equal(ortho.reasonCode, "exact-wgs84-projection");

    // 2. Explicit +b conflicting with +ellps=WGS84 must NOT classify as identity none.
    const conflictingEllps = analyzeProj4Transform({
      sourceCrs: "custom-ellps",
      proj4Definition: "+proj=longlat +ellps=WGS84 +a=6378137 +b=6300000 +towgs84=0,0,0",
      thresholdMeters: 1,
    });
    assert.equal(conflictingEllps.status, "approximate");
    assert.equal(conflictingEllps.reasonCode, "ballpark-no-datum-shift");

    // 3. Explicit WKT with custom Airy datum and root AUTHORITY["EPSG","4258"] must NOT inherit ETRS89 1 m null shift.
    const customAiryWkt =
      'GEOGCS["Custom Airy",DATUM["D_Custom",SPHEROID["Airy 1830",6377563.396,299.3249646]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4258"]]';
    const customAiry = await evaluateCrsTransform(customAiryWkt, { thresholdMeters: 1 });
    assert.equal(customAiry.status, "approximate");
    assert.equal(customAiry.reasonCode, "ballpark-no-datum-shift");
    assert.equal(customAiry.accuracyMeters, null);

    // 4. Identical explicit PROJ definitions for source and target classify as same-crs (none).
    const sameProj = await evaluateCrsTransform("+proj=utm +zone=18 +datum=WGS84", {
      targetCrs: "+proj=utm +zone=18 +datum=WGS84",
      thresholdMeters: 0,
    });
    assert.equal(sameProj.status, "none");
    assert.equal(sameProj.reasonCode, "same-crs");

    // 5. Contradictory status/decision pairs are rejected by parseCrsTransformMetadata.
    assert.equal(
      parseCrsTransformMetadata({
        crsTransform: {
          sourceCrs: "EPSG:3857",
          targetCrs: "EPSG:4326",
          status: "exact",
          reasonCode: "exact-wgs84-projection",
          operationName: "Inverse Pseudo-Mercator on WGS 84",
          accuracyMeters: 0,
          isBallpark: false,
          limitation: null,
          decision: "continued-unavailable",
          userApprovedApproximation: true,
          recordedAt: "2026-01-01T00:00:00Z",
        },
      }),
      null,
    );

    // 6. Single-pass parseProjParams handles long whitespace runs linearly.
    const spaced = `+proj=longlat +ellps=WGS84 +towgs84=0,${" ".repeat(16000)}0,0`;
    const parsedSpaced = analyzeProj4Transform({
      sourceCrs: "spaced",
      proj4Definition: spaced,
      thresholdMeters: 1,
    });
    assert.equal(parsedSpaced.status, "none");
  });
});
