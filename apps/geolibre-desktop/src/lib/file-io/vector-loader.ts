/**
 * Vector file loading entry points: the desktop and browser open paths,
 * drag-and-drop batches, the Add Vector Layer picker, and the native
 * duckdb-rs fast path. Dispatches to the format readers by extension.
 */

import {
  deleteVectorDataset,
  hasPathTraversal,
  isImdfZipBlob,
  isImdfZipRange,
  isWgs84Canonical,
  pinVectorDataset,
  unpinVectorDataset,
  useAppStore,
  type CrsTransformMetadataRecord,
} from "@geolibre/core";
import { invoke } from "@tauri-apps/api/core";
import { readFile } from "@tauri-apps/plugin-fs";
import type { FeatureCollection } from "geojson";
import i18next from "i18next";
import { readImdfZip } from "../imdf";
import { imdfLoadedLayers } from "../imdf-layers";
import { IS_MAS_BUILD } from "../build-flags";
import {
  confirmCrsTransformGuard,
  confirmLargeDataset,
  shouldRouteToDuckDb,
  type DuckDbVectorLoadOptions,
  type LargeVectorDataset,
} from "../duckdb-vector-guard";
import type { DuckDbVectorFile } from "../duckdb-vector-loader";
import type { FileDialogFilter } from "../file-dialog-filters";
import { isTauri } from "../is-tauri";
import { nativeLocalMediaExportUrl, type NativeMediaPlatform } from "../local-media-url";
import { parseKmlText } from "../kml";
import { resolveKmlFeatureIcons } from "../kml-icons";
import { SHAPEFILE_COMPANION_EXTENSIONS, shapefileCompanionPathsFromSelection } from "../mas-build";
import {
  groundOverlaysFromKml,
  loadKmzLayers,
  modelsFromKml,
  parseKmz,
  splitKmlFolderLayers,
} from "./kml-kmz";
import {
  unregisterLoadedKmlSuperOverlays,
  type LoadedLayer,
  type LoadedVectorLayer,
} from "./loaded-layer";
import {
  localFileSizeBytes,
  readLocalFileBytes,
  readLocalFileRange,
  readLocalFileText,
} from "./local-fs";
import {
  browserSafeFileName,
  fileExtension,
  isAbsoluteLocalPath,
  isVectorFileName,
  pathWithoutExtension,
  SHAPEFILE_SIDECAR_EXTENSIONS,
  VECTOR_FILE_DIALOG_EXTENSIONS,
} from "./paths";
import { loadShapefileZipWithMetadata } from "./shapefile-zip";
import { notifyFileReadFailed } from "./notify-read-failure";
import { toArrayBuffer } from "./shared";
import { notifyNativeDataCopies, pickNativeDataFiles } from "./native-data-copy";
import {
  isDelimitedTextFileName,
  parseDelimitedTextFile,
  parseGeoJsonTextWithMetadata,
  parseGpxText,
  parseGpxTextLayers,
  parsePolylineFileLayers,
  readDelimitedTextSource,
} from "./vector-text-formats";
import {
  assertFeatureCollection,
  isVectorLoadCancelled,
  loadDuckDbVectorWithDataset,
} from "./vector-shared";

// Built at call time so the filter-group label shown in the native file dialog
// is translated (a module-level constant would freeze the English string).
// The MAS build adds the shapefile companion extensions: the App Sandbox
// denies the automatic sibling read, so companions must be selectable in the
// dialog for `readShapefileCompanionFiles` to forward them. Deliberately NOT
// added to VECTOR_FILE_DIALOG_EXTENSIONS, which doubles as the restore
// whitelist SYNCed with the Rust guard.
function vectorFileDialogFilters(): FileDialogFilter[] {
  return [
    {
      name: i18next.t("toolbar.item.vectorDataFilter"),
      extensions: IS_MAS_BUILD
        ? [...VECTOR_FILE_DIALOG_EXTENSIONS, ...SHAPEFILE_COMPANION_EXTENSIONS]
        : VECTOR_FILE_DIALOG_EXTENSIONS,
    },
  ];
}

/**
 * Extensions whose in-memory reader is bypassed by the size route.
 *
 * Containers (`zip`, `kmz`) unpack first and decide from their contents.
 * Delimited text and GPX always use the JS parser: `loadDuckDbVector` passes no
 * `layer` argument, so `ST_Read` would read only a GPX's first OGR layer
 * (usually `waypoints`) and silently discard its tracks and routes, and it
 * cannot build points from a CSV's lon/lat columns.
 */
const ROUTABLE_TEXT_EXTENSIONS = new Set(["geojson", "json", "kml"]);

/**
 * Read a dropped file as text, yielding "" when it cannot be read.
 *
 * KML overlay/model extraction needs the whole document as a string, and there
 * is no way around that: `TextDecoder.decode()` over the full buffer builds one
 * JS string exactly as `File.text()` does, so both hit the same
 * `RangeError: Invalid string length` past the engine's cap. Rather than
 * pretend to avoid it, the failure is caught here — a file too large to read as
 * text contributes no overlays instead of aborting the whole drop batch.
 */
async function readVectorFileTextOrEmpty(file: File): Promise<string> {
  try {
    return await file.text();
  } catch (error) {
    console.warn(`[GeoLibre] Could not read "${file.name}" as text; skipping its overlays.`, error);
    return "";
  }
}

/** Path counterpart to {@link readVectorFileTextOrEmpty}. */
async function readLocalFileTextOrEmpty(path: string): Promise<string> {
  try {
    return await readLocalFileText(path);
  } catch (error) {
    console.warn(`[GeoLibre] Could not read "${path}" as text; skipping its overlays.`, error);
    return "";
  }
}

interface NativeDuckDbVectorInvokeOptions {
  layer?: string;
  overrideSourceCrs?: string;
  bbox?: [number, number, number, number];
}

interface NativeDuckDbVectorAttempt {
  data: FeatureCollection | null;
  featureCountChecked: boolean;
  crsChecked: boolean;
  sourceCrs?: string;
  crsTransform?: CrsTransformMetadataRecord;
}

function nativeDuckDbInvokeOptions(
  options?: DuckDbVectorLoadOptions & { bbox?: [number, number, number, number] },
): NativeDuckDbVectorInvokeOptions {
  return {
    ...(options?.layer?.trim() ? { layer: options.layer.trim() } : {}),
    ...(options?.overrideSourceCrs?.trim()
      ? { overrideSourceCrs: options.overrideSourceCrs.trim() }
      : {}),
    ...(options?.bbox ? { bbox: options.bbox } : {}),
  };
}

/** Descriptor returned by Rust when exporting a DuckDB stream over `local-media://`. */
export interface NativeVectorStreamDescriptor {
  token: string;
  urlPath: string;
  byteLength: number;
  contentType: string;
  format: "flatgeobuf";
  expiresInMs: number;
}

/** Handle for reading a short-lived `local-media://` native vector export with Range support. */
export interface NativeVectorStreamHandle extends NativeVectorStreamDescriptor {
  /** Platform-resolved `local-media://` (or `http://local-media.localhost`) URL. */
  url: string;
  /** Release the temporary export token and delete its backing private temp directory. */
  release: () => Promise<void>;
}

const LOCAL_MEDIA_STREAM_RANGE_CHUNK_BYTES = 16 * 1024 * 1024;
/** Maximum single unranged GET size accepted by `local-media://` (64 MiB). */
const MAX_UNRANGED_LOCAL_MEDIA_BYTES = 64 * 1024 * 1024;
/** Maximum export size (512 MiB) assembled into a single in-memory `ArrayBuffer`. */
export const MAX_NATIVE_VECTOR_ARRAYBUFFER_BYTES = 512 * 1024 * 1024;

/**
 * Read a Range-capable `local-media://` export URL into an `ArrayBuffer`,
 * chunking large payloads with HTTP `Range` requests so Rust never buffers
 * the full export in a single response.
 */
export async function readLocalMediaStreamToArrayBuffer(
  url: string,
  byteLength: number,
  fetchImpl: typeof fetch = fetch,
  chunkBytes: number = LOCAL_MEDIA_STREAM_RANGE_CHUNK_BYTES,
): Promise<ArrayBuffer> {
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new RangeError(`Invalid local-media export byteLength: ${String(byteLength)}`);
  }
  if (byteLength > MAX_NATIVE_VECTOR_ARRAYBUFFER_BYTES) {
    throw new Error(
      `Local-media export (${byteLength} bytes) exceeds the ${MAX_NATIVE_VECTOR_ARRAYBUFFER_BYTES}-byte ArrayBuffer limit. Use exportNativeVectorFileStream() to stream ranges incrementally.`,
    );
  }
  if (byteLength === 0) {
    return new ArrayBuffer(0);
  }
  const safeChunk = Number.isFinite(chunkBytes)
    ? Math.max(1, Math.min(Math.floor(chunkBytes), MAX_UNRANGED_LOCAL_MEDIA_BYTES))
    : LOCAL_MEDIA_STREAM_RANGE_CHUNK_BYTES;
  if (byteLength <= safeChunk) {
    const response = await fetchImpl(url);
    if (!response.ok) {
      const detail = await response.text().catch(() => response.statusText);
      throw new Error(`Could not read local-media export (${response.status}): ${detail}`);
    }
    return response.arrayBuffer();
  }

  const out = new Uint8Array(byteLength);
  let offset = 0;
  while (offset < byteLength) {
    const end = Math.min(byteLength - 1, offset + safeChunk - 1);
    const response = await fetchImpl(url, {
      headers: { Range: `bytes=${offset}-${end}` },
    });
    if (response.status !== 206 && response.status !== 200) {
      const detail = await response.text().catch(() => response.statusText);
      throw new Error(`Could not read local-media range (${response.status}): ${detail}`);
    }
    const chunk = new Uint8Array(await response.arrayBuffer());
    if (chunk.byteLength === 0) {
      throw new Error("Local-media export stream ended unexpectedly before Content-Length.");
    }
    if (response.status === 200) {
      if (chunk.byteLength !== byteLength) {
        throw new Error(
          `Local-media export returned ${chunk.byteLength} bytes; expected ${byteLength}.`,
        );
      }
      return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    }
    if (offset + chunk.byteLength > byteLength) {
      throw new Error("Local-media export range exceeded declared byteLength.");
    }
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * Export a native DuckDB vector query directly to a private temporary file and
 * return a short-lived Range-capable `local-media://` stream handle. Callers
 * must invoke `handle.release()` in a `finally` block once reading finishes.
 */
export async function exportNativeVectorFileStream(
  path: string,
  options?: {
    layer?: string;
    overrideSourceCrs?: string;
    bbox?: [number, number, number, number];
    format?: "flatgeobuf";
    platform?: NativeMediaPlatform;
  },
): Promise<NativeVectorStreamHandle> {
  if (!isTauri()) {
    throw new Error("Binary native DuckDB streaming requires GeoLibre Desktop.");
  }
  const descriptor = await invoke<NativeVectorStreamDescriptor>(
    "export_native_vector_file_stream",
    {
      path,
      ...nativeDuckDbInvokeOptions(options),
      ...(options?.format ? { format: options.format } : {}),
    },
  );
  const url = nativeLocalMediaExportUrl(descriptor.token, "export.fgb", options?.platform);
  let released = false;
  return {
    ...descriptor,
    url,
    release: async () => {
      if (released) return;
      released = true;
      await invoke<boolean>("release_local_media_export", { token: descriptor.token }).catch(
        () => false,
      );
    },
  };
}

/**
 * Stream a native DuckDB vector query as raw binary bytes (`flatgeobuf` or
 * UTF-8 `geojson`) with optional WGS84 spatial bounding-box pushdown.
 *
 * FlatGeobuf exports stream through a short-lived Range-capable `local-media://`
 * token rather than buffering the entire export across Tauri JSON/IPC.
 */
export async function loadNativeVectorFileBinary(
  path: string,
  options?: {
    layer?: string;
    overrideSourceCrs?: string;
    bbox?: [number, number, number, number];
    format?: "flatgeobuf" | "geojson";
  },
): Promise<ArrayBuffer> {
  if (!isTauri()) {
    throw new Error("Binary native DuckDB streaming requires GeoLibre Desktop.");
  }
  const format = options?.format ?? "flatgeobuf";
  if (format === "flatgeobuf") {
    const stream = await exportNativeVectorFileStream(path, { ...options, format });
    try {
      return await readLocalMediaStreamToArrayBuffer(stream.url, stream.byteLength);
    } finally {
      await stream.release();
    }
  }
  return invoke<ArrayBuffer>("load_native_vector_file_binary", {
    path,
    ...nativeDuckDbInvokeOptions(options),
    format,
  });
}

async function tryLoadNativeDuckDbVectorPath(
  path: string,
  options?: DuckDbVectorLoadOptions,
): Promise<NativeDuckDbVectorAttempt> {
  if (!isTauri()) return { data: null, featureCountChecked: false, crsChecked: false };

  const invokeOptions = nativeDuckDbInvokeOptions(options);
  let featureCountChecked = false;
  let crsChecked = false;
  let checkedSourceCrs: string | undefined;
  let crsTransform: CrsTransformMetadataRecord | undefined;
  try {
    for (let attempt = 0; ; attempt += 1) {
      let expectedSourceCrs: string | undefined;
      if (options?.onCrsTransform) {
        const sourceCrs =
          options.overrideSourceCrs?.trim() ||
          (await invoke<string | null>("inspect_native_vector_file_crs", {
            path,
            ...invokeOptions,
          }));
        crsTransform = await confirmCrsTransformGuard(
          sourceCrs,
          browserSafeFileName(path),
          options.onCrsTransform,
        );
        // Only suppress the DuckDB-WASM fallback CRS guard when native
        // inspection actually observed a source CRS to evaluate.
        const trimmedSourceCrs = sourceCrs?.trim() || undefined;
        crsChecked = Boolean(trimmedSourceCrs);
        checkedSourceCrs = trimmedSourceCrs;
        expectedSourceCrs = trimmedSourceCrs ?? "";
      }

      if (options?.onLargeDataset && !featureCountChecked) {
        const featureCount = await invoke<number>("count_native_vector_file_features", {
          path,
          ...invokeOptions,
        });
        await confirmLargeDataset(
          { name: browserSafeFileName(path), featureCount },
          options.onLargeDataset,
        );
        featureCountChecked = true;
      }

      try {
        const value = await invoke<unknown>("load_native_vector_file", {
          path,
          ...invokeOptions,
          ...(expectedSourceCrs !== undefined ? { expectedSourceCrs } : {}),
        });
        return {
          data: assertFeatureCollection(value),
          featureCountChecked,
          crsChecked,
          ...(checkedSourceCrs ? { sourceCrs: checkedSourceCrs } : {}),
          ...(crsTransform ? { crsTransform } : {}),
        };
      } catch (loadError) {
        const message = loadError instanceof Error ? loadError.message : String(loadError);
        if (options?.onCrsTransform && attempt === 0 && message.includes("NATIVE_CRS_CHANGED")) {
          // The file's CRS changed on disk between inspection and query
          // preparation; re-inspect, re-count, and re-confirm once before loading.
          crsChecked = false;
          checkedSourceCrs = undefined;
          crsTransform = undefined;
          featureCountChecked = false;
          continue;
        }
        throw loadError;
      }
    }
  } catch (error) {
    if (isVectorLoadCancelled(error)) throw error;
    console.warn(
      "[GeoLibre] Native DuckDB vector load failed; falling back to DuckDB-WASM.",
      error,
    );
    return {
      data: null,
      featureCountChecked,
      crsChecked,
      ...(checkedSourceCrs ? { sourceCrs: checkedSourceCrs } : {}),
      ...(crsTransform ? { crsTransform } : {}),
    };
  }
}

function confirmPickedNativeVectorDataset({ name, featureCount }: LargeVectorDataset): boolean {
  return window.confirm(
    i18next.t("toolbar.item.largeVectorDesc", {
      name,
      count: featureCount.toLocaleString(),
    }),
  );
}

async function fileToDuckDbVectorFile(file: File): Promise<DuckDbVectorFile> {
  return {
    name: file.name,
    extension: fileExtension(file.name),
    data: new Uint8Array(await file.arrayBuffer()),
  };
}

async function loadBrowserVectorFile(
  file: File,
  siblingFiles: DuckDbVectorFile[] = [],
  options?: DuckDbVectorLoadOptions,
): Promise<LoadedVectorLayer> {
  const extension = fileExtension(file.name);
  // Browser counterpart to the metadata preflight in `loadTauriVectorFile`;
  // `File.size` is known without reading the blob, so the same rule applies.
  const streamViaDuckDb = shouldRouteToDuckDb(file.size);
  // `zip`/`kmz` ignore this flag (the archive is unpacked first and
  // `loadShapefileZip` decides from the *uncompressed* `.shp`), so announcing a
  // route here would be misleading for a container near the threshold.
  if (streamViaDuckDb && ROUTABLE_TEXT_EXTENSIONS.has(extension)) {
    console.info(
      `[GeoLibre] "${file.name}" is ${Math.round(
        file.size / (1024 * 1024),
      )} MB; streaming it through DuckDB instead of the in-memory reader.`,
    );
  }

  if (!streamViaDuckDb && (extension === "geojson" || extension === "json")) {
    try {
      const parsed = await parseGeoJsonTextWithMetadata(await file.text(), {
        onCrsTransform: options?.onCrsTransform,
        name: file.name,
      });
      return {
        data: parsed.data,
        ...(parsed.crsTransform ? { crsTransform: parsed.crsTransform } : {}),
        path: file.name,
      };
    } catch (error) {
      if (isVectorLoadCancelled(error)) throw error;
      // A malformed .geojson cannot be repaired by GDAL. Surface its parse
      // error immediately instead of loading DuckDB and its spatial extension.
      if (extension === "geojson" && error instanceof SyntaxError) throw error;
      // Some GDAL-backed vector formats use .json but are not GeoJSON
      // FeatureCollections. Let DuckDB Spatial try them before failing.
    }
  }

  if (extension === "zip") {
    const loaded = await loadShapefileZipWithMetadata(await file.arrayBuffer(), options);
    return {
      data: loaded.data,
      ...(loaded.datasetId ? { datasetId: loaded.datasetId } : {}),
      ...(loaded.crsTransform ? { crsTransform: loaded.crsTransform } : {}),
      path: file.name,
    };
  }

  if (extension === "kmz") {
    return {
      data: await parseKmz(await file.arrayBuffer(), options),
      path: file.name,
    };
  }

  if (!streamViaDuckDb && extension === "kml") {
    try {
      return {
        data: await resolveKmlFeatureIcons(parseKmlText(await file.text())),
        path: file.name,
      };
    } catch {
      // The styled reader does not cover this KML; let DuckDB Spatial try it.
    }
  }

  // Not gated on `streamViaDuckDb`: see ROUTABLE_TEXT_EXTENSIONS — the DuckDB
  // reader would return only this GPX's first OGR layer.
  if (extension === "gpx") {
    return {
      data: parseGpxText(await file.text()),
      path: file.name,
    };
  }

  if (extension === "polyline") {
    const text = await file.text();
    const [layer] = parsePolylineFileLayers(text, file.name);
    return {
      data: layer.data,
      path: file.name,
    };
  }

  // Deliberately NOT gated on `streamViaDuckDb`: `loadDuckDbVectorFile` has no
  // longitude/latitude column detection (that lives only in the GeoParquet
  // conversion path), so routing a plain lon/lat CSV to DuckDB fails with
  // "DuckDB did not find a geometry column in this file." A big CSV therefore
  // has to be parsed here rather than routed away, and carries its own
  // oversized-import guard instead.
  if (isDelimitedTextFileName(file.name)) {
    // Only the header decides whether this is a lon/lat CSV, and a `File` can
    // be read in part, so a large CSV headed for the DuckDB fallback below is
    // never decoded as text in full first.
    const points = await parseDelimitedTextFile(
      await readDelimitedTextSource(file),
      file.name,
      options,
    );
    // No lon/lat columns: fall through to DuckDB so spatial CSV variants
    // (e.g. a WKT geometry column) still load.
    if (points) {
      return { data: points, path: file.name };
    }
  }

  const loaded = await loadDuckDbVectorWithDataset(
    {
      name: file.name,
      extension,
      data: new Uint8Array(await file.arrayBuffer()),
      siblingFiles,
    },
    options,
  );
  return {
    data: loaded.geojson,
    ...(loaded.datasetId ? { datasetId: loaded.datasetId } : {}),
    ...(loaded.crsTransform ? { crsTransform: loaded.crsTransform } : {}),
    path: file.name,
  };
}

/** A vector file picked from the desktop dialog, with any shapefile sidecars. */
export interface PickedVectorFile {
  /** The main vector file (the `.shp` for a shapefile). */
  file: File;
  /**
   * Sidecar files for a shapefile (`.shx`, `.dbf`, `.prj`, `.cpg`) read from the
   * same directory; empty for any other format.
   */
  companionFiles: File[];
  /** Absolute filesystem path the main file was read from. */
  sourcePath: string;
  /**
   * GeoJSON materialized by native duckdb-rs for formats that would otherwise
   * make the Add Vector Layer panel load DuckDB-WASM.
   */
  nativeData?: FeatureCollection;
  /** Recorded CRS transformation details when native DuckDB reprojected the picked file. */
  crsTransform?: CrsTransformMetadataRecord;
  /** Optional pre-selected GeoPackage table names chosen prior to CRS confirmation. */
  sourceLayers?: string[];
  /** Per-table CRS transformation records (keyed by lowercase table name) for multi-table containers. */
  crsTransformByTable?: Record<string, CrsTransformMetadataRecord>;
}

/**
 * Opens the native file dialog to pick one or more vector files and reads each
 * into a browser `File`. For a `.shp`, its sidecar files in the same directory
 * are read too, so a host with filesystem access can load a loose `.shp` without
 * the user selecting every component. Sidecar files are skipped as standalone
 * picks (they ride along with their `.shp` via `companionFiles`).
 *
 * Used by the Add Data > Vector panel on desktop, which feeds each result to the
 * control's `addData(file, { companionFiles })`. Resolves to an empty array when
 * the dialog is cancelled.
 *
 * @returns The picked vector files, each with its shapefile sidecars.
 */
export async function pickVectorFilesWithSidecars(): Promise<PickedVectorFile[]> {
  const startProjectGen = useAppStore.getState().projectGeneration;
  const selected = await pickNativeDataFiles({
    filters: vectorFileDialogFilters(),
    multiple: true,
  });
  if (!selected || useAppStore.getState().projectGeneration !== startProjectGen) return [];
  const selectedPaths = Array.isArray(selected) ? selected : [selected];
  // `isVectorFileName` drops rasters, project files, and shapefile sidecars, so
  // a sidecar picked on its own never becomes its own (unreadable) layer.
  const paths = selectedPaths.filter(isVectorFileName);
  const [{ confirmVectorCrsTransform }, { promptGeoPackageTableSelection }] = await Promise.all([
    import("../../hooks/desktop-shell/file-import"),
    import("../../hooks/useCrsTransformWarning"),
  ]);
  const guardedConfirmCrs = async (sourceCrs: string, context: { name: string }) => {
    if (useAppStore.getState().projectGeneration !== startProjectGen) {
      return { proceed: false, record: null };
    }
    const result = await confirmVectorCrsTransform(sourceCrs, context);
    if (useAppStore.getState().projectGeneration !== startProjectGen) {
      return { proceed: false, record: null };
    }
    return result;
  };
  const guardedConfirmLargeDataset = (dataset: LargeVectorDataset) => {
    if (useAppStore.getState().projectGeneration !== startProjectGen) return false;
    return confirmPickedNativeVectorDataset(dataset);
  };
  const picked: PickedVectorFile[] = [];
  for (const path of paths) {
    if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
    // Read each pick independently so one unreadable file (e.g. moved between
    // pick and read, or an unreadable sidecar) does not abandon the rest.
    try {
      const extension = fileExtension(path);
      const file = new File([toArrayBuffer(await readFile(path))], browserSafeFileName(path));
      if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
      const companionFiles =
        extension === "shp" ? await readShapefileCompanionFiles(path, selectedPaths) : [];
      if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
      const nativeResult = await tryLoadPickedNativeVectorPath(path, {
        onLargeDataset: guardedConfirmLargeDataset,
        onCrsTransform: guardedConfirmCrs,
        propagateCancel: true,
      });
      if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
      if (nativeResult?.data) {
        picked.push({
          file,
          companionFiles,
          sourcePath: path,
          nativeData: nativeResult.data,
          ...(nativeResult.crsTransform ? { crsTransform: nativeResult.crsTransform } : {}),
        });
        continue;
      }

      // Non-native fallback (either native DuckDB is unavailable/failed or the
      // format uses a browser reader): enforce the same CRS confirmation before
      // handing the file to `addPickedVectorFiles` so declines remain terminal
      // and accepted CRS records attach to the resulting layer.
      let fallbackNativeData: FeatureCollection | undefined;
      let fallbackCrsTransform: CrsTransformMetadataRecord | undefined;
      let fallbackSourceLayers: string[] | undefined;
      let fallbackCrsByTable: Record<string, CrsTransformMetadataRecord> | undefined;

      if (extension === "geojson" || extension === "json") {
        try {
          const parsed = await parseGeoJsonTextWithMetadata(await file.text(), {
            onCrsTransform: guardedConfirmCrs,
            name: file.name,
          });
          fallbackNativeData = parsed.data;
          fallbackCrsTransform = parsed.crsTransform;
        } catch (parseErr) {
          if (isVectorLoadCancelled(parseErr)) throw parseErr;
          if (extension === "geojson" && parseErr instanceof SyntaxError) throw parseErr;
        }
      } else if (extension === "shp") {
        const prjFile = companionFiles.find((companion) => fileExtension(companion.name) === "prj");
        if (prjFile) {
          const prjText = (await prjFile.text()).trim();
          fallbackCrsTransform = await confirmCrsTransformGuard(
            prjText || null,
            file.name,
            guardedConfirmCrs,
          );
        }
      } else if (extension === "gpkg") {
        const { readGeoPackageTableCrsList } = await import("../gpkg-reader");
        const tableEntries = await readGeoPackageTableCrsList(
          new Uint8Array(await file.arrayBuffer()),
        );
        if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
        let entriesToCheck = tableEntries;
        if (
          tableEntries.length > 1 &&
          tableEntries.some((entry) => entry.crs !== null && !isWgs84Canonical(entry.crs))
        ) {
          const chosen = await promptGeoPackageTableSelection(
            file.name,
            tableEntries.map((entry) => ({ tableName: entry.table, crsLabel: entry.crs })),
          );
          if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
          if (!chosen || chosen.length === 0) continue;
          fallbackSourceLayers = chosen;
          const chosenSet = new Set(chosen);
          entriesToCheck = tableEntries.filter((entry) => chosenSet.has(entry.table));
        }
        const recordByCrs = new Map<string, CrsTransformMetadataRecord | null>();
        for (const entry of entriesToCheck) {
          if (!entry.crs || recordByCrs.has(entry.crs)) continue;
          if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
          const rec = await confirmCrsTransformGuard(
            entry.crs,
            entriesToCheck.length > 1 ? `${file.name} (${entry.table})` : file.name,
            guardedConfirmCrs,
          );
          recordByCrs.set(entry.crs, rec ?? null);
        }
        const byTable: Record<string, CrsTransformMetadataRecord> = {};
        for (const entry of entriesToCheck) {
          const rec = entry.crs ? (recordByCrs.get(entry.crs) ?? null) : null;
          if (rec) byTable[entry.table.toLowerCase()] = rec;
        }
        if (Object.keys(byTable).length > 0) {
          fallbackCrsByTable = byTable;
        }
      } else if (extension === "zip") {
        if (!(await isImdfZipBlob(file))) {
          const loadedZip = await loadShapefileZipWithMetadata(await file.arrayBuffer(), {
            onLargeDataset: guardedConfirmLargeDataset,
            onCrsTransform: guardedConfirmCrs,
          });
          if (loadedZip.datasetId) deleteVectorDataset(loadedZip.datasetId);
          fallbackNativeData = loadedZip.data;
          fallbackCrsTransform = loadedZip.crsTransform;
        }
      } else if (
        extension !== "kml" &&
        extension !== "kmz" &&
        extension !== "gpx" &&
        extension !== "polyline"
      ) {
        const loadedWasm = await loadDuckDbVectorWithDataset(
          {
            name: file.name,
            extension,
            data: new Uint8Array(await file.arrayBuffer()),
            siblingFiles: [],
          },
          {
            onLargeDataset: guardedConfirmLargeDataset,
            onCrsTransform: guardedConfirmCrs,
          },
        );
        if (loadedWasm.datasetId) deleteVectorDataset(loadedWasm.datasetId);
        fallbackNativeData = loadedWasm.geojson;
        fallbackCrsTransform = loadedWasm.crsTransform;
      }

      if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
      picked.push({
        file,
        companionFiles,
        sourcePath: path,
        ...(fallbackNativeData ? { nativeData: fallbackNativeData } : {}),
        ...(fallbackCrsTransform ? { crsTransform: fallbackCrsTransform } : {}),
        ...(fallbackSourceLayers ? { sourceLayers: fallbackSourceLayers } : {}),
        ...(fallbackCrsByTable ? { crsTransformByTable: fallbackCrsByTable } : {}),
      });
    } catch (error) {
      if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
      // User declined the CRS warning or large-dataset prompt: skip this file
      // without falling back to the unguarded browser reader or showing an error.
      if (isVectorLoadCancelled(error)) continue;
      console.warn(`Could not read the selected file "${path}".`, error);
      notifyFileReadFailed(path, error);
    }
  }
  if (useAppStore.getState().projectGeneration !== startProjectGen) return [];
  notifyNativeDataCopies(picked.map(({ sourcePath }) => sourcePath));
  return picked;
}

/**
 * Reads a single local vector file (and, for a `.shp`, its shapefile sidecars)
 * back into browser `File`s from an absolute path, so the Add Vector Layer
 * restore can reload a desktop local-file layer when a saved project reopens.
 * Mirrors {@link pickVectorFilesWithSidecars} for one already-known path.
 *
 * @param path - The absolute filesystem path persisted on the layer.
 * @returns The file with its sidecars, or null off the desktop host or when it
 *   can no longer be read (moved or deleted).
 */
export async function readVectorFileWithSidecars(path: string): Promise<{
  file: File;
  companionFiles: File[];
  nativeData?: FeatureCollection;
} | null> {
  // Reject `..` segments as well as relative paths: the path comes from a
  // (possibly hand-edited) project file, so a traversal must not reach outside
  // wherever Tauri's filesystem scope allows. The scope is the real boundary;
  // this is cheap defense-in-depth.
  if (!isTauri() || !isAbsoluteLocalPath(path) || hasPathTraversal(path)) {
    return null;
  }
  try {
    // Use the scope-tolerant reader: a project-reopened path was never picked
    // or dropped this session, so the `fs` plugin scope rejects it and a raw
    // `readFile` would throw — silently dropping the vector-control layer.
    const file = new File(
      [toArrayBuffer(await readLocalFileBytes(path))],
      browserSafeFileName(path),
    );
    const companionFiles =
      fileExtension(path) === "shp"
        ? (await readShapefileSiblings(path)).map(
            (sibling) => new File([toArrayBuffer(sibling.data)], sibling.name),
          )
        : [];
    const restoredNative = await tryLoadPickedNativeVectorPath(path, {
      onLargeDataset: ({ name, featureCount }) => {
        console.warn(
          `[GeoLibre] Skipping native vector restore for "${name}" because it contains ${featureCount.toLocaleString()} features; re-add the file to confirm loading it as GeoJSON.`,
        );
        return false;
      },
    });
    return {
      file,
      companionFiles,
      nativeData: restoredNative?.data,
    };
  } catch (error) {
    console.warn(`Could not read local vector file "${path}".`, error);
    return null;
  }
}

async function tryLoadPickedNativeVectorPath(
  path: string,
  options: DuckDbVectorLoadOptions & { propagateCancel?: boolean },
): Promise<{ data: FeatureCollection; crsTransform?: CrsTransformMetadataRecord } | undefined> {
  const extension = fileExtension(path);
  if (
    extension === "geojson" ||
    extension === "json" ||
    extension === "kml" ||
    extension === "kmz" ||
    extension === "gpx" ||
    extension === "polyline" ||
    extension === "zip"
  ) {
    return undefined;
  }
  try {
    const result = await tryLoadNativeDuckDbVectorPath(path, options);
    if (!result.data) return undefined;
    return {
      data: result.data,
      ...(result.crsTransform ? { crsTransform: result.crsTransform } : {}),
    };
  } catch (error) {
    if (isVectorLoadCancelled(error)) {
      if (options.propagateCancel) throw error;
      return undefined;
    }
    throw error;
  }
}

async function loadTauriVectorFile(
  path: string,
  options?: DuckDbVectorLoadOptions,
): Promise<LoadedVectorLayer> {
  const extension = fileExtension(path);
  // Decided from filesystem metadata, before the first byte is read, so an
  // oversized file never starts a text parse that would freeze the UI.
  const sizeBytes = await localFileSizeBytes(path);
  const streamViaDuckDb = shouldRouteToDuckDb(sizeBytes);
  // See `loadBrowserVectorFile`: containers decide their own routing later.
  if (streamViaDuckDb && ROUTABLE_TEXT_EXTENSIONS.has(extension)) {
    console.info(
      `[GeoLibre] "${browserSafeFileName(path)}" is ${Math.round(
        (sizeBytes ?? 0) / (1024 * 1024),
      )} MB; streaming it through DuckDB instead of the in-memory reader.`,
    );
  }

  if (!streamViaDuckDb && (extension === "geojson" || extension === "json")) {
    try {
      const parsed = await parseGeoJsonTextWithMetadata(await readLocalFileText(path), {
        onCrsTransform: options?.onCrsTransform,
        name: browserSafeFileName(path),
      });
      return {
        data: parsed.data,
        ...(parsed.crsTransform ? { crsTransform: parsed.crsTransform } : {}),
        path,
      };
    } catch (error) {
      if (isVectorLoadCancelled(error)) throw error;
      // Match the browser path: malformed GeoJSON needs no DuckDB fallback.
      if (extension === "geojson" && error instanceof SyntaxError) throw error;
      // Some GDAL-backed vector formats use .json but are not GeoJSON
      // FeatureCollections. Let DuckDB Spatial try them before failing.
    }
  }

  if (extension === "zip") {
    const loaded = await loadShapefileZipWithMetadata(await readLocalFileBytes(path), options);
    return {
      data: loaded.data,
      ...(loaded.datasetId ? { datasetId: loaded.datasetId } : {}),
      ...(loaded.crsTransform ? { crsTransform: loaded.crsTransform } : {}),
      path,
    };
  }

  if (extension === "kmz") {
    try {
      return {
        data: await parseKmz(await readLocalFileBytes(path), options),
        path,
      };
    } catch (error) {
      if (isVectorLoadCancelled(error)) throw error;
      const detail =
        error instanceof Error
          ? error.message
          : typeof error === "string" && error.trim()
            ? error.trim()
            : "Unknown error";
      throw new Error(`Could not read this KMZ file. ${detail}`);
    }
  }

  if (!streamViaDuckDb && extension === "kml") {
    try {
      return {
        data: await resolveKmlFeatureIcons(parseKmlText(await readLocalFileText(path))),
        path,
      };
    } catch {
      // The styled reader does not cover this KML; let DuckDB Spatial try it.
    }
  }

  // Not gated on `streamViaDuckDb`; see the browser counterpart.
  if (extension === "gpx") {
    try {
      return {
        data: parseGpxText(await readLocalFileText(path)),
        path,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error";
      throw new Error(`Could not read this GPX file. ${detail}`);
    }
  }

  if (extension === "polyline") {
    try {
      const text = await readLocalFileText(path);
      const [layer] = parsePolylineFileLayers(text, path);
      return {
        data: layer.data,
        path,
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown error";
      throw new Error(`Could not read this Polyline file. ${detail}`);
    }
  }

  // Not gated on `streamViaDuckDb` — see the note in `loadBrowserVectorFile`:
  // the DuckDB reader cannot build points from lon/lat columns.
  if (isDelimitedTextFileName(path)) {
    // Unlike the browser path there is no ranged read here, so the text is read
    // once and serves as both the header probe and the body.
    const text = await readLocalFileText(path);
    const points = await parseDelimitedTextFile(
      { headerText: text, readFullText: async () => text },
      path,
      options,
    );
    // No lon/lat columns: fall through to DuckDB so spatial CSV variants
    // (e.g. a WKT geometry column) still load.
    if (points) {
      return { data: points, path };
    }
  }

  const nativeAttempt = await tryLoadNativeDuckDbVectorPath(path, options);
  if (nativeAttempt.data) {
    return {
      data: nativeAttempt.data,
      ...(nativeAttempt.crsTransform ? { crsTransform: nativeAttempt.crsTransform } : {}),
      path,
    };
  }
  const wasmOptions: DuckDbVectorLoadOptions | undefined = options
    ? {
        ...options,
        ...(nativeAttempt.featureCountChecked ? { onLargeDataset: undefined } : {}),
        ...(options.onCrsTransform
          ? {
              onCrsTransform: async (wasmSourceCrs, context) => {
                // Reuse the native preflight approval ONLY when DuckDB-WASM
                // observes the exact same source CRS; if the file changed or
                // native inspection missed the CRS, confirm against the actual
                // WASM CRS.
                if (
                  nativeAttempt.crsChecked &&
                  nativeAttempt.sourceCrs &&
                  wasmSourceCrs.trim().toUpperCase() ===
                    nativeAttempt.sourceCrs.trim().toUpperCase()
                ) {
                  return { proceed: true, record: nativeAttempt.crsTransform ?? null };
                }
                return options.onCrsTransform!(wasmSourceCrs, context);
              },
            }
          : {}),
      }
    : options;

  try {
    const siblingFiles = extension === "shp" ? await readShapefileSiblings(path) : [];
    const loaded = await loadDuckDbVectorWithDataset(
      {
        name: browserSafeFileName(path),
        extension,
        data: await readLocalFileBytes(path),
        siblingFiles,
      },
      wasmOptions,
    );
    return {
      data: loaded.geojson,
      ...(loaded.datasetId ? { datasetId: loaded.datasetId } : {}),
      ...(loaded.crsTransform ? { crsTransform: loaded.crsTransform } : {}),
      path,
    };
  } catch (error) {
    if (isVectorLoadCancelled(error)) throw error;
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string" && error.trim()
          ? error.trim()
          : "Unknown error";
    throw new Error(`Could not convert this vector file with DuckDB-WASM. ${detail}`);
  }
}

async function readShapefileSiblings(path: string): Promise<DuckDbVectorFile[]> {
  // Read the sidecars through a Tauri command rather than the JS `fs` plugin:
  // `fs` can only read paths the user explicitly picked or dropped, so a sidecar
  // that was not selected (the whole point of auto-discovery) is forbidden. The
  // command reads them directly and case-insensitively, returning each under the
  // `.shp`'s base name with a lowercased extension. Returns [] off the desktop.
  if (!isTauri()) return [];
  const siblings = await invoke<Array<{ name: string; data: number[] }>>(
    "read_shapefile_siblings",
    { path },
  );
  return siblings.map((sibling) => ({
    name: sibling.name,
    extension: fileExtension(sibling.name),
    data: new Uint8Array(sibling.data),
  }));
}

/**
 * Reads a picked `.shp`'s companion files as browser `File`s: the automatic
 * sibling read first, then (Mac App Store build only) any companions the user
 * multi-selected in the same dialog. Under the App Sandbox the sibling read is
 * denied for files the user did not pick, so the selection is the only way a
 * loose shapefile keeps its attributes there; picked paths are readable because
 * the dialog's powerbox grant covers them. Deduplicated by lowercased name with
 * the sibling read winning, so non-MAS behavior is unchanged.
 *
 * @param path - The absolute path of the picked `.shp`.
 * @param selectedPaths - Every path in the same dialog selection.
 * @returns The companion `File`s to pass alongside the `.shp`.
 */
async function readShapefileCompanionFiles(path: string, selectedPaths: string[]): Promise<File[]> {
  const files = (await readShapefileSiblings(path)).map(
    (sibling) => new File([toArrayBuffer(sibling.data)], sibling.name),
  );
  if (!IS_MAS_BUILD) return files;
  const seen = new Set(files.map((file) => file.name.toLowerCase()));
  for (const companionPath of shapefileCompanionPathsFromSelection(path, selectedPaths)) {
    const name = browserSafeFileName(companionPath);
    if (seen.has(name.toLowerCase())) continue;
    try {
      files.push(new File([toArrayBuffer(await readFile(companionPath))], name));
      seen.add(name.toLowerCase());
    } catch (error) {
      console.warn(`Could not read the selected shapefile companion "${companionPath}".`, error);
    }
  }
  return files;
}

/** Release out-of-store GeoArrow datasets owned by discarded loaded layers. */
function releaseLoadedVectorDatasets(layers: readonly LoadedLayer[]): void {
  for (const layer of layers) {
    if ("datasetId" in layer && layer.datasetId) {
      deleteVectorDataset(layer.datasetId);
    }
  }
}

function pinLoadedDataset(layer: LoadedLayer, pinnedIds: string[]): void {
  if ("datasetId" in layer && layer.datasetId) {
    pinVectorDataset(layer.datasetId);
    pinnedIds.push(layer.datasetId);
  }
}

export async function loadDroppedVectorFiles(
  droppedFiles: FileList | File[],
  options?: DuckDbVectorLoadOptions,
): Promise<LoadedLayer[]> {
  const droppedFileArray = Array.from(droppedFiles);
  const files = droppedFileArray.filter((file) => isVectorFileName(file.name));
  if (!files.length) return [];

  const filesByBaseName = new Map<string, File[]>();
  for (const file of droppedFileArray) {
    const baseName = pathWithoutExtension(file.name).toLowerCase();
    filesByBaseName.set(baseName, [...(filesByBaseName.get(baseName) ?? []), file]);
  }

  const layers: LoadedLayer[] = [];
  const pinnedDatasetIds: string[] = [];
  try {
    for (const file of files) {
      const extension = fileExtension(file.name);
      if (SHAPEFILE_SIDECAR_EXTENSIONS.includes(extension)) continue;

      if (extension === "gpx") {
        layers.push(...parseGpxTextLayers(await file.text(), file.name));
        continue;
      }

      if (extension === "polyline") {
        layers.push(...parsePolylineFileLayers(await file.text(), file.name));
        continue;
      }

      if (extension === "zip") {
        // An IMDF venue is a zip of GeoJSON, not a shapefile: it becomes a
        // group of stacked, floor-picker-linked layers.
        // Only the zip's central directory is read to decide, so a shapefile
        // zip is read once, by the shapefile loader below.
        if (await isImdfZipBlob(file)) {
          const imdf = readImdfZip(new Uint8Array(await file.arrayBuffer()));
          if (imdf) {
            layers.push(...imdfLoadedLayers(imdf, file.name));
            continue;
          }
        }
      }

      if (extension === "kmz") {
        try {
          layers.push(...(await loadKmzLayers(await file.arrayBuffer(), file.name, options)));
        } catch (error) {
          if (isVectorLoadCancelled(error)) continue;
          throw error;
        }
        continue;
      }

      if (extension === "kml") {
        // Load the vector placemarks and the ground overlays independently so an
        // overlay-only KML still adds its overlays even when it has no readable
        // placemarks (which makes the vector load throw).
        // Overlay/model extraction needs the whole document as text. A file too
        // large for that yields no overlays rather than aborting the batch; the
        // guarded vector load below still runs and routes it to DuckDB.
        const text = await readVectorFileTextOrEmpty(file);
        const overlays = groundOverlaysFromKml(text, file.name);
        const models = options?.skipModels ? [] : await modelsFromKml(text, file.name);
        // Overlays go under the placemarks (added first), matching the KMZ path.
        layers.push(...overlays, ...models);
        try {
          // Only add a vector layer when it actually has features: the DuckDB
          // fallback for an overlay-only KML can return an empty collection, and
          // an empty vector layer alongside the overlay is just clutter.
          const vector = await loadBrowserVectorFile(file, [], options);
          try {
            if (vector.data.features.length > 0) {
              layers.push(...splitKmlFolderLayers(vector.data, vector.path));
            }
          } finally {
            // `splitKmlFolderLayers` produces per-folder GeoJSON layers without
            // reusing the full-file handle, so release the original dataset.
            if (vector.datasetId) deleteVectorDataset(vector.datasetId);
          }
        } catch (error) {
          // Declining the oversized-vector prompt, or a genuine parse failure,
          // still leaves any ground overlays/models already added above (a real
          // non-cancellation failure with nothing to salvage is rethrown).
          // Cancellation is not surfaced; other failures are logged so they are
          // not fully invisible.
          if (!isVectorLoadCancelled(error)) {
            if (!overlays.length && !models.length) throw error;
            console.warn(
              `Loaded ground overlays/models from "${file.name}" but could not read its vector placemarks.`,
              error,
            );
          }
        }
        continue;
      }

      const siblingFiles =
        extension === "shp"
          ? await Promise.all(
              (filesByBaseName.get(pathWithoutExtension(file.name).toLowerCase()) ?? [])
                .filter((candidate) =>
                  SHAPEFILE_SIDECAR_EXTENSIONS.includes(fileExtension(candidate.name)),
                )
                .map(fileToDuckDbVectorFile),
            )
          : [];
      try {
        const loaded = await loadBrowserVectorFile(file, siblingFiles, options);
        pinLoadedDataset(loaded, pinnedDatasetIds);
        layers.push(loaded);
      } catch (error) {
        // The user declined this oversized file: skip it without abandoning the
        // rest of the dropped batch.
        if (isVectorLoadCancelled(error)) continue;
        throw error;
      }
    }
  } catch (error) {
    // A successful Super-Overlay or vector dataset earlier in a batch is not
    // handed to the caller when a later file rejects, so its in-memory archive
    // or GeoArrow batch can never be claimed by a store layer. Free both before
    // propagating the batch failure.
    unregisterLoadedKmlSuperOverlays(layers);
    releaseLoadedVectorDatasets(layers);
    throw error;
  } finally {
    for (const id of pinnedDatasetIds) unpinVectorDataset(id);
  }

  return layers;
}

export async function loadDroppedVectorPaths(
  paths: string[],
  options?: DuckDbVectorLoadOptions,
): Promise<LoadedLayer[]> {
  const vectorPaths = paths.filter(isVectorFileName);
  if (!vectorPaths.length) return [];

  const layers: LoadedLayer[] = [];
  const pinnedDatasetIds: string[] = [];
  try {
    for (const path of vectorPaths) {
      const extension = fileExtension(path);
      if (SHAPEFILE_SIDECAR_EXTENSIONS.includes(extension)) continue;
      if (extension === "gpx") {
        try {
          layers.push(...parseGpxTextLayers(await readLocalFileText(path), path));
        } catch (error) {
          // `read_local_file` rejects with a plain string, not an `Error`, so
          // fall back to `String(error)` to keep that detail instead of a generic
          // "Unknown error" when the fs-plugin fallback fails.
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Could not read this GPX file. ${detail}`);
        }
        continue;
      }
      if (extension === "polyline") {
        try {
          layers.push(...parsePolylineFileLayers(await readLocalFileText(path), path));
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Could not read this Polyline file. ${detail}`);
        }
        continue;
      }
      if (extension === "zip") {
        const size = await localFileSizeBytes(path);
        if (
          size !== undefined &&
          (await isImdfZipRange(size, (offset, length) => readLocalFileRange(path, offset, length)))
        ) {
          const imdf = readImdfZip(await readLocalFileBytes(path));
          if (imdf) {
            layers.push(...imdfLoadedLayers(imdf, path));
            continue;
          }
        }
      }
      if (extension === "kmz") {
        try {
          layers.push(...(await loadKmzLayers(await readLocalFileBytes(path), path, options)));
        } catch (error) {
          if (isVectorLoadCancelled(error)) continue;
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Could not read this KMZ file. ${detail}`);
        }
        continue;
      }
      if (extension === "kml") {
        // Load placemarks and ground overlays independently so an overlay-only
        // KML still contributes its overlays when the vector load throws.
        // See the browser counterpart: too large to read as text means no
        // overlays, not a failed drop.
        const kmlText = await readLocalFileTextOrEmpty(path);
        const overlays = groundOverlaysFromKml(kmlText, path);
        const models = options?.skipModels ? [] : await modelsFromKml(kmlText, path);
        // Overlays go under the placemarks (added first), matching the KMZ path.
        layers.push(...overlays, ...models);
        try {
          // Only add a vector layer when it actually has features (an overlay-only
          // KML's DuckDB fallback can return an empty collection).
          const vector = await loadTauriVectorFile(path, options);
          try {
            if (vector.data.features.length > 0) {
              layers.push(...splitKmlFolderLayers(vector.data, vector.path));
            }
          } finally {
            if (vector.datasetId) deleteVectorDataset(vector.datasetId);
          }
        } catch (error) {
          // Declining the oversized-vector prompt, or a genuine parse failure,
          // still leaves any ground overlays/models already added above (a real
          // non-cancellation failure with nothing to salvage is rethrown).
          // Cancellation is not surfaced; other failures are logged so they are
          // not fully invisible.
          if (!isVectorLoadCancelled(error)) {
            if (!overlays.length && !models.length) throw error;
            console.warn(
              `Loaded ground overlays/models from "${path}" but could not read its vector placemarks.`,
              error,
            );
          }
        }
        continue;
      }
      try {
        const loaded = await loadTauriVectorFile(path, options);
        pinLoadedDataset(loaded, pinnedDatasetIds);
        layers.push(loaded);
      } catch (error) {
        // The user declined this oversized file: skip it without abandoning the
        // rest of the dropped batch.
        if (isVectorLoadCancelled(error)) continue;
        throw error;
      }
    }
  } catch (error) {
    unregisterLoadedKmlSuperOverlays(layers);
    releaseLoadedVectorDatasets(layers);
    throw error;
  } finally {
    for (const id of pinnedDatasetIds) unpinVectorDataset(id);
  }

  return layers;
}
