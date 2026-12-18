/**
 * Managed local IndexedDB storage for Offline Data Packages (issue #4173).
 *
 * Keeps package metadata, sanitized offline `.geolibre.json` snapshots, and
 * cached raster/vector tile payloads completely separate from the existing
 * Offline Basemap cache (`geolibre-basemaps` / `offline-packages/`).
 */

import { parseProject, type GeoLibreProject, type LayerType } from "@geolibre/core";
import type {
  OfflinePackageSourceKind,
  OfflinePackageUnsupportedReason,
} from "./offline-data-package-planner";
import type { Bbox } from "./offline-tiles";

const DB_NAME = "geolibre-offline-packages";
const DB_VERSION = 1;
const PACKAGES_STORE = "packages";
const PROJECTS_STORE = "projects";
const TILES_STORE = "tiles";
const TILES_BY_PACKAGE_INDEX = "byPackage";

export interface OfflinePackageLayerRecord {
  id: string;
  name: string;
  type: LayerType;
  kind: OfflinePackageSourceKind;
  tileCount: number;
  failedTileCount: number;
  featureCount: number | null;
  bytes: number;
  clampedZoomRange?: { minZoom: number; maxZoom: number } | null;
  /** True when feature-service pagination hit a page/feature budget before the last page. */
  truncated?: boolean;
}

export interface OfflinePackageSkippedLayer {
  id: string;
  name: string;
  type: LayerType;
  reason: OfflinePackageUnsupportedReason;
}

export interface OfflinePackageFailedLayerSummary {
  id: string;
  name: string;
  /** Application-owned error code (never raw provider diagnostic text). */
  code: string;
}

export interface OfflineDataPackageSummary {
  id: string;
  name: string;
  projectName: string;
  createdAt: string;
  bbox: Bbox;
  areaKm2: number;
  minZoom?: number;
  maxZoom?: number;
  layerCount: number;
  layers: OfflinePackageLayerRecord[];
  skippedLayers: OfflinePackageSkippedLayer[];
  /** Requested layers that failed outright and could not be packaged. */
  failedLayers?: OfflinePackageFailedLayerSummary[];
  totalBytes: number;
  totalTiles: number;
  failedTileCount: number;
  /** Count of packaged feature layers truncated before the service reached its final page. */
  truncatedLayerCount?: number;
  credentialsRedactedCount: number;
}

export interface OfflinePackageTileEntry {
  key: string;
  packageId: string;
  layerId: string;
  z: number;
  x: number;
  y: number;
  data: ArrayBuffer;
  contentType?: string;
  bytes: number;
  /** True for confirmed empty tiles (e.g. HTTP 204) stored inside coverage. */
  empty?: boolean;
}

export interface OfflinePackageTileReadResult {
  data: ArrayBuffer;
  contentType?: string;
  /** True when the tile was explicitly packaged as an empty (e.g. HTTP 204) tile. */
  empty?: boolean;
}

export interface StoredOfflineDataPackage {
  summary: OfflineDataPackageSummary;
  project: GeoLibreProject;
  projectJson: string;
}

export interface OfflineDataPackageStorageBackend {
  isAvailable(): boolean;
  listSummaries(): Promise<OfflineDataPackageSummary[]>;
  getPackage(id: string): Promise<StoredOfflineDataPackage | null>;
  getTile(
    packageId: string,
    layerId: string,
    z: number,
    x: number,
    y: number,
  ): Promise<OfflinePackageTileReadResult | null>;
  savePackage(
    summary: OfflineDataPackageSummary,
    projectJson: string,
    tiles: readonly OfflinePackageTileEntry[],
    signal?: AbortSignal,
  ): Promise<void>;
  deletePackage(id: string): Promise<void>;
  renamePackage(id: string, name: string): Promise<OfflineDataPackageSummary | null>;
  close?(): void;
}

/** Custom MapLibre protocol scheme used to serve cached offline package tiles. */
export const OFFLINE_DATA_PACKAGE_PROTOCOL = "geolibre-offline-pkg";

/**
 * Build the MapLibre tile URL template for a packaged raster or vector tile
 * layer. Placeholders `{z}/{x}/{y}` stay literal for MapLibre expansion.
 */
export function offlineDataPackageTileUrl(packageId: string, layerId: string): string {
  return `${OFFLINE_DATA_PACKAGE_PROTOCOL}://tile/${encodeURIComponent(packageId)}/${encodeURIComponent(layerId)}/{z}/{x}/{y}`;
}

export interface ParsedOfflinePackageTileUrl {
  packageId: string;
  layerId: string;
  z: number;
  x: number;
  y: number;
}

const DECIMAL_DIGITS_RE = /^\d+$/;

/**
 * Parse a `geolibre-offline-pkg://tile/<packageId>/<layerId>/<z>/<x>/<y>` URL.
 * Returns null for malformed URLs, empty segments, or non-digit coordinates.
 */
export function parseOfflineDataPackageTileUrl(url: string): ParsedOfflinePackageTileUrl | null {
  const prefix = `${OFFLINE_DATA_PACKAGE_PROTOCOL}://tile/`;
  if (!url.startsWith(prefix)) return null;
  const rest = url.slice(prefix.length).split("?", 1)[0];
  const parts = rest.split("/");
  if (parts.length !== 5) return null;
  const [rawPackageId, rawLayerId, rawZ, rawX, rawY] = parts;
  let packageId: string;
  let layerId: string;
  try {
    packageId = decodeURIComponent(rawPackageId);
    layerId = decodeURIComponent(rawLayerId);
  } catch {
    return null;
  }
  if (!packageId || !layerId) return null;
  if (
    !DECIMAL_DIGITS_RE.test(rawZ) ||
    !DECIMAL_DIGITS_RE.test(rawX) ||
    !DECIMAL_DIGITS_RE.test(rawY)
  ) {
    return null;
  }
  const z = Number(rawZ);
  const x = Number(rawX);
  const y = Number(rawY);
  if (!Number.isSafeInteger(z) || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
    return null;
  }
  return { packageId, layerId, z, x, y };
}

/** Build the stable primary key for a cached package tile. */
export function offlinePackageTileKey(
  packageId: string,
  layerId: string,
  z: number,
  x: number,
  y: number,
): string {
  return `${packageId}/${layerId}/${z}/${x}/${y}`;
}

interface StoredProjectRow {
  id: string;
  content: string;
  bytes: number;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Offline package storage request failed."));
  });
}

function createStorageAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Offline package save cancelled.", "AbortError");
  }
  const error = new Error("Offline package save cancelled.");
  error.name = "AbortError";
  return error;
}

function transactionDone(transaction: IDBTransaction, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let abortedBySignal = false;
    const onAbort = () => {
      if (settled) return;
      abortedBySignal = true;
      try {
        transaction.abort();
      } catch {
        // Transaction may already be committing/finished; let its own events settle.
      }
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    transaction.oncomplete = () => {
      settled = true;
      cleanup();
      resolve();
    };
    transaction.onerror = () => {
      settled = true;
      cleanup();
      reject(
        abortedBySignal
          ? createStorageAbortError()
          : (transaction.error ?? new Error("Offline package storage transaction failed.")),
      );
    };
    transaction.onabort = () => {
      settled = true;
      cleanup();
      reject(
        abortedBySignal
          ? createStorageAbortError()
          : (transaction.error ?? new Error("Offline package storage transaction aborted.")),
      );
    };
  });
}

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
      const db = request.result;
      if (!db.objectStoreNames.contains(PACKAGES_STORE)) {
        db.createObjectStore(PACKAGES_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(PROJECTS_STORE)) {
        db.createObjectStore(PROJECTS_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(TILES_STORE)) {
        const tilesStore = db.createObjectStore(TILES_STORE, { keyPath: "key" });
        tilesStore.createIndex(TILES_BY_PACKAGE_INDEX, "packageId", { unique: false });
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
      rejectOnce(request.error ?? new Error("Could not open offline packages database."));
    request.onblocked = () =>
      rejectOnce(
        new Error(
          "Offline packages storage is blocked by another GeoLibre tab. Close or reload other tabs and try again.",
        ),
      );
  });
}

function sortSummariesNewestFirst(
  summaries: readonly OfflineDataPackageSummary[],
): OfflineDataPackageSummary[] {
  return [...summaries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function createIndexedDbBackend(): OfflineDataPackageStorageBackend {
  let cachedDbPromise: Promise<IDBDatabase> | null = null;
  let cachedDb: IDBDatabase | null = null;

  const resetConnection = (dbToClose?: IDBDatabase | null) => {
    const target = dbToClose ?? cachedDb;
    cachedDb = null;
    cachedDbPromise = null;
    if (target) {
      try {
        target.close();
      } catch {
        // Ignore close errors on already-closed connections.
      }
    }
  };

  const getDatabase = (): Promise<IDBDatabase> => {
    if (cachedDbPromise) return cachedDbPromise;
    const opening = openDatabase()
      .then((db) => {
        if (cachedDbPromise !== opening) {
          db.close();
          return db;
        }
        cachedDb = db;
        db.onversionchange = () => resetConnection(db);
        db.onclose = () => {
          if (cachedDb === db) {
            cachedDb = null;
            cachedDbPromise = null;
          }
        };
        return db;
      })
      .catch((error) => {
        if (cachedDbPromise === opening) {
          cachedDb = null;
          cachedDbPromise = null;
        }
        throw error;
      });
    cachedDbPromise = opening;
    return opening;
  };

  return {
    isAvailable(): boolean {
      return typeof indexedDB !== "undefined";
    },
    close(): void {
      resetConnection();
    },
    async listSummaries(): Promise<OfflineDataPackageSummary[]> {
      if (!this.isAvailable()) return [];
      const db = await getDatabase();
      const tx = db.transaction(PACKAGES_STORE, "readonly");
      const rows = (await requestResult(
        tx.objectStore(PACKAGES_STORE).getAll(),
      )) as OfflineDataPackageSummary[];
      return sortSummariesNewestFirst(rows);
    },
    async getPackage(id: string): Promise<StoredOfflineDataPackage | null> {
      if (!this.isAvailable()) return null;
      const db = await getDatabase();
      const tx = db.transaction([PACKAGES_STORE, PROJECTS_STORE], "readonly");
      const [summary, projectRow] = await Promise.all([
        requestResult(tx.objectStore(PACKAGES_STORE).get(id)) as Promise<
          OfflineDataPackageSummary | undefined
        >,
        requestResult(tx.objectStore(PROJECTS_STORE).get(id)) as Promise<
          StoredProjectRow | undefined
        >,
      ]);
      if (!summary || !projectRow) return null;
      return {
        summary,
        project: parseProject(projectRow.content),
        projectJson: projectRow.content,
      };
    },
    async getTile(
      packageId: string,
      layerId: string,
      z: number,
      x: number,
      y: number,
    ): Promise<OfflinePackageTileReadResult | null> {
      if (!this.isAvailable()) return null;
      const db = await getDatabase();
      const tx = db.transaction(TILES_STORE, "readonly");
      const key = offlinePackageTileKey(packageId, layerId, z, x, y);
      const row = (await requestResult(tx.objectStore(TILES_STORE).get(key))) as
        | OfflinePackageTileEntry
        | undefined;
      if (!row) return null;
      return {
        data: row.data instanceof ArrayBuffer ? row.data.slice(0) : new ArrayBuffer(0),
        contentType: row.contentType,
        empty: row.empty === true || row.bytes === 0,
      };
    },
    async savePackage(
      summary: OfflineDataPackageSummary,
      projectJson: string,
      tiles: readonly OfflinePackageTileEntry[],
      signal?: AbortSignal,
    ): Promise<void> {
      if (signal?.aborted) throw createStorageAbortError();
      if (!this.isAvailable()) {
        throw new Error("Local IndexedDB storage is unavailable in this browser context.");
      }
      const db = await getDatabase();
      if (signal?.aborted) throw createStorageAbortError();
      const tx = db.transaction([PACKAGES_STORE, PROJECTS_STORE, TILES_STORE], "readwrite");
      const packagesStore = tx.objectStore(PACKAGES_STORE);
      const projectsStore = tx.objectStore(PROJECTS_STORE);
      const tilesStore = tx.objectStore(TILES_STORE);

      packagesStore.put(summary);
      projectsStore.put({
        id: summary.id,
        content: projectJson,
        bytes: new TextEncoder().encode(projectJson).byteLength,
      } satisfies StoredProjectRow);
      for (const tile of tiles) {
        tilesStore.put(tile);
      }
      await transactionDone(tx, signal);
    },
    async deletePackage(id: string): Promise<void> {
      if (!this.isAvailable()) return;
      const db = await getDatabase();
      const tx = db.transaction([PACKAGES_STORE, PROJECTS_STORE, TILES_STORE], "readwrite");
      tx.objectStore(PACKAGES_STORE).delete(id);
      tx.objectStore(PROJECTS_STORE).delete(id);
      const tilesStore = tx.objectStore(TILES_STORE);
      const index = tilesStore.index(TILES_BY_PACKAGE_INDEX);
      const cursorRequest = index.openCursor(IDBKeyRange.only(id));
      await new Promise<void>((resolve, reject) => {
        cursorRequest.onsuccess = () => {
          const cursor = cursorRequest.result;
          if (!cursor) {
            resolve();
            return;
          }
          cursor.delete();
          cursor.continue();
        };
        cursorRequest.onerror = () =>
          reject(cursorRequest.error ?? new Error("Failed to remove packaged tiles."));
      });
      await transactionDone(tx);
    },
    async renamePackage(id: string, name: string): Promise<OfflineDataPackageSummary | null> {
      if (!this.isAvailable()) return null;
      const trimmed = name.trim();
      if (!trimmed) return null;
      const db = await getDatabase();
      const tx = db.transaction(PACKAGES_STORE, "readwrite");
      const store = tx.objectStore(PACKAGES_STORE);
      const existing = (await requestResult(store.get(id))) as
        | OfflineDataPackageSummary
        | undefined;
      if (!existing) return null;
      const updated: OfflineDataPackageSummary = { ...existing, name: trimmed };
      store.put(updated);
      await transactionDone(tx);
      return updated;
    },
  };
}

/**
 * In-memory storage backend for unit/component tests and non-IndexedDB runtimes.
 */
export function createMemoryOfflineDataPackageStorage(): OfflineDataPackageStorageBackend {
  const summaries = new Map<string, OfflineDataPackageSummary>();
  const projects = new Map<string, string>();
  const tiles = new Map<string, OfflinePackageTileEntry>();

  return {
    isAvailable(): boolean {
      return true;
    },
    async listSummaries(): Promise<OfflineDataPackageSummary[]> {
      return sortSummariesNewestFirst([...summaries.values()].map((s) => structuredClone(s)));
    },
    async getPackage(id: string): Promise<StoredOfflineDataPackage | null> {
      const summary = summaries.get(id);
      const projectJson = projects.get(id);
      if (!summary || !projectJson) return null;
      return {
        summary: structuredClone(summary),
        project: parseProject(projectJson),
        projectJson,
      };
    },
    async getTile(
      packageId: string,
      layerId: string,
      z: number,
      x: number,
      y: number,
    ): Promise<OfflinePackageTileReadResult | null> {
      const entry = tiles.get(offlinePackageTileKey(packageId, layerId, z, x, y));
      if (!entry) return null;
      return {
        data: entry.data.slice(0),
        contentType: entry.contentType,
        empty: entry.empty === true || entry.bytes === 0,
      };
    },
    async savePackage(
      summary: OfflineDataPackageSummary,
      projectJson: string,
      tileEntries: readonly OfflinePackageTileEntry[],
      signal?: AbortSignal,
    ): Promise<void> {
      if (signal?.aborted) throw createStorageAbortError();
      // Stage all clones before mutating in-memory maps so a detached tile
      // buffer or clone error never leaves a partially saved package behind.
      const stagedSummary = structuredClone(summary);
      const stagedTiles = tileEntries.map((tile) => ({
        ...tile,
        data: tile.data.slice(0),
      }));
      summaries.set(summary.id, stagedSummary);
      projects.set(summary.id, projectJson);
      for (const tile of stagedTiles) {
        tiles.set(tile.key, tile);
      }
    },
    async deletePackage(id: string): Promise<void> {
      summaries.delete(id);
      projects.delete(id);
      for (const [key, entry] of tiles.entries()) {
        if (entry.packageId === id) tiles.delete(key);
      }
    },
    async renamePackage(id: string, name: string): Promise<OfflineDataPackageSummary | null> {
      const trimmed = name.trim();
      const existing = summaries.get(id);
      if (!existing || !trimmed) return null;
      const updated: OfflineDataPackageSummary = { ...existing, name: trimmed };
      summaries.set(id, updated);
      return structuredClone(updated);
    },
  };
}

const OFFLINE_PACKAGES_BROADCAST_CHANNEL = "geolibre-offline-packages";

let activeBackend: OfflineDataPackageStorageBackend = createIndexedDbBackend();
const changeListeners = new Set<() => void>();
let subscriberChannel: BroadcastChannel | null = null;

function notifyLocalListeners(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function broadcastPackageChange(): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    if (subscriberChannel) {
      subscriberChannel.postMessage({ type: "changed" });
      return;
    }
    const transient = new BroadcastChannel(OFFLINE_PACKAGES_BROADCAST_CHANNEL);
    try {
      transient.postMessage({ type: "changed" });
    } finally {
      transient.close();
    }
  } catch {
    // BroadcastChannel unavailable or blocked in this context.
  }
}

function emitChange(broadcast = false): void {
  notifyLocalListeners();
  if (broadcast) broadcastPackageChange();
}

/** Swap the backing storage implementation (for tests). Pass null to restore IndexedDB. */
export function setOfflineDataPackageStorageBackend(
  backend: OfflineDataPackageStorageBackend | null,
): void {
  activeBackend.close?.();
  activeBackend = backend ?? createIndexedDbBackend();
  emitChange(false);
}

/** Close any cached IndexedDB connection held by the active storage backend. */
export function closeOfflineDataPackageDatabase(): void {
  activeBackend.close?.();
}

export function getOfflineDataPackageStorageBackend(): OfflineDataPackageStorageBackend {
  return activeBackend;
}

export function isOfflineDataPackageStorageAvailable(): boolean {
  return activeBackend.isAvailable();
}

export function listOfflineDataPackages(): Promise<OfflineDataPackageSummary[]> {
  return activeBackend.listSummaries();
}

export function getOfflineDataPackage(id: string): Promise<StoredOfflineDataPackage | null> {
  return activeBackend.getPackage(id);
}

export function getOfflineDataPackageTile(
  packageId: string,
  layerId: string,
  z: number,
  x: number,
  y: number,
): Promise<OfflinePackageTileReadResult | null> {
  return activeBackend.getTile(packageId, layerId, z, x, y);
}

export async function saveOfflineDataPackage(
  summary: OfflineDataPackageSummary,
  projectJson: string,
  tiles: readonly OfflinePackageTileEntry[],
  signal?: AbortSignal,
): Promise<void> {
  await activeBackend.savePackage(summary, projectJson, tiles, signal);
  emitChange(true);
}

export async function deleteOfflineDataPackage(id: string): Promise<void> {
  await activeBackend.deletePackage(id);
  emitChange(true);
}

export async function renameOfflineDataPackage(
  id: string,
  name: string,
): Promise<OfflineDataPackageSummary | null> {
  const updated = await activeBackend.renamePackage(id, name);
  if (updated) emitChange(true);
  return updated;
}

export function subscribeOfflineDataPackages(listener: () => void): () => void {
  changeListeners.add(listener);
  if (changeListeners.size === 1 && !subscriberChannel && typeof BroadcastChannel !== "undefined") {
    try {
      const channel = new BroadcastChannel(OFFLINE_PACKAGES_BROADCAST_CHANNEL);
      channel.onmessage = () => {
        notifyLocalListeners();
      };
      subscriberChannel = channel;
    } catch {
      // BroadcastChannel unavailable in this context.
    }
  }
  return () => {
    changeListeners.delete(listener);
    if (changeListeners.size === 0 && subscriberChannel) {
      try {
        subscriberChannel.close();
      } catch {
        // Ignore close errors.
      }
      subscriberChannel = null;
    }
  };
}
