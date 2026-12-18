import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmptyProject, DEFAULT_PROJECT_NAME, serializeProject } from "@geolibre/core";
import type { ProjectHistorySnapshot } from "../apps/geolibre-desktop/src/lib/project-history-store";
import type { ProjectSessionEntry } from "../apps/geolibre-desktop/src/lib/project-history-session";
import {
  isCrashRecoverySuppressed,
  resolveDesktopProjectRecovery,
  resolveWebProjectRecovery,
  validateProjectSnapshot,
} from "../apps/geolibre-desktop/src/lib/project-recovery";

function makeSnapshot(
  id: string,
  createdAt: string,
  over: Partial<ProjectHistorySnapshot> = {},
): ProjectHistorySnapshot {
  const name = over.name ?? "Watershed study";
  const project = createEmptyProject(name);
  const content = over.content ?? serializeProject(project);
  return {
    id,
    createdAt,
    content,
    size: content.length,
    name,
    layerCount: project.layers.length,
    basemap: project.basemapStyleUrl,
    camera: project.mapView,
    projectKey: "path:/projects/watershed.geolibre.json",
    ...over,
  };
}

function makeDesktopSession(over: Partial<ProjectSessionEntry> = {}): ProjectSessionEntry {
  return {
    state: "open",
    at: "2026-01-02T10:05:00.000Z",
    runtime: "desktop",
    windowLabel: "main",
    projectKey: "path:/projects/watershed.geolibre.json",
    projectName: "Watershed study",
    projectPath: "/projects/watershed.geolibre.json",
    isDirty: true,
    dirtySince: "2026-01-02T10:00:00.000Z",
    lastSnapshotId: null,
    autosavePaused: false,
    autosaveUnavailable: false,
    autosaveFailed: false,
    lastExplicitSaveAt: null,
    ...over,
  };
}

describe("isCrashRecoverySuppressed", () => {
  it("suppresses recovery in embedded, viewer, and map-only modes", () => {
    assert.equal(isCrashRecoverySuppressed({}), false);
    assert.equal(
      isCrashRecoverySuppressed({ embedded: false, viewer: false, mapOnly: false }),
      false,
    );
    assert.equal(isCrashRecoverySuppressed({ embedded: true }), true);
    assert.equal(isCrashRecoverySuppressed({ viewer: true }), true);
    assert.equal(isCrashRecoverySuppressed({ mapOnly: true }), true);
  });
});

describe("validateProjectSnapshot", () => {
  it("accepts a serialized GeoLibre project and rejects malformed or empty content", () => {
    assert.equal(validateProjectSnapshot(makeSnapshot("ok", "2026-01-02T10:01:00.000Z")), true);
    assert.equal(
      validateProjectSnapshot(makeSnapshot("empty", "2026-01-02T10:01:00.000Z", { content: "" })),
      false,
    );
    assert.equal(
      validateProjectSnapshot(
        makeSnapshot("bad-json", "2026-01-02T10:01:00.000Z", { content: "{broken" }),
      ),
      false,
    );
    assert.equal(
      validateProjectSnapshot(
        makeSnapshot("bad-schema", "2026-01-02T10:01:00.000Z", { content: JSON.stringify({}) }),
      ),
      false,
    );
  });
});

describe("resolveDesktopProjectRecovery", () => {
  it("returns null when no crashed desktop session had unsaved edits", () => {
    const snap = makeSnapshot("s1", "2026-01-02T10:01:00.000Z");
    assert.equal(
      resolveDesktopProjectRecovery({
        crashedSessions: [],
        snapshots: [snap],
        lastExplicitSavesByProject: {},
      }),
      null,
    );
    assert.equal(
      resolveDesktopProjectRecovery({
        crashedSessions: [makeDesktopSession({ isDirty: false, dirtySince: null })],
        snapshots: [snap],
        lastExplicitSavesByProject: {},
      }),
      null,
    );
  });

  it("offers the newest valid snapshot newer than the last explicit save", () => {
    const older = makeSnapshot("s1", "2026-01-02T10:01:00.000Z");
    const newer = makeSnapshot("s2", "2026-01-02T10:04:00.000Z");
    const otherProject = makeSnapshot("s3", "2026-01-02T10:06:00.000Z", {
      projectKey: "path:/projects/other.geolibre.json",
      name: "Other",
    });

    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [makeDesktopSession({ lastExplicitSaveAt: "2026-01-02T09:55:00.000Z" })],
      snapshots: [otherProject, older, newer],
      lastExplicitSavesByProject: {
        "path:/projects/watershed.geolibre.json": "2026-01-02T09:50:00.000Z",
      },
    });

    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "s2");
      assert.equal(resolved.unreadableNewerSnapshotAt, undefined);
      assert.equal(resolved.autosavePausedAfterSnapshot, undefined);
    }
  });

  it("skips snapshots not newer than the per-project explicit save timestamp", () => {
    const preSave = makeSnapshot("s1", "2026-01-02T10:01:00.000Z");
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [makeDesktopSession({ dirtySince: "2026-01-02T10:00:00.000Z" })],
      snapshots: [preSave],
      lastExplicitSavesByProject: {
        "path:/projects/watershed.geolibre.json": "2026-01-02T10:02:00.000Z",
      },
    });

    assert.deepEqual(resolved, {
      kind: "unavailable",
      reason: "no-snapshot",
      projectName: "Watershed study",
    });
  });

  it("recovers an unsaved default-named desktop project when dirty edits were autosaved", () => {
    const untitledKey = `unsaved:${DEFAULT_PROJECT_NAME}`;
    const snap = makeSnapshot("s1", "2026-01-02T10:02:00.000Z", {
      name: DEFAULT_PROJECT_NAME,
      projectKey: untitledKey,
    });
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [
        makeDesktopSession({
          projectKey: untitledKey,
          projectName: DEFAULT_PROJECT_NAME,
          projectPath: null,
        }),
      ],
      snapshots: [snap],
      lastExplicitSavesByProject: {},
    });

    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "s1");
    }
  });

  it("recovers a duplicate snapshot matched via lastSnapshotId even if created before dirtySince", () => {
    const reused = makeSnapshot("s-prev", "2026-01-01T15:00:00.000Z");
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [
        makeDesktopSession({
          dirtySince: "2026-01-02T10:00:00.000Z",
          lastSnapshotId: "s-prev",
          lastExplicitSaveAt: "2026-01-01T09:00:00.000Z",
        }),
      ],
      snapshots: [reused],
      lastExplicitSavesByProject: {},
    });

    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "s-prev");
    }
  });

  it("ignores older discarded snapshots when a dirty session crashed before autosave ran", () => {
    const oldDiscarded = makeSnapshot("s-old", "2026-01-01T15:00:00.000Z");
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [
        makeDesktopSession({
          dirtySince: "2026-01-02T10:00:00.000Z",
          lastSnapshotId: null,
        }),
      ],
      snapshots: [oldDiscarded],
      lastExplicitSavesByProject: {},
    });

    assert.deepEqual(resolved, {
      kind: "unavailable",
      reason: "no-snapshot",
      projectName: "Watershed study",
    });
  });

  it("falls back to an earlier valid snapshot when the newest one is corrupt", () => {
    const validOlder = makeSnapshot("s1", "2026-01-02T10:01:00.000Z");
    const corruptNewer = makeSnapshot("s2", "2026-01-02T10:04:00.000Z", {
      content: "{corrupted",
    });

    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [makeDesktopSession()],
      snapshots: [corruptNewer, validOlder],
      lastExplicitSavesByProject: {},
    });

    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "s1");
      assert.equal(resolved.unreadableNewerSnapshotAt, "2026-01-02T10:04:00.000Z");
    }
  });

  it("reports corrupt-snapshot when every newer candidate fails validation", () => {
    const corrupt = makeSnapshot("s2", "2026-01-02T10:04:00.000Z", {
      content: "not valid json",
    });

    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [makeDesktopSession()],
      snapshots: [corrupt],
      lastExplicitSavesByProject: {},
    });

    assert.deepEqual(resolved, {
      kind: "unavailable",
      reason: "corrupt-snapshot",
      projectName: "Watershed study",
      snapshotCreatedAt: "2026-01-02T10:04:00.000Z",
      corruptSnapshotId: "s2",
    });
  });

  it("flags autosavePausedAfterSnapshot when an earlier valid snapshot exists before autosave paused", () => {
    const valid = makeSnapshot("s1", "2026-01-02T10:01:00.000Z");
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [makeDesktopSession({ autosavePaused: true })],
      snapshots: [valid],
      lastExplicitSavesByProject: {},
    });

    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "s1");
      assert.equal(resolved.autosavePausedAfterSnapshot, true);
    }
  });

  it("flags autosaveFailedAfterSnapshot when an earlier valid snapshot exists before autosave failed", () => {
    const valid = makeSnapshot("s1", "2026-01-02T10:01:00.000Z");
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [makeDesktopSession({ autosaveFailed: true })],
      snapshots: [valid],
      lastExplicitSavesByProject: {},
    });

    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "s1");
      assert.equal(resolved.autosaveFailedAfterSnapshot, true);
    }
  });

  it("explains why recovery is unavailable for paused, unavailable, failed, and unreadable storage", () => {
    assert.deepEqual(
      resolveDesktopProjectRecovery({
        crashedSessions: [makeDesktopSession({ autosavePaused: true })],
        snapshots: [],
        lastExplicitSavesByProject: {},
      }),
      {
        kind: "unavailable",
        reason: "autosave-paused",
        projectName: "Watershed study",
      },
    );

    assert.deepEqual(
      resolveDesktopProjectRecovery({
        crashedSessions: [makeDesktopSession({ autosaveUnavailable: true })],
        snapshots: [],
        lastExplicitSavesByProject: {},
      }),
      {
        kind: "unavailable",
        reason: "autosave-unavailable",
        projectName: "Watershed study",
      },
    );

    assert.deepEqual(
      resolveDesktopProjectRecovery({
        crashedSessions: [makeDesktopSession({ autosaveFailed: true })],
        snapshots: [],
        lastExplicitSavesByProject: {},
      }),
      {
        kind: "unavailable",
        reason: "autosave-failed",
        projectName: "Watershed study",
      },
    );

    assert.deepEqual(
      resolveDesktopProjectRecovery({
        crashedSessions: [makeDesktopSession()],
        snapshots: [],
        lastExplicitSavesByProject: {},
        storageLoadFailed: true,
      }),
      {
        kind: "unavailable",
        reason: "storage-read-failed",
        projectName: "Watershed study",
      },
    );
  });

  it("prioritizes the currently open project and recoverable sessions across multi-window crashes", () => {
    const keyA = "path:/projects/a.geolibre.json";
    const keyB = "path:/projects/b.geolibre.json";
    const snapA = makeSnapshot("sa", "2026-01-02T10:01:00.000Z", {
      name: "Project A",
      projectKey: keyA,
    });
    const snapB = makeSnapshot("sb", "2026-01-02T10:04:00.000Z", {
      name: "Project B",
      projectKey: keyB,
    });

    const sessionA = makeDesktopSession({
      windowLabel: "main",
      at: "2026-01-02T10:02:00.000Z",
      projectKey: keyA,
      projectName: "Project A",
      projectPath: "/projects/a.geolibre.json",
    });
    const sessionB = makeDesktopSession({
      windowLabel: "workspace-1",
      at: "2026-01-02T10:05:00.000Z",
      projectKey: keyB,
      projectName: "Project B",
      projectPath: "/projects/b.geolibre.json",
    });

    // When Project A is currently open on startup, prefer Project A even if B is newer.
    const matchingCurrent = resolveDesktopProjectRecovery({
      crashedSessions: [sessionB, sessionA],
      snapshots: [snapB, snapA],
      lastExplicitSavesByProject: {},
      currentProjectKey: keyA,
    });
    assert.equal(matchingCurrent?.kind, "recoverable");
    if (matchingCurrent?.kind === "recoverable") {
      assert.equal(matchingCurrent.snapshot.id, "sa");
    }

    // When Project A has no snapshot but Project B is recoverable, offer Project B.
    const preferRecoverable = resolveDesktopProjectRecovery({
      crashedSessions: [sessionA, sessionB],
      snapshots: [snapB],
      lastExplicitSavesByProject: {},
      currentProjectKey: keyA,
    });
    assert.equal(preferRecoverable?.kind, "recoverable");
    if (preferRecoverable?.kind === "recoverable") {
      assert.equal(preferRecoverable.snapshot.id, "sb");
    }
  });

  it("ranks fallback recoverable candidates by snapshot time rather than session heartbeat time", () => {
    const keyA = "path:/projects/a.geolibre.json";
    const keyB = "path:/projects/b.geolibre.json";
    // Session A heartbeated more recently (10:06), but its snapshot is older (10:02).
    const snapA = makeSnapshot("sa", "2026-01-02T10:02:00.000Z", {
      name: "Project A",
      projectKey: keyA,
    });
    const sessionA = {
      ...makeDesktopSession({
        windowLabel: "main",
        at: "2026-01-02T10:06:00.000Z",
        projectKey: keyA,
        projectName: "Project A",
        projectPath: "/projects/a.geolibre.json",
      }),
      sessionId: "tab-a",
    };
    // Session B heartbeated earlier (10:05), but its snapshot is newer (10:04).
    const snapB = makeSnapshot("sb", "2026-01-02T10:04:00.000Z", {
      name: "Project B",
      projectKey: keyB,
    });
    const sessionB = {
      ...makeDesktopSession({
        windowLabel: "workspace-1",
        at: "2026-01-02T10:05:00.000Z",
        projectKey: keyB,
        projectName: "Project B",
        projectPath: "/projects/b.geolibre.json",
      }),
      sessionId: "tab-b",
    };

    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [sessionA, sessionB],
      snapshots: [snapA, snapB],
      lastExplicitSavesByProject: {},
      currentProjectKey: "unsaved:Untitled Project",
    });
    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "sb");
      assert.equal(resolved.sessionId, "tab-b");
    }
  });

  it("keeps an edit autosaved during a slow save eligible when cutoff reflects save capture time", () => {
    const key = "path:/projects/watershed.geolibre.json";
    const revA = makeSnapshot("rev-a", "2026-01-02T10:00:03.000Z", { projectKey: key });
    const revB = makeSnapshot("rev-b", "2026-01-02T10:00:09.000Z", { projectKey: key });

    // Save captured revision A at 10:00:05; write finished at 10:00:10 after revB autosaved.
    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [
        makeDesktopSession({
          projectKey: key,
          dirtySince: "2026-01-02T10:00:00.000Z",
          lastExplicitSaveAt: "2026-01-02T10:00:05.000Z",
        }),
      ],
      snapshots: [revB, revA],
      lastExplicitSavesByProject: { [key]: "2026-01-02T10:00:05.000Z" },
    });
    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "rev-b");
    }
  });

  it("recovers a pinned snapshot restored from a secondary window under a different projectKey", () => {
    const secondarySnap = makeSnapshot("snap-ws1", "2026-01-02T10:02:00.000Z", {
      name: "Draft",
      projectKey: "unsaved:workspace-1:Draft",
    });

    const resolved = resolveDesktopProjectRecovery({
      crashedSessions: [
        {
          ...makeDesktopSession({
            windowLabel: "main",
            projectKey: "unsaved:Draft",
            projectName: "Draft",
            projectPath: null,
            dirtySince: "2026-01-02T10:10:00.000Z",
            lastSnapshotId: "snap-ws1",
          }),
          sessionId: "main-relaunch",
        },
      ],
      snapshots: [secondarySnap],
      lastExplicitSavesByProject: {},
    });
    assert.equal(resolved?.kind, "recoverable");
    if (resolved?.kind === "recoverable") {
      assert.equal(resolved.snapshot.id, "snap-ws1");
      assert.equal(resolved.sessionId, "main-relaunch");
    }
  });
});

describe("resolveWebProjectRecovery", () => {
  it("keeps browser qualification rules and validates snapshot content", () => {
    const valid = makeSnapshot("w1", "2026-01-02T10:02:00.000Z", {
      name: "Browser map",
      projectKey: "unsaved:Browser map",
    });

    const offered = resolveWebProjectRecovery({
      sessionState: "open",
      snapshots: [valid],
      lastExplicitSave: null,
    });
    assert.equal(offered?.kind, "recoverable");
    if (offered?.kind === "recoverable") {
      assert.equal(offered.snapshot.id, "w1");
    }

    assert.equal(
      resolveWebProjectRecovery({
        sessionState: "closed",
        snapshots: [valid],
        lastExplicitSave: null,
      }),
      null,
    );

    const untitled = makeSnapshot("w2", "2026-01-02T10:03:00.000Z", {
      name: DEFAULT_PROJECT_NAME,
      projectKey: `unsaved:${DEFAULT_PROJECT_NAME}`,
    });
    assert.equal(
      resolveWebProjectRecovery({
        sessionState: "open",
        snapshots: [untitled],
        lastExplicitSave: null,
      }),
      null,
    );
  });

  it("falls back to an earlier valid web snapshot or reports corrupt-snapshot", () => {
    const olderValid = makeSnapshot("w1", "2026-01-02T10:01:00.000Z", {
      name: "Browser map",
      projectKey: "unsaved:Browser map",
    });
    const newerCorrupt = makeSnapshot("w2", "2026-01-02T10:04:00.000Z", {
      name: "Browser map",
      projectKey: "unsaved:Browser map",
      content: "{bad",
    });

    const fallback = resolveWebProjectRecovery({
      sessionState: "open",
      snapshots: [newerCorrupt, olderValid],
      lastExplicitSave: null,
    });
    assert.equal(fallback?.kind, "recoverable");
    if (fallback?.kind === "recoverable") {
      assert.equal(fallback.snapshot.id, "w1");
      assert.equal(fallback.unreadableNewerSnapshotAt, "2026-01-02T10:04:00.000Z");
    }

    const corruptOnly = resolveWebProjectRecovery({
      sessionState: "open",
      snapshots: [newerCorrupt],
      lastExplicitSave: null,
    });
    assert.deepEqual(corruptOnly, {
      kind: "unavailable",
      reason: "corrupt-snapshot",
      projectName: "Browser map",
      snapshotCreatedAt: "2026-01-02T10:04:00.000Z",
      corruptSnapshotId: "w2",
    });
  });
});
