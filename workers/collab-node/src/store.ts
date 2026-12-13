import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  appendBoundedSessionLog,
  normalizeMode,
  parseStoredChat,
  parseStoredSessionLog,
} from "@geolibre/collab-core";
import {
  chunkBytes,
  joinBytes,
  type DocCheckpoint,
  type DocStorage,
} from "@geolibre/collab-core/crdt-relay";
import type {
  CollabChatMessage,
  CollabInvite,
  CollaborationMode,
  SessionDocumentStats,
  SessionLogEntry,
} from "@geolibre/collab-core";

export interface SessionMetadata {
  id: string;
  hostToken: string;
  mode: CollaborationMode;
  requireIdentity: boolean;
  lockedLayerIds: string[];
  rev: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredSession extends SessionMetadata {
  snapshot: unknown | null;
  chat: CollabChatMessage[];
}

interface SessionMetadataRow {
  id: string;
  host_token: string;
  mode: string;
  require_identity?: number;
  locked_layer_ids?: string;
  rev: number;
  created_at?: number | null;
  updated_at: number;
}

interface SessionRow extends SessionMetadataRow {
  snapshot: string | null;
  chat: string;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS collab_sessions (
        id TEXT PRIMARY KEY,
        host_token TEXT NOT NULL,
        mode TEXT NOT NULL,
        require_identity INTEGER NOT NULL DEFAULT 0,
        locked_layer_ids TEXT NOT NULL DEFAULT '[]',
        rev INTEGER NOT NULL DEFAULT 0,
        snapshot TEXT,
        chat TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS collab_invites (
        session_id TEXT NOT NULL,
        token TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        max_uses INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, token)
      );
      CREATE INDEX IF NOT EXISTS idx_collab_invites_session_id ON collab_invites(session_id);
      CREATE TABLE IF NOT EXISTS collab_durable_overrides (
        session_id TEXT NOT NULL,
        participant_key TEXT NOT NULL,
        edit_override INTEGER NOT NULL,
        PRIMARY KEY (session_id, participant_key)
      );
      CREATE TABLE IF NOT EXISTS collab_blocked_keys (
        session_id TEXT NOT NULL,
        participant_key TEXT NOT NULL,
        blocked_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, participant_key)
      );
      CREATE TABLE IF NOT EXISTS collab_session_logs (
        session_id TEXT PRIMARY KEY,
        log TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS collab_doc_chunks (
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        entry INTEGER NOT NULL,
        part INTEGER NOT NULL,
        value BLOB NOT NULL,
        PRIMARY KEY (session_id, kind, entry, part)
      );
      CREATE TABLE IF NOT EXISTS collab_doc_checkpoints (
        session_id TEXT PRIMARY KEY,
        snapshot BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        rev INTEGER,
        base_bytes INTEGER NOT NULL,
        compaction_count INTEGER NOT NULL DEFAULT 1
      );
    `);
    // The op-level document (#3530): kind 'base' holds the compacted state
    // and kind 'log' the updates since, each split into row-sized parts.
    // The host-only session log has its own table so the per-frame session
    // read (`get`) does not also load up to 100 KB of log text.

    // Schema migrations for existing databases created before these columns existed
    const columns = (
      this.db.prepare("PRAGMA table_info(collab_sessions)").all() as { name: string }[]
    ).map((c) => c.name);
    if (!columns.includes("require_identity")) {
      this.db.exec(
        "ALTER TABLE collab_sessions ADD COLUMN require_identity INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!columns.includes("locked_layer_ids")) {
      this.db.exec(
        "ALTER TABLE collab_sessions ADD COLUMN locked_layer_ids TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!columns.includes("rev")) {
      this.db.exec("ALTER TABLE collab_sessions ADD COLUMN rev INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.includes("created_at")) {
      this.db.exec("ALTER TABLE collab_sessions ADD COLUMN created_at INTEGER");
    }
    // Backfill existing sessions once so created_at stays stable across later updates.
    this.db.exec("UPDATE collab_sessions SET created_at = updated_at WHERE created_at IS NULL");
    const checkpointColumns = (
      this.db.prepare("PRAGMA table_info(collab_doc_checkpoints)").all() as { name: string }[]
    ).map((c) => c.name);
    if (!checkpointColumns.includes("compaction_count")) {
      this.db.exec(
        "ALTER TABLE collab_doc_checkpoints ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 1",
      );
    }
  }

  create(id: string, hostToken: string, mode: CollaborationMode, requireIdentity = false): boolean {
    const now = Date.now();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO collab_sessions
          (id, host_token, mode, require_identity, locked_layer_ids, rev, snapshot, chat, created_at, updated_at)
         VALUES (?, ?, ?, ?, '[]', 0, NULL, '[]', ?, ?)`,
      )
      .run(id, hostToken, mode, requireIdentity ? 1 : 0, now, now);
    return result.changes === 1;
  }

  /** Check whether a session exists without loading or parsing any payload columns. */
  exists(id: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM collab_sessions WHERE id = ?").get(id);
    return row !== undefined;
  }

  /** Read the host credential without loading or parsing the project snapshot. */
  getHostToken(id: string): string | null {
    const row = this.db.prepare("SELECT host_token FROM collab_sessions WHERE id = ?").get(id) as
      | { host_token: string }
      | undefined;
    return row?.host_token ?? null;
  }

  /**
   * Read lightweight session metadata without loading or JSON-parsing the
   * legacy snapshot or chat history columns.
   */
  getMetadata(id: string): SessionMetadata | null {
    const row = this.db
      .prepare(
        `SELECT id, host_token, mode, require_identity, locked_layer_ids, rev, created_at, updated_at
         FROM collab_sessions WHERE id = ?`,
      )
      .get(id) as unknown as SessionMetadataRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      hostToken: row.host_token,
      mode: normalizeMode(row.mode),
      requireIdentity: row.require_identity === 1,
      lockedLayerIds: parseJson<string[]>(row.locked_layer_ids ?? null, []),
      rev: row.rev ?? 0,
      createdAt: row.created_at ?? row.updated_at,
      updatedAt: row.updated_at,
    };
  }

  /** Read only the stored chat history for a session. */
  getChat(id: string): CollabChatMessage[] {
    const row = this.db.prepare("SELECT chat FROM collab_sessions WHERE id = ?").get(id) as
      | { chat: string }
      | undefined;
    return parseStoredChat(row?.chat);
  }

  /** Read only the legacy whole-project snapshot column for migration. */
  getLegacySnapshot(id: string): unknown | null {
    const row = this.db.prepare("SELECT snapshot FROM collab_sessions WHERE id = ?").get(id) as
      | { snapshot: string | null }
      | undefined;
    return row ? parseJson<unknown | null>(row.snapshot, null) : null;
  }

  get(id: string): StoredSession | null {
    const row = this.db.prepare("SELECT * FROM collab_sessions WHERE id = ?").get(id) as unknown as
      | SessionRow
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      hostToken: row.host_token,
      mode: normalizeMode(row.mode),
      requireIdentity: row.require_identity === 1,
      lockedLayerIds: parseJson<string[]>(row.locked_layer_ids ?? null, []),
      rev: row.rev ?? 0,
      snapshot: parseJson<unknown | null>(row.snapshot, null),
      chat: parseStoredChat(row.chat),
      createdAt: row.created_at ?? row.updated_at,
      updatedAt: row.updated_at,
    };
  }

  saveSnapshot(id: string, snapshot: unknown, rev: number): void {
    this.db
      .prepare("UPDATE collab_sessions SET snapshot = ?, rev = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(snapshot), rev, Date.now(), id);
  }

  /** Drop a session's whole-project snapshot once it lives in a document. */
  clearSnapshot(id: string): void {
    this.db.prepare("UPDATE collab_sessions SET snapshot = NULL WHERE id = ?").run(id);
  }

  /** Save the revision counter the relay advances on every document change. */
  saveRev(id: string, rev: number): void {
    this.db
      .prepare("UPDATE collab_sessions SET rev = ?, updated_at = ? WHERE id = ?")
      .run(rev, Date.now(), id);
  }

  /**
   * Storage for one session's op-level document, backed by
   * `collab_doc_chunks`.
   *
   * @param sessionId - The session code.
   * @returns The synchronous storage interface `RelayDoc` drives.
   */
  docStorage(sessionId: string): DocStorage {
    const db = this.db;
    const insert = db.prepare(
      "INSERT INTO collab_doc_chunks (session_id, kind, entry, part, value) VALUES (?, ?, ?, ?, ?)",
    );
    return {
      load: () => {
        const rows = db
          .prepare(
            "SELECT kind, entry, value FROM collab_doc_chunks WHERE session_id = ? ORDER BY kind, entry, part",
          )
          .all(sessionId) as { kind: string; entry: number; value: Uint8Array }[];
        const base: Uint8Array[] = [];
        const log = new Map<number, Uint8Array[]>();
        for (const row of rows) {
          if (row.kind === "base") base.push(row.value);
          else {
            const parts = log.get(row.entry) ?? [];
            parts.push(row.value);
            log.set(row.entry, parts);
          }
        }
        return {
          base: base.length ? joinBytes(base) : null,
          log: Array.from(log.values(), (parts) => joinBytes(parts)),
        };
      },
      append: (update) => {
        const row = db
          .prepare(
            "SELECT MAX(entry) AS entry FROM collab_doc_chunks WHERE session_id = ? AND kind = 'log'",
          )
          .get(sessionId) as { entry: number | null } | undefined;
        const entry = (row?.entry ?? -1) + 1;
        db.exec("BEGIN");
        try {
          chunkBytes(update).forEach((part, index) =>
            insert.run(sessionId, "log", entry, index, part),
          );
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      replace: (base, checkpoint) => {
        db.exec("BEGIN");
        try {
          db.prepare("DELETE FROM collab_doc_chunks WHERE session_id = ?").run(sessionId);
          chunkBytes(base).forEach((part, index) => insert.run(sessionId, "base", 0, index, part));
          if (checkpoint) {
            db.prepare(
              `INSERT OR REPLACE INTO collab_doc_checkpoints
                (session_id, snapshot, created_at, rev, base_bytes, compaction_count)
               VALUES (?, ?, ?, ?, ?, ?)`,
            ).run(
              sessionId,
              checkpoint.snapshot,
              checkpoint.createdAt,
              checkpoint.rev ?? null,
              checkpoint.baseBytes,
              checkpoint.compactionCount ?? 1,
            );
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      loadCheckpoint: () => {
        const row = db
          .prepare(
            "SELECT snapshot, created_at, rev, base_bytes, compaction_count FROM collab_doc_checkpoints WHERE session_id = ?",
          )
          .get(sessionId) as
          | {
              snapshot: Uint8Array;
              created_at: number;
              rev: number | null;
              base_bytes: number;
              compaction_count: number;
            }
          | undefined;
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
        db.prepare(
          `INSERT OR REPLACE INTO collab_doc_checkpoints
            (session_id, snapshot, created_at, rev, base_bytes, compaction_count)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          sessionId,
          checkpoint.snapshot,
          checkpoint.createdAt,
          checkpoint.rev ?? null,
          checkpoint.baseBytes,
          checkpoint.compactionCount ?? 1,
        );
      },
    };
  }

  /** Check whether a session already has persisted CRDT document chunks. */
  hasDoc(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM collab_doc_chunks WHERE session_id = ? LIMIT 1")
      .get(sessionId);
    return row !== undefined;
  }

  /**
   * Read persisted document size and checkpoint telemetry from SQLite metadata
   * without hydrating the Yjs document or loading chunk BLOBs into memory.
   */
  getDocStorageStats(sessionId: string): SessionDocumentStats {
    const chunkRows = this.db
      .prepare(
        `SELECT kind, COUNT(DISTINCT entry) AS entries, COALESCE(SUM(LENGTH(value)), 0) AS bytes
         FROM collab_doc_chunks
         WHERE session_id = ?
         GROUP BY kind`,
      )
      .all(sessionId) as { kind: string; entries: number; bytes: number }[];
    let baseBytes = 0;
    let logBytes = 0;
    let logEntries = 0;
    for (const row of chunkRows) {
      if (row.kind === "base") {
        baseBytes = Number(row.bytes) || 0;
      } else if (row.kind === "log") {
        logBytes = Number(row.bytes) || 0;
        logEntries = Number(row.entries) || 0;
      }
    }
    const checkpointRow = this.db
      .prepare(
        `SELECT created_at, rev, base_bytes, compaction_count, LENGTH(snapshot) AS snapshot_bytes
         FROM collab_doc_checkpoints
         WHERE session_id = ?`,
      )
      .get(sessionId) as
      | {
          created_at: number;
          rev: number | null;
          base_bytes: number;
          compaction_count: number;
          snapshot_bytes: number;
        }
      | undefined;
    const legacyRow = this.db
      .prepare("SELECT snapshot IS NOT NULL AS has_legacy FROM collab_sessions WHERE id = ?")
      .get(sessionId) as { has_legacy: number } | undefined;
    const totalBytes = baseBytes + logBytes;
    return {
      baseBytes,
      logBytes,
      logEntries,
      totalBytes,
      compactionCount: checkpointRow ? Number(checkpointRow.compaction_count) || 0 : 0,
      hasDocument: totalBytes > 0 || legacyRow?.has_legacy === 1,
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

  saveMode(id: string, mode: CollaborationMode): void {
    this.db
      .prepare("UPDATE collab_sessions SET mode = ?, updated_at = ? WHERE id = ?")
      .run(mode, Date.now(), id);
  }

  saveSessionConfig(id: string, requireIdentity?: boolean): void {
    if (requireIdentity !== undefined) {
      this.db
        .prepare("UPDATE collab_sessions SET require_identity = ?, updated_at = ? WHERE id = ?")
        .run(requireIdentity ? 1 : 0, Date.now(), id);
    }
  }

  saveLayerLocks(id: string, lockedLayerIds: string[]): void {
    this.db
      .prepare("UPDATE collab_sessions SET locked_layer_ids = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(lockedLayerIds), Date.now(), id);
  }

  saveChat(id: string, chat: CollabChatMessage[]): void {
    this.db
      .prepare("UPDATE collab_sessions SET chat = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(chat), Date.now(), id);
  }

  saveInvite(sessionId: string, invite: CollabInvite): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO collab_invites (session_id, token, role, created_at, max_uses, use_count, revoked)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        invite.token,
        invite.role,
        invite.createdAt,
        invite.maxUses ?? null,
        invite.useCount,
        invite.revoked ? 1 : 0,
      );
  }

  /**
   * Atomically increment an invite's use_count, succeeding only if the invite
   * is not revoked and has not exceeded its maxUses cap. Returns true if the
   * claim succeeded. This closes a TOCTOU window where two near-simultaneous
   * joins could both read use_count < max_uses before either writes.
   */
  atomicClaimInvite(sessionId: string, token: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE collab_invites
         SET use_count = use_count + 1
         WHERE session_id = ? AND token = ? AND revoked = 0
           AND (max_uses IS NULL OR use_count < max_uses)`,
      )
      .run(sessionId, token);
    return result.changes === 1;
  }

  createInvite(sessionId: string, invite: CollabInvite): void {
    this.saveInvite(sessionId, invite);
  }

  getInvites(sessionId: string): CollabInvite[] {
    const rows = this.db
      .prepare("SELECT * FROM collab_invites WHERE session_id = ? ORDER BY created_at DESC")
      .all(sessionId) as unknown as {
      token: string;
      role: string;
      created_at: number;
      max_uses: number | null;
      use_count: number;
      revoked: number;
    }[];
    return rows.map((r) => ({
      token: r.token,
      role: r.role === "view-only" ? "view-only" : "co-edit",
      createdAt: r.created_at,
      ...(r.max_uses !== null ? { maxUses: r.max_uses } : {}),
      useCount: r.use_count,
      revoked: r.revoked === 1,
    }));
  }

  revokeInvite(sessionId: string, token: string): void {
    this.db
      .prepare("UPDATE collab_invites SET revoked = 1 WHERE session_id = ? AND token = ?")
      .run(sessionId, token);
  }

  pruneInactiveInvites(sessionId: string): void {
    this.db
      .prepare(
        "DELETE FROM collab_invites WHERE session_id = ? AND (revoked = 1 OR (max_uses IS NOT NULL AND use_count >= max_uses))",
      )
      .run(sessionId);
  }

  getDurableOverride(sessionId: string, participantKey: string | null): boolean | undefined {
    if (!participantKey) return undefined;
    const row = this.db
      .prepare(
        "SELECT edit_override FROM collab_durable_overrides WHERE session_id = ? AND participant_key = ?",
      )
      .get(sessionId, participantKey) as { edit_override: number } | undefined;
    return row ? row.edit_override === 1 : undefined;
  }

  saveDurableOverride(
    sessionId: string,
    participantKey: string | null,
    canEdit: boolean | undefined,
  ): void {
    if (!participantKey) return;
    if (canEdit === undefined) {
      this.db
        .prepare(
          "DELETE FROM collab_durable_overrides WHERE session_id = ? AND participant_key = ?",
        )
        .run(sessionId, participantKey);
    } else {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO collab_durable_overrides (session_id, participant_key, edit_override) VALUES (?, ?, ?)",
        )
        .run(sessionId, participantKey, canEdit ? 1 : 0);
    }
  }

  clearDurableOverrides(sessionId: string): void {
    this.db.prepare("DELETE FROM collab_durable_overrides WHERE session_id = ?").run(sessionId);
  }

  isBlockedKey(sessionId: string, participantKey: string | null): boolean {
    if (!participantKey) return false;
    const row = this.db
      .prepare(
        "SELECT participant_key FROM collab_blocked_keys WHERE session_id = ? AND participant_key = ?",
      )
      .get(sessionId, participantKey);
    return row !== undefined;
  }

  blockKey(sessionId: string, participantKey: string | null): void {
    if (!participantKey) return;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO collab_blocked_keys (session_id, participant_key, blocked_at) VALUES (?, ?, ?)",
      )
      .run(sessionId, participantKey, Date.now());
  }

  /**
   * Read a session's host-only log, oldest entry first.
   *
   * @param sessionId - The session code.
   * @returns The stored entries, or an empty list when none are stored.
   */
  getSessionLog(sessionId: string): SessionLogEntry[] {
    const row = this.db
      .prepare("SELECT log FROM collab_session_logs WHERE session_id = ?")
      .get(sessionId) as { log: string } | undefined;
    return parseStoredSessionLog(row?.log);
  }

  /**
   * Append one entry to a session's log, bounded the way the Worker bounds it:
   * at most `SESSION_LOG_LIMIT` entries and `MAX_SESSION_LOG_STORAGE_BYTES` of
   * serialized JSON, dropping the oldest entries first. A single entry larger
   * than the byte budget is still kept, as on the Worker.
   *
   * @param sessionId - The session code.
   * @param entry - The event to record.
   */
  appendSessionLog(sessionId: string, entry: SessionLogEntry): void {
    // Intentionally mirror the Worker's capped JSON format for small self-hosted
    // relays. Only appends and host log requests load it; per-frame session reads
    // stay separate. Uses O(n) single-pass trimming from @geolibre/collab-core.
    const { serialized } = appendBoundedSessionLog(this.getSessionLog(sessionId), entry);
    this.db
      .prepare("INSERT OR REPLACE INTO collab_session_logs (session_id, log) VALUES (?, ?)")
      .run(sessionId, serialized);
  }

  /**
   * Delete a session's log; the session itself and its snapshot are kept.
   *
   * @param sessionId - The session code.
   */
  clearSessionLog(sessionId: string): void {
    this.db.prepare("DELETE FROM collab_session_logs WHERE session_id = ?").run(sessionId);
  }

  delete(id: string): void {
    this.db.exec("BEGIN TRANSACTION");
    try {
      this.db.prepare("DELETE FROM collab_sessions WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM collab_invites WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM collab_durable_overrides WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM collab_blocked_keys WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM collab_session_logs WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM collab_doc_chunks WHERE session_id = ?").run(id);
      this.db.prepare("DELETE FROM collab_doc_checkpoints WHERE session_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteStaleBefore(cutoff: number, keep: Iterable<string>): void {
    const keepSet = new Set(keep);
    const rows = this.db
      .prepare("SELECT id FROM collab_sessions WHERE updated_at < ?")
      .all(cutoff) as { id: string }[];
    this.db.exec("BEGIN TRANSACTION");
    try {
      for (const row of rows) {
        if (!keepSet.has(row.id)) {
          this.db.prepare("DELETE FROM collab_sessions WHERE id = ?").run(row.id);
          this.db.prepare("DELETE FROM collab_invites WHERE session_id = ?").run(row.id);
          this.db.prepare("DELETE FROM collab_durable_overrides WHERE session_id = ?").run(row.id);
          this.db.prepare("DELETE FROM collab_blocked_keys WHERE session_id = ?").run(row.id);
          this.db.prepare("DELETE FROM collab_session_logs WHERE session_id = ?").run(row.id);
          this.db.prepare("DELETE FROM collab_doc_chunks WHERE session_id = ?").run(row.id);
          this.db.prepare("DELETE FROM collab_doc_checkpoints WHERE session_id = ?").run(row.id);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
