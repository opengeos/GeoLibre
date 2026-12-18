import { act, cleanup, fireEvent, i18n, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { GPS_TRACK_FLAG, type GpsFix } from "../apps/geolibre-desktop/src/lib/gps-tracking";
import {
  clearGpsTrackCheckpoint,
  loadGpsTrackCheckpointRecord,
  saveGpsTrackCheckpoint,
  type GpsTrackCheckpoint,
} from "../apps/geolibre-desktop/src/lib/gps-wake-lock";
import {
  clearPendingGpsTrackRecovery,
  onGpsTrackRecoveryRequest,
  requestGpsTrackRecovery,
  takePendingGpsTrackRecovery,
  type GpsTrackExportResult,
} from "../apps/geolibre-desktop/src/lib/gps-track-recovery";

const { GpsTrackRecoveryDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/GpsTrackRecoveryDialog");
const { useGpsTrackRecovery } =
  await import("../apps/geolibre-desktop/src/hooks/useGpsTrackRecovery");
const { GpsTrackingDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/GpsTrackingDialog");

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const mapControllerRef = { current: null };

function makeFix(index: number, overrides: Partial<GpsFix> = {}): GpsFix {
  return {
    lng: -83 + index * 0.001,
    lat: 35 + index * 0.0002,
    accuracy: 2.5,
    satellites: 10,
    altitude: 250 + index,
    heading: 90,
    speed: 1.4,
    timestamp: 1_750_000_000_000 + index * 5_000,
    ...overrides,
  };
}

function makeCheckpoint(overrides: Partial<GpsTrackCheckpoint> = {}): GpsTrackCheckpoint {
  return {
    version: 2,
    savedAt: Date.now() - 10_000,
    startedAt: 1_750_000_000_000,
    recordingState: "recording",
    source: "device",
    receiverLabel: null,
    segments: [
      [makeFix(0), makeFix(1)],
      [makeFix(2), makeFix(3)],
    ],
    ...overrides,
  };
}

function installDevice() {
  let emit!: PositionCallback;
  let watches = 0;
  const cleared: number[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      userAgent: "GPS recovery test",
      geolocation: {
        watchPosition(callback: PositionCallback) {
          emit = callback;
          watches += 1;
          return watches;
        },
        clearWatch(id: number) {
          cleared.push(id);
        },
      },
    },
  });
  return {
    watches: () => watches,
    cleared,
    fix(index: number, overrides: Partial<GeolocationCoordinates> = {}) {
      emit({
        coords: {
          longitude: -83 + index * 0.001,
          latitude: 35,
          accuracy: 2.5,
          heading: 90,
          speed: 1.5,
          altitude: 260,
          altitudeAccuracy: 4,
          toJSON: () => ({}),
          ...overrides,
        },
        timestamp: 1_750_000_000_000 + index * 10_000,
        toJSON: () => ({}),
      });
    },
  };
}

function RecoveryHarness({
  enabled = true,
  suppressed = false,
  exportTrack,
}: {
  enabled?: boolean;
  suppressed?: boolean;
  exportTrack?: (
    segments: GpsFix[][],
    name: string,
    format: "gpx" | "geojson",
  ) => Promise<GpsTrackExportResult>;
}) {
  const recovery = useGpsTrackRecovery({ enabled, suppressed, exportTrack });
  return createElement(GpsTrackRecoveryDialog, {
    checkpoint: recovery.checkpoint,
    notice: recovery.notice,
    exporting: recovery.exporting,
    exported: recovery.exported,
    onResume: recovery.handleResume,
    onSaveAsLayer: recovery.handleSaveAsLayer,
    onExport: (format) => void recovery.handleExport(format),
    onDiscard: recovery.handleDiscard,
    onDismiss: recovery.handleDismiss,
  });
}

afterEach(() => {
  cleanup();
  clearGpsTrackCheckpoint();
  clearPendingGpsTrackRecovery();
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});

describe("GpsTrackRecoveryDialog component", () => {
  it("renders multi-segment summary metadata and dispatches all recovery actions", () => {
    const actions: string[] = [];
    const checkpoint = makeCheckpoint({
      recordingState: "paused",
      source: "nmea",
      receiverLabel: "Trimble R2",
    });
    render(
      createElement(GpsTrackRecoveryDialog, {
        checkpoint,
        notice: null,
        exporting: false,
        exported: false,
        onResume: () => actions.push("resume"),
        onSaveAsLayer: () => actions.push("save"),
        onExport: (fmt) => actions.push(`export:${fmt}`),
        onDiscard: () => actions.push("discard"),
        onDismiss: () => actions.push("dismiss"),
      }),
    );

    assert.ok(screen.getByText(i18n.t("gps.recoveryTitle")));
    assert.ok(screen.getByText(i18n.t("gps.recoveryStatePaused")));
    assert.ok(screen.getByText(i18n.t("gps.points", { count: 4 })));
    assert.ok(screen.getByText(i18n.t("gps.segments", { count: 2 })));
    assert.ok(screen.getByText(i18n.t("gps.recoverySourceNmeaNamed", { device: "Trimble R2" })));

    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.resume") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGeojson") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.recoveryLater") }));

    assert.deepEqual(actions, [
      "resume",
      "save",
      "export:gpx",
      "export:geojson",
      "discard",
      "dismiss",
    ]);
  });

  it("disables save and export for a single-point track while keeping resume and discard enabled", () => {
    render(
      createElement(GpsTrackRecoveryDialog, {
        checkpoint: makeCheckpoint({ segments: [[makeFix(0)]] }),
        notice: null,
        exporting: false,
        exported: false,
        onResume: () => {},
        onSaveAsLayer: () => {},
        onExport: () => {},
        onDiscard: () => {},
        onDismiss: () => {},
      }),
    );

    assert.ok(screen.getByText(i18n.t("gps.recoveryTooShortHint")));
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.saveTrack") }) as HTMLButtonElement).disabled,
      true,
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.exportGpx") }) as HTMLButtonElement).disabled,
      true,
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.exportGeojson") }) as HTMLButtonElement)
        .disabled,
      true,
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.resume") }) as HTMLButtonElement).disabled,
      false,
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.discard") }) as HTMLButtonElement).disabled,
      false,
    );
  });
});

describe("useGpsTrackRecovery startup lifecycle", () => {
  it("detects a persisted checkpoint on startup, respects suppression, and saves as layer", async () => {
    useAppStore.getState().newProject();
    const segments = [
      [makeFix(0), makeFix(1)],
      [makeFix(2), makeFix(3)],
    ];
    saveGpsTrackCheckpoint(segments, window.localStorage, {
      recordingState: "recording",
      source: "device",
    });

    const view = render(createElement(RecoveryHarness, { enabled: true, suppressed: true }));
    // Suppressed while another startup recovery modal is active.
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);

    view.rerender(createElement(RecoveryHarness, { enabled: true, suppressed: false }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    });

    const saved = useAppStore.getState().layers.find((layer) => layer.metadata[GPS_TRACK_FLAG]);
    assert.ok(saved);
    const geom = saved.geojson?.features[0].geometry;
    assert.equal(geom?.type, "MultiLineString");
    if (geom?.type !== "MultiLineString") throw new Error("Expected MultiLineString");
    assert.equal(geom.coordinates.length, 2);
    assert.equal(geom.coordinates[0][0].length, 3);
    assert.equal(loadGpsTrackCheckpointRecord(), null);
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
  });

  it("discards a recovered checkpoint or defers without losing storage", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
    });

    const view = render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    // Deferring ("Decide later") closes the prompt but preserves the checkpoint.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.recoveryLater") }));
    });
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
    assert.ok(loadGpsTrackCheckpointRecord());
    view.unmount();

    // Next reopen prompts again; clicking Discard clears the checkpoint.
    render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    });
    assert.equal(loadGpsTrackCheckpointRecord(), null);
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
  });

  it("queues a resume handoff and closes the recovery dialog on Resume", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "recording",
    });
    let opened = 0;
    const unsub = onGpsTrackRecoveryRequest(() => {
      opened += 1;
    });
    try {
      render(createElement(RecoveryHarness, { enabled: true }));
      await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.resume") }));
      });
      assert.equal(opened, 1);
      const pending = takePendingGpsTrackRecovery();
      assert.ok(pending);
      assert.equal(pending.action, "resume");
      assert.equal(pending.checkpoint.segments[0].length, 2);
      assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
    } finally {
      unsub();
    }
  });

  it("stays silent when disabled (viewer or embedded mode)", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage);
    render(createElement(RecoveryHarness, { enabled: false }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
  });

  it("handles export cancel, failure, and success without losing the checkpoint prematurely", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
    });
    const outcomes: GpsTrackExportResult[] = ["cancelled", "failed", "exported"];
    const calledFormats: string[] = [];
    const exportTrack = async (
      _segments: GpsFix[][],
      _name: string,
      format: "gpx" | "geojson",
    ): Promise<GpsTrackExportResult> => {
      calledFormats.push(format);
      return outcomes.shift() ?? "exported";
    };

    render(createElement(RecoveryHarness, { enabled: true, exportTrack }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    // Cancelled export keeps the checkpoint intact.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    });
    assert.ok(screen.getByText(i18n.t("gps.exportCancelled")));
    assert.ok(loadGpsTrackCheckpointRecord());

    // Failed export keeps the checkpoint intact.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGeojson") }));
    });
    assert.ok(screen.getByText(i18n.t("gps.exportFailed")));
    assert.ok(loadGpsTrackCheckpointRecord());

    // Successful export clears the persisted checkpoint and switches footer to Close.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    });
    assert.ok(screen.getByText(i18n.t("gps.recoveryExportedHint")));
    assert.equal(loadGpsTrackCheckpointRecord(), null);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.discard") }), null);
    assert.deepEqual(calledFormats, ["gpx", "geojson", "gpx"]);

    const closeButtons = screen.getAllByRole("button", { name: i18n.t("common.close") });
    act(() => {
      fireEvent.click(closeButtons[closeButtons.length - 1]);
    });
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
  });
});

describe("GpsTrackingDialog persistence and recovery integration", () => {
  it("persists active and paused recordings and flushes on beforeunload", async () => {
    const device = installDevice();
    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
    });
    act(() => {
      device.fix(0);
      device.fix(1);
    });

    // Flush immediately via beforeunload (simulating sudden reload/close).
    act(() => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    const activeRecord = loadGpsTrackCheckpointRecord();
    assert.ok(activeRecord);
    assert.equal(activeRecord.recordingState, "recording");
    assert.equal(activeRecord.segments[0].length, 2);
    assert.equal(activeRecord.segments[0][0].altitude, 260);
    assert.equal(activeRecord.segments[0][0].speed, 1.5);
    assert.equal(activeRecord.segments[0][0].heading, 90);

    // Pausing flushes recordingState: "paused".
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.pause") }));
    });
    const pausedRecord = loadGpsTrackCheckpointRecord();
    assert.ok(pausedRecord);
    assert.equal(pausedRecord.recordingState, "paused");
    assert.equal(pausedRecord.segments[0].length, 2);
  });

  it("restores a persisted checkpoint into paused state with Resume/Save/Export/Discard, then resumes into a new segment", async () => {
    useAppStore.getState().newProject();
    const device = installDevice();
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
      source: "device",
    });

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    // Recovered track is immediately visible and actionable (not hidden under "off").
    assert.ok(screen.getByText(i18n.t("gps.recoveredBanner", { count: 2 })));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.resume") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.exportGeojson") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.discard") }));

    // Resume starts a new segment so the gap while closed is never bridged.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.resume") }));
    });
    act(() => {
      device.fix(5);
      device.fix(6);
    });
    assert.ok(screen.getByText(i18n.t("gps.segments", { count: 2 })));

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    });

    const saved = useAppStore.getState().layers.find((layer) => layer.metadata[GPS_TRACK_FLAG]);
    assert.ok(saved);
    const geom = saved.geojson?.features[0].geometry;
    assert.equal(geom?.type, "MultiLineString");
    if (geom?.type !== "MultiLineString") throw new Error("Expected MultiLineString");
    assert.deepEqual(
      geom.coordinates.map((seg) => seg.length),
      [2, 2],
    );
    // Saving cleanly clears the persisted checkpoint.
    assert.equal(loadGpsTrackCheckpointRecord(), null);
  });

  it("auto-resumes device tracking when opened via a startup resume handoff", async () => {
    const device = installDevice();
    const checkpoint = makeCheckpoint({
      source: "device",
      segments: [[makeFix(0), makeFix(1)]],
    });
    requestGpsTrackRecovery(checkpoint, "resume");

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    await waitFor(() => assert.equal(device.watches(), 1));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.pause") }));
    assert.ok(screen.getByText(i18n.t("gps.recoveredResumed", { count: 2 })));

    // Discarding cleanly clears the persisted checkpoint and resets state.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    });
    assert.equal(loadGpsTrackCheckpointRecord(), null);
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.record") }));
  });

  it("switches to NMEA source and prompts reconnection when resuming an NMEA checkpoint", async () => {
    const checkpoint = makeCheckpoint({
      source: "nmea",
      receiverLabel: "Bad Elf Flex",
      segments: [[makeFix(0), makeFix(1)]],
    });
    requestGpsTrackRecovery(checkpoint, "resume");

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    await waitFor(() =>
      assert.ok(screen.getByText(i18n.t("gps.recoveredReconnectNmea", { count: 2 }))),
    );
    const sourceSelect = screen.getByLabelText(i18n.t("gps.source")) as HTMLSelectElement;
    assert.equal(sourceSelect.value, "nmea");
    const resumeBtn = screen.getByRole("button", {
      name: i18n.t("gps.resume"),
    }) as HTMLButtonElement;
    assert.equal(resumeBtn.disabled, true);
  });
});
