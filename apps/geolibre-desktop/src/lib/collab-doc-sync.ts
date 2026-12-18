// Client half of op-level collaboration (#3530).
//
// `CollabDocSync` keeps this participant's copy of the session's Yjs document
// and moves changes between it, the relay and the app store:
//
//   store edit  -> write(project)  -> doc diff (origin LOCAL) -> doc-update frames
//   relay frame -> doc update      -> read()  -> applyProject(store)
//   undo/redo   -> Y.UndoManager   -> doc diff -> both of the above
//
// The undo manager records only LOCAL transactions, so undo reverts this
// participant's own edits and never a collaborator's. It is framework-free and
// takes the Yjs model as a constructor argument, so the hook can load Yjs
// lazily (the feature is dark unless a relay is configured) and tests can drive
// two instances through a real relay document.

import type * as Crdt from "@geolibre/collab-core/crdt";
import type { GeoLibreProject } from "@geolibre/core";
import type { ClientMessage, ServerMessage } from "./collab-protocol";

export type CrdtModule = typeof Crdt;

/** How long a remote apply waits before checking again for a pending local edit. */
const LOCAL_PENDING_RETRY_MS = 50;

/** How soon after sending an update a `forbidden` is taken to refuse it. */
const REFUSAL_WINDOW_MS = 5_000;

/** Origin of this participant's own edits; the only one undo records. */
export const LOCAL_ORIGIN = "local";
/** Origin of updates that arrived from the relay. */
const REMOTE_ORIGIN = "remote";
/** Origin of the host's first write into an empty session document. */
const SEED_ORIGIN = "seed";
/** Origin of an explicit feature-conflict resolution (#4184). */
export const CONFLICT_RESOLVE_ORIGIN = "conflict-resolve";

/**
 * Project keys each participant keeps for themself: their camera, their
 * plugin activation and their selection. Comments are written by the relay
 * from `comment-mutation` frames, so clients leave them alone too.
 */
export const LOCAL_ONLY_KEYS: ReadonlySet<string> = new Set([
  "mapView",
  "plugins",
  "selectedLayerId",
  "comments",
]);

/** What the sync needs from its surroundings. */
export interface DocSyncHost {
  /** Send a frame to the relay; false when the socket is not open. */
  send: (message: ClientMessage) => boolean;
  /** Optional binary frame sender used when `crdt-bin-v1` is negotiated. */
  sendBinary?: (data: Uint8Array) => boolean;
  /** Whether the current connection negotiated `crdt-bin-v1` binary framing. */
  useBinary?: () => boolean;
  /**
   * Put the document's project into the store. `initial` is true for the
   * first apply after joining, when the store holds the participant's own
   * project rather than the session's. `localHistoryOnly` is true when the
   * apply reflects only local undo/redo steps with no intervening remote edits.
   */
  applyProject: (project: GeoLibreProject, initial: boolean, localHistoryOnly?: boolean) => void;
  /** The participant's current project, to seed an empty session document. */
  seedProject: () => Promise<GeoLibreProject | null>;
  canEdit: () => boolean;
  isHost: () => boolean;
  /**
   * Whether a local edit has not reached the document yet. A remote apply
   * waits for it: replacing the store first would drop the edit.
   */
  isLocalPending?: () => boolean;
  /** Undo/redo availability changed. */
  onHistoryChange?: () => void;
  /** Current participant metadata stamped onto feature edits for conflict detection (#4184). */
  getAuthor?: () => Crdt.FeatureAuthor | null;
  /** Called whenever the set of unresolved feature conflicts in the document changes (#4184). */
  onConflictsChange?: (conflicts: Crdt.FeatureConflict[]) => void;
  /** Delay before applying a burst of remote updates; tests pass 0. */
  applyDelayMs?: number;
}

export class CollabDocSync {
  private project: Crdt.ProjectDoc;
  private undoManager: Crdt.Y.UndoManager;
  private readonly assembler: Crdt.UpdateAssembler;
  private synced = false;
  private initialApplied = false;
  private paused = false;
  private destroyed = false;
  private applyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRemoteApply = false;
  private chunkCounter = 0;
  /** When the last update went out; a refusal right after it may concern it. */
  private lastSentAt = -Infinity;
  /** Last feature keys and revision frontiers observed by the local store (#4184). */
  private observedVersions: Crdt.ObservedFeatureVersions = {};
  /** Signature of the last conflict list emitted to the host. */
  private lastConflictSig = "";
  private detach: () => void = () => {};

  constructor(
    private readonly crdt: CrdtModule,
    private readonly host: DocSyncHost,
  ) {
    this.assembler = new crdt.UpdateAssembler(Number.MAX_SAFE_INTEGER);
    this.project = new crdt.ProjectDoc(new crdt.Y.Doc());
    this.undoManager = this.attach(this.project);
  }

  /** Whether the first sync with the relay has finished. */
  get isSynced(): boolean {
    return this.synced;
  }

  /** The document's project, as the store should hold it. */
  read(): GeoLibreProject {
    return this.project.read() as unknown as GeoLibreProject;
  }

  /**
   * Start (or restart, after a reconnect) the sync handshake. The document is
   * kept across reconnects, so edits made while offline reach the session.
   */
  start(): void {
    this.assembler.forget(REMOTE_ORIGIN);
    const stateVector = this.crdt.Y.encodeStateVector(this.project.doc);
    if (this.host.useBinary?.() && this.host.sendBinary) {
      this.host.sendBinary(this.crdt.encodeClientBinaryDocSync(stateVector));
      return;
    }
    const vector = this.crdt.encodeBase64(stateVector);
    this.host.send({ type: "doc-sync", stateVector: vector });
  }

  /**
   * Handle a binary `crdt-bin-v1` relay frame. Returns true when consumed.
   */
  handleBinary(data: Uint8Array): boolean {
    if (this.destroyed) return false;
    const decoded = this.crdt.decodeBinaryServerFrame(data);
    if (!decoded.ok) {
      this.resync();
      return true;
    }
    if (decoded.frame.type === "doc-update") {
      this.applyRemoteUpdate(decoded.frame);
      return true;
    }
    void this.finishSync(decoded.frame.stateVector);
    return true;
  }

  /**
   * Handle a relay frame. Returns true when the frame belonged to the
   * document protocol (and was consumed here).
   */
  handle(message: ServerMessage): boolean {
    if (this.destroyed) return false;
    if (message.type === "doc-update") {
      // Frames from different origins never interleave mid-update (the relay
      // sends each update's chunks back to back), so one stream suffices.
      this.applyRemoteUpdate(message);
      return true;
    }
    if (message.type === "doc-synced") {
      void this.finishSync(message.stateVector);
      return true;
    }
    if (message.type === "error") {
      if (message.code === "resync") {
        this.resync();
        return true;
      }
      // The relay also says forbidden for host-only actions and view-only
      // comments; only a refusal that can concern our updates resets.
      if (
        message.code === "forbidden" &&
        this.synced &&
        Date.now() - this.lastSentAt < REFUSAL_WINDOW_MS
      ) {
        // Our document holds an update the relay refused, which would block
        // every later one; start over from the relay's copy.
        this.reset();
        return false;
      }
      if (message.code === "too-large") this.paused = true;
    }
    return false;
  }

  /**
   * Record a local edit: only what changed since `base` (the project the
   * store last took from the document) is written, so a peer's edit that
   * arrived in the meantime is kept. Concurrent writes to the same feature
   * against an outdated observed version are preserved as feature conflicts
   * rather than silently overwriting the shared value (#4184).
   */
  pushLocal(project: GeoLibreProject, base: GeoLibreProject | null): boolean {
    if (!this.synced || this.paused || this.destroyed || !this.host.canEdit()) return false;
    // Without a base the store has not yet taken the session's project (or
    // seeded it), so there is nothing to diff a local edit against.
    if (!base) return false;
    const author = this.host.getAuthor?.() ?? undefined;
    const result = this.project.writeChanges(
      project as unknown as Crdt.ProjectRecord,
      base as unknown as Crdt.ProjectRecord,
      LOCAL_ORIGIN,
      {
        ignore: LOCAL_ONLY_KEYS,
        ...(author ? { author } : {}),
        observedVersions: this.observedVersions,
      },
    );
    this.observedVersions = result.nextObservedVersions;
    if (result.conflictsDetected > 0) {
      // A local feature write hit a concurrent peer write and was preserved as
      // a conflict without replacing the shared feature; reconcile the store
      // to the shared value so it stays in sync until explicitly resolved.
      this.pendingRemoteApply = true;
      this.scheduleApply(0, true);
    }
    this.emitConflicts();
    return true;
  }

  /** Return all currently unresolved feature-level conflicts in the document (#4184). */
  getFeatureConflicts(): Crdt.FeatureConflict[] {
    if (this.destroyed) return [];
    return this.project.getFeatureConflicts();
  }

  /**
   * Resolve an active feature-level conflict with an explicit user choice and
   * propagate the chosen version to all participants (#4184).
   */
  resolveFeatureConflict(
    layerId: string,
    featureKey: string,
    resolution: Crdt.FeatureConflictResolution,
    now?: number,
  ): Crdt.FeatureConflictResolutionResult {
    if (!this.synced || this.paused || this.destroyed || !this.host.canEdit()) {
      return { resolved: false, reason: "invalid-choice" };
    }
    const author = this.host.getAuthor?.();
    if (!author) {
      return { resolved: false, reason: "invalid-choice" };
    }
    const result = this.project.resolveFeatureConflict(
      layerId,
      featureKey,
      resolution,
      author,
      CONFLICT_RESOLVE_ORIGIN,
      now,
    );
    if (result.resolved) {
      if (this.host.isLocalPending?.()) this.scheduleApply(0);
      else this.applyNow();
    } else {
      this.emitConflicts(true);
    }
    return result;
  }

  canUndo(): boolean {
    return this.host.canEdit() && this.undoManager.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.host.canEdit() && this.undoManager.redoStack.length > 0;
  }

  private flushPendingRemoteApply(): void {
    if (!this.pendingRemoteApply || this.destroyed) return;
    if (this.applyTimer) {
      clearTimeout(this.applyTimer);
      this.applyTimer = null;
    }
    this.applyNow();
  }

  undo(): void {
    if (!this.canUndo()) return;
    this.flushPendingRemoteApply();
    this.undoManager.undo();
  }

  redo(): void {
    if (!this.canRedo()) return;
    this.flushPendingRemoteApply();
    this.undoManager.redo();
  }

  /** Stop syncing and release the document. */
  destroy(): void {
    this.destroyed = true;
    if (this.applyTimer) clearTimeout(this.applyTimer);
    this.detach();
    this.undoManager.destroy();
    this.project.destroy();
    this.project.doc.destroy();
  }

  private attach(project: Crdt.ProjectDoc): Crdt.Y.UndoManager {
    const undoManager = this.crdt.createLocalUndoManager(project, LOCAL_ORIGIN);
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE_ORIGIN) return;
      // Local edits, the seed and undo/redo steps all go to the relay.
      if (!this.paused) this.sendUpdate(update);
      // An undo/redo step changed the document, not the store: apply it.
      if (origin === undoManager) this.scheduleApply(0);
    };
    project.doc.on("update", onUpdate);
    const notify = () => this.host.onHistoryChange?.();
    undoManager.on("stack-item-added", notify);
    undoManager.on("stack-item-popped", notify);
    undoManager.on("stack-cleared", notify);
    this.detach = () => {
      project.doc.off("update", onUpdate);
      undoManager.off("stack-item-added", notify);
      undoManager.off("stack-item-popped", notify);
      undoManager.off("stack-cleared", notify);
    };
    return undoManager;
  }

  private sendUpdate(update: Uint8Array): void {
    this.lastSentAt = Date.now();
    if (this.host.useBinary?.() && this.host.sendBinary) {
      for (const frame of this.crdt.clientBinaryDocUpdateFrames(
        update,
        () => `u${++this.chunkCounter}`,
      )) {
        this.host.sendBinary(frame);
      }
      return;
    }
    for (const frame of this.crdt.splitUpdate(update, () => `u${++this.chunkCounter}`)) {
      this.host.send({ type: "doc-update", ...frame });
    }
  }

  private async finishSync(relayVector: string | Uint8Array): Promise<void> {
    const vector =
      relayVector instanceof Uint8Array ? relayVector : this.crdt.decodeBase64(relayVector);
    const firstSync = !this.synced;
    this.synced = true;
    if (vector && this.host.canEdit() && !this.paused) {
      // Whatever the relay lacks: edits made offline, or nothing.
      const missing = this.crdt.Y.encodeStateAsUpdate(this.project.doc, vector);
      if (missing.length > 2) this.sendUpdate(missing);
    }
    if (this.project.isEmpty()) {
      if (firstSync && this.host.isHost() && this.host.canEdit()) {
        const project = this.project;
        const seed = await this.host.seedProject();
        // Left, or reset onto a fresh document, while the seed was built.
        if (this.destroyed || project !== this.project || !seed || !project.isEmpty()) return;
        // The host's own project becomes the session's, comments included
        // (later writes leave comments to the relay).
        const ignore = new Set(LOCAL_ONLY_KEYS);
        ignore.delete("comments");
        this.project.write(seed as unknown as Crdt.ProjectRecord, SEED_ORIGIN, { ignore });
        this.observedVersions = this.project.captureObservedFeatureVersions();
        this.initialApplied = true;
      }
      this.emitConflicts();
      this.host.onHistoryChange?.();
      return;
    }
    this.pendingRemoteApply = true;
    this.applyNow();
    this.host.onHistoryChange?.();
  }

  private emitConflicts(force = false): void {
    if (this.destroyed) return;
    const conflicts = this.project.getFeatureConflicts();
    const sig = conflicts
      .map(
        (c) =>
          `${c.id}:${JSON.stringify(c.layerName)}:${JSON.stringify(c.featureId)}:${JSON.stringify(c.currentFeature)}:${c.versions
            .map((v) => `${v.versionId}:${v.timestamp}:${JSON.stringify(v.author.displayName)}`)
            .join(",")}`,
      )
      .join("|");
    if (!force && sig === this.lastConflictSig) return;
    this.lastConflictSig = sig;
    this.host.onConflictsChange?.(conflicts);
  }

  private scheduleApply(delay = this.host.applyDelayMs ?? 30, replace = false): void {
    if (this.applyTimer) {
      if (!replace) return;
      clearTimeout(this.applyTimer);
      this.applyTimer = null;
    }
    this.applyTimer = setTimeout(() => {
      this.applyTimer = null;
      if (!this.destroyed) this.applyNow();
    }, delay);
  }

  private applyNow(): void {
    if (this.project.isEmpty()) return;
    const initial = !this.initialApplied;
    if (!initial && this.host.isLocalPending?.()) {
      this.scheduleApply(LOCAL_PENDING_RETRY_MS);
      return;
    }
    this.initialApplied = true;
    const localHistoryOnly = !initial && !this.pendingRemoteApply;
    this.pendingRemoteApply = false;
    this.observedVersions = this.project.captureObservedFeatureVersions();
    this.host.applyProject(this.read(), initial, localHistoryOnly);
    this.emitConflicts();
  }

  private applyRemoteUpdate(frame: {
    update: string | Uint8Array;
    chunk?: { id: string; index: number; count: number };
  }): void {
    const result = this.assembler.push(REMOTE_ORIGIN, frame);
    if (result.status === "complete") {
      if (this.synced && this.applyTimer && !this.pendingRemoteApply) {
        clearTimeout(this.applyTimer);
        this.applyTimer = null;
        this.applyNow();
      }
      try {
        this.crdt.Y.applyUpdate(this.project.doc, result.update, REMOTE_ORIGIN);
      } catch {
        this.resync();
        return;
      }
      if (this.synced) {
        this.pendingRemoteApply = true;
        this.emitConflicts();
        this.scheduleApply();
      }
    } else if (result.status === "error") {
      this.resync();
    }
  }

  private resync(): void {
    this.assembler.forget(REMOTE_ORIGIN);
    this.start();
  }

  /** Throw the document away and sync a fresh one from the relay. */
  private reset(): void {
    this.detach();
    this.undoManager.destroy();
    this.project.destroy();
    this.project.doc.destroy();
    this.project = new this.crdt.ProjectDoc(new this.crdt.Y.Doc());
    this.undoManager = this.attach(this.project);
    this.synced = false;
    this.observedVersions = {};
    this.emitConflicts(true);
    this.host.onHistoryChange?.();
    this.start();
  }
}
