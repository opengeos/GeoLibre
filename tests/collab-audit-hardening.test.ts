import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  countActiveInvites,
  EMPTY_SESSION_TTL_MS,
  MAX_INVITES_PER_SESSION,
  MAX_PEERS_PER_SESSION,
  MAX_PENDING_FRAME_BYTES,
  MAX_PRE_JOIN_FRAME_BYTES,
  PRE_JOIN_TIMEOUT_MS,
  SessionEngine,
  WS_READY_STATE_OPEN,
  type ReconcileSocketLike,
} from "../packages/collab-core/src/index";
import { ProjectDoc, splitUpdate, Y } from "../packages/collab-core/src/crdt";
import { RelayDoc, type DocStorage } from "../packages/collab-core/src/crdt-relay";
import { parseMessagesSearchResponse } from "../workers/ai-proxy/src/index";
import { routeCollabRequest } from "../workers/collab/src/router";
import { connect } from "../packages/embed/src/index";

function memoryStorage(): DocStorage & { base: Uint8Array | null; log: Uint8Array[] } {
  const storage = {
    base: null as Uint8Array | null,
    log: [] as Uint8Array[],
    load: () => ({ base: storage.base, log: [...storage.log] }),
    append: (update: Uint8Array) => {
      storage.log.push(update);
    },
    replace: (base: Uint8Array) => {
      storage.base = base;
      storage.log = [];
    },
  };
  return storage;
}

describe("Collab CRDT, AI proxy search, and Embed hardening", () => {
  it("ProjectDoc.read handles non-Y.Map CRDT types like Y.Array and Y.Text without stack overflow", () => {
    const doc = new ProjectDoc();
    doc.write({ version: 1, layers: [] });
    const yArr = new Y.Array<unknown>();
    yArr.push(["hello", 42]);
    doc.fields.set("customArray", yArr);
    const yText = new Y.Text("note");
    doc.fields.set("customText", yText);

    const out = doc.read();
    assert.deepEqual(out.customArray, ["hello", 42]);
    assert.equal(out.customText, "note");
    doc.destroy();
  });

  it("RelayDoc.receive compacts log before rejecting an update that fits after compaction", () => {
    const storage = memoryStorage();
    const relay = new RelayDoc({ storage, maxDocBytes: 4000 });
    const client = new ProjectDoc();
    client.write({ version: 1, layers: [], note: "a".repeat(2500) });

    // Apply initial update so base + log stays under 4000.
    const initial = Y.encodeStateAsUpdate(client.doc);
    for (const frame of splitUpdate(initial, () => "u0")) {
      const res = relay.receive("c1", frame, { canEdit: true, isHost: true, lockedLayerIds: [] });
      assert.equal(res.status, "applied");
    }
    relay.compact();

    // Repeatedly overwrite the same field so log grows toward maxDocBytes while
    // the compacted state remains ~2600 bytes.
    let stateVec = Y.encodeStateVector(client.doc);
    for (let i = 0; i < 4; i++) {
      client.fields.set("note", `${i}:${"b".repeat(500)}`);
      const delta = Y.encodeStateAsUpdate(client.doc, stateVec);
      stateVec = Y.encodeStateVector(client.doc);
      for (const frame of splitUpdate(delta, () => `u-${i}`)) {
        const res = relay.receive("c1", frame, { canEdit: true, isHost: true, lockedLayerIds: [] });
        assert.equal(res.status, "applied", `iteration ${i} should compact and apply`);
      }
    }
    client.destroy();
    relay.project.destroy();
  });

  it("parseMessagesSearchResponse drops non-http(s) URL schemes when ungrounded", () => {
    const payload = parseMessagesSearchResponse(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              results: [
                { title: "Bad JS", url: "javascript:alert(1)", content: "x" },
                { title: "Bad Data", url: "data:text/html,hi", content: "y" },
                { title: "Good", url: "https://example.com/ok", content: "real snippet" },
              ],
            }),
          },
        ],
      },
      10,
    );
    assert.deepEqual(
      payload.results.map((r) => r.url),
      ["https://example.com/ok"],
    );
  });

  it("embed connect rejects non-http(s) origins", async () => {
    const fakeIframe = {
      contentWindow: {
        postMessage() {},
      },
    } as unknown as HTMLIFrameElement;

    await assert.rejects(
      () => connect(fakeIframe, { origin: "ftp://example.com" }),
      /http\(s\) origin/,
    );
  });

  it("embed client send rejects non-cloneable payloads asynchronously instead of throwing", async () => {
    const listeners: Array<(event: MessageEvent) => void> = [];
    const fakeWindow = {
      addEventListener(_type: string, fn: (event: MessageEvent) => void) {
        listeners.push(fn);
      },
      removeEventListener(_type: string, fn: (event: MessageEvent) => void) {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
      setTimeout,
      clearTimeout,
    };
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = fakeWindow;
    try {
      let throwOnSend = false;
      const contentWindow = {
        postMessage() {
          if (throwOnSend) throw new DOMException("cannot clone", "DataCloneError");
        },
      };
      const fakeIframe = { contentWindow } as unknown as HTMLIFrameElement;
      const connecting = connect(fakeIframe, { origin: "https://geolibre.app" });
      for (const fn of [...listeners]) {
        fn({
          source: contentWindow,
          origin: "https://geolibre.app",
          data: { source: "geolibre", v: 2, type: "ready" },
        } as unknown as MessageEvent);
      }
      const client = await connecting;
      throwOnSend = true;
      const promise = client.setView({ zoom: 4 });
      await assert.rejects(() => promise, /cannot clone/i);
      client.disconnect();
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("POST /sessions handles JSON null body and rejects oversized payloads", async () => {
    const env = {
      allowedOrigins: "https://geolibre.app",
      rateLimiter: { limit: async () => ({ success: true }) },
      getSessionStub: () => ({
        fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      }),
    };

    const nullReq = new Request("https://collab.geolibre.app/sessions", {
      method: "POST",
      headers: {
        origin: "https://geolibre.app",
        "content-type": "application/json",
      },
      body: "null",
    });
    const nullRes = await routeCollabRequest(nullReq, env);
    assert.equal(nullRes.status, 200);

    const bigReq = new Request("https://collab.geolibre.app/sessions", {
      method: "POST",
      headers: {
        origin: "https://geolibre.app",
        "content-type": "application/json",
      },
      body: "x".repeat(20 * 1024),
    });
    const bigRes = await routeCollabRequest(bigReq, env);
    assert.equal(bigRes.status, 413);

    // Also exercise the streaming byte-cap path without a Content-Length header.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode("x".repeat(8 * 1024));
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const chunkedReq = new Request("https://collab.geolibre.app/sessions", {
      method: "POST",
      headers: {
        origin: "https://geolibre.app",
        "content-type": "application/json",
      },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const chunkedRes = await routeCollabRequest(chunkedReq, env);
    assert.equal(chunkedRes.status, 413);
  });

  it("routeCollabRequest rejects malformed session IDs, non-WebSocket /ws, and unauthenticated host endpoints before touching Durable Objects", async () => {
    const stubCalls: string[] = [];
    const env = {
      getSessionStub(sessionId: string) {
        stubCalls.push(sessionId);
        return {
          fetch: async () =>
            new Response(JSON.stringify({ ok: true, sessionId }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        };
      },
    };

    // /ws without Upgrade: websocket -> 426 without touching stub.
    const noUpgrade = await routeCollabRequest(
      new Request("https://collab.geolibre.app/sessions/ABCD2345/ws", { method: "GET" }),
      env,
    );
    assert.equal(noUpgrade.status, 426);

    // /ws with malformed session IDs (wrong length, disallowed 0/1/O/I, lowercase) -> 404 without touching stub.
    for (const badId of ["SHORT", "ABCD23456", "ABCD0123", "ABCDOI23", "abcd2345"]) {
      const res = await routeCollabRequest(
        new Request(`https://collab.geolibre.app/sessions/${badId}/ws`, {
          method: "GET",
          headers: { Upgrade: "websocket" },
        }),
        env,
      );
      assert.equal(res.status, 404, `expected 404 for /ws with bad sessionId ${badId}`);
    }

    // /log GET and DELETE without Bearer token or with malformed session ID -> 403 without touching stub.
    for (const method of ["GET", "DELETE"] as const) {
      const noAuth = await routeCollabRequest(
        new Request("https://collab.geolibre.app/sessions/ABCD2345/log", { method }),
        env,
      );
      assert.equal(noAuth.status, 403);
      assert.equal(noAuth.headers.get("Access-Control-Allow-Origin"), "*");

      const badScheme = await routeCollabRequest(
        new Request("https://collab.geolibre.app/sessions/ABCD2345/log", {
          method,
          headers: { Authorization: "Basic dXNlcjpwYXNz" },
        }),
        env,
      );
      assert.equal(badScheme.status, 403);

      const badId = await routeCollabRequest(
        new Request("https://collab.geolibre.app/sessions/bad-id/log", {
          method,
          headers: { Authorization: "Bearer host-secret" },
        }),
        env,
      );
      assert.equal(badId.status, 403);
      assert.equal(badId.headers.get("Access-Control-Allow-Origin"), "*");
    }

    // /snapshot and /stats without Bearer token -> 401 with WWW-Authenticate: Bearer, no stub call.
    // With Bearer token but malformed session ID -> 403, no stub call.
    for (const endpoint of ["snapshot", "stats"] as const) {
      const noAuth = await routeCollabRequest(
        new Request(`https://collab.geolibre.app/sessions/ABCD2345/${endpoint}`, {
          method: "GET",
        }),
        env,
      );
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers.get("WWW-Authenticate"), "Bearer");
      assert.equal(noAuth.headers.get("Access-Control-Allow-Origin"), "*");

      const badIdNoAuth = await routeCollabRequest(
        new Request(`https://collab.geolibre.app/sessions/bad-id/${endpoint}`, {
          method: "GET",
        }),
        env,
      );
      assert.equal(badIdNoAuth.status, 401);
      assert.equal(badIdNoAuth.headers.get("WWW-Authenticate"), "Bearer");

      const badIdWithAuth = await routeCollabRequest(
        new Request(`https://collab.geolibre.app/sessions/bad-id/${endpoint}`, {
          method: "GET",
          headers: { Authorization: "Bearer host-secret" },
        }),
        env,
      );
      assert.equal(badIdWithAuth.status, 403);
      assert.equal(badIdWithAuth.headers.get("Access-Control-Allow-Origin"), "*");
    }

    assert.deepEqual(
      stubCalls,
      [],
      "malformed or unauthenticated requests must not call getSessionStub",
    );

    // Valid requests still reach the Durable Object stub.
    const validWs = await routeCollabRequest(
      new Request("https://collab.geolibre.app/sessions/ABCD2345/ws", {
        method: "GET",
        headers: { Upgrade: "WebSocket" },
      }),
      env,
    );
    assert.equal(validWs.status, 200);

    const validLog = await routeCollabRequest(
      new Request("https://collab.geolibre.app/sessions/ABCD2345/log", {
        method: "GET",
        headers: { Authorization: "Bearer host-secret" },
      }),
      env,
    );
    assert.equal(validLog.status, 200);
    assert.deepEqual(stubCalls, ["ABCD2345", "ABCD2345"]);
  });

  it("SessionEngine enforces pre-join/post-join frame caps, peer/invite limits, deadlines, and queue budgets", () => {
    const engine = new SessionEngine({
      maxSnapshotBytes: 1_000_000,
      preJoinTimeoutMs: PRE_JOIN_TIMEOUT_MS,
      maxPreJoinFrameBytes: MAX_PRE_JOIN_FRAME_BYTES,
      maxPendingFrameBytes: MAX_PENDING_FRAME_BYTES,
      maxPeersPerSession: MAX_PEERS_PER_SESSION,
      maxInvitesPerSession: MAX_INVITES_PER_SESSION,
    });

    assert.equal(engine.maxFrameBytesForPeer(false), MAX_PRE_JOIN_FRAME_BYTES);
    assert.equal(engine.maxFrameBytesForPeer(true), 1_064_000);

    const oversizedPreJoin = engine.parseIncomingFrame(
      "not-even-json",
      MAX_PRE_JOIN_FRAME_BYTES + 1,
      false,
    );
    assert.equal(oversizedPreJoin.ok, false);
    if (!oversizedPreJoin.ok) assert.equal(oversizedPreJoin.error.code, "too-large");

    const oversizedPostJoin = engine.parseIncomingFrame("not-even-json", 1_064_001, true);
    assert.equal(oversizedPostJoin.ok, false);
    if (!oversizedPostJoin.ok) assert.equal(oversizedPostJoin.error.code, "too-large");

    assert.equal(engine.checkPeerCapacity(MAX_PEERS_PER_SESSION - 1).ok, true);
    assert.equal(engine.checkPeerCapacity(MAX_PEERS_PER_SESSION).ok, false);

    assert.equal(engine.authorizeMintInvite({ role: "host" }, MAX_INVITES_PER_SESSION - 1), null);
    const inviteFull = engine.authorizeMintInvite({ role: "host" }, MAX_INVITES_PER_SESSION);
    assert.equal(inviteFull?.code, "forbidden");
    let guestInviteReads = 0;
    assert.equal(
      engine.authorizeMintInvite({ role: "guest" }, () => {
        guestInviteReads += 1;
        return [];
      })?.code,
      "forbidden",
    );
    assert.equal(guestInviteReads, 0, "non-hosts must be rejected before reading stored invites");

    // Revoked and exhausted invites do not count toward MAX_INVITES_PER_SESSION.
    const smallInviteEngine = new SessionEngine({ maxInvitesPerSession: 2 });
    const mixedInvites = [
      { revoked: true, useCount: 0 },
      { revoked: false, maxUses: 1, useCount: 1 },
      { revoked: false, maxUses: 3, useCount: 1 },
    ];
    assert.equal(countActiveInvites(mixedInvites), 1);
    assert.equal(smallInviteEngine.authorizeMintInvite({ role: "host" }, mixedInvites), null);
    assert.equal(
      smallInviteEngine.authorizeMintInvite({ role: "host" }, [
        ...mixedInvites,
        { revoked: false, useCount: 0 },
      ])?.code,
      "forbidden",
    );

    assert.equal(engine.isPreJoinExpired(1000, 1000 + PRE_JOIN_TIMEOUT_MS - 1), false);
    assert.equal(engine.isPreJoinExpired(1000, 1000 + PRE_JOIN_TIMEOUT_MS), true);
    assert.equal(engine.nextPreJoinDeadline([5000, 2000, 8000]), 2000 + PRE_JOIN_TIMEOUT_MS);
    assert.equal(engine.nextPreJoinDeadline([]), null);

    assert.equal(engine.canAcceptPendingFrame(0, 0, MAX_PENDING_FRAME_BYTES, 64), true);
    assert.equal(engine.canAcceptPendingFrame(0, 1, MAX_PENDING_FRAME_BYTES, 64), false);
    assert.equal(engine.canAcceptPendingFrame(64, 0, 10, 64), false);

    // Raising maxSnapshotBytes above 16 MiB scales default maxPendingFrameBytes so
    // at least one valid snapshot frame can be queued.
    const largeSnapshotEngine = new SessionEngine({ maxSnapshotBytes: 20_000_000 });
    assert.equal(largeSnapshotEngine.canAcceptPendingFrame(0, 0, 17 * 1024 * 1024, 64), true);
  });

  it("SessionEngine ignores CLOSING sockets for capacity/reclaim and expires legacy null-attachment sockets", () => {
    const engine = new SessionEngine({
      preJoinTimeoutMs: PRE_JOIN_TIMEOUT_MS,
      maxPeersPerSession: 2,
    });

    const makeFakeSocket = (
      readyState: number,
      isJoined: boolean,
      initialUnjoinedAt: number | null,
    ): ReconcileSocketLike & {
      markedAt: number | null;
      timedOut: boolean;
      mutableUnjoinedAt: number | null;
    } => {
      const sock = {
        readyState,
        isJoined,
        mutableUnjoinedAt: initialUnjoinedAt,
        markedAt: null as number | null,
        timedOut: false,
        get unjoinedAt() {
          return sock.mutableUnjoinedAt;
        },
        markUnjoined(now: number) {
          sock.markedAt = now;
          sock.mutableUnjoinedAt = now;
        },
        closeForTimeout() {
          sock.timedOut = true;
          sock.readyState = 2; // CLOSING
        },
      };
      return sock;
    };

    // CLOSING (readyState = 2) sockets must not consume capacity or prevent empty-session reclaim.
    const closingA = makeFakeSocket(2, false, 1000);
    const closingB = makeFakeSocket(2, true, null);
    assert.equal(engine.countOpenSockets([closingA, closingB]), 0);
    assert.equal(engine.checkPeerCapacity(engine.countOpenSockets([closingA, closingB])).ok, true);
    assert.deepEqual(engine.reconcileAlarm([closingA, closingB], 50_000, EMPTY_SESSION_TTL_MS), {
      kind: "delete-session",
    });

    // Legacy null-attachment OPEN socket gets backfilled with unjoinedAt and then closed on expiry.
    const legacy = makeFakeSocket(WS_READY_STATE_OPEN, false, null);
    const firstAction = engine.computeSyncAlarm([legacy], 10_000, EMPTY_SESSION_TTL_MS);
    assert.equal(legacy.markedAt, 10_000);
    assert.deepEqual(firstAction, { kind: "set-alarm", at: 10_000 + PRE_JOIN_TIMEOUT_MS });

    const expireAction = engine.reconcileAlarm(
      [legacy],
      10_000 + PRE_JOIN_TIMEOUT_MS,
      EMPTY_SESSION_TTL_MS,
    );
    assert.equal(legacy.timedOut, true);
    assert.deepEqual(expireAction, {
      kind: "set-alarm",
      at: 10_000 + PRE_JOIN_TIMEOUT_MS + EMPTY_SESSION_TTL_MS,
    });

    // Once closed and lingering in CLOSING (readyState = 2), idle alarm reclaims the session.
    assert.equal(legacy.readyState, 2);
    assert.deepEqual(
      engine.reconcileAlarm(
        [legacy],
        10_000 + PRE_JOIN_TIMEOUT_MS + EMPTY_SESSION_TTL_MS,
        EMPTY_SESSION_TTL_MS,
      ),
      { kind: "delete-session" },
    );
  });

  it("Cloudflare Durable Object session and shared CollabSessionController preserve unjoined alarms, caps, serialized appendLog, and comment guards", () => {
    const sessionSource = readFileSync(
      new URL("../workers/collab/src/session.ts", import.meta.url),
      "utf8",
    );
    const controllerSource = readFileSync(
      new URL("../packages/collab-core/src/session-controller.ts", import.meta.url),
      "utf8",
    );
    assert.match(sessionSource, /unjoinedAt:\s*Date\.now\(\)/);
    assert.match(sessionSource, /reconcileAlarm/);
    assert.match(sessionSource, /computeSyncAlarm/);
    assert.match(sessionSource, /countOpenSockets/);
    assert.match(sessionSource, /WS_READY_STATE_OPEN/);
    assert.match(sessionSource, /socket\.close\(4008,\s*"Join timeout"\)/);
    assert.match(sessionSource, /private logQueue:\s*Promise<void>\s*=\s*Promise\.resolve\(\)/);
    assert.match(sessionSource, /countPeersForJoinCapacity/);
    assert.match(sessionSource, /private tablesEnsured = false;/);
    assert.match(sessionSource, /if \(this\.tablesEnsured\) return;/);
    assert.match(sessionSource, /deleteAll\(\);\s*this\.tablesEnsured = false;/);
    assert.match(sessionSource, /CollabSessionController/);

    assert.match(controllerSource, /private readonly joiningPeers = new Set<TPeer>\(\)/);
    assert.match(controllerSource, /authorizeMintInvite/);
    assert.match(controllerSource, /checkPeerCapacity\(/);
    assert.match(
      controllerSource,
      /allowClientComments:\s*attachment\.role === "host" && storedSnapshot === null/,
    );
  });
});
