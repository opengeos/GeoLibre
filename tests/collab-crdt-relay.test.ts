import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deepEqual,
  encodeBase64,
  ProjectDoc,
  splitUpdate,
  Y,
} from "../packages/collab-core/src/crdt";
import {
  chunkBytes,
  DOC_COMPACT_LOG_ENTRIES,
  joinBytes,
  RelayDoc,
  type DocCheckpoint,
  type DocStorage,
} from "../packages/collab-core/src/crdt-relay";

/** In-memory `DocStorage` that records what the relay persisted. */
function memoryStorage(): DocStorage & {
  base: Uint8Array | null;
  log: Uint8Array[];
  checkpoint: DocCheckpoint | null;
} {
  const storage = {
    base: null as Uint8Array | null,
    log: [] as Uint8Array[],
    checkpoint: null as DocCheckpoint | null,
    load: () => ({ base: storage.base, log: [...storage.log] }),
    append: (update: Uint8Array) => {
      storage.log.push(update);
    },
    replace: (base: Uint8Array) => {
      storage.base = base;
      storage.log = [];
    },
    loadCheckpoint: () => storage.checkpoint,
    saveCheckpoint: (checkpoint: DocCheckpoint) => {
      storage.checkpoint = checkpoint;
    },
  };
  return storage;
}

const editor = { canEdit: true, isHost: false, lockedLayerIds: [] as string[] };

function project(name = "Shared") {
  return {
    projectName: name,
    layers: [
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ],
  };
}

/** A client document and the frames its next local write produces. */
function clientWrite(client: ProjectDoc, next: Record<string, unknown>) {
  const updates: Uint8Array[] = [];
  const listener = (update: Uint8Array) => updates.push(update);
  client.doc.on("update", listener);
  client.write(next, "local");
  client.doc.off("update", listener);
  return updates.flatMap((update) => splitUpdate(update, () => "id"));
}

describe("RelayDoc", () => {
  it("splits and joins stored bytes", () => {
    const bytes = new Uint8Array(2_500_000).map((_, i) => i & 255);
    const parts = chunkBytes(bytes);
    assert.equal(parts.length, 3);
    assert.deepEqual(joinBytes(parts), bytes);
    assert.deepEqual(chunkBytes(new Uint8Array(0)), [new Uint8Array(0)]);
  });

  it("migrates a legacy snapshot once and then loads from storage", () => {
    const storage = memoryStorage();
    let migrated = 0;
    const first = new RelayDoc({
      storage,
      legacySnapshot: () => project(),
      onMigrated: () => (migrated += 1),
    });
    assert.equal(migrated, 1);
    assert.ok(storage.base, "the migrated state is stored as the base");
    assert.ok(deepEqual(first.materialize(), project()));

    const reopened = new RelayDoc({
      storage,
      legacySnapshot: () => ({ projectName: "ignored" }),
      onMigrated: () => (migrated += 1),
    });
    assert.equal(migrated, 1);
    assert.ok(deepEqual(reopened.materialize(), project()));
  });

  it("applies, persists and announces a client update", () => {
    const storage = memoryStorage();
    const seen: string[] = [];
    const relay = new RelayDoc({ storage, onUpdate: (_u, origin) => seen.push(origin) });
    const client = new ProjectDoc();
    for (const frame of clientWrite(client, project())) {
      assert.deepEqual(relay.receive("alice", frame, editor), { status: "applied" });
    }
    assert.deepEqual(seen, ["alice"]);
    assert.equal(storage.log.length, 1);
    assert.ok(deepEqual(relay.materialize(), project()));
    assert.ok(relay.byteSize > 0);
  });

  it("answers a state vector with only the missing updates", () => {
    const relay = new RelayDoc({ storage: memoryStorage() });
    relay.writeSnapshot(project(), "host");
    const client = new ProjectDoc();
    const everything = relay.framesFor("", () => "id")!;
    for (const frame of everything) {
      Y.applyUpdate(client.doc, Buffer.from(frame.update, "base64"));
    }
    assert.ok(deepEqual(client.read(), project()));
    const vector = encodeBase64(Y.encodeStateVector(client.doc));
    const nothing = relay.framesFor(vector, () => "id")!;
    assert.equal(Buffer.from(nothing[0].update, "base64").length, 2, "an empty update");
    assert.equal(
      relay.framesFor("not base64!", () => "id"),
      null,
    );
  });

  it("refuses view-only senders, oversized documents and unreadable updates", () => {
    const relay = new RelayDoc({ storage: memoryStorage(), maxDocBytes: 1_000 });
    const client = new ProjectDoc();
    const [frame] = clientWrite(client, project());
    assert.equal(
      (relay.receive("v", frame, { ...editor, canEdit: false }) as { code: string }).code,
      "forbidden",
    );
    const big = clientWrite(client, { ...project(), projectName: "x".repeat(5_000) });
    assert.equal((relay.receive("e", big[0], editor) as { code: string }).code, "too-large");
    assert.equal(
      (
        relay.receive("e", { update: encodeBase64(new Uint8Array([9, 9, 9])) }, editor) as {
          code: string;
        }
      ).code,
      "resync",
    );
  });

  it("reverts a guest update that touches a locked layer, but not the host's", () => {
    const storage = memoryStorage();
    const relay = new RelayDoc({ storage });
    relay.writeSnapshot(project(), "host");
    const guest = new ProjectDoc();
    for (const frame of relay.framesFor("", () => "id")!) {
      Y.applyUpdate(guest.doc, Buffer.from(frame.update, "base64"));
    }
    const locked = { canEdit: true, isHost: false, lockedLayerIds: ["a"] };
    const renamed = {
      ...guest.read(),
      layers: [
        { id: "a", name: "Hijacked" },
        { id: "b", name: "B" },
      ],
    };
    const [frame] = clientWrite(guest, renamed);
    assert.deepEqual(relay.receive("guest", frame, locked), { status: "reverted", layerName: "A" });
    assert.equal((relay.materialize().layers as { name: string }[])[0].name, "A");

    const unlocked = clientWrite(guest, {
      ...guest.read(),
      layers: [
        { id: "a", name: "Hijacked" },
        { id: "b", name: "B2" },
      ],
    });
    // Only the unlocked layer changed in this update, so it goes through, and
    // the earlier refused rename stays refused.
    assert.equal(relay.receive("guest", unlocked[0], locked).status, "applied");
    assert.deepEqual(
      (relay.materialize().layers as { name: string }[]).map((l) => l.name),
      ["A", "B2"],
    );

    const host = new ProjectDoc();
    Y.applyUpdate(host.doc, Y.encodeStateAsUpdate(relay.project.doc));
    const [hostFrame] = clientWrite(host, {
      ...host.read(),
      layers: [
        { id: "a", name: "Host rename" },
        { id: "b", name: "B" },
      ],
    });
    assert.equal(relay.receive("host", hostFrame, { ...locked, isHost: true }).status, "applied");
    assert.equal((relay.materialize().layers as { name: string }[])[0].name, "Host rename");
  });

  it("drops updates whose dependencies never arrived and asks for a resync", () => {
    const relay = new RelayDoc({ storage: memoryStorage() });
    const client = new ProjectDoc();
    clientWrite(client, project());
    // Only the second edit, without the first it builds on.
    const [second] = clientWrite(client, { ...client.read(), projectName: "Later" });
    assert.equal((relay.receive("c", second, editor) as { code: string }).code, "resync");
    const store = relay.project.doc.store as unknown as { pendingStructs: unknown };
    assert.equal(store.pendingStructs, null);
    assert.equal(relay.byteSize, 0);
  });

  it("loads past a corrupt stored row instead of locking the session", () => {
    const storage = memoryStorage();
    const first = new RelayDoc({ storage });
    first.writeSnapshot(project(), "host");
    storage.log.push(new Uint8Array([255, 1, 2, 3]));
    const warn = console.warn;
    console.warn = () => {};
    try {
      const reopened = new RelayDoc({ storage });
      assert.ok(deepEqual(reopened.materialize(), project()));
    } finally {
      console.warn = warn;
    }
  });

  it("accepts comments in the seed of an empty session", () => {
    const relay = new RelayDoc({ storage: memoryStorage() });
    const client = new ProjectDoc();
    const [frame] = clientWrite(client, { ...project(), comments: [{ id: "seeded" }] });
    // A guest writing first may not plant comments...
    const guestRelay = new RelayDoc({ storage: memoryStorage() });
    guestRelay.receive("guest", frame, editor);
    assert.equal(guestRelay.project.fields.get("comments"), undefined);
    // ...but the host's seed carries them.
    relay.receive("host", frame, { ...editor, isHost: true });
    assert.deepEqual(relay.project.fields.get("comments"), [{ id: "seeded" }]);
  });

  it("undoes a client update to the relay-owned comment list", () => {
    const relay = new RelayDoc({ storage: memoryStorage() });
    relay.setField("comments", [{ id: "c1" }]);
    const client = new ProjectDoc();
    Y.applyUpdate(client.doc, Y.encodeStateAsUpdate(relay.project.doc));
    const updates: Uint8Array[] = [];
    client.doc.on("update", (u: Uint8Array) => updates.push(u));
    client.doc.transact(() => client.fields.set("comments", [{ id: "forged" }]));
    const [frame] = splitUpdate(updates[0], () => "id");
    relay.receive("c", frame, editor);
    assert.deepEqual(relay.project.fields.get("comments"), [{ id: "c1" }]);
  });

  it("compacts the log into a base state once it grows and writes a compact Y.Snapshot checkpoint", () => {
    const storage = memoryStorage();
    let rev = 0;
    const relay = new RelayDoc({
      storage,
      onUpdate: () => {
        rev += 1;
      },
      getRev: () => rev,
    });
    for (let i = 0; i < DOC_COMPACT_LOG_ENTRIES + 5; i += 1) {
      relay.setField("projectName", `Rev ${i}`);
    }
    assert.ok(storage.base);
    assert.ok(storage.log.length < DOC_COMPACT_LOG_ENTRIES);
    assert.ok(storage.checkpoint, "compaction persisted a compact Y.Snapshot checkpoint");
    assert.ok(storage.checkpoint.snapshot.length > 0);
    assert.ok(
      storage.checkpoint.snapshot.length < storage.base.length,
      "Y.Snapshot marker is more compact than the full base update",
    );
    const decoded = Y.decodeSnapshot(storage.checkpoint.snapshot);
    assert.ok(decoded.sv.size > 0);

    const stats = relay.getDocStats();
    assert.equal(stats.hasDocument, true);
    assert.ok(stats.compactionCount >= 1);
    assert.equal(stats.checkpoint?.ySnapshotBytes, storage.checkpoint.snapshot.length);
    assert.equal(stats.checkpoint?.baseBytes, storage.base.length);

    // A second explicit compaction increments compactionCount and persists it.
    const countBefore = stats.compactionCount;
    relay.compact(rev);
    assert.equal(relay.getDocStats().compactionCount, countBefore + 1);
    assert.equal(storage.checkpoint.compactionCount, countBefore + 1);

    const reopened = new RelayDoc({ storage });
    assert.equal(reopened.materialize().projectName, `Rev ${DOC_COMPACT_LOG_ENTRIES + 4}`);
    assert.ok(reopened.getCheckpoint(), "checkpoint reloads from storage");
    assert.equal(reopened.getDocStats().compactionCount, countBefore + 1);
    assert.equal(
      reopened.getDocStats().checkpoint?.ySnapshotBytes,
      storage.checkpoint.snapshot.length,
    );
  });

  it("encodes JSON and binary snapshots that reconstruct the exact project", () => {
    const storage = memoryStorage();
    const relay = new RelayDoc({ storage });
    relay.writeSnapshot(project("Checkpoint Map"), "host");

    const snap = relay.encodeSnapshot({ rev: 3, now: 123456, compact: true });
    assert.equal(snap.encoding, "yjs-update-v1");
    assert.equal(snap.rev, 3);
    assert.equal(snap.createdAt, 123456);
    assert.ok(snap.byteLength > 0);
    assert.ok(snap.ySnapshotBytes > 0);
    assert.ok(deepEqual(snap.project, project("Checkpoint Map")));
    assert.ok(storage.checkpoint, "compact: true creates a checkpoint");

    // Reconstruct from JSON base64 update.
    const fromJson = new ProjectDoc();
    Y.applyUpdate(fromJson.doc, Buffer.from(snap.update, "base64"));
    assert.ok(deepEqual(fromJson.read(), project("Checkpoint Map")));

    // Reconstruct from raw binary update.
    const binary = relay.encodeBinarySnapshot();
    const fromBin = new ProjectDoc();
    Y.applyUpdate(fromBin.doc, binary);
    assert.ok(deepEqual(fromBin.read(), project("Checkpoint Map")));

    // Compact Y.Snapshot decodes cleanly.
    const ySnap = Y.decodeSnapshot(Buffer.from(snap.ySnapshot, "base64"));
    assert.ok(ySnap.sv.size > 0);
  });

  it("commits base and checkpoint atomically and keeps in-memory stats unchanged if storage.replace throws", () => {
    const storage = memoryStorage();
    let failReplace = false;
    let replaceWithCheckpointCalls = 0;
    const atomicStorage = {
      ...storage,
      replace(base: Uint8Array, checkpoint?: NonNullable<typeof storage.checkpoint>) {
        if (failReplace) throw new Error("disk full");
        if (checkpoint) replaceWithCheckpointCalls += 1;
        storage.base = base;
        storage.log.length = 0;
        if (checkpoint) storage.checkpoint = checkpoint;
      },
    };
    const relay = new RelayDoc({ storage: atomicStorage });
    relay.writeSnapshot(project("Before Failure"), "host");
    const statsBefore = relay.getDocStats();
    assert.equal(statsBefore.compactionCount, 0);
    assert.equal(statsBefore.checkpoint, null);
    assert.ok(statsBefore.logEntries > 0);

    // Failed compaction must not mutate compactionCount, checkpoint, or byte counters.
    failReplace = true;
    assert.throws(() => relay.compact(1), /disk full/);
    assert.deepEqual(relay.getDocStats(), statsBefore);
    assert.equal(storage.loadCheckpoint?.(), null);

    // Subsequent compaction commits base + checkpoint together in replace().
    failReplace = false;
    relay.compact(1);
    assert.equal(replaceWithCheckpointCalls, 1);
    const statsAfter = relay.getDocStats();
    assert.equal(statsAfter.compactionCount, 1);
    assert.equal(statsAfter.logEntries, 0);
    assert.ok(statsAfter.checkpoint);
    assert.equal(storage.loadCheckpoint?.()?.compactionCount, 1);
  });

  it("buffers updates during receive so peers never see unauthorized locked-layer or protected-field state", () => {
    const storage = memoryStorage();
    const emitted: { update: Uint8Array; origin: string; materialized: Record<string, unknown> }[] =
      [];
    const relay = new RelayDoc({
      storage,
      onUpdate: (update, origin) => {
        emitted.push({ update, origin, materialized: relay.materialize() });
      },
    });
    relay.writeSnapshot(project(), "host");
    relay.setField("comments", [{ id: "c1", body: "Verified" }]);

    const observer = new ProjectDoc();
    const guest = new ProjectDoc();
    for (const frame of relay.framesFor("", () => "id")!) {
      const bytes = Buffer.from(frame.update, "base64");
      Y.applyUpdate(observer.doc, bytes);
      Y.applyUpdate(guest.doc, bytes);
    }

    // 1. Guest attempts to modify a locked layer: onUpdate must fire only once
    // after undo completes, and applying it to observer must never expose "Hijacked".
    emitted.length = 0;
    const logBeforeLock = storage.log.length;
    const [lockedFrame] = clientWrite(guest, {
      ...guest.read(),
      layers: [
        { id: "a", name: "Hijacked" },
        { id: "b", name: "B" },
      ],
    });
    const observedNames: string[] = [];
    observer.layers.observeDeep(() => {
      const a = observer.layers.get("a");
      if (a instanceof Y.Map) observedNames.push(String(a.get("name")));
    });

    const lockRes = relay.receive("guest", lockedFrame, {
      canEdit: true,
      isHost: false,
      lockedLayerIds: ["a"],
    });
    assert.deepEqual(lockRes, { status: "reverted", layerName: "A" });
    assert.equal(emitted.length, 1, "buffered revert emits a single merged update");
    assert.equal(
      storage.log.length,
      logBeforeLock + 1,
      "buffered revert persists one merged entry",
    );
    assert.equal(emitted[0].origin, "relay");
    assert.equal((emitted[0].materialized.layers as { name: string }[])[0].name, "A");

    Y.applyUpdate(observer.doc, emitted[0].update);
    assert.ok(!observedNames.includes("Hijacked"), "observer never sees unauthorized layer name");
    assert.equal((observer.read().layers as { name: string }[])[0].name, "A");

    // Sender applies the relay-origin update and reverts its local doc cleanly.
    Y.applyUpdate(guest.doc, emitted[0].update);
    assert.equal((guest.read().layers as { name: string }[])[0].name, "A");

    // 2. Guest attempts to tamper with protected comments while editing projectName:
    // onUpdate must emit once with the restored comments and authorized name change.
    emitted.length = 0;
    const logBeforeComment = storage.log.length;
    const guestUpdates: Uint8Array[] = [];
    const listener = (u: Uint8Array) => guestUpdates.push(u);
    guest.doc.on("update", listener);
    guest.doc.transact(() => {
      guest.fields.set("projectName", "Updated Name");
      guest.fields.set("comments", [{ id: "forged" }]);
    });
    guest.doc.off("update", listener);
    const [tamperFrame] = splitUpdate(guestUpdates[0], () => "id");

    const observedComments: unknown[] = [];
    observer.fields.observe(() => {
      observedComments.push(observer.fields.get("comments"));
    });
    const tamperRes = relay.receive("guest", tamperFrame, editor);
    assert.deepEqual(tamperRes, { status: "applied" });
    assert.equal(
      emitted.length,
      1,
      "buffered protected-field restore emits a single merged update",
    );
    assert.equal(storage.log.length, logBeforeComment + 1);
    assert.equal(emitted[0].origin, "relay");
    assert.deepEqual(emitted[0].materialized.comments, [{ id: "c1", body: "Verified" }]);
    assert.equal(emitted[0].materialized.projectName, "Updated Name");

    Y.applyUpdate(observer.doc, emitted[0].update);
    assert.ok(
      observedComments.every((c) => Array.isArray(c) && (c as { id: string }[])[0]?.id === "c1"),
      "observer never sees forged comments",
    );
    assert.equal(observer.read().projectName, "Updated Name");
  });

  it("restores a Y.Map-typed protected field without throwing and keeps authorized edits", () => {
    const storage = memoryStorage();
    const emitted: { update: Uint8Array; origin: string }[] = [];
    const relay = new RelayDoc({
      storage,
      onUpdate: (update, origin) => {
        emitted.push({ update, origin });
      },
    });
    // Host seeds comments as a Y.Map in an empty session.
    const host = new ProjectDoc();
    const hostUpdates: Uint8Array[] = [];
    host.doc.on("update", (u: Uint8Array) => hostUpdates.push(u));
    host.doc.transact(() => {
      host.fields.set("projectName", "Initial");
      const commentMap = new Y.Map<unknown>();
      commentMap.set("id", "seeded-map");
      host.fields.set("comments", commentMap);
    });
    const [seedFrame] = splitUpdate(hostUpdates[0], () => "seed");
    assert.deepEqual(relay.receive("host", seedFrame, { ...editor, isHost: true }), {
      status: "applied",
    });

    const guest = new ProjectDoc();
    Y.applyUpdate(guest.doc, Y.encodeStateAsUpdate(relay.project.doc));
    const guestUpdates: Uint8Array[] = [];
    guest.doc.on("update", (u: Uint8Array) => guestUpdates.push(u));
    guest.doc.transact(() => {
      guest.fields.set("projectName", "Authorized Rename");
      guest.fields.set("comments", [{ id: "forged" }]);
    });
    const [tamperFrame] = splitUpdate(guestUpdates[0], () => "tamper");

    emitted.length = 0;
    const logBefore = storage.log.length;
    assert.deepEqual(relay.receive("guest", tamperFrame, editor), { status: "applied" });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].origin, "relay");
    assert.equal(storage.log.length, logBefore + 1);
    assert.equal(relay.materialize().projectName, "Authorized Rename");
    assert.deepEqual(relay.materialize().comments, { id: "seeded-map" });
  });

  it("reverts or rejects partially applied unreadable updates without broadcasting corrupt state", () => {
    const storage = memoryStorage();
    const emitted: { update: Uint8Array; origin: string }[] = [];
    const relay = new RelayDoc({
      storage,
      onUpdate: (update, origin) => emitted.push({ update, origin }),
    });
    relay.writeSnapshot(project("Initial"), "host");

    const observer = new ProjectDoc();
    const sender = new ProjectDoc();
    for (const frame of relay.framesFor("", () => "id")!) {
      const bytes = Buffer.from(frame.update, "base64");
      Y.applyUpdate(observer.doc, bytes);
      Y.applyUpdate(sender.doc, bytes);
    }

    // 1. Corrupt deleteSet after valid structs throws partway in Y.applyUpdate.
    emitted.length = 0;
    const logBeforeCorrupt = storage.log.length;
    const corruptClient = new ProjectDoc();
    corruptClient.fields.set("projectName", "Corrupt");
    const badDs = new Uint8Array(Y.encodeStateAsUpdate(corruptClient.doc));
    badDs[badDs.length - 1] = 5;
    const badDsRes = relay.receive("bad", { update: encodeBase64(badDs) }, editor);
    assert.equal(badDsRes.status, "error");
    assert.equal((badDsRes as { code: string }).code, "resync");
    assert.equal(relay.materialize().projectName, "Initial");
    assert.equal(emitted.length, 0);
    assert.equal(storage.log.length, logBeforeCorrupt);

    // 2. Merged update with one applicable edit and one missing-dependency edit
    // (leaves pendingStructs non-null) must revert even when no layers are locked.
    emitted.length = 0;
    const validUpdates: Uint8Array[] = [];
    sender.doc.on("update", (u: Uint8Array) => validUpdates.push(u));
    sender.fields.set("projectName", "Partial");
    const orphan = new ProjectDoc();
    orphan.fields.set("step", 1);
    const orphanSv = Y.encodeStateVector(orphan.doc);
    orphan.fields.set("step", 2);
    const missingDep = Y.encodeStateAsUpdate(orphan.doc, orphanSv);
    const partialCombined = Y.mergeUpdates([validUpdates[0], missingDep]);

    const observedNames: unknown[] = [];
    observer.fields.observe(() => {
      observedNames.push(observer.fields.get("projectName"));
    });
    const pendingRes = relay.receive("bad", { update: encodeBase64(partialCombined) }, editor);
    assert.equal(pendingRes.status, "error");
    assert.equal((pendingRes as { code: string }).code, "resync");
    assert.equal(relay.materialize().projectName, "Initial");
    const store = relay.project.doc.store as unknown as {
      pendingStructs: unknown;
      pendingDs: unknown;
    };
    assert.equal(store.pendingStructs, null);
    assert.equal(store.pendingDs, null);
    for (const entry of emitted) {
      Y.applyUpdate(observer.doc, entry.update);
    }
    assert.ok(!observedNames.includes("Partial"), "observer must never see partially applied edit");
    assert.equal(observer.read().projectName, "Initial");

    // Subsequent relay writes still synchronize cleanly to observer without stalling.
    emitted.length = 0;
    relay.setField("comments", [{ id: "after-resync" }]);
    assert.equal(emitted.length, 1);
    Y.applyUpdate(observer.doc, emitted[0].update);
    assert.deepEqual(observer.read().comments, [{ id: "after-resync" }]);

    // 3. Partially applied unreadable update touching a locked layer must return
    // `error/resync` rather than overwriting it with `reverted`.
    const guest = new ProjectDoc();
    Y.applyUpdate(guest.doc, Y.encodeStateAsUpdate(relay.project.doc));
    const guestUpdates: Uint8Array[] = [];
    guest.doc.on("update", (u: Uint8Array) => guestUpdates.push(u));
    guest.write(
      {
        ...guest.read(),
        layers: [
          { id: "a", name: "HijackedPartial" },
          { id: "b", name: "B" },
        ],
      },
      "local",
    );
    const lockedPartial = Y.mergeUpdates([guestUpdates[0], missingDep]);
    const lockedRes = relay.receive(
      "guest",
      { update: encodeBase64(lockedPartial) },
      {
        canEdit: true,
        isHost: false,
        lockedLayerIds: ["a"],
      },
    );
    assert.equal(lockedRes.status, "error");
    assert.equal((lockedRes as { code: string }).code, "resync");
    assert.equal((relay.materialize().layers as { name: string }[])[0].name, "A");
  });

  it("persists history-only clock advances from unreadable updates so later edits survive restart and sync", () => {
    const storage = memoryStorage();
    const emitted: { update: Uint8Array; origin: string }[] = [];
    const relay = new RelayDoc({
      storage,
      onUpdate: (update, origin) => emitted.push({ update, origin }),
    });
    relay.writeSnapshot(project("Initial"), "host");

    const observer = new ProjectDoc();
    const sender = new ProjectDoc();
    for (const frame of relay.framesFor("", () => "id")!) {
      const bytes = Buffer.from(frame.update, "base64");
      Y.applyUpdate(observer.doc, bytes);
      Y.applyUpdate(sender.doc, bytes);
    }

    // Relay deletes layer `a` before sender submits a late edit to layer `a`.
    emitted.length = 0;
    relay.writeSnapshot(
      {
        projectName: "Initial",
        layers: [{ id: "b", name: "B" }],
      },
      "host",
    );
    for (const entry of emitted) Y.applyUpdate(observer.doc, entry.update);

    // Sender edits the already-deleted layer `a` and merges it with an edit
    // whose dependency is missing: the late edit integrates into Yjs history
    // without creating an UndoManager entry.
    const lateEdits: Uint8Array[] = [];
    sender.doc.on("update", (u: Uint8Array) => lateEdits.push(u));
    const layerA = sender.layers.get("a");
    assert.ok(layerA instanceof Y.Map);
    sender.doc.transact(() => layerA.set("name", "LateEditOnDeletedLayer"), "local");
    const orphan = new ProjectDoc();
    orphan.fields.set("step", 1);
    const orphanSv = Y.encodeStateVector(orphan.doc);
    orphan.fields.set("step", 2);
    const missingDep = Y.encodeStateAsUpdate(orphan.doc, orphanSv);

    emitted.length = 0;
    const historyOnlyRes = relay.receive(
      "sender",
      { update: encodeBase64(Y.mergeUpdates([lateEdits[0], missingDep])) },
      editor,
    );
    assert.equal(historyOnlyRes.status, "error");
    assert.equal((historyOnlyRes as { code: string }).code, "resync");
    for (const entry of emitted) Y.applyUpdate(observer.doc, entry.update);

    // Sender resyncs from the relay, then submits a valid top-level edit that
    // builds on its advanced Yjs clock.
    for (const frame of relay.framesFor("", () => "resync")!) {
      Y.applyUpdate(sender.doc, Buffer.from(frame.update, "base64"));
    }
    const followUp: Uint8Array[] = [];
    const onFollowUp = (u: Uint8Array) => followUp.push(u);
    sender.doc.on("update", onFollowUp);
    sender.fields.set("projectName", "AfterResync");
    sender.doc.off("update", onFollowUp);

    emitted.length = 0;
    const accepted = relay.receive("sender", { update: encodeBase64(followUp[0]) }, editor);
    assert.deepEqual(accepted, { status: "applied" });
    assert.equal(relay.materialize().projectName, "AfterResync");
    for (const entry of emitted) Y.applyUpdate(observer.doc, entry.update);

    // Both the live observer and a relay reopened from uncompacted storage
    // must contain the accepted edit without stalled pending structs.
    assert.equal(observer.read().projectName, "AfterResync");
    assert.equal(
      (observer.doc.store as unknown as { pendingStructs: unknown }).pendingStructs,
      null,
    );
    const reopened = new RelayDoc({ storage });
    assert.equal(reopened.materialize().projectName, "AfterResync");
    assert.equal(
      (reopened.project.doc.store as unknown as { pendingStructs: unknown }).pendingStructs,
      null,
    );
  });
});
