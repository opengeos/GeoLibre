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

/** Candidates in the order they are tried: models by name, then nearest the root, then by name. */
function inOrder<T extends { name: string }>(entries: readonly T[]): T[] {
  const named = (name: string) => isCityJsonFileName(name) || /\.gml$/i.test(name);
  const depth = (name: string) => name.split("/").length;
  return [...entries].sort(
    (a, b) =>
      Number(named(b.name)) - Number(named(a.name)) ||
      depth(a.name) - depth(b.name) ||
      a.name.localeCompare(b.name),
  );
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
 * The city model in an archive: the first `.city.json` or `.cityjson` file,
 * else the first `.gml`, `.json` or `.xml` that declares a city model. Files
 * nearer the root come first, and only the first sixteen are looked into.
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
  unzip(bytes, (name, size) => {
    if (isCandidate(name)) listed.push({ name, size });
    return false;
  });
  const entries = inOrder(listed);
  const text = (data: Uint8Array) => new TextDecoder().decode(data);
  // Every file of the archive that matches a name is unpacked, so each is held to the limit.
  const [first] = entries;
  if (first && isCityJsonFileName(first.name)) {
    if (first.size > maxBytes) throw new CityJsonError("tooLarge", "The city model is too large.");
    const data = unzip(bytes, (file, size) => file === first.name && size <= maxBytes)[first.name];
    if (data) return { entry: first.name, text: text(data) };
  }
  const chosen = withinBudget(entries, maxBytes);
  const files = unzip(bytes, (file, size) => chosen.has(file) && size <= maxBytes);
  for (const { name, size } of entries) {
    if (size > maxBytes && isCityJsonFileName(name)) {
      throw new CityJsonError("tooLarge", "The city model is too large.");
    }
    const data = files[name];
    if (data && (isCityJsonFileName(name) || declaresCityModel(name, data))) {
      return { entry: name, text: text(data) };
    }
  }
  throw new CityJsonError("zipNoModel", "The ZIP archive holds no city model.");
}

/**
 * Whether a dropped `.zip` holds a city model, so other loaders (a zipped
 * Shapefile's) keep every other archive. An archive with a `.shp` never does.
 * One with a `.city.json` or `.cityjson` does by its name; otherwise an archive
 * of up to 32 MB is read to see what its first sixteen candidate files declare.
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
    if (candidates.length === 0 || length > Math.min(maxBytes, PROBE_MAX_ARCHIVE_BYTES)) {
      return false;
    }
    const bytes = await read(0, length);
    const order = new Map(
      inOrder(candidates.map((entry) => ({ name: entry }))).map((e, i) => [e.name, i]),
    );
    const sizes: { name: string; size: number }[] = [];
    unzip(bytes, (file, fileSize) => {
      if (order.has(file)) sizes.push({ name: file, size: fileSize });
      return false;
    });
    const chosen = withinBudget(
      sizes.sort((a, b) => order.get(a.name)! - order.get(b.name)!),
      PROBE_MAX_ARCHIVE_BYTES,
    );
    const files = unzip(bytes, (file, fileSize) => chosen.has(file) && fileSize <= maxBytes);
    return Object.entries(files).some(([entry, data]) => declaresCityModel(entry, data));
  } catch {
    return false;
  }
}
