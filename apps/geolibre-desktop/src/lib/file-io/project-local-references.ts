/**
 * Relative data references for `.geolibre` projects.
 *
 * Layers keep their absolute `sourcePath`, `metadata.*Path` and local
 * protocol URLs (`geolibre-mbtiles://…`, `local-cog://…`): every reader in the
 * app expects absolute paths and older GeoLibre builds must still open the
 * file. On save the desktop additionally writes a top-level
 * `localReferences` block that records, for each local file, its path
 * relative to the project file. On open, a file that is no longer at its
 * absolute path is looked for at that relative location first, so a project
 * folder that was moved, renamed, copied to another machine or restored from a
 * backup reopens without any prompt. Files that are at neither place are
 * reported so the shell can offer a "Locate folder…" prompt
 * (`relocate-local-files.ts`).
 *
 * The in-memory project never carries the block: it is read straight from the
 * file's text on open and injected into the serialized text on save, so the
 * serializer and the store need no knowledge of it.
 */
import type { GeoLibreLayer, GeoLibreProject } from "@geolibre/core";
import { extractLocalPathFromReference } from "../local-archive-reauth";

export const PROJECT_LOCAL_REFERENCES_KEY = "localReferences";
export const PROJECT_LOCAL_REFERENCES_VERSION = 1;

export interface ProjectLocalReferenceEntry {
  /** Absolute path as the layer records it. */
  path: string;
  /** The same file relative to the project file's folder, `/`-separated. */
  relative: string;
}

export interface ProjectLocalReferences {
  version: typeof PROJECT_LOCAL_REFERENCES_VERSION;
  /** Folder of the project file when it was saved (informational). */
  projectDir: string;
  entries: ProjectLocalReferenceEntry[];
}

/** One path change applied while resolving references. */
export interface LocalPathRelocation {
  from: string;
  to: string;
}

export interface ResolveLocalReferencesOutcome {
  relocated: LocalPathRelocation[];
  /** Absolute paths that exist neither where recorded nor at their relative location. */
  missing: string[];
}

/**
 * Whether a path exists. `undefined` means it could not be checked (for
 * instance the desktop's filesystem scope does not cover it yet).
 */
export type PathExists = (path: string) => Promise<boolean | undefined>;

const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;

function isWindowsPath(path: string): boolean {
  return WINDOWS_DRIVE_RE.test(path);
}

/** `/`-separated, no trailing separator; Windows drive letters lower-cased for comparison only. */
function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function dirnameOf(path: string): string {
  const normalized = normalizeSlashes(path);
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return "";
  if (slash === 0) return "/";
  // "C:/" keeps its slash.
  if (/^[a-z]:$/i.test(normalized.slice(0, slash))) return normalized.slice(0, slash + 1);
  return normalized.slice(0, slash);
}

export function basenameOf(path: string): string {
  const normalized = normalizeSlashes(path);
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function splitSegments(path: string): string[] {
  return normalizeSlashes(path)
    .split("/")
    .filter((segment) => segment.length > 0);
}

function sameRoot(a: string, b: string): boolean {
  const aWin = isWindowsPath(a);
  const bWin = isWindowsPath(b);
  if (aWin !== bWin) return false;
  if (!aWin) return true;
  return a.slice(0, 1).toLowerCase() === b.slice(0, 1).toLowerCase();
}

/**
 * The path of `target` relative to the folder `fromDir`, or `null` when the
 * two are on different roots (another drive on Windows). Segments compare
 * case-sensitively on POSIX and case-insensitively on Windows.
 */
export function relativePathBetween(fromDir: string, target: string): string | null {
  if (!fromDir || !target || !sameRoot(fromDir, target)) return null;
  const windows = isWindowsPath(target);
  const fromSegments = splitSegments(fromDir);
  const targetSegments = splitSegments(target);
  if (windows) {
    fromSegments[0] = fromSegments[0]?.toLowerCase();
    targetSegments[0] = targetSegments[0]?.toLowerCase();
  }
  let common = 0;
  while (
    common < fromSegments.length &&
    common < targetSegments.length &&
    (windows
      ? fromSegments[common].toLowerCase() === targetSegments[common].toLowerCase()
      : fromSegments[common] === targetSegments[common])
  ) {
    common += 1;
  }
  const ups = fromSegments.length - common;
  const rest = targetSegments.slice(common);
  if (rest.length === 0) return null;
  return [...Array<string>(ups).fill(".."), ...rest].join("/");
}

/** Join a `/`-separated relative path onto a folder, resolving `..` segments. */
export function joinRelativePath(dir: string, relative: string): string {
  const windows = isWindowsPath(dir);
  const segments = splitSegments(dir);
  const absoluteRoot = windows ? "" : "/";
  for (const segment of relative.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      // Never climb past the drive root.
      if (segments.length > (windows ? 1 : 0)) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return absoluteRoot + segments.join("/");
}

/**
 * Build the `localReferences` block for a project about to be written to
 * `projectPath`, from the absolute local paths its layers reference. Returns
 * `null` when nothing is relative-addressable.
 */
export function buildProjectLocalReferences(
  localPaths: readonly string[],
  projectPath: string,
): ProjectLocalReferences | null {
  const projectDir = dirnameOf(projectPath);
  if (!projectDir) return null;
  const seen = new Set<string>();
  const entries: ProjectLocalReferenceEntry[] = [];
  for (const path of localPaths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const relative = relativePathBetween(projectDir, path);
    if (relative) entries.push({ path, relative });
  }
  if (entries.length === 0) return null;
  return { version: PROJECT_LOCAL_REFERENCES_VERSION, projectDir, entries };
}

/**
 * Insert the block as the last member of the serialized project object,
 * matching the document's indentation. The text is the serializer's output,
 * whose top-level object closes with the final `}`.
 */
export function injectProjectLocalReferences(
  text: string,
  references: ProjectLocalReferences | null,
): string {
  if (!references) return text;
  const close = text.lastIndexOf("}");
  if (close < 0) return text;
  const head = text.slice(0, close);
  const tail = text.slice(close);
  const indentMatch = /\n([ \t]+)"[^"\n]+"\s*:/.exec(head);
  const indent = indentMatch ? indentMatch[1] : "  ";
  const trimmedHead = head.replace(/\s+$/, "");
  const empty = trimmedHead.endsWith("{");
  const body = JSON.stringify(references, null, indent.length || 2)
    .split("\n")
    .map((line, index) => (index === 0 ? line : indent + line))
    .join("\n");
  return `${trimmedHead}${empty ? "" : ","}\n${indent}${JSON.stringify(PROJECT_LOCAL_REFERENCES_KEY)}: ${body}\n${tail}`;
}

function isEntry(value: unknown): value is ProjectLocalReferenceEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.path === "string" &&
    entry.path.length > 0 &&
    typeof entry.relative === "string" &&
    entry.relative.length > 0 &&
    !entry.relative.startsWith("/") &&
    !isWindowsPath(entry.relative)
  );
}

/**
 * Read the block from a project file's text, or `null` when absent or
 * malformed. Cheap for files without it: the text is only parsed when the key
 * appears in it.
 */
export function readProjectLocalReferences(text: string): ProjectLocalReferences | null {
  if (!text.includes(`"${PROJECT_LOCAL_REFERENCES_KEY}"`)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const raw = (parsed as Record<string, unknown>)[PROJECT_LOCAL_REFERENCES_KEY];
  if (!raw || typeof raw !== "object") return null;
  const block = raw as Record<string, unknown>;
  if (block.version !== PROJECT_LOCAL_REFERENCES_VERSION || !Array.isArray(block.entries)) {
    return null;
  }
  const entries = block.entries.filter(isEntry);
  if (entries.length === 0) return null;
  return {
    version: PROJECT_LOCAL_REFERENCES_VERSION,
    projectDir: typeof block.projectDir === "string" ? block.projectDir : "",
    entries,
  };
}

function encodedForms(path: string): string[] {
  const forms = new Set<string>([path]);
  try {
    forms.add(encodeURIComponent(path));
  } catch {
    // Not encodable: the raw form suffices.
  }
  try {
    forms.add(encodeURI(path));
  } catch {
    // Same.
  }
  return [...forms];
}

/** Replace every spelling (raw, URI-encoded) of `from` in a reference string. */
function rewriteReference(value: string, from: string, to: string): string {
  if (extractLocalPathFromReference(value) !== from) return value;
  let next = value;
  const fromForms = encodedForms(from);
  const toForms = encodedForms(to);
  for (let i = 0; i < fromForms.length; i += 1) {
    next = next.split(fromForms[i]).join(toForms[i] ?? to);
  }
  return next;
}

const METADATA_PATH_KEYS = [
  "localFilePath",
  "mbtilesPath",
  "pmtilesPath",
  "sourcePath",
  "filePath",
  "url",
  "sourceUrl",
  "tileUrl",
  "pmtilesUrl",
  "cogUrl",
  "tiles",
] as const;

function rewriteStringOrList(value: unknown, mapping: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    const target = extractLocalPathFromReference(value);
    const to = target ? mapping.get(target) : undefined;
    return target && to ? rewriteReference(value, target, to) : value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const rewritten = rewriteStringOrList(item, mapping);
      if (rewritten !== item) changed = true;
      return rewritten;
    });
    return changed ? next : value;
  }
  return value;
}

/**
 * A copy of `layer` with every local reference in `mapping` pointed at its
 * new path, or the same object when nothing changed. Covers the same fields
 * `extractProjectLocalPaths` reads.
 */
export function rewriteLayerLocalPaths(
  layer: GeoLibreLayer,
  mapping: ReadonlyMap<string, string>,
): GeoLibreLayer {
  if (mapping.size === 0) return layer;
  let changed = false;
  const next: GeoLibreLayer = { ...layer };

  if (typeof layer.sourcePath === "string") {
    const rewritten = rewriteStringOrList(layer.sourcePath, mapping) as string;
    if (rewritten !== layer.sourcePath) {
      next.sourcePath = rewritten;
      changed = true;
    }
  }
  if (layer.source && typeof layer.source === "object") {
    const source = layer.source as Record<string, unknown>;
    const url = rewriteStringOrList(source.url, mapping);
    const tiles = rewriteStringOrList(source.tiles, mapping);
    if (url !== source.url || tiles !== source.tiles) {
      next.source = {
        ...source,
        ...(url !== source.url ? { url } : {}),
        ...(tiles !== source.tiles ? { tiles } : {}),
      } as GeoLibreLayer["source"];
      changed = true;
    }
  }
  if (layer.metadata && typeof layer.metadata === "object") {
    const metadata = layer.metadata as Record<string, unknown>;
    let metadataChanged = false;
    const nextMetadata: Record<string, unknown> = { ...metadata };
    for (const key of METADATA_PATH_KEYS) {
      if (!(key in metadata)) continue;
      const rewritten = rewriteStringOrList(metadata[key], mapping);
      if (rewritten !== metadata[key]) {
        nextMetadata[key] = rewritten;
        metadataChanged = true;
      }
    }
    if (metadataChanged) {
      next.metadata = nextMetadata as GeoLibreLayer["metadata"];
      changed = true;
    }
  }
  return changed ? next : layer;
}

/** Apply `mapping` to every layer; returns the new array or the same when unchanged. */
export function rewriteProjectLocalPaths(
  layers: readonly GeoLibreLayer[],
  mapping: ReadonlyMap<string, string>,
): GeoLibreLayer[] {
  let changed = false;
  const next = layers.map((layer) => {
    const rewritten = rewriteLayerLocalPaths(layer, mapping);
    if (rewritten !== layer) changed = true;
    return rewritten;
  });
  return changed ? next : (layers as GeoLibreLayer[]);
}

/**
 * Resolve a just-parsed project's local references against where the file is
 * now. For each recorded file: when it still exists at its absolute path
 * nothing changes; when it is definitely gone and exists at its relative
 * location (or that cannot be checked yet, which the folder-authorization
 * prompt resolves afterwards) its references are rewritten; when it is at
 * neither place it is reported in `missing`. Files whose absolute path cannot
 * be checked are left alone. Mutates `project.layers`.
 */
export async function resolveProjectLocalReferences(
  project: GeoLibreProject,
  projectPath: string,
  references: ProjectLocalReferences | null,
  exists: PathExists,
): Promise<ResolveLocalReferencesOutcome> {
  const outcome: ResolveLocalReferencesOutcome = { relocated: [], missing: [] };
  if (!references) return outcome;
  const projectDir = dirnameOf(projectPath);
  if (!projectDir) return outcome;
  const mapping = new Map<string, string>();
  for (const entry of references.entries) {
    const atRecorded = await exists(entry.path);
    if (atRecorded !== false) continue;
    const candidate = joinRelativePath(projectDir, entry.relative);
    if (candidate === entry.path) {
      outcome.missing.push(entry.path);
      continue;
    }
    const atCandidate = await exists(candidate);
    if (atCandidate === false) {
      outcome.missing.push(entry.path);
      continue;
    }
    mapping.set(entry.path, candidate);
    outcome.relocated.push({ from: entry.path, to: candidate });
  }
  if (mapping.size > 0) {
    project.layers = rewriteProjectLocalPaths(project.layers, mapping);
  }
  return outcome;
}

/**
 * Candidate locations for a missing file once the user picked `pickedDir`,
 * most specific first: its recorded relative path (minus leading `..`), then
 * ever shorter tails of its old absolute path, down to the bare file name.
 */
export function relocationCandidates(
  missingPath: string,
  references: ProjectLocalReferences | null,
  pickedDir: string,
): string[] {
  const candidates: string[] = [];
  const push = (candidate: string) => {
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };
  const entry = references?.entries.find((item) => item.path === missingPath);
  if (entry) {
    const inside = entry.relative
      .split("/")
      .filter((segment) => segment && segment !== "..")
      .join("/");
    if (inside) push(joinRelativePath(pickedDir, inside));
  }
  const segments = splitSegments(missingPath);
  for (let start = Math.max(1, segments.length - 3); start < segments.length; start += 1) {
    push(joinRelativePath(pickedDir, segments.slice(start).join("/")));
  }
  return candidates;
}

/** Relocation work handed from the file opener to the shell's restore pass. */
export interface PendingLocalRelocation {
  projectPath: string;
  references: ProjectLocalReferences | null;
  missing: string[];
  relocated: LocalPathRelocation[];
}

let pendingRelocation: PendingLocalRelocation | null = null;

export function setPendingLocalRelocation(pending: PendingLocalRelocation | null): void {
  pendingRelocation = pending;
}

/** Take the pending relocation for `projectPath`, clearing it; `null` for another project. */
export function takePendingLocalRelocation(
  projectPath: string | null | undefined,
): PendingLocalRelocation | null {
  const pending = pendingRelocation;
  if (!pending) return null;
  pendingRelocation = null;
  return projectPath && pending.projectPath === projectPath ? pending : null;
}
