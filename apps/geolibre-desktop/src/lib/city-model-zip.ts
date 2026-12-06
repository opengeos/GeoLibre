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
  isCityJsonFileName,
} from "./cityjson";

/** Whether bytes start like a ZIP archive. */
export function isZipData(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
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

function declaresCityModel(name: string, bytes: Uint8Array): boolean {
  const decode = (part: Uint8Array) => new TextDecoder().decode(part);
  const head = decode(bytes.subarray(0, CITYJSON_SNIFF_BYTES));
  if (/\.(gml|xml)$/i.test(name)) return declaresCityGml(head);
  const isCityJson = (text: string) => /"type"\s*:\s*"CityJSON"/.test(text);
  return isCityJson(head) || isCityJson(decode(bytes.subarray(-CITYJSON_SNIFF_BYTES)));
}

/**
 * The city model in an archive: the first `.city.json`, `.cityjson` or `.gml`
 * file, else the first `.json` or `.xml` that declares a city model. Files
 * nearer the root come first.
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
  const entries: { name: string; size: number }[] = [];
  unzip(bytes, (name, size) => {
    if (isCandidate(name)) entries.push({ name, size });
    return false;
  });
  const named = (name: string) => isCityJsonFileName(name) || /\.gml$/i.test(name);
  const depth = (name: string) => name.split("/").length;
  entries.sort(
    (a, b) =>
      Number(named(b.name)) - Number(named(a.name)) ||
      depth(a.name) - depth(b.name) ||
      a.name.localeCompare(b.name),
  );
  for (const { name, size } of entries) {
    if (size > maxBytes) {
      if (named(name)) throw new CityJsonError("tooLarge", "The city model is too large.");
      continue;
    }
    const data = unzip(bytes, (file) => file === name)[name];
    if (data && (named(name) || declaresCityModel(name, data))) {
      return { entry: name, text: new TextDecoder().decode(data) };
    }
  }
  throw new CityJsonError("zipNoModel", "The ZIP archive holds no city model.");
}

/**
 * Whether a dropped `.zip` holds a city model, so other loaders (a zipped
 * Shapefile's) keep every other archive. An archive with a `.shp` never does;
 * a model not named `.city.json` or `.cityjson` is read to see what it declares.
 *
 * @param name - The archive's file name or path.
 * @param size - Its size in bytes, when known.
 * @param read - Reads a byte range of it.
 * @param maxBytes - The largest archive or model looked into.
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
    if (candidates.length === 0 || length > maxBytes) return false;
    const bytes = await read(0, length);
    return candidates.some((entry) => {
      const data = unzip(bytes, (file, size) => file === entry && size <= maxBytes)[entry];
      return !!data && declaresCityModel(entry, data);
    });
  } catch {
    return false;
  }
}
