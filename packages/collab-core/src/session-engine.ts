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
import type { ClientMessage, ErrorMessage } from "./protocol";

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
    this.maxPendingFrameBytes = config.maxPendingFrameBytes ?? MAX_PENDING_FRAME_BYTES;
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
    existingInviteCount: number,
  ): ErrorMessage | null {
    const forbidden = authorizeHostAction(participant, "session invites");
    if (forbidden) {
      return { type: "error", code: "forbidden", message: forbidden };
    }
    const capacity = this.checkInviteCapacity(existingInviteCount);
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
}
