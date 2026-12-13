// Runtime-agnostic collaboration session controller shared by both the
// Cloudflare Durable Object relay (`workers/collab`) and the self-hosted Node
// relay (`workers/collab-node`).
//
// Owns WebSocket message dispatch (JSON + binary `crdt-bin-v1`), CRDT relay
// lifecycle and fan-out, presence, chat, comments, invites, layer locks,
// moderation, peer disconnect cleanup, and host-authenticated HTTP endpoints
// (`/log`, `/snapshot`, `/stats`), while keeping storage, sockets, and timers
// behind small runtime adapters.

import { preserveStoredComments } from "./comment-validate";
import { encodeBase64, Y } from "./crdt";
import {
  decodeBinaryClientFrame,
  encodeServerBinaryDocSynced,
  encodeServerBinaryDocUpdate,
  serverBinaryDocUpdateFrames,
} from "./crdt-binary";
import { docUpdateMessages, MAX_DOC_BYTES, RelayDoc, type DocStorage } from "./crdt-relay";
import {
  appendBoundedChatHistory,
  applyCommentMutation,
  authorizeHostBearer,
  buildSessionStats,
  createCollabInvite,
  extractBearerToken,
  formatDocUpdateError,
  normalizeLockedLayerIds,
  prepareChatMessage,
  resolveJoin,
  tooLargeErrorMessage,
  type SessionDocumentStats,
} from "./handlers";
import { isIdentityConfigured, timingSafeEqual } from "./identity";
import {
  CRDT_BINARY_FEATURE,
  CRDT_FEATURE,
  type ClientMessage,
  type CollabChatMessage,
  type CollabInvite,
  type CollabParticipant,
  type CollaborationMode,
  type PresenceEntry,
  type ServerMessage,
  type SessionLogEntry,
} from "./protocol";
import {
  authorizeHostAction,
  authorizeSnapshot,
  clearParticipantOverrides,
  getParticipantKey,
  normalizeMode,
  participantCanEdit,
  RELAY_SNAPSHOT_ORIGIN,
  sanitizeCursor,
  sanitizeView,
  setParticipantOverride,
  shouldLogDocUpdate,
  shouldResyncRejectedSnapshot,
  toWireParticipant,
  type SessionParticipant,
} from "./session";
import { SessionEngine } from "./session-engine";

// Keep ES2022 worker/node compatibility without relying on DOM lib globals.
declare const TextEncoder: new () => { encode(input: string): Uint8Array };
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

export type MaybePromise<T> = T | Promise<T>;

export interface CollabSessionMetadata {
  sessionId?: string;
  hostToken: string | undefined;
  mode: CollaborationMode;
  requireIdentity: boolean;
  lockedLayerIds: string[];
  rev: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface CollabSessionStorage {
  loadMetadata(): MaybePromise<CollabSessionMetadata | null>;
  getHostToken(): MaybePromise<string | null | undefined>;
  saveMode(mode: CollaborationMode, updatedAt: number): MaybePromise<void>;
  saveRev(rev: number, updatedAt: number): MaybePromise<void>;
  saveSessionConfig(requireIdentity: boolean, updatedAt: number): MaybePromise<void>;
  saveLayerLocks(lockedLayerIds: string[], updatedAt: number): MaybePromise<void>;
  loadChat(): MaybePromise<CollabChatMessage[]>;
  saveChat(history: CollabChatMessage[], serialized: string, updatedAt: number): MaybePromise<void>;
  saveCreatedAt?(createdAt: number): MaybePromise<void>;
  getInvites(): CollabInvite[];
  saveInvite(invite: CollabInvite): void;
  claimInvite(token: string): CollabInvite | null;
  revokeInvite(token: string): void;
  pruneInactiveInvites(): void;
  getDurableOverride(participantKey: string): boolean | undefined;
  saveDurableOverride(participantKey: string, canEdit: boolean | undefined): void;
  clearDurableOverrides(): void;
  isBlockedKey(participantKey: string): boolean;
  blockKey(participantKey: string): void;
  loadSessionLog(): MaybePromise<SessionLogEntry[]>;
  appendSessionLog(entry: SessionLogEntry): MaybePromise<void>;
  clearSessionLog(): MaybePromise<void>;
  docStorage(): DocStorage;
  /** Optional fast check to avoid loading a legacy snapshot when CRDT rows already exist. */
  hasStoredDoc?(): boolean;
  loadLegacySnapshot(): MaybePromise<unknown | null>;
  onLegacySnapshotMigrated(): void;
  readDocStorageStats(storedRev?: number): SessionDocumentStats;
}

export interface CollabPeerAdapter<TPeer> {
  listPeers(): Iterable<TPeer>;
  getParticipant(peer: TPeer): SessionParticipant | null;
  setParticipant(peer: TPeer, participant: SessionParticipant): void;
  isConnected(peer: TPeer): boolean;
  sendText(peer: TPeer, payload: string): void;
  sendBinary(peer: TPeer, payload: Uint8Array): void;
  close(peer: TPeer, code?: number, reason?: string): void;
  countPeersForJoinCapacity(peer: TPeer, joiningPeers: ReadonlySet<TPeer>): number;
  onPeerJoined?(peer: TPeer): MaybePromise<void>;
}

export interface CollabSessionControllerOptions<TPeer> {
  engine: SessionEngine;
  storage: CollabSessionStorage;
  peers: CollabPeerAdapter<TPeer>;
  maxDocBytes?: number;
  identitySecret?: string;
  generateId: () => string;
  now?: () => number;
}

export type CollabHttpResponse =
  | { status: number; headers?: Record<string, string>; body: null }
  | { status: number; headers?: Record<string, string>; json: unknown }
  | { status: number; headers?: Record<string, string>; binary: Uint8Array };

export interface SnapshotHttpOptions {
  wantsBinary: boolean;
  shouldCompact: boolean;
  fallbackSessionId?: string;
  /**
   * When true and no live document is already open, opens a temporary `RelayDoc`
   * for this request and destroys it before returning (used for cold HTTP reads).
   */
  ephemeral?: boolean;
}

export interface StatsHttpOptions {
  fallbackSessionId?: string;
  expiresAt: number | null;
  /** Optional override for computing expiresAt after metadata is loaded. */
  resolveExpiresAt?: (meta: CollabSessionMetadata) => number | null;
}

/**
 * Shared collaboration session orchestrator for Cloudflare Durable Objects and
 * Node relays. Handles all protocol frames (JSON and binary `crdt-bin-v1`),
 * CRDT document synchronization, permissions, moderation, and host HTTP routes.
 */
export class CollabSessionController<TPeer> {
  readonly engine: SessionEngine;
  private readonly storage: CollabSessionStorage;
  private readonly peers: CollabPeerAdapter<TPeer>;
  private readonly maxDocBytes: number;
  private readonly identitySecret: string | undefined;
  private readonly identitySupported: boolean;
  private readonly generateId: () => string;
  private readonly now: () => number;

  private readonly presence = new Map<string, PresenceEntry>();
  private readonly joiningPeers = new Set<TPeer>();
  private readonly lastLogged = new Map<string, number>();
  private cachedMeta: CollabSessionMetadata | null = null;
  private relayDoc: RelayDoc | null = null;
  private rev = 0;
  private commentWrite = false;

  constructor(options: CollabSessionControllerOptions<TPeer>) {
    this.engine = options.engine;
    this.storage = options.storage;
    this.peers = options.peers;
    this.maxDocBytes = options.maxDocBytes ?? MAX_DOC_BYTES;
    this.identitySecret = options.identitySecret;
    this.identitySupported = isIdentityConfigured(options.identitySecret);
    this.generateId = options.generateId;
    this.now = options.now ?? (() => Date.now());
  }

  get currentRev(): number {
    return this.rev;
  }

  get hasLiveDoc(): boolean {
    return this.relayDoc !== null;
  }

  /** Clear in-memory document and ephemeral presence state (idle cleanup / DO deleteAll). */
  reset(destroyDoc = false): void {
    if (destroyDoc) {
      this.relayDoc?.project.destroy();
    }
    this.cachedMeta = null;
    this.relayDoc = null;
    this.rev = 0;
    this.presence.clear();
    this.lastLogged.clear();
    this.joiningPeers.clear();
    this.commentWrite = false;
  }

  /**
   * Read session metadata from the in-memory cache when populated, loading once
   * from storage on first access after session wake. Mutations update the cache
   * in place so hot CRDT frames do not re-read storage keys per message.
   */
  private async getMetadata(): Promise<CollabSessionMetadata | null> {
    if (this.cachedMeta) return this.cachedMeta;
    const loaded = await this.storage.loadMetadata();
    if (!loaded) return null;
    this.cachedMeta = { ...loaded, lockedLayerIds: [...loaded.lockedLayerIds] };
    return this.cachedMeta;
  }

  /**
   * Handle one incoming UTF-8 text WebSocket frame.
   *
   * When `byteLength` is omitted, uses the fast UTF-16 length / `3x` upper-bound
   * check so small frames skip `TextEncoder` allocation.
   */
  async handleTextMessage(
    peer: TPeer,
    raw: string,
    byteLength?: number,
    joinedAtReceive?: boolean,
  ): Promise<void> {
    const attachment = this.peers.getParticipant(peer);
    const joined = joinedAtReceive ?? attachment !== null;
    const maxBytes = this.engine.maxFrameBytesForPeer(joined);

    let exactByteLength: number | null = byteLength ?? null;
    let checkedBytes: number;
    if (exactByteLength !== null) {
      checkedBytes = exactByteLength;
    } else {
      if (raw.length > maxBytes) {
        const sizeCheck = this.engine.checkFrameSize(raw.length, joined);
        if (!sizeCheck.ok) this.send(peer, sizeCheck.error);
        return;
      }
      const upperBoundBytes = raw.length * 3;
      checkedBytes =
        upperBoundBytes <= maxBytes ? upperBoundBytes : (exactByteLength = utf8ByteLength(raw));
    }

    const parsedFrame = this.engine.parseIncomingFrame(raw, checkedBytes, joined);
    if (!parsedFrame.ok) {
      this.send(peer, parsedFrame.error);
      return;
    }
    const message = parsedFrame.message;

    // Fast path for presence: already-joined peers update ephemeral state
    // without touching session metadata storage.
    if (message.type === "presence" && attachment) {
      if (!this.peers.isConnected(peer)) return;
      this.handlePresence(attachment, message);
      return;
    }

    if (message.type === "join") {
      await this.handleJoin(peer, message);
      return;
    }

    if (!attachment) {
      this.send(peer, {
        type: "error",
        code: "bad-message",
        message: "Send a join message first.",
      });
      return;
    }

    const meta = await this.getMetadata();
    if (!meta) {
      this.peers.close(peer, 1008, "Unknown session");
      return;
    }

    switch (message.type) {
      case "snapshot":
        await this.handleSnapshot(
          peer,
          attachment,
          meta,
          message,
          exactByteLength ?? utf8ByteLength(raw),
        );
        break;
      case "presence":
        break;
      case "set-mode":
        await this.handleSetMode(peer, attachment, message.mode);
        break;
      case "set-participant-mode":
        await this.handleSetParticipantMode(peer, attachment, message);
        break;
      case "chat":
        await this.handleChat(peer, attachment, message);
        break;
      case "comment-mutation":
        await this.handleCommentMutation(peer, attachment, meta, message);
        break;
      case "mint-invite":
        this.handleMintInvite(peer, attachment, message);
        break;
      case "revoke-invite":
        this.handleRevokeInvite(peer, attachment, message);
        break;
      case "set-session-config":
        await this.handleSetSessionConfig(peer, attachment, message);
        break;
      case "kick-participant":
        this.handleKickParticipant(peer, attachment, message);
        break;
      case "block-participant":
        this.handleBlockParticipant(peer, attachment, message);
        break;
      case "set-layer-locks":
        await this.handleSetLayerLocks(peer, attachment, message);
        break;
      case "doc-sync":
        await this.replyDocSync(peer, attachment, meta, message.stateVector, false);
        break;
      case "doc-update":
        await this.applyDocUpdate(peer, attachment, meta, message);
        break;
    }
  }

  /**
   * Handle one incoming binary WebSocket frame (`crdt-bin-v1`).
   * Enforces the same pre-join/post-join frame size caps, join requirement,
   * protocol negotiation, authorization, layer locks, and document bounds as
   * JSON frames.
   */
  async handleBinaryMessage(
    peer: TPeer,
    data: Uint8Array,
    joinedAtReceive?: boolean,
  ): Promise<void> {
    const attachment = this.peers.getParticipant(peer);
    const joined = joinedAtReceive ?? attachment !== null;
    const sizeCheck = this.engine.checkFrameSize(data.byteLength, joined);
    if (!sizeCheck.ok) {
      this.send(peer, sizeCheck.error);
      return;
    }

    if (!attachment) {
      this.send(peer, {
        type: "error",
        code: "bad-message",
        message: "Binary frames are not supported.",
      });
      return;
    }

    if (!attachment.crdtBinary) {
      this.send(peer, {
        type: "error",
        code: "bad-message",
        message: "Binary frames are not supported.",
      });
      return;
    }

    const decoded = decodeBinaryClientFrame(data);
    if (!decoded.ok) {
      this.send(peer, decoded.error);
      return;
    }

    const meta = await this.getMetadata();
    if (!meta) {
      this.peers.close(peer, 1008, "Unknown session");
      return;
    }

    if (decoded.frame.type === "doc-sync") {
      await this.replyDocSync(peer, attachment, meta, decoded.frame.stateVector, true);
      return;
    }

    await this.applyDocUpdate(peer, attachment, meta, decoded.frame);
  }

  /** Clean up state when a peer closes or errors out. */
  async handlePeerDisconnect(
    peer: TPeer,
    options: { excludePeerFromRoster?: boolean } = {},
  ): Promise<void> {
    this.joiningPeers.delete(peer);
    const attachment = this.peers.getParticipant(peer);
    if (!attachment) return;
    this.presence.delete(attachment.clientId);
    this.lastLogged.delete(attachment.clientId);
    this.relayDoc?.forget(attachment.clientId);
    await this.safeAppendLog({
      type: "leave",
      ts: this.now(),
      clientId: attachment.clientId,
    });
    const exclude = options.excludePeerFromRoster ? peer : undefined;
    this.broadcast({ type: "participants", participants: this.wireParticipants(exclude) }, exclude);
  }

  // -- Host-authenticated HTTP handlers ---------------------------------------

  /**
   * Authorize host-only session log endpoints (`GET`/`DELETE /log`).
   *
   * The host token is a bearer credential sent in the Authorization header
   * rather than the query string (which lands in server logs, browser history,
   * and referrers). Both the stored and presented token MUST be non-empty:
   * `/init` persists `""` for a session created without a token, and
   * `"" === ""` must not grant access. An unknown session also answers 403 so
   * the endpoint does not reveal which session codes exist.
   */
  private async isAuthorizedHostLog(
    authorizationHeader: string | null | undefined,
  ): Promise<boolean> {
    const hostToken = await this.storage.getHostToken();
    const clientToken = extractBearerToken(authorizationHeader);
    return !!hostToken && !!clientToken && timingSafeEqual(hostToken, clientToken);
  }

  async handleGetLog(authorizationHeader: string | null | undefined): Promise<CollabHttpResponse> {
    if (!(await this.isAuthorizedHostLog(authorizationHeader))) {
      return { status: 403, json: { error: "Forbidden" } };
    }
    const log = await this.storage.loadSessionLog();
    return {
      status: 200,
      headers: { "Cache-Control": "no-store" },
      json: log,
    };
  }

  async handleDeleteLog(
    authorizationHeader: string | null | undefined,
  ): Promise<CollabHttpResponse> {
    if (!(await this.isAuthorizedHostLog(authorizationHeader))) {
      return { status: 403, json: { error: "Forbidden" } };
    }
    await this.storage.clearSessionLog();
    return { status: 204, body: null };
  }

  async handleGetSnapshot(
    authorizationHeader: string | null | undefined,
    options: SnapshotHttpOptions,
  ): Promise<CollabHttpResponse> {
    const hostToken = await this.storage.getHostToken();
    const auth = authorizeHostBearer(hostToken, authorizationHeader);
    if (!auth.ok) {
      return {
        status: auth.status,
        headers: auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined,
        json: { error: auth.error },
      };
    }

    const meta = await this.storage.loadMetadata();
    if (!meta) {
      return { status: 403, json: { error: "Forbidden" } };
    }

    let doc: RelayDoc | null = this.relayDoc;
    let ephemeral = false;
    let rev = doc ? this.rev : meta.rev;
    try {
      if (!doc) {
        if (options.ephemeral) {
          const hasDoc = this.storage.hasStoredDoc?.() ?? false;
          const legacy = hasDoc ? null : await this.storage.loadLegacySnapshot();
          // Re-check `this.relayDoc` after the await: a concurrent join may
          // have opened the live document while we were loading the legacy
          // snapshot. Building a second RelayDoc over the same storage would
          // race with live writes (and compact over them when checkpoint=1).
          if (this.relayDoc) {
            doc = this.relayDoc;
            rev = this.rev;
          } else {
            const freshMeta = await this.storage.loadMetadata();
            if (this.relayDoc) {
              doc = this.relayDoc;
              rev = this.rev;
            } else {
              rev = freshMeta?.rev ?? meta.rev;
              doc = new RelayDoc({
                storage: this.storage.docStorage(),
                maxDocBytes: this.maxDocBytes,
                legacySnapshot: () => legacy,
                onMigrated: () => this.storage.onLegacySnapshotMigrated(),
                getRev: () => rev,
              });
              ephemeral = true;
            }
          }
        } else {
          doc = await this.relayDocument(meta.rev);
          rev = this.rev;
        }
      }
      const effectiveRev = ephemeral ? rev : this.rev;
      if (options.shouldCompact) {
        doc.compact(effectiveRev, this.now());
      }
      if (options.wantsBinary) {
        const binary = doc.encodeBinarySnapshot();
        const stateVector = doc.stateVector();
        const ySnapshot = encodeBase64(Y.encodeSnapshot(Y.snapshot(doc.project.doc)));
        return {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Collab-Rev": String(effectiveRev),
            "X-Collab-State-Vector": stateVector,
            "X-Collab-Y-Snapshot": ySnapshot,
            "Access-Control-Expose-Headers":
              "X-Collab-Rev, X-Collab-State-Vector, X-Collab-Y-Snapshot",
          },
          binary,
        };
      }
      return {
        status: 200,
        headers: { "Cache-Control": "no-store" },
        json: {
          sessionId: meta.sessionId ?? options.fallbackSessionId ?? "",
          ...doc.encodeSnapshot({ rev: effectiveRev, now: this.now() }),
        },
      };
    } finally {
      if (ephemeral && doc) doc.project.destroy();
    }
  }

  async handleGetStats(
    authorizationHeader: string | null | undefined,
    options: StatsHttpOptions,
  ): Promise<CollabHttpResponse> {
    const hostToken = await this.storage.getHostToken();
    const auth = authorizeHostBearer(hostToken, authorizationHeader);
    if (!auth.ok) {
      return {
        status: auth.status,
        headers: auth.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined,
        json: { error: auth.error },
      };
    }

    const meta = await this.storage.loadMetadata();
    if (!meta) {
      return { status: 403, json: { error: "Forbidden" } };
    }

    const docStats = this.relayDoc
      ? this.relayDoc.getDocStats()
      : this.storage.readDocStorageStats(meta.rev);
    const chat = await this.storage.loadChat();
    const now = this.now();
    const effectiveCreatedAt = meta.createdAt ?? meta.updatedAt ?? now;
    if (meta.createdAt === undefined && this.storage.saveCreatedAt) {
      await this.storage.saveCreatedAt(effectiveCreatedAt);
      if (this.cachedMeta) this.cachedMeta.createdAt = effectiveCreatedAt;
    }
    const effectiveUpdatedAt = meta.updatedAt ?? effectiveCreatedAt;
    const activeParticipants = this.attachedPeers().map((entry) => entry.participant);
    const expiresAt = options.resolveExpiresAt ? options.resolveExpiresAt(meta) : options.expiresAt;

    return {
      status: 200,
      headers: { "Cache-Control": "no-store" },
      json: buildSessionStats({
        sessionId: meta.sessionId ?? options.fallbackSessionId ?? "",
        mode: meta.mode,
        requireIdentity: meta.requireIdentity,
        rev: this.relayDoc ? this.rev : meta.rev,
        participants: activeParticipants,
        document: docStats,
        lockedLayerCount: meta.lockedLayerIds.length,
        chatCount: chat.length,
        createdAt: effectiveCreatedAt,
        updatedAt: effectiveUpdatedAt,
        expiresAt,
      }),
    };
  }

  // -- Internal document and message handlers ---------------------------------

  private async relayDocument(storedRev: number): Promise<RelayDoc> {
    if (this.relayDoc) return this.relayDoc;
    const hasDoc = this.storage.hasStoredDoc?.() ?? false;
    const legacy = hasDoc ? null : await this.storage.loadLegacySnapshot();
    // Another frame may have opened the document while we awaited storage.
    if (this.relayDoc) return this.relayDoc;
    this.rev = storedRev;
    this.relayDoc = new RelayDoc({
      storage: this.storage.docStorage(),
      maxDocBytes: this.maxDocBytes,
      legacySnapshot: () => legacy,
      onMigrated: () => this.storage.onLegacySnapshotMigrated(),
      onUpdate: (update, origin) => this.fanOutDocUpdate(update, origin),
      getRev: () => this.rev,
    });
    return this.relayDoc;
  }

  private fanOutDocUpdate(update: Uint8Array, origin: string): void {
    this.rev += 1;
    const rev = this.rev;
    const now = this.now();
    if (this.cachedMeta) {
      this.cachedMeta.rev = rev;
      this.cachedMeta.updatedAt = now;
    }
    try {
      void Promise.resolve(this.storage.saveRev(rev, now)).catch(() => {});
    } catch {
      // The revision counter is advisory; keep fanning out the already-persisted update.
    }
    if (shouldLogDocUpdate(this.lastLogged, origin, now)) {
      void this.safeAppendLog({ type: "snapshot", ts: now, rev, origin });
    }
    // Lazily encode per peer protocol so unused wire formats cost nothing.
    let binaryFrames: Uint8Array[] | undefined;
    let jsonFrames: string[] | undefined;
    let snapshotPayload: string | null | undefined;
    for (const { peer, participant } of this.attachedPeers()) {
      if (participant.clientId === origin) continue;
      // Snapshot-protocol peers receive `comment-mutation` directly instead of a
      // whole project snapshot for comments (which could overwrite unsent edits).
      if (!participant.crdt && (this.commentWrite || participant.snapshotWithheld)) continue;
      if (participant.crdtBinary) {
        binaryFrames ??= serverBinaryDocUpdateFrames(update, origin, rev, this.generateId);
        for (const frame of binaryFrames) this.peers.sendBinary(peer, frame);
        continue;
      }
      if (participant.crdt) {
        jsonFrames ??= docUpdateMessages(update, origin, rev, this.generateId).map((m) =>
          JSON.stringify(m),
        );
        for (const frame of jsonFrames) this.peers.sendText(peer, frame);
        continue;
      }
      if (snapshotPayload === undefined) {
        const payload = JSON.stringify({
          type: "snapshot",
          project: this.relayDoc!.materialize(),
          origin,
          rev,
        } satisfies ServerMessage);
        snapshotPayload = utf8ByteLength(payload) > this.engine.maxSnapshotBytes ? null : payload;
      }
      if (snapshotPayload) {
        this.peers.sendText(peer, snapshotPayload);
      } else if (!participant.snapshotWithheld) {
        participant.snapshotWithheld = true;
        this.peers.setParticipant(peer, participant);
        this.send(peer, tooLargeErrorMessage());
      }
    }
  }

  private async handleJoin(
    peer: TPeer,
    message: Extract<ClientMessage, { type: "join" }>,
  ): Promise<void> {
    if (this.peers.getParticipant(peer) || this.joiningPeers.has(peer)) {
      return;
    }
    const peerCap = this.engine.checkPeerCapacity(
      this.peers.countPeersForJoinCapacity(peer, this.joiningPeers),
    );
    if (!peerCap.ok) {
      this.send(peer, peerCap.error);
      return;
    }
    this.joiningPeers.add(peer);
    try {
      const meta = await this.getMetadata();
      if (!meta) {
        this.peers.close(peer, 1008, "Unknown session");
        return;
      }

      const joined = await resolveJoin({
        message,
        storedHostToken: meta.hostToken,
        requireIdentity: meta.requireIdentity,
        identitySecret: this.identitySecret,
        generateClientId: this.generateId,
        getInvites: () => this.storage.getInvites(),
        isBlockedKey: (key) => this.storage.isBlockedKey(key),
        claimInvite: (token) => this.storage.claimInvite(token),
        getDurableOverride: (key) => this.storage.getDurableOverride(key),
        isStillConnected: () => this.peers.isConnected(peer),
      });
      if (joined.status === "aborted") return;
      if (joined.status === "error") {
        this.send(peer, {
          type: "error",
          code: joined.code,
          message: joined.message,
        });
        return;
      }

      const { participant, identity, role } = joined;
      // Attach the peer before reading welcome state so concurrent host policy
      // updates or chat messages cannot slip between verification and welcome
      // without reaching the peer via either live broadcast or welcome payload.
      this.peers.setParticipant(peer, participant);
      this.joiningPeers.delete(peer);
      await this.peers.onPeerJoined?.(peer);

      const currentMeta = (await this.getMetadata()) ?? meta;
      const [chat, relayDoc] = await Promise.all([
        this.storage.loadChat(),
        this.relayDocument(currentMeta.rev),
      ]);

      await this.safeAppendLog({
        type: "join",
        ts: this.now(),
        clientId: participant.clientId,
        identity,
      });

      const welcomeInvites = role === "host" ? this.storage.getInvites() : undefined;
      let snapshot: unknown = null;
      let snapshotTooLarge = false;
      if (!participant.crdt && !relayDoc.project.isEmpty()) {
        snapshot = relayDoc.materialize();
        if (utf8ByteLength(JSON.stringify(snapshot)) > this.engine.maxSnapshotBytes) {
          snapshot = null;
          snapshotTooLarge = true;
        }
      }

      const negotiatedFeatures = participant.crdtBinary
        ? [CRDT_FEATURE, CRDT_BINARY_FEATURE]
        : [CRDT_FEATURE];

      this.send(peer, {
        type: "welcome",
        clientId: participant.clientId,
        role,
        mode: currentMeta.mode,
        participants: this.wireParticipants(),
        snapshot,
        presence: Object.fromEntries(this.presence),
        chat,
        rev: this.rev,
        requireIdentity: currentMeta.requireIdentity,
        identitySupported: this.identitySupported,
        lockedLayerIds: currentMeta.lockedLayerIds,
        ...(welcomeInvites ? { invites: welcomeInvites } : {}),
        features: negotiatedFeatures,
      });
      if (snapshotTooLarge) {
        participant.snapshotWithheld = true;
        this.peers.setParticipant(peer, participant);
        this.send(peer, tooLargeErrorMessage());
      }
      this.broadcastParticipants(peer);
    } finally {
      this.joiningPeers.delete(peer);
    }
  }

  private async handleSnapshot(
    peer: TPeer,
    attachment: SessionParticipant,
    meta: CollabSessionMetadata,
    message: Extract<ClientMessage, { type: "snapshot" }>,
    byteLength: number,
  ): Promise<void> {
    const relayDoc = await this.relayDocument(meta.rev);
    if (attachment.snapshotWithheld) {
      this.send(peer, tooLargeErrorMessage());
      return;
    }
    const storedSnapshot = relayDoc.project.isEmpty() ? null : relayDoc.materialize();
    const decision = authorizeSnapshot(
      attachment,
      meta.mode,
      byteLength,
      this.engine.maxSnapshotBytes,
      storedSnapshot,
      message.project,
      meta.lockedLayerIds,
    );
    if (!decision.ok) {
      this.send(peer, {
        type: "error",
        code: decision.code,
        message: decision.message,
      });
      if (shouldResyncRejectedSnapshot(decision) && storedSnapshot !== null) {
        this.send(peer, {
          type: "snapshot",
          project: storedSnapshot,
          origin: RELAY_SNAPSHOT_ORIGIN,
          rev: this.rev,
        });
      }
      return;
    }

    const project = preserveStoredComments(message.project ?? null, storedSnapshot, {
      allowClientComments: attachment.role === "host" && storedSnapshot === null,
    });
    if (!project || typeof project !== "object" || Array.isArray(project)) {
      this.send(peer, {
        type: "error",
        code: "bad-message",
        message: "A project must be an object.",
      });
      return;
    }
    if (relayDoc.byteSize + byteLength > this.maxDocBytes) {
      this.send(peer, tooLargeErrorMessage());
      return;
    }
    relayDoc.writeSnapshot(project as Record<string, unknown>, attachment.clientId);
  }

  private async replyDocSync(
    peer: TPeer,
    attachment: SessionParticipant,
    meta: CollabSessionMetadata,
    stateVector: unknown,
    binary: boolean,
  ): Promise<void> {
    const relayDoc = await this.relayDocument(meta.rev);
    relayDoc.forget(attachment.clientId);
    if (binary) {
      const frames = relayDoc.binaryFramesFor(stateVector, this.generateId);
      if (!frames) {
        this.send(peer, {
          type: "error",
          code: "bad-message",
          message: "Malformed state vector.",
        });
        return;
      }
      for (const frame of frames) {
        this.peers.sendBinary(
          peer,
          encodeServerBinaryDocUpdate(frame.update, RELAY_SNAPSHOT_ORIGIN, this.rev, frame.chunk),
        );
      }
      this.peers.sendBinary(
        peer,
        encodeServerBinaryDocSynced(relayDoc.stateVectorBytes(), this.rev),
      );
      return;
    }

    const frames = relayDoc.framesFor(stateVector, this.generateId);
    if (!frames) {
      this.send(peer, {
        type: "error",
        code: "bad-message",
        message: "Malformed state vector.",
      });
      return;
    }
    for (const frame of frames) {
      this.send(peer, {
        type: "doc-update",
        ...frame,
        origin: RELAY_SNAPSHOT_ORIGIN,
        rev: this.rev,
      });
    }
    this.send(peer, {
      type: "doc-synced",
      stateVector: relayDoc.stateVector(),
      rev: this.rev,
    });
  }

  private async applyDocUpdate(
    peer: TPeer,
    attachment: SessionParticipant,
    meta: CollabSessionMetadata,
    frame: { update?: unknown; chunk?: unknown },
  ): Promise<void> {
    const relayDoc = await this.relayDocument(meta.rev);
    const result = relayDoc.receive(attachment.clientId, frame, {
      canEdit: participantCanEdit(attachment, meta.mode),
      isHost: attachment.role === "host",
      lockedLayerIds: meta.lockedLayerIds,
    });
    if (result.status === "error" || result.status === "reverted") {
      this.send(peer, formatDocUpdateError(result, attachment));
    }
  }

  private handlePresence(
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "presence" }>,
  ): void {
    const cursor = sanitizeCursor(message.cursor);
    const view = sanitizeView(message.view);
    this.presence.set(attachment.clientId, { cursor, view });
    this.broadcastExceptClient(attachment.clientId, {
      type: "presence",
      clientId: attachment.clientId,
      cursor,
      view,
    });
  }

  private async handleSetMode(
    peer: TPeer,
    attachment: SessionParticipant,
    mode: CollaborationMode,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "session mode");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    const next = normalizeMode(mode);
    const now = this.now();
    await this.storage.saveMode(next, now);
    if (this.cachedMeta) {
      this.cachedMeta.mode = next;
      this.cachedMeta.updatedAt = now;
    }
    await this.safeAppendLog({ type: "set-mode", ts: now, mode: next });

    const attached = this.attachedPeers();
    const clearedAny = clearParticipantOverrides(attached.map((entry) => entry.participant));
    if (clearedAny) {
      for (const entry of attached) {
        this.peers.setParticipant(entry.peer, entry.participant);
      }
    }
    this.storage.clearDurableOverrides();
    if (clearedAny) this.broadcastParticipants();
    this.broadcast({ type: "mode", mode: next });
  }

  private async handleSetParticipantMode(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "set-participant-mode" }>,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "participant permissions");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    const attached = this.attachedPeers();
    const changed = setParticipantOverride(
      attachment,
      attached.map((entry) => entry.participant),
      message.clientId,
      message.canEdit,
    );
    if (!changed) return;
    const target = attached.find((entry) => entry.participant.clientId === message.clientId);
    if (!target) return;
    const targetKey = getParticipantKey(target.participant);
    this.storage.saveDurableOverride(targetKey, target.participant.editOverride);
    this.peers.setParticipant(target.peer, target.participant);
    await this.safeAppendLog({
      type: "set-participant-mode",
      ts: this.now(),
      clientId: message.clientId,
      canEdit: target.participant.editOverride === true,
    });
    this.broadcastParticipants();
  }

  private async handleChat(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "chat" }>,
  ): Promise<void> {
    const now = this.now();
    const prepared = prepareChatMessage({
      participant: attachment,
      message,
      now,
      generateId: this.generateId,
    });
    if (!prepared) return;
    attachment.lastChatTs = prepared.nextLastChatTs;
    this.peers.setParticipant(peer, attachment);
    const { chatMessage } = prepared;
    const log = await this.storage.loadChat();
    const { history, serialized } = appendBoundedChatHistory(log, chatMessage);
    const savedAt = this.now();
    await this.storage.saveChat(history, serialized, savedAt);
    if (this.cachedMeta) this.cachedMeta.updatedAt = savedAt;
    this.broadcast({ type: "chat", message: chatMessage });
  }

  private async handleCommentMutation(
    peer: TPeer,
    attachment: SessionParticipant,
    meta: CollabSessionMetadata,
    message: Extract<ClientMessage, { type: "comment-mutation" }>,
  ): Promise<void> {
    const relayDoc = await this.relayDocument(meta.rev);
    const mutation = applyCommentMutation({
      participant: attachment,
      mode: meta.mode,
      message,
      storedComments: relayDoc.project.fields.get("comments"),
      currentDocBytes: relayDoc.byteSize,
      maxDocBytes: this.maxDocBytes,
      now: this.now(),
    });
    if (mutation.status === "rate-limited") return;
    if (mutation.status === "error") {
      if (mutation.nextLastCommentTs !== undefined) {
        attachment.lastCommentTs = mutation.nextLastCommentTs;
        this.peers.setParticipant(peer, attachment);
      }
      this.send(peer, { type: "error", code: mutation.code, message: mutation.message });
      return;
    }
    attachment.lastCommentTs = mutation.nextLastCommentTs;
    this.peers.setParticipant(peer, attachment);

    try {
      this.commentWrite = true;
      try {
        relayDoc.setField("comments", mutation.updatedComments);
      } finally {
        this.commentWrite = false;
      }
    } catch {
      this.send(peer, {
        type: "error",
        code: "bad-message",
        message: "Could not save the comment. Try again.",
      });
      return;
    }

    this.broadcast(mutation.sanitizedMessage, peer);
  }

  private handleMintInvite(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "mint-invite" }>,
  ): void {
    const error = this.engine.authorizeMintInvite(attachment, () => this.storage.getInvites());
    if (error) {
      this.send(peer, error);
      return;
    }
    this.storage.pruneInactiveInvites();
    const invite = createCollabInvite(message, this.now(), this.generateId);
    this.storage.saveInvite(invite);
    this.broadcastHostOnly({ type: "invite-created", invite });
  }

  private handleRevokeInvite(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "revoke-invite" }>,
  ): void {
    const forbidden = authorizeHostAction(attachment, "session invites");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (typeof message.token === "string") {
      this.storage.revokeInvite(message.token);
      this.broadcastHostOnly({ type: "invite-revoked", token: message.token });
    }
  }

  private async handleSetSessionConfig(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "set-session-config" }>,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "session settings");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (message.requireIdentity !== undefined) {
      const req = message.requireIdentity === true;
      if (req && !this.identitySupported) {
        this.send(peer, {
          type: "error",
          code: "identity-unavailable",
          message: "This relay has no sign-in provider configured.",
        });
        return;
      }
      const savedAt = this.now();
      await this.storage.saveSessionConfig(req, savedAt);
      if (this.cachedMeta) {
        this.cachedMeta.requireIdentity = req;
        this.cachedMeta.updatedAt = savedAt;
      }
      this.broadcast({ type: "session-config", requireIdentity: req });
    }
  }

  private async handleSetLayerLocks(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "set-layer-locks" }>,
  ): Promise<void> {
    const forbidden = authorizeHostAction(attachment, "layer locks");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    const lockedLayerIds = normalizeLockedLayerIds(message.lockedLayerIds);
    const savedAt = this.now();
    await this.storage.saveLayerLocks(lockedLayerIds, savedAt);
    if (this.cachedMeta) {
      this.cachedMeta.lockedLayerIds = [...lockedLayerIds];
      this.cachedMeta.updatedAt = savedAt;
    }
    this.broadcast({ type: "layer-locks", lockedLayerIds });
  }

  private handleKickParticipant(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "kick-participant" }>,
  ): void {
    const forbidden = authorizeHostAction(attachment, "participant moderation");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (typeof message.clientId !== "string") return;
    const target = this.attachedPeers().find(
      (entry) => entry.participant.clientId === message.clientId,
    );
    if (!target || target.participant.role === "host") return;

    this.send(target.peer, {
      type: "kicked",
      reason: message.reason ?? "Kicked by session host.",
    });
    this.peers.close(target.peer, 4000, "Kicked by host");
  }

  private handleBlockParticipant(
    peer: TPeer,
    attachment: SessionParticipant,
    message: Extract<ClientMessage, { type: "block-participant" }>,
  ): void {
    const forbidden = authorizeHostAction(attachment, "participant moderation");
    if (forbidden) {
      this.send(peer, { type: "error", code: "forbidden", message: forbidden });
      return;
    }
    if (typeof message.clientId !== "string") return;
    const target = this.attachedPeers().find(
      (entry) => entry.participant.clientId === message.clientId,
    );
    if (!target || target.participant.role === "host") return;

    const targetKey = getParticipantKey(target.participant);
    this.storage.blockKey(targetKey);

    this.send(target.peer, {
      type: "kicked",
      reason: message.reason ?? "Blocked by session host.",
    });
    this.peers.close(target.peer, 4001, "Blocked by host");
  }

  // -- Peer & broadcast helpers -----------------------------------------------

  private async safeAppendLog(entry: SessionLogEntry): Promise<void> {
    try {
      await this.storage.appendSessionLog(entry);
    } catch {
      // Best-effort session log: never abort a caller after state changed.
    }
  }

  private attachedPeers(): { peer: TPeer; participant: SessionParticipant }[] {
    const result: { peer: TPeer; participant: SessionParticipant }[] = [];
    for (const peer of this.peers.listPeers()) {
      const participant = this.peers.getParticipant(peer);
      if (participant) result.push({ peer, participant });
    }
    return result;
  }

  private wireParticipants(except?: TPeer): CollabParticipant[] {
    const result: CollabParticipant[] = [];
    for (const peer of this.peers.listPeers()) {
      if (peer === except) continue;
      const participant = this.peers.getParticipant(peer);
      if (participant) result.push(toWireParticipant(participant));
    }
    return result;
  }

  private broadcastParticipants(except?: TPeer): void {
    this.broadcast({ type: "participants", participants: this.wireParticipants() }, except);
  }

  private send(peer: TPeer, message: ServerMessage): void {
    this.peers.sendText(peer, JSON.stringify(message));
  }

  private broadcast(message: ServerMessage, except?: TPeer): void {
    const payload = JSON.stringify(message);
    for (const peer of this.peers.listPeers()) {
      if (peer === except) continue;
      if (!this.peers.getParticipant(peer)) continue;
      this.peers.sendText(peer, payload);
    }
  }

  private broadcastExceptClient(clientId: string, message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const peer of this.peers.listPeers()) {
      const participant = this.peers.getParticipant(peer);
      if (!participant || participant.clientId === clientId) continue;
      this.peers.sendText(peer, payload);
    }
  }

  private broadcastHostOnly(message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const peer of this.peers.listPeers()) {
      const participant = this.peers.getParticipant(peer);
      if (participant?.role === "host") {
        this.peers.sendText(peer, payload);
      }
    }
  }
}
