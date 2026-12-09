import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { CRDT_FEATURE, type SessionStats } from "@geolibre/collab-core";
import { deepEqual, ProjectDoc, splitUpdate, Y } from "@geolibre/collab-core/crdt";
import { createRelay } from "../src/server.js";

type Message = Record<string, unknown> & { type: string };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function start(options: Parameters<typeof createRelay>[0] = {}) {
  const relay = createRelay({ dbPath: ":memory:", ...options });
  await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(relay.close);
  const address = relay.server.address();
  assert(address && typeof address === "object");
  return { relay, http: `http://127.0.0.1:${address.port}` };
}

async function createSession(http: string, mode = "co-edit") {
  const response = await fetch(`${http}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  assert.equal(response.status, 200);
  return (await response.json()) as {
    sessionId: string;
    hostToken: string;
    mode: string;
  };
}

async function connect(http: string, sessionId: string): Promise<WebSocket> {
  const socket = new WebSocket(`${http.replace("http", "ws")}/sessions/${sessionId}/ws`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  cleanups.push(async () => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  });
  return socket;
}

function next(socket: WebSocket, type?: string): Promise<Message> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${type}`)), 2000);
    const receive = (raw: WebSocket.RawData) => {
      const message = JSON.parse(raw.toString()) as Message;
      if (type && message.type !== type) {
        socket.once("message", receive);
        return;
      }
      clearTimeout(timer);
      resolve(message);
    };
    socket.once("message", receive);
  });
}

async function joinSession(
  socket: WebSocket,
  options: { hostToken?: string; inviteToken?: string; displayName?: string; crdt?: boolean } = {},
): Promise<Message> {
  socket.send(
    JSON.stringify({
      type: "join",
      clientId: "ignored",
      displayName: options.displayName ?? "Participant",
      color: "#123456",
      ...(options.hostToken ? { hostToken: options.hostToken } : {}),
      ...(options.inviteToken ? { inviteToken: options.inviteToken } : {}),
      ...(options.crdt ? { features: [CRDT_FEATURE] } : {}),
    }),
  );
  return next(socket, "welcome");
}

describe("LiveSession metadata cache", () => {
  it("serves hot WebSocket paths from cached metadata and updates cache on mutations", async (t) => {
    const { relay, http } = await start();
    const created = await createSession(http, "co-edit");

    const fullReads = t.mock.method(relay.store, "get");
    const metaReads = t.mock.method(relay.store, "getMetadata");

    const host = await connect(http, created.sessionId);
    const guest = await connect(http, created.sessionId);
    await joinSession(host, { hostToken: created.hostToken, displayName: "Host", crdt: true });
    await joinSession(guest, { displayName: "Guest", crdt: true });

    // Send 30 CRDT updates and verify metadata is NOT re-queried from SQLite per message.
    const doc = new ProjectDoc();
    let seq = 0;
    let prevSv = Y.encodeStateVector(doc.doc);
    for (let i = 0; i < 30; i += 1) {
      doc.write(
        {
          name: `Rev ${i}`,
          layers: [{ id: "roads", name: "Roads", opacity: 1 }],
        },
        "local",
      );
      const delta = Y.encodeStateAsUpdate(doc.doc, prevSv);
      prevSv = Y.encodeStateVector(doc.doc);
      for (const frame of splitUpdate(delta, () => `u-${++seq}`)) {
        host.send(JSON.stringify({ type: "doc-update", ...frame }));
      }
    }
    // Wait for last update to fan out to guest.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for rev 30")), 3000);
      const onMsg = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(raw.toString()) as Message;
        if (msg.type === "doc-update" && Number(msg.rev) >= 30) {
          clearTimeout(timer);
          guest.off("message", onMsg);
          resolve();
        }
      };
      guest.on("message", onMsg);
    });

    assert.equal(fullReads.mock.callCount(), 0, "hot paths must never call store.get()");
    assert.equal(
      metaReads.mock.callCount(),
      1,
      "metadata should be loaded once per live session and cached for all subsequent frames",
    );

    // Mutate mode -> cached metadata must reflect view-only immediately.
    host.send(JSON.stringify({ type: "set-mode", mode: "view-only" }));
    assert.equal((await next(guest, "mode")).mode, "view-only");

    doc.write({ name: "Blocked", layers: [{ id: "roads", name: "Roads", opacity: 1 }] }, "local");
    const blockedDelta = Y.encodeStateAsUpdate(doc.doc, prevSv);
    prevSv = Y.encodeStateVector(doc.doc);
    for (const frame of splitUpdate(blockedDelta, () => `u-${++seq}`)) {
      guest.send(JSON.stringify({ type: "doc-update", ...frame }));
    }
    assert.equal((await next(guest, "error")).code, "forbidden");

    // Mutate mode back to co-edit and lock a layer -> cache updates in place.
    host.send(JSON.stringify({ type: "set-mode", mode: "co-edit" }));
    assert.equal((await next(guest, "mode")).mode, "co-edit");
    host.send(JSON.stringify({ type: "set-layer-locks", lockedLayerIds: ["roads"] }));
    assert.deepEqual((await next(guest, "layer-locks")).lockedLayerIds, ["roads"]);

    assert.equal(fullReads.mock.callCount(), 0);
    assert.equal(metaReads.mock.callCount(), 1);
    doc.destroy();
  });
});

describe("Host-authenticated snapshot, checkpoints, and stats endpoints", () => {
  it("enforces host-only auth on /snapshot and /stats (rejecting unauth, viewer, and editor tokens)", async () => {
    const { http } = await start();
    const created = await createSession(http, "co-edit");

    const host = await connect(http, created.sessionId);
    await joinSession(host, { hostToken: created.hostToken, displayName: "Host", crdt: true });

    // Mint viewer and editor invite tokens to prove they cannot access host endpoints.
    host.send(JSON.stringify({ type: "mint-invite", role: "view-only" }));
    const viewerInvite = (await next(host, "invite-created")).invite as { token: string };
    host.send(JSON.stringify({ type: "mint-invite", role: "co-edit" }));
    const editorInvite = (await next(host, "invite-created")).invite as { token: string };

    for (const endpoint of ["snapshot", "stats"] as const) {
      const url = `${http}/sessions/${created.sessionId}/${endpoint}`;
      // Unauthenticated -> 401
      const noAuth = await fetch(url);
      assert.equal(noAuth.status, 401, `${endpoint} must return 401 without Authorization`);
      assert.match(noAuth.headers.get("www-authenticate") ?? "", /^Bearer$/i);

      // Non-Bearer header -> 401
      const badScheme = await fetch(url, {
        headers: { authorization: `Basic ${created.hostToken}` },
      });
      assert.equal(badScheme.status, 401);

      // Wrong token, viewer invite token, editor invite token -> 403
      for (const badToken of ["wrong-token", viewerInvite.token, editorInvite.token]) {
        const res = await fetch(url, { headers: { authorization: `Bearer ${badToken}` } });
        assert.equal(res.status, 403, `${endpoint} must reject non-host token with 403`);
      }

      // Unknown session with a token -> 403 (does not leak session existence)
      const unknown = await fetch(`${http}/sessions/UNKNOWN1/${endpoint}`, {
        headers: { authorization: `Bearer ${created.hostToken}` },
      });
      assert.equal(unknown.status, 403);
    }
  });

  it("returns JSON and binary snapshots, creates compact Y.Snapshot checkpoints, and survives restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "geolibre-collab-snap-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "collab.sqlite");

    const first = await start({ dbPath, idleTtlMs: 60_000 });
    const created = await createSession(first.http, "co-edit");
    const authHeaders = { authorization: `Bearer ${created.hostToken}` };

    const host = await connect(first.http, created.sessionId);
    await joinSession(host, { hostToken: created.hostToken, displayName: "Host" });
    const observer = await connect(first.http, created.sessionId);
    await joinSession(observer, { displayName: "Observer" });
    const project = {
      name: "Checkpoint Demo",
      layers: [{ id: "parcels", name: "Parcels", opacity: 0.8 }],
    };
    const applied = next(observer, "snapshot");
    host.send(JSON.stringify({ type: "snapshot", project, rev: 1 }));
    const received = await applied;
    assert.equal(received.rev, 1);
    observer.close();

    // JSON snapshot with ?checkpoint=1 compacts log and creates compact Y.Snapshot checkpoint.
    const jsonRes = await fetch(
      `${first.http}/sessions/${created.sessionId}/snapshot?checkpoint=1`,
      { headers: authHeaders },
    );
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers.get("cache-control"), "no-store");
    const snapJson = (await jsonRes.json()) as {
      sessionId: string;
      encoding: string;
      update: string;
      stateVector: string;
      ySnapshot: string;
      byteLength: number;
      ySnapshotBytes: number;
      project: Record<string, unknown>;
      rev: number;
      createdAt: number;
    };
    assert.equal(snapJson.sessionId, created.sessionId);
    assert.equal(snapJson.encoding, "yjs-update-v1");
    assert.equal(snapJson.rev, 1);
    assert.ok(snapJson.byteLength > 0);
    assert.ok(snapJson.ySnapshotBytes > 0);
    assert.ok(deepEqual(snapJson.project, project));

    // Verify Yjs update reconstructs the exact project and Y.Snapshot decodes cleanly.
    const reconstructed = new ProjectDoc();
    Y.applyUpdate(reconstructed.doc, Buffer.from(snapJson.update, "base64"));
    assert.ok(deepEqual(reconstructed.read(), project));
    const decodedSnap = Y.decodeSnapshot(Buffer.from(snapJson.ySnapshot, "base64"));
    assert.ok(decodedSnap.sv.size > 0);
    reconstructed.destroy();

    // Binary snapshot via ?format=binary and Accept: application/octet-stream.
    for (const [url, headers] of [
      [`${first.http}/sessions/${created.sessionId}/snapshot?format=binary`, authHeaders],
      [
        `${first.http}/sessions/${created.sessionId}/snapshot`,
        { ...authHeaders, accept: "application/octet-stream" },
      ],
    ] as const) {
      const binRes = await fetch(url, { headers });
      assert.equal(binRes.status, 200);
      assert.equal(binRes.headers.get("content-type"), "application/octet-stream");
      assert.equal(binRes.headers.get("x-collab-rev"), "1");
      assert.ok(binRes.headers.get("x-collab-state-vector"));
      assert.ok(binRes.headers.get("x-collab-y-snapshot"));
      const exposed = (binRes.headers.get("access-control-expose-headers") ?? "").toLowerCase();
      assert.ok(exposed.includes("x-collab-rev"));
      assert.ok(exposed.includes("x-collab-state-vector"));
      assert.ok(exposed.includes("x-collab-y-snapshot"));
      const bytes = new Uint8Array(await binRes.arrayBuffer());
      const fromBin = new ProjectDoc();
      Y.applyUpdate(fromBin.doc, bytes);
      assert.ok(deepEqual(fromBin.read(), project));
      fromBin.destroy();
    }

    // Trigger a second compaction so compactionCount reaches 2 and verify live vs cold stats match.
    const secondCompactRes = await fetch(
      `${first.http}/sessions/${created.sessionId}/snapshot?checkpoint=1`,
      { headers: authHeaders },
    );
    assert.equal(secondCompactRes.status, 200);
    const liveStatsRes = await fetch(`${first.http}/sessions/${created.sessionId}/stats`, {
      headers: authHeaders,
    });
    assert.equal(liveStatsRes.status, 200);
    const liveStats = (await liveStatsRes.json()) as SessionStats;
    assert.equal(liveStats.document.compactionCount, 2);

    // Close relay and restart on same SQLite DB; verify snapshot + checkpoint + compactionCount persist with 0 peers.
    host.close();
    await first.relay.close();
    cleanups.splice(cleanups.indexOf(first.relay.close), 1);

    const second = await start({ dbPath, idleTtlMs: 60_000 });
    const afterRestartStatsRes = await fetch(`${second.http}/sessions/${created.sessionId}/stats`, {
      headers: authHeaders,
    });
    assert.equal(afterRestartStatsRes.status, 200);
    const afterRestartStats = (await afterRestartStatsRes.json()) as SessionStats;
    assert.equal(afterRestartStats.peers.active, 0);
    assert.equal(afterRestartStats.document.hasDocument, true);
    assert.equal(afterRestartStats.document.logEntries, 0);
    assert.equal(
      afterRestartStats.document.compactionCount,
      liveStats.document.compactionCount,
      "cold stats must report the same persisted compactionCount as live RelayDoc",
    );
    assert.ok(afterRestartStats.document.baseBytes > 0);
    assert.ok(afterRestartStats.document.checkpoint, "checkpoint persisted across restart");
    assert.equal(afterRestartStats.document.checkpoint?.rev, 1);
    assert.ok((afterRestartStats.document.checkpoint?.ySnapshotBytes ?? 0) > 0);
    assert.ok(
      typeof afterRestartStats.expiresAt === "number" &&
        afterRestartStats.expiresAt > afterRestartStats.updatedAt,
    );

    const afterRestartSnapRes = await fetch(
      `${second.http}/sessions/${created.sessionId}/snapshot`,
      { headers: authHeaders },
    );
    assert.equal(afterRestartSnapRes.status, 200);
    const afterRestartSnap = (await afterRestartSnapRes.json()) as {
      project: Record<string, unknown>;
    };
    assert.ok(deepEqual(afterRestartSnap.project, project));
  });

  it("returns accurate, secret-free telemetry on GET /sessions/:id/stats without calling store.get", async (t) => {
    const { relay, http } = await start({ idleTtlMs: 30_000 });
    const created = await createSession(http, "view-only");
    const authHeaders = { authorization: `Bearer ${created.hostToken}` };

    const host = await connect(http, created.sessionId);
    const viewer = await connect(http, created.sessionId);
    const editorGuest = await connect(http, created.sessionId);

    await joinSession(host, { hostToken: created.hostToken, displayName: "Host", crdt: true });
    await joinSession(viewer, { displayName: "Viewer", crdt: false });
    const editorWelcome = await joinSession(editorGuest, { displayName: "Editor", crdt: true });

    // Mint an invite and grant edit override to one guest.
    host.send(JSON.stringify({ type: "mint-invite", role: "co-edit" }));
    const minted = (await next(host, "invite-created")).invite as { token: string };
    host.send(
      JSON.stringify({
        type: "set-participant-mode",
        clientId: editorWelcome.clientId,
        canEdit: true,
      }),
    );
    await next(viewer, "participants");
    host.send(JSON.stringify({ type: "set-layer-locks", lockedLayerIds: ["l1", "l2"] }));
    await next(viewer, "layer-locks");
    host.send(JSON.stringify({ type: "chat", text: "hello stats" }));
    await next(viewer, "chat");

    const fullReads = t.mock.method(relay.store, "get");
    const statsRes = await fetch(`${http}/sessions/${created.sessionId}/stats`, {
      headers: authHeaders,
    });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.headers.get("cache-control"), "no-store");
    const rawBody = await statsRes.text();
    assert.ok(!rawBody.includes(created.hostToken), "stats must never leak hostToken");
    assert.ok(!rawBody.includes(minted.token), "stats must never leak invite tokens");

    const stats = JSON.parse(rawBody) as SessionStats;
    assert.equal(stats.sessionId, created.sessionId);
    assert.equal(stats.mode, "view-only");
    assert.deepEqual(stats.peers, {
      active: 3,
      hosts: 1,
      guests: 2,
      editors: 2,
      viewers: 1,
      crdt: 2,
      snapshot: 1,
    });
    assert.equal(stats.lockedLayerCount, 2);
    assert.equal(stats.chatCount, 1);
    assert.equal(stats.expiresAt, null, "active session has no pending idle expiry");
    assert.ok(stats.createdAt > 0 && stats.updatedAt >= stats.createdAt);
    assert.equal(fullReads.mock.callCount(), 0, "stats must not call store.get()");
  });

  it("returns 500 JSON when snapshot persistence throws instead of crashing the server", async (t) => {
    const { relay, http } = await start();
    const created = await createSession(http, "co-edit");
    const authHeaders = { authorization: `Bearer ${created.hostToken}` };

    let failReplace = false;
    const origDocStorage = relay.store.docStorage.bind(relay.store);
    t.mock.method(relay.store, "docStorage", (sessionId: string) => {
      const inner = origDocStorage(sessionId);
      return {
        ...inner,
        replace: (base: Uint8Array, checkpoint?: Parameters<typeof inner.replace>[1]) => {
          if (failReplace) throw new Error("simulated sqlite write failure");
          inner.replace(base, checkpoint);
        },
      };
    });

    const host = await connect(http, created.sessionId);
    await joinSession(host, { hostToken: created.hostToken, displayName: "Host" });
    const observer = await connect(http, created.sessionId);
    await joinSession(observer, { displayName: "Observer" });
    const applied = next(observer, "snapshot");
    host.send(
      JSON.stringify({ type: "snapshot", project: { name: "Fail Test", layers: [] }, rev: 1 }),
    );
    await applied;
    observer.close();

    // Force docStorage.replace to throw when ?checkpoint=1 compacts.
    failReplace = true;
    const failedRes = await fetch(`${http}/sessions/${created.sessionId}/snapshot?checkpoint=1`, {
      headers: authHeaders,
    });
    assert.equal(failedRes.status, 500);
    const failedBody = (await failedRes.json()) as { error: string };
    assert.ok(failedBody.error);

    // Relay stays healthy and serves subsequent requests.
    failReplace = false;
    const statsRes = await fetch(`${http}/sessions/${created.sessionId}/stats`, {
      headers: authHeaders,
    });
    assert.equal(statsRes.status, 200);
  });

  it("backfills created_at once for legacy rows so createdAt stays stable across saveMode updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "geolibre-collab-legacy-created-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "collab.sqlite");

    const { DatabaseSync } = await import("node:sqlite");
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec(`
      CREATE TABLE collab_sessions (
        id TEXT PRIMARY KEY,
        host_token TEXT NOT NULL,
        mode TEXT NOT NULL,
        rev INTEGER NOT NULL DEFAULT 0,
        snapshot TEXT,
        chat TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );
    `);
    const legacyUpdatedAt = Date.now() - 5_000;
    seedDb
      .prepare(
        "INSERT INTO collab_sessions (id, host_token, mode, rev, snapshot, chat, updated_at) VALUES (?, ?, ?, 0, NULL, '[]', ?)",
      )
      .run("LEGACY01", "legacy-host-token", "co-edit", legacyUpdatedAt);
    seedDb.close();

    const { relay, http } = await start({ dbPath, idleTtlMs: 60_000 });
    const before = relay.store.getMetadata("LEGACY01");
    assert.equal(before?.createdAt, legacyUpdatedAt);

    // Mutate mode -> updated_at advances, createdAt remains pinned to legacyUpdatedAt.
    relay.store.saveMode("LEGACY01", "view-only");
    const after = relay.store.getMetadata("LEGACY01");
    assert.equal(after?.createdAt, legacyUpdatedAt);
    assert.ok((after?.updatedAt ?? 0) > legacyUpdatedAt);

    const statsRes = await fetch(`${http}/sessions/LEGACY01/stats`, {
      headers: { authorization: "Bearer legacy-host-token" },
    });
    assert.equal(statsRes.status, 200);
    const stats = (await statsRes.json()) as SessionStats;
    assert.equal(stats.createdAt, legacyUpdatedAt);
    assert.ok(stats.updatedAt > stats.createdAt);
  });
});
