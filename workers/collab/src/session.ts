import { DurableObject } from "cloudflare:workers";
import type { CollabInvite, CollaborationMode, ServerMessage, SessionLogEntry } from "./protocol";
import {
  appendBoundedSessionLog,
  CollabSessionController,
  EMPTY_SESSION_TTL_MS,
  MAX_SNAPSHOT_BYTES,
  parseStoredChat,
  parseStoredSessionLog,
  SessionEngine,
  WS_READY_STATE_OPEN,
  type CollabHttpResponse,
  type CollabPeerAdapter,
  type CollabSessionStorage,
  type ReconcileSocketLike,
  type SessionDocumentStats,
  type SessionParticipant,
} from "@geolibre/collab-core";
import {
  chunkBytes,
  joinBytes,
  MAX_DOC_BYTES,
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

function toWorkerResponse(res: CollabHttpResponse): Response {
  const headers: Record<string, string> = { ...(res.headers ?? {}) };
  if ("binary" in res) {
    headers["Content-Type"] ??= "application/octet-stream";
    return new Response(res.binary.slice().buffer, { status: res.status, headers });
  }
  if ("json" in res) {
    headers["Content-Type"] ??= "application/json";
    return new Response(JSON.stringify(res.json), { status: res.status, headers });
  }
  return new Response(null, { status: res.status, headers });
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

/**
 * One live collaboration session backed by a Cloudflare Durable Object.
 *
 * Durable storage holds the session's CRDT document, monotonic revision,
 * mode, invites, moderation state, and host token across hibernation wakes.
 * All shared protocol, CRDT relay, permission, and host HTTP orchestration is
 * delegated to {@link CollabSessionController} in `@geolibre/collab-core`.
 */
export class CollabSession extends DurableObject<Env> {
  // Serializes session-log read-modify-write updates so concurrent fire-and-forget
  // `appendLog` calls never clobber each other.
  private logQueue: Promise<void> = Promise.resolve();
  private engine: SessionEngine | null = null;
  private controller: CollabSessionController<WebSocket> | null = null;
  private tablesEnsured = false;

  private sessionEngine(): SessionEngine {
    if (!this.engine) {
      this.engine = new SessionEngine({ maxSnapshotBytes: this.maxSnapshotBytes() });
    }
    return this.engine;
  }

  private maxSnapshotBytes(): number {
    const configured = Number(this.env.COLLAB_MAX_SNAPSHOT_BYTES);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : MAX_SNAPSHOT_BYTES;
  }

  private maxDocBytes(): number {
    const configured = Number(this.env.COLLAB_MAX_DOC_BYTES);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : MAX_DOC_BYTES;
  }

  private sessionController(): CollabSessionController<WebSocket> {
    if (!this.controller) {
      this.controller = new CollabSessionController<WebSocket>({
        engine: this.sessionEngine(),
        storage: this.createStorageAdapter(),
        peers: this.createPeerAdapter(),
        maxDocBytes: this.maxDocBytes(),
        identitySecret: this.env.COLLAB_IDENTITY_SECRET,
        generateId: () => crypto.randomUUID(),
      });
    }
    return this.controller;
  }

  private createPeerAdapter(): CollabPeerAdapter<WebSocket> {
    return {
      listPeers: () => this.ctx.getWebSockets(),
      getParticipant: (ws) => {
        const raw = ws.deserializeAttachment() as RawSocketAttachment | null;
        return isJoinedAttachment(raw) ? raw : null;
      },
      setParticipant: (ws, participant) => {
        ws.serializeAttachment(participant);
      },
      isConnected: (ws) => ws.readyState === WS_READY_STATE_OPEN,
      sendText: (ws, payload) => {
        try {
          ws.send(payload);
        } catch {
          // Dead socket; close handler reconciles.
        }
      },
      sendBinary: (ws, payload) => {
        try {
          ws.send(payload);
        } catch {
          // Dead socket; close handler reconciles.
        }
      },
      close: (ws, code, reason) => {
        try {
          ws.close(code, reason);
        } catch {
          // Already closing; ignore.
        }
      },
      countPeersForJoinCapacity: (_ws, joiningPeers) => {
        let count = 0;
        for (const socket of this.ctx.getWebSockets()) {
          if (socket.readyState !== WS_READY_STATE_OPEN) continue;
          const raw = socket.deserializeAttachment() as RawSocketAttachment | null;
          if (isJoinedAttachment(raw) || joiningPeers.has(socket)) {
            count += 1;
          }
        }
        return count;
      },
      onPeerJoined: () => this.syncAlarm(),
    };
  }

  private createStorageAdapter(): CollabSessionStorage {
    return {
      loadMetadata: async () => {
        const [
          sessionId,
          hostToken,
          rawMode,
          requireIdentity,
          lockedLayerIds,
          rev,
          createdAt,
          updatedAt,
        ] = await Promise.all([
          this.ctx.storage.get<string>("sessionId"),
          this.ctx.storage.get<string>("hostToken"),
          this.ctx.storage.get<CollaborationMode>("mode"),
          this.ctx.storage.get<boolean>("requireIdentity"),
          this.ctx.storage.get<string[]>("lockedLayerIds"),
          this.ctx.storage.get<number>("rev"),
          this.ctx.storage.get<number>("createdAt"),
          this.ctx.storage.get<number>("updatedAt"),
        ]);
        return {
          ...(sessionId !== undefined ? { sessionId } : {}),
          hostToken,
          mode: rawMode ?? "co-edit",
          requireIdentity: requireIdentity === true,
          lockedLayerIds: Array.isArray(lockedLayerIds) ? lockedLayerIds : [],
          rev: rev ?? 0,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        };
      },
      getHostToken: () => this.ctx.storage.get<string>("hostToken"),
      saveMode: async (mode, updatedAt) => {
        await this.ctx.storage.put({ mode, updatedAt });
      },
      saveRev: async (rev, updatedAt) => {
        await this.ctx.storage.put({ rev, updatedAt });
      },
      saveSessionConfig: async (requireIdentity, updatedAt) => {
        await this.ctx.storage.put({ requireIdentity, updatedAt });
      },
      saveLayerLocks: async (lockedLayerIds, updatedAt) => {
        await this.ctx.storage.put({ lockedLayerIds, updatedAt });
      },
      loadChat: async () => parseStoredChat(await this.ctx.storage.get<string>("chat")),
      saveChat: async (_history, serialized, updatedAt) => {
        try {
          await this.ctx.storage.put({ chat: serialized, updatedAt });
        } catch {
          // Persisting failed (e.g. a single message still exceeds the DO KV value cap).
          // Don't let it propagate and close the socket; the live chat message is still
          // fanned out, it just won't join the late-joiner history.
        }
      },
      saveCreatedAt: async (createdAt) => {
        await this.ctx.storage.put("createdAt", createdAt);
      },
      getInvites: () => this.readInvites(),
      saveInvite: (invite) => this.writeInvite(invite),
      claimInvite: (token) => {
        const freshInv = this.readInvites().find((i) => i.token === token && !i.revoked);
        if (!freshInv || (freshInv.maxUses && freshInv.useCount >= freshInv.maxUses)) {
          return null;
        }
        freshInv.useCount += 1;
        this.writeInvite(freshInv);
        return freshInv;
      },
      revokeInvite: (token) => {
        this.revokeInviteToken(token);
      },
      pruneInactiveInvites: () => this.pruneInactiveInvites(),
      getDurableOverride: (key) => this.readDurableOverride(key),
      saveDurableOverride: (key, canEdit) => this.writeDurableOverride(key, canEdit),
      clearDurableOverrides: () => this.clearAllDurableOverrides(),
      isBlockedKey: (key) => this.isBlockedKey(key),
      blockKey: (key) => this.blockKey(key),
      loadSessionLog: async () =>
        parseStoredSessionLog(await this.ctx.storage.get<unknown>("sessionLog")),
      appendSessionLog: (entry) => this.appendLog(entry),
      clearSessionLog: async () => {
        await this.ctx.storage.delete("sessionLog");
      },
      docStorage: () => this.docStorage(),
      hasStoredDoc: () => {
        this.ensureTables();
        return (
          this.ctx.storage.sql
            .exec<{ n: number }>(
              "SELECT (SELECT COUNT(*) FROM collab_doc_base) + (SELECT COUNT(*) FROM collab_doc_log) AS n",
            )
            .toArray()[0].n > 0
        );
      },
      loadLegacySnapshot: async () => parseStoredSnapshot(await this.readSnapshot()),
      onLegacySnapshotMigrated: () => {
        this.ctx.storage.sql.exec("DELETE FROM collab_snapshot_chunks");
        void this.ctx.storage.delete("snapshot");
      },
      readDocStorageStats: (storedRev) => this.readDocStorageStats(storedRev),
    };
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

  private readSqlSnapshot(): string | undefined {
    this.ensureTables();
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

  private appendLog(entry: SessionLogEntry): Promise<void> {
    const next = this.logQueue.then(async () => {
      try {
        const log = parseStoredSessionLog(await this.ctx.storage.get<unknown>("sessionLog"));
        const { serialized } = appendBoundedSessionLog(log, entry);
        await this.ctx.storage.put("sessionLog", serialized);
      } catch {
        // Best-effort log persistence.
      }
    });
    this.logQueue = next;
    return next;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal init from the router: record the mode and host token before the
    // host's socket connects. Only the first call wins so a guest can't reset an
    // existing session by guessing its code.
    if (url.pathname === "/init" && request.method === "POST") {
      const existing = await this.ctx.storage.get<string>("hostToken");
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
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ unjoinedAt: Date.now() } satisfies UnjoinedSocketAttachment);
      await this.syncAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/log" && request.method === "GET") {
      return toWorkerResponse(
        await this.sessionController().handleGetLog(request.headers.get("Authorization")),
      );
    }

    if (url.pathname === "/log" && request.method === "DELETE") {
      return toWorkerResponse(
        await this.sessionController().handleDeleteLog(request.headers.get("Authorization")),
      );
    }

    if (url.pathname === "/snapshot" && request.method === "GET") {
      const shouldCompact =
        url.searchParams.get("checkpoint") === "1" || url.searchParams.get("compact") === "1";
      const wantsBinary =
        url.searchParams.get("format") === "binary" ||
        (request.headers.get("Accept") ?? "").includes("application/octet-stream");
      return toWorkerResponse(
        await this.sessionController().handleGetSnapshot(request.headers.get("Authorization"), {
          wantsBinary,
          shouldCompact,
          fallbackSessionId: url.searchParams.get("_sessionId") ?? "",
        }),
      );
    }

    if (url.pathname === "/stats" && request.method === "GET") {
      const alarm = await this.ctx.storage.getAlarm();
      const expiresAt =
        this.sessionEngine().countOpenSockets(this.ctx.getWebSockets()) > 0
          ? null
          : (alarm ?? null);
      return toWorkerResponse(
        await this.sessionController().handleGetStats(request.headers.get("Authorization"), {
          fallbackSessionId: url.searchParams.get("_sessionId") ?? "",
          expiresAt,
        }),
      );
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw === "string") {
      await this.sessionController().handleTextMessage(ws, raw);
      return;
    }
    await this.sessionController().handleBinaryMessage(ws, new Uint8Array(raw));
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.sessionController().handlePeerDisconnect(ws, { excludePeerFromRoster: true });
    try {
      ws.close();
    } catch {
      // Already closing; ignore.
    }
    await this.syncAlarm(ws);
  }

  async webSocketError(): Promise<void> {
    // Cloudflare fires webSocketClose after webSocketError; cleanup runs once there.
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Socket is gone; close handler reconciles.
    }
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
      this.controller?.reset();
      return;
    }
    if (action.kind === "set-alarm") {
      await this.ctx.storage.setAlarm(action.at);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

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
}
