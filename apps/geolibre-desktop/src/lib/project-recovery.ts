import { DEFAULT_PROJECT_NAME, parseProject } from "@geolibre/core";
import type { ProjectHistorySnapshot } from "./project-history-store";
import { shouldOfferProjectRecovery, type ProjectSessionEntry } from "./project-history-session";

export type ProjectRecoveryUnavailableReason =
  | "autosave-paused"
  | "autosave-unavailable"
  | "autosave-failed"
  | "corrupt-snapshot"
  | "storage-read-failed"
  | "no-snapshot";

export interface RecoverableProjectRecovery {
  kind: "recoverable";
  snapshot: ProjectHistorySnapshot;
  /** Set when a newer snapshot failed validation and this earlier valid one is offered instead. */
  unreadableNewerSnapshotAt?: string;
  /** Set when autosave paused after this snapshot because the project exceeded the size limit. */
  autosavePausedAfterSnapshot?: boolean;
  /** Set when a later autosave attempt failed after this snapshot was kept. */
  autosaveFailedAfterSnapshot?: boolean;
}

export interface UnavailableProjectRecovery {
  kind: "unavailable";
  reason: ProjectRecoveryUnavailableReason;
  projectName: string;
  /** Snapshot timestamp when `reason === "corrupt-snapshot"`. */
  snapshotCreatedAt?: string;
  /** Snapshot id when `reason === "corrupt-snapshot"`, so the user can discard it if desired. */
  corruptSnapshotId?: string;
}

export type ProjectRecoveryState = RecoverableProjectRecovery | UnavailableProjectRecovery;

export interface CrashRecoverySuppressionInput {
  embedded?: boolean;
  viewer?: boolean;
  mapOnly?: boolean;
}

/**
 * Crash recovery prompts are suppressed in embedded, read-only viewer, and
 * map-only layouts where authoring chrome is absent.
 */
export function isCrashRecoverySuppressed(input: CrashRecoverySuppressionInput): boolean {
  return Boolean(input.embedded || input.viewer || input.mapOnly);
}

/**
 * Validate that a stored history snapshot can still be parsed as a valid
 * GeoLibre project before offering it for recovery.
 */
export function validateProjectSnapshot(snapshot: ProjectHistorySnapshot): boolean {
  if (typeof snapshot.content !== "string" || snapshot.content.length === 0) return false;
  try {
    parseProject(snapshot.content);
    return true;
  } catch {
    return false;
  }
}

function newerIsoTimestamp(
  first: string | null | undefined,
  second: string | null | undefined,
): string | null {
  const validFirst = typeof first === "string" && Number.isFinite(Date.parse(first)) ? first : null;
  const validSecond =
    typeof second === "string" && Number.isFinite(Date.parse(second)) ? second : null;
  if (validFirst && validSecond) {
    return validFirst >= validSecond ? validFirst : validSecond;
  }
  return validFirst ?? validSecond;
}

function sortNewestFirst(snapshots: readonly ProjectHistorySnapshot[]): ProjectHistorySnapshot[] {
  return [...snapshots].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function snapshotBelongsToDirtySession(
  snapshot: ProjectHistorySnapshot,
  session: ProjectSessionEntry,
): boolean {
  if (session.lastSnapshotId && snapshot.id === session.lastSnapshotId) return true;
  if (!session.dirtySince && !session.lastSnapshotId) return true;
  if (session.dirtySince && snapshot.createdAt >= session.dirtySince) return true;
  return false;
}

function evaluateDesktopSessionRecovery(
  session: ProjectSessionEntry,
  sortedSnapshots: readonly ProjectHistorySnapshot[],
  lastExplicitSavesByProject: Readonly<Record<string, string>>,
  storageLoadFailed: boolean,
  validateSnapshot: (snapshot: ProjectHistorySnapshot) => boolean,
): ProjectRecoveryState {
  const projectKey = session.projectKey;
  const projectName = session.projectName?.trim() || DEFAULT_PROJECT_NAME;
  if (storageLoadFailed) {
    return {
      kind: "unavailable",
      reason: "storage-read-failed",
      projectName,
    };
  }

  const effectiveLastSave = newerIsoTimestamp(
    session.lastExplicitSaveAt,
    projectKey ? lastExplicitSavesByProject[projectKey] : null,
  );

  const candidates = sortedSnapshots.filter((snapshot) => {
    if (projectKey !== undefined && snapshot.projectKey !== projectKey) return false;
    if (effectiveLastSave && snapshot.createdAt <= effectiveLastSave) return false;
    return snapshotBelongsToDirtySession(snapshot, session);
  });

  let firstUnreadable: ProjectHistorySnapshot | null = null;
  for (const candidate of candidates) {
    if (validateSnapshot(candidate)) {
      const recoverable: RecoverableProjectRecovery = {
        kind: "recoverable",
        snapshot: candidate,
      };
      if (firstUnreadable) {
        recoverable.unreadableNewerSnapshotAt = firstUnreadable.createdAt;
      }
      if (session.autosavePaused) {
        recoverable.autosavePausedAfterSnapshot = true;
      } else if (session.autosaveFailed) {
        recoverable.autosaveFailedAfterSnapshot = true;
      }
      return recoverable;
    }
    if (!firstUnreadable) {
      firstUnreadable = candidate;
    }
  }

  if (firstUnreadable) {
    return {
      kind: "unavailable",
      reason: "corrupt-snapshot",
      projectName: firstUnreadable.name?.trim() || projectName,
      snapshotCreatedAt: firstUnreadable.createdAt,
      corruptSnapshotId: firstUnreadable.id,
    };
  }
  if (session.autosaveUnavailable) {
    return {
      kind: "unavailable",
      reason: "autosave-unavailable",
      projectName,
    };
  }
  if (session.autosavePaused) {
    return {
      kind: "unavailable",
      reason: "autosave-paused",
      projectName,
    };
  }
  if (session.autosaveFailed) {
    return {
      kind: "unavailable",
      reason: "autosave-failed",
      projectName,
    };
  }
  return {
    kind: "unavailable",
    reason: "no-snapshot",
    projectName,
  };
}

export interface ResolveDesktopRecoveryInput {
  crashedSessions: readonly ProjectSessionEntry[];
  snapshots: readonly ProjectHistorySnapshot[];
  lastExplicitSavesByProject: Readonly<Record<string, string>>;
  currentProjectKey?: string | null;
  storageLoadFailed?: boolean;
  validateSnapshot?: (snapshot: ProjectHistorySnapshot) => boolean;
}

/**
 * Determine what crash recovery prompt (if any) to show on desktop startup.
 *
 * Only crashed desktop sessions that had unsaved edits (`isDirty === true`)
 * trigger recovery. When multiple windows crashed together, any recoverable
 * snapshot matching the currently open project takes priority, followed by the
 * most recent recoverable snapshot, and finally the most relevant unavailable
 * explanation.
 */
export function resolveDesktopProjectRecovery({
  crashedSessions,
  snapshots,
  lastExplicitSavesByProject,
  currentProjectKey,
  storageLoadFailed = false,
  validateSnapshot = validateProjectSnapshot,
}: ResolveDesktopRecoveryInput): ProjectRecoveryState | null {
  const dirtySessions = crashedSessions.filter((session) => session.isDirty === true);
  if (dirtySessions.length === 0) return null;

  const orderedSessions = [...dirtySessions].sort((a, b) => {
    const aMatches = currentProjectKey ? a.projectKey === currentProjectKey : false;
    const bMatches = currentProjectKey ? b.projectKey === currentProjectKey : false;
    if (aMatches !== bMatches) return aMatches ? -1 : 1;
    return b.at.localeCompare(a.at);
  });

  const sortedSnapshots = sortNewestFirst(snapshots);
  const outcomes = orderedSessions.map((session) => ({
    session,
    outcome: evaluateDesktopSessionRecovery(
      session,
      sortedSnapshots,
      lastExplicitSavesByProject,
      storageLoadFailed,
      validateSnapshot,
    ),
  }));

  const currentRecoverable = outcomes.find(
    ({ session, outcome }) =>
      outcome.kind === "recoverable" &&
      currentProjectKey !== undefined &&
      currentProjectKey !== null &&
      session.projectKey === currentProjectKey,
  );
  if (currentRecoverable) return currentRecoverable.outcome;

  const anyRecoverable = outcomes.find(({ outcome }) => outcome.kind === "recoverable");
  if (anyRecoverable) return anyRecoverable.outcome;

  return outcomes[0]?.outcome ?? null;
}

export interface ResolveWebRecoveryInput {
  sessionState: string | null;
  snapshots: readonly ProjectHistorySnapshot[];
  lastExplicitSave: string | null;
  lastExplicitSavesByProject?: Readonly<Record<string, string>>;
  validateSnapshot?: (snapshot: ProjectHistorySnapshot) => boolean;
}

/**
 * Determine what crash recovery prompt (if any) to show in the standalone
 * browser build, preserving existing web qualification rules while verifying
 * snapshot readability and falling back to an earlier valid snapshot when
 * the newest one is damaged.
 */
export function resolveWebProjectRecovery({
  sessionState,
  snapshots,
  lastExplicitSave,
  lastExplicitSavesByProject = {},
  validateSnapshot = validateProjectSnapshot,
}: ResolveWebRecoveryInput): ProjectRecoveryState | null {
  if (sessionState !== "open" || snapshots.length === 0) return null;
  const sortedSnapshots = sortNewestFirst(snapshots);
  const latest = sortedSnapshots[0];
  const effectiveLastSave = newerIsoTimestamp(
    lastExplicitSave,
    latest.projectKey ? lastExplicitSavesByProject[latest.projectKey] : null,
  );
  if (!shouldOfferProjectRecovery(latest, sessionState, effectiveLastSave)) {
    return null;
  }
  if (validateSnapshot(latest)) {
    return {
      kind: "recoverable",
      snapshot: latest,
    };
  }
  // Newest qualifying snapshot is unreadable: look for an earlier valid
  // snapshot for the same project that still qualifies.
  for (let index = 1; index < sortedSnapshots.length; index += 1) {
    const candidate = sortedSnapshots[index];
    if (latest.projectKey !== undefined && candidate.projectKey !== latest.projectKey) continue;
    if (!shouldOfferProjectRecovery(candidate, sessionState, effectiveLastSave)) continue;
    if (validateSnapshot(candidate)) {
      return {
        kind: "recoverable",
        snapshot: candidate,
        unreadableNewerSnapshotAt: latest.createdAt,
      };
    }
  }
  return {
    kind: "unavailable",
    reason: "corrupt-snapshot",
    projectName: latest.name?.trim() || DEFAULT_PROJECT_NAME,
    snapshotCreatedAt: latest.createdAt,
    corruptSnapshotId: latest.id,
  };
}
