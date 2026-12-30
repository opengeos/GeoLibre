/**
 * Portable snapshot bundle v1.
 *
 * A snapshot is a folder that holds everything a project needs to open on
 * another machine or from another path:
 *
 * ```text
 * <name>.geolibre-snapshot/
 * ├── project.geolibre.json   the project, its local references pointing into data/
 * ├── manifest.json           format, generator, sha256 + byte size of every file
 * └── data/<file>…            byte-for-byte copies of the local data files
 * ```
 *
 * The project inside the bundle carries absolute paths into `data/` for the
 * machine that wrote it plus the `localReferences` block, so when the folder
 * is moved or copied the opener repoints every layer without a prompt.
 * Shapefile and raster sidecars (`.dbf`, `.prj`, `.aux.xml`, …) travel with
 * their file under the same bundle name. Credentials are stripped before the
 * project is written (a snapshot may travel through shared storage).
 *
 * The bundle is written through an I/O adapter so the same code runs on the
 * desktop and in tests. The adapter stages the folder as
 * `<name>.geolibre-snapshot.partial`, copies into it, and renames it into
 * place at the end; a failure discards the staging folder, so a bundle either
 * exists completely or not at all, and nothing existing is ever overwritten.
 * On the desktop the copies stream through Rust commands (see
 * `src-tauri/src/local_files/snapshot.rs`), which read files the webview's
 * fs scope does not cover and never hold a file in webview memory.
 */
import { serializeProject, type GeoLibreProject } from "@geolibre/core";
import { extractProjectLocalPaths } from "../local-archive-reauth";
import { SHAPEFILE_SIDECAR_EXTENSIONS } from "./paths";
import {
  basenameOf,
  buildProjectLocalReferences,
  injectProjectLocalReferences,
  rewriteProjectLocalPaths,
} from "./project-local-references";

export const PORTABLE_SNAPSHOT_FORMAT = "geolibre-portable-snapshot";
export const PORTABLE_SNAPSHOT_VERSION = 1;
// SYNC: SNAPSHOT_FOLDER_SUFFIX in src-tauri/src/local_files/snapshot.rs.
export const PORTABLE_SNAPSHOT_FOLDER_SUFFIX = ".geolibre-snapshot";
export const PORTABLE_SNAPSHOT_PROJECT_FILE = "project.geolibre.json";
export const PORTABLE_SNAPSHOT_MANIFEST_FILE = "manifest.json";
export const PORTABLE_SNAPSHOT_DATA_DIR = "data";
/**
 * Per-file and whole-bundle limits. Copies stream on the desktop, so these only
 * stop a runaway reference (a multi-terabyte archive) before anything is written.
 */
export const PORTABLE_SNAPSHOT_MAX_FILE_BYTES = 16 * 1024 * 1024 * 1024;
export const PORTABLE_SNAPSHOT_MAX_TOTAL_BYTES = 64 * 1024 * 1024 * 1024;

/** Raster sidecars copied with a GeoTIFF: appended to the file name, or replacing its extension. */
const RASTER_SIDECAR_SUFFIXES = [".aux.xml", ".ovr"];
const RASTER_WORLD_FILE_EXTENSIONS = ["tfw", "wld"];
const RASTER_EXTENSIONS = new Set(["tif", "tiff", "geotiff"]);

export interface PortableSnapshotFileEntry {
  /** Path inside the bundle, `/`-separated (`data/roads.geojson`). */
  file: string;
  sha256: string;
  bytes: number;
  /** Where the file was on the machine that wrote the bundle. */
  sourcePath: string;
  /** For a sidecar: the bundle file it belongs to. */
  sidecarOf?: string;
}

export type PortableSnapshotSkipReason = "directory" | "unsupported";

/** A referenced source the bundle could not copy; its layer keeps the original reference. */
export interface PortableSnapshotSkipped {
  sourcePath: string;
  reason: PortableSnapshotSkipReason;
}

export interface PortableSnapshotManifest {
  format: typeof PORTABLE_SNAPSHOT_FORMAT;
  version: typeof PORTABLE_SNAPSHOT_VERSION;
  createdAt: string;
  generator: { name: string; version: string };
  project: {
    file: typeof PORTABLE_SNAPSHOT_PROJECT_FILE;
    name: string;
    sha256: string;
    bytes: number;
    /** The project file the snapshot was taken from, when it had one. */
    sourcePath: string | null;
  };
  files: PortableSnapshotFileEntry[];
  skipped: PortableSnapshotSkipped[];
  totalBytes: number;
}

export interface PortableSnapshotSourceStat {
  /** `unsupported`: a path the platform refuses to inspect or copy. */
  kind: "file" | "directory" | "missing" | "unsupported";
  bytes: number;
}

export interface PortableSnapshotWritten {
  bytes: number;
  sha256: string;
}

/**
 * Filesystem the bundle is written through. `begin` creates the staging
 * folder and must throw a {@link PortableSnapshotError} with code
 * `destination-exists` when the destination (or a leftover staging folder,
 * reported in `detail.stagingDir`) is already there; `copyFile` and
 * `writeText` create files under the staging folder and must fail when the
 * file exists; `finish` renames the staging folder into place and returns the
 * final path; `discard` removes the staging folder after a failure.
 */
export interface PortableSnapshotIo {
  stat: (path: string) => Promise<PortableSnapshotSourceStat>;
  begin: (destinationDir: string) => Promise<string>;
  copyFile: (
    stagingDir: string,
    sourcePath: string,
    file: string,
  ) => Promise<PortableSnapshotWritten>;
  writeText: (stagingDir: string, file: string, text: string) => Promise<PortableSnapshotWritten>;
  finish: (stagingDir: string) => Promise<string>;
  discard: (stagingDir: string) => Promise<void>;
  now?: () => Date;
}

export interface PortableSnapshotPlanEntry {
  sourcePath: string;
  /** Bundle-relative path (`data/<name>`). */
  file: string;
}

export interface PortableSnapshotFilePlan extends PortableSnapshotPlanEntry {
  bytes: number;
  /** For a sidecar: the bundle file of the source it accompanies. */
  sidecarOf?: string;
}

export interface PortableSnapshotPlan {
  /** Every file to copy: referenced sources first, then their sidecars. */
  files: PortableSnapshotFilePlan[];
  /** Referenced sources that are not copied. */
  skipped: PortableSnapshotSkipped[];
  totalBytes: number;
}

export interface ExportPortableSnapshotOptions {
  /** Absolute folder to create; must not exist yet. */
  destinationDir: string;
  /** The project file it came from, recorded in the manifest. */
  sourceProjectPath: string | null;
  generator: { name: string; version: string };
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface ExportPortableSnapshotResult {
  destinationDir: string;
  projectPath: string;
  manifestPath: string;
  manifest: PortableSnapshotManifest;
}

export class PortableSnapshotError extends Error {
  constructor(
    message: string,
    readonly code: "destination-exists" | "too-large" | "source-missing" | "write-failed",
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PortableSnapshotError";
  }
}

const WINDOWS_RESERVED_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A file name safe for every platform: no separators, no control characters,
 * no Windows reserved device name, no trailing dot or space, bounded length.
 */
export function safeBundleFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/]+/g, "_")
    .replace(/[\x00-\x1f<>:"|?*]/g, "_")
    .replace(/^\.+/, "_")
    .trim()
    .replace(/[. ]+$/, "");
  const bounded = cleaned.length > 150 ? cleaned.slice(-150) : cleaned;
  const stem = bounded.split(".")[0] ?? "";
  const named = WINDOWS_RESERVED_STEM.test(stem) ? `_${bounded}` : bounded;
  return named || "file";
}

/** Folder name for a project's snapshot: `<slug>.geolibre-snapshot`. */
export function portableSnapshotFolderName(projectName: string): string {
  const slug =
    safeBundleFileName(projectName)
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "") || "project";
  return `${slug}${PORTABLE_SNAPSHOT_FOLDER_SUFFIX}`;
}

/**
 * Decide where each local file lands inside the bundle. Same-named files from
 * different folders get a numeric suffix before the extension so nothing is
 * lost; order follows the layers.
 */
export function planPortableSnapshot(localPaths: readonly string[]): PortableSnapshotPlanEntry[] {
  const used = new Set<string>();
  const seenSources = new Set<string>();
  const plan: PortableSnapshotPlanEntry[] = [];
  for (const sourcePath of localPaths) {
    if (seenSources.has(sourcePath)) continue;
    seenSources.add(sourcePath);
    const base = safeBundleFileName(basenameOf(sourcePath));
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let candidate = base;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${stem}-${n}${ext}`;
    used.add(candidate.toLowerCase());
    plan.push({ sourcePath, file: `${PORTABLE_SNAPSHOT_DATA_DIR}/${candidate}` });
  }
  return plan;
}

function splitExtension(path: string): { stem: string; ext: string } {
  const name = basenameOf(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return { stem: path, ext: "" };
  const ext = name.slice(dot + 1);
  return { stem: path.slice(0, path.length - ext.length - 1), ext };
}

/** Match a sidecar's extension case to its primary's (`ROADS.SHP` → `ROADS.DBF`). */
function matchCase(extension: string, like: string): string {
  return like === like.toUpperCase() && like !== like.toLowerCase()
    ? extension.toUpperCase()
    : extension;
}

/**
 * The sidecar files that may accompany `sourcePath`, as pairs of the path to
 * probe and the suffix to append to the primary's bundle stem.
 */
export function portableSnapshotSidecarCandidates(
  sourcePath: string,
): Array<{ path: string; bundleSuffix: string }> {
  const { stem, ext } = splitExtension(sourcePath);
  const lower = ext.toLowerCase();
  if (lower === "shp") {
    return SHAPEFILE_SIDECAR_EXTENSIONS.map((sidecar) => ({
      path: `${stem}.${matchCase(sidecar, ext)}`,
      bundleSuffix: `.${matchCase(sidecar, ext)}`,
    }));
  }
  if (RASTER_EXTENSIONS.has(lower)) {
    return [
      ...RASTER_SIDECAR_SUFFIXES.map((suffix) => ({
        path: `${sourcePath}${suffix}`,
        bundleSuffix: `.${ext}${suffix}`,
      })),
      ...RASTER_WORLD_FILE_EXTENSIONS.map((world) => ({
        path: `${stem}.${matchCase(world, ext)}`,
        bundleSuffix: `.${matchCase(world, ext)}`,
      })),
    ];
  }
  return [];
}

/**
 * Inspect every referenced local path and decide what the bundle copies:
 * regular files and their existing sidecars, with sizes; folder-backed and
 * unsupported sources are listed as skipped. A referenced file that is
 * missing fails the plan, before anything is created.
 */
export async function planPortableSnapshotFiles(
  io: PortableSnapshotIo,
  localPaths: readonly string[],
): Promise<PortableSnapshotPlan> {
  const skipped: PortableSnapshotSkipped[] = [];
  const sources: string[] = [];
  const sizes = new Map<string, number>();
  for (const sourcePath of new Set(localPaths)) {
    const stat = await io.stat(sourcePath);
    if (stat.kind === "file") {
      sources.push(sourcePath);
      sizes.set(sourcePath, stat.bytes);
    } else if (stat.kind === "missing") {
      throw new PortableSnapshotError(`Could not find ${sourcePath}`, "source-missing", {
        sourcePath,
      });
    } else {
      skipped.push({ sourcePath, reason: stat.kind });
    }
  }
  const files: PortableSnapshotFilePlan[] = planPortableSnapshot(sources).map((entry) => ({
    ...entry,
    bytes: sizes.get(entry.sourcePath) ?? 0,
  }));
  const usedFiles = new Set(files.map((entry) => entry.file.toLowerCase()));
  const usedSources = new Set(sources);
  for (const primary of [...files]) {
    const { stem: bundleStem } = splitExtension(primary.file);
    for (const candidate of portableSnapshotSidecarCandidates(primary.sourcePath)) {
      if (usedSources.has(candidate.path)) continue;
      const file = `${bundleStem}${candidate.bundleSuffix}`;
      if (usedFiles.has(file.toLowerCase())) continue;
      const stat = await io.stat(candidate.path);
      if (stat.kind !== "file") continue;
      usedSources.add(candidate.path);
      usedFiles.add(file.toLowerCase());
      files.push({
        sourcePath: candidate.path,
        file,
        bytes: stat.bytes,
        sidecarOf: primary.file,
      });
    }
  }
  return {
    files,
    skipped,
    totalBytes: files.reduce((total, entry) => total + entry.bytes, 0),
  };
}

function joinBundlePath(dir: string, relative: string): string {
  const windows = /^[a-z]:[\\/]/i.test(dir);
  const sep = windows && dir.includes("\\") ? "\\" : "/";
  const trimmed = dir.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${windows ? relative.replace(/\//g, sep) : relative}`;
}

/**
 * The project text to write into the bundle: layers repointed at the copies
 * under `destinationDir/data/`, with the relative-reference block so the bundle
 * can move afterwards. Sources that were skipped keep their original reference.
 */
export function buildPortableProjectText(
  project: GeoLibreProject,
  destinationDir: string,
  plan: readonly PortableSnapshotPlanEntry[],
): string {
  const mapping = new Map(
    plan.map((entry) => [entry.sourcePath, joinBundlePath(destinationDir, entry.file)]),
  );
  const portable: GeoLibreProject = {
    ...project,
    layers: rewriteProjectLocalPaths(project.layers, mapping),
  };
  const text = serializeProject(portable);
  const projectPath = joinBundlePath(destinationDir, PORTABLE_SNAPSHOT_PROJECT_FILE);
  return injectProjectLocalReferences(
    text,
    buildProjectLocalReferences([...mapping.values()], projectPath),
  );
}

function tooLarge(message: string, detail: Record<string, unknown>): PortableSnapshotError {
  return new PortableSnapshotError(message, "too-large", detail);
}

/**
 * Write the bundle. The plan (sizes included) is settled before any folder is
 * created, so a missing or oversize source fails without leaving anything
 * behind; the destination must not exist. Returns the manifest that was
 * written, under the final folder path.
 */
export async function exportPortableSnapshot(
  io: PortableSnapshotIo,
  project: GeoLibreProject,
  options: ExportPortableSnapshotOptions,
): Promise<ExportPortableSnapshotResult> {
  const { destinationDir } = options;
  const maxFileBytes = options.maxFileBytes ?? PORTABLE_SNAPSHOT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? PORTABLE_SNAPSHOT_MAX_TOTAL_BYTES;
  const plan = await planPortableSnapshotFiles(io, extractProjectLocalPaths(project.layers));
  for (const entry of plan.files) {
    if (entry.bytes > maxFileBytes) {
      throw tooLarge(`${entry.sourcePath} exceeds the per-file limit`, {
        sourcePath: entry.sourcePath,
        bytes: entry.bytes,
        limit: maxFileBytes,
      });
    }
  }
  if (plan.totalBytes > maxTotalBytes) {
    throw tooLarge("The snapshot exceeds the total size limit", {
      bytes: plan.totalBytes,
      limit: maxTotalBytes,
    });
  }

  const stagingDir = await io.begin(destinationDir);
  try {
    const files: PortableSnapshotFileEntry[] = [];
    for (const entry of plan.files) {
      const written = await io.copyFile(stagingDir, entry.sourcePath, entry.file);
      files.push({
        file: entry.file,
        sha256: written.sha256,
        bytes: written.bytes,
        sourcePath: entry.sourcePath,
        ...(entry.sidecarOf ? { sidecarOf: entry.sidecarOf } : {}),
      });
    }
    const sources = plan.files.filter((entry) => !entry.sidecarOf);
    const projectWritten = await io.writeText(
      stagingDir,
      PORTABLE_SNAPSHOT_PROJECT_FILE,
      buildPortableProjectText(project, destinationDir, sources),
    );
    const manifest: PortableSnapshotManifest = {
      format: PORTABLE_SNAPSHOT_FORMAT,
      version: PORTABLE_SNAPSHOT_VERSION,
      createdAt: (io.now?.() ?? new Date()).toISOString(),
      generator: options.generator,
      project: {
        file: PORTABLE_SNAPSHOT_PROJECT_FILE,
        name: project.name,
        sha256: projectWritten.sha256,
        bytes: projectWritten.bytes,
        sourcePath: options.sourceProjectPath,
      },
      files,
      skipped: plan.skipped,
      totalBytes: files.reduce((total, entry) => total + entry.bytes, 0) + projectWritten.bytes,
    };
    await io.writeText(
      stagingDir,
      PORTABLE_SNAPSHOT_MANIFEST_FILE,
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    const finalDir = await io.finish(stagingDir);
    return {
      destinationDir: finalDir,
      projectPath: joinBundlePath(finalDir, PORTABLE_SNAPSHOT_PROJECT_FILE),
      manifestPath: joinBundlePath(finalDir, PORTABLE_SNAPSHOT_MANIFEST_FILE),
      manifest,
    };
  } catch (error) {
    // Nothing of a failed export stays behind; when even the cleanup fails the
    // caller can name the folder that remains.
    let leftover: string | null = null;
    try {
      await io.discard(stagingDir);
    } catch {
      leftover = stagingDir;
    }
    if (error instanceof PortableSnapshotError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new PortableSnapshotError(`Could not write the snapshot: ${reason}`, "write-failed", {
      destinationDir,
      leftover,
      reason,
    });
  }
}
