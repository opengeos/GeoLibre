import type {
  CollabChatMessage,
  CollabCursor,
  CollabInvite,
  CollabParticipant,
  CollabView,
  CollaborationMode,
  CollaborationRole,
  ParticipantIdentity,
} from "./protocol";
import { finite, HEX_COLOR_RE } from "./internal/validate";

// Large in-memory/plugin datasets are embedded as GeoJSON in collaboration
// snapshots so peers can render them without the originating plugin or local
// file. Keep this comfortably below Cloudflare's 32 MiB ceiling on a received
// WebSocket message while allowing representative multi-layer datasets. Note
// this is only the transport bound: a Durable Object caps a stored SQLite
// string at 2 MB, so `workers/collab` splits a snapshot across rows.
export const MAX_SNAPSHOT_BYTES = 10_000_000;
export const EMPTY_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_CHAT_TEXT_LENGTH = 2000;
export const CHAT_HISTORY_LIMIT = 50;
export const MAX_CHAT_STORAGE_BYTES = 100_000;
/** Host-visible session log: bounded by entry count and serialized bytes. */
export const SESSION_LOG_LIMIT = 5000;
export const MAX_SESSION_LOG_STORAGE_BYTES = 100_000;
export const MIN_CHAT_INTERVAL_MS = 250;
/** Maximum time an accepted WebSocket may remain open without completing `join`. */
export const PRE_JOIN_TIMEOUT_MS = 15_000;
/** Tight UTF-8 byte cap applied to frames received before `join` completes. */
export const MAX_PRE_JOIN_FRAME_BYTES = 16 * 1024;
/** Framing headroom permitted above `maxSnapshotBytes` for post-join messages. */
export const MAX_FRAME_OVERHEAD_BYTES = 64_000;
/** Aggregate UTF-8 bytes allowed in a single peer's pending frame queue. */
export const MAX_PENDING_FRAME_BYTES = 16 * 1024 * 1024;
/** Maximum concurrent WebSocket connections allowed in a single session. */
export const MAX_PEERS_PER_SESSION = 64;
/** Maximum invite tokens that may be stored for a single session. */
export const MAX_INVITES_PER_SESSION = 128;

/**
 * Transport-neutral state attached to one connection. Adapters may keep this
 * in memory (Node) or serialize it onto a hibernatable socket (Cloudflare).
 */
export interface SessionParticipant {
  clientId: string;
  displayName: string;
  color: string;
  role: CollaborationRole;
  editOverride?: boolean;
  identity?: ParticipantIdentity | null;
  inviteToken?: string | null;
  /** True when the invite allows more than one use (unlimited or maxUses > 1). */
  inviteShared?: boolean;
  lastChatTs?: number;
  lastCommentTs?: number;
  /** True when the client joined with the op-level `crdt-v1` protocol. */
  crdt?: boolean;
  /** True when the client negotiated binary Yjs WebSocket framing (`crdt-bin-v1`). */
  crdtBinary?: boolean;
  /**
   * Set when a snapshot-protocol client was not sent the project because it
   * outgrew the frame cap; its snapshots are refused from then on, since
   * writing one would delete everything it never received.
   */
  snapshotWithheld?: boolean;
}

export function participantCanEdit(
  participant: Pick<SessionParticipant, "role" | "editOverride">,
  mode: CollaborationMode,
): boolean {
  if (participant.role === "host") return true;
  if (participant.editOverride !== undefined) return participant.editOverride;
  return mode === "co-edit";
}

export function participantCanEditLayer(
  participant: Pick<SessionParticipant, "role" | "editOverride">,
  mode: CollaborationMode,
  layerId: string,
  lockedLayerIds: string[] = [],
): boolean {
  if (!participantCanEdit(participant, mode)) return false;
  if (participant.role === "host") return true;
  return !lockedLayerIds.includes(layerId);
}

/**
 * Stable-ish key a host's block and persisted edit override are recorded
 * against.
 *
 * Only the signed-in identity (`user:`) form is durable across reconnects.
 * Single-use invites (`maxUses: 1`) key on `invite:<token>` only while unclaimed
 * (exhausted invites are ignored on reconnect), and anonymous guests including
 * those joining via shared multi-use invite links (`inviteShared: true`) fall
 * back to `anon:<clientId>` so blocking or setting an edit override on one guest
 * does not affect other guests sharing the same link. Blocking is a moderation
 * convenience, not a security boundary; enforceable per-user bans require
 * `requireIdentity` with a configured identity provider (see *Moderation* in
 * `docs/collaboration.md`).
 */
export function getParticipantKey(
  participant: Pick<SessionParticipant, "clientId" | "identity" | "inviteToken" | "inviteShared">,
): string {
  if (participant.identity?.userId) {
    return `user:${participant.identity.userId}`;
  }
  if (participant.inviteToken && !participant.inviteShared) {
    return `invite:${participant.inviteToken}`;
  }
  return `anon:${participant.clientId}`;
}

function isStructurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isStructurallyEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a as object);
  const keysB = Object.keys(b as object);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (
      !isStructurallyEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])
    ) {
      return false;
    }
  }
  return true;
}

export function diffLockedLayers(
  storedProject: unknown,
  inboundProject: unknown,
  lockedLayerIds: string[] = [],
): { lockedId: string; layerName: string } | null {
  if (!lockedLayerIds.length || !storedProject || !inboundProject) return null;
  if (typeof storedProject !== "object" || typeof inboundProject !== "object") return null;

  const storedLayers = Array.isArray((storedProject as { layers?: unknown }).layers)
    ? (storedProject as { layers: Record<string, unknown>[] }).layers
    : [];
  const inboundLayers = Array.isArray((inboundProject as { layers?: unknown }).layers)
    ? (inboundProject as { layers: Record<string, unknown>[] }).layers
    : [];

  const storedMap = new Map<string, Record<string, unknown>>();
  for (const layer of storedLayers) {
    if (layer && typeof layer === "object" && typeof layer.id === "string") {
      storedMap.set(layer.id, layer);
    }
  }

  const inboundMap = new Map<string, Record<string, unknown>>();
  for (const layer of inboundLayers) {
    if (layer && typeof layer === "object" && typeof layer.id === "string") {
      inboundMap.set(layer.id, layer);
    }
  }

  for (const lockedId of lockedLayerIds) {
    const stored = storedMap.get(lockedId);
    if (!stored) continue;
    const inbound = inboundMap.get(lockedId);
    const layerName = typeof stored.name === "string" ? stored.name : lockedId;
    if (!inbound) {
      return { lockedId, layerName };
    }
    if (!isStructurallyEqual(stored, inbound)) {
      return { lockedId, layerName };
    }
  }

  return null;
}

export type SnapshotDecision =
  | { ok: true }
  | { ok: false; code: "forbidden" | "too-large" | "layer-locked"; message: string };

/** Shared authorization/size gate used by every relay implementation. */
export function authorizeSnapshot(
  participant: Pick<SessionParticipant, "role" | "editOverride">,
  mode: CollaborationMode,
  byteLength: number,
  maxBytes = MAX_SNAPSHOT_BYTES,
  storedSnapshot?: unknown,
  inboundSnapshot?: unknown,
  lockedLayerIds: string[] = [],
): SnapshotDecision {
  if (!participantCanEdit(participant, mode)) {
    return {
      ok: false,
      code: "forbidden",
      message:
        participant.editOverride === false
          ? "The host has set you to view-only."
          : "This session is view-only.",
    };
  }
  if (byteLength > maxBytes) {
    return {
      ok: false,
      code: "too-large",
      message: "Project is too large to sync live. Share it via URL instead.",
    };
  }
  if (
    participant.role !== "host" &&
    lockedLayerIds.length > 0 &&
    storedSnapshot &&
    inboundSnapshot
  ) {
    const diff = diffLockedLayers(storedSnapshot, inboundSnapshot, lockedLayerIds);
    if (diff) {
      return {
        ok: false,
        code: "layer-locked",
        message: `Layer "${diff.layerName}" is locked by the host and cannot be modified.`,
      };
    }
  }
  return { ok: true };
}

/**
 * `origin` of a snapshot the relay sends back to a sender whose snapshot it
 * rejected. It never collides with a participant `clientId` (a UUID), so every
 * client applies it as a remote snapshot.
 */
export const RELAY_SNAPSHOT_ORIGIN = "relay";

/**
 * Whether a rejected snapshot should be answered with the stored one.
 *
 * A guest's snapshot is the whole project, so after one is refused for touching
 * a locked layer the guest's local copy still carries the refused change, and
 * every later snapshot it sends is refused for that same change until a peer's
 * snapshot happens to overwrite it (#3477). Sending the stored project back
 * resets the sender to the session's state, so its next edit can sync.
 *
 * Only `layer-locked` resyncs. A view-only (`forbidden`) participant's client
 * keeps its local changes on screen and is told so; and answering a tiny
 * refused frame with the whole stored project would let a view-only client
 * make the relay send megabytes at will. An oversized project is not resent
 * either: the client pauses sync instead.
 */
export function shouldResyncRejectedSnapshot(
  decision: SnapshotDecision,
): decision is Extract<SnapshotDecision, { ok: false }> {
  return !decision.ok && decision.code === "layer-locked";
}

export function authorizeHostAction(
  participant: Pick<SessionParticipant, "role">,
  action: string,
): string | null {
  return participant.role === "host" ? null : `Only the host can change ${action}.`;
}

export function normalizeMode(mode: unknown): CollaborationMode {
  return mode === "view-only" ? "view-only" : "co-edit";
}

export function setParticipantOverride(
  actor: Pick<SessionParticipant, "role">,
  participants: SessionParticipant[],
  clientId: unknown,
  canEdit: unknown,
): boolean {
  if (actor.role !== "host" || typeof clientId !== "string") return false;
  const target = participants.find((p) => p.clientId === clientId);
  if (!target || target.role === "host") return false;
  target.editOverride = canEdit === true;
  return true;
}

export function clearParticipantOverrides(participants: SessionParticipant[]): boolean {
  let changed = false;
  for (const participant of participants) {
    if (participant.editOverride !== undefined) {
      participant.editOverride = undefined;
      changed = true;
    }
  }
  return changed;
}

export function toWireParticipant(participant: SessionParticipant): CollabParticipant {
  return {
    clientId: participant.clientId,
    displayName: participant.displayName,
    color: participant.color,
    role: participant.role,
    editOverride: participant.role === "host" ? null : (participant.editOverride ?? null),
    identity: participant.identity
      ? {
          provider: participant.identity.provider,
          userId: participant.identity.userId,
          username: participant.identity.username,
        }
      : null,
  };
}

export function sanitizeDisplayName(value: unknown): string {
  // Trimmed before the fallback: a whitespace-only string is truthy, so "   "
  // would otherwise pass through as the name in the roster, every participants
  // broadcast, and every chat author field. `validateAuthor` already trims.
  return (typeof value === "string" ? value.trim() : "").slice(0, 60) || "Guest";
}

export function sanitizeColor(value: unknown): string {
  return typeof value === "string" && HEX_COLOR_RE.test(value) ? value : "#888888";
}

export function sanitizeCursor(c: unknown): CollabCursor | null {
  if (c && typeof c === "object") {
    const { lng, lat } = c as Record<string, unknown>;
    if (finite(lng) && finite(lat)) return { lng, lat };
  }
  return null;
}

export function sanitizeView(v: unknown): CollabView | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const center = o.center;
  if (!Array.isArray(center) || !finite(center[0]) || !finite(center[1])) return null;
  const view: CollabView = {
    center: [center[0], center[1]],
    zoom: finite(o.zoom) ? o.zoom : 0,
    bearing: finite(o.bearing) ? o.bearing : 0,
    pitch: finite(o.pitch) ? o.pitch : 0,
  };
  const bbox = o.bbox;
  if (Array.isArray(bbox) && bbox.length === 4 && bbox.every(finite)) {
    view.bbox = [bbox[0], bbox[1], bbox[2], bbox[3]];
  }
  return view;
}

/**
 * Validate one stored chat entry's field types so a corrupt record cannot reach
 * clients, where a bad `coordinate` would crash `coordinate.lat.toFixed`. A
 * read-path guard against tampering or a partial write, deliberately not a full
 * mirror of the write path.
 */
export function isValidChatMessage(m: unknown): m is CollabChatMessage {
  if (!m || typeof m !== "object") return false;
  const o = m as Record<string, unknown>;
  const coord = o.coordinate as Record<string, unknown> | null | undefined;
  const coordOk =
    coord === null ||
    coord === undefined ||
    (typeof coord === "object" && finite(coord.lng) && finite(coord.lat));
  return (
    typeof o.id === "string" &&
    typeof o.clientId === "string" &&
    typeof o.displayName === "string" &&
    typeof o.color === "string" &&
    HEX_COLOR_RE.test(o.color) &&
    typeof o.text === "string" &&
    o.text !== "" &&
    finite(o.ts) &&
    coordOk
  );
}

/** Parse a persisted chat log, dropping entries that fail {@link isValidChatMessage}. */
export function parseStoredChat(raw: unknown): CollabChatMessage[] {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw.filter(isValidChatMessage) : [];
}

/** Minimum gap between two session-log entries for one origin's edits. */
export const DOC_LOG_INTERVAL_MS = 30_000;

/**
 * Whether a document change from `origin` goes in the host's session log.
 * Op-level clients send one update per edit, so logging each would rewrite
 * the bounded log constantly and push joins and leaves out of it; one entry
 * per origin per {@link DOC_LOG_INTERVAL_MS} keeps who-edited-when. Relay-made
 * changes (reverts, comments) are not logged as edits. Updates `lastLogged`.
 */
export function shouldLogDocUpdate(
  lastLogged: Map<string, number>,
  origin: string,
  now: number,
): boolean {
  if (origin === "relay") return false;
  const last = lastLogged.get(origin);
  if (last !== undefined && now - last < DOC_LOG_INTERVAL_MS) return false;
  lastLogged.set(origin, now);
  return true;
}
