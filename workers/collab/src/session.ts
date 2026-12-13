import { DurableObject } from "cloudflare:workers";
import type {
  CollabInvite,
  CollabParticipant,
  ClientMessage,
  CollaborationMode,
  PresenceEntry,
  ServerMessage,
  SessionLogEntry,
} from "./protocol";
import { preserveStoredComments } from "./comment-validate";
import {
  appendBoundedChatHistory,
  appendBoundedSessionLog,
  applyCommentMutation,
  authorizeHostAction,
  authorizeHostBearer,
  authorizeSnapshot,
  buildSessionStats,
  createCollabInvite,
  extractBearerToken,
  formatDocUpdateError,
  RELAY_SNAPSHOT_ORIGIN,
  resolveJoin,
  shouldLogDocUpdate,
  shouldResyncRejectedSnapshot,
  clearParticipantOverrides,
  EMPTY_SESSION_TTL_MS,
  getParticipantKey,
  isIdentityConfigured,
  MAX_SNAPSHOT_BYTES,
  normalizeLockedLayerIds,
  parseStoredChat,
  parseStoredSessionLog,
  prepareChatMessage,
  normalizeMode,
  participantCanEdit,
  sanitizeCursor,
  sanitizeView,
  SessionEngine,
  setParticipantOverride,
  timingSafeEqual,
  tooLargeErrorMessage,
  toWireParticipant,
  WS_READY_STATE_OPEN,
  type ReconcileSocketLike,
  type SessionDocumentStats,
  type SessionParticipant,
  CRDT_FEATURE,
} from "@geolibre/collab-core";
import { encodeBase64, Y } from "@geolibre/collab-core/crdt";
import {
  chunkBytes,
  docUpdateMessages,
  joinBytes,
  MAX_DOC_BYTES,
  RelayDoc,
  type DocCheckpoint,
  type DocStorage,
} from "@geolibre/collab-core/crdt-relay";

/** Parse the stored snapshot defensively: a corrupt value yields null rather
 *  than throwing (which would lock joiners out of the session). */
function parseStoredSnapshot(snapshot: string | undefined): unknown {
  if (!snapshot) return null;
  try {
    return JSON.parse(snapshot);
  } catch {
    return null;
  }
}

export interface Env {
  COLLAB_SESSION: DurableObjectNamespace<CollabSession>;
  /** Optional deployment-specific snapshot ceiling, expressed in bytes. */
  COLLAB_MAX_SNAPSHOT_BYTES?: string;
  /** Optional ceiling on a session's op-level document, in bytes. */
  COLLAB_MAX_DOC_BYTES?: string;
  /** Optional allowed origins list for session creation. */
  ALLOWED_ORIGINS?: string;
  /**
   * HMAC-SHA256 secret shared with this deployment's identity issuer. Unset
   * (the default) disables identity entirely: `identityToken` is ignored, every
   * joiner is anonymous, and "require a signed-in account" cannot be turned on.
   * Set it with `wrangler secret put COLLAB_IDENTITY_SECRET`.
   */
  COLLAB_IDENTITY_SECRET?: string;
  /** Cloudflare Rate Limiting binding required for `POST /sessions`. */
  COLLAB_RATE_LIMITER: RateLimit;
}

// The snapshot cap, empty-session TTL, and chat limits now live in
// `@geolibre/collab-core` (imported above) so both relays enforce one set of
// numbers; see that module for why each value is what it is.

// Stateless and reused across frames (snapshots can arrive several times a
// second), so we don't allocate a new encoder per message.
const ENCODER = new TextEncoder();

/**
 * The shared `SessionParticipant` state, serialized onto a hibernatable socket.
 * `editOverride`, `lastChatTs`, and `lastCommentTs` ride on the attachment so
 * they survive a hibernation wake; none is persisted to storage, because each is
 * keyed to a per-socket clientId (#754, Part 3).
 *
 * Deliberately an alias rather than an interface restating the fields: a copy
 * would compile fine while silently reintroducing the drift the extraction into
 * `@geolibre/collab-core` exists to prevent.
 */
type SocketAttachment = SessionParticipant;

interface UnjoinedSocketAttachment {
  unjoinedAt: number;
}

type RawSocketAttachment = SocketAttachment | UnjoinedSocketAttachment;

function isJoinedAttachment(raw: RawSocketAttachment | null | undefined): raw is SocketAttachment {
  return !!raw && typeof (raw as SocketAttachment).clientId === "string";
}

function isUnjoinedAttachment(
  raw: RawSocketAttachment | null | undefined,
): raw is UnjoinedSocketAttachment {
  return (
    !!raw &&
    typeof (raw as UnjoinedSocketAttachment).unjoinedAt === "number" &&
    !isJoinedAttachment(raw)
  );
}

type PresenceState = PresenceEntry;

/**
 * One live collaboration session. All participants of a given session code land
 * on the same instance (addressed by `idFromName(code)`), so the actor can fan
 * messages out to every connected socket.
 *
 * Durable storage holds the latest project snapshot, a monotonic revision, the
 * session mode, and the host token — everything a late joiner needs after the
 * actor has hibernated. Presence (cursors/viewports) is in-memory only and is
 * naturally re-established as participants move.
 */
export class CollabSession extends DurableObject<Env> {
  // Re-established lazily after a hibernation wake; never persisted.
  private presence = new Map<string, PresenceState>();
  // Tracks sockets currently awaiting `resolveJoin` so a second `join` frame
  // cannot race through the duplicate-join guard or peer-capacity check while
  // storage reads or identity verification are in flight.
  private joiningSockets = new Set<WebSocket>();

  // The session's authoritative Yjs document, loaded on first use after each
  // wake (see `relayDocument`). `rev` mirrors the stored counter while it is.
  private relayDoc: RelayDoc | null = null;
  private rev = 0;
  // When each origin's last change was logged; see shouldLogDocUpdate.
  private lastLogged = new Map<string, number>();
  private commentWrite = false;
  // Serializes session-log read-modify-write updates so concurrent fire-and-forget
  // `appendLog` calls never clobber each other.
  private logQueue: Promise<void> = Promise.resolve();
  private engine: SessionEngine | null = null;
  private tablesEnsured = false;

  private sessionEngine(): SessionEngine {
    if (!this.engine) {
      this.engine = new SessionEngine({ maxSnapshotBytes: this.maxSnapshotBytes() });
    }
    return this.engine;
  }

  private maxDocBytes(): number {
    const configured = Number(this.env.COLLAB_MAX_DOC_BYTES);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : MAX_DOC_BYTES;
  }

  /**
   * Row-chunked document storage in this object's SQLite database: a base
   * state plus an append-only log of the updates since, each split into
   * values under the 2 MB SQLite cap.
   */
  private docStorage(): DocStorage {
    const sql = this.ctx.storage.sql;
    return {
      load: () => {
        this.ensureTables();
        const base = sql
          .exec<{ value: ArrayBuffer }>("SELECT value FROM collab_doc_base ORDER BY seq")
          .toArray()
          .map((row) => new Uint8Array(row.value));
        const log = new Map<number, Uint8Array[]>();
        for (const row of sql
          .exec<{
            entry: number;
            value: ArrayBuffer;
          }>("SELECT entry, value FROM collab_doc_log ORDER BY entry, part")
          .toArray()) {
          const parts = log.get(row.entry) ?? [];
          parts.push(new Uint8Array(row.value));
          log.set(row.entry, parts);
        }
        return {
          base: base.length ? joinBytes(base) : null,
          log: Array.from(log.values(), (parts) => joinBytes(parts)),
        };
      },
      append: (update) => {
        this.ensureTables();
        // One transaction, so a failure cannot leave a partial entry that
        // would break every later load.
        this.ctx.storage.transactionSync(() => {
          const next =
            sql
              .exec<{ entry: number | null }>("SELECT MAX(entry) AS entry FROM collab_doc_log")
              .toArray()[0]?.entry ?? -1;
          chunkBytes(update).forEach((part, index) => {
            sql.exec(
              "INSERT INTO collab_doc_log (entry, part, value) VALUES (?, ?, ?)",
              next + 1,
              index,
              part.slice().buffer,
            );
          });
        });
      },
      replace: (base, checkpoint) => {
        this.ensureTables();
        this.ctx.storage.transactionSync(() => {
          sql.exec("DELETE FROM collab_doc_base");
          sql.exec("DELETE FROM collab_doc_log");
          chunkBytes(base).forEach((part, index) => {
            sql.exec(
              "INSERT INTO collab_doc_base (seq, value) VALUES (?, ?)",
              index,
              part.slice().buffer,
            );
          });
          if (checkpoint) {
            sql.exec(
              `INSERT OR REPLACE INTO collab_doc_checkpoint
                (id, snapshot, created_at, rev, base_bytes, compaction_count)
               VALUES (1, ?, ?, ?, ?, ?)`,
              checkpoint.snapshot.slice().buffer,
              checkpoint.createdAt,
              checkpoint.rev ?? null,
              checkpoint.baseBytes,
              checkpoint.compactionCount ?? 1,
            );
          }
        });
      },
      loadCheckpoint: () => {
        this.ensureTables();
        const rows = sql
          .exec<{
            snapshot: ArrayBuffer;
            created_at: number;
            rev: number | null;
            base_bytes: number;
            compaction_count: number;
          }>(
            "SELECT snapshot, created_at, rev, base_bytes, compaction_count FROM collab_doc_checkpoint WHERE id = 1",
          )
          .toArray();
        const row = rows[0];
        if (!row) return null;
        return {
          snapshot: new Uint8Array(row.snapshot),
          createdAt: row.created_at,
          ...(row.rev !== null ? { rev: row.rev } : {}),
          baseBytes: row.base_bytes,
          compactionCount: Number(row.compaction_count) || 0,
        };
      },
      saveCheckpoint: (checkpoint: DocCheckpoint) => {
        this.ensureTables();
        sql.exec(
          `INSERT OR REPLACE INTO collab_doc_checkpoint
            (id, snapshot, created_at, rev, base_bytes, compaction_count)
           VALUES (1, ?, ?, ?, ?, ?)`,
          checkpoint.snapshot.slice().buffer,
          checkpoint.createdAt,
          checkpoint.rev ?? null,
          checkpoint.baseBytes,
          checkpoint.compactionCount ?? 1,
        );
      },
    };
  }

  /**
   * Read persisted document size and checkpoint telemetry from SQLite metadata
   * without hydrating the Yjs document or loading chunk BLOBs or legacy KV
   * snapshots into memory.
   */
  private readDocStorageStats(storedRev?: number): SessionDocumentStats {
    if (this.relayDoc) return this.relayDoc.getDocStats();
    this.ensureTables();
    const sql = this.ctx.storage.sql;
    const baseRow = sql
      .exec<{ bytes: number }>(
        "SELECT COALESCE(SUM(LENGTH(value)), 0) AS bytes FROM collab_doc_base",
      )
      .toArray()[0];
    const logRow = sql
      .exec<{ entries: number; bytes: number }>(
        "SELECT COUNT(DISTINCT entry) AS entries, COALESCE(SUM(LENGTH(value)), 0) AS bytes FROM collab_doc_log",
      )
      .toArray()[0];
    const checkpointRow = sql
      .exec<{
        created_at: number;
        rev: number | null;
        base_bytes: number;
        compaction_count: number;
        snapshot_bytes: number;
      }>(
        "SELECT created_at, rev, base_bytes, compaction_count, LENGTH(snapshot) AS snapshot_bytes FROM collab_doc_checkpoint WHERE id = 1",
      )
      .toArray()[0];
    const legacyChunks =
      sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM collab_snapshot_chunks").toArray()[0]?.n ??
      0;
    const baseBytes = Number(baseRow?.bytes) || 0;
    const logBytes = Number(logRow?.bytes) || 0;
    const logEntries = Number(logRow?.entries) || 0;
    const totalBytes = baseBytes + logBytes;
    // Pre-chunking legacy KV snapshots always advanced rev >= 1 when persisted,
    // so checking storedRev avoids loading the full KV value on /stats.
    return {
      baseBytes,
      logBytes,
      logEntries,
      totalBytes,
      compactionCount: checkpointRow ? Number(checkpointRow.compaction_count) || 0 : 0,
      hasDocument: totalBytes > 0 || legacyChunks > 0 || (storedRev ?? 0) > 0,
      checkpoint: checkpointRow
        ? {
            createdAt: checkpointRow.created_at,
            ...(checkpointRow.rev !== null ? { rev: checkpointRow.rev } : {}),
            baseBytes: checkpointRow.base_bytes,
            ySnapshotBytes: Number(checkpointRow.snapshot_bytes) || 0,
          }
        : null,
    };
  }

  /**
   * The session document, opened (and, for a session that predates op-level
   * sync, migrated from its stored snapshot) on first use.
   */
  private async relayDocument(): Promise<RelayDoc> {
    if (this.relayDoc) return this.relayDoc;
    this.ensureTables();
    const hasDoc =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          "SELECT (SELECT COUNT(*) FROM collab_doc_base) + (SELECT COUNT(*) FROM collab_doc_log) AS n",
        )
        .toArray()[0].n > 0;
    const legacy = hasDoc ? null : parseStoredSnapshot(await this.readSnapshot());
    const storedRev = (await this.ctx.storage.get<number>("rev")) ?? 0;
    // Another frame may have opened it (and advanced rev) while this one
    // awaited; only the frame that creates the document sets rev.
    if (this.relayDoc) return this.relayDoc;
    this.rev = storedRev;
    this.relayDoc = new RelayDoc({
      storage: this.docStorage(),
      maxDocBytes: this.maxDocBytes(),
      legacySnapshot: () => legacy,
      onMigrated: () => {
        this.ctx.storage.sql.exec("DELETE FROM collab_snapshot_chunks");
        void this.ctx.storage.delete("snapshot");
      },
      onUpdate: (update, origin) => this.fanOutDocUpdate(update, origin),
      getRev: () => this.rev,
    });
    return this.relayDoc;
  }

  /**
   * Send one accepted document change to every other participant: as
   * `doc-update` frames to op-level clients, and as a whole `snapshot` to
   * clients still on the snapshot protocol.
   */
  private fanOutDocUpdate(update: Uint8Array, origin: string): void {
    this.rev += 1;
    const rev = this.rev;
    const now = Date.now();
    void this.ctx.storage.put({ rev, updatedAt: now });
    if (shouldLogDocUpdate(this.lastLogged, origin, now)) {
      void this.appendLog({ type: "snapshot", ts: now, rev, origin });
    }
    // Built on first use: a session may have no op-level (or no snapshot) peer.
    let frames: string[] | undefined;
    let snapshotPayload: string | null | undefined;
    for (const { socket, attachment } of this.attachedSockets()) {
      if (attachment.clientId === origin) continue;
      try {
        if (!attachment.crdt && (this.commentWrite || attachment.snapshotWithheld)) continue;
        if (attachment.crdt) {
          frames ??= docUpdateMessages(update, origin, rev, () => crypto.randomUUID()).map((m) =>
            JSON.stringify(m),
          );
          for (const frame of frames) socket.send(frame);
          continue;
        }
        if (snapshotPayload === undefined) {
          const payload = JSON.stringify({
            type: "snapshot",
            project: this.relayDoc!.materialize(),
            origin,
            rev,
          } satisfies ServerMessage);
          snapshotPayload =
            ENCODER.encode(payload).length > this.maxSnapshotBytes() ? null : payload;
        }
        if (snapshotPayload) {
          socket.send(snapshotPayload);
        } else if (!attachment.snapshotWithheld) {
          // This peer no longer holds the session's project; refuse its
          // snapshots from now on (see handleSnapshot).
          attachment.snapshotWithheld = true;
          socket.serializeAttachment(attachment);
          this.send(socket, tooLargeErrorMessage());
        }
      } catch {
        // A dead socket; its close handler reconciles.
      }
    }
  }

  private maxSnapshotBytes(): number {
    const configured = Number(this.env.COLLAB_MAX_SNAPSHOT_BYTES);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : MAX_SNAPSHOT_BYTES;
  }

  private ensureTables(): void {
    if (this.tablesEnsured) return;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_snapshot_chunks (seq INTEGER PRIMARY KEY, value TEXT NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_doc_base (seq INTEGER PRIMARY KEY, value BLOB NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_doc_log (entry INTEGER NOT NULL, part INTEGER NOT NULL, value BLOB NOT NULL, PRIMARY KEY (entry, part))",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_doc_checkpoint (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot BLOB NOT NULL, created_at INTEGER NOT NULL, rev INTEGER, base_bytes INTEGER NOT NULL, compaction_count INTEGER NOT NULL DEFAULT 1)",
    );
    const checkpointCols = this.ctx.storage.sql
      .exec<{ name: string }>("PRAGMA table_info(collab_doc_checkpoint)")
      .toArray()
      .map((c) => c.name);
    if (!checkpointCols.includes("compaction_count")) {
      this.ctx.storage.sql.exec(
        "ALTER TABLE collab_doc_checkpoint ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 1",
      );
    }
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_invites (token TEXT PRIMARY KEY, role TEXT NOT NULL, created_at INTEGER NOT NULL, max_uses INTEGER, use_count INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_durable_overrides (participant_key TEXT PRIMARY KEY, edit_override INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS collab_blocked_keys (participant_key TEXT PRIMARY KEY, blocked_at INTEGER NOT NULL)",
    );
    this.tablesEnsured = true;
  }

  private readDurableOverride(participantKey: string | null): boolean | undefined {
    if (!participantKey) return undefined;
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{ edit_override: number }>(
        "SELECT edit_override FROM collab_durable_overrides WHERE participant_key = ?",
        participantKey,
      )
      .toArray();
    return rows.length > 0 ? rows[0].edit_override === 1 : undefined;
  }

  private writeDurableOverride(
    participantKey: string | null,
    editOverride: boolean | undefined,
  ): void {
    if (!participantKey) return;
    this.ensureTables();
    if (editOverride === undefined) {
      this.ctx.storage.sql.exec(
        "DELETE FROM collab_durable_overrides WHERE participant_key = ?",
        participantKey,
      );
    } else {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO collab_durable_overrides (participant_key, edit_override) VALUES (?, ?)",
        participantKey,
        editOverride ? 1 : 0,
      );
    }
  }

  private clearAllDurableOverrides(): void {
    this.ensureTables();
    this.ctx.storage.sql.exec("DELETE FROM collab_durable_overrides");
  }

  private isBlockedKey(participantKey: string | null): boolean {
    if (!participantKey) return false;
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{ participant_key: string }>(
        "SELECT participant_key FROM collab_blocked_keys WHERE participant_key = ?",
        participantKey,
      )
      .toArray();
    return rows.length > 0;
  }

  private blockKey(participantKey: string | null): void {
    if (!participantKey) return;
    this.ensureTables();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO collab_blocked_keys (participant_key, blocked_at) VALUES (?, ?)",
      participantKey,
      Date.now(),
    );
  }

  private readInvites(): CollabInvite[] {
    this.ensureTables();
    const rows = this.ctx.storage.sql
      .exec<{
        token: string;
        role: string;
        created_at: number;
        max_uses: number | null;
        use_count: number;
        revoked: number;
      }>(
        "SELECT token, role, created_at, max_uses, use_count, revoked FROM collab_invites ORDER BY created_at DESC",
      )
      .toArray();
    return rows.map((r) => ({
      token: r.token,
      role: r.role === "view-only" ? "view-only" : "co-edit",
      createdAt: r.created_at,
      ...(r.max_uses !== null ? { maxUses: r.max_uses } : {}),
      useCount: r.use_count,
      revoked: r.revoked === 1,
    }));
  }

  private writeInvite(invite: CollabInvite): void {
    this.ensureTables();
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO collab_invites (token, role, created_at, max_uses, use_count, revoked) VALUES (?, ?, ?, ?, ?, ?)",
      invite.token,
      invite.role,
      invite.createdAt,
      invite.maxUses ?? null,
      invite.useCount,
      invite.revoked ? 1 : 0,
    );
  }

  private revokeInviteToken(token: string): boolean {
    this.ensureTables();
    this.ctx.storage.sql.exec("UPDATE collab_invites SET revoked = 1 WHERE token = ?", token);
    return true;
  }

  private pruneInactiveInvites(): void {
    this.ensureTables();
    this.ctx.storage.sql.exec(
      "DELETE FROM collab_invites WHERE revoked = 1 OR (max_uses IS NOT NULL AND use_count >= max_uses)",
    );
  }

  /**
   * Read a whole-project snapshot stored before op-level sync, reassembled
   * from its chunks. Only `relayDocument` reads it, to migrate the session into
   * a document; the migration then deletes it.
   *
   * Falls back to the older `snapshot` key/value entry so a session created
   * before the chunk table existed migrates too.
   */
  private readSqlSnapshot(): string | undefined {
    this.ensureTables();
    // Not `.one()`: that throws unless the result set holds exactly one row,
    // so a session that has not stored a snapshot yet would fail instead of
    // falling through to the legacy KV read below.
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM collab_snapshot_chunks ORDER BY seq")
      .toArray();
    return rows.length > 0 ? rows.map((row) => row.value).join("") : undefined;
  }

  private async readSnapshot(): Promise<string | undefined> {
    const sqlSnapshot = this.readSqlSnapshot();
    if (sqlSnapshot !== undefined) return sqlSnapshot;
    return this.ctx.storage.get<string>("snapshot");
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal init from the router: record the mode and host token before the
    // host's socket connects. Only the first call wins so a guest can't reset an
    // existing session by guessing its code.
    if (url.pathname === "/init" && request.method === "POST") {
      const existing = await this.ctx.storage.get<string>("hostToken");
      // Express the real intent — "already initialized" — as "a value is
      // present", not "the value is truthy", so a stored empty token wouldn't
      // be treated as uninitialized and let a later /init overwrite it.
      if (existing !== undefined) {
        return Response.json({ ok: true, alreadyInitialized: true });
      }
      const body = (await request.json()) as {
        sessionId?: string;
        mode?: CollaborationMode;
        hostToken?: string;
        requireIdentity?: boolean;
      };
      const mode: CollaborationMode = body.mode === "view-only" ? "view-only" : "co-edit";
      const now = Date.now();
      await this.ctx.storage.put({
        ...(typeof body.sessionId === "string" && body.sessionId
          ? { sessionId: body.sessionId }
          : {}),
        mode,
        hostToken: body.hostToken ?? "",
        requireIdentity: body.requireIdentity === true,
        lockedLayerIds: [] as string[],
        rev: 0,
        createdAt: now,
        updatedAt: now,
      });
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_SESSION_TTL_MS);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected websocket", { status: 426 });
      }
      // A session must be initialized (created via POST /sessions) before it can
      // be joined; otherwise an arbitrary code would silently create one.
      const hostToken = await this.ctx.storage.get<string>("hostToken");
      if (hostToken === undefined) {
        return new Response("Unknown session", { status: 404 });
      }
      const engine = this.sessionEngine();
      if (!engine.checkPeerCapacity(engine.countOpenSockets(this.ctx.getWebSockets())).ok) {
        return new Response("Session is full", { status: 503 });
      }
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      // Hibernatable accept: the actor can evict from memory between messages
      // while keeping the socket open.
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ unjoinedAt: Date.now() } satisfies UnjoinedSocketAttachment);
      // Arm or update the pre-join deadline alarm so unjoined sockets cannot
      // linger indefinitely across hibernation wakes.
      await this.syncAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }

    // Host-only session log. The host token is a bearer credential, so it
    // travels in the Authorization header rather than the query string (which
    // lands in server logs, browser history and referrers). Both the stored and
    // the presented token must be non-empty: /init persists "" for a session
    // created without a token, and "" === "" must not grant access.
    if (url.pathname === "/log" && (request.method === "GET" || request.method === "DELETE")) {
      const hostToken = await this.ctx.storage.get<string>("hostToken");
      const clientToken = extractBearerToken(request.headers.get("Authorization"));
      if (!hostToken || !clientToken || !timingSafeEqual(hostToken, clientToken)) {
        return new Response("Forbidden", { status: 403 });
      }
      if (request.method === "DELETE") {
        // Owner-initiated deletion of the log alone; the session itself and
        // its snapshot are untouched.
        await this.ctx.storage.delete("sessionLog");
        return new Response(null, { status: 204 });
      }
      const log = parseStoredSessionLog(await this.ctx.storage.get<unknown>("sessionLog"));
      return new Response(JSON.stringify(log), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    // Host-only compact snapshot (JSON by default, or raw binary Yjs update
    // when `?format=binary` or `Accept: application/octet-stream`).
    if (url.pathname === "/snapshot" && request.method === "GET") {
      const hostToken = await this.ctx.storage.get<string>("hostToken");
      const auth = authorizeHostBearer(hostToken, request.headers.get("Authorization"));
      if (!auth.ok) {
        return new Response(JSON.stringify({ error: auth.error }), {
          status: auth.status,
          headers: {
            "Content-Type": "application/json",
            ...(auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
          },
        });
      }
      const relayDoc = await this.relayDocument();
      const shouldCompact =
        url.searchParams.get("checkpoint") === "1" || url.searchParams.get("compact") === "1";
      if (shouldCompact) {
        relayDoc.compact(this.rev);
      }
      const wantsBinary =
        url.searchParams.get("format") === "binary" ||
        (request.headers.get("Accept") ?? "").includes("application/octet-stream");
      if (wantsBinary) {
        const binary = relayDoc.encodeBinarySnapshot();
        const stateVector = relayDoc.stateVector();
        const ySnapshot = encodeBase64(Y.encodeSnapshot(Y.snapshot(relayDoc.project.doc)));
        return new Response(binary, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Collab-Rev": String(this.rev),
            "X-Collab-State-Vector": stateVector,
            "X-Collab-Y-Snapshot": ySnapshot,
            "Access-Control-Expose-Headers":
              "X-Collab-Rev, X-Collab-State-Vector, X-Collab-Y-Snapshot",
          },
        });
      }
      const storedSessionId =
        (await this.ctx.storage.get<string>("sessionId")) ??
        url.searchParams.get("_sessionId") ??
        "";
      return new Response(
        JSON.stringify({
          sessionId: storedSessionId,
          ...relayDoc.encodeSnapshot({ rev: this.rev }),
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        },
      );
    }

    // Host-only lightweight session telemetry (no secrets or tokens).
    if (url.pathname === "/stats" && request.method === "GET") {
      const hostToken = await this.ctx.storage.get<string>("hostToken");
      const auth = authorizeHostBearer(hostToken, request.headers.get("Authorization"));
      if (!auth.ok) {
        return new Response(JSON.stringify({ error: auth.error }), {
          status: auth.status,
          headers: {
            "Content-Type": "application/json",
            ...(auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
          },
        });
      }
      const [
        storedSessionId,
        rawMode,
        requireIdentity,
        lockedLayerIds,
        storedRev,
        chat,
        createdAt,
        updatedAt,
        alarm,
      ] = await Promise.all([
        this.ctx.storage.get<string>("sessionId"),
        this.ctx.storage.get<CollaborationMode>("mode"),
        this.ctx.storage.get<boolean>("requireIdentity"),
        this.ctx.storage.get<string[]>("lockedLayerIds"),
        this.ctx.storage.get<number>("rev"),
        this.ctx.storage.get<string>("chat"),
        this.ctx.storage.get<number>("createdAt"),
        this.ctx.storage.get<number>("updatedAt"),
        this.ctx.storage.getAlarm(),
      ]);
      const docStats = this.readDocStorageStats(storedRev);
      const attached = this.attachedSockets().map((entry) => entry.attachment);
      const now = Date.now();
      const effectiveCreatedAt = createdAt ?? updatedAt ?? now;
      if (createdAt === undefined) {
        await this.ctx.storage.put("createdAt", effectiveCreatedAt);
      }
      const effectiveUpdatedAt = updatedAt ?? effectiveCreatedAt;
      const stats = buildSessionStats({
        sessionId: storedSessionId ?? url.searchParams.get("_sessionId") ?? "",
        mode: rawMode ?? "co-edit",
        requireIdentity: requireIdentity === true,
        rev: this.relayDoc ? this.rev : (storedRev ?? 0),
        participants: attached,
        document: docStats,
        lockedLayerCount: Array.isArray(lockedLayerIds) ? lockedLayerIds.length : 0,
        chatCount: parseStoredChat(chat).length,
        createdAt: effectiveCreatedAt,
        updatedAt: effectiveUpdatedAt,
        expiresAt:
          this.sessionEngine().countOpenSockets(this.ctx.getWebSockets()) > 0
            ? null
            : (alarm ?? null),
      });
      return new Response(JSON.stringify(stats), {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") {
      this.send(ws, {
        type: "error",
        code: "bad-message",
        message: "Binary frames are not supported.",
      });
      return;
    }

    const rawAttachment = ws.deserializeAttachment() as RawSocketAttachment | null;
    const attachment = isJoinedAttachment(rawAttachment) ? rawAttachment : null;
    const joined = attachment !== null;
    const engine = this.sessionEngine();
    // Enforce the byte cap before encoding or invoking JSON.parse. Every valid
    // UTF-16 string encodes to at least `raw.length` UTF-8 bytes, so checking
    // `raw.length` first rejects oversized frames without allocating.
    const maxBytes = engine.maxFrameBytesForPeer(joined);
    if (raw.length > maxBytes) {
      const sizeCheck = engine.checkFrameSize(raw.length, joined);
      if (!sizeCheck.ok) this.send(ws, sizeCheck.error);
      return;
    }
    // UTF-8 encodes each UTF-16 code unit into at most 3 bytes, so small
    // frames (presence/cursor updates) skip TextEncoder allocation altogether
    // unless their upper bound could exceed the frame cap.
    let exactByteLength: number | null = null;
    const upperBoundBytes = raw.length * 3;
    const checkedBytes =
      upperBoundBytes <= maxBytes
        ? upperBoundBytes
        : (exactByteLength = ENCODER.encode(raw).length);
    const parsedFrame = engine.parseIncomingFrame(raw, checkedBytes, joined);
    if (!parsedFrame.ok) {
      this.send(ws, parsedFrame.error);
      return;
    }
    const message = parsedFrame.message;

    if (message.type === "join") {
      await this.handleJoin(ws, message);
      return;
    }

    // Every other message requires a prior join (so we know who is speaking).
    if (!attachment) {
      this.send(ws, {
        type: "error",
        code: "bad-message",
        message: "Send a join message first.",
      });
      return;
    }

    switch (message.type) {
      case "snapshot":
        // Pass the exact UTF-8 byte length, reusing the encoded value if already computed.
        await this.handleSnapshot(
          ws,
          attachment,
          message,
          exactByteLength ?? ENCODER.encode(raw).length,
        );
        break;
      case "presence":
        this.handlePresence(attachment, message);
        break;
      case "set-mode":
        await this.handleSetMode(ws, attachment, message.mode);
        break;
      case "set-participant-mode":
        await this.handleSetParticipantMode(ws, attachment, message);
        break;
      case "chat":
        await this.handleChat(ws, attachment, message);
        break;
      case "comment-mutation":
        await this.handleCommentMutation(ws, attachment, message);
        break;
      case "mint-invite":
        this.handleMintInvite(ws, attachment, message);
        break;
      case "revoke-invite":
        this.handleRevokeInvite(ws, attachment, message);
        break;
      case "set-session-config":
        await this.handleSetSessionConfig(ws, attachment, message);
        break;
      case "kick-participant":
        this.handleKickParticipant(ws, attachment, message);
        break;
      case "block-participant":
        this.handleBlockParticipant(ws, attachment, message);
        break;
      case "set-layer-locks":
        await this.handleSetLayerLocks(ws, attachment, message);
        break;
      case "doc-sync":
        await this.handleDocSync(ws, attachment, message);
        break;
      case "doc-update":
        await this.handleDocUpdate(ws, attachment, message);
        break;
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.joiningSockets.delete(ws);
    const rawAttachment = ws.deserializeAttachment() as RawSocketAttachment | null;
    const attachment = isJoinedAttachment(rawAttachment) ? rawAttachment : null;
    if (attachment) {
      this.presence.delete(attachment.clientId);
      this.lastLogged.delete(attachment.clientId);
      this.relayDoc?.forget(attachment.clientId);
      await this.appendLog({
        type: "leave",
        ts: Date.now(),
        clientId: attachment.clientId,
      });
    }
    try {
      ws.close();
    } catch {
      // Already closing; ignore.
    }
    // The closing socket can still be present in getWebSockets() during this
    // handler, so exclude it explicitly from both the participant list and the
    // alarm check (otherwise the leaver lingers and the cleanup alarm is never
    // scheduled when the last participant leaves).
    if (attachment) {
      this.broadcast({ type: "participants", participants: this.participants(ws) }, ws);
    }
    await this.syncAlarm(ws);
  }

  async webSocketError(): Promise<void> {
    // Intentional no-op: Cloudflare fires webSocketClose after webSocketError,
    // so all cleanup (presence removal, participant broadcast, TTL alarm)
    // happens there once — delegating here would double-broadcast.
  }

  private toReconcileSockets(exclude?: WebSocket): ReconcileSocketLike[] {
    const entries: ReconcileSocketLike[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exclude) continue;
      const raw = socket.deserializeAttachment() as RawSocketAttachment | null;
      const joined = isJoinedAttachment(raw);
      const unjoinedAt = isUnjoinedAttachment(raw) ? raw.unjoinedAt : null;
      entries.push({
        readyState: socket.readyState,
        isJoined: joined,
        unjoinedAt,
        markUnjoined: (now: number) => {
          socket.serializeAttachment({ unjoinedAt: now } satisfies UnjoinedSocketAttachment);
        },
        closeForTimeout: () => {
          this.send(socket, {
            type: "error",
            code: "bad-message",
            message: "Join timed out.",
          });
          try {
            socket.close(4008, "Join timeout");
          } catch {
            // Already closing; ignore.
          }
        },
      });
    }
    return entries;
  }

  async alarm(): Promise<void> {
    const action = this.sessionEngine().reconcileAlarm(
      this.toReconcileSockets(),
      Date.now(),
      EMPTY_SESSION_TTL_MS,
    );
    if (action.kind === "delete-session") {
      await this.ctx.storage.deleteAll();
      this.tablesEnsured = false;
      this.relayDoc = null;
      this.lastLogged.clear();
      this.rev = 0;
      return;
    }
    if (action.kind === "set-alarm") {
      await this.ctx.storage.setAlarm(action.at);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  /**
   * Reconcile the Durable Object alarm with the active OPEN sockets: arm the
   * empty-session TTL when no OPEN sockets remain, backfill legacy null
   * attachments as unjoined and arm the earliest pre-join deadline when
   * unjoined sockets exist, or clear the alarm otherwise.
   */
  private async syncAlarm(exclude?: WebSocket): Promise<void> {
    const action = this.sessionEngine().computeSyncAlarm(
      this.toReconcileSockets(exclude),
      Date.now(),
      EMPTY_SESSION_TTL_MS,
    );
    if (action.kind === "set-alarm") {
      await this.ctx.storage.setAlarm(action.at);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  // -- handlers ---------------------------------------------------------------

  /**
   * Count OPEN sockets currently holding a joined or in-flight joining slot so
   * concurrent `handleJoin` calls cannot exceed `MAX_PEERS_PER_SESSION` across
   * async storage or identity verification awaits, while lingering CLOSING
   * sockets do not block new joins.
   */
  private countActiveOrJoiningPeers(): number {
    let count = 0;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WS_READY_STATE_OPEN) continue;
      const raw = socket.deserializeAttachment() as RawSocketAttachment | null;
      if (isJoinedAttachment(raw) || this.joiningSockets.has(socket)) {
        count += 1;
      }
    }
    return count;
  }

  private async handleJoin(
    ws: WebSocket,
    message: Extract<ClientMessage, { type: "join" }>,
  ): Promise<void> {
    // Ignore a duplicate join on an already-joined or currently-joining socket:
    // re-running it would mint a new clientId, orphan presence, or consume an
    // invite twice.
    if (
      isJoinedAttachment(ws.deserializeAttachment() as RawSocketAttachment | null) ||
      this.joiningSockets.has(ws)
    ) {
      return;
    }
    const peerCap = this.sessionEngine().checkPeerCapacity(this.countActiveOrJoiningPeers());
    if (!peerCap.ok) {
      this.send(ws, peerCap.error);
      return;
    }
    this.joiningSockets.add(ws);
    try {
      const [storedToken, mode, chat, requireIdentity, lockedLayerIds] = await Promise.all([
        this.ctx.storage.get<string>("hostToken"),
        this.ctx.storage.get<CollaborationMode>("mode"),
        this.ctx.storage.get<string>("chat"),
        this.ctx.storage.get<boolean>("requireIdentity"),
        this.ctx.storage.get<string[]>("lockedLayerIds"),
      ]);
      const relayDoc = await this.relayDocument();

      const joined = await resolveJoin({
        message,
        storedHostToken: storedToken,
        requireIdentity: requireIdentity === true,
        identitySecret: this.env.COLLAB_IDENTITY_SECRET,
        generateClientId: () => crypto.randomUUID(),
        getInvites: () => this.readInvites(),
        isBlockedKey: (key) => this.isBlockedKey(key),
        claimInvite: (token) => {
          const freshInv = this.readInvites().find((i) => i.token === token && !i.revoked);
          if (!freshInv || (freshInv.maxUses && freshInv.useCount >= freshInv.maxUses)) {
            return null;
          }
          freshInv.useCount += 1;
          this.writeInvite(freshInv);
          return freshInv;
        },
        getDurableOverride: (key) => this.readDurableOverride(key),
        isStillConnected: () => ws.readyState === 1,
      });
      if (joined.status === "aborted") return;
      if (joined.status === "error") {
        this.send(ws, {
          type: "error",
          code: joined.code,
          message: joined.message,
        });
        return;
      }

      const { participant: attachment, identity, role } = joined;
      ws.serializeAttachment(attachment);
      this.joiningSockets.delete(ws);
      await this.syncAlarm();

      await this.appendLog({
        type: "join",
        ts: Date.now(),
        clientId: attachment.clientId,
        identity,
      });

      const welcomeInvites = role === "host" ? this.readInvites() : undefined;
      // An op-level client fetches the project with `doc-sync`; a snapshot
      // client gets it inline, unless it outgrew what one frame may carry.
      let snapshot: unknown = null;
      let snapshotTooLarge = false;
      if (!attachment.crdt && !relayDoc.project.isEmpty()) {
        snapshot = relayDoc.materialize();
        if (ENCODER.encode(JSON.stringify(snapshot)).length > this.maxSnapshotBytes()) {
          snapshot = null;
          snapshotTooLarge = true;
        }
      }

      this.send(ws, {
        type: "welcome",
        clientId: attachment.clientId,
        role,
        mode: mode ?? "co-edit",
        participants: this.participants(),
        snapshot,
        presence: Object.fromEntries(this.presence),
        chat: parseStoredChat(chat),
        rev: this.rev,
        requireIdentity: requireIdentity ?? false,
        identitySupported: isIdentityConfigured(this.env.COLLAB_IDENTITY_SECRET),
        lockedLayerIds: lockedLayerIds ?? [],
        ...(welcomeInvites ? { invites: welcomeInvites } : {}),
        features: [CRDT_FEATURE],
      });
      if (snapshotTooLarge) {
        attachment.snapshotWithheld = true;
        ws.serializeAttachment(attachment);
        this.send(ws, tooLargeErrorMessage());
      }

      this.broadcastParticipants(ws);
    } finally {
      this.joiningSockets.delete(ws);
    }
  }

  /**
   * A whole-project snapshot from a client on the snapshot protocol. It is
   * checked as before and then written into the session document as the
   * differences from it, so op-level clients receive it as an ordinary update.
   */
  private async handleSnapshot(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "snapshot" }>,
    byteLength: number,
  ): Promise<void> {
    const [rawMode, rawLockedLayerIds] = await Promise.all([
      this.ctx.storage.get<CollaborationMode>("mode"),
      this.ctx.storage.get<string[]>("lockedLayerIds"),
    ]);
    const relayDoc = await this.relayDocument();
    // A snapshot client that was not sent the project (it outgrew the frame
    // cap) would delete everything its own project lacks.
    if (attachment.snapshotWithheld) {
      this.send(ws, tooLargeErrorMessage());
      return;
    }
    const mode = rawMode ?? "co-edit";
    const lockedLayerIds = rawLockedLayerIds ?? [];
    const storedSnapshot = relayDoc.project.isEmpty() ? null : relayDoc.materialize();

    const decision = authorizeSnapshot(
      attachment,
      mode,
      byteLength,
      this.maxSnapshotBytes(),
      storedSnapshot,
      message.project,
      lockedLayerIds,
    );
    if (!decision.ok) {
      this.send(ws, {
        type: "error",
        code: decision.code,
        message: decision.message,
      });
      if (shouldResyncRejectedSnapshot(decision) && storedSnapshot !== null) {
        this.send(ws, {
          type: "snapshot",
          project: storedSnapshot,
          origin: RELAY_SNAPSHOT_ORIGIN,
          rev: this.rev,
        });
      }
      return;
    }

    // `comments` is owned by the relay (see `handleCommentMutation`), so only the
    // host seeding an empty session may supply initial comments; all other
    // snapshots keep stored comments intact.
    const project = preserveStoredComments(message.project ?? null, storedSnapshot, {
      allowClientComments: attachment.role === "host" && storedSnapshot === null,
    });
    if (!project || typeof project !== "object" || Array.isArray(project)) {
      this.send(ws, {
        type: "error",
        code: "bad-message",
        message: "A project must be an object.",
      });
      return;
    }
    if (relayDoc.byteSize + byteLength > this.maxDocBytes()) {
      this.send(ws, tooLargeErrorMessage());
      return;
    }
    // Fans out through `fanOutDocUpdate`, which also advances `rev`.
    relayDoc.writeSnapshot(project as Record<string, unknown>, attachment.clientId);
  }

  /**
   * Answer an op-level client's state vector with the updates it lacks, then
   * `doc-synced` with the relay's own vector so it can send what we lack.
   */
  private async handleDocSync(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "doc-sync" }>,
  ): Promise<void> {
    const relayDoc = await this.relayDocument();
    relayDoc.forget(attachment.clientId);
    const frames = relayDoc.framesFor(message.stateVector, () => crypto.randomUUID());
    if (!frames) {
      this.send(ws, { type: "error", code: "bad-message", message: "Malformed state vector." });
      return;
    }
    for (const frame of frames) {
      this.send(ws, { type: "doc-update", ...frame, origin: RELAY_SNAPSHOT_ORIGIN, rev: this.rev });
    }
    this.send(ws, { type: "doc-synced", stateVector: relayDoc.stateVector(), rev: this.rev });
  }

  private async handleDocUpdate(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "doc-update" }>,
  ): Promise<void> {
    const [rawMode, rawLockedLayerIds] = await Promise.all([
      this.ctx.storage.get<CollaborationMode>("mode"),
      this.ctx.storage.get<string[]>("lockedLayerIds"),
    ]);
    const relayDoc = await this.relayDocument();
    const mode = rawMode ?? "co-edit";
    const result = relayDoc.receive(attachment.clientId, message, {
      canEdit: participantCanEdit(attachment, mode),
      isHost: attachment.role === "host",
      lockedLayerIds: rawLockedLayerIds ?? [],
    });
    if (result.status === "error" || result.status === "reverted") {
      this.send(ws, formatDocUpdateError(result, attachment));
    }
  }

  private handlePresence(
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "presence" }>,
  ): void {
    // Validate before storing/forwarding: cursor/view come straight off the
    // wire and land in peers' map APIs, so reject non-finite coordinates and
    // strip any hostile extra fields.
    const cursor = sanitizeCursor(message.cursor);
    const view = sanitizeView(message.view);
    this.presence.set(attachment.clientId, { cursor, view });
    this.broadcastExcept(attachment.clientId, {
      type: "presence",
      clientId: attachment.clientId,
      cursor,
      view,
    });
  }

  private async handleSetMode(
    ws: WebSocket,
    attachment: SocketAttachment,
    mode: CollaborationMode,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "session mode");
    if (forbidden) {
      this.send(ws, {
        type: "error",
        code: "forbidden",
        message: forbidden,
      });
      return;
    }
    const next = normalizeMode(mode);
    await this.ctx.storage.put({ mode: next, updatedAt: Date.now() });
    await this.appendLog({
      type: "set-mode",
      ts: Date.now(),
      mode: next,
    });
    // A session-wide mode change is authoritative: clear any per-participant
    // overrides so the new mode applies to everyone. Without this, a guest the
    // host previously pinned to can-edit would keep editing through a later
    // switch to view-only (a "sticky override" footgun), and there is otherwise
    // no path to reset an override back to "follow the session mode".
    const socketsWithAttachments = this.attachedSockets();
    const clearedAny = clearParticipantOverrides(
      socketsWithAttachments.map((entry) => entry.attachment),
    );
    if (clearedAny) {
      for (const { socket, attachment } of socketsWithAttachments) {
        socket.serializeAttachment(attachment);
      }
    }
    // Also clear persisted durable overrides so disconnected participants
    // don't reconnect with a stale override that contradicts the new mode.
    this.ensureTables();
    this.ctx.storage.sql.exec("DELETE FROM collab_durable_overrides");
    // Broadcast the cleared roster first, then the new mode, so clients have
    // dropped the stale `editOverride`s by the time they apply the mode change
    // (the two frames are sent back-to-back with no await between them).
    if (clearedAny) this.broadcastParticipants();
    this.broadcast({ type: "mode", mode: next });
  }

  private async handleSetParticipantMode(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "set-participant-mode" }>,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "participant permissions");
    if (forbidden) {
      this.send(ws, {
        type: "error",
        code: "forbidden",
        message: forbidden,
      });
      return;
    }
    // `message` is untrusted JSON; setParticipantOverride does the type guard on
    // the lookup key and the strict-boolean coercion of `canEdit`, and returns
    // false for an unknown or already-disconnected target. That case needs no
    // error frame: the disconnect broadcast already reconciles the host's view.
    const socketsWithAttachments = this.attachedSockets();
    const changed = setParticipantOverride(
      attachment,
      socketsWithAttachments.map((entry) => entry.attachment),
      message.clientId,
      message.canEdit,
    );
    if (!changed) return;
    const target = socketsWithAttachments.find(
      (entry) => entry.attachment.clientId === message.clientId,
    );
    if (!target) return;
    const targetKey = getParticipantKey(target.attachment);
    this.writeDurableOverride(targetKey, target.attachment.editOverride);
    target.socket.serializeAttachment(target.attachment);
    await this.appendLog({
      type: "set-participant-mode",
      ts: Date.now(),
      clientId: message.clientId,
      // Record the normalized value that was actually applied, not the raw
      // client-supplied one.
      canEdit: target.attachment.editOverride === true,
    });
    // Everyone re-derives effective permission from the participants list (the
    // affected guest learns its own change here too), so a single broadcast
    // suffices.
    this.broadcastParticipants();
  }

  private async handleChat(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "chat" }>,
  ): Promise<void> {
    const prepared = prepareChatMessage({
      participant: attachment,
      message,
      now: Date.now(),
      generateId: () => crypto.randomUUID(),
    });
    if (!prepared) return;
    attachment.lastChatTs = prepared.nextLastChatTs;
    ws.serializeAttachment(attachment);
    const { chatMessage } = prepared;
    // Persist a bounded history so a late joiner (or a post-hibernation welcome)
    // sees the recent conversation. Read-modify-write is safe: a Durable Object
    // processes one message at a time and input-gates across the await.
    const log = parseStoredChat(await this.ctx.storage.get<string>("chat"));
    const { serialized } = appendBoundedChatHistory(log, chatMessage);
    try {
      await this.ctx.storage.put({ chat: serialized, updatedAt: Date.now() });
    } catch {
      // Persisting failed (e.g. the single message still exceeds the value cap).
      // Don't let it propagate and close the socket; the message is still fanned
      // out below, it just won't join the late-joiner history.
    }
    // Broadcast to everyone including the sender so the server's ordering is the
    // single source of truth (the sender renders from this echo, not optimistically).
    this.broadcast({ type: "chat", message: chatMessage });
  }

  // -- helpers ----------------------------------------------------------------

  private appendLog(entry: SessionLogEntry): Promise<void> {
    // Serialize log updates through a promise queue so concurrent fire-and-forget
    // calls (such as fanOutDocUpdate alongside join/leave) never lose updates.
    // Never let log persistence abort the caller: several handlers await this
    // inline and still have to close the socket, broadcast, or arm the
    // empty-session alarm afterwards.
    const next = this.logQueue.then(async () => {
      try {
        const log = parseStoredSessionLog(await this.ctx.storage.get<unknown>("sessionLog"));
        const { serialized } = appendBoundedSessionLog(log, entry);
        await this.ctx.storage.put("sessionLog", serialized);
      } catch {
        // Persisting failed (e.g. a single entry still exceeds the value cap).
        // The log is best-effort; the session state change it describes has
        // already been applied.
      }
    });
    this.logQueue = next;
    return next;
  }

  /**
   * Live sockets paired with their deserialized attachment. Callers mutate the
   * returned attachment objects in place and must re-serialize that same
   * instance for the change to survive a hibernation wake.
   */
  private attachedSockets(): { socket: WebSocket; attachment: SocketAttachment }[] {
    const result: { socket: WebSocket; attachment: SocketAttachment }[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as RawSocketAttachment | null;
      if (isJoinedAttachment(attachment)) result.push({ socket, attachment });
    }
    return result;
  }

  private participants(except?: WebSocket): CollabParticipant[] {
    const result: CollabParticipant[] = [];
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except) continue;
      const a = socket.deserializeAttachment() as RawSocketAttachment | null;
      if (isJoinedAttachment(a)) {
        result.push(toWireParticipant(a));
      }
    }
    return result;
  }

  private broadcastParticipants(except?: WebSocket): void {
    this.broadcast({ type: "participants", participants: this.participants() }, except);
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Socket is gone; close handler will reconcile.
    }
  }

  private broadcast(message: ServerMessage, except?: WebSocket): void {
    const payload = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === except) continue;
      if (!isJoinedAttachment(socket.deserializeAttachment() as RawSocketAttachment | null)) {
        continue;
      }
      try {
        socket.send(payload);
      } catch {
        // Skip a dead socket; its close handler will reconcile.
      }
    }
  }

  private broadcastExcept(clientId: string, message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      const a = socket.deserializeAttachment() as RawSocketAttachment | null;
      if (!isJoinedAttachment(a) || a.clientId === clientId) continue;
      try {
        socket.send(payload);
      } catch {
        // Skip a dead socket.
      }
    }
  }

  private async handleCommentMutation(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "comment-mutation" }>,
  ): Promise<void> {
    const mode = (await this.ctx.storage.get<CollaborationMode>("mode")) ?? "co-edit";
    const relayDoc = await this.relayDocument();
    const mutation = applyCommentMutation({
      participant: attachment,
      mode,
      message,
      storedComments: relayDoc.project.fields.get("comments"),
      currentDocBytes: relayDoc.byteSize,
      maxDocBytes: this.maxDocBytes(),
      now: Date.now(),
    });
    if (mutation.status === "rate-limited") return;
    if (mutation.status === "error") {
      if (mutation.nextLastCommentTs !== undefined) {
        attachment.lastCommentTs = mutation.nextLastCommentTs;
        ws.serializeAttachment(attachment);
      }
      this.send(ws, { type: "error", code: mutation.code, message: mutation.message });
      return;
    }
    attachment.lastCommentTs = mutation.nextLastCommentTs;
    ws.serializeAttachment(attachment);

    try {
      // Snapshot-protocol peers get the comment-mutation below, not a whole
      // project for it (which could overwrite their unsent edits).
      this.commentWrite = true;
      try {
        relayDoc.setField("comments", mutation.updatedComments);
      } finally {
        this.commentWrite = false;
      }
    } catch {
      // The mutation never reached storage, so a late joiner or a reconnect
      // (both of which read from storage) would not see it. Tell the sender and
      // skip the fan-out rather than leaving connected peers holding a comment
      // that isn't persisted anywhere.
      this.send(ws, {
        type: "error",
        code: "bad-message",
        message: "Could not save the comment. Try again.",
      });
      return;
    }

    this.broadcast(mutation.sanitizedMessage, ws);
  }

  private handleMintInvite(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "mint-invite" }>,
  ): void {
    const error = this.sessionEngine().authorizeMintInvite(attachment, () => this.readInvites());
    if (error) {
      this.send(ws, error);
      return;
    }
    this.pruneInactiveInvites();
    const invite = createCollabInvite(message, Date.now(), () => crypto.randomUUID());
    this.writeInvite(invite);
    this.broadcastHostOnly({ type: "invite-created", invite });
  }

  private handleRevokeInvite(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "revoke-invite" }>,
  ): void {
    const forbidden = authorizeHostAction(attachment, "session invites");
    if (forbidden) {
      this.send(ws, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (typeof message.token === "string") {
      this.revokeInviteToken(message.token);
      this.broadcastHostOnly({ type: "invite-revoked", token: message.token });
    }
  }

  private async handleSetSessionConfig(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "set-session-config" }>,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "session settings");
    if (forbidden) {
      this.send(ws, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (message.requireIdentity !== undefined) {
      const req = message.requireIdentity === true;
      // Refuse to arm a gate no one could pass: without an issuer, every
      // joiner is anonymous, so turning this on would strand the host's own
      // session with no way to undo it from a second client.
      if (req && !isIdentityConfigured(this.env.COLLAB_IDENTITY_SECRET)) {
        this.send(ws, {
          type: "error",
          code: "identity-unavailable",
          message: "This relay has no sign-in provider configured.",
        });
        return;
      }
      await this.ctx.storage.put({ requireIdentity: req, updatedAt: Date.now() });
      this.broadcast({ type: "session-config", requireIdentity: req });
    }
  }

  private async handleSetLayerLocks(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "set-layer-locks" }>,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "layer locks");
    if (forbidden) {
      this.send(ws, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    const lockedLayerIds = normalizeLockedLayerIds(message.lockedLayerIds);
    await this.ctx.storage.put({ lockedLayerIds, updatedAt: Date.now() });
    this.broadcast({ type: "layer-locks", lockedLayerIds });
  }

  private handleKickParticipant(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "kick-participant" }>,
  ): void {
    const forbidden = authorizeHostAction(attachment, "participant moderation");
    if (forbidden) {
      this.send(ws, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (typeof message.clientId !== "string") return;
    const target = this.attachedSockets().find(
      (entry) => entry.attachment.clientId === message.clientId,
    );
    if (!target || target.attachment.role === "host") return;

    this.send(target.socket, {
      type: "kicked",
      reason: message.reason ?? "Kicked by session host.",
    });
    try {
      target.socket.close(4000, "Kicked by host");
    } catch {
      // Already closing
    }
  }

  private handleBlockParticipant(
    ws: WebSocket,
    attachment: SocketAttachment,
    message: Extract<ClientMessage, { type: "block-participant" }>,
  ): void {
    const forbidden = authorizeHostAction(attachment, "participant moderation");
    if (forbidden) {
      this.send(ws, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (typeof message.clientId !== "string") return;
    const target = this.attachedSockets().find(
      (entry) => entry.attachment.clientId === message.clientId,
    );
    if (!target || target.attachment.role === "host") return;

    const targetKey = getParticipantKey(target.attachment);
    this.blockKey(targetKey);

    this.send(target.socket, {
      type: "kicked",
      reason: message.reason ?? "Blocked by session host.",
    });
    try {
      target.socket.close(4001, "Blocked by host");
    } catch {
      // Already closing
    }
  }

  private broadcastHostOnly(message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      const a = socket.deserializeAttachment() as RawSocketAttachment | null;
      if (isJoinedAttachment(a) && a.role === "host") {
        try {
          socket.send(payload);
        } catch {
          // ignore
        }
      }
    }
  }
}
