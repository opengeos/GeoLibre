import { parseProject, type GeoLibreProject } from "@geolibre/core";
import {
  EMBEDDED_RASTER_KEY,
  type ProjectRasterAttachment,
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
 * Largest serialized project autosave keeps, not counting embedded GeoTIFFs.
 * Above it a snapshot is skipped ("too-large") and the status bar shows
 * autosave as paused.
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
  /**
   * Embedded GeoTIFFs by layer id. `content` never holds their bytes; use
   * {@link loadProjectSnapshot} to get the project with its rasters attached.
   */
  rasterLayers?: Record<string, RasterReference>;
}

/** A GeoTIFF kept once in the raster store, however many snapshots use it. */
interface RasterReference {
  id: string;
  /** Length of the base64 text. */
  size: number;
}

interface StoredRaster extends RasterReference {
  data: string;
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

/**
 * Parse a snapshot and attach the GeoTIFFs history stored for it.
 *
 * A raster that is missing or unreadable is left out rather than failing the
 * whole snapshot; its layer then reports that it could not be restored.
 *
 * @param snapshot - A listed snapshot.
 * @returns The project, ready to load.
 */
export async function loadProjectSnapshot(
  snapshot: ProjectHistorySnapshot,
): Promise<GeoLibreProject> {
  const project = parseProject(snapshot.content);
  const refs = new Map(Object.entries(snapshot.rasterLayers ?? {}));
  if (refs.size === 0 || !available()) return project;
  try {
    const db = await openDatabase();
    try {
      const store = db.transaction(RASTER_STORE_NAME, "readonly").objectStore(RASTER_STORE_NAME);
      const rasters = new Map(
        await Promise.all(
          [...new Set([...refs.values()].map(({ id }) => id))].map(
            async (id) =>
              [id, (await requestResult(store.get(id))) as StoredRaster | undefined] as const,
          ),
        ),
      );
      project.layers = project.layers.map((layer) => {
        const data = rasters.get(refs.get(layer.id)?.id ?? "")?.data;
        return data === undefined
          ? layer
          : { ...layer, metadata: { ...layer.metadata, [EMBEDDED_RASTER_KEY]: data } };
      });
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn("Could not read the rasters of a project snapshot.", error);
  }
  return project;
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

/** The last reference made for each layer, so unchanged bytes are digested once. */
const rasterReferences = new Map<string, { data: string; ref: RasterReference }>();

/** Digest each attachment into a content-addressed reference, reusing earlier digests. */
async function referenceRasters(
  attachments: readonly ProjectRasterAttachment[],
): Promise<Record<string, RasterReference>> {
  const refs = await Promise.all(
    attachments.map(async ({ layerId, data }) => {
      const known = rasterReferences.get(layerId);
      if (known?.data === data) return [layerId, known.ref] as const;
      let id: string;
      // Web Crypto is missing on plain-http hosts. A random id only costs
      // deduplication across sessions there.
      if (globalThis.crypto?.subtle) {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
        id = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
          "",
        );
      } else {
        id = createSnapshotId();
      }
      return [layerId, { id, size: data.length }] as const;
    }),
  );
  // Rebuilt each time so a removed raster's text is not kept alive here.
  rasterReferences.clear();
  refs.forEach(([layerId, ref], index) =>
    rasterReferences.set(layerId, { data: attachments[index].data, ref }),
  );
  return Object.fromEntries(refs);
}

/** Sum the stored size of a set of references, counting each raster once. */
function rasterBytes(refs: Iterable<RasterReference>): number {
  let total = 0;
  for (const size of new Map([...refs].map((ref) => [ref.id, ref.size])).values()) total += size;
  return total;
}

const rasterRefs = (entry: ProjectHistoryMetadata) => Object.values(entry.rasterLayers ?? {});

/** Pick the newest entry of a project (or of all projects without a key). */
function latestEntry(
  entries: readonly ProjectHistoryMetadata[],
  projectKey: string | undefined,
): ProjectHistoryMetadata | undefined {
  return entries.find((entry) => projectKey === undefined || entry.projectKey === projectKey);
}

/** Read every snapshot's metadata, newest first. */
async function readMetadata(transaction: IDBTransaction): Promise<ProjectHistoryMetadata[]> {
  const entries = await requestResult(
    transaction.objectStore(METADATA_STORE_NAME).getAll() as IDBRequest<ProjectHistoryMetadata[]>,
  );
  return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Store an autosave, then prune history back to its limits.
 *
 * @param content - Serialized project, without embedded GeoTIFF bytes.
 * @param projectKey - Identity of the project the snapshot belongs to.
 * @param createdAt - When the snapshot was captured, which may be earlier than
 *   a snapshot that finished serializing first.
 * @param attachments - The project's embedded GeoTIFFs.
 * @returns Whether the snapshot was stored, and the id that now represents it.
 */
export async function recordProjectSnapshot(
  content: string,
  projectKey?: string,
  createdAt = new Date().toISOString(),
  attachments: readonly ProjectRasterAttachment[] = [],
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
  const rasterLayers = await referenceRasters(attachments);
  const contentHash = hashContent(
    attachments.length > 0 ? content + JSON.stringify(rasterLayers) : content,
  );
  const db = await openDatabase();
  try {
    // Read retention metadata and commit its changes in one transaction so
    // tabs never prune a raster another tab just linked to a snapshot.
    const transaction = db.transaction(
      [STORE_NAME, METADATA_STORE_NAME, RASTER_STORE_NAME],
      "readwrite",
    );
    const done = transactionDone(transaction);
    // Observed below on success. Without this, a failed read would also leave
    // `done` rejecting with nobody listening.
    done.catch(() => {});
    const existing = await readMetadata(transaction);
    const latest = latestEntry(existing, projectKey);
    if (latest?.contentHash === contentHash) {
      await done;
      return { result: "duplicate", snapshotId: latest.id };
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
      ...(attachments.length > 0 ? { rasterLayers } : {}),
    };
    // The newest entry of each project is its recovery point, so those are kept
    // before any older entry.
    const newestPerProject = (entries: readonly ProjectHistoryMetadata[]) => {
      const newest = new Map<string | undefined, ProjectHistoryMetadata>();
      for (const entry of entries) {
        if (!newest.has(entry.projectKey)) newest.set(entry.projectKey, entry);
      }
      return newest;
    };
    const others = [...newestPerProject(existing).values()].filter(
      (entry) => entry.projectKey !== projectKey,
    );
    if (
      attachments.length > 0 &&
      rasterBytes([...rasterRefs(snapshot), ...others.flatMap(rasterRefs)]) >
        MAX_RASTER_HISTORY_BYTES
    ) {
      // Other projects' recovery points use the space. Keep them, and still
      // protect this project's other edits.
      console.warn("Project autosave left out local rasters: the raster allowance is used up.");
      delete snapshot.rasterLayers;
    }

    const ordered = [snapshotMetadata(snapshot), ...existing].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    const newest = new Set(newestPerProject(ordered).values());
    const keepIds = new Set<string>();
    const kept = new Map<string, RasterReference>();
    let total = 0;
    for (const entry of [...newest, ...ordered.filter((candidate) => !newest.has(candidate))]) {
      if (keepIds.size >= MAX_SNAPSHOTS || total + entry.size > MAX_TOTAL_BYTES) break;
      const refs = rasterRefs(entry);
      if (rasterBytes([...kept.values(), ...refs]) > MAX_RASTER_HISTORY_BYTES) continue;
      keepIds.add(entry.id);
      for (const ref of refs) kept.set(ref.id, ref);
      total += entry.size;
    }

    const store = transaction.objectStore(STORE_NAME);
    const metadataStore = transaction.objectStore(METADATA_STORE_NAME);
    const rasterStore = transaction.objectStore(RASTER_STORE_NAME);
    const storedRasters = referencedRasterIds(existing);
    if (keepIds.has(snapshot.id)) {
      for (const { layerId, data } of attachments) {
        const ref = snapshot.rasterLayers?.[layerId];
        if (!ref || storedRasters.has(ref.id)) continue;
        rasterStore.put({ ...ref, data } satisfies StoredRaster);
      }
      store.put(snapshot);
      metadataStore.put(snapshotMetadata(snapshot));
    }
    for (const entry of existing) {
      if (keepIds.has(entry.id)) continue;
      store.delete(entry.id);
      metadataStore.delete(entry.id);
    }
    for (const id of storedRasters) {
      if (!kept.has(id)) rasterStore.delete(id);
    }
    await done;
    // A late autosave can be older than everything history has room for. The
    // newer snapshot already covers it.
    return keepIds.has(snapshot.id)
      ? { result: "added", snapshotId: snapshot.id }
      : { result: "duplicate", snapshotId: latest?.id };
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
