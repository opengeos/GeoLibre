import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { routeCollabRequest } from "../workers/collab/src/router";
import {
  appendBoundedSessionLog,
  applyCommentMutation,
  authorizeHostAction,
  authorizeHostBearer,
  authorizeSnapshot,
  buildSessionStats,
  clearParticipantOverrides,
  createCollabInvite,
  extractBearerToken,
  formatDocUpdateError,
  MAX_COMMENTS_PER_SESSION,
  MAX_REPLIES_PER_COMMENT,
  MAX_SESSION_LOG_STORAGE_BYTES,
  MAX_SNAPSHOT_BYTES,
  MIN_COMMENT_INTERVAL_MS,
  normalizeLockedLayerIds,
  normalizeMode,
  parseClientFrame,
  parseStoredChat,
  parseStoredSessionLog,
  participantCanEdit,
  sanitizeColor,
  sanitizeCommentMutationAction,
  sanitizeCursor,
  sanitizeDisplayName,
  sanitizeView,
  SESSION_LOG_LIMIT,
  setParticipantOverride,
  shouldResyncRejectedSnapshot,
  tooLargeErrorMessage,
  toWireParticipant,
  type SessionLogEntry,
  type SessionParticipant,
} from "../packages/collab-core/src/index";

function participant(role: "host" | "guest", clientId: string = role): SessionParticipant {
  return {
    clientId,
    displayName: role,
    color: "#123456",
    role,
  };
}

/**
 * Transport implementations run these policy-level assertions against the
 * shared core. Adapter-specific suites may reuse the same scenarios over real
 * sockets; keeping the decisions here makes Cloudflare and Node relays agree.
 */
describe("collaboration relay conformance", () => {
  it("rejects a guest snapshot in a view-only session", () => {
    assert.deepEqual(authorizeSnapshot(participant("guest"), "view-only", 20), {
      ok: false,
      code: "forbidden",
      message: "This session is view-only.",
    });
  });

  it("applies participant overrides ahead of the session mode", () => {
    const guest = participant("guest");
    guest.editOverride = true;
    assert.equal(participantCanEdit(guest, "view-only"), true);
    assert.deepEqual(authorizeSnapshot(guest, "view-only", 20), { ok: true });

    guest.editOverride = false;
    assert.equal(participantCanEdit(guest, "co-edit"), false);
    // The message differs from the session-level refusal and is shown to the
    // user by both relays, so pin it: asserting only `ok === false` would let a
    // regression swap in the generic "This session is view-only." text.
    assert.deepEqual(authorizeSnapshot(guest, "co-edit", 20), {
      ok: false,
      code: "forbidden",
      message: "The host has set you to view-only.",
    });
  });

  it("resyncs a sender refused for a locked layer only (#3477)", () => {
    const stored = { layers: [{ id: "a", name: "A", opacity: 1 }] };
    const inbound = { layers: [{ id: "a", name: "A", opacity: 0 }] };
    const locked = authorizeSnapshot(
      participant("guest"),
      "co-edit",
      20,
      MAX_SNAPSHOT_BYTES,
      stored,
      inbound,
      ["a"],
    );
    assert.equal(locked.ok, false);
    assert.equal(shouldResyncRejectedSnapshot(locked), true);
    assert.equal(
      shouldResyncRejectedSnapshot(authorizeSnapshot(participant("guest"), "view-only", 20)),
      false,
    );
    assert.equal(
      shouldResyncRejectedSnapshot(authorizeSnapshot(participant("guest"), "co-edit", 20, 10)),
      false,
    );
    assert.equal(shouldResyncRejectedSnapshot({ ok: true }), false);
  });

  it("gates set-mode and set-participant-mode to the host", () => {
    const guest = participant("guest");
    const host = participant("host");
    assert.equal(
      authorizeHostAction(guest, "session mode"),
      "Only the host can change session mode.",
    );
    assert.equal(
      authorizeHostAction(guest, "participant permissions"),
      "Only the host can change participant permissions.",
    );
    assert.equal(authorizeHostAction(host, "session mode"), null);

    const target = participant("guest", "target");
    assert.equal(setParticipantOverride(guest, [target], "target", true), false);
    assert.equal(target.editOverride, undefined);
    assert.equal(setParticipantOverride(host, [target], "target", true), true);
    assert.equal(target.editOverride, true);
    assert.equal(setParticipantOverride(host, [host], "host", false), false);
  });

  it("rejects snapshots over the UTF-8 byte ceiling", () => {
    const host = participant("host");
    assert.deepEqual(authorizeSnapshot(host, "co-edit", MAX_SNAPSHOT_BYTES), { ok: true });
    const decision = authorizeSnapshot(host, "co-edit", MAX_SNAPSHOT_BYTES + 1);
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.code, "too-large");

    // The Node relay passes its own configured ceiling while the Worker takes
    // the default, so a regression that ignored `maxBytes` would still satisfy
    // the assertions above. Pin the explicit argument too.
    assert.deepEqual(authorizeSnapshot(host, "co-edit", 64, 64), { ok: true });
    const custom = authorizeSnapshot(host, "co-edit", 65, 64);
    assert.equal(custom.ok, false);
    if (!custom.ok) assert.equal(custom.code, "too-large");
  });

  it("drops corrupt entries when reading a persisted chat log", () => {
    // Both relays read chat back out of storage, so this guard belongs to the
    // shared core: a tampered or partially written record must not reach a
    // joiner, where a bad coordinate crashes `coordinate.lat.toFixed`.
    const good = {
      id: "1",
      clientId: "c",
      displayName: "Ada",
      color: "#123456",
      text: "hello",
      ts: 1,
      coordinate: null,
    };
    assert.deepEqual(parseStoredChat(JSON.stringify([good])), [good]);
    assert.deepEqual(parseStoredChat("not json"), []);
    assert.deepEqual(parseStoredChat(JSON.stringify({ not: "an array" })), []);
    assert.deepEqual(parseStoredChat(undefined), []);
    for (const bad of [
      { ...good, color: "red" },
      { ...good, text: "" },
      { ...good, ts: Number.NaN },
      { ...good, coordinate: { lng: "x", lat: 1 } },
      { ...good, id: 7 },
    ]) {
      assert.deepEqual(parseStoredChat(JSON.stringify([bad])), [], JSON.stringify(bad));
    }
    // A corrupt neighbour does not take the valid entries with it.
    assert.deepEqual(parseStoredChat(JSON.stringify([good, { ...good, text: "" }])), [good]);
  });

  it("sanitizes untrusted presence viewports", () => {
    // Both relays run sanitizeView over presence frames, so its contract belongs
    // in the shared suite alongside the permission rules.
    assert.equal(sanitizeView(null), null);
    assert.equal(sanitizeView({ center: "nope" }), null);
    assert.equal(sanitizeView({ center: [Number.NaN, 1] }), null);
    assert.deepEqual(sanitizeView({ center: [1, 2] }), {
      center: [1, 2],
      zoom: 0,
      bearing: 0,
      pitch: 0,
    });
    assert.deepEqual(sanitizeView({ center: [1, 2], bbox: [1, 2, 3, 4] })?.bbox, [1, 2, 3, 4]);
    assert.equal(sanitizeView({ center: [1, 2], bbox: [1, 2, 3] })?.bbox, undefined);
  });

  it("clears sticky overrides when the host changes the session mode", () => {
    const host = participant("host");
    const guest = participant("guest");
    guest.editOverride = true;
    assert.equal(clearParticipantOverrides([host, guest]), true);
    assert.equal(guest.editOverride, undefined);
    assert.equal(clearParticipantOverrides([host, guest]), false);
    assert.equal(normalizeMode("invalid"), "co-edit");
    assert.equal(normalizeMode("view-only"), "view-only");
  });

  it("normalizes participants and sanitizes untrusted join/presence fields", () => {
    const guest = participant("guest");
    assert.equal(toWireParticipant(guest).editOverride, null);
    assert.equal(sanitizeDisplayName(42), "Guest");
    // A whitespace-only name is truthy, so it used to slip past the fallback and
    // reach the roster, every participants broadcast, and every chat author.
    assert.equal(sanitizeDisplayName("   "), "Guest");
    assert.equal(sanitizeDisplayName("  Ada  "), "Ada");
    assert.equal(sanitizeColor("red"), "#888888");
    assert.deepEqual(sanitizeCursor({ lng: -71, lat: 42, extra: "drop" }), {
      lng: -71,
      lat: 42,
    });
    assert.equal(sanitizeCursor({ lng: Number.NaN, lat: 42 }), null);
  });
});

describe("COLLAB_MAX_SNAPSHOT_BYTES default", () => {
  it("matches MAX_SNAPSHOT_BYTES in docker-compose.yml and the collab-node README", () => {
    const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8");
    const composeDefault = compose.match(/\$\{COLLAB_MAX_SNAPSHOT_BYTES:-(\d+)\}/);
    assert.ok(composeDefault, "docker-compose.yml sets COLLAB_MAX_SNAPSHOT_BYTES");
    assert.equal(Number(composeDefault[1]), MAX_SNAPSHOT_BYTES);

    const readme = readFileSync(
      new URL("../workers/collab-node/README.md", import.meta.url),
      "utf8",
    );
    assert.match(readme, new RegExp(`\\(default\\s+\`${MAX_SNAPSHOT_BYTES}\``));
  });
});

describe("shared comment-mutation, session log, framing, and stats helpers", () => {
  const validComment = {
    id: "c1",
    anchor: { type: "point" as const, lngLat: [10, 20] as [number, number] },
    author: { name: "Ada", color: "#123456" },
    body: "Check road width",
    createdAt: "2026-01-01T00:00:00.000Z",
    resolved: false,
    replies: [],
  };

  it("validates comment-mutation shape before permissions and applies add/reply/toggle/delete", () => {
    const viewer = participant("guest", "viewer-1");
    const editor = participant("guest", "editor-1");

    // Malformed action from view-only guest must return bad-message, not forbidden.
    const badFromViewer = applyCommentMutation({
      participant: viewer,
      mode: "view-only",
      message: { type: "comment-mutation", action: { type: "add", comment: null } },
      storedComments: [],
      currentDocBytes: 0,
      maxDocBytes: 100_000,
      now: 1000,
    });
    assert.equal(badFromViewer.status, "error");
    if (badFromViewer.status === "error") assert.equal(badFromViewer.code, "bad-message");

    // Valid action from view-only guest must return forbidden.
    const validFromViewer = applyCommentMutation({
      participant: viewer,
      mode: "view-only",
      message: { type: "comment-mutation", action: { type: "add", comment: validComment } },
      storedComments: [],
      currentDocBytes: 0,
      maxDocBytes: 100_000,
      now: 1000,
    });
    assert.equal(validFromViewer.status, "error");
    if (validFromViewer.status === "error") assert.equal(validFromViewer.code, "forbidden");

    // Add comment, tolerating corrupt null entries already in storedComments.
    const added = applyCommentMutation({
      participant: editor,
      mode: "co-edit",
      message: { type: "comment-mutation", action: { type: "add", comment: validComment } },
      storedComments: [null, "corrupt"],
      currentDocBytes: 100,
      maxDocBytes: 100_000,
      now: 1000,
    });
    assert.equal(added.status, "ok");
    if (added.status !== "ok") return;
    assert.equal(added.updatedComments.length, 1);
    assert.equal(added.nextLastCommentTs, 1000);

    // Rate-limited within MIN_COMMENT_INTERVAL_MS.
    const limited = applyCommentMutation({
      participant: { ...editor, lastCommentTs: 1000 },
      mode: "co-edit",
      message: { type: "comment-mutation", action: { type: "delete", commentId: "c1" } },
      storedComments: added.updatedComments,
      currentDocBytes: 200,
      maxDocBytes: 100_000,
      now: 1000 + MIN_COMMENT_INTERVAL_MS - 1,
    });
    assert.equal(limited.status, "rate-limited");

    // Reply, toggle-resolve, and delete.
    const replied = applyCommentMutation({
      participant: { ...editor, lastCommentTs: 1000 },
      mode: "co-edit",
      message: {
        type: "comment-mutation",
        action: {
          type: "reply",
          commentId: "c1",
          reply: {
            id: "r1",
            author: { name: "Bob", color: "#abcdef" },
            body: "Done",
            createdAt: "2026-01-01T00:01:00.000Z",
          },
        },
      },
      storedComments: added.updatedComments,
      currentDocBytes: 200,
      maxDocBytes: 100_000,
      now: 2000,
    });
    assert.equal(replied.status, "ok");
    if (replied.status !== "ok") return;
    assert.equal((replied.updatedComments[0].replies as unknown[]).length, 1);

    const toggled = applyCommentMutation({
      participant: { ...editor, lastCommentTs: 2000 },
      mode: "co-edit",
      message: {
        type: "comment-mutation",
        action: { type: "toggle-resolve", commentId: "c1" },
      },
      storedComments: replied.updatedComments,
      currentDocBytes: 300,
      maxDocBytes: 100_000,
      now: 3000,
    });
    assert.equal(toggled.status, "ok");
    if (toggled.status !== "ok") return;
    assert.equal(toggled.updatedComments[0].resolved, true);

    const deleted = applyCommentMutation({
      participant: { ...editor, lastCommentTs: 3000 },
      mode: "co-edit",
      message: { type: "comment-mutation", action: { type: "delete", commentId: "c1" } },
      storedComments: toggled.updatedComments,
      currentDocBytes: 300,
      maxDocBytes: 100_000,
      now: 4000,
    });
    assert.equal(deleted.status, "ok");
    if (deleted.status !== "ok") return;
    assert.equal(deleted.updatedComments.length, 0);

    // Enforces session comment cap, reply cap, and document byte ceiling.
    const fullComments = Array.from({ length: MAX_COMMENTS_PER_SESSION }, (_, i) => ({
      ...validComment,
      id: `existing-${i}`,
    }));
    const capped = applyCommentMutation({
      participant: editor,
      mode: "co-edit",
      message: { type: "comment-mutation", action: { type: "add", comment: validComment } },
      storedComments: fullComments,
      currentDocBytes: 100,
      maxDocBytes: 10_000_000,
      now: 5000,
    });
    assert.equal(capped.status, "error");

    const fullReplies = Array.from({ length: MAX_REPLIES_PER_COMMENT }, (_, i) => ({
      id: `r-${i}`,
    }));
    const replyCapped = applyCommentMutation({
      participant: editor,
      mode: "co-edit",
      message: {
        type: "comment-mutation",
        action: {
          type: "reply",
          commentId: "c1",
          reply: { id: "r-over", author: { name: "B", color: "#112233" }, body: "hi" },
        },
      },
      storedComments: [{ ...validComment, replies: fullReplies }],
      currentDocBytes: 100,
      maxDocBytes: 10_000_000,
      now: 6000,
    });
    assert.equal(replyCapped.status, "error");

    const tooLarge = applyCommentMutation({
      participant: editor,
      mode: "co-edit",
      message: { type: "comment-mutation", action: { type: "add", comment: validComment } },
      storedComments: [],
      currentDocBytes: 990,
      maxDocBytes: 1000,
      now: 7000,
    });
    assert.equal(tooLarge.status, "error");
    assert.equal(sanitizeCommentMutationAction({ type: "unknown" }).ok, false);
  });

  it("parses and bounds session logs in single-pass O(n) time", (t) => {
    assert.deepEqual(parseStoredSessionLog(null), []);
    assert.deepEqual(parseStoredSessionLog("not-json"), []);
    assert.deepEqual(parseStoredSessionLog("{}"), []);
    const sample: SessionLogEntry = { type: "leave", ts: 1, clientId: "c1" };
    assert.deepEqual(parseStoredSessionLog([sample]), [sample]);
    assert.deepEqual(parseStoredSessionLog(JSON.stringify([sample])), [sample]);

    // Count + UTF-8 byte cap (3-byte CJK chars).
    const utf8 = new TextEncoder();
    const initial: SessionLogEntry[] = [
      {
        type: "join",
        ts: 1,
        clientId: "a",
        identity: { provider: "p", userId: "u", username: "春".repeat(40) },
      },
      {
        type: "join",
        ts: 2,
        clientId: "b",
        identity: { provider: "p", userId: "u", username: "夏".repeat(40) },
      },
    ];
    const nextEntry: SessionLogEntry = { type: "leave", ts: 3, clientId: "c" };
    const bounded = appendBoundedSessionLog(initial, nextEntry, 10, 220);
    assert.deepEqual(bounded.log, [nextEntry]);
    assert.ok(utf8.encode(bounded.serialized).length <= 220);

    // Oversized single entry is preserved alone.
    const huge: SessionLogEntry = {
      type: "join",
      ts: 4,
      clientId: "huge",
      identity: {
        provider: "p",
        userId: "x".repeat(MAX_SESSION_LOG_STORAGE_BYTES + 1000),
        username: "h",
      },
    };
    const hugeRes = appendBoundedSessionLog(initial, huge);
    assert.deepEqual(hugeRes.log, [huge]);

    // Deterministic O(n) algorithmic check: trimming 5000 entries drops thousands
    // of entries in a single index pass (at most 2 array slices total, and one
    // JSON.stringify per dropped entry plus initial and final array checks).
    const many: SessionLogEntry[] = Array.from({ length: SESSION_LOG_LIMIT }, (_, i) => ({
      type: "snapshot",
      ts: i,
      rev: i,
      origin: `origin-${i}`,
    }));
    const origSlice = Array.prototype.slice;
    let sliceCalls = 0;
    const stringifySpy = t.mock.method(JSON, "stringify");
    Array.prototype.slice = function (this: unknown[], ...args: Parameters<typeof origSlice>) {
      sliceCalls += 1;
      return origSlice.apply(this, args);
    };
    let trimmed: { log: SessionLogEntry[]; serialized: string };
    try {
      trimmed = appendBoundedSessionLog(many, {
        type: "snapshot",
        ts: 9999,
        rev: 9999,
        origin: "last",
      });
    } finally {
      Array.prototype.slice = origSlice;
    }
    const stringifyCalls = stringifySpy.mock.callCount();
    stringifySpy.mock.restore();

    const dropped = SESSION_LOG_LIMIT - trimmed.log.length;
    assert.ok(
      dropped > 1000,
      `expected >1000 entries dropped to trigger byte trim, got ${dropped}`,
    );
    assert.equal(trimmed.log.at(-1)?.ts, 9999);
    assert.equal(trimmed.log[0]?.ts, SESSION_LOG_LIMIT - trimmed.log.length + 1);
    assert.ok(utf8.encode(trimmed.serialized).length <= MAX_SESSION_LOG_STORAGE_BYTES);
    assert.ok(
      sliceCalls <= 2,
      `expected single-pass O(n) trimming with at most 2 array slices, got ${sliceCalls}`,
    );
    assert.equal(
      stringifyCalls,
      dropped + 2,
      `expected exactly dropped + 2 JSON.stringify calls (${dropped + 2}), got ${stringifyCalls}`,
    );
  });

  it("shares framing, bearer auth, invite, and session stats builders", () => {
    assert.equal(parseClientFrame("{").ok, false);
    assert.equal(parseClientFrame("[]").ok, false);
    assert.equal(parseClientFrame('{"type":"presence"}').ok, true);
    assert.equal(tooLargeErrorMessage().code, "too-large");

    assert.equal(
      formatDocUpdateError(
        { status: "error", code: "forbidden", message: "This session is view-only." },
        { editOverride: false },
      ).message,
      "The host has set you to view-only.",
    );
    assert.equal(
      formatDocUpdateError({ status: "reverted", layerName: "Parcels" }, {}).code,
      "layer-locked",
    );

    const invite = createCollabInvite(
      { type: "mint-invite", role: "view-only", maxUses: 3 },
      1234,
      () => "tok-1",
    );
    assert.deepEqual(invite, {
      token: "tok-1",
      role: "view-only",
      createdAt: 1234,
      maxUses: 3,
      useCount: 0,
      revoked: false,
    });
    assert.deepEqual(normalizeLockedLayerIds(["a", 42, "b", null]), ["a", "b"]);

    assert.equal(extractBearerToken("Bearer  abc  "), "abc");
    assert.equal(extractBearerToken("bearer  abc  "), "abc");
    assert.equal(extractBearerToken("BEARER\tabc"), "abc");
    assert.equal(extractBearerToken("Basic xyz"), "");
    assert.deepEqual(authorizeHostBearer("secret", undefined), {
      ok: false,
      status: 401,
      error: "Unauthorized",
    });
    assert.deepEqual(authorizeHostBearer("secret", "Bearer wrong"), {
      ok: false,
      status: 403,
      error: "Forbidden",
    });
    assert.deepEqual(authorizeHostBearer("", "Bearer anything"), {
      ok: false,
      status: 403,
      error: "Forbidden",
    });
    assert.deepEqual(authorizeHostBearer("secret", "Bearer secret"), { ok: true });
    assert.deepEqual(authorizeHostBearer("secret", "bearer secret"), { ok: true });

    const stats = buildSessionStats({
      sessionId: "ABCD2345",
      mode: "view-only",
      requireIdentity: true,
      rev: 7,
      participants: [
        { role: "host", crdt: true },
        { role: "guest", editOverride: true, crdt: true },
        { role: "guest", crdt: false },
      ],
      document: {
        baseBytes: 1200,
        logBytes: 300,
        logEntries: 3,
        totalBytes: 1500,
        compactionCount: 1,
        hasDocument: true,
        checkpoint: { createdAt: 1000, rev: 5, baseBytes: 1200, ySnapshotBytes: 24 },
      },
      lockedLayerCount: 2,
      chatCount: 4,
      createdAt: 100,
      updatedAt: 2000,
      expiresAt: null,
    });
    assert.deepEqual(stats.peers, {
      active: 3,
      hosts: 1,
      guests: 2,
      editors: 2,
      viewers: 1,
      crdt: 2,
      snapshot: 1,
    });
    assert.equal(stats.document.checkpoint?.ySnapshotBytes, 24);
  });

  it("forwards /snapshot and /stats routes through the Cloudflare Worker router with query params, Authorization, and CORS headers", async () => {
    const captured: Array<{
      sessionId: string;
      url: string;
      method: string;
      auth: string | null;
      accept: string | null;
    }> = [];
    const env = {
      getSessionStub(sessionId: string) {
        return {
          async fetch(input: Request | string) {
            const req = typeof input === "string" ? new Request(input) : input;
            captured.push({
              sessionId,
              url: req.url,
              method: req.method,
              auth: req.headers.get("Authorization"),
              accept: req.headers.get("Accept"),
            });
            if (new URL(req.url).pathname === "/snapshot") {
              return new Response(new Uint8Array([1, 2, 3]), {
                status: 200,
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Cache-Control": "no-store",
                  "X-Collab-Rev": "4",
                  "X-Collab-State-Vector": "AA==",
                  "X-Collab-Y-Snapshot": "AQ==",
                  "Access-Control-Expose-Headers":
                    "X-Collab-Rev, X-Collab-State-Vector, X-Collab-Y-Snapshot",
                },
              });
            }
            return new Response(JSON.stringify({ sessionId, ok: true }), {
              status: 200,
              headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
            });
          },
        };
      },
    };

    const snapRes = await routeCollabRequest(
      new Request(
        "https://collab.geolibre.app/sessions/ABCD2345/snapshot?format=binary&checkpoint=1",
        {
          method: "GET",
          headers: {
            Authorization: "bearer host-secret",
            Accept: "application/octet-stream",
          },
        },
      ),
      env,
    );
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(
      snapRes.headers.get("Access-Control-Expose-Headers"),
      "X-Collab-Rev, X-Collab-State-Vector, X-Collab-Y-Snapshot",
    );
    assert.equal(snapRes.headers.get("X-Collab-Rev"), "4");
    assert.deepEqual(new Uint8Array(await snapRes.arrayBuffer()), new Uint8Array([1, 2, 3]));

    assert.equal(captured.length, 1);
    assert.equal(captured[0].sessionId, "ABCD2345");
    assert.equal(captured[0].auth, "bearer host-secret");
    assert.equal(captured[0].accept, "application/octet-stream");
    const forwardedSnapUrl = new URL(captured[0].url);
    assert.equal(forwardedSnapUrl.pathname, "/snapshot");
    assert.equal(forwardedSnapUrl.searchParams.get("format"), "binary");
    assert.equal(forwardedSnapUrl.searchParams.get("checkpoint"), "1");
    assert.equal(forwardedSnapUrl.searchParams.get("_sessionId"), "ABCD2345");

    const statsRes = await routeCollabRequest(
      new Request("https://collab.geolibre.app/sessions/ABCD2345/stats", {
        method: "GET",
        headers: { Authorization: "Bearer host-secret" },
      }),
      env,
    );
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await statsRes.json(), { sessionId: "ABCD2345", ok: true });
    assert.equal(captured.length, 2);
    const forwardedStatsUrl = new URL(captured[1].url);
    assert.equal(forwardedStatsUrl.pathname, "/stats");
    assert.equal(forwardedStatsUrl.searchParams.get("_sessionId"), "ABCD2345");
    assert.equal(captured[1].auth, "Bearer host-secret");
  });
});
