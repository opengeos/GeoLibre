import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createEmptyProject, serializeProject } from "@geolibre/core";
import {
  listProjectSnapshots,
  loadProjectSnapshot,
  recordProjectSnapshot,
} from "../apps/geolibre-desktop/src/lib/project-history-store";
import { EMBEDDED_RASTER_KEY } from "../packages/plugins/src/plugins/raster-project-data";
import { geojsonLayer } from "./helpers/layer-fixtures";

type Stores = Map<string, Map<string, { id: string }>>;

/** The part of IndexedDB the history store uses, kept in memory. */
function fakeIndexedDb(stores: Stores) {
  const request = (result: unknown) => {
    const req: { result: unknown; onsuccess?: () => void } = { result };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const objectStore = (name: string) => {
    const records = stores.get(name)!;
    return {
      getAll: () => request([...records.values()].map((record) => ({ ...record }))),
      get: (id: string) => request(records.get(id)),
      put: (record: { id: string }) => request(records.set(record.id, record)),
      delete: (id: string) => request(records.delete(id)),
    };
  };
  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => stores.set(name, new Map()),
    transaction: () => {
      const transaction: { objectStore: typeof objectStore; oncomplete?: () => void } = {
        objectStore,
      };
      setTimeout(() => transaction.oncomplete?.(), 0);
      return transaction;
    },
    close: () => {},
  };
  return {
    open: () => {
      const req: Record<string, unknown> = { result: db, transaction: null };
      setTimeout(() => {
        (req.onupgradeneeded as () => void)();
        (req.onsuccess as () => void)();
      }, 0);
      return req;
    },
  };
}

function content(name: string): string {
  const project = createEmptyProject(name);
  project.layers = [geojsonLayer({ id: "dem", type: "cog", geojson: undefined })];
  return serializeProject(project);
}

const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

describe("project history with embedded rasters", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  let stores: Stores;

  beforeEach(() => {
    stores = new Map();
    Object.defineProperty(globalThis, "indexedDB", {
      value: fakeIndexedDb(stores),
      configurable: true,
      writable: true,
    });
  });
  afterEach(() => {
    mock.restoreAll();
    if (original) Object.defineProperty(globalThis, "indexedDB", original);
    else delete (globalThis as { indexedDB?: unknown }).indexedDB;
  });

  it("stores and digests a raster once, apart from the snapshot text", async () => {
    const digest = mock.method(crypto.subtle, "digest");
    const attachments = [{ layerId: "dem", data: "SUkqAAEC" }];
    await recordProjectSnapshot(content("one"), "a", at(1), attachments);
    await recordProjectSnapshot(content("two"), "a", at(2), attachments);
    assert.equal(digest.mock.callCount(), 1);
    assert.equal(stores.get("snapshot-rasters")!.size, 1);

    const snapshots = await listProjectSnapshots("a");
    assert.equal(snapshots.length, 2);
    assert.equal(JSON.stringify(snapshots).includes("SUkqAAEC"), false);
    const project = await loadProjectSnapshot(snapshots[0]);
    assert.equal(project.layers[0].metadata[EMBEDDED_RASTER_KEY], "SUkqAAEC");

    const again = await recordProjectSnapshot(content("two"), "a", at(3), attachments);
    assert.equal(again.result, "duplicate");
    const swapped = [{ layerId: "dem", data: "SUkqAAED" }];
    const changed = await recordProjectSnapshot(content("two"), "a", at(4), swapped);
    assert.equal(changed.result, "added");
  });

  it("still loads a snapshot whose stored raster is gone", async () => {
    const attachments = [{ layerId: "dem", data: "SUkqAAEC" }];
    await recordProjectSnapshot(content("one"), "a", at(1), attachments);
    stores.get("snapshot-rasters")!.clear();
    const [snapshot] = await listProjectSnapshots("a");
    const project = await loadProjectSnapshot(snapshot);
    assert.equal(project.layers.length, 1);
    assert.equal(EMBEDDED_RASTER_KEY in project.layers[0].metadata, false);
  });

  it("keeps another project's recovery point and saves edits without the raster", async () => {
    mock.method(console, "warn", () => {});
    const raster = (letter: string) => [{ layerId: "dem", data: letter.repeat(50 * 1024 * 1024) }];
    await recordProjectSnapshot(content("a"), "a", at(1), raster("A"));
    const second = await recordProjectSnapshot(content("b"), "b", at(2), raster("B"));
    assert.equal(second.result, "added");
    const [first] = await listProjectSnapshots("a");
    assert.ok(first.rasterLayers?.dem);
    const [saved] = await listProjectSnapshots("b");
    assert.equal(saved.rasterLayers, undefined);
    assert.equal(stores.get("snapshot-rasters")!.size, 1);
  });

  it("does not let a late, older autosave displace the newest snapshots", async () => {
    for (let minute = 10; minute < 30; minute += 1) {
      await recordProjectSnapshot(content(`edit ${minute}`), "a", at(minute));
    }
    await recordProjectSnapshot(content("late"), "a", at(5));
    const snapshots = await listProjectSnapshots("a");
    assert.equal(snapshots.length, 20);
    assert.equal(snapshots[0].name, "edit 29");
    assert.equal(
      snapshots.some((snapshot) => snapshot.name === "late"),
      false,
    );
  });
});
