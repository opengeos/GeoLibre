import { parseProject, type GeoLibreProject } from "@geolibre/core";

const DB_NAME = "geolibre-project-history";
const DB_VERSION = 2;
const STORE_NAME = "snapshots";
const METADATA_STORE_NAME = "snapshot-metadata";
const MAX_SNAPSHOTS = 20;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/**
 * Largest serialized project autosave keeps. Above it a snapshot is skipped
 * ("too-large") and the status bar shows autosave as paused.
 */
export const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;

export interface ProjectHistorySnapshot {
  id: string;
  createdAt: string;
  content: string;
  size: number;
  name: string;
  layerCount: number;
  basemap: string;
  camera: GeoLibreProject["mapView"];
  contentHash?: string;
  projectKey?: string;
}

type ProjectHistoryMetadata = Omit<ProjectHistorySnapshot, "content">;

function snapshotMetadata(snapshot: ProjectHistorySnapshot): ProjectHistoryMetadata {
  return {
    id: snapshot.id,
    createdAt: snapshot.createdAt,
    size: snapshot.size,
    name: snapshot.name,
    layerCount: snapshot.layerCount,
    basemap: snapshot.basemap,
    camera: snapshot.camera,
    contentHash: snapshot.contentHash,
    projectKey: snapshot.projectKey,
  };
}

function available(): boolean {
  return typeof indexedDB !== "undefined";
}

/** Another tab holds an older version of the database open. Transient. */
class ProjectHistoryBlockedError extends Error {}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    let settled = false;
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
      if (!request.result.objectStoreNames.contains(METADATA_STORE_NAME)) {
        const metadataStore = request.result.createObjectStore(METADATA_STORE_NAME, {
          keyPath: "id",
        });
        if (request.transaction && request.result.objectStoreNames.contains(STORE_NAME)) {
          const cursorRequest = request.transaction.objectStore(STORE_NAME).openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            metadataStore.put(snapshotMetadata(cursor.value as ProjectHistorySnapshot));
            cursor.continue();
          };
        }
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      resolve(db);
    };
    request.onerror = () =>
      rejectOnce(request.error ?? new Error("Could not open project history."));
    request.onblocked = () =>
      rejectOnce(
        new ProjectHistoryBlockedError(
          "Project history is blocked by another GeoLibre tab. Close or reload other tabs and try again.",
        ),
      );
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Project history request failed."));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Project history transaction failed."));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Project history transaction was aborted."));
  });
}

/**
 * Whether this browser lets the app keep project history at all.
 *
 * False when IndexedDB is missing or refuses to open — a private window in some
 * browsers, site data blocked by policy, a storage failure — in which case
 * autosave can never write a snapshot and crash recovery has nothing to offer.
 * A database merely blocked by another tab's upgrade counts as available: that
 * clears once the other tab closes.
 *
 * Returns:
 *   Whether the project history database can be opened.
 */
export async function probeProjectHistoryStorage(): Promise<boolean> {
  if (!available()) return false;
  try {
    const db = await openDatabase();
    db.close();
    return true;
  } catch (error) {
    return error instanceof ProjectHistoryBlockedError;
  }
}

export async function listProjectSnapshots(projectKey?: string): Promise<ProjectHistorySnapshot[]> {
  if (!available()) return [];
  const db = await openDatabase();
  try {
    const transaction = db.transaction(STORE_NAME, "readonly");
    const snapshots = await requestResult(
      transaction.objectStore(STORE_NAME).getAll() as IDBRequest<ProjectHistorySnapshot[]>,
    );
    return snapshots
      .filter((snapshot) => projectKey === undefined || snapshot.projectKey === projectKey)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } finally {
    db.close();
  }
}

async function listProjectSnapshotMetadata(): Promise<ProjectHistoryMetadata[]> {
  if (!available()) return [];
  const db = await openDatabase();
  try {
    const transaction = db.transaction(METADATA_STORE_NAME, "readonly");
    const entries = await requestResult(
      transaction.objectStore(METADATA_STORE_NAME).getAll() as IDBRequest<ProjectHistoryMetadata[]>,
    );
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } finally {
    db.close();
  }
}

export type AddProjectSnapshotResult = "added" | "duplicate" | "too-large";

export interface RecordProjectSnapshotResult {
  result: AddProjectSnapshotResult;
  /** The stored (or matching latest duplicate) snapshot id when available. */
  snapshotId?: string;
}

function hashContent(content: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < content.length; index += 1) {
    hash ^= content.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function createSnapshotId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}

export async function recordProjectSnapshot(
  content: string,
  projectKey?: string,
  createdAt = new Date().toISOString(),
): Promise<RecordProjectSnapshotResult> {
  if (!available()) return { result: "duplicate" };
  const size = new Blob([content]).size;
  if (size > MAX_SNAPSHOT_BYTES) {
    console.warn(
      `Project autosave skipped: snapshot is ${size} bytes, above the ${MAX_SNAPSHOT_BYTES}-byte limit.`,
    );
    return { result: "too-large" };
  }
  const project = parseProject(content);
  const contentHash = hashContent(content);
  const existing = await listProjectSnapshotMetadata();
  const latestForKey =
    projectKey === undefined
      ? existing[0]
      : existing.find((entry) => entry.projectKey === projectKey);
  if (latestForKey?.contentHash === contentHash) {
    return { result: "duplicate", snapshotId: latestForKey.id };
  }
  const snapshot: ProjectHistorySnapshot = {
    id: createSnapshotId(),
    createdAt,
    content,
    size,
    name: project.name,
    layerCount: project.layers.length,
    basemap: project.basemapStyleUrl,
    camera: project.mapView,
    contentHash,
    projectKey,
  };
  const retained = [snapshot, ...existing];
  let total = 0;
  const keepIds = new Set<string>();
  for (const entry of retained) {
    if (keepIds.size >= MAX_SNAPSHOTS || total + entry.size > MAX_TOTAL_BYTES) break;
    keepIds.add(entry.id);
    total += entry.size;
  }
  const db = await openDatabase();
  try {
    const transaction = db.transaction([STORE_NAME, METADATA_STORE_NAME], "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const metadataStore = transaction.objectStore(METADATA_STORE_NAME);
    store.put(snapshot);
    metadataStore.put(snapshotMetadata(snapshot));
    existing
      .filter((entry) => !keepIds.has(entry.id))
      .forEach((entry) => {
        store.delete(entry.id);
        metadataStore.delete(entry.id);
      });
    await transactionDone(transaction);
    return { result: "added", snapshotId: snapshot.id };
  } finally {
    db.close();
  }
}

export async function addProjectSnapshot(
  content: string,
  projectKey?: string,
  createdAt = new Date().toISOString(),
): Promise<AddProjectSnapshotResult> {
  const { result } = await recordProjectSnapshot(content, projectKey, createdAt);
  return result;
}

export async function deleteProjectSnapshot(id: string): Promise<void> {
  if (!available()) return;
  const db = await openDatabase();
  try {
    const transaction = db.transaction([STORE_NAME, METADATA_STORE_NAME], "readwrite");
    transaction.objectStore(STORE_NAME).delete(id);
    transaction.objectStore(METADATA_STORE_NAME).delete(id);
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}

export async function clearProjectSnapshots(): Promise<void> {
  if (!available()) return;
  const db = await openDatabase();
  try {
    const transaction = db.transaction([STORE_NAME, METADATA_STORE_NAME], "readwrite");
    transaction.objectStore(STORE_NAME).clear();
    transaction.objectStore(METADATA_STORE_NAME).clear();
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}
