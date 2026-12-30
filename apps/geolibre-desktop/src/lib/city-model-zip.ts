/**
 * A city model zipped, alone or with the texture images it names by relative
 * paths. This reads the model; its images are read where they are drawn.
 */
import { listZipEntryPaths, type ReadRange } from "@geolibre/core";
import { ZipLimitError, unzipBoundedSync } from "./bounded-unzip";
import {
  CITYJSON_SNIFF_BYTES,
  CityJsonError,
  declaresCityGml,
  declaresCityJson,
  isCityJsonFileName,
  type CityJsonModel,
} from "./cityjson";

/** The largest archive read whole to look into its files for a model. */
const PROBE_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
/** Most files of an archive looked into, nearest the root first. */
const PROBE_MAX_ENTRIES = 16;
/**
 * Entries a city-model archive may list. Textured CityGML/CityJSON exports
 * carry one file per texture and run to tens of thousands of entries, more
 * than the general zip default allows, so the cap here is the most a non-zip64
 * archive can hold (and the most fflate reads). Only the few entries the probes
 * select are ever inflated, and the archive size is capped by the callers.
 */
export const CITY_MODEL_MAX_ZIP_ENTRIES = 0xffff;
/** Most bytes of image data URLs kept for one model, however many textures name an image. */
export const CITY_TEXTURE_MAX_BYTES = 100 * 1024 * 1024;
/** Most bytes of images unpacked from one archive: what fits in the data URLs kept. */
const ARCHIVE_IMAGE_MAX_BYTES = Math.floor((CITY_TEXTURE_MAX_BYTES * 3) / 4);
/** Most images read for one model. */
export const CITY_TEXTURE_MAX_IMAGES = 256;

const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

/** Whether a file name is a ZIP's. */
export function isZipName(name: string): boolean {
  return /\.zip$/i.test(name);
}

/** The images found for a model's textures. */
export interface CityTextureImages {
  /** A data URL by the texture's place in the model's `textures`. */
  urls: Record<number, string>;
  /** Textures in use whose image isn't in the archive or can't be shown. */
  missing: number;
  /** Textures in use left out by the limits on images. */
  omitted: number;
}

/** Whether bytes start like a ZIP archive: a file's header, or the end of an empty one. */
export function isZipData(bytes: Uint8Array): boolean {
  const [a, b, c, d] = bytes;
  return a === 0x50 && b === 0x4b && ((c === 0x03 && d === 0x04) || (c === 0x05 && d === 0x06));
}

function unzip(
  bytes: Uint8Array,
  wanted: (name: string, size: number, compression: number) => boolean,
) {
  try {
    // The probe budgets below pick what is read; the bounded reader caps the
    // entry count and re-checks every inflated entry.
    return unzipBoundedSync(bytes, {
      maxEntries: CITY_MODEL_MAX_ZIP_ENTRIES,
      filter: (file) => wanted(file.name, file.originalSize, file.compression),
    });
  } catch (error) {
    if (error instanceof CityJsonError) throw error;
    if (error instanceof ZipLimitError) {
      throw new CityJsonError("zip", `The ZIP archive is over the limits: ${error.message}`);
    }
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
  if (!isZipName(name)) return false;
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

/**
 * The path in the archive an image address names, relative to the model's
 * folder; null for an address elsewhere (a URL, an absolute path, or one that
 * climbs out of the archive), which is never read.
 *
 * @param entry - The model's path in the archive.
 * @param image - The address the model gives.
 */
export function archiveImagePath(entry: string, image: string): string | null {
  // The address is a URI: its escapes are read before the checks, so `%2e%2e` climbs like `..`.
  let decoded = image.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // A `%` that is not an escape: the address is a plain name.
  }
  const address = decoded.replace(/\\/g, "/");
  if (!address || address.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(address)) return null;
  const path = entry.split("/").slice(0, -1);
  for (const part of address.split("/")) {
    if (part === "..") {
      if (path.pop() === undefined) return null;
    } else if (part && part !== ".") path.push(part);
  }
  return path.join("/");
}

/** The opening bytes of each kind of image the reader keeps. */
const SIGNATURES: Record<string, (bytes: Uint8Array) => boolean> = {
  "image/jpeg": (bytes) => startsWith(bytes, [0xff, 0xd8, 0xff]),
  "image/png": (bytes) => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  "image/gif": (bytes) => startsWith(bytes, [0x47, 0x49, 0x46, 0x38]),
  "image/bmp": (bytes) => startsWith(bytes, [0x42, 0x4d]),
  // "RIFF", a length, then "WEBP".
  "image/webp": (bytes) =>
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes.subarray(8), [0x57, 0x45, 0x42, 0x50]),
};

function startsWith(bytes: Uint8Array, prefix: number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((byte, at) => bytes[at] === byte);
}

function dataUrl(type: string, bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x2000));
  }
  return `data:${type};base64,${btoa(binary)}`;
}

/** The textures some face of a model uses, by index. */
function usedTextures(model: CityJsonModel): number[] {
  const used = new Set<number>();
  for (const object of model.objects) {
    for (const geometry of object.geometries) {
      for (const face of geometry.faces) {
        if (face.texture) used.add(face.texture.index);
        for (const look of face.looks ?? []) if (look.texture) used.add(look.texture.index);
      }
    }
  }
  return [...used].sort((a, b) => a - b);
}

/**
 * Read from an archive the images a model's faces use. Of a name the archive
 * repeats only its first entry is read, and no more than
 * {@link CITY_TEXTURE_MAX_IMAGES} images or, as data URLs,
 * {@link CITY_TEXTURE_MAX_BYTES} bytes are kept. An image that can't be
 * unpacked, or is of a kind that can't be shown, counts as missing: it never
 * stops the model from opening.
 *
 * @param bytes - The archive.
 * @param entry - The model's path in it.
 * @param model - The parsed model.
 * @returns The images, and how many textures go without one.
 */
export function readArchiveImages(
  bytes: Uint8Array,
  entry: string,
  model: CityJsonModel,
): CityTextureImages {
  const used = usedTextures(model);
  const paths = used.map((index) => archiveImagePath(entry, model.textures?.[index]?.image ?? ""));
  const typeOf = (path: string) => {
    const extension = path.toLowerCase().split(".").pop() ?? "";
    // Own keys only: `constructor` and the like are not kinds of image.
    return Object.hasOwn(IMAGE_TYPES, extension) ? IMAGE_TYPES[extension] : undefined;
  };
  // Only the kinds that can be shown are looked for, so no other takes a place.
  const wanted = new Set(
    paths.flatMap((path) => (path && typeOf(path) ? [path.toLowerCase()] : [])),
  );
  // The names seen, so that only the first entry of a repeated one counts, whatever becomes of it.
  const seen = new Set<string>();
  const taken = new Set<string>();
  const refused = new Set<string>();
  let total = 0;
  // Which entries to unpack is settled first, without unpacking any.
  unzip(bytes, (name, size, compression) => {
    const key = name.toLowerCase();
    if (!wanted.has(key) || seen.has(name)) return false;
    seen.add(name);
    // Only stored and deflated entries can be unpacked.
    if (compression !== 0 && compression !== 8) return false;
    if (taken.size >= CITY_TEXTURE_MAX_IMAGES || total + size > ARCHIVE_IMAGE_MAX_BYTES) {
      refused.add(key);
      return false;
    }
    taken.add(name);
    total += size;
    return false;
  });
  // All at once; if one is damaged, each on its own, so that it loses its image and no other.
  let files: Record<string, Uint8Array> = {};
  const unpacked = new Set<string>();
  try {
    files = unzip(bytes, (candidate) => {
      const wantedNow = taken.has(candidate) && !unpacked.has(candidate);
      if (wantedNow) unpacked.add(candidate);
      return wantedNow;
    });
  } catch {
    files = {};
    for (const name of taken) {
      let first = true;
      try {
        const data = unzip(bytes, (candidate) => {
          const wantedNow = first && candidate === name;
          if (wantedNow) first = false;
          return wantedNow;
        })[name];
        if (data) files[name] = data;
      } catch {
        // Left out: its texture counts as missing.
      }
    }
  }
  // By spelling-blind name, the first entry of those that differ only in case.
  const byKey = new Map<string, Uint8Array>();
  for (const [name, data] of Object.entries(files)) {
    if (!byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), data);
  }
  // One string per entry in memory, however many textures name it: the layers still keep a copy each.
  const encoded = new Map<Uint8Array, string>();
  let kept = 0;
  const result: CityTextureImages = { urls: {}, missing: 0, omitted: 0 };
  used.forEach((index, position) => {
    const path = paths[position];
    const key = path?.toLowerCase() ?? "";
    const type = path ? typeOf(path) : undefined;
    // The exact name; another spelling of it only when the archive has no entry of that name.
    const data = (path && files[path]) || (path && !seen.has(path) ? byKey.get(key) : undefined);
    // Bytes that are not of the kind the name says would draw as nothing: count it missing.
    if (!type || !data || !SIGNATURES[type]?.(data)) {
      result[refused.has(key) ? "omitted" : "missing"] += 1;
      return;
    }
    let url = encoded.get(data);
    if (url === undefined) {
      url = dataUrl(type, data);
      encoded.set(data, url);
    }
    if (kept + url.length > CITY_TEXTURE_MAX_BYTES) {
      result.omitted += 1;
      return;
    }
    kept += url.length;
    result.urls[index] = url;
  });
  return result;
}
