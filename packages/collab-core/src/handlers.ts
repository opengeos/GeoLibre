import { CRDT_BINARY_FEATURE, CRDT_FEATURE } from "./protocol";
import type {
  ClientMessage,
  CollabChatMessage,
  CollabInvite,
  CollaborationMode,
  CollaborationRole,
  CommentMutationAction,
  ErrorMessage,
  ParticipantIdentity,
  SessionLogEntry,
} from "./protocol";
import {
  isBoundedId,
  MAX_COMMENTS_PER_SESSION,
  MAX_REPLIES_PER_COMMENT,
  MIN_COMMENT_INTERVAL_MS,
  validateComment,
  validateReply,
} from "./comment-validate";
import { timingSafeEqual, verifyIdentityToken } from "./identity";
import {
  CHAT_HISTORY_LIMIT,
  MAX_CHAT_STORAGE_BYTES,
  MAX_CHAT_TEXT_LENGTH,
  MAX_SESSION_LOG_STORAGE_BYTES,
  MIN_CHAT_INTERVAL_MS,
  SESSION_LOG_LIMIT,
  getParticipantKey,
  normalizeMode,
  participantCanEdit,
  sanitizeColor,
  sanitizeCursor,
  sanitizeDisplayName,
  type SessionParticipant,
} from "./session";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://geolibre.app",
  "https://web.geolibre.app",
  "https://viewer.geolibre.app",
  "https://studio.geolibre.app",
  "https://collab.geolibre.app",
  "http://localhost",
  "http://127.0.0.1",
  "tauri://localhost",
] as const;

// The package's tsconfig narrows `lib` to ES2022 on purpose (see index.ts) so
// this code cannot reach for a browser-only global by accident. `URL` and
// `TextEncoder` are present in both Cloudflare Workers and Node 22, so declare
// only the exact minimal surface used here (matching identity.ts).
interface UrlLike {
  readonly hostname: string;
  readonly origin: string;
  readonly port: string;
  readonly protocol: string;
}

declare const URL: new (input: string) => UrlLike;
declare const TextEncoder: new () => { encode(input: string): Uint8Array };

const UTF8_ENCODER = new TextEncoder();
function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

/**
 * Shared Origin/Referer allowlist check for `POST /sessions` across both the
 * Cloudflare Worker and Node collaboration relays.
 */
export function isAllowedOrigin(
  originHeader: string | null | undefined,
  envAllowed?: string,
): boolean {
  if (!originHeader) return true;

  const allowedList: readonly string[] = envAllowed
    ? envAllowed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS;

  try {
    const originUrl = new URL(originHeader);
    const host = originUrl.hostname;
    if (!envAllowed) {
      if (host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost")) {
        return true;
      }
      const previewSuffix = ".geolibre-preview.pages.dev";
      const previewLabel = host.endsWith(previewSuffix) ? host.slice(0, -previewSuffix.length) : "";
      if (
        originUrl.protocol === "https:" &&
        !originUrl.port &&
        previewLabel &&
        !previewLabel.includes(".")
      ) {
        return true;
      }
    }
    return allowedList.some((allowed) => {
      if (allowed === "*") return true;
      try {
        const allowedUrl = new URL(allowed);
        // Never compare opaque origins by their serialized `"null"` string
        // (which would let any custom scheme match `tauri://localhost`).
        if (originUrl.origin !== "null" && allowedUrl.origin !== "null") {
          return originUrl.origin === allowedUrl.origin;
        }
        return (
          originUrl.protocol === allowedUrl.protocol &&
          originUrl.hostname !== "" &&
          originUrl.hostname === allowedUrl.hostname &&
          originUrl.port === allowedUrl.port
        );
      } catch {
        return originHeader === allowed || (host !== "" && host === allowed);
      }
    });
  } catch {
    return false;
  }
}

export interface ResolveJoinOptions {
  message: Extract<ClientMessage, { type: "join" }>;
  storedHostToken: string | null | undefined;
  requireIdentity: boolean;
  identitySecret: string | undefined;
  generateClientId: () => string;
  getInvites: () => CollabInvite[];
  isBlockedKey: (key: string) => boolean;
  /**
   * Re-validate and atomically claim the matched invite token after the async
   * identity verification step, returning the claimed invite or `null` if it
   * was consumed or revoked in the meantime.
   */
  claimInvite: (token: string) => CollabInvite | null;
  getDurableOverride: (key: string) => boolean | undefined;
  /**
   * Optional liveness check invoked right after `await verifyIdentityToken`
   * so transports that deliver frames over an open socket can abort cleanly if
   * the connection closed while verifying.
   */
  isStillConnected?: () => boolean;
}

export type ResolveJoinResult =
  | { status: "aborted" }
  | { status: "error"; code: "identity-required" | "forbidden"; message: string }
  | {
      status: "ok";
      participant: SessionParticipant;
      identity: ParticipantIdentity | null;
      role: CollaborationRole;
    };

/**
 * Shared `join` state transition for both collaboration relays: resolves host
 * vs guest role, verifies identity tokens, enforces `requireIdentity` and
 * moderation blocks, closes the post-await invite claim TOCTOU window, and
 * derives the participant's durable edit override.
 */
export async function resolveJoin(options: ResolveJoinOptions): Promise<ResolveJoinResult> {
  const { message, storedHostToken, requireIdentity, identitySecret } = options;

  const role: CollaborationRole =
    message.hostToken && storedHostToken && timingSafeEqual(message.hostToken, storedHostToken)
      ? "host"
      : "guest";

  let inviteToken: string | undefined;
  let matchedInvite: CollabInvite | undefined;
  if (role === "guest" && message.inviteToken && typeof message.inviteToken === "string") {
    const invites = options.getInvites();
    const inv = invites.find((i) => i.token === message.inviteToken && !i.revoked);
    if (inv && (!inv.maxUses || inv.useCount < inv.maxUses)) {
      inviteToken = inv.token;
      matchedInvite = inv;
    }
  }

  // Signature-checked against the configured issuer secret, so `identity` is
  // only ever non-null for a credential this deployment actually minted.
  const identity: ParticipantIdentity | null = await verifyIdentityToken(
    message.identityToken,
    identitySecret,
  );
  if (options.isStillConnected && !options.isStillConnected()) {
    return { status: "aborted" };
  }

  if (requireIdentity && !identity && role !== "host") {
    return {
      status: "error",
      code: "identity-required",
      message: "Sign-in required to join this session.",
    };
  }

  const socketClientId = options.generateClientId();
  const initialInviteShared = matchedInvite ? matchedInvite.maxUses !== 1 : undefined;
  const displayName = identity ? identity.username : sanitizeDisplayName(message.displayName);
  const color = sanitizeColor(message.color);
  const joiningParticipant: SessionParticipant = {
    clientId: socketClientId,
    displayName,
    color,
    role,
    identity,
    inviteToken,
    ...(initialInviteShared ? { inviteShared: true } : {}),
  };
  const participantKey = getParticipantKey(joiningParticipant);

  if (options.isBlockedKey(participantKey)) {
    return {
      status: "error",
      code: "forbidden",
      message: "You have been blocked from this session by the host.",
    };
  }

  if (matchedInvite) {
    // Re-validate and claim the invite AFTER `await verifyIdentityToken` to
    // close the TOCTOU window between concurrent joins on limited-use invites.
    const claimed = options.claimInvite(matchedInvite.token);
    if (!claimed) {
      matchedInvite = undefined;
      inviteToken = undefined;
    } else {
      matchedInvite = claimed;
    }
  }

  // Resolve durable override and initial edit rights AFTER claiming the invite,
  // using the participant's final post-claim key, so a claim loser never
  // inherits an invite-keyed override.
  const finalInviteShared = matchedInvite ? matchedInvite.maxUses !== 1 : undefined;
  const finalParticipantKey = getParticipantKey({
    ...joiningParticipant,
    inviteToken,
    inviteShared: finalInviteShared,
  });
  const durableOverride = options.getDurableOverride(finalParticipantKey);
  let initialOverride: boolean | undefined;
  if (durableOverride !== undefined) {
    initialOverride = durableOverride;
  } else if (matchedInvite) {
    initialOverride = matchedInvite.role === "co-edit";
  }

  const features = Array.isArray(message.features) ? message.features : [];
  const wantsCrdt = features.includes(CRDT_FEATURE);
  // Binary framing is an opt-in transport on top of `crdt-v1`.
  const wantsBinary = wantsCrdt && features.includes(CRDT_BINARY_FEATURE);
  const participant: SessionParticipant = {
    clientId: socketClientId,
    displayName,
    color,
    role,
    ...(initialOverride !== undefined ? { editOverride: initialOverride } : {}),
    identity,
    inviteToken,
    ...(finalInviteShared ? { inviteShared: true } : {}),
    ...(wantsCrdt ? { crdt: true } : {}),
    ...(wantsBinary ? { crdtBinary: true } : {}),
  };

  return { status: "ok", participant, identity, role };
}

export interface PrepareChatOptions {
  participant: SessionParticipant;
  message: Extract<ClientMessage, { type: "chat" }>;
  now: number;
  generateId: () => string;
}

export interface PreparedChatMessage {
  chatMessage: CollabChatMessage;
  nextLastChatTs: number;
}

/**
 * Shared `chat` validation, per-participant rate limiting, and message
 * construction. Returns `null` when the message is empty or rate-limited.
 */
export function prepareChatMessage(options: PrepareChatOptions): PreparedChatMessage | null {
  const { participant, message, now, generateId } = options;
  const text =
    typeof message.text === "string" ? message.text.trim().slice(0, MAX_CHAT_TEXT_LENGTH) : "";
  if (!text) return null;
  if (participant.lastChatTs !== undefined && now - participant.lastChatTs < MIN_CHAT_INTERVAL_MS) {
    return null;
  }
  const chatMessage: CollabChatMessage = {
    id: generateId(),
    clientId: participant.clientId,
    displayName: participant.displayName,
    color: participant.color,
    text,
    coordinate: sanitizeCursor(message.coordinate),
    ts: now,
  };
  return { chatMessage, nextLastChatTs: now };
}

/**
 * Append a chat message to history and trim to both entry count and UTF-8
 * serialized byte budget in O(n) time.
 */
export function appendBoundedChatHistory(
  history: readonly CollabChatMessage[],
  chatMessage: CollabChatMessage,
  maxEntries = CHAT_HISTORY_LIMIT,
  maxBytes = MAX_CHAT_STORAGE_BYTES,
): { history: CollabChatMessage[]; serialized: string } {
  const trimmed = [...history, chatMessage].slice(-maxEntries);
  let start = 0;
  let byteLen = utf8ByteLength(JSON.stringify(trimmed));
  while (trimmed.length - start > 1 && byteLen > maxBytes) {
    byteLen -= utf8ByteLength(JSON.stringify(trimmed[start])) + 1;
    start += 1;
  }
  const bounded = start > 0 ? trimmed.slice(start) : trimmed;
  return { history: bounded, serialized: JSON.stringify(bounded) };
}

/**
 * Parse a persisted host-only session log defensively: accepts either a JSON
 * string or an already-parsed array, returning an empty list when absent or
 * corrupt.
 */
export function parseStoredSessionLog(raw: unknown): SessionLogEntry[] {
  if (Array.isArray(raw)) return raw as SessionLogEntry[];
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SessionLogEntry[]) : [];
  } catch {
    return [];
  }
}

/**
 * Append a session log entry and trim to both entry count and UTF-8 serialized
 * byte budget in O(n) time (single index pass + at most one final slice).
 * A single entry larger than `maxBytes` is still kept alone so the log is never
 * emptied by one large entry.
 */
export function appendBoundedSessionLog(
  log: readonly SessionLogEntry[],
  entry: SessionLogEntry,
  maxEntries = SESSION_LOG_LIMIT,
  maxBytes = MAX_SESSION_LOG_STORAGE_BYTES,
): { log: SessionLogEntry[]; serialized: string } {
  const limit = Math.max(1, maxEntries);
  const trimmed = [...log, entry].slice(-limit);
  let start = 0;
  let byteLen = utf8ByteLength(JSON.stringify(trimmed));
  while (trimmed.length - start > 1 && byteLen > maxBytes) {
    byteLen -= utf8ByteLength(JSON.stringify(trimmed[start])) + 1;
    start += 1;
  }
  const bounded = start > 0 ? trimmed.slice(start) : trimmed;
  return { log: bounded, serialized: JSON.stringify(bounded) };
}

export type SanitizedCommentMutationResult =
  | { ok: true; action: CommentMutationAction }
  | { ok: false; message: string };

/**
 * Validate and sanitize the untrusted `action` payload of a `comment-mutation`
 * frame. Runs before permission and rate-limit checks so malformed frames
 * consistently return `bad-message` on both relays without consuming the
 * per-socket rate limit window.
 */
export function sanitizeCommentMutationAction(action: unknown): SanitizedCommentMutationResult {
  if (!action || typeof action !== "object") {
    return { ok: false, message: "Missing or invalid comment-mutation action." };
  }
  const candidate = action as Record<string, unknown>;
  if (candidate.type === "add") {
    const validated = validateComment(candidate.comment);
    if (!validated) return { ok: false, message: "Invalid comment payload." };
    return { ok: true, action: { type: "add", comment: validated } };
  }
  if (candidate.type === "reply") {
    if (!isBoundedId(candidate.commentId)) {
      return { ok: false, message: "Invalid reply target." };
    }
    const validated = validateReply(candidate.reply);
    if (!validated) return { ok: false, message: "Invalid reply payload." };
    return {
      ok: true,
      action: { type: "reply", commentId: candidate.commentId, reply: validated },
    };
  }
  if (candidate.type === "toggle-resolve") {
    if (!isBoundedId(candidate.commentId)) {
      return { ok: false, message: "Invalid toggle-resolve target." };
    }
    return {
      ok: true,
      action: {
        type: "toggle-resolve",
        commentId: candidate.commentId,
        ...(candidate.resolved !== undefined ? { resolved: candidate.resolved === true } : {}),
      },
    };
  }
  if (candidate.type === "delete") {
    if (!isBoundedId(candidate.commentId)) {
      return { ok: false, message: "Invalid delete target." };
    }
    return { ok: true, action: { type: "delete", commentId: candidate.commentId } };
  }
  return { ok: false, message: "Unsupported comment-mutation action type." };
}

export interface ApplyCommentMutationOptions {
  participant: Pick<SessionParticipant, "role" | "editOverride" | "lastCommentTs">;
  mode: CollaborationMode;
  message: Extract<ClientMessage, { type: "comment-mutation" }>;
  storedComments: unknown;
  currentDocBytes: number;
  maxDocBytes: number;
  now: number;
}

export type CommentMutationResult =
  | { status: "rate-limited" }
  | {
      status: "error";
      code: "bad-message" | "forbidden";
      message: string;
      /** Set when the error occurred after passing the per-socket rate limit check. */
      nextLastCommentTs?: number;
    }
  | {
      status: "ok";
      sanitizedAction: CommentMutationAction;
      sanitizedMessage: Extract<ClientMessage, { type: "comment-mutation" }>;
      updatedComments: Record<string, unknown>[];
      nextLastCommentTs: number;
    };

/**
 * Shared `comment-mutation` state transition used by both relays: validates
 * shape before permissions, enforces edit rights and per-socket rate limits,
 * tolerates corrupt non-object entries in the stored list, enforces session
 * comment/reply caps and document byte ceiling, and returns the updated list.
 */
export function applyCommentMutation(options: ApplyCommentMutationOptions): CommentMutationResult {
  const { participant, mode, message, storedComments, currentDocBytes, maxDocBytes, now } = options;

  const sanitizedResult = sanitizeCommentMutationAction(message.action);
  if (!sanitizedResult.ok) {
    return { status: "error", code: "bad-message", message: sanitizedResult.message };
  }
  const sanitizedAction = sanitizedResult.action;

  if (!participantCanEdit(participant, mode)) {
    return {
      status: "error",
      code: "forbidden",
      message: "You are in view-only mode and cannot comment.",
    };
  }

  if (
    participant.lastCommentTs !== undefined &&
    now - participant.lastCommentTs < MIN_COMMENT_INTERVAL_MS
  ) {
    return { status: "rate-limited" };
  }

  const comments = (Array.isArray(storedComments) ? storedComments : []).filter(
    (entry): entry is Record<string, unknown> => !!entry && typeof entry === "object",
  );
  let updatedComments = comments;

  if (sanitizedAction.type === "add") {
    const newComment = sanitizedAction.comment as Record<string, unknown>;
    const exists = comments.some((c) => c.id === newComment.id);
    if (!exists && comments.length >= MAX_COMMENTS_PER_SESSION) {
      return {
        status: "error",
        code: "bad-message",
        message: "Comment limit reached for this session.",
        nextLastCommentTs: now,
      };
    }
    updatedComments = exists ? comments : [...comments, newComment];
  } else if (sanitizedAction.type === "reply") {
    const replyObj = sanitizedAction.reply as Record<string, unknown>;
    const target = comments.find((c) => c.id === sanitizedAction.commentId);
    if (!target) {
      return {
        status: "error",
        code: "bad-message",
        message: "Invalid reply target.",
        nextLastCommentTs: now,
      };
    }
    const targetReplies = (Array.isArray(target.replies) ? target.replies : []).filter(
      (entry): entry is Record<string, unknown> => !!entry && typeof entry === "object",
    );
    if (targetReplies.length >= MAX_REPLIES_PER_COMMENT) {
      return {
        status: "error",
        code: "bad-message",
        message: "Reply limit reached for this comment.",
        nextLastCommentTs: now,
      };
    }
    updatedComments = comments.map((c) => {
      if (c.id !== sanitizedAction.commentId) return c;
      if (targetReplies.some((r) => r.id === replyObj.id)) return c;
      return { ...c, replies: [...targetReplies, replyObj] };
    });
  } else if (sanitizedAction.type === "toggle-resolve") {
    updatedComments = comments.map((c) =>
      c.id === sanitizedAction.commentId
        ? {
            ...c,
            resolved:
              sanitizedAction.resolved !== undefined ? sanitizedAction.resolved : !c.resolved,
          }
        : c,
    );
  } else {
    updatedComments = comments.filter((c) => c.id !== sanitizedAction.commentId);
  }

  const grows = sanitizedAction.type === "add" || sanitizedAction.type === "reply";
  const added = grows
    ? utf8ByteLength(JSON.stringify(updatedComments)) - utf8ByteLength(JSON.stringify(comments))
    : 0;
  if (grows && currentDocBytes + added > maxDocBytes) {
    return {
      status: "error",
      code: "bad-message",
      message: "Project is too large to store this comment.",
      nextLastCommentTs: now,
    };
  }

  return {
    status: "ok",
    sanitizedAction,
    sanitizedMessage: { type: "comment-mutation", action: sanitizedAction },
    updatedComments,
    nextLastCommentTs: now,
  };
}

// Pure relay framing and auth helpers

/** Parse a raw text WebSocket frame into a client message object. */
export function parseClientFrame(
  raw: string,
): { ok: true; message: ClientMessage } | { ok: false; error: ErrorMessage } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return { ok: true, message: parsed as ClientMessage };
  } catch {
    return {
      ok: false,
      error: { type: "error", code: "bad-message", message: "Malformed JSON." },
    };
  }
}

/** Shared `too-large` error frame sent by both relays. */
export function tooLargeErrorMessage(): ErrorMessage {
  return {
    type: "error",
    code: "too-large",
    message: "Project is too large to sync live. Share it via URL instead.",
  };
}

/** Map a rejected or reverted `RelayDoc.receive` result to its wire error frame. */
export function formatDocUpdateError(
  result:
    | { status: "error"; code: "forbidden" | "too-large" | "resync"; message: string }
    | { status: "reverted"; layerName: string },
  participant: Pick<SessionParticipant, "editOverride">,
): ErrorMessage {
  if (result.status === "reverted") {
    return {
      type: "error",
      code: "layer-locked",
      message: `Layer "${result.layerName}" is locked by the host and cannot be modified.`,
    };
  }
  const message =
    result.code === "forbidden" && participant.editOverride === false
      ? "The host has set you to view-only."
      : result.message;
  return { type: "error", code: result.code, message };
}

/** Build a sanitized `CollabInvite` from a host's `mint-invite` frame. */
export function createCollabInvite(
  message: Extract<ClientMessage, { type: "mint-invite" }>,
  now: number,
  generateToken: () => string,
): CollabInvite {
  const role: CollaborationMode = normalizeMode(message.role);
  const maxUses =
    Number.isSafeInteger(message.maxUses) && (message.maxUses as number) > 0
      ? (message.maxUses as number)
      : undefined;
  return {
    token: generateToken(),
    role,
    createdAt: now,
    ...(maxUses !== undefined ? { maxUses } : {}),
    useCount: 0,
    revoked: false,
  };
}

/** Filter an untrusted `lockedLayerIds` field to a clean string list. */
export function normalizeLockedLayerIds(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item: unknown): item is string => typeof item === "string")
    : [];
}

const BEARER_SCHEME_RE = /^bearer\s+(.+)$/i;

/** Read the trimmed bearer token from an `Authorization` header (RFC 9110 case-insensitive scheme), or `""`. */
export function extractBearerToken(header: string | null | undefined): string {
  if (!header) return "";
  const match = header.trim().match(BEARER_SCHEME_RE);
  return match ? match[1].trim() : "";
}

/**
 * Authorize a host-only HTTP endpoint using `Authorization: Bearer <hostToken>`.
 * Returns `401` when no bearer token is supplied (without revealing whether the
 * session exists) and `403` when a token is supplied but does not match a
 * non-empty stored host token.
 */
export function authorizeHostBearer(
  storedHostToken: string | null | undefined,
  authorizationHeader: string | null | undefined,
): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  const clientToken = extractBearerToken(authorizationHeader);
  if (!clientToken) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  if (!storedHostToken || !timingSafeEqual(storedHostToken, clientToken)) {
    return { ok: false, status: 403, error: "Forbidden" };
  }
  return { ok: true };
}

// Session telemetry and snapshot response shapes

export interface SessionCheckpointStats {
  createdAt: number;
  rev?: number;
  baseBytes: number;
  ySnapshotBytes: number;
}

export interface SessionDocumentStats {
  baseBytes: number;
  logBytes: number;
  logEntries: number;
  totalBytes: number;
  compactionCount: number;
  hasDocument: boolean;
  checkpoint: SessionCheckpointStats | null;
}

export interface SessionPeerStats {
  active: number;
  hosts: number;
  guests: number;
  editors: number;
  viewers: number;
  crdt: number;
  snapshot: number;
}

export interface SessionStats {
  sessionId: string;
  mode: CollaborationMode;
  requireIdentity: boolean;
  rev: number;
  peers: SessionPeerStats;
  document: SessionDocumentStats;
  lockedLayerCount: number;
  chatCount: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

export interface BuildSessionStatsOptions {
  sessionId: string;
  mode: CollaborationMode;
  requireIdentity: boolean;
  rev: number;
  participants: readonly Pick<SessionParticipant, "role" | "editOverride" | "crdt">[];
  document: SessionDocumentStats;
  lockedLayerCount: number;
  chatCount: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

/**
 * Build the secret-free telemetry payload returned by `GET /sessions/:id/stats`
 * across both the Cloudflare Worker and Node collaboration relays.
 */
export function buildSessionStats(options: BuildSessionStatsOptions): SessionStats {
  let hosts = 0;
  let guests = 0;
  let editors = 0;
  let viewers = 0;
  let crdt = 0;
  let snapshot = 0;
  for (const participant of options.participants) {
    if (participant.role === "host") hosts += 1;
    else guests += 1;
    if (participantCanEdit(participant, options.mode)) editors += 1;
    else viewers += 1;
    if (participant.crdt) crdt += 1;
    else snapshot += 1;
  }
  return {
    sessionId: options.sessionId,
    mode: options.mode,
    requireIdentity: options.requireIdentity,
    rev: options.rev,
    peers: {
      active: options.participants.length,
      hosts,
      guests,
      editors,
      viewers,
      crdt,
      snapshot,
    },
    document: options.document,
    lockedLayerCount: options.lockedLayerCount,
    chatCount: options.chatCount,
    createdAt: options.createdAt,
    updatedAt: options.updatedAt,
    expiresAt: options.expiresAt,
  };
}
