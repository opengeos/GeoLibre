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

    const nad27 = datumShiftInfoFor(26717);
    assert.ok(nad27);
    assert.equal(nad27.operationCode, "EPSG:1173");
    assert.equal(nad27.accuracyMeters, 10);
    assert.equal(nad27.preferredGrid, "NADCON");

    const monteMario = datumShiftInfoForWkt(MONTE_MARIO_ITALY_1);
    assert.ok(monteMario);
    assert.equal(monteMario.operationCode, "EPSG:1660");
    assert.equal(monteMario.accuracyMeters, 4);
    assert.equal(monteMario.preferredGrid, "IGM");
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

  it("classifies GRS80 geocentric datums as ~1 m approximate, respecting strict thresholds", async () => {
    const defaultCheck = await evaluateCrsTransform("EPSG:25832", { thresholdMeters: 1 });
    assert.equal(defaultCheck.status, "approximate");
    assert.equal(defaultCheck.reasonCode, "geocentric-null-shift");
    assert.equal(defaultCheck.accuracyMeters, 1);
    assert.equal(defaultCheck.requiresConfirmation, false);

    const strictCheck = await evaluateCrsTransform("EPSG:25832", { thresholdMeters: 0.5 });
    assert.equal(strictCheck.requiresConfirmation, true);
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

    // NAD27 CONUS mean is ~10 m, so it warns at 5 m and passes at 10 m.
    const nad27At5 = await evaluateCrsTransform("EPSG:26717", { thresholdMeters: 5 });
    assert.equal(nad27At5.accuracyMeters, 10);
    assert.equal(nad27At5.missingGrid, "NADCON");
    assert.equal(nad27At5.requiresConfirmation, true);
    const nad27At10 = await evaluateCrsTransform("EPSG:26717", { thresholdMeters: 10 });
    assert.equal(nad27At10.requiresConfirmation, false);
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

    const optGrid = await evaluateCrsTransform(
      "+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +nadgrids=@OSTN15_NTv2.gsb +units=m +no_defs",
      { thresholdMeters: 5 },
    );
    assert.equal(optGrid.status, "approximate");
    assert.equal(optGrid.reasonCode, "missing-grid-ballpark");
    assert.equal(optGrid.isBallpark, true);
    assert.equal(optGrid.requiresConfirmation, true);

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
    assert.equal(resHelmert.accuracyMeters, 2);
    assert.equal(resHelmert.requiresConfirmation, true);

    const invalidWkt = 'PROJCS["Broken",PROJECTION["Not_A_Real_Projection_XYZ"]]';
    const resInvalid = await evaluateCrsTransform(invalidWkt, { thresholdMeters: null });
    assert.equal(resInvalid.status, "unavailable");
    assert.equal(resInvalid.reasonCode, "invalid-crs-definition");
  });

  it("classifies zero +towgs84 parameters according to ellipsoid", () => {
    const zeroWgs = analyzeProj4Transform({
      sourceCrs: "+proj=utm +zone=18 +ellps=WGS84 +towgs84=0,0,0,0,0,0,0",
      proj4Definition: "+proj=utm +zone=18 +ellps=WGS84 +towgs84=0,0,0,0,0,0,0",
      thresholdMeters: 0,
    });
    assert.equal(zeroWgs.status, "exact");

    const zeroGrs = analyzeProj4Transform({
      sourceCrs: "+proj=utm +zone=18 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0",
      proj4Definition: "+proj=utm +zone=18 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0",
      thresholdMeters: 0.5,
    });
    assert.equal(zeroGrs.status, "approximate");
    assert.equal(zeroGrs.reasonCode, "geocentric-null-shift");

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
});
