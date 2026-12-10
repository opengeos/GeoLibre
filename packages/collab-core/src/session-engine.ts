import {
  authorizeHostAction,
  MAX_FRAME_OVERHEAD_BYTES,
  MAX_INVITES_PER_SESSION,
  MAX_PEERS_PER_SESSION,
  MAX_PENDING_FRAME_BYTES,
  MAX_PRE_JOIN_FRAME_BYTES,
  MAX_SNAPSHOT_BYTES,
  PRE_JOIN_TIMEOUT_MS,
  type SessionParticipant,
} from "./session";
import { parseClientFrame, tooLargeErrorMessage } from "./handlers";
import type { ClientMessage, CollabInvite, ErrorMessage } from "./protocol";

export interface SessionEngineConfig {
  maxSnapshotBytes?: number;
  preJoinTimeoutMs?: number;
  maxPreJoinFrameBytes?: number;
  maxPendingFrameBytes?: number;
  maxPeersPerSession?: number;
  maxInvitesPerSession?: number;
}

export type FrameParseResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; error: ErrorMessage };

export type CapacityCheckResult = { ok: true } | { ok: false; error: ErrorMessage };

/** Standard WebSocket OPEN readyState value shared across Workers and Node. */
export const WS_READY_STATE_OPEN = 1;

export interface ReconcileSocketLike {
  readonly readyState: number;
  readonly isJoined: boolean;
  readonly unjoinedAt: number | null;
  markUnjoined(now: number): void;
  closeForTimeout(): void;
}

export type ActiveInviteLike = Pick<CollabInvite, "revoked" | "maxUses" | "useCount">;

/** Return true if an invite is still usable (not revoked and not exhausted). */
export function isActiveCollabInvite(invite: ActiveInviteLike): boolean {
  if (invite.revoked) return false;
  if (invite.maxUses !== undefined && invite.useCount >= invite.maxUses) return false;
  return true;
}

/** Count active (non-revoked, non-exhausted) invites toward `MAX_INVITES_PER_SESSION`. */
export function countActiveInvites(invites: Iterable<ActiveInviteLike>): number {
  let count = 0;
  for (const invite of invites) {
    if (isActiveCollabInvite(invite)) count += 1;
  }
  return count;
}

export type AlarmAction =
  | { kind: "delete-session" }
  | { kind: "set-alarm"; at: number }
  | { kind: "clear-alarm" };

export type SyncAlarmAction = { kind: "set-alarm"; at: number } | { kind: "clear-alarm" };

/**
 * Shared protocol-bounds helper used by both the Cloudflare Durable Object
 * and Node collaboration relays so frame limits, pre-join deadlines, peer
 * capacity, invite caps, and queue budgets stay consistent across transports.
 */
export class SessionEngine {
  readonly maxSnapshotBytes: number;
  readonly preJoinTimeoutMs: number;
  readonly maxPreJoinFrameBytes: number;
  readonly maxPendingFrameBytes: number;
  readonly maxPeersPerSession: number;
  readonly maxInvitesPerSession: number;

  constructor(config: SessionEngineConfig = {}) {
    this.maxSnapshotBytes = config.maxSnapshotBytes ?? MAX_SNAPSHOT_BYTES;
    this.preJoinTimeoutMs = config.preJoinTimeoutMs ?? PRE_JOIN_TIMEOUT_MS;
    this.maxPreJoinFrameBytes = config.maxPreJoinFrameBytes ?? MAX_PRE_JOIN_FRAME_BYTES;
    // Enforced per peer (worst-case queued memory per session scales with
    // `maxPeersPerSession * maxPendingFrameBytes`).
    this.maxPendingFrameBytes =
      config.maxPendingFrameBytes ??
      Math.max(MAX_PENDING_FRAME_BYTES, this.maxSnapshotBytes + MAX_FRAME_OVERHEAD_BYTES);
    this.maxPeersPerSession = config.maxPeersPerSession ?? MAX_PEERS_PER_SESSION;
    this.maxInvitesPerSession = config.maxInvitesPerSession ?? MAX_INVITES_PER_SESSION;
  }

  maxPostJoinFrameBytes(): number {
    return this.maxSnapshotBytes + MAX_FRAME_OVERHEAD_BYTES;
  }

  maxFrameBytesForPeer(joined: boolean): number {
    return joined ? this.maxPostJoinFrameBytes() : this.maxPreJoinFrameBytes;
  }

  checkFrameSize(byteLength: number, joined: boolean): CapacityCheckResult {
    if (byteLength <= this.maxFrameBytesForPeer(joined)) {
      return { ok: true };
    }
    return {
      ok: false,
      error: joined
        ? tooLargeErrorMessage()
        : {
            type: "error",
            code: "too-large",
            message: "Frame exceeds pre-join size limit.",
          },
    };
  }

  /**
   * Enforce the pre-join or post-join byte ceiling before invoking JSON.parse
   * on untrusted WebSocket input.
   */
  parseIncomingFrame(raw: string, byteLength: number, joined: boolean): FrameParseResult {
    const sizeCheck = this.checkFrameSize(byteLength, joined);
    if (!sizeCheck.ok) return sizeCheck;
    return parseClientFrame(raw);
  }

  checkPeerCapacity(currentCount: number): CapacityCheckResult {
    if (currentCount < this.maxPeersPerSession) return { ok: true };
    return {
      ok: false,
      error: {
        type: "error",
        code: "forbidden",
        message: "Session has reached the maximum number of participants.",
      },
    };
  }

  checkInviteCapacity(existingInviteCount: number): CapacityCheckResult {
    if (existingInviteCount < this.maxInvitesPerSession) return { ok: true };
    return {
      ok: false,
      error: {
        type: "error",
        code: "forbidden",
        message: "Invite limit reached for this session.",
      },
    };
  }

  authorizeMintInvite(
    participant: Pick<SessionParticipant, "role">,
    existingInvites:
      | number
      | Iterable<ActiveInviteLike>
      | (() => number | Iterable<ActiveInviteLike>),
  ): ErrorMessage | null {
    // Check host authorization before reading stored invites so non-hosts do no DB work.
    const forbidden = authorizeHostAction(participant, "session invites");
    if (forbidden) {
      return { type: "error", code: "forbidden", message: forbidden };
    }
    const resolved = typeof existingInvites === "function" ? existingInvites() : existingInvites;
    const activeCount = typeof resolved === "number" ? resolved : countActiveInvites(resolved);
    const capacity = this.checkInviteCapacity(activeCount);
    return capacity.ok ? null : capacity.error;
  }

  isPreJoinExpired(unjoinedAt: number, now: number): boolean {
    return now - unjoinedAt >= this.preJoinTimeoutMs;
  }

  nextPreJoinDeadline(unjoinedTimestamps: Iterable<number>): number | null {
    let earliest: number | null = null;
    for (const ts of unjoinedTimestamps) {
      const deadline = ts + this.preJoinTimeoutMs;
      if (earliest === null || deadline < earliest) {
        earliest = deadline;
      }
    }
    return earliest;
  }

  canAcceptPendingFrame(
    currentPendingFrames: number,
    currentPendingBytes: number,
    nextFrameBytes: number,
    maxPendingFrames: number,
  ): boolean {
    if (currentPendingFrames >= maxPendingFrames) return false;
    if (currentPendingBytes + nextFrameBytes > this.maxPendingFrameBytes) return false;
    return true;
  }

  /** Count sockets whose readyState is OPEN (excluding CLOSING/CLOSED sockets). */
  countOpenSockets(sockets: Iterable<{ readonly readyState: number }>): number {
    let count = 0;
    for (const socket of sockets) {
      if (socket.readyState === WS_READY_STATE_OPEN) count += 1;
    }
    return count;
  }

  /**
   * Reconcile Durable Object sockets when an alarm fires:
   * - Reclaim the session when no OPEN sockets remain (ignoring lingering CLOSING sockets).
   * - Backfill `unjoinedAt` on legacy null-attachment OPEN sockets so they expire normally.
   * - Close expired unjoined OPEN sockets and arm either the next pre-join deadline
   *   or the empty-session TTL when closing them leaves zero OPEN sockets.
   */
  reconcileAlarm(
    sockets: readonly ReconcileSocketLike[],
    now: number,
    emptySessionTtlMs: number,
  ): AlarmAction {
    const openSockets = sockets.filter((socket) => socket.readyState === WS_READY_STATE_OPEN);
    if (openSockets.length === 0) {
      return { kind: "delete-session" };
    }

    let remainingOpen = 0;
    const unjoinedTimestamps: number[] = [];
    for (const socket of openSockets) {
      if (socket.isJoined) {
        remainingOpen += 1;
        continue;
      }
      if (socket.unjoinedAt === null) {
        socket.markUnjoined(now);
        remainingOpen += 1;
        unjoinedTimestamps.push(now);
        continue;
      }
      if (this.isPreJoinExpired(socket.unjoinedAt, now)) {
        socket.closeForTimeout();
        continue;
      }
      remainingOpen += 1;
      unjoinedTimestamps.push(socket.unjoinedAt);
    }

    if (remainingOpen === 0) {
      return { kind: "set-alarm", at: now + emptySessionTtlMs };
    }
    const nextDeadline = this.nextPreJoinDeadline(unjoinedTimestamps);
    if (nextDeadline !== null) {
      return { kind: "set-alarm", at: nextDeadline };
    }
    return { kind: "clear-alarm" };
  }

  /**
   * Compute the desired Durable Object alarm state after a socket accept, join,
   * or close, ignoring non-OPEN sockets and backfilling legacy null attachments.
   */
  computeSyncAlarm(
    sockets: readonly ReconcileSocketLike[],
    now: number,
    emptySessionTtlMs: number,
  ): SyncAlarmAction {
    const openSockets = sockets.filter((socket) => socket.readyState === WS_READY_STATE_OPEN);
    if (openSockets.length === 0) {
      return { kind: "set-alarm", at: now + emptySessionTtlMs };
    }

    const unjoinedTimestamps: number[] = [];
    for (const socket of openSockets) {
      if (socket.isJoined) continue;
      if (socket.unjoinedAt === null) {
        socket.markUnjoined(now);
        unjoinedTimestamps.push(now);
      } else {
        unjoinedTimestamps.push(socket.unjoinedAt);
      }
    }

    const nextDeadline = this.nextPreJoinDeadline(unjoinedTimestamps);
    if (nextDeadline !== null) {
      return { kind: "set-alarm", at: nextDeadline };
    }
    return { kind: "clear-alarm" };
  }
}
