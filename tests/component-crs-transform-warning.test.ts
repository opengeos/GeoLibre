import { fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { createElement, useState } from "react";
import {
  analyzeProj4Transform,
  buildCrsTransformRecord,
  DEFAULT_LAYER_STYLE,
  DEFAULT_PROJECT_PREFERENCES,
  type GeoLibreLayer,
} from "@geolibre/core";

const { CrsTransformWarningDialog } =
  await import("../apps/geolibre-desktop/src/components/crs/CrsTransformWarningDialog");
const { confirmCrsTransformPlacement, promptGeoPackageTableSelection, useCrsTransformWarning } =
  await import("../apps/geolibre-desktop/src/hooks/useCrsTransformWarning");
const { LayerMetadataDialog, useLayerMetadataDialog } =
  await import("../apps/geolibre-desktop/src/components/panels/layer-panel/LayerMetadataDialog");
const { MapSection } =
  await import("../apps/geolibre-desktop/src/components/layout/settings/MapSection");
const { SettingsDraftProvider } =
  await import("../apps/geolibre-desktop/src/components/layout/settings/SettingsDraftContext");
const { clonePreferences, cloneDesktopSettings } =
  await import("../apps/geolibre-desktop/src/components/layout/settings/settings-draft");
const { normalizeDesktopSettings } =
  await import("../apps/geolibre-desktop/src/hooks/useDesktopSettings");
const {
  formatCrsTransformAccuracy,
  formatCrsTransformDecision,
  formatCrsTransformLimitation,
  formatCrsTransformOperation,
  formatCrsTransformThreshold,
} = await import("../apps/geolibre-desktop/src/lib/crs-transform-format");
const {
  attachCrsTransformMetadata,
  confirmRasterCrsBeforePlace,
  consumePendingRasterCrsTransform,
  extractEvaluableRasterCrs,
  peekPendingRasterCrsTransform,
  rememberPendingRasterCrsTransform,
} = await import("../apps/geolibre-desktop/src/lib/raster-crs-guard");
const { default: i18n } = await import("../apps/geolibre-desktop/src/i18n");

beforeEach(() => {
  useCrsTransformWarning.getState().reset();
});

describe("CrsTransformWarningDialog and confirmCrsTransformPlacement", () => {
  it("shows source/target CRS, operation, accuracy, missing grid, and retains approval on continue", async () => {
    render(createElement(CrsTransformWarningDialog));

    const pending = confirmCrsTransformPlacement("EPSG:27700", {
      layerName: "uk-parcels.shp",
    });

    await waitFor(() => {
      assert.ok(screen.getByText("Approximate CRS transformation"));
    });

    assert.ok(screen.getByText(/uk-parcels\.shp/));
    assert.ok(screen.getByText(/EPSG:27700/));
    assert.ok(screen.getByText(/EPSG:4326/));
    assert.ok(screen.getByText("OSGB36 to WGS 84 (6) (7-parameter Helmert) (EPSG:1314)"));
    assert.ok(screen.getByText("~2 m"));
    assert.ok(screen.getByText("OSTN15"));
    assert.ok(screen.getByText("1 m"));

    fireEvent.click(screen.getByRole("button", { name: "Continue with approximation" }));
    const outcome = await pending;

    assert.equal(outcome.proceed, true);
    assert.ok(outcome.record);
    assert.equal(outcome.record.sourceCrs, "EPSG:27700");
    assert.equal(outcome.record.targetCrs, "EPSG:4326");
    assert.equal(outcome.record.operationCode, "EPSG:1314");
    assert.equal(outcome.record.accuracyMeters, 2);
    assert.equal(outcome.record.missingGrid, "OSTN15");
    assert.equal(outcome.record.decision, "continued-approximate");
    assert.equal(outcome.record.userApprovedApproximation, true);
  });

  it("cancels placement cleanly when user clicks Cancel", async () => {
    render(createElement(CrsTransformWarningDialog));

    const pending = confirmCrsTransformPlacement("EPSG:26717", {
      layerName: "nad27.geojson",
    });

    await waitFor(() => {
      assert.ok(screen.getByText("Approximate CRS transformation"));
    });
    assert.ok(screen.getByText("NADCON"));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const outcome = await pending;

    assert.equal(outcome.proceed, false);
    assert.equal(outcome.record, null);
  });

  it("blocks continuation for unavailable transforms and shows Cancel only", async () => {
    render(createElement(CrsTransformWarningDialog));

    const pending = confirmCrsTransformPlacement("EPSG:999999", {
      layerName: "unknown-crs.shp",
    });

    await waitFor(() => {
      assert.ok(screen.getByText("CRS transformation unavailable"));
    });
    assert.ok(screen.getByText("None available"));
    assert.equal(screen.queryByRole("button", { name: "Continue with approximation" }), null);
    assert.equal(screen.queryByRole("button", { name: "Continue anyway" }), null);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const outcome = await pending;
    assert.equal(outcome.proceed, false);
    assert.equal(outcome.record, null);
  });

  it("respects the project accuracy threshold and skips prompting when within threshold", async () => {
    useAppStore.getState().setPreferences({
      ...useAppStore.getState().preferences,
      map: {
        ...useAppStore.getState().preferences.map,
        crsTransformAccuracyThresholdMeters: 5,
      },
    });
    render(createElement(CrsTransformWarningDialog));

    const outcome = await confirmCrsTransformPlacement("EPSG:27700", {
      layerName: "uk-within-5m.shp",
    });
    assert.equal(outcome.proceed, true);
    assert.ok(outcome.record);
    assert.equal(outcome.record.decision, "automatic");
    assert.equal(outcome.record.userApprovedApproximation, false);
    assert.equal(outcome.record.thresholdMeters, 5);
    assert.equal(screen.queryByText("Approximate CRS transformation"), null);
  });

  it("queues concurrent prompts cleanly for multi-file imports", async () => {
    render(createElement(CrsTransformWarningDialog));

    const first = confirmCrsTransformPlacement("EPSG:27700", { layerName: "first.shp" });
    const second = confirmCrsTransformPlacement("EPSG:31467", { layerName: "second.shp" });

    await waitFor(() => {
      assert.ok(screen.getByText(/first\.shp/));
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const firstOutcome = await first;
    assert.equal(firstOutcome.proceed, false);

    await waitFor(() => {
      assert.ok(screen.getByText(/second\.shp/));
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue with approximation" }));
    const secondOutcome = await second;
    assert.equal(secondOutcome.proceed, true);
    assert.equal(secondOutcome.record?.missingGrid, "BETA2007");
  });

  it("does not claim user approval in headless fallback when no dialog is mounted", async () => {
    const outcome = await confirmCrsTransformPlacement("EPSG:27700", {
      layerName: "headless.shp",
    });
    assert.equal(outcome.proceed, true);
    assert.ok(outcome.record);
    assert.equal(outcome.record.decision, "automatic");
    assert.equal(outcome.record.userApprovedApproximation, false);

    const unavailable = await confirmCrsTransformPlacement("EPSG:999999", {
      layerName: "headless-unknown.shp",
    });
    assert.equal(unavailable.proceed, false);
    assert.equal(unavailable.record, null);
  });

  it("retires pending prompts immediately on AbortSignal, project switch, or dialog unmount", async () => {
    const view = render(createElement(CrsTransformWarningDialog));

    // Aborting the active prompt immediately resolves false and advances to the queued prompt.
    const abortFirst = new AbortController();
    const first = confirmCrsTransformPlacement("EPSG:27700", {
      layerName: "aborted-active.shp",
      signal: abortFirst.signal,
    });
    const second = confirmCrsTransformPlacement("EPSG:31467", {
      layerName: "queued-next.shp",
    });

    await waitFor(() => {
      assert.ok(screen.getByText(/aborted-active\.shp/));
    });
    abortFirst.abort();
    assert.deepEqual((await first).proceed, false);

    // Queue immediately advances to the second prompt.
    await waitFor(() => {
      assert.ok(screen.getByText(/queued-next\.shp/));
    });

    // Switching projects (bumping projectGeneration) retires the pending prompt immediately.
    useAppStore.getState().newProject();
    assert.deepEqual((await second).proceed, false);
    assert.equal(useCrsTransformWarning.getState().request, null);

    // Unmounting the dialog settles any pending prompt with false instead of hanging.
    const third = confirmCrsTransformPlacement("EPSG:27700", {
      layerName: "unmounted.shp",
    });
    await waitFor(() => {
      assert.ok(screen.getByText(/unmounted\.shp/));
    });
    view.unmount();
    assert.deepEqual((await third).proceed, false);
    assert.equal(useCrsTransformWarning.getState().request, null);
  });
});

describe("LayerMetadataDialog CRS transformation section", () => {
  it("displays retained CRS transformation details and approval badge", async () => {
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
    const record = buildCrsTransformRecord(evaluation, "continued-approximate");
    const layer: GeoLibreLayer = {
      id: "layer-crs-meta",
      name: "UK Grid Layer",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: { crsTransform: record },
      geojson: { type: "FeatureCollection", features: [] },
    };
    useAppStore.getState().addLayer(layer);

    function Harness() {
      const metadata = useLayerMetadataDialog();
      return createElement(
        "div",
        null,
        createElement(
          "button",
          { type: "button", onClick: () => metadata.openMetadata(layer) },
          "Open metadata",
        ),
        createElement(LayerMetadataDialog, { metadata }),
      );
    }

    render(createElement(Harness));
    fireEvent.click(screen.getByRole("button", { name: "Open metadata" }));

    await waitFor(() => {
      assert.ok(screen.getByText("CRS transformation"));
    });
    assert.ok(screen.getByText("Approximation accepted"));
    assert.ok(screen.getByText("OSGB36 / British National Grid (EPSG:27700)"));
    assert.ok(screen.getByText("WGS 84 (EPSG:4326)"));
    assert.ok(screen.getByText("Continued with approximation"));
    assert.ok(screen.getByText("OSTN15"));
  });
});

describe("MapSection CRS transform accuracy threshold setting", () => {
  it("updates preset, custom, off, and reset threshold values", () => {
    let latestThreshold: number | null | undefined = undefined;

    function Harness() {
      const [draftPreferences, setDraftPreferences] = useState(() =>
        clonePreferences(DEFAULT_PROJECT_PREFERENCES),
      );
      const [draftDesktopSettings, setDraftDesktopSettings] = useState(() =>
        cloneDesktopSettings(normalizeDesktopSettings({}), DEFAULT_PROJECT_PREFERENCES),
      );
      latestThreshold = draftPreferences.map.crsTransformAccuracyThresholdMeters;

      return createElement(
        SettingsDraftProvider,
        {
          value: {
            draftPreferences,
            setDraftPreferences,
            draftDesktopSettings,
            setDraftDesktopSettings,
            setError: () => undefined,
            revealedValueIds: new Set<string>(),
            toggleValueVisibility: () => undefined,
            stagedDemCogFile: undefined,
            setStagedDemCogFile: () => undefined,
          },
        },
        createElement(MapSection, {
          mapControllerRef: { current: null },
          liveProjection: "mercator",
        }),
      );
    }

    render(createElement(Harness));
    const select = screen.getByLabelText("CRS transform accuracy threshold") as HTMLSelectElement;
    assert.equal(select.value, "1");

    fireEvent.change(select, { target: { value: "0" } });
    assert.equal(latestThreshold, 0);

    fireEvent.change(select, { target: { value: "off" } });
    assert.equal(latestThreshold, null);

    // Switching from Off to Custom with blank text seeds the default 1 m threshold
    // (never 0) so the UI choice and stored preference immediately agree.
    fireEvent.change(select, { target: { value: "custom" } });
    assert.equal(latestThreshold, undefined);
    const customInput = screen.getByLabelText(
      "Custom accuracy threshold (metres)",
    ) as HTMLInputElement;
    assert.equal(customInput.value, "1");
    fireEvent.change(customInput, { target: { value: "3.5" } });
    assert.equal(latestThreshold, 3.5);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    assert.equal(latestThreshold, undefined);
  });
});

describe("CRS transform formatting and raster guard helpers", () => {
  it("formats all accuracy, threshold, limitation, decision, and operation variants", () => {
    const t = i18n.t.bind(i18n);
    assert.equal(
      formatCrsTransformAccuracy(
        { status: "exact", accuracyMeters: 0, isBallpark: false },
        t,
        "en",
      ),
      "Exact (0 m)",
    );
    assert.equal(
      formatCrsTransformAccuracy(
        { status: "approximate", accuracyMeters: 2.5, isBallpark: false },
        t,
        "en",
      ),
      "~2.5 m",
    );
    assert.equal(
      formatCrsTransformAccuracy(
        { status: "approximate", accuracyMeters: null, isBallpark: true },
        t,
        "en",
      ),
      "Unknown (ballpark)",
    );
    assert.equal(
      formatCrsTransformAccuracy(
        { status: "approximate", accuracyMeters: null, isBallpark: false },
        t,
        "en",
      ),
      "Unknown",
    );
    assert.equal(
      formatCrsTransformAccuracy(
        { status: "unavailable", accuracyMeters: null, isBallpark: false },
        t,
        "en",
      ),
      "Unavailable",
    );

    assert.equal(formatCrsTransformThreshold(undefined, t, "en"), "Unknown");
    assert.equal(formatCrsTransformThreshold(null, t, "en"), "Off (allow approximations)");
    assert.equal(formatCrsTransformThreshold(0, t, "en"), "Exact only (0 m)");
    assert.equal(formatCrsTransformThreshold(2, t, "en"), "2 m");

    assert.equal(formatCrsTransformOperation({ operationName: null }, t), "None available");
    assert.equal(
      formatCrsTransformOperation({ operationName: "Helmert", operationCode: "EPSG:1314" }, t),
      "Helmert (EPSG:1314)",
    );
    assert.equal(
      formatCrsTransformOperation(
        { operationName: "Inverse map projection on WGS 84 -> Map projection on WGS 84" },
        t,
      ),
      "Inverse map projection on WGS 84 -> Map projection on WGS 84",
    );
    assert.equal(
      formatCrsTransformDecision(
        { status: "approximate", decision: "automatic", thresholdMeters: undefined },
        t,
      ),
      "Placed automatically",
    );

    // Multi-leg limitation preserves both missing grids instead of collapsing to one.
    const multiLegLimitation = formatCrsTransformLimitation(
      {
        reasonCode: "grid-unavailable-helmert-fallback",
        accuracyMeters: 5,
        missingGrid: "OSTN15, BETA2007",
        operationName:
          "OSGB36 to WGS 84 (6) (7-parameter Helmert) -> Inverse DHDN to WGS 84 (2) (7-parameter Helmert)",
        limitation:
          "Grid transformation (OSTN15) is not available. Grid transformation (BETA2007) is not available.",
      },
      t,
      "en",
    );
    assert.ok(multiLegLimitation?.includes("OSTN15"));
    assert.ok(multiLegLimitation?.includes("BETA2007"));

    assert.equal(
      formatCrsTransformDecision({ status: "exact", decision: "automatic", thresholdMeters: 1 }, t),
      "Placed automatically (exact)",
    );
    assert.equal(
      formatCrsTransformDecision(
        { status: "approximate", decision: "automatic", thresholdMeters: 5, accuracyMeters: 2 },
        t,
      ),
      "Placed automatically (within threshold)",
    );
    assert.equal(
      formatCrsTransformDecision(
        { status: "approximate", decision: "automatic", thresholdMeters: null, accuracyMeters: 2 },
        t,
      ),
      "Placed automatically (approximate warnings off)",
    );
    assert.equal(
      formatCrsTransformDecision(
        { status: "approximate", decision: "automatic", thresholdMeters: 1, accuracyMeters: 2 },
        t,
      ),
      "Placed automatically (without prompt)",
    );
    assert.equal(
      formatCrsTransformDecision(
        { status: "approximate", decision: "continued-approximate", thresholdMeters: 1 },
        t,
      ),
      "Continued with approximation",
    );
    assert.equal(
      formatCrsTransformDecision(
        { status: "unavailable", decision: "continued-unavailable", thresholdMeters: 1 },
        t,
      ),
      "Continued despite unavailable transform",
    );

    const reasonCodes = [
      "same-crs",
      "exact-wgs84-projection",
      "grid-unavailable-helmert-fallback",
      "helmert-7param",
      "helmert-3param",
      "geocentric-null-shift",
      "ballpark-no-datum-shift",
      "missing-grid-ballpark",
      "grid-required-unavailable",
      "crs-not-found",
      "projection-unsupported",
      "planetary-body-mismatch",
      "invalid-crs-definition",
    ] as const;
    for (const reasonCode of reasonCodes) {
      for (const accuracyMeters of [2, null]) {
        const text = formatCrsTransformLimitation(
          {
            reasonCode,
            accuracyMeters,
            missingGrid: "OSTN15",
            operationName: "Helmert",
            limitation: null,
          },
          t,
          "en",
        );
        if (reasonCode === "same-crs" || reasonCode === "exact-wgs84-projection") {
          assert.equal(text, null);
        } else {
          assert.ok(typeof text === "string" && text.length > 0, `${reasonCode}/${accuracyMeters}`);
        }
      }
    }
  });

  it("attaches CRS transform metadata to a raster layer and falls back safely on non-GeoTIFF sources", async () => {
    const fallback = await confirmRasterCrsBeforePlace("s3://example-bucket/dem.tif", "dem.tif");
    assert.deepEqual(fallback, { proceed: true, record: null });

    const layer: GeoLibreLayer = {
      id: "raster-1",
      name: "UK DEM",
      type: "cog",
      source: { type: "raster" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: { bandCount: 1 },
    };
    useAppStore.getState().addLayer(layer);
    const evalOsgb = analyzeProj4Transform({
      sourceCrs: "EPSG:27700",
      epsgCode: 27700,
      proj4Definition:
        "+proj=tmerc +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489",
      thresholdMeters: 1,
    });
    const record = buildCrsTransformRecord(evalOsgb, "continued-approximate");
    // Pending raster CRS handoff preserves records across peek until explicitly consumed.
    rememberPendingRasterCrsTransform("raster-striped", record);
    assert.deepEqual(peekPendingRasterCrsTransform("raster-striped"), record);
    assert.deepEqual(consumePendingRasterCrsTransform("raster-striped"), record);
    assert.equal(peekPendingRasterCrsTransform("raster-striped"), null);
    assert.equal(consumePendingRasterCrsTransform("raster-striped"), null);

    // User-defined display labels from raster-info must not be evaluated as unknown authority codes.
    assert.equal(
      extractEvaluableRasterCrs({ epsg: null, crs: "User-defined: World_Mollweide" }),
      null,
    );
    assert.equal(extractEvaluableRasterCrs({ epsg: 27700, crs: "OSGB36" }), "EPSG:27700");
    assert.equal(
      extractEvaluableRasterCrs({ epsg: null, crs: "+proj=moll +lon_0=0 +datum=WGS84" }),
      "+proj=moll +lon_0=0 +datum=WGS84",
    );

    attachCrsTransformMetadata("raster-1", record);
    const updated = useAppStore.getState().layers.find((l) => l.id === "raster-1");
    assert.deepEqual(updated?.metadata.crsTransform, record);
    assert.equal(updated?.metadata.bandCount, 1);
  });

  it("aborts injected onPrompt immediately on project switch and supports GeoPackage table picker", async () => {
    // 1. Injected onPrompt receives AbortSignal and settles immediately when projectGeneration advances.
    let onPromptEntered = false;
    let promptSignalAborted = false;
    const pending = confirmCrsTransformPlacement("EPSG:27700", {
      layerName: "uk.shp",
      thresholdMeters: 1,
      onPrompt: (_request, signal) => {
        onPromptEntered = true;
        return new Promise<boolean>(() => {
          signal.addEventListener("abort", () => {
            promptSignalAborted = true;
          });
        });
      },
    });
    await waitFor(() => {
      assert.equal(onPromptEntered, true);
    });
    useAppStore.setState((state) => ({ projectGeneration: state.projectGeneration + 1 }));
    const outcome = await pending;
    assert.equal(outcome.proceed, false);
    assert.equal(outcome.record, null);
    assert.equal(promptSignalAborted, true);

    // 2. Unavailable-transform policy applies to injected onPrompt unless allowContinueOnUnavailable is true.
    const blockedUnavailable = await confirmCrsTransformPlacement("EPSG:999999", {
      layerName: "unknown.shp",
      thresholdMeters: 1,
      onPrompt: () => true,
    });
    assert.equal(blockedUnavailable.proceed, false);
    assert.equal(blockedUnavailable.record, null);

    const allowedUnavailable = await confirmCrsTransformPlacement("EPSG:999999", {
      layerName: "unknown.shp",
      thresholdMeters: 1,
      allowContinueOnUnavailable: true,
      onPrompt: () => true,
    });
    assert.equal(allowedUnavailable.proceed, true);
    assert.equal(allowedUnavailable.record?.decision, "continued-unavailable");

    // 3. Stale request reference passed to confirm() does not accidentally approve the next queued prompt.
    const evalA = analyzeProj4Transform({
      sourceCrs: "EPSG:27700",
      epsgCode: 27700,
      proj4Definition:
        "+proj=tmerc +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489",
      thresholdMeters: 1,
    });
    const reqA = { layerName: "a.shp", evaluation: evalA };
    const reqB = { layerName: "b.shp", evaluation: evalA };
    const abortA = new AbortController();
    const pA = useCrsTransformWarning.getState().prompt(reqA, abortA.signal);
    const pB = useCrsTransformWarning.getState().prompt(reqB);
    abortA.abort();
    assert.equal(await pA, false);
    // Attempting to confirm reqA now must NOT resolve reqB!
    useCrsTransformWarning.getState().confirm(reqA);
    assert.equal(useCrsTransformWarning.getState().request, reqB);
    useCrsTransformWarning.getState().confirm(reqB);
    assert.equal(await pB, true);

    // 4. CRS warning and GeoPackage table picker share a single modal queue (never open simultaneously).
    const warningPromise = useCrsTransformWarning.getState().prompt(reqA);
    const queuedPickerPromise = useCrsTransformWarning.getState().promptGeoPackageTables({
      fileName: "queued.gpkg",
      tables: [{ tableName: "layer_a", crsLabel: "EPSG:27700" }],
    });
    assert.equal(useCrsTransformWarning.getState().request, reqA);
    assert.equal(useCrsTransformWarning.getState().tableSelectRequest, null);
    useCrsTransformWarning.getState().cancel();
    assert.equal(await warningPromise, false);
    assert.equal(useCrsTransformWarning.getState().request, null);
    assert.equal(useCrsTransformWarning.getState().tableSelectRequest?.fileName, "queued.gpkg");
    useCrsTransformWarning.getState().cancelGeoPackageTables();
    assert.equal(await queuedPickerPromise, null);

    // 5. GeoPackage table selection dialog allows picking only a WGS84 table before CRS confirmation.
    render(createElement(CrsTransformWarningDialog));
    const pickPromise = promptGeoPackageTableSelection("mixed.gpkg", [
      { tableName: "wgs84_points", crsLabel: "EPSG:4326" },
      { tableName: "broken_layer", crsLabel: "EPSG:999999" },
    ]);
    await waitFor(() => {
      assert.ok(screen.getByText("Select GeoPackage layers"));
    });
    const checkboxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    assert.equal(checkboxes.length, 2);
    // Uncheck the second (broken) table and confirm.
    fireEvent.click(checkboxes[1]);
    fireEvent.click(screen.getByRole("button", { name: "Continue (1)" }));
    const chosen = await pickPromise;
    assert.deepEqual(chosen, ["wgs84_points"]);
  });

  it("localizes both legs of multi-leg legLimitations through t() and preserves small positive thresholds", () => {
    const t = i18n.t.bind(i18n);
    assert.equal(formatCrsTransformThreshold(0.0001, t, "en"), "0.0001 m");
    const localized = formatCrsTransformLimitation(
      {
        reasonCode: "grid-unavailable-helmert-fallback",
        accuracyMeters: 5,
        missingGrid: "OSTN15, BETA2007",
        operationName: "OSGB36 -> Inverse DHDN",
        limitation: "Raw English fallback",
        legLimitations: [
          {
            reasonCode: "grid-unavailable-helmert-fallback",
            operationName: "OSGB36 to WGS 84 (6) (7-parameter Helmert)",
            accuracyMeters: 2,
            missingGrid: "OSTN15",
            limitation: "Raw leg 1",
          },
          {
            reasonCode: "grid-unavailable-helmert-fallback",
            operationName: "Inverse DHDN to WGS 84 (2) (7-parameter Helmert)",
            accuracyMeters: 3,
            missingGrid: "BETA2007",
            limitation: "Raw leg 2",
          },
        ],
      },
      t,
      "en",
    );
    assert.ok(localized?.includes("OSTN15"));
    assert.ok(localized?.includes("BETA2007"));
    assert.ok(!localized?.includes("Raw leg 1"));
    assert.ok(!localized?.includes("Raw English fallback"));
  });
});
