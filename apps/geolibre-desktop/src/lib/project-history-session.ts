import { DEFAULT_PROJECT_NAME } from "@geolibre/core";

const SESSION_KEY = "geolibre-project-session";
const TAB_KEY = "geolibre-project-session-tab";
const LAST_SAVE_KEY = "geolibre-project-last-explicit-save";
const LAST_SAVE_BY_PROJECT_KEY = "geolibre-project-last-explicit-save-by-project";
const MAX_PER_PROJECT_SAVE_ENTRIES = 200;
const LIVE_TAB_CHANNEL = "geolibre-project-session-live";
const LIVE_TAB_REPLY_MS = 250;

/**
 * How often a live tab restamps its session entry, and how long an entry
 * survives without being restamped.
 *
 * These exist because the session record is only ever written by the tab it
 * describes: a tab killed without `pagehide` (crash, OS kill, "Force Reload",
 * a mobile tab discarded under memory pressure) leaves its entry marked open
 * with nobody left to close it, and `readProjectSessionState` reports "open"
 * if *any* entry is. Without an expiry that one dead entry makes every later
 * visit look like it followed a crash, forever. The heartbeat is what makes a
 * long-lived tab distinguishable from a dead one: a tab open for hours keeps
 * restamping, so only the genuinely gone go stale. The gap between the two
 * values absorbs background-tab timer throttling, which browsers clamp to
 * roughly one call per minute.
 */
export const SESSION_HEARTBEAT_MS = 60_000;
const STALE_SESSION_MS = 5 * 60_000;

export interface ProjectSessionMetadata {
  runtime?: "web" | "desktop";
  windowLabel?: string;
  projectKey?: string;
  projectName?: string;
  projectPath?: string | null;
  isDirty?: boolean;
  dirtySince?: string | null;
  lastSnapshotId?: string | null;
  autosavePaused?: boolean;
  autosaveUnavailable?: boolean;
  autosaveFailed?: boolean;
  lastExplicitSaveAt?: string | null;
}

export interface ProjectSessionEntry extends ProjectSessionMetadata {
  state: "open" | "closed";
  at: string;
}

export type ProjectSessionRecord = Record<string, ProjectSessionEntry>;

export interface StoredDesktopSession {
  id: string;
  entry: ProjectSessionEntry;
}

/**
 * Build the per-project history key used in IndexedDB snapshots and per-project
 * explicit save timestamps.
 */
export function formatProjectHistoryKey(
  projectPath: string | null,
  projectName: string,
  secondaryWindowScope?: string | null,
): string {
  if (projectPath) return `path:${projectPath}`;
  return secondaryWindowScope
    ? `unsaved:${secondaryWindowScope}:${projectName}`
    : `unsaved:${projectName}`;
}

/** Extract the local project file path from a `path:...` history key, or `null`. */
export function projectPathFromHistoryKey(projectKey?: string): string | null {
  if (!projectKey?.startsWith("path:")) return null;
  const path = projectKey.slice("path:".length);
  return path.length > 0 ? path : null;
}

/**
 * Compute the per-project history keys whose explicit-save cutoff should be
 * updated when a workspace saves.
 *
 * Secondary desktop windows (`workspace-*`) use scoped unsaved keys
 * (`unsaved:<windowLabel>:<name>`) and must never update the unscoped
 * `unsaved:<name>` cutoff owned by `"main"`. If desktop window resolution
 * failed (`windowLabel === null`), skip writing an unscoped unsaved key rather
 * than risking another window's recovery cutoff.
 */
export function explicitSaveProjectKeys(
  savedPath: string | null,
  savedName: string,
  previousLocalPath: string | null,
  runtime: { desktop: boolean; windowLabel: string | null } = { desktop: false, windowLabel: null },
): string[] {
  const keys: string[] = [];
  const unresolvedDesktopWindow = runtime.desktop && runtime.windowLabel === null;
  const secondaryScope =
    runtime.desktop && runtime.windowLabel && runtime.windowLabel !== "main"
      ? runtime.windowLabel
      : null;

  if (savedPath) {
    keys.push(formatProjectHistoryKey(savedPath, savedName));
  } else if (!unresolvedDesktopWindow) {
    keys.push(formatProjectHistoryKey(null, savedName, secondaryScope));
  }

  if (!previousLocalPath && !unresolvedDesktopWindow) {
    const sourceUnsavedKey = formatProjectHistoryKey(null, savedName, secondaryScope);
    if (!keys.includes(sourceUnsavedKey)) keys.push(sourceUnsavedKey);
  }
  return keys;
}

/**
 * Parse the stored session record, dropping anything unrecognizable.
 *
 * Entries written before sessions carried a timestamp (a bare `"open"`, either
 * as the whole value or per tab) are dropped rather than kept: their age is
 * unknowable, so treating them as live would preserve exactly the stuck-open
 * entries this expiry exists to clear.
 */
export function parseProjectSessions(stored: string | null): ProjectSessionRecord {
  if (!stored || stored === "open" || stored === "closed") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return {};
  }
  // Arrays are objects, and `Object.entries` would index one into "0", "1", ...
  // tab ids, so a tampered array of session-shaped values would survive.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const sessions: ProjectSessionRecord = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const raw = value as Partial<ProjectSessionEntry>;
    if ((raw.state !== "open" && raw.state !== "closed") || typeof raw.at !== "string") continue;
    const entry: ProjectSessionEntry = { state: raw.state, at: raw.at };
    if (raw.runtime === "web" || raw.runtime === "desktop") entry.runtime = raw.runtime;
    if (typeof raw.windowLabel === "string") entry.windowLabel = raw.windowLabel;
    if (typeof raw.projectKey === "string") entry.projectKey = raw.projectKey;
    if (typeof raw.projectName === "string") entry.projectName = raw.projectName;
    if (typeof raw.projectPath === "string" || raw.projectPath === null) {
      entry.projectPath = raw.projectPath;
    }
    if (typeof raw.isDirty === "boolean") entry.isDirty = raw.isDirty;
    if (typeof raw.dirtySince === "string" || raw.dirtySince === null) {
      entry.dirtySince = raw.dirtySince;
    }
    if (typeof raw.lastSnapshotId === "string" || raw.lastSnapshotId === null) {
      entry.lastSnapshotId = raw.lastSnapshotId;
    }
    if (typeof raw.autosavePaused === "boolean") entry.autosavePaused = raw.autosavePaused;
    if (typeof raw.autosaveUnavailable === "boolean") {
      entry.autosaveUnavailable = raw.autosaveUnavailable;
    }
    if (typeof raw.autosaveFailed === "boolean") entry.autosaveFailed = raw.autosaveFailed;
    if (typeof raw.lastExplicitSaveAt === "string" || raw.lastExplicitSaveAt === null) {
      entry.lastExplicitSaveAt = raw.lastExplicitSaveAt;
    }
    sessions[id] = entry;
  }
  return sessions;
}

/** Drop entries no live tab has restamped inside the expiry window. */
export function pruneStaleProjectSessions(
  sessions: ProjectSessionRecord,
  nowMs: number,
): ProjectSessionRecord {
  const fresh: ProjectSessionRecord = {};
  for (const [id, entry] of Object.entries(sessions)) {
    const at = Date.parse(entry.at);
    if (Number.isFinite(at) && at <= nowMs && nowMs - at <= STALE_SESSION_MS) fresh[id] = entry;
  }
  return fresh;
}

/**
 * Prune stale web-tab entries before persisting while retaining desktop entries
 * so an overnight crash on desktop still offers recovery on the next launch.
 */
function pruneSessionsForWrite(
  sessions: ProjectSessionRecord,
  nowMs: number,
): ProjectSessionRecord {
  const retained = pruneStaleProjectSessions(sessions, nowMs);
  for (const [id, entry] of Object.entries(sessions)) {
    if (entry.runtime === "desktop" && entry.state === "open") {
      retained[id] = entry;
    }
  }
  return retained;
}

/**
 * "open" when some tab that was alive recently never closed cleanly.
 *
 * `liveTabIds` are tabs that just answered a liveness ping. A second window on
 * the same origin is the common case: it reads its sibling's perfectly healthy
 * heartbeat, which is indistinguishable in the record from a tab that stopped
 * heartbeating a moment ago, and would otherwise greet the user with a
 * recovery prompt every time they open a second GeoLibre tab. A tab that
 * answers is by definition not a crashed one, so its entry is discounted.
 */
export function projectSessionState(
  sessions: ProjectSessionRecord,
  nowMs: number,
  liveTabIds: ReadonlySet<string> = new Set(),
): "open" | "closed" {
  const recent = Object.entries(pruneStaleProjectSessions(sessions, nowMs));
  return recent.some(([id, entry]) => entry.state === "open" && !liveTabIds.has(id))
    ? "open"
    : "closed";
}

/**
 * Desktop session entries that were left `"open"` and do not correspond to any
 * currently live sibling Tauri window or answering tab.
 *
 * Desktop sessions do not expire after `STALE_SESSION_MS`: a user who reopens
 * GeoLibre Desktop hours or days after a crash should still be offered their
 * latest recoverable snapshot. Dead entries are explicitly acknowledged once
 * evaluated at startup so they do not linger across later launches.
 */
export function findCrashedDesktopSessions(
  sessions: ProjectSessionRecord,
  otherLiveWindowLabels: ReadonlySet<string> | null,
  liveTabIds: ReadonlySet<string> = new Set(),
): StoredDesktopSession[] {
  const crashed: StoredDesktopSession[] = [];
  for (const [id, entry] of Object.entries(sessions)) {
    if (entry.runtime !== "desktop" || entry.state !== "open") continue;
    if (otherLiveWindowLabels !== null && entry.windowLabel) {
      if (otherLiveWindowLabels.has(entry.windowLabel)) continue;
    }
    if (liveTabIds.has(id)) continue;
    crashed.push({ id, entry });
  }
  return crashed.sort((a, b) => b.entry.at.localeCompare(a.entry.at));
}

function currentTabId(): string {
  let id = sessionStorage.getItem(TAB_KEY);
  if (!id) {
    id =
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    sessionStorage.setItem(TAB_KEY, id);
  }
  return id;
}

export function readStoredProjectSessions(): ProjectSessionRecord {
  try {
    return parseProjectSessions(localStorage.getItem(SESSION_KEY));
  } catch (error) {
    console.error("Could not read the stored project sessions.", error);
    return {};
  }
}

export function readProjectSessionState(liveTabIds?: ReadonlySet<string>): string | null {
  try {
    return projectSessionState(
      parseProjectSessions(localStorage.getItem(SESSION_KEY)),
      Date.now(),
      liveTabIds,
    );
  } catch (error) {
    console.error("Could not read the project session state.", error);
    return null;
  }
}

/**
 * Answer liveness pings from other tabs for as long as this tab is alive.
 *
 * Returns the teardown. Nothing is announced where `BroadcastChannel` is
 * missing; the caller then falls back to the record alone, which is what this
 * code did before the probe existed.
 */
export function announceLiveProjectSession(): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(LIVE_TAB_CHANNEL);
  // Resolved once: this tab's id is fixed for its lifetime, and answering with
  // whatever `sessionStorage` holds at reply time would be a needless read.
  // Guarded like every other storage access here, because this one runs during
  // effect setup: where storage access throws (a privacy mode that blocks it),
  // an escaping exception would abort the effect before the heartbeat and
  // `pagehide` listeners are wired up. A tab that cannot identify itself simply
  // does not answer.
  let id: string;
  try {
    id = currentTabId();
  } catch (error) {
    console.error("Could not identify this tab for project recovery.", error);
    return () => channel.close();
  }
  channel.onmessage = (event: MessageEvent<{ type?: string } | null>) => {
    if (event.data?.type === "ping") channel.postMessage({ type: "alive", id });
  };
  return () => channel.close();
}

/**
 * Ids of *other* tabs on this origin that answer a ping inside the reply window.
 *
 * This tab is excluded explicitly. A `BroadcastChannel` does not deliver to the
 * object that posted, but it does deliver to a second object in the same tab,
 * so the announcer above answers this tab's own ping. Keeping that answer would
 * be wrong in the one case that matters most: reloading the tab a renderer
 * crash just killed reuses its `sessionStorage` tab id, and discounting that id
 * would suppress the very prompt the user needs.
 */
export async function liveProjectSessionTabs(): Promise<Set<string>> {
  const live = new Set<string>();
  if (typeof BroadcastChannel === "undefined") return live;
  const channel = new BroadcastChannel(LIVE_TAB_CHANNEL);
  channel.onmessage = (event: MessageEvent<{ type?: string; id?: string } | null>) => {
    if (event.data?.type === "alive" && typeof event.data.id === "string") live.add(event.data.id);
  };
  try {
    channel.postMessage({ type: "ping" });
    await new Promise((resolve) => setTimeout(resolve, LIVE_TAB_REPLY_MS));
  } finally {
    channel.close();
  }
  live.delete(currentTabId());
  return live;
}

export function parseLastExplicitProjectSaves(stored: string | null): Record<string, string> {
  if (!stored) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
      result[key] = value;
    }
  }
  return result;
}

export function readLastExplicitProjectSaves(): Record<string, string> {
  try {
    return parseLastExplicitProjectSaves(localStorage.getItem(LAST_SAVE_BY_PROJECT_KEY));
  } catch (error) {
    console.error("Could not read per-project save times.", error);
    return {};
  }
}

export function readLastExplicitProjectSave(projectKey?: string): string | null {
  if (projectKey !== undefined) {
    return readLastExplicitProjectSaves()[projectKey] ?? null;
  }
  try {
    return localStorage.getItem(LAST_SAVE_KEY);
  } catch (error) {
    console.error("Could not read the last project save time.", error);
    return null;
  }
}

// Guard set when the desktop window begins an intentional close so late async
// autosaves or heartbeats cannot flip the session marker back to "open" while
// Tauri destroys the window.
let projectSessionClosing = false;

export function isProjectSessionClosing(): boolean {
  return projectSessionClosing;
}

/**
 * Mark the current session `"open"` for a newly initialized workspace, clearing
 * any clean-close guard left over from a prior lifecycle.
 */
export function beginProjectSession(patch?: ProjectSessionMetadata): void {
  projectSessionClosing = false;
  markProjectSession("open", patch);
}

/**
 * Mark the current session cleanly closed right before destroying a desktop
 * window, blocking any late in-flight autosave from re-opening it.
 */
export function markProjectSessionClosedForExit(): void {
  projectSessionClosing = true;
  markProjectSession("closed");
}

/** Undo {@link markProjectSessionClosedForExit} if window destruction failed. */
export function cancelProjectSessionCloseForExit(): void {
  projectSessionClosing = false;
  markProjectSession("open");
}

/**
 * Remove evaluated dead desktop session entries from storage so they are not
 * re-offered on subsequent launches.
 *
 * Pass `{ preserveCurrentTab: true }` when acknowledging after the current
 * window has already registered its own live session, so a renderer reload
 * that reused its `sessionStorage` tab id never deletes its own live entry.
 */
export function acknowledgeCrashedDesktopSessions(
  sessionIds: readonly string[],
  options?: { preserveCurrentTab?: boolean },
): void {
  if (sessionIds.length === 0) return;
  try {
    const ownId = options?.preserveCurrentTab ? currentTabId() : null;
    const sessions = parseProjectSessions(localStorage.getItem(SESSION_KEY));
    let changed = false;
    for (const id of sessionIds) {
      if (ownId !== null && id === ownId) continue;
      if (id in sessions) {
        delete sessions[id];
        changed = true;
      }
    }
    if (changed) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(sessions));
    }
  } catch (error) {
    console.error("Could not acknowledge crashed desktop sessions.", error);
  }
}

/**
 * Record this tab's session state, restamped to now.
 *
 * Writing also prunes: every other expired web tab's entry is dropped here, so
 * the record cannot grow without bound and a crashed web tab stops being
 * counted. Any optional metadata already on this tab's entry is preserved and
 * merged with `patch`.
 */
export function markProjectSession(state: "open" | "closed", patch?: ProjectSessionMetadata): void {
  if (state === "open" && projectSessionClosing) return;
  try {
    const now = Date.now();
    const sessions = pruneSessionsForWrite(
      parseProjectSessions(localStorage.getItem(SESSION_KEY)),
      now,
    );
    const id = currentTabId();
    const existing = sessions[id];
    const next: ProjectSessionEntry = {
      ...(existing ?? {}),
      ...(patch ?? {}),
      state,
      at: new Date(now).toISOString(),
    };
    sessions[id] = next;
    localStorage.setItem(SESSION_KEY, JSON.stringify(sessions));
  } catch (error) {
    console.error("Could not persist the project session state.", error);
  }
}

/** The snapshot fields the recovery decision looks at. */
export interface ProjectRecoveryCandidate {
  createdAt: string;
  name: string;
  projectKey?: string;
}

/**
 * Whether the crash-recovery prompt should be offered for `candidate`.
 *
 * A snapshot only qualifies when the previous session never marked itself
 * closed, when the snapshot is newer than the last explicit save, and when it
 * belongs to a project the user has actually claimed: one with a path, or one
 * they renamed. An autosave of a still-default-named,
 * never-saved project is throwaway state: on the web build every visit starts
 * as "Untitled Project", and a `pagehide` that never fires (or a tab whose
 * session id is gone) leaves the session marked open forever, so recovery
 * would prompt on every single visit for work nobody asked to keep.
 */
export function shouldOfferProjectRecovery(
  candidate: ProjectRecoveryCandidate | undefined,
  sessionState: string | null,
  lastExplicitSave: string | null,
): boolean {
  if (!candidate || sessionState !== "open") return false;
  if (lastExplicitSave && candidate.createdAt <= lastExplicitSave) return false;
  if (candidate.projectKey?.startsWith("path:")) return true;
  return candidate.name !== DEFAULT_PROJECT_NAME;
}

export function recordExplicitProjectSave(
  projectKeys?: string | readonly string[],
  savedAt?: string,
): void {
  const timestamp =
    typeof savedAt === "string" && Number.isFinite(Date.parse(savedAt))
      ? savedAt
      : new Date().toISOString();
  try {
    const previousGlobal = localStorage.getItem(LAST_SAVE_KEY);
    if (!previousGlobal || timestamp >= previousGlobal) {
      localStorage.setItem(LAST_SAVE_KEY, timestamp);
    }
    if (projectKeys !== undefined) {
      const keys = typeof projectKeys === "string" ? [projectKeys] : projectKeys;
      const validKeys = keys.filter((key) => key.length > 0);
      if (validKeys.length > 0) {
        const saves = readLastExplicitProjectSaves();
        for (const key of validKeys) {
          if (!saves[key] || timestamp >= saves[key]) {
            saves[key] = timestamp;
          }
        }
        const entries = Object.entries(saves);
        if (entries.length > MAX_PER_PROJECT_SAVE_ENTRIES) {
          entries.sort((a, b) => b[1].localeCompare(a[1]));
          const trimmed = Object.fromEntries(entries.slice(0, MAX_PER_PROJECT_SAVE_ENTRIES));
          localStorage.setItem(LAST_SAVE_BY_PROJECT_KEY, JSON.stringify(trimmed));
        } else {
          localStorage.setItem(LAST_SAVE_BY_PROJECT_KEY, JSON.stringify(saves));
        }
      }
    }
  } catch (error) {
    console.error("Could not persist the last project save time.", error);
  }
}
