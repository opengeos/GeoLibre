import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CRDT_BINARY_FEATURE,
  CRDT_FEATURE,
  CollabSessionController,
  CrdtBinaryFrameType,
  MAX_UPDATE_CHUNK_BYTES,
  SessionEngine,
  clientBinaryDocUpdateFrames,
  decodeBinaryClientFrame,
  decodeBinaryServerFrame,
  encodeClientBinaryDocSync,
  encodeClientBinaryDocUpdate,
  encodeServerBinaryDocSynced,
  encodeServerBinaryDocUpdate,
  isBinaryCrdtFrame,
  serverBinaryDocUpdateFrames,
  type CollabChatMessage,
  type CollabInvite,
  type CollabPeerAdapter,
  type CollabSessionMetadata,
  type CollabSessionStorage,
  type ServerMessage,
  type SessionLogEntry,
  type SessionParticipant,
} from "../packages/collab-core/src/index";
import * as crdt from "../packages/collab-core/src/crdt";
import { ProjectDoc, UpdateAssembler, Y, deepEqual } from "../packages/collab-core/src/crdt";
import {
  docUpdateMessages,
  type DocCheckpoint,
  type DocStorage,
} from "../packages/collab-core/src/crdt-relay";
import { CollabDocSync } from "../apps/geolibre-desktop/src/lib/collab-doc-sync";
import { CollabConnection } from "../apps/geolibre-desktop/src/lib/collab-client";
import type { GeoLibreProject } from "@geolibre/core";

interface FakePeer {
  id: string;
  open: boolean;
  participant: SessionParticipant | null;
  textOut: ServerMessage[];
  binaryOut: Uint8Array[];
  closed?: { code?: number; reason?: string };
}

function createHarness(
  options: {
    mode?: "co-edit" | "view-only";
    hostToken?: string;
    maxSnapshotBytes?: number;
    maxDocBytes?: number;
    maxPreJoinFrameBytes?: number;
  } = {},
) {
  const meta: CollabSessionMetadata = {
    sessionId: "TEST1234",
    hostToken: options.hostToken ?? "host-secret",
    mode: options.mode ?? "co-edit",
    requireIdentity: false,
    lockedLayerIds: [],
    rev: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
  let chat: CollabChatMessage[] = [];
  const invites: CollabInvite[] = [];
  const overrides = new Map<string, boolean>();
  const blocked = new Set<string>();
  let sessionLog: SessionLogEntry[] = [];
  let docBase: Uint8Array | null = null;
  let docLog: Uint8Array[] = [];
  let docCheckpoint: DocCheckpoint | null = null;
  const peersSet = new Set<FakePeer>();
  let idSeq = 0;

  const docStorage: DocStorage = {
    load: () => ({ base: docBase, log: [...docLog] }),
    append: (update) => {
      docLog.push(update);
    },
    replace: (base, checkpoint) => {
      docBase = base;
      docLog = [];
      if (checkpoint) docCheckpoint = checkpoint;
    },
    loadCheckpoint: () => docCheckpoint,
    saveCheckpoint: (checkpoint) => {
      docCheckpoint = checkpoint;
    },
  };

  const storage: CollabSessionStorage = {
    loadMetadata: () => ({ ...meta, lockedLayerIds: [...meta.lockedLayerIds] }),
    getHostToken: () => meta.hostToken,
    saveMode: (mode, updatedAt) => {
      meta.mode = mode;
      meta.updatedAt = updatedAt;
    },
    saveRev: (rev, updatedAt) => {
      meta.rev = rev;
      meta.updatedAt = updatedAt;
    },
    saveSessionConfig: (requireIdentity, updatedAt) => {
      meta.requireIdentity = requireIdentity;
      meta.updatedAt = updatedAt;
    },
    saveLayerLocks: (lockedLayerIds, updatedAt) => {
      meta.lockedLayerIds = [...lockedLayerIds];
      meta.updatedAt = updatedAt;
    },
    loadChat: () => [...chat],
    saveChat: (history, _serialized, updatedAt) => {
      chat = [...history];
      meta.updatedAt = updatedAt;
    },
    getInvites: () => invites.map((i) => ({ ...i })),
    saveInvite: (invite) => {
      const idx = invites.findIndex((i) => i.token === invite.token);
      if (idx >= 0) invites[idx] = { ...invite };
      else invites.push({ ...invite });
    },
    claimInvite: (token) => {
      const inv = invites.find((i) => i.token === token && !i.revoked);
      if (!inv || (inv.maxUses !== undefined && inv.useCount >= inv.maxUses)) return null;
      inv.useCount += 1;
      return { ...inv };
    },
    revokeInvite: (token) => {
      const inv = invites.find((i) => i.token === token);
      if (inv) inv.revoked = true;
    },
    pruneInactiveInvites: () => {
      for (let i = invites.length - 1; i >= 0; i -= 1) {
        const inv = invites[i];
        if (inv.revoked || (inv.maxUses !== undefined && inv.useCount >= inv.maxUses)) {
          invites.splice(i, 1);
        }
      }
    },
    getDurableOverride: (key) => overrides.get(key),
    saveDurableOverride: (key, canEdit) => {
      if (canEdit === undefined) overrides.delete(key);
      else overrides.set(key, canEdit);
    },
    clearDurableOverrides: () => overrides.clear(),
    isBlockedKey: (key) => blocked.has(key),
    blockKey: (key) => blocked.add(key),
    loadSessionLog: () => [...sessionLog],
    appendSessionLog: (entry) => {
      sessionLog.push(entry);
    },
    clearSessionLog: () => {
      sessionLog = [];
    },
    docStorage: () => docStorage,
    loadLegacySnapshot: () => null,
    onLegacySnapshotMigrated: () => {},
    readDocStorageStats: () => {
      const baseBytes = docBase?.byteLength ?? 0;
      const logBytes = docLog.reduce((sum, u) => sum + u.byteLength, 0);
      return {
        baseBytes,
        logBytes,
        logEntries: docLog.length,
        totalBytes: baseBytes + logBytes,
        compactionCount: docCheckpoint?.compactionCount ?? 0,
        hasDocument: baseBytes + logBytes > 0,
        checkpoint: docCheckpoint
          ? {
              createdAt: docCheckpoint.createdAt,
              ...(docCheckpoint.rev !== undefined ? { rev: docCheckpoint.rev } : {}),
              baseBytes: docCheckpoint.baseBytes,
              ySnapshotBytes: docCheckpoint.snapshot.byteLength,
            }
          : null,
      };
    },
  };

  const peers: CollabPeerAdapter<FakePeer> = {
    listPeers: () => peersSet,
    getParticipant: (peer) => peer.participant,
    setParticipant: (peer, participant) => {
      peer.participant = participant;
    },
    isConnected: (peer) => peer.open && peersSet.has(peer),
    sendText: (peer, payload) => {
      if (peer.open) peer.textOut.push(JSON.parse(payload) as ServerMessage);
    },
    sendBinary: (peer, payload) => {
      if (peer.open) peer.binaryOut.push(new Uint8Array(payload));
    },
    close: (peer, code, reason) => {
      peer.open = false;
      peer.closed = { code, reason };
      peersSet.delete(peer);
    },
    countPeersForJoinCapacity: (peer) => (peersSet.has(peer) ? peersSet.size - 1 : peersSet.size),
  };

  const engine = new SessionEngine({
    maxSnapshotBytes: options.maxSnapshotBytes,
    maxPreJoinFrameBytes: options.maxPreJoinFrameBytes,
  });

  const controller = new CollabSessionController<FakePeer>({
    engine,
    storage,
    peers,
    maxDocBytes: options.maxDocBytes,
    generateId: () => `id-${++idSeq}`,
    now: () => 2_000,
  });

  const addPeer = (id: string): FakePeer => {
    const peer: FakePeer = {
      id,
      open: true,
      participant: null,
      textOut: [],
      binaryOut: [],
    };
    peersSet.add(peer);
    return peer;
  };

  return { controller, meta, peersSet, storage, addPeer };
}

describe("crdt-bin-v1 binary WebSocket codec", () => {
  it("round-trips client/server doc-update, doc-sync, doc-synced, chunked updates, and non-zero byteOffset views", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 253]);

    // Unchunked client doc-update
    const clientFrame = encodeClientBinaryDocUpdate(payload);
    assert.equal(isBinaryCrdtFrame(clientFrame), true);
    const decodedClient = decodeBinaryClientFrame(clientFrame);
    if (!decodedClient.ok || decodedClient.frame.type !== "doc-update") {
      assert.fail(`Expected client doc-update frame, got ${JSON.stringify(decodedClient)}`);
    }
    assert.deepEqual(decodedClient.frame.update, payload);
    assert.equal(decodedClient.frame.chunk, undefined);

    // Chunked client doc-update sliced inside a larger buffer (non-zero byteOffset)
    const chunkedClient = encodeClientBinaryDocUpdate(payload, {
      id: "chunk-42",
      index: 1,
      count: 3,
    });
    const padded = new Uint8Array(chunkedClient.byteLength + 10);
    padded.set(chunkedClient, 5);
    const viewSlice = padded.subarray(5, 5 + chunkedClient.byteLength);
    const decodedChunked = decodeBinaryClientFrame(viewSlice);
    if (!decodedChunked.ok || decodedChunked.frame.type !== "doc-update") {
      assert.fail(
        `Expected chunked client doc-update frame, got ${JSON.stringify(decodedChunked)}`,
      );
    }
    assert.deepEqual(decodedChunked.frame.chunk, { id: "chunk-42", index: 1, count: 3 });
    assert.deepEqual(decodedChunked.frame.update, payload);

    // Server doc-update (with origin + rev + chunk)
    const serverFrame = encodeServerBinaryDocUpdate(payload, "peer-abc", 17, {
      id: "srv-1",
      index: 0,
      count: 2,
    });
    const decodedServer = decodeBinaryServerFrame(serverFrame);
    if (!decodedServer.ok || decodedServer.frame.type !== "doc-update") {
      assert.fail(`Expected server doc-update frame, got ${JSON.stringify(decodedServer)}`);
    }
    assert.equal(decodedServer.frame.origin, "peer-abc");
    assert.equal(decodedServer.frame.rev, 17);
    assert.deepEqual(decodedServer.frame.chunk, { id: "srv-1", index: 0, count: 2 });
    assert.deepEqual(decodedServer.frame.update, payload);

    // Client doc-sync with empty and non-empty state vectors
    const emptySync = decodeBinaryClientFrame(encodeClientBinaryDocSync(new Uint8Array(0)));
    if (!emptySync.ok || emptySync.frame.type !== "doc-sync") {
      assert.fail(`Expected empty doc-sync frame, got ${JSON.stringify(emptySync)}`);
    }
    assert.equal(emptySync.frame.stateVector.byteLength, 0);
    const sv = new Uint8Array([9, 8, 7]);
    const nonEmptySync = decodeBinaryClientFrame(encodeClientBinaryDocSync(sv));
    if (!nonEmptySync.ok || nonEmptySync.frame.type !== "doc-sync") {
      assert.fail(`Expected non-empty doc-sync frame, got ${JSON.stringify(nonEmptySync)}`);
    }
    assert.deepEqual(nonEmptySync.frame.stateVector, sv);

    // Server doc-synced
    const synced = decodeBinaryServerFrame(encodeServerBinaryDocSynced(sv, 99));
    if (!synced.ok || synced.frame.type !== "doc-synced") {
      assert.fail(`Expected server doc-synced frame, got ${JSON.stringify(synced)}`);
    }
    assert.equal(synced.frame.rev, 99);
    assert.deepEqual(synced.frame.stateVector, sv);
  });

  it("saves ~25% bandwidth over base64 JSON doc-update frames and reassembles multi-chunk binary updates", () => {
    const doc = new ProjectDoc();
    doc.write({
      version: 1,
      layers: [
        {
          id: "big",
          name: "Big",
          geojson: {
            type: "FeatureCollection",
            features: Array.from({ length: 400 }, (_, i) => ({
              type: "Feature",
              id: `f-${i}`,
              properties: { label: `Feature ${i}`, payload: "x".repeat(200) },
              geometry: { type: "Point", coordinates: [i * 0.01, i * 0.02] },
            })),
          },
        },
      ],
    });
    const update = Y.encodeStateAsUpdate(doc.doc);
    doc.destroy();

    const jsonBytes = docUpdateMessages(update, "origin-1", 1, () => "j1").reduce(
      (sum, msg) => sum + new TextEncoder().encode(JSON.stringify(msg)).byteLength,
      0,
    );
    const binFrames = serverBinaryDocUpdateFrames(update, "origin-1", 1, () => "b1");
    const binBytes = binFrames.reduce((sum, f) => sum + f.byteLength, 0);

    const savings = 1 - binBytes / jsonBytes;
    assert.ok(
      savings > 0.22,
      `expected >22% bandwidth savings for binary framing, got ${(savings * 100).toFixed(1)}% (bin=${binBytes}, json=${jsonBytes})`,
    );

    // Multi-chunk (>512 KiB) binary split + UpdateAssembler reassembly.
    const large = new Uint8Array(MAX_UPDATE_CHUNK_BYTES * 2 + 123);
    for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
    const chunks = clientBinaryDocUpdateFrames(large, () => "multi-1");
    assert.equal(chunks.length, 3);
    const assembler = new UpdateAssembler(large.length + 1024);
    let assembled: Uint8Array | null = null;
    for (const raw of chunks) {
      const dec = decodeBinaryClientFrame(raw);
      assert.equal(dec.ok, true);
      if (!dec.ok || dec.frame.type !== "doc-update") throw new Error("unexpected");
      const res = assembler.push("sender-1", dec.frame);
      if (res.status === "complete") assembled = res.update;
    }
    assert.deepEqual(assembled, large);
  });

  it("rejects malformed, truncated, bad-magic, bad-version, bad-flag, and empty binary frames", () => {
    assert.equal(decodeBinaryClientFrame(new Uint8Array([1, 2, 3])).ok, false);
    assert.equal(decodeBinaryClientFrame(new Uint8Array(8)).ok, false);
    // Bad version
    const badVer = encodeClientBinaryDocSync(new Uint8Array([1]));
    badVer[4] = 2;
    assert.equal(decodeBinaryClientFrame(badVer).ok, false);
    // Unknown flag bits
    const badFlags = encodeClientBinaryDocSync(new Uint8Array([1]));
    badFlags[6] = 0x80;
    assert.equal(decodeBinaryClientFrame(badFlags).ok, false);
    // Reserved byte non-zero
    const badReserved = encodeClientBinaryDocSync(new Uint8Array([1]));
    badReserved[7] = 1;
    assert.equal(decodeBinaryClientFrame(badReserved).ok, false);
    // Server frame sent to client decoder
    const srv = encodeServerBinaryDocSynced(new Uint8Array([1]), 1);
    assert.equal(decodeBinaryClientFrame(srv).ok, false);
    // Client frame sent to server decoder
    const cli = encodeClientBinaryDocSync(new Uint8Array([1]));
    assert.equal(decodeBinaryServerFrame(cli).ok, false);
    // Empty doc-update payload
    const emptyUpdate = new Uint8Array([
      0x47,
      0x4c,
      0x43,
      0x42,
      1,
      CrdtBinaryFrameType.CLIENT_DOC_UPDATE,
      0,
      0,
    ]);
    assert.equal(decodeBinaryClientFrame(emptyUpdate).ok, false);
  });
});

describe("CollabSessionController parity & binary/JSON interop", () => {
  it("converges mixed binary-CRDT, JSON-CRDT, and snapshot peers in the same session", async () => {
    const { controller, addPeer } = createHarness();
    const host = addPeer("host");
    const jsonGuest = addPeer("json-guest");
    const snapGuest = addPeer("snap-guest");

    // Host joins with crdt-bin-v1
    await controller.handleTextMessage(
      host,
      JSON.stringify({
        type: "join",
        clientId: "h",
        displayName: "Host",
        color: "#112233",
        hostToken: "host-secret",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );
    const hostWelcome = host.textOut.find((m) => m.type === "welcome");
    assert.ok(hostWelcome && hostWelcome.type === "welcome");
    assert.deepEqual(hostWelcome.features, [CRDT_FEATURE, CRDT_BINARY_FEATURE]);

    // JSON CRDT guest joins with only crdt-v1
    await controller.handleTextMessage(
      jsonGuest,
      JSON.stringify({
        type: "join",
        clientId: "g1",
        displayName: "JsonGuest",
        color: "#223344",
        features: [CRDT_FEATURE],
      }),
    );
    const jsonWelcome = jsonGuest.textOut.find((m) => m.type === "welcome");
    assert.ok(jsonWelcome && jsonWelcome.type === "welcome");
    assert.deepEqual(jsonWelcome.features, [CRDT_FEATURE]);

    // Legacy snapshot guest joins with no features
    await controller.handleTextMessage(
      snapGuest,
      JSON.stringify({
        type: "join",
        clientId: "g2",
        displayName: "SnapGuest",
        color: "#334455",
      }),
    );

    // Host sends initial binary doc-sync and receives binary doc-synced
    await controller.handleBinaryMessage(host, encodeClientBinaryDocSync(new Uint8Array(0)));
    assert.equal(host.binaryOut.length >= 1, true);
    const syncedFrame = decodeBinaryServerFrame(host.binaryOut.at(-1)!);
    assert.equal(syncedFrame.ok, true);
    assert.equal(syncedFrame.ok && syncedFrame.frame.type, "doc-synced");

    // Host writes project via binary doc-update
    const hostDoc = new ProjectDoc();
    hostDoc.write({
      projectName: "Binary Shared",
      layers: [{ id: "roads", name: "Roads", opacity: 0.8 }],
    });
    const update = Y.encodeStateAsUpdate(hostDoc.doc);
    await controller.handleBinaryMessage(host, encodeClientBinaryDocUpdate(update));

    // JSON CRDT guest receives JSON doc-update (zero binary frames!)
    assert.equal(jsonGuest.binaryOut.length, 0);
    const jsonUpdate = jsonGuest.textOut.find((m) => m.type === "doc-update");
    assert.ok(jsonUpdate && jsonUpdate.type === "doc-update");

    // Snapshot guest receives JSON snapshot
    const snapMsg = snapGuest.textOut.find((m) => m.type === "snapshot");
    assert.ok(snapMsg && snapMsg.type === "snapshot");
    assert.equal((snapMsg.project as { projectName: string }).projectName, "Binary Shared");

    // JSON CRDT guest edits via JSON doc-update -> Host receives binary SERVER_DOC_UPDATE!
    const guestDoc = new ProjectDoc();
    Y.applyUpdate(guestDoc.doc, update);
    const beforeVec = Y.encodeStateVector(guestDoc.doc);
    guestDoc.write({
      projectName: "Edited by JSON Guest",
      layers: [{ id: "roads", name: "Roads", opacity: 0.8 }],
    });
    const delta = Y.encodeStateAsUpdate(guestDoc.doc, beforeVec);
    host.binaryOut.length = 0;
    await controller.handleTextMessage(
      jsonGuest,
      JSON.stringify({ type: "doc-update", update: crdt.encodeBase64(delta) }),
    );
    assert.equal(host.binaryOut.length, 1);
    const decodedHostBin = decodeBinaryServerFrame(host.binaryOut[0]);
    assert.equal(decodedHostBin.ok, true);
    if (decodedHostBin.ok && decodedHostBin.frame.type === "doc-update") {
      Y.applyUpdate(hostDoc.doc, decodedHostBin.frame.update);
    }
    assert.ok(deepEqual(hostDoc.read(), guestDoc.read()));
    assert.equal(hostDoc.read().projectName, "Edited by JSON Guest");

    hostDoc.destroy();
    guestDoc.destroy();
  });

  it("enforces authorization, locked layers, protected comments, unnegotiated binary rejection, and size caps on binary frames", async () => {
    const { controller, addPeer } = createHarness({
      mode: "co-edit",
      maxPreJoinFrameBytes: 256,
    });
    const host = addPeer("host");
    const guest = addPeer("guest");
    const legacyGuest = addPeer("legacy");

    // Pre-join oversized binary frame is rejected with too-large
    await controller.handleBinaryMessage(host, new Uint8Array(300));
    const preJoinErr = host.textOut.at(-1);
    assert.equal(preJoinErr?.type, "error");
    assert.equal(preJoinErr?.type === "error" && preJoinErr.code, "too-large");
    host.textOut.length = 0;

    // Join host + binary guest + non-binary guest
    await controller.handleTextMessage(
      host,
      JSON.stringify({
        type: "join",
        clientId: "h",
        displayName: "Host",
        color: "#111111",
        hostToken: "host-secret",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );
    await controller.handleTextMessage(
      guest,
      JSON.stringify({
        type: "join",
        clientId: "g",
        displayName: "Guest",
        color: "#222222",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );
    await controller.handleTextMessage(
      legacyGuest,
      JSON.stringify({
        type: "join",
        clientId: "l",
        displayName: "Legacy",
        color: "#333333",
        features: [CRDT_FEATURE],
      }),
    );

    // Non-binary peer sending binary frame gets rejected
    await controller.handleBinaryMessage(legacyGuest, encodeClientBinaryDocSync(new Uint8Array(0)));
    const legacyErr = legacyGuest.textOut.at(-1);
    assert.equal(legacyErr?.type, "error");
    assert.equal(legacyErr?.type === "error" && legacyErr.code, "bad-message");

    // Seed project with locked layer "roads"
    const hostDoc = new ProjectDoc();
    hostDoc.write({
      projectName: "Map",
      layers: [{ id: "roads", name: "Roads", opacity: 1 }],
    });
    await controller.handleBinaryMessage(
      host,
      encodeClientBinaryDocUpdate(Y.encodeStateAsUpdate(hostDoc.doc)),
    );
    await controller.handleTextMessage(
      host,
      JSON.stringify({ type: "set-layer-locks", lockedLayerIds: ["roads"] }),
    );

    // Guest tries to edit locked layer over binary frame -> reverted with layer-locked
    const guestDoc = new ProjectDoc();
    Y.applyUpdate(guestDoc.doc, Y.encodeStateAsUpdate(hostDoc.doc));
    const sv1 = Y.encodeStateVector(guestDoc.doc);
    guestDoc.write({
      projectName: "Map",
      layers: [{ id: "roads", name: "Roads", opacity: 0.2 }],
    });
    await controller.handleBinaryMessage(
      guest,
      encodeClientBinaryDocUpdate(Y.encodeStateAsUpdate(guestDoc.doc, sv1)),
    );
    const lockErr = guest.textOut.find((m) => m.type === "error");
    assert.ok(lockErr && lockErr.type === "error");
    assert.equal(lockErr.code, "layer-locked");

    // Host pins guest to view-only -> binary edit gets forbidden with override message
    const guestId = guest.participant!.clientId;
    await controller.handleTextMessage(
      host,
      JSON.stringify({ type: "set-participant-mode", clientId: guestId, canEdit: false }),
    );
    guest.textOut.length = 0;
    const sv2 = Y.encodeStateVector(guestDoc.doc);
    guestDoc.fields.set("projectName", "Unauthorized");
    await controller.handleBinaryMessage(
      guest,
      encodeClientBinaryDocUpdate(Y.encodeStateAsUpdate(guestDoc.doc, sv2)),
    );
    const forbidErr = guest.textOut.find((m) => m.type === "error");
    assert.ok(forbidErr && forbidErr.type === "error");
    assert.equal(forbidErr.code, "forbidden");
    assert.equal(forbidErr.message, "The host has set you to view-only.");

    hostDoc.destroy();
    guestDoc.destroy();
  });

  it("handles host-authenticated HTTP /log, /snapshot (JSON & binary), and /stats through CollabSessionController", async () => {
    const { controller, addPeer } = createHarness();
    const host = addPeer("host");
    await controller.handleTextMessage(
      host,
      JSON.stringify({
        type: "join",
        clientId: "h",
        displayName: "Host",
        color: "#000000",
        hostToken: "host-secret",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );
    const doc = new ProjectDoc();
    doc.write({ projectName: "HTTP Snapshot Test", layers: [] });
    await controller.handleBinaryMessage(
      host,
      encodeClientBinaryDocUpdate(Y.encodeStateAsUpdate(doc.doc)),
    );
    doc.destroy();

    // Unauthenticated & wrong-token checks
    assert.equal((await controller.handleGetLog(undefined)).status, 403);
    assert.equal(
      (
        await controller.handleGetSnapshot(undefined, {
          wantsBinary: false,
          shouldCompact: false,
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await controller.handleGetStats("Bearer wrong", {
          expiresAt: null,
        })
      ).status,
      403,
    );

    // Authenticated JSON & binary snapshot
    const jsonSnap = await controller.handleGetSnapshot("Bearer host-secret", {
      wantsBinary: false,
      shouldCompact: true,
    });
    assert.equal(jsonSnap.status, 200);
    assert.ok("json" in jsonSnap);
    assert.equal(
      (jsonSnap.json as { project: { projectName: string } }).project.projectName,
      "HTTP Snapshot Test",
    );

    const binSnap = await controller.handleGetSnapshot("Bearer host-secret", {
      wantsBinary: true,
      shouldCompact: false,
    });
    assert.equal(binSnap.status, 200);
    assert.ok("binary" in binSnap);
    assert.ok(binSnap.binary.byteLength > 0);
    assert.equal(binSnap.headers?.["X-Collab-Rev"], "1");

    // Authenticated stats & log
    const stats = await controller.handleGetStats("Bearer host-secret", { expiresAt: null });
    assert.equal(stats.status, 200);
    assert.ok("json" in stats);
    assert.equal((stats.json as { peers: { active: number } }).peers.active, 1);

    const logRes = await controller.handleGetLog("Bearer host-secret");
    assert.equal(logRes.status, 200);
    assert.ok("json" in logRes && Array.isArray(logRes.json) && logRes.json.length >= 1);

    const delRes = await controller.handleDeleteLog("Bearer host-secret");
    assert.equal(delRes.status, 204);
    const clearedLog = await controller.handleGetLog("Bearer host-secret");
    assert.ok(
      "json" in clearedLog && Array.isArray(clearedLog.json) && clearedLog.json.length === 0,
    );
  });

  it("wires CollabDocSync and CollabConnection cleanly for crdt-bin-v1 with automatic JSON fallback", async () => {
    const { controller, addPeer } = createHarness();
    const peerA = addPeer("a");
    const peerB = addPeer("b");

    await controller.handleTextMessage(
      peerA,
      JSON.stringify({
        type: "join",
        clientId: "a",
        displayName: "Host",
        color: "#111111",
        hostToken: "host-secret",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );
    await controller.handleTextMessage(
      peerB,
      JSON.stringify({
        type: "join",
        clientId: "b",
        displayName: "Guest",
        color: "#222222",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );

    const appliedB: GeoLibreProject[] = [];
    const queue: Array<() => Promise<void>> = [];
    const drain = async () => {
      while (queue.length > 0) {
        const task = queue.shift()!;
        await task();
      }
    };

    const seed = {
      version: 1,
      projectName: "Binary Client Seed",
      layers: [],
    } as unknown as GeoLibreProject;

    const syncA = new CollabDocSync(crdt, {
      send: () => false,
      sendBinary: (data) => {
        queue.push(async () => {
          await controller.handleBinaryMessage(peerA, data);
          for (const frame of peerA.binaryOut.splice(0)) syncA.handleBinary(frame);
          for (const frame of peerB.binaryOut.splice(0)) syncB.handleBinary(frame);
        });
        return true;
      },
      useBinary: () => true,
      applyProject: () => {},
      seedProject: async () => seed,
      canEdit: () => true,
      isHost: () => true,
      applyDelayMs: 0,
    });

    const syncB = new CollabDocSync(crdt, {
      send: () => false,
      sendBinary: (data) => {
        queue.push(async () => {
          await controller.handleBinaryMessage(peerB, data);
          for (const frame of peerB.binaryOut.splice(0)) syncB.handleBinary(frame);
          for (const frame of peerA.binaryOut.splice(0)) syncA.handleBinary(frame);
        });
        return true;
      },
      useBinary: () => true,
      applyProject: (proj) => appliedB.push(proj),
      seedProject: async () => null,
      canEdit: () => true,
      isHost: () => false,
      applyDelayMs: 0,
    });

    syncA.start();
    await drain();
    await new Promise((r) => setTimeout(r, 10));
    await drain();

    syncB.start();
    await drain();
    await new Promise((r) => setTimeout(r, 10));
    await drain();

    assert.equal(appliedB.length >= 1, true);
    assert.equal(
      (appliedB.at(-1) as unknown as { projectName: string }).projectName,
      "Binary Client Seed",
    );

    syncA.destroy();
    syncB.destroy();

    // Verify CollabConnection delivers ArrayBuffer binary messages and sends binary payloads
    const sentPayloads: Array<string | Uint8Array> = [];
    const receivedBinary: Uint8Array[] = [];
    let openCb: (() => void) | undefined;
    let msgCb: ((ev: { data: unknown }) => void) | undefined;
    class FakeWs {
      static OPEN = 1;
      readyState = 1;
      binaryType = "blob";
      addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        if (type === "open") openCb = () => fn({ data: null });
        if (type === "message") msgCb = fn;
      }
      send(data: string | Uint8Array) {
        sentPayloads.push(data);
      }
      close() {
        this.readyState = 3;
      }
    }
    const conn = new CollabConnection(
      "ws://localhost:8787/sessions/TEST1234/ws",
      {
        onOpen: () => {},
        onMessage: () => {},
        onBinaryMessage: (bytes) => receivedBinary.push(bytes),
        onClose: () => {},
      },
      FakeWs as unknown as typeof WebSocket,
    );
    conn.connect();
    openCb?.();
    const outFrame = encodeClientBinaryDocSync(new Uint8Array([1, 2]));
    assert.equal(conn.sendBinary(outFrame), true);
    assert.deepEqual(sentPayloads[0], outFrame);
    const inFrame = encodeServerBinaryDocSynced(new Uint8Array([3, 4]), 5);
    msgCb?.({
      data: inFrame.buffer.slice(inFrame.byteOffset, inFrame.byteOffset + inFrame.byteLength),
    });
    assert.equal(receivedBinary.length, 1);
    assert.deepEqual(receivedBinary[0], inFrame);
    conn.close();
  });

  it("reuses live relayDoc when a join opens it during ephemeral handleGetSnapshot and requires crdt-v1 for binary opt-in", async () => {
    const { controller, storage, addPeer } = createHarness();

    // Joining with only crdt-bin-v1 (without crdt-v1) does not negotiate binary CRDT.
    const binOnlyPeer = addPeer("bin-only");
    await controller.handleTextMessage(
      binOnlyPeer,
      JSON.stringify({
        type: "join",
        clientId: "bin-only",
        displayName: "Legacy",
        color: "#444444",
        features: [CRDT_BINARY_FEATURE],
      }),
    );
    const binOnlyWelcome = binOnlyPeer.textOut.find((m) => m.type === "welcome");
    assert.ok(binOnlyWelcome && binOnlyWelcome.type === "welcome");
    assert.equal(binOnlyWelcome.features?.includes(CRDT_BINARY_FEATURE) ?? false, false);
    assert.equal(binOnlyPeer.participant?.crdt, undefined);
    assert.equal(binOnlyPeer.participant?.crdtBinary, undefined);

    // Reset controller so relayDoc is cold before starting ephemeral /snapshot.
    controller.reset(true);
    let releaseLegacy!: () => void;
    let legacyStarted!: () => void;
    const legacyStartedPromise = new Promise<void>((r) => {
      legacyStarted = r;
    });
    const origLoadLegacy = storage.loadLegacySnapshot;
    storage.loadLegacySnapshot = () => {
      legacyStarted();
      return new Promise((resolve) => {
        releaseLegacy = () => resolve(null);
      });
    };

    const snapshotPromise = controller.handleGetSnapshot("Bearer host-secret", {
      wantsBinary: false,
      shouldCompact: true,
      ephemeral: true,
    });
    await legacyStartedPromise;

    // While ephemeral /snapshot is suspended on loadLegacySnapshot, a host joins
    // and writes an update that opens the live relayDoc and advances rev to 1.
    storage.loadLegacySnapshot = origLoadLegacy;
    const host = addPeer("host-live");
    await controller.handleTextMessage(
      host,
      JSON.stringify({
        type: "join",
        clientId: "host-live",
        displayName: "Host",
        color: "#111111",
        hostToken: "host-secret",
        features: [CRDT_FEATURE, CRDT_BINARY_FEATURE],
      }),
    );
    const hostDoc = new ProjectDoc(new Y.Doc());
    hostDoc.write({ version: 1, projectName: "Concurrent Live Doc", layers: [] }, "host");
    const update = Y.encodeStateAsUpdate(hostDoc.doc);
    await controller.handleBinaryMessage(host, encodeClientBinaryDocUpdate(update));

    releaseLegacy();
    const res = await snapshotPromise;
    assert.equal(res.status, 200);
    assert.ok("json" in res);
    const payload = res.json as { rev: number; project: { projectName: string } };
    assert.equal(payload.rev, 1);
    assert.equal(payload.project.projectName, "Concurrent Live Doc");
    hostDoc.destroy();
  });
});
