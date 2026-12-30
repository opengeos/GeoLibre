/**
 * Open, save and reopen GeoLibre projects (plus the QGIS / ArcGIS Pro project
 * pickers), including the Android startup-project snapshot.
 */

import { parseProject, type GeoLibreProject } from "@geolibre/core";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { BaseDirectory, mkdir, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import type { StartupSettings } from "../../hooks/useDesktopSettings";
import { isAndroidContentUri, writeInPlaceWithAndroidFallback } from "../android-content-uri";
import { isTauri } from "../is-tauri";
import { startupProjectPath } from "../startup-project";
import {
  readStartupSnapshot,
  STARTUP_SNAPSHOT_DIR,
  writeStartupSnapshot,
  type StartupSnapshotIo,
  type StartupSnapshotSlot,
} from "../startup-project-snapshot";
import {
  openLocalDataFileWithFallback,
  saveTextFileBrowser,
  type BrowserFilePickerType,
  type BrowserFilePickerWindow,
} from "./file-dialogs";
import {
  buildProjectLocalReferences,
  injectProjectLocalReferences,
  readProjectLocalReferences,
  resolveProjectLocalReferences,
  setPendingLocalRelocation,
} from "./project-local-references";
import { migrateProjectText, SUPPORTED_PROJECT_VERSION } from "./project-migrations";
import { notify } from "../notify";
import i18next from "i18next";
import { writeProjectTextFile } from "./atomic-project-write";
import { localPathExists } from "./local-fs";
import { ensureGeoLibreProjectExtension, isAbsoluteLocalPath, isHttpUrl } from "./paths";
import { isAbortError } from "./shared";

const GEOLIBRE_PROJECT_FILE_TYPES: BrowserFilePickerType[] = [
  {
    description: "GeoLibre Project",
    accept: {
      "application/json": [".geolibre", ".json"],
    },
  },
];

/**
 * Parse a project file's text after running the format migration chain on
 * it (`project-migrations.ts`): a 0.1.0 or version-less file is upgraded, a
 * file from a newer format is opened as is with a warning. The text handed
 * to the local-reference reader stays the original bytes.
 */
export function parseProjectText(text: string): GeoLibreProject {
  const migration = migrateProjectText(text);
  const project = parseProject(migration.text);
  if (migration.newerThanSupported) {
    notify.warning(
      i18next.t("notifications.projectNewerFormat", {
        version: migration.toVersion ?? "?",
        supported: SUPPORTED_PROJECT_VERSION,
      }),
      { dedupeKey: "project-format-newer" },
    );
  } else if (migration.applied.some((id) => id.includes("→")) || migration.fromVersion === null) {
    notify.info(
      i18next.t("notifications.projectFormatUpgraded", {
        from: migration.fromVersion ?? i18next.t("notifications.projectFormatNone"),
        to: migration.toVersion ?? SUPPORTED_PROJECT_VERSION,
      }),
      { dedupeKey: "project-format-upgraded" },
    );
  }
  return project;
}

/** Options for the project writers. */
export interface SaveProjectFileOptions {
  /**
   * Absolute local paths the project's layers reference, so the desktop can
   * record them relative to the file; see `project-local-references.ts`.
   */
  localPaths?: readonly string[];
}

/** The serialized project, with its `localReferences` block when it will be written to a local path. */
function withLocalReferences(
  content: string,
  projectPath: string,
  options?: SaveProjectFileOptions,
): string {
  if (!options?.localPaths?.length || !isAbsoluteLocalPath(projectPath)) return content;
  return injectProjectLocalReferences(
    content,
    buildProjectLocalReferences(options.localPaths, projectPath),
  );
}

/**
 * Point a just-parsed desktop project at files that moved with its folder
 * and hand any still-missing ones to the shell's restore
 * pass, which offers the "Locate folder…" prompt. Browser, URL and Android
 * document projects have no folder to be relative to.
 */
async function resolveOpenedProjectReferences(
  project: GeoLibreProject,
  path: string,
  text: string,
): Promise<void> {
  if (!isTauri() || isHttpUrl(path) || isAndroidContentUri(path) || !isAbsoluteLocalPath(path)) {
    setPendingLocalRelocation(null);
    return;
  }
  const references = readProjectLocalReferences(text);
  if (!references) {
    setPendingLocalRelocation(null);
    return;
  }
  const outcome = await resolveProjectLocalReferences(project, path, references, localPathExists);
  if (outcome.relocated.length > 0) {
    console.info(
      `[GeoLibre] ${outcome.relocated.length} local file reference(s) followed the project folder.`,
    );
  }
  setPendingLocalRelocation({ projectPath: path, references, ...outcome });
}

export interface OpenedProjectFile {
  project: GeoLibreProject;
  path: string;
  text: string;
}

/**
 * Open a project supplied as text by drag-and-drop or an OS "open with": the
 * same migration and local-reference handling as the file openers, so a
 * version-less file or a moved folder behaves the same however the project
 * arrived. `path` is `null` for a browser drop, which has no folder.
 */
export async function openProjectText(
  text: string,
  path: string | null,
): Promise<{ project: GeoLibreProject; path: string | null; text: string }> {
  const project = parseProjectText(text);
  if (path === null) setPendingLocalRelocation(null);
  else await resolveOpenedProjectReferences(project, path, text);
  return { project, path, text };
}

async function openProjectFileBrowser(): Promise<OpenedProjectFile | null> {
  const pickerWindow = window as BrowserFilePickerWindow;
  if (pickerWindow.showOpenFilePicker) {
    try {
      const [handle] = await pickerWindow.showOpenFilePicker({
        multiple: false,
        types: GEOLIBRE_PROJECT_FILE_TYPES,
        excludeAcceptAllOption: false,
      });
      if (!handle) return null;
      const file = await handle.getFile();
      const text = await file.text();
      return {
        project: parseProjectText(text),
        path: handle.name || file.name,
        text,
      };
    } catch (error) {
      if (isAbortError(error)) return null;
      console.warn("Browser project file picker failed", error);
    }
  }

  const result = await openLocalDataFileWithFallback({
    filters: [{ name: "GeoLibre Project", extensions: ["geolibre", "json"] }],
    accept: ".geolibre,.json,.geolibre.json",
    readText: true,
  });
  if (!result?.text) return null;
  return {
    project: parseProjectText(result.text),
    path: result.path,
    text: result.text,
  };
}

/**
 * Pick a GeoLibre project and parse it.
 *
 * @returns The parsed project, the path it came from, and the raw text — which
 *   {@link saveStartupProjectSnapshot} copies verbatim rather than re-serializing
 *   the parsed form. Null if the picker was cancelled.
 */
export async function openProjectFile(): Promise<OpenedProjectFile | null> {
  if (!isTauri()) {
    return openProjectFileBrowser();
  }

  const selected = await open({
    multiple: false,
    filters: [{ name: "GeoLibre Project", extensions: ["geolibre", "json"] }],
  });
  if (!selected || typeof selected !== "string") return null;
  const text = await readTextFile(selected);
  const project = parseProjectText(text);
  await resolveOpenedProjectReferences(project, selected, text);
  return { project, path: selected, text };
}

/** Pick a QGIS project and return its raw bytes for the import converter. */
export async function openQgisProjectFile(): Promise<{
  data: ArrayBuffer;
  path: string;
} | null> {
  const result = await openLocalDataFileWithFallback({
    filters: [{ name: "QGIS Project", extensions: ["qgz", "qgs"] }],
    accept: ".qgz,.qgs",
    readBinary: true,
  });
  if (!result?.data) return null;
  return { data: result.data, path: result.path };
}

/** Pick an ArcGIS Pro project/map and return its raw bytes for the CIM converter. */
export async function openArcgisProjectFile(): Promise<{
  data: ArrayBuffer;
  path: string;
} | null> {
  const result = await openLocalDataFileWithFallback({
    filters: [{ name: "ArcGIS Pro Project", extensions: ["aprx", "mapx"] }],
    accept: ".aprx,.mapx",
    readBinary: true,
  });
  if (!result?.data) return null;
  return { data: result.data, path: result.path };
}

/**
 * Thrown when a recent project is permanently gone (HTTP 404/410 or a local
 * file that no longer exists), signalling the caller that the entry can be
 * safely forgotten. Transient failures throw a plain `Error` instead so the
 * entry is preserved for a retry.
 */
export class RecentProjectGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecentProjectGoneError";
  }
}

/**
 * Snapshot files live in the app's private data directory, the one place the
 * `fs` plugin's default scope allows without a dialog having handed us the path
 * — and on Android the one place still readable after the process restart that
 * kills a `content://` grant.
 */
const startupSnapshotIo: StartupSnapshotIo = {
  write: async (file, content) => {
    await mkdir(STARTUP_SNAPSHOT_DIR, {
      baseDir: BaseDirectory.AppLocalData,
      recursive: true,
    });
    await writeTextFile(`${STARTUP_SNAPSHOT_DIR}/${file}`, content, {
      baseDir: BaseDirectory.AppLocalData,
    });
  },
  read: (file) =>
    readTextFile(`${STARTUP_SNAPSHOT_DIR}/${file}`, {
      baseDir: BaseDirectory.AppLocalData,
    }),
};

/**
 * Keep a restorable copy of a project the startup preference will reopen
 * (GeoLibre#1948). A no-op unless the path is an Android `content://` URI, whose
 * read grant does not survive the process — every other path can simply be
 * re-read.
 *
 * @param path - The path or content URI the project was opened from or saved to.
 * @param text - The serialized project.
 * @param settings - The committed startup preference.
 * @returns The slot written, or null when nothing was.
 */
export async function saveStartupProjectSnapshot(
  path: string,
  text: string,
  settings: StartupSettings,
): Promise<StartupSnapshotSlot | null> {
  if (!isTauri()) return null;
  return writeStartupSnapshot(path, text, settings, startupSnapshotIo);
}

/**
 * Make sure the project a *newly saved* startup preference points at has a
 * restorable copy, reading it now rather than waiting for the next open or save.
 *
 * This is the moment the user's own steps land on: open a project from device
 * storage, then go to Settings and ask for it back on the next launch. Nothing
 * re-reads the project in between, so without this the preference would be
 * saved with no copy behind it and the next launch would still come up empty.
 * Reading works here and only here, because the picker's `content://` grant is
 * alive until this process ends -- which is exactly what the copy outlives.
 *
 * @param settings - The startup preference being committed.
 * @param recentProjects - Recent projects, to resolve "reopen the last project".
 * @returns The slot written, or null when there was nothing to copy.
 */
export async function ensureStartupProjectSnapshot(
  settings: StartupSettings,
  recentProjects: readonly { path: string }[],
): Promise<StartupSnapshotSlot | null> {
  if (!isTauri()) return null;
  const path = startupProjectPath(settings, recentProjects);
  // Only a content URI needs a copy; every other path can be re-read on its own.
  if (!path || !isAndroidContentUri(path)) return null;
  let text: string;
  try {
    text = await readTextFile(path);
  } catch (error) {
    // The grant is already gone -- the project was opened in an earlier session
    // and only reopened from the recent list, say. Nothing to copy, so the next
    // launch reports the unavailable-project banner and the copy is made the
    // next time the project is actually opened or saved.
    console.warn("Could not read the startup project to keep a restorable copy.", error);
    return null;
  }
  return writeStartupSnapshot(path, text, settings, startupSnapshotIo);
}

// Refuse to buffer absurdly large responses into memory (25 MB).
const MAX_PROJECT_URL_BYTES = 25 * 1024 * 1024;

function isFileMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  // Match filesystem "missing file" signals only. Avoid broad substrings like
  // "not found" / "cannot find" that also appear in transient IPC errors
  // (e.g. "Command not found", Windows os error 3 for a disconnected drive).
  return /no such file|os error 2|\benoent\b|cannot find the file|file not found|does not exist/i.test(
    message,
  );
}

/**
 * Reopen a project from a remembered path, URL, or Android content URI.
 *
 * @param path - The remembered location.
 * @param signal - Abort signal for the URL branch's fetch.
 * @returns The parsed project, the path it came from, and the raw text -- which
 *   callers hand to {@link saveStartupProjectSnapshot} so reopening from Open
 *   Recent keeps the restorable copy pointing at the project that is now the
 *   most recent one.
 */
export async function openRecentProjectFile(
  path: string,
  signal?: AbortSignal,
): Promise<{
  project: GeoLibreProject;
  path: string;
  text: string;
  /**
   * The original could not be read and this is the copy kept for it
   * (GeoLibre#1948), which predates any change made to the file since.
   * Callers tell the user so (GeoLibre#3216).
   */
  fromStoredCopy?: true;
}> {
  if (isHttpUrl(path)) {
    const response = await fetch(path, {
      headers: { Accept: "application/json, text/plain;q=0.9, */*;q=0.8" },
      signal,
    });
    if (!response.ok) {
      const message = `Could not load project URL: HTTP ${response.status} ${response.statusText}`;
      if (response.status === 404 || response.status === 410) {
        throw new RecentProjectGoneError(message);
      }
      throw new Error(message);
    }

    // Only a present Content-Length lets us guard up front. `Number(null)` is
    // 0, which would silently pass for chunked/CDN responses that omit it.
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_PROJECT_URL_BYTES) {
      throw new Error("Project file is too large to load (over 25 MB).");
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (/\bhtml\b/i.test(contentType)) {
      throw new Error(
        `Unexpected content type "${contentType}" - the URL does not appear to be a project file.`,
      );
    }

    const body = await response.text();
    return { project: parseProjectText(body), path, text: body };
  }

  if (!isTauri()) {
    throw new Error("Recent local projects can only be reopened in GeoLibre Desktop.");
  }

  let text: string;
  try {
    // Intentionally route Android content URIs and bare `.json` paths through
    // the fs plugin rather than `read_project_file`: the backend guard rejects
    // bare `.json` so arbitrary JSON secrets cannot be read off disk, while
    // `readTextFile` is strictly bounded by Tauri's runtime fs scope (paths the
    // user already granted via a native file dialog). `.geolibre` and
    // `.geolibre.json` files use `read_project_file` so recent projects remain
    // readable across restarts without persisting broad fs scopes.
    const lowerPath = path.toLowerCase();
    const useScopedFsRead =
      isAndroidContentUri(path) ||
      (lowerPath.endsWith(".json") && !lowerPath.endsWith(".geolibre.json"));
    text = useScopedFsRead
      ? await readTextFile(path)
      : await invoke<string>("read_project_file", { path });
  } catch (error) {
    // Fall back to the copy kept for exactly this project, if there is one
    // (GeoLibre#1948). Only Android content URIs ever have one, and the source
    // path has to match, so this can never substitute a different project.
    //
    // Deliberately ahead of the missing-file check. On a real filesystem "no
    // such file" means the project is gone and the entry can be dropped; on a
    // dead SAF grant it means nothing reliable, because content providers differ
    // in how they report one -- the emulator's ExternalStorageProvider raises a
    // SecurityException, but Drive, Downloads and some OEM file managers are
    // known to report a revoked URI as a FileNotFoundException. Treating that as
    // "gone" would make `useStartupProject` forget the recent entry and reset a
    // "specific" preference to the default, silently wiping the user's chosen
    // startup project on exactly the failure this copy exists to survive.
    const snapshot = await readStartupSnapshot(path, startupSnapshotIo);
    if (snapshot !== null) {
      console.warn(
        `Reopening the stored copy of "${path}"; the original could not be read.`,
        error,
      );
      return { project: parseProjectText(snapshot), path, text: snapshot, fromStoredCopy: true };
    }
    if (isFileMissingError(error)) {
      throw new RecentProjectGoneError(`Project file no longer exists: ${path}`);
    }
    throw error;
  }

  const project = parseProjectText(text);
  await resolveOpenedProjectReferences(project, path, text);
  return { project, path, text };
}

export async function saveProjectFile(
  content: string,
  defaultName?: string,
  options?: SaveProjectFileOptions,
): Promise<string | null> {
  if (!isTauri()) {
    return saveTextFileBrowser(content, {
      defaultName: defaultName ?? "project.geolibre",
      browserTypes: GEOLIBRE_PROJECT_FILE_TYPES,
      mimeType: "application/json",
      pickerFailureWarning: "Browser project save picker failed",
    });
  }

  const path = await save({
    filters: [{ name: "GeoLibre Project", extensions: ["geolibre", "json"] }],
    defaultPath: defaultName ?? "project.geolibre",
  });
  if (!path) return null;
  const projectPath = ensureGeoLibreProjectExtension(path);
  // Temp file + rename on the desktop; see atomic-project-write.ts.
  await writeProjectTextFile(projectPath, withLocalReferences(content, projectPath, options));
  return projectPath;
}

/**
 * Save a project directly to an already-known local path without prompting.
 * Falls back to the save dialog when not running in Tauri (the browser never
 * has a writable filesystem path) or when the path is an HTTP(S) URL.
 *
 * @param content - The serialized project to write.
 * @param path - The path the project was opened from or last saved to.
 * @param fallbackName - File name for the save dialog when an attempted
 *   in-place write is refused, and only when the path carries no usable name of
 *   its own. The two branches below never attempt one, so they pass the path
 *   itself as the dialog's name and ignore this.
 * @returns The path actually written, or null if a fallback dialog was
 *   cancelled.
 */
export async function saveProjectFileToPath(
  content: string,
  path: string,
  fallbackName?: string,
  options?: SaveProjectFileOptions,
): Promise<string | null> {
  if (!isTauri() || isHttpUrl(path)) {
    return saveProjectFile(content, path, options);
  }
  // On Android a project opened through the document picker carries a read-only
  // `content://` grant, so writing back to it is refused and Save fails outright
  // (GeoLibre#1833). The save dialog asks Android to *create* the document,
  // which does grant write, so the fallback below recovers; see
  // `writeInPlaceWithAndroidFallback` for why it cannot lose data.
  return writeInPlaceWithAndroidFallback(
    withLocalReferences(content, path, options),
    path,
    fallbackName,
    {
      write: async (target, text) => {
        await writeProjectTextFile(target, text);
      },
      // The dialog picks a new path, so its references are built from the
      // original content for that path rather than carried over.
      saveAs: (_written, name) => saveProjectFile(content, name, options),
    },
  );
}
