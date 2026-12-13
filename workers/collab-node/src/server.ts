import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  CollabSessionController,
  MAX_SNAPSHOT_BYTES,
  SessionEngine,
  isAllowedOrigin,
  isIdentityConfigured,
  normalizeMode,
  type CollabChatMessage,
  type CollabHttpResponse,
  type CollabPeerAdapter,
  type CollabSessionStorage,
  type CollaborationMode,
  type ServerMessage,
  type SessionParticipant,
} from "@geolibre/collab-core";
import { MAX_DOC_BYTES } from "@geolibre/collab-core/crdt-relay";
import { WebSocket, WebSocketServer } from "ws";
import { SessionStore, type SessionMetadata } from "./store.js";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
/** Cap on the `POST /sessions` request body; the payload is a tiny JSON object. */
const MAX_SESSION_BODY_BYTES = 16_384;

const DEFAULT_IDLE_TTL_MS = 2 * 60 * 60 * 1000;

const MAX_RATE_LIMIT_KEYS = 10_000;
const SWEEP_INTERVAL_MS = 60_000;

const MAX_PENDING_FRAMES = 64;

function rawDataByteLength(raw: WebSocket.RawData): number {
  if (typeof raw === "string") return Buffer.byteLength(raw);
  if (Buffer.isBuffer(raw)) return raw.byteLength;
  if (Array.isArray(raw)) {
    let total = 0;
    for (const chunk of raw) total += chunk.byteLength;
    return total;
  }
  return raw.byteLength;
}

function rawDataToUint8Array(raw: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const merged = Buffer.concat(raw);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(raw);
}

interface Peer {
  socket: WebSocket;
  participant?: SessionParticipant;
  /**
   * Tail of this peer's frame-handling chain. `ws` delivers frames without
   * waiting, so frames are serialized per peer; otherwise a frame sent behind
   * `join` could overtake async identity verification.
   */
  queue?: Promise<void>;
  /** Number of frames currently queued or running for this peer. */
  pendingFrames: number;
  /** Aggregate bytes of frames currently queued or running for this peer. */
  pendingBytes: number;
  /** Unref'd timer closing sockets that never send a valid `join` in time. */
  joinTimer?: NodeJS.Timeout;
  /** Set when the relay closes this peer due to frame-queue overflow. */
  overflowClosed?: boolean;
}

interface LiveSession {
  peers: Set<Peer>;
  controller: CollabSessionController<Peer>;
  cleanup?: NodeJS.Timeout;
  /** Scheduled idle-expiry epoch ms while empty; null while peers are connected. */
  expiresAt: number | null;
  /** Cached lightweight metadata so hot message paths do not re-query SQLite. */
  meta?: SessionMetadata;
  /** Cached bounded chat history while the session is live. */
  chat?: CollabChatMessage[];
}

export interface RelayOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  maxSnapshotBytes?: number;
  /** Ceiling on a session's op-level document; `COLLAB_MAX_DOC_BYTES`. */
  maxDocBytes?: number;
  idleTtlMs?: number;
  trustProxy?: boolean;
  /**
   * Number of trusted reverse-proxy hops in front of the relay when
   * `trustProxy` is enabled (defaults to `1`, or `TRUST_PROXY_HOPS`).
   * The client IP is read that many entries from the right of `X-Forwarded-For`.
   */
  trustProxyHops?: number;
  /**
   * HMAC-SHA256 secret shared with this deployment's identity issuer, normally
   * from `COLLAB_IDENTITY_SECRET`. Unset disables identity: `identityToken` is
   * ignored, every joiner is anonymous, and "require a signed-in account"
   * cannot be turned on.
   */
  identitySecret?: string;
  /** Optional override for pre-join socket deadline in milliseconds. */
  preJoinTimeoutMs?: number;
  /** Optional override for pre-join frame byte limit. */
  maxPreJoinFrameBytes?: number;
  /** Optional override for per-peer pending frame byte cap. */
  maxPendingFrameBytes?: number;
  /** Optional override for max concurrent peers per session. */
  maxPeersPerSession?: number;
  /** Optional override for max invite tokens per session. */
  maxInvitesPerSession?: number;
}

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function randomCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
}

function randomToken(): string {
  return randomBytes(24).toString("hex");
}

function sendRaw(peer: Peer, payload: string): void {
  if (peer.socket.readyState === WebSocket.OPEN) peer.socket.send(payload);
}

function sendBinaryRaw(peer: Peer, payload: Uint8Array): void {
  if (peer.socket.readyState === WebSocket.OPEN) peer.socket.send(payload, { binary: true });
}

function send(peer: Peer, message: ServerMessage): void {
  sendRaw(peer, JSON.stringify(message));
}

/** CORS headers for every HTTP response; matches the Worker's `CORS_HEADERS`. */
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization",
  "access-control-max-age": "86400",
} as const;

function json(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json",
    ...CORS_HEADERS,
    ...headers,
  });
  response.end(JSON.stringify(body));
}

function writeControllerResponse(response: ServerResponse, res: CollabHttpResponse): void {
  const headers: Record<string, string> = {};
  if (res.headers) {
    for (const [key, value] of Object.entries(res.headers)) {
      headers[key.toLowerCase()] = value;
    }
  }
  if ("binary" in res) {
    response.writeHead(res.status, {
      "content-type": "application/octet-stream",
      ...headers,
      ...CORS_HEADERS,
    });
    response.end(Buffer.from(res.binary));
    return;
  }
  if ("json" in res) {
    json(response, res.status, res.json, headers);
    return;
  }
  response.writeHead(res.status, { ...CORS_HEADERS, ...headers });
  response.end();
}

export function createRelay(options: RelayOptions = {}): {
  server: Server;
  store: SessionStore;
  close: () => Promise<void>;
} {
  const dbPath = options.dbPath ?? process.env.COLLAB_DB_PATH ?? "./data/collab.sqlite";
  const maxSnapshotBytes =
    options.maxSnapshotBytes ?? positive(process.env.COLLAB_MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_BYTES);
  const maxDocBytes =
    options.maxDocBytes ?? positive(process.env.COLLAB_MAX_DOC_BYTES, MAX_DOC_BYTES);
  const idleTtlMs =
    options.idleTtlMs ?? positive(process.env.COLLAB_IDLE_TTL_MS, DEFAULT_IDLE_TTL_MS);
  const trustProxy =
    options.trustProxy ?? (process.env.TRUST_PROXY === "true" || process.env.TRUST_PROXY === "1");
  const trustProxyHops = Math.max(
    1,
    Math.floor(options.trustProxyHops ?? positive(process.env.TRUST_PROXY_HOPS, 1)),
  );
  const identitySecret = options.identitySecret ?? process.env.COLLAB_IDENTITY_SECRET;
  const identitySupported = isIdentityConfigured(identitySecret);
  const engine = new SessionEngine({
    maxSnapshotBytes,
    preJoinTimeoutMs: options.preJoinTimeoutMs,
    maxPreJoinFrameBytes: options.maxPreJoinFrameBytes,
    maxPendingFrameBytes: options.maxPendingFrameBytes,
    maxPeersPerSession: options.maxPeersPerSession,
    maxInvitesPerSession: options.maxInvitesPerSession,
  });
  const store = new SessionStore(dbPath);
  const sessions = new Map<string, LiveSession>();
  const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
  let lastRateLimitSweep = 0;

  function checkRateLimit(key: string, maxRequests = 10, windowMs = 60_000): boolean {
    const now = Date.now();
    if (now - lastRateLimitSweep > SWEEP_INTERVAL_MS || rateLimitMap.size >= MAX_RATE_LIMIT_KEYS) {
      for (const [k, rec] of rateLimitMap.entries()) {
        if (now > rec.resetAt) rateLimitMap.delete(k);
      }
      while (rateLimitMap.size >= MAX_RATE_LIMIT_KEYS) {
        const oldestKey = rateLimitMap.keys().next().value;
        if (oldestKey === undefined) break;
        rateLimitMap.delete(oldestKey);
      }
      lastRateLimitSweep = now;
    }
    const record = rateLimitMap.get(key);
    if (!record || now > record.resetAt) {
      rateLimitMap.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (record.count >= maxRequests) {
      return false;
    }
    record.count += 1;
    return true;
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: engine.maxPostJoinFrameBytes() });

  const sweep = (): void => store.deleteStaleBefore(Date.now() - idleTtlMs, sessions.keys());
  sweep();
  const sweepTimer = setInterval(sweep, Math.min(idleTtlMs, 15 * 60 * 1000));
  sweepTimer.unref();

  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const session of sessions.values()) {
      for (const peer of session.peers) {
        if (!alive.has(peer.socket)) {
          peer.socket.terminate();
          continue;
        }
        alive.delete(peer.socket);
        peer.socket.ping();
      }
    }
  }, 30_000);
  heartbeat.unref();

  function createStorageAdapter(
    id: string,
    getLiveSession: () => LiveSession | undefined,
  ): CollabSessionStorage {
    return {
      loadMetadata: () => {
        const liveSession = getLiveSession();
        if (liveSession?.meta) {
          return { sessionId: id, ...liveSession.meta };
        }
        const loaded = store.getMetadata(id);
        if (!loaded) return null;
        if (liveSession) liveSession.meta = loaded;
        return { sessionId: id, ...loaded };
      },
      getHostToken: () => getLiveSession()?.meta?.hostToken ?? store.getHostToken(id),
      saveMode: (mode, updatedAt) => {
        store.saveMode(id, mode);
        const meta = getLiveSession()?.meta;
        if (meta) {
          meta.mode = mode;
          meta.updatedAt = updatedAt;
        }
      },
      saveRev: (rev, updatedAt) => {
        store.saveRev(id, rev);
        const meta = getLiveSession()?.meta;
        if (meta) {
          meta.rev = rev;
          meta.updatedAt = updatedAt;
        }
      },
      saveSessionConfig: (requireIdentity, updatedAt) => {
        store.saveSessionConfig(id, requireIdentity);
        const meta = getLiveSession()?.meta;
        if (meta) {
          meta.requireIdentity = requireIdentity;
          meta.updatedAt = updatedAt;
        }
      },
      saveLayerLocks: (lockedLayerIds, updatedAt) => {
        store.saveLayerLocks(id, lockedLayerIds);
        const meta = getLiveSession()?.meta;
        if (meta) {
          meta.lockedLayerIds = lockedLayerIds;
          meta.updatedAt = updatedAt;
        }
      },
      loadChat: () => {
        const liveSession = getLiveSession();
        if (liveSession?.chat) return liveSession.chat;
        const loaded = store.getChat(id);
        if (liveSession) liveSession.chat = loaded;
        return loaded;
      },
      saveChat: (history, _serialized, updatedAt) => {
        store.saveChat(id, history);
        const liveSession = getLiveSession();
        if (liveSession) {
          liveSession.chat = history;
          if (liveSession.meta) liveSession.meta.updatedAt = updatedAt;
        }
      },
      getInvites: () => store.getInvites(id),
      saveInvite: (invite) => store.saveInvite(id, invite),
      claimInvite: (token) => {
        if (!store.atomicClaimInvite(id, token)) return null;
        return store.getInvites(id).find((i) => i.token === token) ?? null;
      },
      revokeInvite: (token) => store.revokeInvite(id, token),
      pruneInactiveInvites: () => store.pruneInactiveInvites(id),
      getDurableOverride: (key) => store.getDurableOverride(id, key),
      saveDurableOverride: (key, canEdit) => store.saveDurableOverride(id, key, canEdit),
      clearDurableOverrides: () => store.clearDurableOverrides(id),
      isBlockedKey: (key) => store.isBlockedKey(id, key),
      blockKey: (key) => store.blockKey(id, key),
      loadSessionLog: () => store.getSessionLog(id),
      appendSessionLog: (entry) => store.appendSessionLog(id, entry),
      clearSessionLog: () => store.clearSessionLog(id),
      docStorage: () => store.docStorage(id),
      hasStoredDoc: () => store.hasDoc(id),
      loadLegacySnapshot: () => store.getLegacySnapshot(id),
      onLegacySnapshotMigrated: () => store.clearSnapshot(id),
      readDocStorageStats: () => store.getDocStorageStats(id),
    };
  }

  function createPeerAdapter(getPeers: () => Set<Peer>): CollabPeerAdapter<Peer> {
    return {
      listPeers: () => getPeers(),
      getParticipant: (peer) => peer.participant ?? null,
      setParticipant: (peer, participant) => {
        peer.participant = participant;
      },
      isConnected: (peer) =>
        getPeers().has(peer) && !peer.overflowClosed && peer.socket.readyState === WebSocket.OPEN,
      sendText: (peer, payload) => sendRaw(peer, payload),
      sendBinary: (peer, payload) => sendBinaryRaw(peer, payload),
      close: (peer, code, reason) => peer.socket.close(code, reason),
      countPeersForJoinCapacity: (peer) => {
        const peers = getPeers();
        return peers.has(peer) ? peers.size - 1 : peers.size;
      },
      onPeerJoined: (peer) => {
        if (peer.joinTimer) {
          clearTimeout(peer.joinTimer);
          peer.joinTimer = undefined;
        }
      },
    };
  }

  function createController(
    id: string,
    getLiveSession: () => LiveSession | undefined,
  ): CollabSessionController<Peer> {
    const emptyPeers = new Set<Peer>();
    return new CollabSessionController<Peer>({
      engine,
      storage: createStorageAdapter(id, getLiveSession),
      peers: createPeerAdapter(() => getLiveSession()?.peers ?? emptyPeers),
      maxDocBytes,
      identitySecret,
      generateId: () => randomUUID(),
    });
  }

  function live(id: string, meta?: SessionMetadata): LiveSession {
    let session = sessions.get(id);
    if (!session) {
      const created: LiveSession = {
        peers: new Set(),
        controller: undefined as unknown as CollabSessionController<Peer>,
        expiresAt: null,
        ...(meta ? { meta } : {}),
      };
      created.controller = createController(id, () => created);
      sessions.set(id, created);
      session = created;
    } else if (meta && !session.meta) {
      session.meta = meta;
    }
    if (session.cleanup) {
      clearTimeout(session.cleanup);
      session.cleanup = undefined;
    }
    session.expiresAt = null;
    return session;
  }

  function closePeer(id: string, session: LiveSession, peer: Peer): void {
    if (peer.joinTimer) {
      clearTimeout(peer.joinTimer);
      peer.joinTimer = undefined;
    }
    if (!session.peers.delete(peer)) return;
    void session.controller.handlePeerDisconnect(peer).catch(() => {});
    if (session.peers.size === 0) {
      session.controller.reset(true);
      session.meta = undefined;
      session.chat = undefined;
      session.expiresAt = Date.now() + idleTtlMs;
      session.cleanup = setTimeout(() => {
        if (session.peers.size !== 0) return;
        sessions.delete(id);
        store.delete(id);
      }, idleTtlMs);
      session.cleanup.unref();
    }
  }

  function parseRequestUrl(rawUrl: string | undefined): URL | null {
    try {
      return new URL(rawUrl ?? "/", "http://localhost");
    } catch {
      return null;
    }
  }

  const server = createServer((request, response) => {
    const url = parseRequestUrl(request.url);
    if (!url) return json(response, 400, { error: "Bad request URL" });
    if (request.method === "OPTIONS") {
      response.writeHead(204, CORS_HEADERS);
      response.end();
      return;
    }
    if ((url.pathname === "/" || url.pathname === "/health") && request.method === "GET")
      return json(response, 200, { ok: true, service: "geolibre-collab", identitySupported });

    if (url.pathname === "/sessions" && request.method === "POST") {
      const origin = request.headers["origin"] ?? request.headers["referer"];
      if (!isAllowedOrigin(origin, process.env.ALLOWED_ORIGINS)) {
        return json(response, 403, { error: "Forbidden origin" });
      }

      const rawXff = trustProxy
        ? (request.headers["x-forwarded-for"] as string | undefined)
        : undefined;
      // Read the entry `trustProxyHops` from the right: the one appended by the
      // nearest trusted proxy. When fewer entries are present, fall back to the
      // socket address rather than trusting a leftmost, client-spoofable value.
      const xffParts = rawXff
        ?.split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const clientIp =
        (xffParts && xffParts.length >= trustProxyHops
          ? xffParts[xffParts.length - trustProxyHops]
          : undefined) ||
        request.socket.remoteAddress ||
        "unknown";
      if (!checkRateLimit(clientIp, 10, 60_000)) {
        return json(response, 429, { error: "Too many session creation requests" });
      }

      // Refuse on the declared length before any handler is registered, so an
      // oversized upload cannot hold the connection open while it trickles in.
      // The byte counter below still runs, for clients that omit or understate
      // the header.
      const declaredLength = Number(request.headers["content-length"]);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_SESSION_BODY_BYTES) {
        request.pause();
        response.on("finish", () => request.destroy());
        return json(response, 413, { error: "Request body too large." });
      }
      let raw = "";
      let rawBytes = 0;
      let aborted = false;
      request.setEncoding("utf8");
      // An unhandled "error" on the request stream (a client aborting mid-upload)
      // throws and would terminate the process.
      request.on("error", () => {
        aborted = true;
      });
      request.on("data", (chunk) => {
        if (aborted) return;
        // Counted in UTF-8 bytes *including* this chunk, and checked before the
        // append: testing the running length first would accept one final chunk
        // of any size once the total was still under the cap.
        rawBytes += Buffer.byteLength(chunk);
        if (rawBytes <= MAX_SESSION_BODY_BYTES) {
          raw += chunk;
          return;
        }
        // Stopping at the cap but continuing to read let a client stream
        // unbounded data at us; destroy the request instead.
        aborted = true;
        // Pause rather than destroy immediately: destroying the request tears
        // down the socket before the 413 can flush, and the client sees a
        // connection reset instead of the status. Stop reading, answer, then
        // drop the connection once the response is on the wire.
        request.pause();
        response.on("finish", () => request.destroy());
        json(response, 413, { error: "Request body too large." });
      });
      request.on("end", () => {
        if (aborted) return;
        let requested: unknown = {};
        try {
          requested = raw ? JSON.parse(raw) : {};
        } catch {
          // Match the Worker: malformed/empty input uses defaults.
        }
        const reqObj = requested as { mode?: CollaborationMode; requireIdentity?: boolean } | null;
        const mode = normalizeMode(reqObj?.mode);
        const requireIdentity = reqObj?.requireIdentity === true;
        // Fail the create rather than silently downgrading: a host who asked
        // for a sign-in gate should hear that this relay has no issuer, not
        // discover it by watching anonymous guests walk in.
        if (requireIdentity && !identitySupported) {
          return json(response, 400, {
            error: "This relay has no sign-in provider configured.",
          });
        }
        for (let attempt = 0; attempt < 5; attempt++) {
          const sessionId = randomCode();
          const hostToken = randomToken();
          if (store.create(sessionId, hostToken, mode, requireIdentity))
            return json(response, 200, { sessionId, hostToken, mode, requireIdentity });
        }
        return json(response, 503, {
          error: "Could not allocate a session code. Please try again.",
        });
      });
      return;
    }

    const logMatch = url.pathname.match(/^\/sessions\/([^/]+)\/log$/);
    if (logMatch && (request.method === "GET" || request.method === "DELETE")) {
      const sessionId = logMatch[1];
      const liveSession = sessions.get(sessionId);
      const controller =
        liveSession?.controller ?? createController(sessionId, () => sessions.get(sessionId));
      const action =
        request.method === "DELETE"
          ? controller.handleDeleteLog(request.headers.authorization)
          : controller.handleGetLog(request.headers.authorization);
      void action.then(
        (res) => writeControllerResponse(response, res),
        () => {
          if (!response.headersSent)
            json(response, 500, { error: "Could not access session log." });
        },
      );
      return;
    }

    const snapshotMatch = url.pathname.match(/^\/sessions\/([^/]+)\/snapshot$/);
    if (snapshotMatch && request.method === "GET") {
      const sessionId = snapshotMatch[1];
      const liveSession = sessions.get(sessionId);
      const controller =
        liveSession?.controller ?? createController(sessionId, () => sessions.get(sessionId));
      const shouldCompact =
        url.searchParams.get("checkpoint") === "1" || url.searchParams.get("compact") === "1";
      const wantsBinary =
        url.searchParams.get("format") === "binary" ||
        (request.headers.accept ?? "").includes("application/octet-stream");
      void controller
        .handleGetSnapshot(request.headers.authorization, {
          wantsBinary,
          shouldCompact,
          fallbackSessionId: sessionId,
          ephemeral: !liveSession?.controller.hasLiveDoc,
        })
        .then(
          (res) => writeControllerResponse(response, res),
          () => {
            if (!response.headersSent) {
              json(response, 500, { error: "Could not read or compact session snapshot." });
            }
          },
        );
      return;
    }

    const statsMatch = url.pathname.match(/^\/sessions\/([^/]+)\/stats$/);
    if (statsMatch && request.method === "GET") {
      const sessionId = statsMatch[1];
      const liveSession = sessions.get(sessionId);
      const controller =
        liveSession?.controller ?? createController(sessionId, () => sessions.get(sessionId));
      void controller
        .handleGetStats(request.headers.authorization, {
          fallbackSessionId: sessionId,
          expiresAt: null,
          resolveExpiresAt: (meta) =>
            liveSession && liveSession.peers.size > 0
              ? null
              : (liveSession?.expiresAt ?? (meta.updatedAt ?? Date.now()) + idleTtlMs),
        })
        .then(
          (res) => writeControllerResponse(response, res),
          () => {
            if (!response.headersSent) {
              json(response, 500, { error: "Could not read session stats." });
            }
          },
        );
      return;
    }

    json(response, 404, { error: "Not found" });
  });

  server.on("upgrade", (request: IncomingMessage, socket, head) => {
    // A raw net.Socket with no "error" listener throws on the next TCP error,
    // which is an uncaught exception that stops the relay. This is the pre-auth
    // path, so it takes whatever port scanners and stray health checks send,
    // and the reject branch below writes to the socket and destroys it.
    socket.on("error", () => socket.destroy());
    const url = parseRequestUrl(request.url);
    if (!url) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const match = url.pathname.match(/^\/sessions\/([^/]+)\/ws$/);
    const id = match?.[1];
    const cachedMeta = id ? sessions.get(id)?.meta : undefined;
    const meta = id ? (cachedMeta ?? store.getMetadata(id)) : null;
    if (request.method !== "GET" || !id || !meta) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const existingSession = sessions.get(id);
    if (existingSession && !engine.checkPeerCapacity(existingSession.peers.size).ok) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (websocket: WebSocket) => {
      const session = live(id, meta);
      if (!engine.checkPeerCapacity(session.peers.size).ok) {
        websocket.close(1013, "Session is full");
        return;
      }
      const peer: Peer = { socket: websocket, pendingFrames: 0, pendingBytes: 0 };
      peer.joinTimer = setTimeout(() => {
        if (peer.participant) return;
        send(peer, {
          type: "error",
          code: "bad-message",
          message: "Join timed out.",
        });
        peer.socket.close(4008, "Join timeout");
      }, engine.preJoinTimeoutMs);
      peer.joinTimer.unref();
      session.peers.add(peer);
      alive.add(websocket);
      websocket.on("pong", () => alive.add(websocket));
      websocket.on("message", (raw: WebSocket.RawData, isBinary: boolean) => {
        const frameBytes = rawDataByteLength(raw);
        // Capture joined state at receive time so a client cannot bypass the
        // pre-join byte cap by pipelining an oversized frame behind `join`
        // before `join` resolves.
        const joinedAtReceive = peer.participant !== undefined;
        const sizeCheck = engine.checkFrameSize(frameBytes, joinedAtReceive);
        if (!sizeCheck.ok) {
          send(peer, sizeCheck.error);
          return;
        }
        if (
          !engine.canAcceptPendingFrame(
            peer.pendingFrames,
            peer.pendingBytes,
            frameBytes,
            MAX_PENDING_FRAMES,
          )
        ) {
          peer.overflowClosed = true;
          send(peer, {
            type: "error",
            code: "bad-message",
            message: "Too many queued messages; reconnecting.",
          });
          peer.socket.close(1008, "Too many queued messages");
          return;
        }
        peer.pendingFrames += 1;
        peer.pendingBytes += frameBytes;
        // Defence in depth: a throw (or rejection) here would otherwise be an
        // uncaught exception that stops the whole relay. No single session's
        // frame should be able to do that to the others.
        peer.queue = (peer.queue ?? Promise.resolve())
          .then(() => {
            if (peer.overflowClosed || !session.peers.has(peer)) return;
            if (isBinary) {
              return session.controller.handleBinaryMessage(
                peer,
                rawDataToUint8Array(raw),
                joinedAtReceive,
              );
            }
            return session.controller.handleTextMessage(
              peer,
              raw.toString(),
              frameBytes,
              joinedAtReceive,
            );
          })
          .catch(() => {
            send(peer, {
              type: "error",
              code: "bad-message",
              message: "Could not handle message.",
            });
          })
          .finally(() => {
            peer.pendingFrames = Math.max(0, peer.pendingFrames - 1);
            peer.pendingBytes = Math.max(0, peer.pendingBytes - frameBytes);
          });
      });
      websocket.on("close", () => closePeer(id, session, peer));
      websocket.on("error", () => closePeer(id, session, peer));
    });
  });

  return {
    server,
    store,
    close: async () => {
      clearInterval(sweepTimer);
      clearInterval(heartbeat);
      const open: WebSocket[] = [];
      for (const session of sessions.values()) {
        if (session.cleanup) clearTimeout(session.cleanup);
        for (const peer of session.peers) {
          if (peer.joinTimer) {
            clearTimeout(peer.joinTimer);
            peer.joinTimer = undefined;
          }
          peer.socket.close(1001, "Server shutting down");
          open.push(peer.socket);
        }
      }
      // close() only *starts* the closing handshake. server.close() waits for
      // every connection to end, so a client that never answers would hang
      // shutdown indefinitely.
      const grace = setTimeout(() => {
        for (const socket of open) socket.terminate();
      }, 1000);
      grace.unref();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      clearTimeout(grace);
      wss.close();
      store.close();
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const relay = createRelay();
  const port = positive(process.env.PORT, 8787);
  relay.server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
    console.log(`GeoLibre collaboration relay listening on port ${port}`);
  });
  // Without these, `docker stop` (and a Kubernetes pod eviction) terminates the
  // process on the default SIGTERM action, so relay.close() never runs: peers
  // get a raw socket drop instead of a 1001 close, and the SQLite handle is not
  // closed cleanly.
  let closing = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      relay.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
}
