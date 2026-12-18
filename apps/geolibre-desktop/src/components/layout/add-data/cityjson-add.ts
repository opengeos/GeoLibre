/**
 * Adding a CityJSON or CityGML model to the project: the steps the Add Data dialog and
 * drag and drop share, on top of `lib/cityjson-import.ts`.
 */
import {
  antimeridianAwareBbox,
  shouldZoomToNewLayers,
  unionLonLatExtents,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { TFunction } from "i18next";
import {
  CityJsonError,
  exceedsByteLimit,
  parseCityJson,
  type CityJsonModel,
  CITYJSON_MAX_BYTES,
} from "../../../lib/cityjson";
import {
  readArchiveImages,
  readArchiveModel,
  type CityTextureImages,
} from "../../../lib/city-model-zip";
import { parseCityGml } from "../../../lib/citygml";
import { orientCityGml } from "../../../lib/citygml-crs";
import {
  buildCityJsonImport,
  CityJsonImportError,
  cityJsonNotices,
  type CityJsonImport,
  type CityJsonImportOptions,
} from "../../../lib/cityjson-import";
import { cityJsonEpsgCode } from "../../../lib/cityjson-crs";
import { VectorLoadCancelledError } from "../../../lib/duckdb-vector-guard";
import { confirmCrsTransformPlacement } from "../../../hooks/useCrsTransformWarning";
import { notify } from "../../../lib/notify";
import { createBaseLayer, layerNameFromPath } from "./helpers";

/** `rotterdam.city.json` becomes `rotterdam`. */
export function cityLayerName(path: string, fallback: string): string {
  return layerNameFromPath(path, fallback).replace(/\.city$/i, "") || fallback;
}

/** Run a read, with a city model error turned into its translated message. */
function translated<T>(read: () => T, t: TFunction): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof CityJsonError) throw new Error(t(`addData.cityjson.error.${error.code}`));
    throw error;
  }
}

/** Read a CityJSON or CityGML document, with its errors translated. */
export async function readCityModel(text: string, t: TFunction): Promise<CityJsonModel> {
  // A CityGML model keeps the file's axis order here: the order to use
  // depends on the coordinate system in effect, known only when it is added.
  return translated(
    () => (/^\uFEFF?\s*</.test(text) ? parseCityGml(text) : parseCityJson(text)),
    t,
  );
}

/**
 * Read the city model in a ZIP archive, and the images its faces use, with
 * the errors translated.
 */
export async function readCityArchive(
  bytes: Uint8Array,
  t: TFunction,
): Promise<{ model: CityJsonModel; images: CityTextureImages }> {
  const { entry, text } = translated(() => readArchiveModel(bytes, CITYJSON_MAX_BYTES), t);
  const model = await readCityModel(text, t);
  return { model, images: translated(() => readArchiveImages(bytes, entry, model), t) };
}

export interface CityJsonLayers {
  layers: GeoLibreLayer[];
  /** What was left out or assumed, as translated sentences. */
  warnings: string[];
}

/**
 * Build the project layers of a city model.
 *
 * @param model - The parsed model.
 * @param source - Where it came from, the base of the layer names, and the translator.
 * @param options - How to draw it, its coordinate system, cancellation and progress.
 * @returns The layers, not yet added.
 * @throws {Error} Translated, when the model can't be placed or draws nothing.
 * @throws The signal's reason when cancelled.
 */
export async function buildCityJsonLayers(
  model: CityJsonModel,
  { path, name, t }: { path: string; name: string; t: TFunction },
  options: CityJsonImportOptions,
): Promise<CityJsonLayers> {
  let built: CityJsonImport;
  try {
    // The file's own axis order applies when no coordinate system was entered
    // and when the one entered is the file's own. Another one, or one for a
    // file that names none, is read as written: X east.
    // CRS84 and EPSG:4326 share a code but not an axis order: not the same system.
    const systemOf = (name: string) =>
      /CRS:?84h?$/i.test(name.trim()) ? "CRS84" : cityJsonEpsgCode(name);
    const typed = systemOf(options.crs?.trim() ?? "");
    const own = model.referenceSystem ? systemOf(model.referenceSystem) : null;
    const keepsOrder = !options.crs?.trim() || (typed !== null && typed === own);
    const oriented = model.format === "citygml" && keepsOrder ? await orientCityGml(model) : model;
    built = await buildCityJsonImport(oriented, options);
  } catch (error) {
    if (error instanceof CityJsonImportError) {
      throw new Error(t(`addData.cityjson.error.${error.code}`, { crs: error.crs }));
    }
    throw error;
  }
  const crsCheck = await confirmCrsTransformPlacement(`EPSG:${built.code}`, {
    layerName: name,
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  if (!crsCheck.proceed) {
    throw new VectorLoadCancelledError("CRS transformation cancelled by user.");
  }
  const layers: GeoLibreLayer[] = [];
  for (const { kind, geojson, style, metadata } of built.layers) {
    const base = createBaseLayer(
      t(`addData.cityjson.layer.${kind}`, { name }),
      "geojson",
      { type: "geojson", url: path },
      {
        sourceKind: "cityjson",
        cityModelFormat: model.format ?? "cityjson",
        cityJsonVersion: model.version,
        sourceCrs: `EPSG:${built.code}`,
        ...(crsCheck.record ? { crsTransform: crsCheck.record } : {}),
        featureCount: geojson.features.length,
        ...metadata,
      },
      { geojson, pendingLayers: layers },
    );
    layers.push({ ...base, style: { ...base.style, ...style }, geojson, sourcePath: path });
  }
  // With a ZIP, what its images leave out is counted instead.
  const skipped = { ...model.skipped, textures: model.skipped.textures && !options.images };
  const warnings = cityJsonNotices(skipped, built).map(({ kind, count }) =>
    t(`addData.cityjson.warning.${kind}`, { count }),
  );
  // The images of a ZIP that could not be read, which the notice above doesn't tell.
  if (options.images && options.display === "surfaces" && options.textures !== false) {
    const counts = {
      missing: options.images.missing,
      omitted: options.images.omitted + built.texturesOmitted,
    };
    for (const kind of ["missing", "omitted"] as const) {
      if (counts[kind]) {
        warnings.push(t(`addData.cityjson.warning.${kind}Textures`, { count: counts[kind] }));
      }
    }
  }
  return { layers, warnings };
}

/**
 * Add the layers of one city model. A model with several layers (buildings,
 * roads, vegetation...) lands in a layer group named after it; a single layer
 * stays loose. Either goes into `targetGroupId` when one is given.
 *
 * @param layers - The layers built for one model.
 * @param name - The model's name, the group's name.
 * @param add - Adds one layer to the project, before `beforeLayer` when set.
 * @param targetGroupId - The group the dialog was opened from, if any.
 * @param beforeLayer - The layer to insert before.
 */
export function addCityLayers(
  layers: readonly GeoLibreLayer[],
  name: string,
  add: (layer: GeoLibreLayer) => void,
  targetGroupId: string | null = null,
  beforeLayer: string | null = null,
): void {
  for (const layer of layers) add(layer);
  const store = useAppStore.getState();
  const ids = layers.map((layer) => layer.id);
  if (ids.length > 1) {
    // Into the target group first, so the model sits inside its block of the
    // panel and no unrelated layer ends up between it and the group's header.
    if (targetGroupId) store.moveLayersToGroup(ids, targetGroupId, beforeLayer);
    const groupId = store.addLayerGroup(name, ids);
    if (targetGroupId) store.moveLayerGroupToGroup(groupId, targetGroupId);
    return;
  }
  if (ids.length === 1 && targetGroupId) {
    store.moveLayerToGroup(ids[0], targetGroupId, beforeLayer);
  }
}

/** Tell what was left out of a model. */
export function notifyCityJsonWarnings(name: string, warnings: string[], t: TFunction): void {
  if (warnings.length === 0) return;
  notify.warning(t("addData.cityjson.warning.title", { name }), {
    description: warnings.join(" "),
  });
}

/** Tell what was left out of several models, in one notification so none is pushed away. */
function notifyDropWarnings(
  notes: readonly { name: string; warnings: string[] }[],
  t: TFunction,
): void {
  if (notes.length < 2) {
    for (const { name, warnings } of notes) notifyCityJsonWarnings(name, warnings, t);
    return;
  }
  notify.warning(t("addData.cityjson.warning.titleMany", { count: notes.length }), {
    description: notes.map(({ name, warnings }) => `${name}: ${warnings.join(" ")}`).join(" "),
  });
}

/** Zoom to new city layers, unless the preference is off. */
export function zoomToCityLayers(layers: GeoLibreLayer[], map: MapEngine | null): void {
  if (!shouldZoomToNewLayers()) return;
  // Joined the short way round, for layers on both sides of the antimeridian.
  const bounds = unionLonLatExtents(
    layers
      .map((layer) => antimeridianAwareBbox(layer.geojson))
      .filter((item): item is [number, number, number, number] => !!item),
  );
  if (bounds) map?.fitBounds(bounds);
}

/** A dropped CityJSON file, or a ZIP holding one. */
export interface DroppedCityJson {
  path: string;
  /** The size in bytes when it can be known without reading the file. */
  size: () => number | undefined | Promise<number | undefined>;
  /** The document's text, or a ZIP's bytes. */
  read: () => Promise<string | Uint8Array>;
}

/**
 * Add dropped CityJSON files as 3D surfaces. A file that fails is reported and
 * does not stop the others. Opening or creating a project meanwhile ends the
 * import, so nothing lands in a project it wasn't dropped on.
 *
 * @param files - The files.
 * @param options - The map to zoom, where failures go, the translator, and the
 *   `projectLoadCount` read when the files were dropped, if anything was awaited since.
 * @returns How many layers were added.
 */
export async function importCityJsonDrops(
  files: readonly DroppedCityJson[],
  options: {
    map: MapEngine | null;
    onError: (message: string) => void;
    t: TFunction;
    project?: number;
  },
): Promise<number> {
  const { map, onError, t } = options;
  const added: GeoLibreLayer[] = [];
  const failures: string[] = [];
  const notes: { name: string; warnings: string[] }[] = [];
  const project = options.project ?? useAppStore.getState().projectLoadCount;
  const replaced = () => useAppStore.getState().projectLoadCount !== project;
  for (const file of files) {
    const fileName = file.path.split(/[/\\]/).pop() || file.path;
    try {
      const tooLarge = () => new Error(t("addData.cityjson.error.tooLarge"));
      // Before reading when the size is known, so an oversized file never reaches memory.
      if (((await file.size()) ?? 0) > CITYJSON_MAX_BYTES) throw tooLarge();
      const data = await file.read();
      if (
        typeof data === "string"
          ? exceedsByteLimit(data, CITYJSON_MAX_BYTES)
          : data.byteLength > CITYJSON_MAX_BYTES
      ) {
        throw tooLarge();
      }
      const name = cityLayerName(file.path, t("addData.cityjson.defaultName"));
      const { model, images } =
        typeof data === "string"
          ? { model: await readCityModel(data, t), images: undefined }
          : await readCityArchive(data, t);
      const { layers, warnings } = await buildCityJsonLayers(
        model,
        { path: file.path, name, t },
        { display: "surfaces", images },
      );
      if (replaced()) return 0;
      addCityLayers(layers, name, (layer) => useAppStore.getState().addLayer(layer));
      added.push(...layers);
      if (warnings.length) notes.push({ name, warnings });
    } catch (error) {
      if (error instanceof VectorLoadCancelledError) continue;
      failures.push(`${fileName}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (replaced()) return 0;
  notifyDropWarnings(notes, t);
  if (failures.length) onError(failures.join(" "));
  if (added.length) {
    try {
      zoomToCityLayers(added, map);
    } catch (error) {
      // The layers are in: a failed zoom must not stop the rest of the drop.
      console.warn("[GeoLibre] Could not zoom to the dropped city model.", error);
    }
  }
  return added.length;
}
