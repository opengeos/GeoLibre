import { parseProject, serializeProject, type GeoLibreProject } from "@geolibre/core";
import {
  EMBEDDED_RASTER_KEY,
  embeddedRasterSize,
  MAX_EMBEDDED_RASTER_BYTES,
  withoutEmbeddedProjectRaster,
} from "@geolibre/plugins/raster-layer-sync";

const DB_NAME = "geolibre-project-history";
const DB_VERSION = 3;
const STORE_NAME = "snapshots";
const METADATA_STORE_NAME = "snapshot-metadata";
const RASTER_STORE_NAME = "snapshot-rasters";
const MAX_SNAPSHOTS = 20;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
// Base64 expands 64 MiB to about 85.3 MiB. Allow for per-file padding.
const MAX_RASTER_HISTORY_BYTES = 86 * 1024 * 1024;
/**
 * Largest serialized project autosave keeps before counting embedded GeoTIFFs.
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

interface RasterReference {
  id: string;
  size: number;
}

interface StoredRaster extends RasterReference {
  data: string;
}

type StoredSnapshot = ProjectHistorySnapshot & {
  rasterLayers?: Record<string, RasterReference>;
};
type ProjectHistoryMetadata = Omit<StoredSnapshot, "content">;

function snapshotMetadata(snapshot: StoredSnapshot): ProjectHistoryMetadata {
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
    rasterLayers: snapshot.rasterLayers,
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
      if (!request.result.objectStoreNames.contains(RASTER_STORE_NAME)) {
        request.result.createObjectStore(RASTER_STORE_NAME, { keyPath: "id" });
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
            metadataStore.put(snapshotMetadata(cursor.value as StoredSnapshot));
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
    const transaction = db.transaction([STORE_NAME, RASTER_STORE_NAME], "readonly");
    const snapshots = await requestResult(
      transaction.objectStore(STORE_NAME).getAll() as IDBRequest<StoredSnapshot[]>,
    );
    const selected = snapshots
      .filter((snapshot) => projectKey === undefined || snapshot.projectKey === projectKey)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const ids = referencedRasterIds(selected);
    const store = transaction.objectStore(RASTER_STORE_NAME);
    const rasters = new Map(
      await Promise.all(
        [...ids].map(async (id) => {
          const raster = (await requestResult(store.get(id))) as StoredRaster | undefined;
          if (!raster) throw new Error("Project history raster is missing.");
          return [id, raster.data] as const;
        }),
      ),
    );
    return selected.map(({ rasterLayers, ...snapshot }) => {
      if (!rasterLayers) return snapshot;
      return {
        ...snapshot,
        // History lists use metadata. Reassemble the full project only when
        // a caller opens or compares this particular snapshot.
        get content() {
          const project = parseProject(snapshot.content);
          for (const layer of project.layers) {
            const ref = Object.hasOwn(rasterLayers, layer.id) ? rasterLayers[layer.id] : undefined;
            if (ref) layer.metadata[EMBEDDED_RASTER_KEY] = rasters.get(ref.id);
          }
          return serializeProject(project);
        },
      };
    });
  } finally {
    db.close();
  }
}

function referencedRasterIds(entries: readonly ProjectHistoryMetadata[]): Set<string> {
  return new Set(
    entries.flatMap((entry) => Object.values(entry.rasterLayers ?? {}).map(({ id }) => id)),
  );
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
  if (size > MAX_SNAPSHOT_BYTES + MAX_RASTER_HISTORY_BYTES) return { result: "too-large" };
  const db = await openDatabase();
  try {
    const contentHash = hashContent(content);
    const readMetadata = (transaction: IDBTransaction) =>
      requestResult(
        transaction.objectStore(METADATA_STORE_NAME).getAll() as IDBRequest<
          ProjectHistoryMetadata[]
        >,
      );
    const matchingSnapshot = (entries: ProjectHistoryMetadata[]) =>
      entries
        .filter((entry) => projectKey === undefined || entry.projectKey === projectKey)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

    const latest = matchingSnapshot(await readMetadata(db.transaction(METADATA_STORE_NAME)));
    if (latest?.contentHash === contentHash) {
      return { result: "duplicate", snapshotId: latest.id };
    }

    const project = parseProject(content);
    const attachments = project.layers.flatMap((layer) => {
      const data = layer.metadata[EMBEDDED_RASTER_KEY];
      const size = embeddedRasterSize(layer);
      return typeof data === "string" && size > 0 ? [{ layerId: layer.id, data, size }] : [];
    });
    const rawRasterBytes = attachments.reduce((total, attachment) => total + attachment.size, 0);
    const rasterTextBytes = attachments.reduce(
      (total, attachment) => total + attachment.data.length,
      0,
    );
    if (rawRasterBytes > MAX_EMBEDDED_RASTER_BYTES || size - rasterTextBytes > MAX_SNAPSHOT_BYTES) {
      console.warn("Project autosave skipped: snapshot exceeds the project or raster budget.");
      return { result: "too-large" };
    }
    const rasters = new Map<string, StoredRaster>();
    const rasterLayers = Object.fromEntries(
      await Promise.all(
        attachments.map(async ({ layerId, data }) => {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
          const id = Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
          const ref = { id, size: data.length };
          rasters.set(id, { ...ref, data });
          return [layerId, ref] as const;
        }),
      ),
    );
    const compactContent =
      attachments.length > 0
        ? serializeProject({ ...project, layers: project.layers.map(withoutEmbeddedProjectRaster) })
        : content;
    const compactSize = new Blob([compactContent]).size;
    if (compactSize > MAX_SNAPSHOT_BYTES) return { result: "too-large" };

    const snapshot: StoredSnapshot = {
      id: createSnapshotId(),
      createdAt,
      content: compactContent,
      size: compactSize,
      name: project.name,
      layerCount: project.layers.length,
      basemap: project.basemapStyleUrl,
      camera: project.mapView,
      contentHash,
      projectKey,
      ...(attachments.length > 0 ? { rasterLayers } : {}),
    };
    // Read retention metadata and commit its changes in one transaction so
    // tabs never prune a raster another tab just linked to a snapshot.
    const transaction = db.transaction(
      [STORE_NAME, METADATA_STORE_NAME, RASTER_STORE_NAME],
      "readwrite",
    );
    const done = transactionDone(transaction);
    const existing = (await readMetadata(transaction)).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const currentLatest = matchingSnapshot(existing);
    if (currentLatest?.contentHash === contentHash) {
      await done;
      return { result: "duplicate", snapshotId: currentLatest.id };
    }
    const newest = new Map<string | undefined, ProjectHistoryMetadata>();
    const older: ProjectHistoryMetadata[] = [];
    for (const entry of [snapshot, ...existing]) {
      if (newest.has(entry.projectKey)) older.push(entry);
      else newest.set(entry.projectKey, entry);
    }
    const keepIds = new Set<string>();
    const keepRasters = new Set<string>();
    let total = 0;
    let totalRasterBytes = 0;
    for (const entry of [...newest.values(), ...older]) {
      const newRasters = new Map(
        Object.values(entry.rasterLayers ?? {})
          .filter(({ id }) => !keepRasters.has(id))
          .map((ref) => [ref.id, ref.size]),
      );
      const rasterBytes = [...newRasters.values()].reduce((sum, bytes) => sum + bytes, 0);
      if (keepIds.size >= MAX_SNAPSHOTS || total + entry.size > MAX_TOTAL_BYTES) break;
      if (totalRasterBytes + rasterBytes > MAX_RASTER_HISTORY_BYTES) {
        // Decline a new autosave if keeping it would erase the latest recovery
        // point of another project solely due to the raster storage budget.
        if (newest.get(entry.projectKey)?.id === entry.id) {
          await done;
          return { result: "too-large" };
        }
        continue;
      }
      keepIds.add(entry.id);
      for (const id of newRasters.keys()) keepRasters.add(id);
      total += entry.size;
      totalRasterBytes += rasterBytes;
    }
    const store = transaction.objectStore(STORE_NAME);
    const metadataStore = transaction.objectStore(METADATA_STORE_NAME);
    const rasterStore = transaction.objectStore(RASTER_STORE_NAME);
    const existingRasters = referencedRasterIds(existing);
    for (const [id, raster] of rasters) {
      if (!existingRasters.has(id)) rasterStore.put(raster);
    }
    store.put(snapshot);
    metadataStore.put(snapshotMetadata(snapshot));
    for (const entry of existing) {
      if (keepIds.has(entry.id)) continue;
      store.delete(entry.id);
      metadataStore.delete(entry.id);
    }
    for (const id of existingRasters) {
      if (!keepRasters.has(id)) rasterStore.delete(id);
    }
    await done;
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
    const transaction = db.transaction(
      [STORE_NAME, METADATA_STORE_NAME, RASTER_STORE_NAME],
      "readwrite",
    );
    const done = transactionDone(transaction);
    const metadata = transaction.objectStore(METADATA_STORE_NAME);
    const entries = (await requestResult(metadata.getAll())) as ProjectHistoryMetadata[];
    const remaining = referencedRasterIds(entries.filter((entry) => entry.id !== id));
    const removed = entries.find((entry) => entry.id === id);
    for (const { id: rasterId } of Object.values(removed?.rasterLayers ?? {})) {
      if (!remaining.has(rasterId)) transaction.objectStore(RASTER_STORE_NAME).delete(rasterId);
    }
    transaction.objectStore(STORE_NAME).delete(id);
    metadata.delete(id);
    await done;
  } finally {
    db.close();
  }
}

export async function clearProjectSnapshots(): Promise<void> {
  if (!available()) return;
  const db = await openDatabase();
  try {
    const transaction = db.transaction(
      [STORE_NAME, METADATA_STORE_NAME, RASTER_STORE_NAME],
      "readwrite",
    );
    transaction.objectStore(RASTER_STORE_NAME).clear();
    transaction.objectStore(STORE_NAME).clear();
    transaction.objectStore(METADATA_STORE_NAME).clear();
    await transactionDone(transaction);
  } finally {
    db.close();
  }
}
