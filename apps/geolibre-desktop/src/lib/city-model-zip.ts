/**
 * A city model zipped, alone or with the texture images it names by relative
 * paths. This reads the model; its images are read where they are drawn.
 */
import { listZipEntryPaths, type ReadRange } from "@geolibre/core";
import { unzipSync } from "fflate";
import {
  CITYJSON_SNIFF_BYTES,
  CityJsonError,
  declaresCityGml,
  declaresCityJson,
  isCityJsonFileName,
} from "./cityjson";

/** The largest archive read whole to look into its files for a model. */
const PROBE_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
/** Most files of an archive looked into, nearest the root first. */
const PROBE_MAX_ENTRIES = 16;

/** Whether bytes start like a ZIP archive: a file's header, or the end of an empty one. */
export function isZipData(bytes: Uint8Array): boolean {
  const [a, b, c, d] = bytes;
  return a === 0x50 && b === 0x4b && ((c === 0x03 && d === 0x04) || (c === 0x05 && d === 0x06));
}

function unzip(bytes: Uint8Array, wanted: (name: string, size: number) => boolean) {
  try {
    return unzipSync(bytes, { filter: (file) => wanted(file.name, file.originalSize) });
  } catch (error) {
    if (error instanceof CityJsonError) throw error;
    throw new CityJsonError("zip", "The ZIP archive can't be read.");
  }
}

/** A file that may be a city model, outside the metadata macOS adds. */
function isCandidate(name: string): boolean {
  return !name.startsWith("__MACOSX/") && /\.(json|cityjson|gml|xml)$/i.test(name);
}

/** Whether a file says it is a city model, as a dropped file is told apart. */
function declaresCityModel(name: string, bytes: Uint8Array): boolean {
  const decode = (part: Uint8Array) => new TextDecoder().decode(part);
  const head = decode(bytes.subarray(0, CITYJSON_SNIFF_BYTES));
  if (/\.(gml|xml)$/i.test(name)) return declaresCityGml(head);
  return (
    declaresCityJson(head, true) ??
    declaresCityJson(decode(bytes.subarray(-CITYJSON_SNIFF_BYTES)), false) ??
    false
  );
}

/** Candidates in the order they are tried: nearest the root first, then by name. */
function inOrder<T extends { name: string }>(entries: readonly T[]): T[] {
  const depth = (name: string) => name.split("/").length;
  return [...entries].sort((a, b) => depth(a.name) - depth(b.name) || a.name.localeCompare(b.name));
}

/**
 * The first few files, in order, whose sizes fit together in `budget`, so
 * looking into an archive costs a bounded amount of work.
 */
function withinBudget(
  entries: readonly { name: string; size: number }[],
  budget: number,
): Set<string> {
  const chosen = new Set<string>();
  let total = 0;
  for (const { name, size } of entries) {
    if (chosen.size >= PROBE_MAX_ENTRIES) break;
    if (size > budget || total + size > budget) continue;
    chosen.add(name);
    total += size;
  }
  return chosen;
}

/**
 * Unpack the files named in `names`, one entry for each name, none larger than
 * `maxBytes`: an archive that repeats a name is not unpacked once per repeat.
 */
function unpackNamed(bytes: Uint8Array, names: ReadonlySet<string>, maxBytes: number) {
  const taken = new Set<string>();
  return unzip(bytes, (file, size) => {
    if (!names.has(file) || taken.has(file) || size > maxBytes) return false;
    taken.add(file);
    return true;
  });
}

/**
 * The city model in an archive: the first `.city.json` or `.cityjson` file,
 * else the first `.gml`, `.json` or `.xml` that declares a city model. Files
 * nearer the root come first, and of those that have to be looked into only
 * the first sixteen that fit together in `maxBytes` are.
 *
 * @param bytes - The archive.
 * @param maxBytes - Most bytes the model may unpack to.
 * @returns The model's path in the archive and its text.
 * @throws {CityJsonError} When the archive can't be read or holds no model.
 */
export function readArchiveModel(
  bytes: Uint8Array,
  maxBytes: number,
): { entry: string; text: string } {
  const listed: { name: string; size: number }[] = [];
  const seen = new Set<string>();
  unzip(bytes, (name, size) => {
    // Of a name the archive repeats only the first entry counts, and is the one unpacked.
    if (isCandidate(name) && !seen.has(name)) {
      seen.add(name);
      listed.push({ name, size });
    }
    return false;
  });
  const entries = inOrder(listed);
  const text = (data: Uint8Array) => new TextDecoder().decode(data);
  const [named] = entries.filter(({ name }) => isCityJsonFileName(name));
  if (named) {
    if (named.size > maxBytes) throw new CityJsonError("tooLarge", "The city model is too large.");
    const data = unpackNamed(bytes, new Set([named.name]), maxBytes)[named.name];
    if (data) return { entry: named.name, text: text(data) };
  }
  const others = entries.filter(({ name }) => !isCityJsonFileName(name));
  const files = unpackNamed(bytes, withinBudget(others, maxBytes), maxBytes);
  for (const { name } of others) {
    const data = files[name];
    if (data && declaresCityModel(name, data)) return { entry: name, text: text(data) };
  }
  // A CityGML file too large to look into is a model that is too large.
  if (others.some(({ name, size }) => size > maxBytes && /\.gml$/i.test(name))) {
    throw new CityJsonError("tooLarge", "The city model is too large.");
  }
  throw new CityJsonError("zipNoModel", "The ZIP archive holds no city model.");
}

/**
 * Whether a dropped `.zip` holds a city model, so other loaders (a zipped
 * Shapefile's) keep every other archive. An archive with a `.shp` never does.
 * One with a `.city.json` or `.cityjson` does by its name; otherwise an archive
 * of up to 32 MB is read as {@link readArchiveModel} reads it, so the two agree.
 *
 * @param name - The archive's file name or path.
 * @param size - Its size in bytes, when known.
 * @param read - Reads a byte range of it.
 * @param maxBytes - The largest model looked into.
 * @returns False when it can't be read, so the usual loader reports it.
 */
export async function isCityModelArchive(
  name: string,
  size: () => number | undefined | Promise<number | undefined>,
  read: ReadRange,
  maxBytes: number,
): Promise<boolean> {
  if (!/\.zip$/i.test(name)) return false;
  try {
    const length = await size();
    if (length === undefined) return false;
    const entries = await listZipEntryPaths(length, read);
    if (!entries || entries.some((entry) => /\.shp$/i.test(entry))) return false;
    const candidates = entries.filter(isCandidate);
    if (candidates.some(isCityJsonFileName)) return true;
    if (candidates.length === 0 || length > PROBE_MAX_ARCHIVE_BYTES) return false;
    readArchiveModel(await read(0, length), maxBytes);
    return true;
  } catch {
    return false;
  }
}
