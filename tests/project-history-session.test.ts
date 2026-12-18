import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_PROJECT_NAME } from "@geolibre/core";
import {
  acknowledgeCrashedDesktopSessions,
  announceLiveProjectSession,
  beginProjectSession,
  cancelProjectSessionCloseForExit,
  explicitSaveProjectKeys,
  findCrashedDesktopSessions,
  formatProjectHistoryKey,
  isProjectSessionClosing,
  liveProjectSessionTabs,
  markProjectSession,
  markProjectSessionClosedForExit,
  parseLastExplicitProjectSaves,
  parseProjectSessions,
  projectPathFromHistoryKey,
  projectSessionState,
  pruneStaleProjectSessions,
  readLastExplicitProjectSave,
  readLastExplicitProjectSaves,
  readStoredProjectSessions,
  recordExplicitProjectSave,
  SESSION_HEARTBEAT_MS,
  shouldOfferProjectRecovery,
  type ProjectRecoveryCandidate,
  type ProjectSessionRecord,
} from "../apps/geolibre-desktop/src/lib/project-history-session";

const NOW = Date.parse("2026-01-02T12:00:00.000Z");
const stamp = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function candidate(over: Partial<ProjectRecoveryCandidate> = {}): ProjectRecoveryCandidate {
  return {
    createdAt: "2026-01-02T00:00:00.000Z",
    name: "Watershed study",
    projectKey: "unsaved:Watershed study",
    ...over,
  };
}

describe("shouldOfferProjectRecovery", () => {
  it("offers recovery for a renamed project after an unclean close", () => {
    assert.equal(shouldOfferProjectRecovery(candidate(), "open", null), true);
  });

  it("skips a still-default-named, never-saved project", () => {
    assert.equal(
      shouldOfferProjectRecovery(
        candidate({
          name: DEFAULT_PROJECT_NAME,
          projectKey: `unsaved:${DEFAULT_PROJECT_NAME}`,
        }),
        "open",
        null,
      ),
      false,
    );
  });

  it("still offers recovery for a saved project that kept the default name", () => {
    assert.equal(
      shouldOfferProjectRecovery(
        candidate({
          name: DEFAULT_PROJECT_NAME,
          projectKey: "path:/tmp/site.geolibre.json",
        }),
        "open",
        null,
      ),
      true,
    );
  });

  it("skips when the previous session closed cleanly", () => {
    assert.equal(shouldOfferProjectRecovery(candidate(), "closed", null), false);
    assert.equal(shouldOfferProjectRecovery(candidate(), null, null), false);
  });

  it("skips when there is no snapshot", () => {
    assert.equal(shouldOfferProjectRecovery(undefined, "open", null), false);
  });

  it("skips a snapshot that is not newer than the last explicit save", () => {
    assert.equal(
      shouldOfferProjectRecovery(candidate(), "open", "2026-01-02T00:00:00.000Z"),
      false,
    );
    assert.equal(
      shouldOfferProjectRecovery(candidate(), "open", "2026-01-03T00:00:00.000Z"),
      false,
    );
    assert.equal(shouldOfferProjectRecovery(candidate(), "open", "2026-01-01T00:00:00.000Z"), true);
  });
});

describe("parseProjectSessions", () => {
  it("keeps well-formed timestamped entries", () => {
    const stored = JSON.stringify({ tab: { state: "open", at: stamp(0) } });
    assert.deepEqual(parseProjectSessions(stored), { tab: { state: "open", at: stamp(0) } });
  });

  it("drops entries from before sessions carried a timestamp", () => {
    assert.deepEqual(parseProjectSessions("open"), {});
    assert.deepEqual(parseProjectSessions(JSON.stringify({ tab: "open" })), {});
    assert.deepEqual(parseProjectSessions(JSON.stringify({ tab: { state: "open" } })), {});
  });

  it("survives missing, malformed, and non-object storage", () => {
    assert.deepEqual(parseProjectSessions(null), {});
    assert.deepEqual(parseProjectSessions("{not json"), {});
    assert.deepEqual(parseProjectSessions("[1,2]"), {});
    // A session-shaped array is the case the plain "[1,2]" above cannot catch:
    // its elements pass entry validation, so only rejecting arrays outright
    // stops `Object.entries` turning the indexes into "0", "1", ... tab ids.
    assert.deepEqual(parseProjectSessions(JSON.stringify([{ state: "open", at: stamp(0) }])), {});
    assert.deepEqual(parseProjectSessions(JSON.stringify({ tab: { state: "gone", at: "" } })), {});
  });
});

describe("pruneStaleProjectSessions", () => {
  it("keeps an entry a live tab restamped within the window", () => {
    const sessions = { tab: { state: "open" as const, at: stamp(SESSION_HEARTBEAT_MS) } };
    assert.deepEqual(pruneStaleProjectSessions(sessions, NOW), sessions);
  });

  it("drops an entry nobody restamped, and unparseable or future stamps", () => {
    assert.deepEqual(
      pruneStaleProjectSessions(
        {
          dead: { state: "open", at: stamp(10 * 60_000) },
          garbage: { state: "open", at: "not a date" },
          skewed: { state: "open", at: stamp(-60_000) },
        },
        NOW,
      ),
      {},
    );
  });
});

describe("projectSessionState", () => {
  it("reports open when a recent tab never closed cleanly", () => {
    const sessions = {
      gone: { state: "closed" as const, at: stamp(60_000) },
      crashed: { state: "open" as const, at: stamp(60_000) },
    };
    assert.equal(projectSessionState(sessions, NOW), "open");
  });

  it("reports closed once the crashed tab's entry has expired", () => {
    // The regression this expiry fixes: one tab killed without `pagehide` used
    // to make every later visit look like it followed a crash, forever.
    const sessions = { crashed: { state: "open" as const, at: stamp(60 * 60_000) } };
    assert.equal(projectSessionState(sessions, NOW), "closed");
  });

  it("reports closed for an empty record", () => {
    assert.equal(projectSessionState({}, NOW), "closed");
  });
});

describe("projectSessionState with live tabs", () => {
  it("discounts a sibling tab that answered the liveness ping", () => {
    // Opening a second window is not a crash: the sibling's heartbeat is fresh
    // and open, and only its answer tells the two cases apart.
    const sessions = { sibling: { state: "open" as const, at: stamp(0) } };
    assert.equal(projectSessionState(sessions, NOW, new Set(["sibling"])), "closed");
  });

  it("still reports open when a different entry went unanswered", () => {
    const sessions = {
      sibling: { state: "open" as const, at: stamp(0) },
      crashed: { state: "open" as const, at: stamp(90_000) },
    };
    assert.equal(projectSessionState(sessions, NOW, new Set(["sibling"])), "open");
  });
});

describe("cross-tab liveness", () => {
  // `currentTabId` reads sessionStorage, which node lacks. Swapping the id the
  // stub returns between the announce and the probe is what makes one process
  // stand in for two tabs.
  function withTabIdentity(): { setTabId: (id: string) => void; restore: () => void } {
    let tabId = "tab";
    const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: { getItem: () => tabId, setItem: () => {} },
    });
    return {
      setTabId: (id) => {
        tabId = id;
      },
      restore: () => {
        if (original) Object.defineProperty(globalThis, "sessionStorage", original);
        else Reflect.deleteProperty(globalThis, "sessionStorage");
      },
    };
  }

  it("collects the id of a tab that answers the ping", async () => {
    const identity = withTabIdentity();
    identity.setTabId("sibling");
    const stopAnnouncing = announceLiveProjectSession();
    identity.setTabId("self");
    try {
      assert.deepEqual([...(await liveProjectSessionTabs())], ["sibling"]);
    } finally {
      stopAnnouncing();
      identity.restore();
    }
  });

  it("excludes its own answer, so a reload after a crash still recovers", async () => {
    // Reloading the tab a renderer crash killed reuses its sessionStorage tab
    // id, and its own announcer answers its own ping. Counting that answer
    // would discount the crashed entry and swallow the prompt.
    const identity = withTabIdentity();
    identity.setTabId("same-tab");
    const stopAnnouncing = announceLiveProjectSession();
    try {
      assert.deepEqual([...(await liveProjectSessionTabs())], []);
    } finally {
      stopAnnouncing();
      identity.restore();
    }
  });

  it("reports no live tabs where BroadcastChannel is missing", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
    Reflect.deleteProperty(globalThis, "BroadcastChannel");
    try {
      assert.equal(announceLiveProjectSession()(), undefined);
      assert.equal((await liveProjectSessionTabs()).size, 0);
    } finally {
      if (original) Object.defineProperty(globalThis, "BroadcastChannel", original);
    }
  });
});

describe("announceLiveProjectSession where storage is blocked", () => {
  it("returns a teardown instead of throwing out of effect setup", () => {
    // A privacy mode that blocks storage must not take the caller down with
    // it: this runs during effect setup, before the heartbeat and `pagehide`
    // listeners are wired up.
    const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("access denied");
      },
    });
    try {
      const stopAnnouncing = announceLiveProjectSession();
      assert.equal(typeof stopAnnouncing, "function");
      stopAnnouncing();
    } finally {
      if (original) Object.defineProperty(globalThis, "sessionStorage", original);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
    }
  });
});

describe("project history key helpers", () => {
  it("formats and parses saved and unsaved project keys", () => {
    assert.equal(
      formatProjectHistoryKey("/tmp/site.geolibre.json", "Site"),
      "path:/tmp/site.geolibre.json",
    );
    assert.equal(formatProjectHistoryKey(null, "Site"), "unsaved:Site");
    assert.equal(formatProjectHistoryKey(null, "Site", "workspace-2"), "unsaved:workspace-2:Site");

    assert.equal(
      projectPathFromHistoryKey("path:/tmp/site.geolibre.json"),
      "/tmp/site.geolibre.json",
    );
    assert.equal(projectPathFromHistoryKey("path:"), null);
    assert.equal(projectPathFromHistoryKey("unsaved:Site"), null);
    assert.equal(projectPathFromHistoryKey(undefined), null);
  });

  it("scopes explicit save keys per desktop window without overwriting main's unsaved cutoff", () => {
    // Standalone web keeps unscoped unsaved key.
    assert.deepEqual(
      explicitSaveProjectKeys("/tmp/site.geolibre.json", "Site", null, {
        desktop: false,
        windowLabel: null,
      }),
      ["path:/tmp/site.geolibre.json", "unsaved:Site"],
    );

    // Main desktop window updates destination and unscoped unsaved key.
    assert.deepEqual(
      explicitSaveProjectKeys("/tmp/site.geolibre.json", "Site", null, {
        desktop: true,
        windowLabel: "main",
      }),
      ["path:/tmp/site.geolibre.json", "unsaved:Site"],
    );

    // Secondary desktop window updates ONLY its destination and its own scoped unsaved key.
    assert.deepEqual(
      explicitSaveProjectKeys("/tmp/other.geolibre.json", "Site", null, {
        desktop: true,
        windowLabel: "workspace-1",
      }),
      ["path:/tmp/other.geolibre.json", "unsaved:workspace-1:Site"],
    );

    // Secondary desktop window saving an unsaved shared project also stays scoped.
    assert.deepEqual(
      explicitSaveProjectKeys(null, "Site", null, {
        desktop: true,
        windowLabel: "workspace-1",
      }),
      ["unsaved:workspace-1:Site"],
    );

    // Unresolved desktop window never writes unscoped unsaved key.
    assert.deepEqual(
      explicitSaveProjectKeys("/tmp/other.geolibre.json", "Site", null, {
        desktop: true,
        windowLabel: null,
      }),
      ["path:/tmp/other.geolibre.json"],
    );
  });
});

describe("desktop session parsing and crash detection", () => {
  it("preserves valid desktop metadata fields while dropping invalid ones", () => {
    const stored = JSON.stringify({
      win1: {
        state: "open",
        at: stamp(0),
        runtime: "desktop",
        windowLabel: "main",
        projectKey: "path:/a.geolibre.json",
        projectName: "Alpha",
        projectPath: "/a.geolibre.json",
        isDirty: true,
        dirtySince: stamp(1000),
        lastSnapshotId: "snap-1",
        autosavePaused: true,
        autosaveUnavailable: false,
        autosaveFailed: false,
        lastExplicitSaveAt: null,
      },
      badFields: {
        state: "open",
        at: stamp(0),
        runtime: "unknown",
        isDirty: "yes",
        projectPath: 123,
      },
    });
    const parsed = parseProjectSessions(stored);
    assert.deepEqual(parsed.win1, {
      state: "open",
      at: stamp(0),
      runtime: "desktop",
      windowLabel: "main",
      projectKey: "path:/a.geolibre.json",
      projectName: "Alpha",
      projectPath: "/a.geolibre.json",
      isDirty: true,
      dirtySince: stamp(1000),
      lastSnapshotId: "snap-1",
      autosavePaused: true,
      autosaveUnavailable: false,
      autosaveFailed: false,
      lastExplicitSaveAt: null,
    });
    assert.deepEqual(parsed.badFields, { state: "open", at: stamp(0) });
  });

  it("finds crashed desktop sessions regardless of age and discounts live sibling windows", () => {
    const sessions: ProjectSessionRecord = {
      // Crashed 24 hours ago: desktop recovery must still detect it.
      crashedOld: {
        state: "open",
        at: stamp(24 * 60 * 60_000),
        runtime: "desktop",
        windowLabel: "main",
        isDirty: true,
      },
      // Live sibling window: must be discounted.
      liveSibling: {
        state: "open",
        at: stamp(0),
        runtime: "desktop",
        windowLabel: "workspace-1",
        isDirty: true,
      },
      // Cleanly closed desktop window: ignored.
      cleanClosed: {
        state: "closed",
        at: stamp(10_000),
        runtime: "desktop",
        windowLabel: "workspace-2",
        isDirty: false,
      },
      // Web session: ignored by desktop detector.
      webTab: {
        state: "open",
        at: stamp(0),
        runtime: "web",
      },
      // Crashed desktop session whose tab id answered via BroadcastChannel.
      liveByChannel: {
        state: "open",
        at: stamp(0),
        runtime: "desktop",
        isDirty: true,
      },
    };

    const crashed = findCrashedDesktopSessions(
      sessions,
      new Set(["workspace-1"]),
      new Set(["liveByChannel"]),
    );
    assert.deepEqual(
      crashed.map((item) => item.id),
      ["crashedOld"],
    );
  });
});

describe("per-project explicit save storage and exit close guard", () => {
  function withMemoryStorage(): () => void {
    const local = new Map<string, string>();
    const session = new Map<string, string>();
    const origLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const origSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    const makeStore = (map: Map<string, string>) => ({
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, String(value));
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      clear: () => map.clear(),
    });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: makeStore(local),
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: makeStore(session),
    });
    return () => {
      if (origLocal) Object.defineProperty(globalThis, "localStorage", origLocal);
      else Reflect.deleteProperty(globalThis, "localStorage");
      if (origSession) Object.defineProperty(globalThis, "sessionStorage", origSession);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
    };
  }

  it("parses valid per-project save timestamps and rejects malformed input", () => {
    assert.deepEqual(parseLastExplicitProjectSaves(null), {});
    assert.deepEqual(parseLastExplicitProjectSaves("{bad"), {});
    assert.deepEqual(parseLastExplicitProjectSaves("[]"), {});
    assert.deepEqual(
      parseLastExplicitProjectSaves(
        JSON.stringify({
          "path:/a.geolibre.json": "2026-01-02T10:00:00.000Z",
          invalid: "not-a-date",
          num: 42,
        }),
      ),
      { "path:/a.geolibre.json": "2026-01-02T10:00:00.000Z" },
    );
  });

  it("tracks per-project explicit saves independently while keeping the legacy global timestamp", () => {
    const restore = withMemoryStorage();
    try {
      recordExplicitProjectSave(["path:/a.geolibre.json", "unsaved:Alpha"]);
      const savedA = readLastExplicitProjectSave("path:/a.geolibre.json");
      const savedUnsaved = readLastExplicitProjectSave("unsaved:Alpha");
      const globalSave = readLastExplicitProjectSave();
      assert.ok(savedA);
      assert.equal(savedA, savedUnsaved);
      assert.equal(savedA, globalSave);
      assert.equal(readLastExplicitProjectSave("path:/b.geolibre.json"), null);
      assert.equal(readLastExplicitProjectSaves()["path:/a.geolibre.json"], savedA);
    } finally {
      restore();
    }
  });

  it("records a caller-supplied capture timestamp without regressing a newer cutoff", () => {
    const restore = withMemoryStorage();
    try {
      const capturedAt = "2026-01-02T10:00:05.000Z";
      recordExplicitProjectSave(["path:/a.geolibre.json"], capturedAt);
      assert.equal(readLastExplicitProjectSave("path:/a.geolibre.json"), capturedAt);
      // An older timestamp must not move the cutoff backward.
      recordExplicitProjectSave(["path:/a.geolibre.json"], "2026-01-02T09:59:00.000Z");
      assert.equal(readLastExplicitProjectSave("path:/a.geolibre.json"), capturedAt);
    } finally {
      restore();
    }
  });

  it("secondary window first save leaves main window's unsaved cutoff untouched", () => {
    const restore = withMemoryStorage();
    try {
      const secondaryKeys = explicitSaveProjectKeys(
        "/tmp/secondary.geolibre.json",
        DEFAULT_PROJECT_NAME,
        null,
        { desktop: true, windowLabel: "workspace-1" },
      );
      recordExplicitProjectSave(secondaryKeys, "2026-01-02T10:05:00.000Z");
      assert.equal(
        readLastExplicitProjectSave(`unsaved:workspace-1:${DEFAULT_PROJECT_NAME}`),
        "2026-01-02T10:05:00.000Z",
      );
      assert.equal(readLastExplicitProjectSave(`unsaved:${DEFAULT_PROJECT_NAME}`), null);
    } finally {
      restore();
    }
  });

  it("blocks late open writes during intentional desktop exit and restores on cancel", () => {
    const restore = withMemoryStorage();
    try {
      beginProjectSession({
        runtime: "desktop",
        windowLabel: "main",
        projectKey: "path:/a.geolibre.json",
        isDirty: true,
      });
      assert.equal(isProjectSessionClosing(), false);

      markProjectSessionClosedForExit();
      assert.equal(isProjectSessionClosing(), true);
      // Late autosave write must not flip the closing session back to open.
      markProjectSession("open", { lastSnapshotId: "late-snap" });
      const entriesAfterClose = Object.values(readStoredProjectSessions());
      assert.equal(entriesAfterClose.length, 1);
      assert.equal(entriesAfterClose[0].state, "closed");
      assert.equal(entriesAfterClose[0].windowLabel, "main");
      assert.equal(entriesAfterClose[0].lastSnapshotId, undefined);

      // Cancelling close restores open state.
      cancelProjectSessionCloseForExit();
      assert.equal(isProjectSessionClosing(), false);
      const entriesAfterCancel = Object.values(readStoredProjectSessions());
      assert.equal(entriesAfterCancel[0].state, "open");
    } finally {
      beginProjectSession();
      restore();
    }
  });

  it("acknowledges only evaluated crashed desktop sessions while preserving live siblings", () => {
    const restore = withMemoryStorage();
    try {
      localStorage.setItem(
        "geolibre-project-session",
        JSON.stringify({
          dead1: { state: "open", at: stamp(10_000), runtime: "desktop", windowLabel: "main" },
          live1: {
            state: "open",
            at: stamp(0),
            runtime: "desktop",
            windowLabel: "workspace-1",
          },
        }),
      );
      acknowledgeCrashedDesktopSessions(["dead1"]);
      assert.deepEqual(Object.keys(readStoredProjectSessions()), ["live1"]);
    } finally {
      restore();
    }
  });
});
