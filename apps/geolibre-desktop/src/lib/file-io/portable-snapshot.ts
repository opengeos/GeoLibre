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
 * machine that wrote it plus the `localReferences` block, so when
 * the folder is moved or copied the opener repoints every layer without a
 * prompt. Credentials are stripped before the project is written (a snapshot
 * may travel through shared storage). The copy is streamed file by file
 * through an I/O adapter so the same code runs on the desktop (plugin-fs) and
 * in tests (an in-memory map). Nothing is ever overwritten: the destination
 * folder must not exist.
 */
import { serializeProject, type GeoLibreProject } from "@geolibre/core";
import { extractProjectLocalPaths } from "../local-archive-reauth";
import {
  basenameOf,
  buildProjectLocalReferences,
  injectProjectLocalReferences,
  rewriteProjectLocalPaths,
} from "./project-local-references";

export const PORTABLE_SNAPSHOT_FORMAT = "geolibre-portable-snapshot";
export const PORTABLE_SNAPSHOT_VERSION = 1;
export const PORTABLE_SNAPSHOT_FOLDER_SUFFIX = ".geolibre-snapshot";
export const PORTABLE_SNAPSHOT_PROJECT_FILE = "project.geolibre.json";
export const PORTABLE_SNAPSHOT_MANIFEST_FILE = "manifest.json";
export const PORTABLE_SNAPSHOT_DATA_DIR = "data";
/** Per-file and whole-bundle limits for v1, which copies each file through memory. */
export const PORTABLE_SNAPSHOT_MAX_FILE_BYTES = 1024 * 1024 * 1024;
export const PORTABLE_SNAPSHOT_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;

export interface PortableSnapshotFileEntry {
  /** Path inside the bundle, `/`-separated (`data/roads.geojson`). */
  file: string;
  sha256: string;
  bytes: number;
  /** Where the file was on the machine that wrote the bundle. */
  sourcePath: string;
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
  totalBytes: number;
}

/** Filesystem the bundle is written to and verified against. */
export interface PortableSnapshotIo {
  readFile: (path: string) => Promise<Uint8Array>;
  /** Must fail when the file exists: a snapshot never overwrites. */
  writeNewFile: (path: string, bytes: Uint8Array) => Promise<void>;
  mkdir: (path: string) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
  /** Byte size without reading, when the platform offers it. */
  fileSize?: (path: string) => Promise<number | undefined>;
  sha256?: (bytes: Uint8Array) => Promise<string>;
  now?: () => Date;
}

export interface PortableSnapshotPlanEntry {
  sourcePath: string;
  /** Bundle-relative path (`data/<name>`). */
  file: string;
}

export interface ExportPortableSnapshotOptions {
  /** Absolute folder to create; must not exist yet. */
  destinationDir: string;
  /** The project file it came from, recorded in the manifest. */
  sourceProjectPath: string | null;
  generator: { name: string; version: string };
  maxFileBytes?: number;
  maxTotalBytes?: number;
  onProgress?: (done: number, total: number, file: string) => void;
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
    readonly code: "destination-exists" | "too-large" | "source-missing" | "invalid-manifest",
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PortableSnapshotError";
  }
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 over bytes through Web Crypto (browser, webview and Node alike). */
export async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("SHA-256 is unavailable: Web Crypto is missing");
  const view =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.slice().buffer;
  return toHex(await subtle.digest("SHA-256", view as ArrayBuffer));
}

/** A file name safe for every platform: no separators, no control characters, bounded length. */
export function safeBundleFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/]+/g, "_")
    .replace(/[\x00-\x1f<>:"|?*]/g, "_")
    .replace(/^\.+/, "_")
    .trim();
  const bounded = cleaned.length > 150 ? cleaned.slice(-150) : cleaned;
  return bounded || "file";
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

function joinBundlePath(dir: string, relative: string): string {
  const windows = /^[a-z]:[\\/]/i.test(dir);
  const sep = windows && dir.includes("\\") ? "\\" : "/";
  const trimmed = dir.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${windows ? relative.replace(/\//g, sep) : relative}`;
}

/**
 * The project text to write into the bundle: layers repointed at the copies
 * under `destinationDir/data/`, with the relative-reference block so the bundle
 * can move afterwards.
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

/**
 * Write the bundle. Sizes are checked before any byte is copied, so a
 * too-large project fails without leaving a half-written folder; the
 * destination must not exist. Returns the manifest that was written.
 */
export async function exportPortableSnapshot(
  io: PortableSnapshotIo,
  project: GeoLibreProject,
  options: ExportPortableSnapshotOptions,
): Promise<ExportPortableSnapshotResult> {
  const { destinationDir } = options;
  const maxFileBytes = options.maxFileBytes ?? PORTABLE_SNAPSHOT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? PORTABLE_SNAPSHOT_MAX_TOTAL_BYTES;
  const sha256 = io.sha256 ?? sha256Bytes;
  if (await io.exists(destinationDir)) {
    throw new PortableSnapshotError(
      `Destination already exists: ${destinationDir}`,
      "destination-exists",
      { destinationDir },
    );
  }
  const plan = planPortableSnapshot(extractProjectLocalPaths(project.layers));

  // Size gate first, when the platform can tell sizes cheaply.
  if (io.fileSize) {
    let total = 0;
    for (const entry of plan) {
      const size = await io.fileSize(entry.sourcePath);
      if (size === undefined) continue;
      if (size > maxFileBytes) {
        throw new PortableSnapshotError(
          `${entry.sourcePath} exceeds the per-file limit`,
          "too-large",
          { sourcePath: entry.sourcePath, bytes: size, limit: maxFileBytes },
        );
      }
      total += size;
    }
    if (total > maxTotalBytes) {
      throw new PortableSnapshotError("The snapshot exceeds the total size limit", "too-large", {
        bytes: total,
        limit: maxTotalBytes,
      });
    }
  }

  await io.mkdir(destinationDir);
  await io.mkdir(joinBundlePath(destinationDir, PORTABLE_SNAPSHOT_DATA_DIR));

  const files: PortableSnapshotFileEntry[] = [];
  let totalBytes = 0;
  for (const [index, entry] of plan.entries()) {
    options.onProgress?.(index, plan.length, entry.file);
    let bytes: Uint8Array;
    try {
      bytes = await io.readFile(entry.sourcePath);
    } catch (error) {
      throw new PortableSnapshotError(
        `Could not read ${entry.sourcePath}: ${error instanceof Error ? error.message : String(error)}`,
        "source-missing",
        { sourcePath: entry.sourcePath },
      );
    }
    if (bytes.byteLength > maxFileBytes) {
      throw new PortableSnapshotError(
        `${entry.sourcePath} exceeds the per-file limit`,
        "too-large",
        {
          sourcePath: entry.sourcePath,
          bytes: bytes.byteLength,
          limit: maxFileBytes,
        },
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new PortableSnapshotError("The snapshot exceeds the total size limit", "too-large", {
        bytes: totalBytes,
        limit: maxTotalBytes,
      });
    }
    await io.writeNewFile(joinBundlePath(destinationDir, entry.file), bytes);
    files.push({
      file: entry.file,
      sha256: await sha256(bytes),
      bytes: bytes.byteLength,
      sourcePath: entry.sourcePath,
    });
  }
  options.onProgress?.(plan.length, plan.length, PORTABLE_SNAPSHOT_PROJECT_FILE);

  const projectText = buildPortableProjectText(project, destinationDir, plan);
  const projectBytes = new TextEncoder().encode(projectText);
  const projectPath = joinBundlePath(destinationDir, PORTABLE_SNAPSHOT_PROJECT_FILE);
  await io.writeNewFile(projectPath, projectBytes);

  const manifest: PortableSnapshotManifest = {
    format: PORTABLE_SNAPSHOT_FORMAT,
    version: PORTABLE_SNAPSHOT_VERSION,
    createdAt: (io.now?.() ?? new Date()).toISOString(),
    generator: options.generator,
    project: {
      file: PORTABLE_SNAPSHOT_PROJECT_FILE,
      name: project.name,
      sha256: await sha256(projectBytes),
      bytes: projectBytes.byteLength,
      sourcePath: options.sourceProjectPath,
    },
    files,
    totalBytes: totalBytes + projectBytes.byteLength,
  };
  const manifestPath = joinBundlePath(destinationDir, PORTABLE_SNAPSHOT_MANIFEST_FILE);
  await io.writeNewFile(
    manifestPath,
    new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
  );
  return { destinationDir, projectPath, manifestPath, manifest };
}

export interface VerifyPortableSnapshotResult {
  ok: boolean;
  manifest: PortableSnapshotManifest;
  missing: string[];
  mismatched: string[];
}

function isManifest(value: unknown): value is PortableSnapshotManifest {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return (
    m.format === PORTABLE_SNAPSHOT_FORMAT &&
    m.version === PORTABLE_SNAPSHOT_VERSION &&
    !!m.project &&
    typeof m.project === "object" &&
    Array.isArray(m.files)
  );
}

/** Read and check a bundle: every listed file present with the recorded SHA-256. */
export async function verifyPortableSnapshot(
  io: PortableSnapshotIo,
  bundleDir: string,
): Promise<VerifyPortableSnapshotResult> {
  const sha256 = io.sha256 ?? sha256Bytes;
  let manifest: unknown;
  try {
    manifest = JSON.parse(
      new TextDecoder().decode(
        await io.readFile(joinBundlePath(bundleDir, PORTABLE_SNAPSHOT_MANIFEST_FILE)),
      ),
    );
  } catch (error) {
    throw new PortableSnapshotError(
      `Could not read the snapshot manifest: ${error instanceof Error ? error.message : String(error)}`,
      "invalid-manifest",
    );
  }
  if (!isManifest(manifest)) {
    throw new PortableSnapshotError("Not a portable snapshot manifest", "invalid-manifest");
  }
  const missing: string[] = [];
  const mismatched: string[] = [];
  const entries: Array<{ file: string; sha256: string }> = [manifest.project, ...manifest.files];
  for (const entry of entries) {
    let bytes: Uint8Array;
    try {
      bytes = await io.readFile(joinBundlePath(bundleDir, entry.file));
    } catch {
      missing.push(entry.file);
      continue;
    }
    if ((await sha256(bytes)) !== entry.sha256.toLowerCase()) mismatched.push(entry.file);
  }
  return { ok: missing.length === 0 && mismatched.length === 0, manifest, missing, mismatched };
}
