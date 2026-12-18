import { act, cleanup, fireEvent, i18n, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { clearNotifications } from "../apps/geolibre-desktop/src/lib/notify";
import { GPS_TRACK_FLAG, type GpsFix } from "../apps/geolibre-desktop/src/lib/gps-tracking";
import {
  clearGpsTrackCheckpoint,
  loadGpsTrackCheckpointRecord,
  saveGpsTrackCheckpoint,
  type GpsTrackCheckpoint,
} from "../apps/geolibre-desktop/src/lib/gps-wake-lock";
import {
  announceLiveGpsRecording,
  claimGpsRecordingOwnership,
  clearPendingGpsTrackRecovery,
  exportGpsTrackFile,
  GPS_OWNER_LEASE_TTL_MS,
  GPS_TRACK_OWNER_KEY,
  onGpsTrackRecoveryRequest,
  requestGpsTrackRecovery,
  subscribeLiveGpsRecording,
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
  clearNotifications();
  clearGpsTrackCheckpoint();
  window.localStorage.removeItem(GPS_TRACK_OWNER_KEY);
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
    // Discard requires a second confirmation click so a misclick next to Export cannot wipe fixes.
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    assert.deepEqual(actions, ["resume", "save", "export:gpx", "export:geojson"]);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("common.cancel") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.confirmDiscard") }));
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

  it("disables discard alongside resume, save, and export while an export is in progress", () => {
    const view = render(
      createElement(GpsTrackRecoveryDialog, {
        checkpoint: makeCheckpoint(),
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

    // First verify idle Discard becomes disabled when exporting starts.
    view.rerender(
      createElement(GpsTrackRecoveryDialog, {
        checkpoint: makeCheckpoint(),
        notice: null,
        exporting: true,
        exported: false,
        onResume: () => {},
        onSaveAsLayer: () => {},
        onExport: () => {},
        onDiscard: () => {},
        onDismiss: () => {},
      }),
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.discard") }) as HTMLButtonElement).disabled,
      true,
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.resume") }) as HTMLButtonElement).disabled,
      true,
    );
    assert.equal(
      (screen.getByRole("button", { name: i18n.t("gps.saveTrack") }) as HTMLButtonElement).disabled,
      true,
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

    await waitFor(() =>
      assert.ok(useAppStore.getState().layers.find((layer) => layer.metadata[GPS_TRACK_FLAG])),
    );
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

    // Next reopen prompts again; clicking Discard + Confirm discard clears the checkpoint.
    render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    });
    assert.ok(loadGpsTrackCheckpointRecord());
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.confirmDiscard") }));
    });
    await waitFor(() => assert.equal(loadGpsTrackCheckpointRecord(), null));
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
      await waitFor(() => assert.equal(opened, 1));
      // Resuming reserves storage ownership before the dialog mounts.
      assert.ok(window.localStorage.getItem(GPS_TRACK_OWNER_KEY));
      const pending = takePendingGpsTrackRecovery();
      assert.ok(pending);
      assert.equal(pending.action, "resume");
      assert.equal(pending.checkpoint.segments[0].length, 2);
      assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
    } finally {
      unsub();
    }
  });

  it("reloads the updated checkpoint and notifies the user when storage changed while recovery was open", async () => {
    const initialSavedAt = Date.now() - 20_000;
    saveGpsTrackCheckpoint(
      [[makeFix(0), makeFix(1)]],
      window.localStorage,
      { recordingState: "paused" },
      initialSavedAt,
    );

    render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    // Simulate another path updating the stored checkpoint before the user clicks Resume.
    saveGpsTrackCheckpoint(
      [[makeFix(0), makeFix(1), makeFix(2)]],
      window.localStorage,
      { recordingState: "paused" },
      initialSavedAt + 5_000,
    );

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.resume") }));
    });

    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryUpdated"))));
    assert.ok(screen.getByText(i18n.t("gps.points", { count: 3 })));
  });

  it("stays silent when disabled (viewer or embedded mode)", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage);
    render(createElement(RecoveryHarness, { enabled: false }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
  });

  it("handles export cancel, failure, unconfirmed download, and confirmed export cleanly", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
    });
    const outcomes: GpsTrackExportResult[] = ["cancelled", "failed", "downloaded", "exported"];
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

    // Unconfirmed browser anchor download keeps the checkpoint intact.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    });
    assert.ok(screen.getByText(i18n.t("gps.recoveryDownloadedHint")));
    assert.ok(loadGpsTrackCheckpointRecord());
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.discard") }));

    // Confirmed export clears the persisted checkpoint, hides stale actions, and switches footer to Close.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    });
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryExportedHint"))));
    assert.equal(loadGpsTrackCheckpointRecord(), null);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.resume") }), null);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.saveTrack") }), null);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.exportGpx") }), null);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.discard") }), null);
    assert.deepEqual(calledFormats, ["gpx", "geojson", "gpx", "gpx"]);

    const closeButtons = screen.getAllByRole("button", { name: i18n.t("common.close") });
    act(() => {
      fireEvent.click(closeButtons[closeButtons.length - 1]);
    });
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
  });

  it("retains omitted singleton segments in storage after saving or exporting", async () => {
    useAppStore.getState().newProject();
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)], [makeFix(2)]], window.localStorage, {
      recordingState: "paused",
      source: "device",
    });

    render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    });

    await waitFor(() =>
      assert.ok(screen.getByText(i18n.t("gps.recoveryRemainingSingletons", { count: 1 }))),
    );
    const saved = useAppStore.getState().layers.find((layer) => layer.metadata[GPS_TRACK_FLAG]);
    assert.ok(saved);
    const remaining = loadGpsTrackCheckpointRecord();
    assert.ok(remaining);
    assert.equal(remaining.segments.length, 1);
    assert.equal(remaining.segments[0].length, 1);
    assert.equal(remaining.segments[0][0].timestamp, makeFix(2).timestamp);
  });

  it("re-probes live-tab ownership before discarding and refuses to clear a newly active tab's checkpoint", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
    });

    render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    // Another tab resumes and begins recording while this recovery dialog is open.
    const stopOtherTab = announceLiveGpsRecording("tab-resumed-later");
    try {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
      });
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.confirmDiscard") }));
      });
      await waitFor(() =>
        assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")) === null, true),
      );
      // The live tab's checkpoint must still be intact.
      assert.ok(loadGpsTrackCheckpointRecord());
    } finally {
      stopOtherTab();
    }
  });

  it("ignores an in-flight export completion if the user dismissed the recovery dialog first", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)], [makeFix(2)]], window.localStorage, {
      recordingState: "paused",
    });
    let resolveExport!: (result: GpsTrackExportResult) => void;
    const exportTrack = () =>
      new Promise<GpsTrackExportResult>((resolve) => {
        resolveExport = resolve;
      });

    render(createElement(RecoveryHarness, { enabled: true, exportTrack }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    });
    // Dismiss while export is still pending.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.recoveryLater") }));
    });
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);

    // Late export resolution must not reopen the dialog or rewrite storage.
    await act(async () => {
      resolveExport("exported");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")), null);
    const stored = loadGpsTrackCheckpointRecord();
    assert.ok(stored);
    assert.equal(stored.segments.length, 2);
  });

  it("treats a failed showSaveFilePicker fallback download as unconfirmed and keeps the checkpoint", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
    });
    const pickerWindow = window as unknown as {
      showSaveFilePicker?: () => Promise<unknown>;
    };
    const originalPicker = pickerWindow.showSaveFilePicker;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    pickerWindow.showSaveFilePicker = async () => {
      const err = new Error("User activation is required");
      err.name = "SecurityError";
      throw err;
    };
    URL.createObjectURL = () => "blob:mock-track";
    URL.revokeObjectURL = () => {};
    try {
      const outcome = await exportGpsTrackFile([[makeFix(0), makeFix(1)]], "Track", "gpx");
      assert.equal(outcome, "downloaded");

      render(createElement(RecoveryHarness, { enabled: true }));
      await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
      });
      assert.ok(screen.getByText(i18n.t("gps.recoveryDownloadedHint")));
      assert.ok(loadGpsTrackCheckpointRecord());
    } finally {
      if (originalPicker) pickerWindow.showSaveFilePicker = originalPicker;
      else delete pickerWindow.showSaveFilePicker;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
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

  it("restores a persisted checkpoint and its logging filters into paused state, then resumes into a new segment", async () => {
    useAppStore.getState().newProject();
    const device = installDevice();
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
      source: "device",
      settings: { minDistanceM: 12, minTimeS: 4, maxAccuracyM: 25 },
    });

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    // Recovered track is adopted after confirming no other tab owns it.
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveredBanner", { count: 2 }))));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.resume") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.exportGpx") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.exportGeojson") }));
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    assert.equal(
      (screen.getByLabelText(i18n.t("gps.minDistance")) as HTMLInputElement).value,
      "12",
    );
    assert.equal((screen.getByLabelText(i18n.t("gps.minTime")) as HTMLInputElement).value, "4");
    assert.equal(
      (screen.getByLabelText(i18n.t("gps.maxAccuracy")) as HTMLInputElement).value,
      "25",
    );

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

  it("does not adopt or overwrite a checkpoint owned by another live recording tab, blocks concurrent recording, and recovers cleanly if that tab disappears", async () => {
    const device = installDevice();
    const liveSegments = [[makeFix(0), makeFix(1), makeFix(2)]];
    saveGpsTrackCheckpoint(liveSegments, window.localStorage, {
      recordingState: "recording",
      source: "device",
    });
    const stopOtherTab = announceLiveGpsRecording("sibling-live-tab");
    try {
      const view = render(
        createElement(GpsTrackingDialog, {
          open: true,
          onOpenChange: () => {},
          mapControllerRef,
        }),
      );

      await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.otherTabRecording"))));
      // Second tab stays idle ("off") instead of adopting the checkpoint as paused.
      assert.equal(screen.queryByRole("button", { name: i18n.t("gps.resume") }), null);

      // Clicking Record while the other tab is still live re-probes and blocks recording.
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(device.watches(), 0);
      assert.ok(screen.getByText(i18n.t("gps.otherTabRecording")));

      // When the live tab disappears (e.g. closed or crashed), clicking Record
      // re-probes and surfaces the unowned checkpoint for review instead of silently overwriting it.
      stopOtherTab();
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
      });
      await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveredBanner", { count: 3 }))));
      assert.ok(screen.getByRole("button", { name: i18n.t("gps.resume") }));
      assert.equal(device.watches(), 0);

      view.unmount();

      // The recovered checkpoint remains intact in storage.
      const intact = loadGpsTrackCheckpointRecord();
      assert.ok(intact);
      assert.equal(intact.segments[0].length, 3);
    } finally {
      stopOtherTab();
    }
  });

  it("broadcasts inactive on pagehide so sibling tabs clear stale live-recording state", async () => {
    const states: boolean[] = [];
    const unsubscribe = subscribeLiveGpsRecording((active) => states.push(active), "tab-observer");
    const stopAnnouncing = announceLiveGpsRecording("tab-closing");
    try {
      await waitFor(() => assert.deepEqual(states, [true]));
      window.dispatchEvent(new Event("pagehide"));
      await waitFor(() => assert.deepEqual(states, [true, false]));
    } finally {
      stopAnnouncing();
      unsubscribe();
    }
  });

  it("auto-resumes device tracking when opened via a startup resume handoff and requires confirmation to discard a recovered track", async () => {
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

    // Discarding a recovered track requires confirmation (matching GpsTrackRecoveryDialog).
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    });
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.confirmDiscard") }));
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.confirmDiscard") }));
    });
    assert.equal(loadGpsTrackCheckpointRecord(), null);
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.record") }));
  });

  it("retains omitted singleton fixes in memory and storage when saving from GpsTrackingDialog", async () => {
    useAppStore.getState().newProject();
    const checkpoint = makeCheckpoint({
      source: "device",
      segments: [[makeFix(0), makeFix(1)], [makeFix(2)]],
    });
    requestGpsTrackRecovery(checkpoint, "review");

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    await waitFor(() => assert.ok(screen.getByRole("button", { name: i18n.t("gps.saveTrack") })));
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    });

    const saved = useAppStore.getState().layers.find((layer) => layer.metadata[GPS_TRACK_FLAG]);
    assert.ok(saved);
    assert.ok(screen.getByText(i18n.t("gps.recoveryRemainingSingletons", { count: 1 })));
    const remaining = loadGpsTrackCheckpointRecord();
    assert.ok(remaining);
    assert.equal(remaining.segments.length, 1);
    assert.equal(remaining.segments[0].length, 1);
    assert.equal(remaining.segments[0][0].timestamp, makeFix(2).timestamp);
  });

  it("switches back to device source when recovering a device checkpoint after NMEA was selected", async () => {
    const device = installDevice();
    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );
    const sourceSelect = screen.getByLabelText(i18n.t("gps.source")) as HTMLSelectElement;
    fireEvent.change(sourceSelect, { target: { value: "nmea" } });
    assert.equal(sourceSelect.value, "nmea");

    act(() => {
      requestGpsTrackRecovery(
        makeCheckpoint({ source: "device", segments: [[makeFix(0), makeFix(1)]] }),
        "resume",
      );
    });

    await waitFor(() => assert.equal(sourceSelect.value, "device"));
    await waitFor(() => assert.equal(device.watches(), 1));
  });

  it("draws a paused recovered track on the map immediately in review mode", async () => {
    const sourceDataCalls: unknown[] = [];
    const sources = new Map<string, { setData: (data: unknown) => void }>();
    const layers = new Set<string>();
    const fakeMap = {
      isStyleLoaded: () => true,
      getSource: (id: string) => sources.get(id),
      addSource: (id: string) => {
        sources.set(id, {
          setData: (data: unknown) => {
            if (id === "__gps_track__") sourceDataCalls.push(data);
          },
        });
      },
      getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
      addLayer: (spec: { id: string }) => layers.add(spec.id),
      removeLayer: (id: string) => layers.delete(id),
      removeSource: (id: string) => sources.delete(id),
      on: () => {},
      off: () => {},
    };
    const mockEngineRef = {
      current: { getMap: () => fakeMap, getRenderSurface: () => null },
    } as unknown as typeof mapControllerRef;

    requestGpsTrackRecovery(
      makeCheckpoint({ source: "device", segments: [[makeFix(0), makeFix(1)]] }),
      "review",
    );

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: mockEngineRef,
      }),
    );

    await waitFor(() => assert.ok(sourceDataCalls.length > 0));
    const latest = sourceDataCalls[sourceDataCalls.length - 1] as {
      features: Array<{ geometry: { type: string; coordinates: number[][] } }>;
    };
    assert.equal(latest.features.length, 1);
    assert.equal(latest.features[0].geometry.type, "LineString");
    assert.equal(latest.features[0].geometry.coordinates.length, 2);
  });

  it("invalidates a pending Record probe when mount adoption recovers a stored track", async () => {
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

    // Click Record immediately while the mount-time ownership probe is still in flight.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
    });

    // Wait past both probes (mount probe 250ms + Record probe 350ms).
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveredBanner", { count: 2 }))));
    await new Promise((resolve) => setTimeout(resolve, 420));

    // The adopted track stays paused in review mode and is NOT wiped by the stale Record probe.
    assert.ok(screen.getByRole("button", { name: i18n.t("gps.resume") }));
    assert.equal(device.watches(), 0);
    assert.equal(loadGpsTrackCheckpointRecord()?.segments[0].length, 2);
  });

  it("recreates the neutral overlay when the map engine swaps while a recovered track is paused", async () => {
    const container1 = document.createElement("div");
    const container2 = document.createElement("div");
    const makeNeutralEngine = (container: HTMLDivElement) => ({
      getMap: () => null,
      onCameraMove: () => () => {},
      getRenderSurface: () => ({
        getContainer: () => container,
        getCanvas: () => container,
        project: ([lng, lat]: [number, number]) => ({ x: lng * 10, y: lat * 10 }),
        getBearing: () => 0,
        onViewChange: () => () => {},
      }),
    });

    const engineRef = {
      current: makeNeutralEngine(container1),
    } as unknown as typeof mapControllerRef;

    requestGpsTrackRecovery(
      makeCheckpoint({ source: "device", segments: [[makeFix(0), makeFix(1)]] }),
      "review",
    );

    const view = render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: engineRef,
        mapReadyGeneration: 0,
      }),
    );

    await waitFor(() => assert.equal(container1.querySelectorAll("[data-gps-overlay]").length, 1));

    // Swap to a new renderer engine while the recovered track remains paused.
    (engineRef as { current: unknown }).current = makeNeutralEngine(container2);
    view.rerender(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef: engineRef,
        mapReadyGeneration: 1,
      }),
    );

    await waitFor(() => assert.equal(container2.querySelectorAll("[data-gps-overlay]").length, 1));
    assert.equal(container1.querySelectorAll("[data-gps-overlay]").length, 0);
  });

  it("resets the clear guard and refreshes savedAt when adopting a checkpoint after an earlier clear", async () => {
    const device = installDevice();
    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    // Record and discard once so useGpsBackgroundRecording sets checkpointClearedRef = true.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
    });
    act(() => device.fix(0));
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
    });
    assert.equal(loadGpsTrackCheckpointRecord(), null);

    // Now adopt an older stored checkpoint; adoption must clear the guard and refresh savedAt.
    const oldSavedAt = Date.now() - 60_000;
    saveGpsTrackCheckpoint(
      [[makeFix(0), makeFix(1)]],
      window.localStorage,
      { recordingState: "paused", source: "device" },
      oldSavedAt,
    );
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
    });
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveredBanner", { count: 2 }))));
    const refreshed = loadGpsTrackCheckpointRecord();
    assert.ok(refreshed);
    assert.ok(refreshed.savedAt > oldSavedAt);
  });

  it("switches to NMEA source, preserves receiverLabel across disconnect, and restores checkpoint settings", async () => {
    const checkpoint = makeCheckpoint({
      source: "nmea",
      receiverLabel: "Bad Elf Flex",
      settings: { minDistanceM: 8, minTimeS: 3, maxAccuracyM: 15 },
      segments: [[makeFix(0), makeFix(1)]],
    });
    requestGpsTrackRecovery(checkpoint, "resume");

    const view = render(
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
    assert.equal((screen.getByLabelText(i18n.t("gps.minDistance")) as HTMLInputElement).value, "8");
    const resumeBtn = screen.getByRole("button", {
      name: i18n.t("gps.resume"),
    }) as HTMLButtonElement;
    assert.equal(resumeBtn.disabled, true);

    // Unmounting while disconnected must preserve the saved receiverLabel instead of clearing it to null.
    view.unmount();
    const persisted = loadGpsTrackCheckpointRecord();
    assert.ok(persisted);
    assert.equal(persisted.receiverLabel, "Bad Elf Flex");
    assert.deepEqual(persisted.settings, { minDistanceM: 8, minTimeS: 3, maxAccuracyM: 15 });
  });

  it("retries startup recovery automatically after a stale foreign owner lease expires", async () => {
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "recording",
      source: "device",
    });
    // Simulate a crashed tab whose lease expires in ~80 ms.
    claimGpsRecordingOwnership(
      window.localStorage,
      "crashed-tab",
      Date.now() - (GPS_OWNER_LEASE_TTL_MS - 80),
    );

    render(createElement(RecoveryHarness, { enabled: true }));
    // Initially suppressed while the foreign lease is still fresh.
    assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")) === null, true);

    // Once the lease expires, startup recovery retries and opens automatically.
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));
  });

  it("does not add duplicate layers when retrying Save as layer after a storage removal failure", async () => {
    useAppStore.getState().newProject();
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "paused",
      source: "device",
    });

    render(createElement(RecoveryHarness, { enabled: true }));
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryTitle"))));

    const backing = window.localStorage;
    const ownDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => backing.getItem(key),
        setItem: (key: string, value: string) => backing.setItem(key, value),
        removeItem: () => {
          throw new Error("storage locked");
        },
        clear: () => backing.clear(),
        key: (index: number) => backing.key(index),
        get length() {
          return backing.length;
        },
      },
    });
    try {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
      });
      await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.recoveryStorageUpdateFailed"))));
      assert.equal(
        useAppStore.getState().layers.filter((l) => l.metadata[GPS_TRACK_FLAG]).length,
        1,
      );
    } finally {
      if (ownDesc) {
        Object.defineProperty(window, "localStorage", ownDesc);
      } else {
        delete (window as unknown as { localStorage?: Storage }).localStorage;
      }
    }

    // Retrying Save as layer reconciles storage without creating a second layer.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.saveTrack") }));
    });
    await waitFor(() =>
      assert.equal(screen.queryByText(i18n.t("gps.recoveryTitle")) === null, true),
    );
    assert.equal(useAppStore.getState().layers.filter((l) => l.metadata[GPS_TRACK_FLAG]).length, 1);
    assert.equal(loadGpsTrackCheckpointRecord(), null);
  });

  it("invalidates a pending Record probe if the user switches from device GPS to disconnected NMEA", async () => {
    const device = installDevice();
    // Seed a foreign lease that is fresh when Record is clicked (so the 350 ms probe starts)
    // and expires before the probe resolves.
    claimGpsRecordingOwnership(
      window.localStorage,
      "stale-tab",
      Date.now() - (GPS_OWNER_LEASE_TTL_MS - 200),
    );

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
    });
    const sourceSelect = screen.getByLabelText(i18n.t("gps.source")) as HTMLSelectElement;
    act(() => {
      fireEvent.change(sourceSelect, { target: { value: "nmea" } });
    });

    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(device.watches(), 0);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.pause") }) === null, true);
  });

  it("blocks Record and adoption when a fresh foreign lease exists even without BroadcastChannel", async () => {
    const device = installDevice();
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], window.localStorage, {
      recordingState: "recording",
      source: "device",
    });
    claimGpsRecordingOwnership(window.localStorage, "foreign-no-bc-tab", Date.now());

    render(
      createElement(GpsTrackingDialog, {
        open: true,
        onOpenChange: () => {},
        mapControllerRef,
      }),
    );

    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.otherTabRecording"))));
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.record") }));
    });
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(device.watches(), 0);
    assert.equal(screen.queryByRole("button", { name: i18n.t("gps.resume") }) === null, true);
    assert.ok(screen.getByText(i18n.t("gps.otherTabRecording")));
  });

  it("surfaces storage removal failure on in-dialog discard and keeps the track in memory", async () => {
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
    assert.ok(loadGpsTrackCheckpointRecord());

    const backing = window.localStorage;
    const ownDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => backing.getItem(key),
        setItem: (key: string, value: string) => backing.setItem(key, value),
        removeItem: () => {
          throw new Error("storage locked");
        },
        clear: () => backing.clear(),
        key: (index: number) => backing.key(index),
        get length() {
          return backing.length;
        },
      },
    });
    try {
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.discard") }));
      });
      assert.ok(screen.getByText(i18n.t("gps.recoveryStorageUpdateFailed")));
      // Track remains active/in-memory so the user can retry instead of losing fixes.
      assert.ok(screen.getByRole("button", { name: i18n.t("gps.discard") }));
      assert.ok(loadGpsTrackCheckpointRecord());
    } finally {
      if (ownDesc) {
        Object.defineProperty(window, "localStorage", ownDesc);
      } else {
        delete (window as unknown as { localStorage?: Storage }).localStorage;
      }
    }
  });
});
