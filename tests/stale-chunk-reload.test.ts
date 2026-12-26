import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deferredReloadMessage,
  reloadForStaleChunk,
  isExternalModuleFailure,
  installStaleChunkReload,
  STALE_CHUNK_RELOAD_COOLDOWN_MS,
} from "../apps/geolibre-desktop/src/lib/stale-chunk-reload";

function makeDeps(initial: { now: number; lastReloadAt: number | null; dirty?: boolean }) {
  const state = {
    now: initial.now,
    lastReloadAt: initial.lastReloadAt,
    dirty: initial.dirty ?? false,
    reloads: 0,
  };
  return {
    state,
    deps: {
      now: () => state.now,
      getLastReloadAt: () => state.lastReloadAt,
      setLastReloadAt: (value: number) => {
        state.lastReloadAt = value;
      },
      reload: () => {
        state.reloads += 1;
      },
      hasUnsavedChanges: () => state.dirty,
    },
  };
}

describe("reloadForStaleChunk", () => {
  it("reloads on the first stale-chunk error and records the timestamp", () => {
    const { state, deps } = makeDeps({ now: 1000, lastReloadAt: null });

    assert.equal(reloadForStaleChunk(deps), "reloaded");
    assert.equal(state.reloads, 1);
    assert.equal(state.lastReloadAt, 1000);
  });

  it("suppresses a reload that fires within the cooldown", () => {
    const { state, deps } = makeDeps({ now: 5000, lastReloadAt: null });

    assert.equal(reloadForStaleChunk(deps), "reloaded");
    state.now += STALE_CHUNK_RELOAD_COOLDOWN_MS - 1;

    // A second error right after the reload means the build is broken, not
    // merely stale, so it must not loop.
    assert.equal(reloadForStaleChunk(deps), "suppressed-cooldown");
    assert.equal(state.reloads, 1);
  });

  it("reloads again once the cooldown has elapsed", () => {
    const { state, deps } = makeDeps({ now: 0, lastReloadAt: null });

    assert.equal(reloadForStaleChunk(deps), "reloaded");
    // The guard is strict `< cooldown`, so a diff of exactly the cooldown is
    // already past it (the just-expired edge) and reloads again.
    state.now += STALE_CHUNK_RELOAD_COOLDOWN_MS;

    // A later redeploy in a long-lived session should recover too.
    assert.equal(reloadForStaleChunk(deps), "reloaded");
    assert.equal(state.reloads, 2);
    assert.equal(state.lastReloadAt, STALE_CHUNK_RELOAD_COOLDOWN_MS);
  });

  it("defers the reload when the project has unsaved changes", () => {
    const { state, deps } = makeDeps({
      now: 1000,
      lastReloadAt: null,
      dirty: true,
    });

    // Reloading would discard the user's map and raise the beforeunload prompt,
    // so recovery is withheld and nothing is reloaded or timestamped.
    assert.equal(reloadForStaleChunk(deps), "deferred-unsaved");
    assert.equal(state.reloads, 0);
    assert.equal(state.lastReloadAt, null);
  });

  it("prioritizes unsaved work over the cooldown guard", () => {
    const now = STALE_CHUNK_RELOAD_COOLDOWN_MS * 10;
    // Seed a prior reload inside the cooldown window so the test would report
    // "suppressed-cooldown" if the dirty check did not run first.
    const lastReloadAt = now - STALE_CHUNK_RELOAD_COOLDOWN_MS + 1;
    const { state, deps } = makeDeps({ now, lastReloadAt, dirty: true });

    // A dirty project must defer rather than reload, even though the cooldown
    // would otherwise be the deciding branch.
    assert.equal(reloadForStaleChunk(deps), "deferred-unsaved");
    assert.equal(state.reloads, 0);
    assert.equal(state.lastReloadAt, lastReloadAt);
  });
});

it("preserves the project for WebKit's unattributed import error", () => {
  const previous = globalThis.window;
  const target = new EventTarget();
  let reloads = 0;
  Object.assign(globalThis, {
    window: Object.assign(target, {
      location: { origin: "https://web.geolibre.app", reload: () => reloads++ },
      sessionStorage: { getItem: () => null, setItem: () => {} },
    }),
  });
  const cleanup = installStaleChunkReload({ enabled: true });
  try {
    const ambiguous = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError("IMPORTING A MODULE SCRIPT FAILED: Load failed"),
    });
    target.dispatchEvent(ambiguous);
    assert.equal(reloads, 0);
    assert.equal(ambiguous.defaultPrevented, false, "the feature still receives its rejection");
    const local = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old.js",
      ),
    });
    target.dispatchEvent(local);
    assert.equal(reloads, 1, "identified local chunks still recover");
    assert.equal(local.defaultPrevented, true);
  } finally {
    cleanup();
    Object.assign(globalThis, { window: previous });
  }
});

it("leaves CDN import errors to their feature while retaining local stale-chunk recovery", () => {
  const origin = "https://web.geolibre.app";
  assert.equal(
    isExternalModuleFailure(
      new TypeError(
        "Failed to fetch dynamically imported module: https://js.arcgis.com/5.1/@arcgis/core/Map.js",
      ),
      origin,
    ),
    true,
  );
  assert.equal(
    isExternalModuleFailure(
      "error loading dynamically imported module: https://cdn.jsdelivr.net/npm/example/index.js",
      origin,
    ),
    true,
  );
  assert.equal(
    isExternalModuleFailure(
      new Error(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old-hash.js",
      ),
      origin,
    ),
    false,
  );
  assert.equal(
    isExternalModuleFailure(
      new Error(
        "Importing https://js.arcgis.com/5.1/@arcgis/core/Map.js from https://web.geolibre.app/assets/arcgis.js failed",
      ),
      origin,
    ),
    true,
  );
  assert.equal(
    isExternalModuleFailure(new Error("Importing a module script failed."), origin),
    false,
  );
  assert.equal(isExternalModuleFailure(undefined, origin), false);
});

it("lets the import reject when a dirty project defers the reload", async () => {
  const { useAppStore } = await import("@geolibre/core");
  const previous = globalThis.window;
  const target = new EventTarget();
  let reloads = 0;
  Object.assign(globalThis, {
    window: Object.assign(target, {
      location: { origin: "https://web.geolibre.app", reload: () => reloads++ },
      sessionStorage: { getItem: () => null, setItem: () => {} },
    }),
  });
  const wasDirty = useAppStore.getState().isDirty;
  useAppStore.setState({ isDirty: true });
  const cleanup = installStaleChunkReload({ enabled: true });
  try {
    const stale = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old.js",
      ),
    });
    target.dispatchEvent(stale);
    assert.equal(reloads, 0, "unsaved work is not reloaded away");
    // preventDefault() would make Vite's preload wrapper resolve the import to
    // undefined, and a React.lazy dialog would then crash reading `.default`.
    assert.equal(stale.defaultPrevented, false, "the feature still receives its rejection");
  } finally {
    cleanup();
    useAppStore.setState({ isDirty: wasDirty });
    Object.assign(globalThis, { window: previous });
  }
});

it("defers the reload when non-durable outbox entries or attribute drafts exist", async () => {
  const { useAppStore } = await import("@geolibre/core");
  const { loadOutbox, memoryOutboxPersistence, setOutboxPersistence } =
    await import("../apps/geolibre-desktop/src/lib/edit-sync/edit-outbox-store");
  const previous = globalThis.window;
  const target = new EventTarget();
  let reloads = 0;
  Object.assign(globalThis, {
    window: Object.assign(target, {
      location: { origin: "https://web.geolibre.app", reload: () => reloads++ },
      sessionStorage: { getItem: () => null, setItem: () => {} },
    }),
  });
  const wasDirty = useAppStore.getState().isDirty;
  const previousDrafts = useAppStore.getState().ui.attributeTableDrafts;
  useAppStore.setState((state) => ({
    isDirty: false,
    ui: { ...state.ui, attributeTableDrafts: {} },
  }));
  const entry = {
    id: "outbox-1",
    backend: "postgis" as const,
    layerId: "layer-1",
    layerName: "Parcels",
    targetLabel: "parcels",
    target: { kind: "postgis" as const, connectionId: "c1", schema: "public", table: "parcels" },
    ops: [],
    status: "pending" as const,
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
    conflicts: [],
  };
  const cleanup = installStaleChunkReload({ enabled: true });
  try {
    setOutboxPersistence(memoryOutboxPersistence([entry]), false);
    await loadOutbox();
    const nonDurable = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old.js",
      ),
    });
    target.dispatchEvent(nonDurable);
    assert.equal(reloads, 0, "in-memory outbox entries are not reloaded away");
    assert.equal(nonDurable.defaultPrevented, false);

    setOutboxPersistence(memoryOutboxPersistence([]), true);
    await loadOutbox();
    useAppStore.setState((state) => ({
      ui: {
        ...state.ui,
        attributeTableDrafts: {
          "layer-1": { values: { "1": { name: "edited" } }, targets: {} },
        },
      },
    }));
    const withDrafts = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old.js",
      ),
    });
    target.dispatchEvent(withDrafts);
    assert.equal(reloads, 0, "attribute table drafts are not reloaded away");
    assert.equal(withDrafts.defaultPrevented, false);

    useAppStore.setState((state) => ({
      ui: { ...state.ui, attributeTableDrafts: {} },
    }));
    setOutboxPersistence(memoryOutboxPersistence([entry]), true);
    await loadOutbox();
    const durable = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old.js",
      ),
    });
    target.dispatchEvent(durable);
    assert.equal(reloads, 1, "durable outbox entries survive a stale-chunk reload");
    assert.equal(durable.defaultPrevented, true);
  } finally {
    cleanup();
    setOutboxPersistence(null, true);
    useAppStore.setState((state) => ({
      isDirty: wasDirty,
      ui: { ...state.ui, attributeTableDrafts: previousDrafts },
    }));
    Object.assign(globalThis, { window: previous });
  }
});

it("keeps reload blocked when one outbox entry fails to persist and another succeeds", async () => {
  const { useAppStore } = await import("@geolibre/core");
  const {
    getOutboxSnapshot,
    loadOutbox,
    memoryOutboxPersistence,
    putOutboxEntry,
    setOutboxPersistence,
  } = await import("../apps/geolibre-desktop/src/lib/edit-sync/edit-outbox-store");
  const previous = globalThis.window;
  const target = new EventTarget();
  let reloads = 0;
  Object.assign(globalThis, {
    window: Object.assign(target, {
      location: { origin: "https://web.geolibre.app", reload: () => reloads++ },
      sessionStorage: { getItem: () => null, setItem: () => {} },
    }),
  });
  const wasDirty = useAppStore.getState().isDirty;
  const previousDrafts = useAppStore.getState().ui.attributeTableDrafts;
  useAppStore.setState((state) => ({
    isDirty: false,
    ui: { ...state.ui, attributeTableDrafts: {} },
  }));
  const inner = memoryOutboxPersistence();
  let failEntryA = true;
  let releasePut!: () => void;
  const putGate = new Promise<void>((resolve) => {
    releasePut = resolve;
  });
  setOutboxPersistence({
    load: () => inner.load(),
    get: (id) => inner.get!(id),
    put: async (entry) => {
      if (entry.id === "entry-a" && failEntryA) {
        throw new Error("QuotaExceededError");
      }
      if (entry.id === "entry-c") {
        await putGate;
      }
      await inner.put(entry);
    },
    remove: (id) => inner.remove(id),
  });
  const makeEntry = (id: string) => ({
    id,
    backend: "postgis" as const,
    layerId: "layer-1",
    layerName: "Parcels",
    targetLabel: "parcels",
    target: { kind: "postgis" as const, connectionId: "c1", schema: "public", table: "parcels" },
    ops: [],
    status: "pending" as const,
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
    conflicts: [],
  });
  const dispatchStale = () => {
    const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: new TypeError(
        "Failed to fetch dynamically imported module: https://web.geolibre.app/assets/old.js",
      ),
    });
    target.dispatchEvent(event);
    return event;
  };
  const cleanup = installStaleChunkReload({ enabled: true });
  try {
    await loadOutbox();
    await putOutboxEntry(makeEntry("entry-a"));
    await putOutboxEntry(makeEntry("entry-b"));
    assert.equal(getOutboxSnapshot().durable, false);
    assert.equal(dispatchStale().defaultPrevented, false);
    assert.equal(reloads, 0, "entry-a is still memory-only after entry-b succeeds");

    failEntryA = false;
    await putOutboxEntry(makeEntry("entry-a"));
    assert.equal(getOutboxSnapshot().durable, true);

    const inflight = putOutboxEntry(makeEntry("entry-c"));
    assert.equal(dispatchStale().defaultPrevented, false);
    assert.equal(reloads, 0, "in-flight outbox write defers reload until settled");
    releasePut();
    await inflight;

    assert.equal(dispatchStale().defaultPrevented, true);
    assert.equal(reloads, 1, "reload recovers once every entry is stored");
  } finally {
    cleanup();
    setOutboxPersistence(null, true);
    useAppStore.setState((state) => ({
      isDirty: wasDirty,
      ui: { ...state.ui, attributeTableDrafts: previousDrafts },
    }));
    Object.assign(globalThis, { window: previous });
  }
});

it("tailors the deferred-reload notice to the unsaved work present", () => {
  const projectOnly = deferredReloadMessage({
    projectDirty: true,
    attributeDrafts: false,
    unpersistedOutbox: false,
  });
  assert.match(projectOnly, /Save your project, then reload/);

  const draftsOnly = deferredReloadMessage({
    projectDirty: false,
    attributeDrafts: true,
    unpersistedOutbox: false,
  });
  assert.match(draftsOnly, /attribute table edits/);
  assert.doesNotMatch(draftsOnly, /Save your project/);

  const outboxOnly = deferredReloadMessage({
    projectDirty: false,
    attributeDrafts: false,
    unpersistedOutbox: true,
  });
  assert.match(outboxOnly, /in-memory pending edits/);
  assert.match(outboxOnly, /not saved with the project/);

  const combined = deferredReloadMessage({
    projectDirty: true,
    attributeDrafts: true,
    unpersistedOutbox: true,
  });
  assert.match(combined, /attribute table edits/);
  assert.match(combined, /in-memory pending edits/);
  assert.match(combined, /save your project/);
});
