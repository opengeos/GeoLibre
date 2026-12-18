import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { FeatureCollection, MultiLineString } from "geojson";
import {
  formatTrackName,
  GPS_TRACK_FLAG,
  trackSegmentCount,
  type GpsFix,
} from "../apps/geolibre-desktop/src/lib/gps-tracking";
import {
  clearGpsTrackCheckpoint,
  createThrottledCheckpointSaver,
  GPS_CHECKPOINT_MAX_AGE_MS,
  GPS_TRACK_CHECKPOINT_KEY,
  loadGpsTrackCheckpoint,
  loadGpsTrackCheckpointRecord,
  saveGpsTrackCheckpoint,
  type GpsTrackCheckpoint,
  type StorageLike,
} from "../apps/geolibre-desktop/src/lib/gps-wake-lock";
import {
  announceLiveGpsRecording,
  checkpointMatchesStored,
  claimGpsRecordingOwnership,
  clearPendingGpsTrackRecovery,
  exportGpsTrackFile,
  GPS_LIVE_RECORDING_CHANNEL,
  GPS_OWNER_LEASE_TTL_MS,
  GPS_TRACK_OWNER_KEY,
  hasOtherLiveGpsRecordingTab,
  onGpsTrackRecoveryRequest,
  readOtherGpsRecordingOwner,
  reconcileCheckpointAfterOutput,
  releaseGpsRecordingOwnership,
  requestGpsTrackRecovery,
  saveGpsTrackLayer,
  singletonSegments,
  subscribeLiveGpsRecording,
  summarizeGpsCheckpoint,
  takePendingGpsTrackRecovery,
} from "../apps/geolibre-desktop/src/lib/gps-track-recovery";
import { computeCheckpointSignature } from "../apps/geolibre-desktop/src/hooks/useGpsBackgroundRecording";

function makeMemoryStorage(options?: {
  failSetItem?: boolean;
  failRemoveItem?: boolean;
}): StorageLike {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      if (options?.failSetItem) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      store.set(key, value);
    },
    removeItem: (key) => {
      if (options?.failRemoveItem) {
        throw new Error("Storage removal denied");
      }
      store.delete(key);
    },
  };
}

function makeFix(index: number, overrides: Partial<GpsFix> = {}): GpsFix {
  return {
    lng: -83.92 + index * 0.001,
    lat: 35.96 + index * 0.0005,
    accuracy: 3.4,
    satellites: 12,
    altitude: 270.5 + index,
    heading: 145,
    speed: 1.8,
    timestamp: 1_750_000_000_000 + index * 10_000,
    ...overrides,
  };
}

afterEach(() => {
  clearPendingGpsTrackRecovery();
});

describe("gps-tracking naming and segment helpers", () => {
  it("counts only non-empty segments", () => {
    assert.equal(trackSegmentCount([[]]), 0);
    assert.equal(trackSegmentCount([[makeFix(0)], [], [makeFix(1), makeFix(2)]]), 2);
  });

  it("formats a filename-safe track name from the first fix timestamp", () => {
    const stamp = new Date(2025, 5, 14, 9, 5, 0).getTime();
    const name = formatTrackName([[makeFix(0, { timestamp: stamp })]], "GPS track");
    assert.equal(name, "GPS track 2025-06-14 0905");
  });

  it("falls back to fallbackNow when no fixes are present", () => {
    const fallback = new Date(2025, 11, 3, 18, 42, 0).getTime();
    const name = formatTrackName([[]], "GPS track", fallback);
    assert.equal(name, "GPS track 2025-12-03 1842");
  });
});

describe("gps track checkpoint persistence (v2 + legacy v1)", () => {
  it("persists and restores multi-segment fixes and full recording metadata", () => {
    const storage = makeMemoryStorage();
    const segments = [
      [makeFix(0), makeFix(1)],
      [makeFix(2, { altitude: null, heading: null, speed: null, satellites: null }), makeFix(3)],
    ];
    const now = 1_750_001_000_000;
    const saved = saveGpsTrackCheckpoint(
      segments,
      storage,
      {
        recordingState: "paused",
        startedAt: 1_750_000_000_000,
        source: "nmea",
        receiverLabel: "Trimble R2",
        settings: { minDistanceM: 5, minTimeS: 2, maxAccuracyM: 15 },
      },
      now,
    );
    assert.equal(saved, true);

    const record = loadGpsTrackCheckpointRecord(storage, now + 60_000);
    assert.ok(record);
    assert.equal(record.version, 2);
    assert.equal(record.savedAt, now);
    assert.equal(record.recordingState, "paused");
    assert.equal(record.startedAt, 1_750_000_000_000);
    assert.equal(record.source, "nmea");
    assert.equal(record.receiverLabel, "Trimble R2");
    assert.deepEqual(record.settings, { minDistanceM: 5, minTimeS: 2, maxAccuracyM: 15 });
    assert.deepEqual(record.segments, segments);
    assert.deepEqual(loadGpsTrackCheckpoint(storage, now + 60_000), segments);
  });

  it("loads legacy v1 checkpoints cleanly with default metadata", () => {
    const storage = makeMemoryStorage();
    const seg = [makeFix(0), makeFix(1)];
    const savedAt = 1_750_000_500_000;
    storage.setItem(
      GPS_TRACK_CHECKPOINT_KEY,
      JSON.stringify({ version: 1, savedAt, segments: [seg] }),
    );
    const record = loadGpsTrackCheckpointRecord(storage, savedAt + 5_000);
    assert.ok(record);
    assert.equal(record.version, 1);
    assert.equal(record.recordingState, "paused");
    assert.equal(record.source, "device");
    assert.equal(record.receiverLabel, null);
    assert.equal(record.startedAt, seg[0].timestamp);
    assert.deepEqual(record.segments, [seg]);
  });

  it("prunes stale checkpoints past GPS_CHECKPOINT_MAX_AGE_MS and undated payloads", () => {
    const storage = makeMemoryStorage();
    const savedAt = 1_750_000_000_000;
    saveGpsTrackCheckpoint([[makeFix(0), makeFix(1)]], storage, undefined, savedAt);
    const expired = loadGpsTrackCheckpointRecord(storage, savedAt + GPS_CHECKPOINT_MAX_AGE_MS + 1);
    assert.equal(expired, null);
    assert.equal(storage.getItem(GPS_TRACK_CHECKPOINT_KEY), null);

    // Missing or non-numeric savedAt is treated as expired (0) and pruned.
    storage.setItem(
      GPS_TRACK_CHECKPOINT_KEY,
      JSON.stringify({ version: 2, segments: [[makeFix(0), makeFix(1)]] }),
    );
    assert.equal(loadGpsTrackCheckpointRecord(storage, savedAt), null);
    assert.equal(storage.getItem(GPS_TRACK_CHECKPOINT_KEY), null);
  });

  it("clears storage when saving empty segments and handles quota errors cleanly", () => {
    const storage = makeMemoryStorage();
    saveGpsTrackCheckpoint([[makeFix(0)]], storage);
    assert.ok(storage.getItem(GPS_TRACK_CHECKPOINT_KEY));
    assert.equal(saveGpsTrackCheckpoint([[], []], storage), true);
    assert.equal(storage.getItem(GPS_TRACK_CHECKPOINT_KEY), null);

    const quotaStorage = makeMemoryStorage({ failSetItem: true });
    assert.equal(saveGpsTrackCheckpoint([[makeFix(0)]], quotaStorage), false);
    assert.equal(saveGpsTrackCheckpoint([[makeFix(0)]], null), false);
  });

  it("rejects out-of-range coordinates, invalid timestamps, negative accuracy, and normalizes invalid optional fields", () => {
    const storage = makeMemoryStorage();
    const savedAt = 1_750_000_000_000;
    storage.setItem(
      GPS_TRACK_CHECKPOINT_KEY,
      JSON.stringify({
        version: 2,
        savedAt,
        recordingState: "recording",
        segments: [
          [
            { ...makeFix(0), accuracy: -5 },
            { ...makeFix(0), lat: 91 },
            { ...makeFix(0), lat: -90.1 },
            { ...makeFix(0), lng: 181 },
            { ...makeFix(0), lng: -180.5 },
            { ...makeFix(0), timestamp: -10 },
            { ...makeFix(0), timestamp: 1e20 },
            { ...makeFix(1), lat: -90, lng: 180, satellites: -3, heading: "bad", speed: null },
          ],
        ],
      }),
    );
    const record = loadGpsTrackCheckpointRecord(storage, savedAt + 1_000);
    assert.ok(record);
    assert.equal(record.segments.length, 1);
    assert.equal(record.segments[0].length, 1);
    assert.equal(record.segments[0][0].lat, -90);
    assert.equal(record.segments[0][0].lng, 180);
    assert.equal(record.segments[0][0].satellites, null);
    assert.equal(record.segments[0][0].heading, null);
    assert.equal(record.recordingState, "recording");
  });

  it("forwards metadata through throttled leading, trailing, and flush saves", async () => {
    const storage = makeMemoryStorage();
    let clock = 1_000;
    const results: boolean[] = [];
    const saver = createThrottledCheckpointSaver({
      intervalMs: 25,
      storage,
      now: () => clock,
      onSaveResult: (ok) => results.push(ok),
    });

    const first = saver.schedule([[makeFix(0)]], { recordingState: "recording", source: "device" });
    assert.equal(first, true);
    assert.equal(loadGpsTrackCheckpointRecord(storage)?.recordingState, "recording");

    // Throttled write queues a trailing save with updated metadata.
    clock = 1_005;
    const second = saver.schedule([[makeFix(0), makeFix(1)]], {
      recordingState: "paused",
      source: "nmea",
      receiverLabel: "Bad Elf",
    });
    assert.equal(second, null);

    await new Promise((resolve) => setTimeout(resolve, 45));
    const afterTrailing = loadGpsTrackCheckpointRecord(storage);
    assert.ok(afterTrailing);
    assert.equal(afterTrailing.segments[0].length, 2);
    assert.equal(afterTrailing.recordingState, "paused");
    assert.equal(afterTrailing.source, "nmea");
    assert.equal(afterTrailing.receiverLabel, "Bad Elf");
    assert.deepEqual(results, [true, true]);

    // reset() cancels a pending trailing write.
    clock = 1_010;
    assert.equal(saver.schedule([[makeFix(0), makeFix(1), makeFix(2)]]), null);
    saver.reset();
    clearGpsTrackCheckpoint(storage);
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.equal(loadGpsTrackCheckpointRecord(storage), null);
  });
});

describe("gps-track-recovery utilities", () => {
  it("summarizes multi-segment and single-point checkpoints accurately", () => {
    const multi: GpsTrackCheckpoint = {
      version: 2,
      savedAt: 1_750_000_050_000,
      startedAt: 1_750_000_000_000,
      recordingState: "recording",
      source: "nmea",
      receiverLabel: "Emlid Reach",
      segments: [
        [makeFix(0), makeFix(1)],
        [makeFix(2), makeFix(3)],
      ],
    };
    const multiSummary = summarizeGpsCheckpoint(multi);
    assert.equal(multiSummary.pointCount, 4);
    assert.equal(multiSummary.segmentCount, 2);
    assert.equal(multiSummary.drawableSegmentCount, 2);
    assert.equal(multiSummary.canSaveOrExport, true);
    assert.equal(multiSummary.durationS, 30);
    assert.ok(multiSummary.distanceM > 100);
    assert.equal(multiSummary.receiverLabel, "Emlid Reach");

    const single: GpsTrackCheckpoint = {
      ...multi,
      segments: [[makeFix(0)]],
    };
    const singleSummary = summarizeGpsCheckpoint(single);
    assert.equal(singleSummary.pointCount, 1);
    assert.equal(singleSummary.segmentCount, 1);
    assert.equal(singleSummary.drawableSegmentCount, 0);
    assert.equal(singleSummary.canSaveOrExport, false);
  });

  it("saves a track layer with GPS_TRACK_FLAG and refuses tracks without a drawable segment", () => {
    const layers: Array<{
      id: string;
      name: string;
      geojson: FeatureCollection;
      metadata?: Record<string, unknown>;
    }> = [];
    const store = {
      addGeoJsonLayer(name: string, geojson: FeatureCollection) {
        const id = `layer-${layers.length + 1}`;
        layers.push({ id, name, geojson });
        return id;
      },
      updateLayer(id: string, patch: { metadata: Record<string, unknown> }) {
        const target = layers.find((l) => l.id === id);
        if (target) target.metadata = patch.metadata;
      },
    };

    assert.equal(saveGpsTrackLayer([[makeFix(0)]], "Too short", store), null);
    assert.equal(layers.length, 0);

    const id = saveGpsTrackLayer(
      [
        [makeFix(0), makeFix(1)],
        [makeFix(2), makeFix(3)],
      ],
      "Field survey",
      store,
    );
    assert.equal(id, "layer-1");
    assert.equal(layers[0].metadata?.[GPS_TRACK_FLAG], true);
    const geom = layers[0].geojson.features[0].geometry as MultiLineString;
    assert.equal(geom.type, "MultiLineString");
    assert.equal(geom.coordinates.length, 2);
  });

  it("exports GPX and GeoJSON and reports cancelled and failed outcomes", async () => {
    const segments = [
      [makeFix(0), makeFix(1)],
      [makeFix(2), makeFix(3)],
    ];
    let writtenContent = "";
    let writtenName = "";
    const gpxResult = await exportGpsTrackFile(
      segments,
      "GPS track 2025-06-14",
      "gpx",
      async (content, opts) => {
        writtenContent = content;
        writtenName = opts.defaultName;
        return { path: "/tmp/track.gpx", confirmed: true };
      },
    );
    assert.equal(gpxResult, "exported");
    assert.equal(writtenName, "GPS track 2025-06-14.gpx");
    assert.ok(writtenContent.includes('<gpx version="1.1"'));
    assert.equal(writtenContent.split("<trkseg>").length, 3);

    const geojsonResult = await exportGpsTrackFile(
      segments,
      "GPS track 2025-06-14",
      "geojson",
      async (content, opts) => {
        writtenContent = content;
        writtenName = opts.defaultName;
        return { path: "/tmp/track.geojson", confirmed: true };
      },
    );
    assert.equal(geojsonResult, "exported");
    assert.equal(writtenName, "GPS track 2025-06-14.geojson");
    const parsed = JSON.parse(writtenContent) as FeatureCollection;
    assert.equal(parsed.features[0].geometry.type, "MultiLineString");

    const cancelled = await exportGpsTrackFile(segments, "Track", "gpx", async () => ({
      path: null,
      confirmed: false,
    }));
    assert.equal(cancelled, "cancelled");

    const downloaded = await exportGpsTrackFile(segments, "Track", "gpx", async () => ({
      path: "track.gpx",
      confirmed: false,
    }));
    assert.equal(downloaded, "downloaded");

    const failed = await exportGpsTrackFile(segments, "Track", "gpx", async () => {
      throw new Error("disk full");
    });
    assert.equal(failed, "failed");
  });

  it("reconciles storage after save/export, preserving singletons and surfacing storage failures", () => {
    const storage = makeMemoryStorage();
    const base: GpsTrackCheckpoint = {
      version: 2,
      savedAt: 1_750_000_050_000,
      startedAt: 1_750_000_000_000,
      recordingState: "recording",
      source: "nmea",
      receiverLabel: "Trimble R2",
      settings: { minDistanceM: 10, minTimeS: 2, maxAccuracyM: 5 },
      segments: [[makeFix(0), makeFix(1)], [makeFix(2)]],
    };
    assert.equal(singletonSegments(base.segments).length, 1);
    saveGpsTrackCheckpoint(base.segments, storage, {
      recordingState: base.recordingState,
      startedAt: base.startedAt,
      source: base.source,
      receiverLabel: base.receiverLabel,
      settings: base.settings,
    });

    const narrowed = reconcileCheckpointAfterOutput(base, storage, 1_750_000_060_000);
    assert.equal(narrowed.status, "narrowed");
    if (narrowed.status !== "narrowed") throw new Error("Expected narrowed");
    assert.equal(narrowed.checkpoint.segments.length, 1);
    assert.equal(narrowed.checkpoint.segments[0].length, 1);
    assert.equal(narrowed.checkpoint.receiverLabel, "Trimble R2");
    assert.deepEqual(narrowed.checkpoint.settings, base.settings);
    const persisted = loadGpsTrackCheckpointRecord(storage, 1_750_000_065_000);
    assert.ok(persisted);
    assert.equal(persisted.segments.length, 1);
    assert.equal(persisted.segments[0][0].timestamp, makeFix(2).timestamp);

    // When writing the narrowed checkpoint fails, retain the original checkpoint identity.
    const failingWriteStorage = makeMemoryStorage({ failSetItem: true });
    const failedNarrow = reconcileCheckpointAfterOutput(
      base,
      failingWriteStorage,
      1_750_000_068_000,
    );
    assert.equal(failedNarrow.status, "failed");
    if (failedNarrow.status !== "failed") throw new Error("Expected failed");
    assert.equal(failedNarrow.checkpoint, base);

    // When no singleton segments exist, storage is cleared completely.
    const clean: GpsTrackCheckpoint = { ...base, segments: [[makeFix(0), makeFix(1)]] };
    assert.deepEqual(reconcileCheckpointAfterOutput(clean, storage, 1_750_000_070_000), {
      status: "cleared",
    });
    assert.equal(storage.getItem(GPS_TRACK_CHECKPOINT_KEY), null);

    // When removal fails, report failed and retain the original checkpoint.
    const failingRemoveStorage = makeMemoryStorage({ failRemoveItem: true });
    const failedClear = reconcileCheckpointAfterOutput(
      clean,
      failingRemoveStorage,
      1_750_000_072_000,
    );
    assert.equal(failedClear.status, "failed");
    if (failedClear.status !== "failed") throw new Error("Expected failed");
    assert.equal(failedClear.checkpoint, clean);
  });

  it("claims, reads, expires, and releases storage-backed recording ownership cleanly", () => {
    const storage = makeMemoryStorage();
    const now = 1_750_000_000_000;
    assert.equal(claimGpsRecordingOwnership(storage, "tab-1", now), true);
    assert.equal(readOtherGpsRecordingOwner(storage, "tab-1", now + 1_000), null);
    assert.equal(readOtherGpsRecordingOwner(storage, "tab-2", now + 1_000)?.tabId, "tab-1");
    // A second tab cannot overwrite a fresh foreign lease, while the owner can refresh it.
    assert.equal(claimGpsRecordingOwnership(storage, "tab-2", now + 1_000), false);
    assert.equal(readOtherGpsRecordingOwner(storage, "tab-2", now + 1_000)?.tabId, "tab-1");
    assert.equal(claimGpsRecordingOwnership(storage, "tab-1", now + 2_000), true);
    // Once the foreign lease expires, another tab can reclaim ownership.
    assert.equal(
      readOtherGpsRecordingOwner(storage, "tab-2", now + 2_000 + GPS_OWNER_LEASE_TTL_MS + 1),
      null,
    );
    assert.equal(
      claimGpsRecordingOwnership(storage, "tab-2", now + 2_000 + GPS_OWNER_LEASE_TTL_MS + 1),
      true,
    );
    // Re-claim for tab-1 after expiry to verify release checks tab identity.
    const t2 = now + 2_000 + GPS_OWNER_LEASE_TTL_MS * 2 + 2;
    assert.equal(claimGpsRecordingOwnership(storage, "tab-1", t2), true);
    // Another tab cannot release tab-1's claim.
    releaseGpsRecordingOwnership(storage, "tab-2");
    assert.ok(storage.getItem(GPS_TRACK_OWNER_KEY));
    releaseGpsRecordingOwnership(storage, "tab-1");
    assert.equal(storage.getItem(GPS_TRACK_OWNER_KEY), null);
  });

  it("computes stable checkpoint signatures that change only when track or metadata change", () => {
    const segA = [[makeFix(0), makeFix(1)]];
    const metaA = {
      recordingState: "recording" as const,
      startedAt: 1_750_000_000_000,
      source: "device" as const,
      receiverLabel: null,
      settings: { minDistanceM: 5, minTimeS: 0, maxAccuracyM: 10 },
    };
    const sig1 = computeCheckpointSignature(segA, metaA);
    const sig2 = computeCheckpointSignature([...segA, []], { ...metaA });
    assert.equal(sig1, sig2);
    assert.notEqual(sig1, computeCheckpointSignature(segA, { ...metaA, recordingState: "paused" }));
    assert.notEqual(
      sig1,
      computeCheckpointSignature([[makeFix(0), makeFix(1), makeFix(2)]], metaA),
    );
  });

  it("delivers one-shot recovery handoffs and isolates listener errors", () => {
    const checkpoint: GpsTrackCheckpoint = {
      version: 2,
      savedAt: 1_750_000_050_000,
      startedAt: 1_750_000_000_000,
      recordingState: "recording",
      source: "device",
      receiverLabel: null,
      segments: [[makeFix(0), makeFix(1)]],
    };
    let notified = 0;
    const unsubBad = onGpsTrackRecoveryRequest(() => {
      throw new Error("listener boom");
    });
    const unsubGood = onGpsTrackRecoveryRequest(() => {
      notified += 1;
    });

    requestGpsTrackRecovery(checkpoint, "resume");
    assert.equal(notified, 1);

    const taken = takePendingGpsTrackRecovery();
    assert.ok(taken);
    assert.equal(taken.action, "resume");
    assert.deepEqual(taken.checkpoint.segments, checkpoint.segments);
    assert.equal(takePendingGpsTrackRecovery(), null);

    unsubBad();
    unsubGood();
  });

  it("detects another live recording tab over BroadcastChannel while ignoring itself", async () => {
    const stopSelf = announceLiveGpsRecording("tab-a");
    try {
      assert.equal(await hasOtherLiveGpsRecordingTab(30, "tab-a"), false);
      assert.equal(await hasOtherLiveGpsRecordingTab(80, "tab-b"), true);
    } finally {
      stopSelf();
    }
    assert.equal(await hasOtherLiveGpsRecordingTab(30, "tab-b"), false);
  });

  it("broadcasts active and inactive live recording transitions to subscribed tabs", async () => {
    const states: boolean[] = [];
    const unsubscribe = subscribeLiveGpsRecording((active) => states.push(active), "tab-observer");
    try {
      const stopRecorder = announceLiveGpsRecording("tab-recorder");
      await new Promise((resolve) => setTimeout(resolve, 25));
      stopRecorder();
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      unsubscribe();
    }
    assert.deepEqual(states, [true, false]);
  });

  it("expires silent peers in subscribeLiveGpsRecording after peerTtlMs when a tab crashes", async () => {
    const states: boolean[] = [];
    let clock = 1_000_000;
    const unsubscribe = subscribeLiveGpsRecording((active) => states.push(active), "tab-observer", {
      peerTtlMs: 50,
      pruneIntervalMs: 15,
      now: () => clock,
    });
    const crashedTab = new BroadcastChannel(GPS_LIVE_RECORDING_CHANNEL);
    try {
      crashedTab.postMessage({ type: "active", tabId: "tab-crashed" });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(states, [true]);

      // Simulate the peer tab dying silently (no `inactive` message and no ping reply).
      crashedTab.close();
      clock += 100;
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(states, [true, false]);
    } finally {
      try {
        crashedTab.close();
      } catch {
        // Already closed above.
      }
      unsubscribe();
    }
  });

  it("checks whether a checkpoint still matches the stored record", () => {
    const storage = makeMemoryStorage();
    const now = Date.now();
    saveGpsTrackCheckpoint(
      [[makeFix(0), makeFix(1)]],
      storage,
      { recordingState: "paused", startedAt: 1_750_000_000_000 },
      now,
    );
    const loaded = loadGpsTrackCheckpointRecord(storage, now + 1_000);
    assert.ok(loaded);
    assert.equal(checkpointMatchesStored(loaded, storage), true);

    // Updating storage (as another tab resuming would) invalidates the earlier snapshot.
    saveGpsTrackCheckpoint(
      [[makeFix(0), makeFix(1), makeFix(2)]],
      storage,
      { recordingState: "recording", startedAt: 1_750_000_000_000 },
      now + 5_000,
    );
    assert.equal(checkpointMatchesStored(loaded, storage), false);
  });
});
