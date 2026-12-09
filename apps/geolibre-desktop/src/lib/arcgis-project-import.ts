import {
  DEFAULT_LAYER_STYLE,
  createEmptyProject,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LayerGroup,
  type LayerStyle,
  type MapViewState,
} from "@geolibre/core";
import { translateCimRenderer, type CimRendererIssueCode } from "@geolibre/map/style-import";
import { strFromU8 } from "fflate";
import { unzipBoundedSync, ZipLimitError } from "./bounded-unzip";

export interface ArcgisProjectImportWarning {
  layerName: string;
  reason:
    | "layer-type"
    | "missing-source"
    | "data-not-found"
    | "format"
    | "file-geodatabase"
    | "file-geodatabase-raster"
    | "file-geodatabase-read"
    | "file-geodatabase-crs"
    | "network-path"
    | "service"
    | "service-unavailable"
    | "browser-local-file"
    | "map-extent"
    | "nesting"
    | "symbology"
    | "symbology-partial";
  /**
   * The layer's CIM type for an unsupported layer, or, on a `symbology` or
   * `symbology-partial` warning, the CIM type the issue names (a renderer,
   * symbol layer or effect type).
   */
  layerType?: string;
  /**
   * For a `symbology` warning, what kept the renderer from being reproduced;
   * for `symbology-partial`, what was left out of a reproduced one.
   */
  symbologyIssue?: CimRendererIssueCode;
  /**
   * Import id of the layer, raster or service the warning is about, when that
   * item was imported (a note on a layer that still loads) or can still be
   * loaded by locating its data folder (see {@link ArcgisWorkspaceRepairData}).
   * Lets {@link dropArcgisImportLayers} take the note away with the layer, and
   * a Locate folder take it away once the layer loads. Absent for warnings
   * about layers that were never imported.
   */
  layerId?: string;
}

export interface ArcgisProjectImportResult {
  project: GeoLibreProject;
  rasters: ArcgisRasterImport[];
  services: ArcgisServiceImport[];
  /**
   * Feature classes read from a local File Geodatabase. Each is already in
   * `project.layers` (in table-of-contents order, grouped and styled) as a
   * GeoJSON layer with no features yet; the caller fills it through the
   * desktop sidecar or drops it. Empty unless `readFileGeodatabase` was set.
   */
  fileGeodatabaseLayers: ArcgisFileGeodatabaseImport[];
  /**
   * Import ids of every layer, raster and service, bottom first as the store
   * keeps them (ArcGIS Pro lists them top first). Rasters and services join
   * the store only after the project loads, each on top, so the caller puts
   * them back in this order once they have been added. Also lists the
   * folder-backed layers in `repair.unresolvedLayers`, so a layer loaded later
   * from a located folder goes back into its saved place.
   */
  layerOrder: string[];
  warnings: ArcgisProjectImportWarning[];
  repair: ArcgisWorkspaceRepairData;
}

/**
 * Where a folder-backed feature layer's data lived when the project was saved:
 * a shapefile, delimited text or other single file inside a workspace folder.
 * Kept so that, once the project has moved, the user can point at the folder's
 * new location and the same file is read from there.
 */
export interface ArcgisFolderSource {
  /** Workspace folder exactly as the project stored it (Windows, UNC, POSIX or relative). */
  workspace: string;
  /** The data file inside that folder, with `/` separators and no `..` segment. */
  file: string;
}

/** What the desktop app needs to repair layers whose data folder has moved. */
export interface ArcgisWorkspaceRepairData {
  /**
   * Folder reference of every folder-backed feature layer, by layer id. A
   * `Map`, because ids come from layer names and `constructor` or `__proto__`
   * is a valid one.
   */
  folderSources: Map<string, ArcgisFolderSource>;
  /**
   * Folder-backed layers that are not in `project.layers` because their saved
   * location is never read (a network share). Each has a warning with its id.
   */
  unresolvedLayers: GeoLibreLayer[];
}

export interface ArcgisFileGeodatabaseImport {
  /** Id of the placeholder layer in `project.layers`. */
  id: string;
  name: string;
  /** Absolute path of the `.gdb` folder. */
  gdbPath: string;
  /** Feature class name inside the geodatabase. */
  featureClass: string;
}

export interface ArcgisProjectImportOptions {
  /**
   * Keep File Geodatabase feature classes as layers for the caller to read,
   * rather than reporting them as unsupported. Only the desktop build can read
   * a geodatabase (through the Python sidecar's GDAL). The layers come back
   * without features: the caller fills them, or drops them with a warning, by
   * passing the result to `loadArcgisFileGeodatabaseLayers`
   * (`arcgis-gdb-import.ts`) before loading the project.
   */
  readFileGeodatabase?: boolean;
}

export interface ArcgisRasterImport {
  id: string;
  name: string;
  sourcePath: string;
  visible: boolean;
  opacity: number;
  groupId?: string;
}

/**
 * A service layer the ArcGIS plugin adds once the project has loaded: a portal
 * vector tile item, or one numbered sublayer of a FeatureServer.
 */
export type ArcgisServiceImport = ArcgisVectorTileServiceImport | ArcgisFeatureServiceImport;

export interface ArcgisVectorTileServiceImport {
  kind: "vector-tile";
  /** Import id; the service gets a new store id once the ArcGIS plugin adds it. */
  id: string;
  name: string;
  itemId: string;
  visible: boolean;
  groupId?: string;
}

export interface ArcgisFeatureServiceImport {
  kind: "feature";
  /** Import id; the service gets a new store id once the ArcGIS plugin adds it. */
  id: string;
  name: string;
  /**
   * The sublayer URL (`…/FeatureServer/<n>`), rebuilt from scheme, host and
   * path only, so no query string or user info from the project file reaches
   * a request, a saved project or a log.
   */
  url: string;
  visible: boolean;
  opacity: number;
  groupId?: string;
  /** The CIM layer URI, kept on the store layer as its ArcGIS identity. */
  arcgisLayerUri?: string;
}

type CimObject = Record<string, unknown>;

const MAX_CIM_BYTES = 25 * 1024 * 1024;
/**
 * Deepest group nesting the importer will follow.
 *
 * A project file is untrusted input reachable straight from Project → Import,
 * and group children are resolved by path out of the archive's shared file map,
 * so a corrupt or crafted project can reference an ancestor and recurse without
 * end. The ancestor set in {@link importLayer} breaks true cycles; this cap
 * additionally bounds a very long acyclic chain of tiny group members, which
 * would otherwise exhaust the stack while staying under MAX_CIM_BYTES. Far
 * deeper than any real ArcGIS Pro table of contents.
 */
const MAX_GROUP_DEPTH = 64;
const SUPPORTED_VECTOR_EXTENSIONS = new Set([
  "csv",
  "dxf",
  "fgb",
  "flatgeobuf",
  "geojson",
  "geoparquet",
  "gml",
  "gpkg",
  "gpx",
  "json",
  "kml",
  "kmz",
  "parquet",
  "shp",
  "tab",
  "tsv",
  "zip",
]);

/** A 2D map in an ArcGIS Pro project that the user can choose to import. */
export interface ArcgisProjectMapChoice {
  /** Position among the project's 2D maps, in project order. */
  index: number;
  /** The map's own name; empty when the CIM document does not give one. */
  name: string;
}

/** An ArcGIS Pro project read once, listing its 2D maps for the caller to choose from. */
export interface ArcgisProjectReader {
  /** The project's 2D maps in project order. Scenes are left out. */
  maps: ArcgisProjectMapChoice[];
  /** Import one map by its {@link ArcgisProjectMapChoice.index}; the first by default. */
  importMap(index?: number): ArcgisProjectImportResult;
}

/**
 * Read an ArcGIS Pro project (.aprx) or map file (.mapx) from its documented
 * CIM JSON representation without executing scripts or requiring ArcPy.
 *
 * An ArcGIS project can contain several maps, but one GeoLibre project
 * represents one map, so the caller picks which 2D map to import.
 */
export function readArcgisProject(
  data: ArrayBuffer | Uint8Array | string,
  sourcePath: string,
  options: ArcgisProjectImportOptions = {},
): ArcgisProjectReader {
  const files = readCimFiles(data, sourcePath);
  const maps = findMaps(files);
  if (maps.length === 0) throw new Error("This file does not contain an ArcGIS Pro map.");
  return {
    maps: maps.map((map, index) => ({ index, name: stringValue(map.name) })),
    importMap: (index = 0) => {
      const map = maps[index];
      if (!map) throw new Error("This ArcGIS Pro project has no such map.");
      return importMap(map, files, sourcePath, options);
    },
  };
}

/**
 * Convert an ArcGIS Pro project or map file, importing its first 2D map in
 * project order. Use {@link readArcgisProject} to import a different map.
 */
export function importArcgisProject(
  data: ArrayBuffer | Uint8Array | string,
  sourcePath: string,
  options: ArcgisProjectImportOptions = {},
): ArcgisProjectImportResult {
  return readArcgisProject(data, sourcePath, options).importMap();
}

function importMap(
  map: CimObject,
  files: Map<string, CimObject>,
  sourcePath: string,
  options: ArcgisProjectImportOptions,
): ArcgisProjectImportResult {
  const projectName = stringValue(map.name) || fileStem(sourcePath) || "Imported ArcGIS Project";
  const { view: mapView, extentRestored } = parseMapView(map);
  const project = createEmptyProject(projectName, { mapView });
  const warnings: ArcgisProjectImportWarning[] = [];
  // Every other unsupported condition is reported, so a dropped extent is too:
  // otherwise a project in an unsupported projection opens at a generic world
  // view with nothing to explain why.
  if (!extentRestored) warnings.push({ layerName: projectName, reason: "map-extent" });
  const context: ImportContext = {
    files,
    sourcePath,
    readFileGeodatabase: options.readFileGeodatabase === true,
    layers: [],
    rasters: [],
    services: [],
    fileGeodatabaseLayers: [],
    order: [],
    groups: [],
    warnings,
    usedIds: new Set(),
    repair: { folderSources: new Map(), unresolvedLayers: [] },
  };
  for (const definition of resolveLayerList(map, files)) {
    importLayer(definition, context, undefined, new Set());
  }

  // CIM lists layers top first; the store keeps them bottom first (the layer
  // panel reverses them), as the QGIS importer does.
  project.layers = context.layers.reverse();
  project.layerGroups = context.groups;
  project.metadata = {
    ...project.metadata,
    importedFrom: "arcgis-pro",
    arcgisProjectPath: sourcePath,
  };
  const result: ArcgisProjectImportResult = {
    project,
    rasters: context.rasters,
    services: context.services,
    fileGeodatabaseLayers: context.fileGeodatabaseLayers,
    layerOrder: context.order.reverse(),
    warnings,
    repair: context.repair,
  };
  pruneArcgisImportGroups(result);
  return result;
}

/**
 * Drop groups an import result no longer needs. A group survives while it
 * holds a layer, a raster or service still to be added, a layer waiting for
 * its data folder to be located, or a surviving child group, so the ancestors
 * of anything kept are kept too. Rasters, services and waiting layers count
 * because they join their group only after the project loads; dropping that
 * group would strand them at the top level.
 *
 * @param imported - The import result, updated in place.
 */
export function pruneArcgisImportGroups(imported: ArcgisProjectImportResult): void {
  const usedGroupIds = new Set<string>(
    [
      ...imported.project.layers,
      ...imported.repair.unresolvedLayers,
      ...imported.rasters,
      ...imported.services,
    ].flatMap((item) => (item.groupId ? [item.groupId] : [])),
  );
  const groupById = new Map((imported.project.layerGroups ?? []).map((group) => [group.id, group]));
  for (const id of [...usedGroupIds]) {
    let parentId = groupById.get(id)?.parentId;
    while (parentId && !usedGroupIds.has(parentId)) {
      usedGroupIds.add(parentId);
      parentId = groupById.get(parentId)?.parentId;
    }
  }
  imported.project.layerGroups = imported.project.layerGroups?.filter((group) =>
    usedGroupIds.has(group.id),
  );
}

/**
 * How many layers an import report says could not be loaded. Symbology notes
 * describe a layer that did load, and the map-extent note a view, not a layer,
 * so neither counts; a report with only those notes says instead that the
 * project is not shown exactly as in ArcGIS Pro. A `nesting` warning, about a
 * group that was not loaded, still counts, as it did before.
 *
 * @param warnings - The import warnings.
 * @returns The number of warnings about an item (a layer, or a group) that
 *   was not loaded.
 */
export function countArcgisUnloadedLayers(warnings: readonly ArcgisProjectImportWarning[]): number {
  return warnings.filter((warning) => !warning.symbologyIssue && warning.reason !== "map-extent")
    .length;
}

/**
 * Remove imported layers, rasters and services the caller cannot load, along
 * with the warnings tagged with their ids and any group left empty, so the
 * import report never describes a layer the user will not see.
 *
 * @param imported - The import result, updated in place.
 * @param ids - Import ids to drop.
 */
export function dropArcgisImportLayers(
  imported: ArcgisProjectImportResult,
  ids: ReadonlySet<string>,
): void {
  if (ids.size === 0) return;
  const kept = <T extends { id: string }>(items: T[]) => items.filter((item) => !ids.has(item.id));
  imported.project.layers = kept(imported.project.layers);
  imported.rasters = kept(imported.rasters);
  imported.services = kept(imported.services);
  imported.fileGeodatabaseLayers = kept(imported.fileGeodatabaseLayers);
  imported.layerOrder = imported.layerOrder.filter((id) => !ids.has(id));
  imported.repair.unresolvedLayers = kept(imported.repair.unresolvedLayers);
  imported.warnings = imported.warnings.filter(
    (warning) => warning.layerId === undefined || !ids.has(warning.layerId),
  );
  pruneArcgisImportGroups(imported);
}

/** The state one {@link importMap} call builds up while walking the layer tree. */
interface ImportContext {
  files: Map<string, CimObject>;
  sourcePath: string;
  /** Keep File Geodatabase feature classes for the caller to read. */
  readFileGeodatabase: boolean;
  /** Layers, rasters and services in CIM (top-first) order. */
  layers: GeoLibreLayer[];
  rasters: ArcgisRasterImport[];
  services: ArcgisServiceImport[];
  fileGeodatabaseLayers: ArcgisFileGeodatabaseImport[];
  /** Ids of layers, rasters and services in CIM (top-first) order. */
  order: string[];
  groups: LayerGroup[];
  warnings: ArcgisProjectImportWarning[];
  usedIds: Set<string>;
  repair: ArcgisWorkspaceRepairData;
}

function readCimFiles(
  data: ArrayBuffer | Uint8Array | string,
  sourcePath: string,
): Map<string, CimObject> {
  if (typeof data === "string" || sourcePath.toLowerCase().endsWith(".mapx")) {
    // Measured in bytes, not `String.length`: the latter counts UTF-16 code
    // units, so a CIM document full of multi-byte characters would slip past a
    // byte-denominated cap. Binary input is checked before it is decoded, so an
    // oversized map never pays for a full string decode.
    if (typeof data !== "string") {
      const bytes = asBytes(data);
      if (bytes.byteLength > MAX_CIM_BYTES) {
        throw new Error("The ArcGIS map is too large to import safely.");
      }
      return new Map([["map.mapx", parseCimJson(strFromU8(bytes))]]);
    }
    if (new TextEncoder().encode(data).byteLength > MAX_CIM_BYTES) {
      throw new Error("The ArcGIS map is too large to import safely.");
    }
    return new Map([["map.mapx", parseCimJson(data)]]);
  }

  const archiveBytes = asBytes(data);
  let entries: Record<string, Uint8Array>;
  try {
    // Capped per member *and* in total: without the running sum, an archive of
    // many members each just under the limit would still decompress to an
    // arbitrarily large amount of JSON held in memory at once.
    entries = unzipBoundedSync(archiveBytes, {
      maxEntryBytes: MAX_CIM_BYTES,
      maxTotalBytes: MAX_CIM_BYTES,
      filter(entry) {
        const name = normalizeEntryName(entry.name);
        return name === "gisproject.json" || /\.(mapx|lyrx|json|xml)$/i.test(name);
      },
    });
  } catch (error) {
    if (error instanceof ZipLimitError) {
      if (error.reason === "entries") {
        throw new Error(
          `This ArcGIS Pro project contains too many archive entries (limit ${error.limit}) to import safely.`,
        );
      }
      throw new Error("This ArcGIS Pro project is too large to import safely.");
    }
    if (error instanceof Error && /to import safely/.test(error.message)) throw error;
    throw new Error("This file is not a valid ArcGIS Pro project.");
  }

  const files = new Map<string, CimObject>();
  for (const [name, content] of Object.entries(entries)) {
    try {
      files.set(normalizeEntryName(name), parseCimJson(strFromU8(content)));
    } catch {
      // Some APRX XML members are binary or non-CIM metadata. They are not maps
      // or layers, so a malformed unrelated member must not abort the project.
    }
  }
  if (files.size === 0) throw new Error("This ArcGIS Pro project contains no readable CIM files.");
  return files;
}

/**
 * The project's 2D maps in project order: those its catalogue lists, or, when
 * the catalogue names none that can be read, every map document in the file.
 */
function findMaps(files: Map<string, CimObject>): CimObject[] {
  // CIM MapType "Map" is the only 2D map; Scene, Basemap, NetworkDiagram,
  // ContainmentMap and LinkChart share the CIMMap type but are not maps a
  // GeoLibre project can stand in for. Older documents omit the field.
  const is2dMap = (map: CimObject | null): map is CimObject =>
    map !== null && ["", "map"].includes(stringValue(map.mapType).toLowerCase());
  const project = files.get("gisproject.json");
  const listed: CimObject[] = [];
  const seenPaths = new Set<string>();
  for (const item of arrayValue(project?.projectItems)) {
    if (!isObject(item)) continue;
    const itemType = stringValue(item.itemType).toLowerCase();
    const type = stringValue(item.type).toLowerCase();
    if (itemType !== "map" && !type.includes("cimmapdocument")) continue;
    const path = cimPath(item.catalogPath ?? item.uRI ?? item.uri);
    if (!path || seenPaths.has(path)) continue;
    seenPaths.add(path);
    const map = unwrapMap(files.get(path));
    if (is2dMap(map)) listed.push(map);
  }
  if (listed.length > 0) return listed;
  return [...files.values()].map(unwrapMap).filter(is2dMap);
}

function unwrapMap(value: CimObject | undefined): CimObject | null {
  if (!value) return null;
  // Exact match: layer and layout element types such as CIMMapImageLayer and
  // CIMMapFrame also start with "CIMMap".
  if (stringValue(value.type) === "CIMMap") return value;
  if (isObject(value.mapDefinition)) return value.mapDefinition;
  if (isObject(value.map)) return value.map;
  return null;
}

function resolveLayerList(container: CimObject, files: Map<string, CimObject>): CimObject[] {
  const inline = arrayValue(container.layerDefinitions).filter(isObject);
  if (inline.length > 0) return inline;
  return arrayValue(container.layers)
    .map((reference) => {
      if (isObject(reference)) return reference;
      const path = cimPath(reference);
      return path ? unwrapLayer(files.get(path)) : null;
    })
    .filter((layer): layer is CimObject => layer !== null);
}

function unwrapLayer(value: CimObject | undefined): CimObject | null {
  if (!value) return null;
  const definitions = arrayValue(value.layerDefinitions).filter(isObject);
  if (definitions.length > 0) return definitions[0];
  if (stringValue(value.type).includes("Layer")) return value;
  return null;
}

/**
 * @param ancestors - Group definitions already open on this branch. Children
 *   resolved out of the archive share object identity with the file map's
 *   entries, so a project that references an ancestor is detected here rather
 *   than recursing until the stack overflows.
 */
function importLayer(
  layer: CimObject,
  context: ImportContext,
  parentId: string | undefined,
  ancestors: ReadonlySet<CimObject>,
): void {
  const { files, sourcePath, layers, rasters, services, groups, warnings, usedIds, repair } =
    context;
  const type = stringValue(layer.type);
  const name = stringValue(layer.name) || type || "ArcGIS layer";
  // Each item stores only its *own* ArcGIS toggle. `applyGroupEffects`
  // (packages/core/src/layer-groups.ts) folds ancestor group visibility in at
  // render time, so pre-cascading it here would look right on first paint but
  // discard the item's real state -- re-enabling a hidden parent group would
  // leave its children stuck hidden. Matches the QGIS importer's contract.
  const visible = layer.visibility !== false;
  const id = uniqueId(stringValue(layer.uRI) || name, usedIds);

  if (type.includes("CIMGroupLayer")) {
    if (ancestors.has(layer) || ancestors.size >= MAX_GROUP_DEPTH) {
      warnings.push({ layerName: name, reason: "nesting", layerType: type });
      return;
    }
    groups.push({
      id,
      name,
      visible,
      collapsed: false,
      opacity: layerOpacity(layer),
      ...(parentId ? { parentId } : {}),
    });
    const branch = new Set(ancestors).add(layer);
    for (const child of resolveLayerList(layer, files)) {
      importLayer(child, context, id, branch);
    }
    return;
  }

  if (type.includes("CIMRasterLayer")) {
    const connection = objectValue(layer.dataConnection);
    const resolvedRaster = resolveRasterSource(connection, sourcePath);
    if (resolvedRaster.path) {
      context.order.push(id);
      rasters.push({
        id,
        name,
        sourcePath: resolvedRaster.path,
        visible,
        opacity: layerOpacity(layer),
        ...(parentId ? { groupId: parentId } : {}),
      });
    } else {
      warnings.push({
        layerName: name,
        reason: resolvedRaster.reason ?? "format",
        layerType: type,
      });
    }
    return;
  }

  if (type.includes("CIMTiledServiceLayer")) {
    const serviceConnection = objectValue(layer.serviceConnection);
    const url = stringValue(serviceConnection?.url).replace(/\/+$/, "");
    if (url && stringValue(serviceConnection?.objectType).toLowerCase() === "mapserver") {
      context.order.push(id);
      layers.push({
        id,
        name,
        type: "xyz",
        source: { tiles: [`${url}/tile/{z}/{y}/{x}`] },
        visible,
        opacity: layerOpacity(layer),
        style: structuredClone(DEFAULT_LAYER_STYLE),
        metadata: { importedFrom: "arcgis-pro", sourceKind: "arcgis-tiled-map-service" },
        sourcePath: url,
        ...(parentId ? { groupId: parentId } : {}),
      });
      return;
    }
  }

  if (type.includes("CIMVectorTileLayer")) {
    const itemId = stringValue(layer.sourceURI);
    if (/^[a-f0-9]{32}$/i.test(itemId)) {
      context.order.push(id);
      services.push({
        kind: "vector-tile",
        id,
        name,
        itemId,
        visible,
        ...(parentId ? { groupId: parentId } : {}),
      });
      return;
    }
  }

  if (!type.includes("CIMFeatureLayer")) {
    warnings.push({
      layerName: name,
      reason: "layer-type",
      ...(type ? { layerType: type } : {}),
    });
    return;
  }

  const connection = objectValue(objectValue(layer.featureTable)?.dataConnection);
  const serviceUrl = featureServiceSublayerUrl(connection);
  if (serviceUrl) {
    const arcgisLayerUri = stringValue(layer.uRI);
    context.order.push(id);
    services.push({
      kind: "feature",
      id,
      name,
      url: serviceUrl,
      visible,
      opacity: layerOpacity(layer),
      ...(arcgisLayerUri ? { arcgisLayerUri } : {}),
      ...(parentId ? { groupId: parentId } : {}),
    });
    return;
  }
  const resolved = resolveDataSource(connection, sourcePath, context.readFileGeodatabase);
  if (resolved.fileGeodatabase) {
    context.fileGeodatabaseLayers.push({ id, name, ...resolved.fileGeodatabase });
    context.order.push(id);
    layers.push({
      id,
      name,
      type: "geojson",
      source: { type: "geojson" },
      visible,
      opacity: layerOpacity(layer),
      style: parseStyle(layer, id, name, warnings),
      sourcePath: resolved.fileGeodatabase.gdbPath,
      // The same shape the Add data → File geodatabase source saves, so the
      // features are embedded on save (a .gdb cannot be re-read on reopen).
      metadata: {
        sourceKind: "gdb",
        gdbLayer: resolved.fileGeodatabase.featureClass,
        importedFrom: "arcgis-pro",
        arcgisLayerUri: stringValue(layer.uRI),
        arcgisDataset: stringValue(connection?.dataset),
        arcgisWorkspaceFactory: stringValue(connection?.workspaceFactory),
      },
      ...(parentId ? { groupId: parentId } : {}),
    });
    return;
  }
  if (!resolved.path && !resolved.folder) {
    warnings.push({
      layerName: name,
      reason: resolved.reason ?? "format",
      ...(type ? { layerType: type } : {}),
    });
    return;
  }

  context.order.push(id);
  const record: GeoLibreLayer = {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible,
    opacity: layerOpacity(layer),
    style: parseStyle(layer, id, name, warnings),
    ...(resolved.path ? { sourcePath: resolved.path } : {}),
    metadata: {
      localFileReloadable: true,
      importedFrom: "arcgis-pro",
      arcgisLayerUri: stringValue(layer.uRI),
      arcgisDataset: stringValue(connection?.dataset),
      arcgisWorkspaceFactory: stringValue(connection?.workspaceFactory),
    },
    ...(parentId ? { groupId: parentId } : {}),
  };
  if (resolved.folder) repair.folderSources.set(id, resolved.folder);
  if (resolved.path) {
    layers.push(record);
    return;
  }
  // A folder-backed layer whose saved location is never read (a network
  // share): reported as before, but its record is kept so it can still be
  // loaded from a folder the user picks.
  repair.unresolvedLayers.push(record);
  warnings.push({
    layerName: name,
    reason: resolved.reason ?? "format",
    ...(type ? { layerType: type } : {}),
    layerId: id,
  });
}

/**
 * Resolve a raster layer's local file path.
 *
 * Mirrors {@link resolveDataSource}'s result shape so a raster reports the same
 * reason a vector layer would for the same root cause -- a UNC workspace is a
 * "network-path", not an unsupported "format".
 */
/**
 * A layer's opacity, from the CIM transparency it was saved with.
 *
 * `CIMBaseLayer` records `transparency` as a 0-100 percentage where 0 is fully
 * opaque -- the inverse of GeoLibre's 0-1 opacity. ArcGIS omits the property
 * entirely at the default, so a missing value means opaque. `opacity` is read
 * as a fallback only because it costs nothing; the CIM spec does not define it.
 */
function layerOpacity(layer: CimObject): number {
  const transparency = numberValue(layer.transparency);
  if (transparency === null) return numberValue(layer.opacity) ?? 1;
  // Rounded because `1 - 80 / 100` is 0.19999999999999996 in binary floating
  // point, and that would be written verbatim into the saved project.
  return Math.max(0, Math.min(1, Math.round((1 - transparency / 100) * 10000) / 10000));
}

function resolveRasterSource(
  connection: CimObject | undefined,
  projectPath: string,
): { path?: string; reason?: ArcgisProjectImportWarning["reason"] } {
  if (!connection) return { reason: "missing-source" };
  const workspace = parseWorkspacePath(stringValue(connection.workspaceConnectionString));
  const dataset = stringValue(connection.dataset);
  if (!workspace && !dataset) return { reason: "missing-source" };
  if (isNetworkPath(workspace)) return { reason: "network-path" };
  // Reported under its own reason rather than the feature class one: the
  // desktop build's Add Data -> File Geodatabase source lists only feature
  // classes that carry geometry, so pointing a raster at it would send the
  // user somewhere that cannot open their data.
  if (stringValue(connection.workspaceFactory).toLowerCase().includes("filegdb")) {
    return { reason: "file-geodatabase-raster" };
  }
  // Past this point the factory did not name a geodatabase, so only the
  // workspace suffix is left to go on -- and it is consulted last, after the
  // joined path fails. A readable GeoTIFF is therefore still loaded from a
  // plain folder that happens to be named "*.gdb"; only a dataset the app
  // cannot open falls through to the suffix, where naming the geodatabase
  // beats a bare "format".
  const looksLikeGeodatabase = extension(workspace) === "gdb";
  if (!workspace || !dataset) {
    return looksLikeGeodatabase
      ? { reason: "file-geodatabase-raster" }
      : { reason: "missing-source" };
  }
  const path = resolveRelativePath(joinPath(workspace, dataset), projectPath);
  if (isNetworkPath(path)) return { reason: "network-path" };
  if (["tif", "tiff"].includes(extension(path))) return { path };
  return looksLikeGeodatabase ? { reason: "file-geodatabase-raster" } : { reason: "format" };
}

/**
 * The FeatureServer sublayer a feature layer reads, when its connection names
 * one explicitly.
 *
 * ArcGIS Pro saves a hosted feature layer as a `CIMStandardDataConnection` with
 * `workspaceFactory: "FeatureService"`, the service root in the connection
 * string (`URL=https://…/FeatureServer`) and the sublayer number as the
 * `dataset`. Only that shape is accepted: a connection without a numeric
 * dataset is reported rather than guessed as sublayer 0.
 *
 * The URL is rebuilt from scheme, host and path, so a token or user info in the
 * connection string never reaches a request, a saved project or a log.
 *
 * Plain `http:` is accepted, as Add Data accepts it on desktop, because ArcGIS
 * Server on an intranet often has no certificate; such a layer loads
 * anonymously, since a sign-in token is only ever sent over https. A browser
 * deployment whose content security policy allows only https requests (as
 * `docker/nginx.conf` does) cannot reach such a layer, so it is reported as
 * unavailable there.
 */
function featureServiceSublayerUrl(connection: CimObject | undefined): string | null {
  if (!connection || !isFeatureServiceFactory(connection)) return null;
  const dataset = stringValue(connection.dataset).trim();
  if (!/^\d+$/.test(dataset)) return null;
  const match = stringValue(connection.workspaceConnectionString).match(
    /(?:^|;)URL=(?:"([^"]+)"|([^;]+))/i,
  );
  let url: URL;
  try {
    url = new URL((match?.[1] ?? match?.[2] ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (!/\/FeatureServer$/i.test(path)) return null;
  return `${url.origin}${path}/${dataset.replace(/^0+(?=\d)/, "")}`;
}

function isFeatureServiceFactory(connection: CimObject): boolean {
  return stringValue(connection.workspaceFactory).toLowerCase() === "featureservice";
}

function resolveDataSource(
  connection: CimObject | undefined,
  projectPath: string,
  readFileGeodatabase: boolean,
): {
  path?: string;
  fileGeodatabase?: { gdbPath: string; featureClass: string };
  reason?: ArcgisProjectImportWarning["reason"];
  folder?: ArcgisFolderSource;
} {
  if (!connection) return { reason: "missing-source" };
  if (stringValue(connection.url) || isFeatureServiceFactory(connection)) {
    return { reason: "service" };
  }

  const workspace = parseWorkspacePath(stringValue(connection.workspaceConnectionString));
  const dataset = stringValue(connection.dataset);
  if (!workspace && !dataset) return { reason: "missing-source" };
  const workspaceFactory = stringValue(connection.workspaceFactory).toLowerCase();
  const folder = folderSource(workspace, dataset, workspaceFactory);
  if (isNetworkPath(workspace)) return { reason: "network-path", ...(folder ? { folder } : {}) };

  let path = workspace;
  // The same file name `folderSource` offers for Locate, so a located layer
  // reads the file the import would have.
  const folderFile = folderDatasetFile(workspace, dataset, workspaceFactory);
  if ((workspaceFactory.includes("shapefile") || workspaceFactory.includes("text")) && folderFile) {
    path = joinPath(workspace, folderFile);
  } else if (workspaceFactory.includes("filegdb") || extension(workspace) === "gdb") {
    // Reported distinctly from a plain unsupported "format" because a File
    // Geodatabase backs whole projects at a time -- a .gdb-based project can
    // produce hundreds of identical warnings, and "data format is not
    // supported" leaves the user with no idea which format that was, nor that
    // the desktop build can add those feature classes another way. The
    // workspace path is checked as well as the factory because not every
    // connection names one, and a .gdb workspace is a geodatabase either way.
    // Without a geodatabase and a feature class to read, report it as the
    // default path does, so Add Data → File geodatabase is still suggested.
    if (!readFileGeodatabase || !workspace || !dataset) return { reason: "file-geodatabase" };
    // A relative workspace in a project opened from a network share lives on
    // that share too, but normalising drops the leading `//`; refuse it as the
    // raw UNC workspace is refused above, rather than read a rooted local path.
    if (!isAbsolutePath(workspace) && isNetworkPath(projectPath)) {
      return { reason: "network-path" };
    }
    const gdbPath = resolveRelativePath(workspace, projectPath);
    // The path comes from the project file and the desktop sidecar does not
    // confine its reads, so only a local folder named `*.gdb` is handed to it,
    // never a plain folder, a URL or a GDAL virtual path (`/vsicurl/`,
    // `/vsizip/`). Any local geodatabase the project names is read, wherever it
    // is, as with the project's other local files: ArcGIS Pro projects often
    // use a shared geodatabase outside their own folder. Anything else stays
    // listed as a geodatabase the import did not load.
    if (!isLocalFileGeodatabasePath(gdbPath)) return { reason: "file-geodatabase" };
    return {
      fileGeodatabase: {
        gdbPath,
        featureClass: dataset,
      },
    };
  } else if (dataset && extension(workspace) === "gpkg") {
    path = workspace;
  } else if (!path && dataset) {
    path = dataset;
  } else if (folderFile && isFolderWorkspace(workspace)) {
    // A workspace with no extension is a containing folder, so the dataset
    // carries the file name -- the shape shapefile and delimited-text
    // connections use. Joining them generically lets the other file formats in
    // SUPPORTED_VECTOR_EXTENSIONS resolve instead of falling through to the
    // bare folder path, which has no extension and is always rejected below.
    path = joinPath(workspace, dataset);
  }

  path = resolveRelativePath(path, projectPath);
  // A relative path in a project opened from a network share lands on that
  // share, which is never read either.
  if (isNetworkPath(path)) return { reason: "network-path", ...(folder ? { folder } : {}) };
  // `reason` is omitted on success so a caller that reads it unconditionally
  // cannot mistake a supported layer for an unsupported format.
  return SUPPORTED_VECTOR_EXTENSIONS.has(extension(path))
    ? { path, ...(folder ? { folder } : {}) }
    : { reason: "format" };
}

/**
 * The file a connection names inside a folder workspace: the dataset, with
 * `.shp` added for a shapefile dataset that has no extension. Geodatabases and
 * GeoPackages are containers rather than folders, so they name none. Shared by
 * {@link resolveDataSource} and {@link folderSource}, so the file an import
 * reads and the one a Locate folder looks for cannot drift apart.
 */
function folderDatasetFile(
  workspace: string,
  dataset: string,
  workspaceFactory: string,
): string | undefined {
  if (!dataset || workspaceFactory.includes("filegdb")) return undefined;
  if (workspaceFactory.includes("shapefile")) {
    return /\.[a-z0-9]+$/i.test(dataset) ? dataset : `${dataset}.shp`;
  }
  return workspaceFactory.includes("text") || isFolderWorkspace(workspace) ? dataset : undefined;
}

/** Workspace extensions that name a file or container rather than a folder. */
const CONTAINER_EXTENSIONS = new Set(["gdb", "sde", "mdb", "accdb", "sqlite", "zip"]);

/**
 * Whether a workspace is treated as a plain folder: anything without a
 * geodatabase, database or supported vector-file extension, so `Survey.2025`
 * is a folder. Another extension (`.tif`, `.xlsx`) is treated as a folder too:
 * its dataset is joined under it, and if no such file exists the layer is
 * reported as not found and offered for Locate rather than as a format error.
 */
function isFolderWorkspace(workspace: string): boolean {
  const ext = extension(workspace);
  return !ext || !(CONTAINER_EXTENSIONS.has(ext) || SUPPORTED_VECTOR_EXTENSIONS.has(ext));
}

/**
 * The folder reference of a connection whose data is one file inside a
 * workspace folder (see {@link folderDatasetFile}).
 */
function folderSource(
  workspace: string,
  dataset: string,
  workspaceFactory: string,
): ArcgisFolderSource | undefined {
  const file = workspace ? folderDatasetFile(workspace, dataset, workspaceFactory) : undefined;
  if (!file) return undefined;
  const segments = file
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");
  // The dataset comes from an untrusted project, and a located folder is
  // joined with it: a `..` would read outside the folder the user picked, and
  // a drive (`C:`, `C:name`) would name another drive. A leading separator was
  // dropped above, so `/etc/x.shp` can only mean `etc/x.shp` inside the folder.
  // A Windows device name (`CON.shp`, `NUL`, `COM1.csv`) opens the device, not
  // a file, whatever its extension, so it is never offered either.
  if (
    segments.length === 0 ||
    segments.some(
      (part) =>
        part === ".." || part.includes(":") || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
    )
  ) {
    return undefined;
  }
  const relative = segments.join("/");
  return SUPPORTED_VECTOR_EXTENSIONS.has(extension(relative))
    ? { workspace, file: relative }
    : undefined;
}

/**
 * Identify the workspace folder a layer was saved against, so layers that
 * shared a folder are located together and layers in an unrelated folder of
 * the same name are not. A relative workspace is resolved against the project
 * file, as ArcGIS Pro does. Windows drive and UNC paths compare without case,
 * as their file systems do; POSIX paths keep it.
 *
 * @param workspace - The workspace as the project stored it.
 * @param projectPath - Path of the imported project file.
 * @returns `key` to group by, and `label`, the folder as shown to the user.
 */
export function arcgisWorkspaceIdentity(
  workspace: string,
  projectPath: string,
): { key: string; label: string } {
  // Trailing separators are dropped, except the one a root needs (`/`, `E:/`).
  const resolved = resolveRelativePath(workspace, projectPath)
    .replace(/(.)\/+$/, "$1")
    .replace(/^([A-Za-z]:)$/, "$1/");
  if (isNetworkPath(resolved) || /^[A-Za-z]:/.test(resolved)) {
    const label = resolved.replace(/\//g, "\\");
    return { key: label.toLowerCase(), label };
  }
  return { key: resolved, label: resolved };
}

function parseStyle(
  layer: CimObject,
  id: string,
  name: string,
  warnings: ArcgisProjectImportWarning[],
): LayerStyle {
  const renderer = translateCimRenderer(layer.renderer);
  const style: LayerStyle = {
    ...structuredClone(DEFAULT_LAYER_STYLE),
    ...renderer.style,
  };
  // The layer still loads when its renderer cannot be reproduced, but the user
  // is told rather than shown a single colour that passes for the real map.
  for (const issue of renderer.issues) {
    warnings.push({
      layerName: name,
      layerId: id,
      reason: renderer.translated ? "symbology-partial" : "symbology",
      symbologyIssue: issue.code,
      ...(issue.cimType ? { layerType: issue.cimType } : {}),
    });
  }

  const labelClass = arrayValue(layer.labelClasses).find(isObject);
  const expression = stringValue(labelClass?.expression);
  const field = expression.match(/^\s*\[\s*([^\]]+)\s*\]\s*$/)?.[1]?.trim();
  if (layer.labelVisibility === true && field) {
    style.labels = { ...style.labels, enabled: true, field };
  }
  return style;
}

/**
 * Read the map's saved extent as a GeoLibre view.
 *
 * @returns The view, and whether it came from the project rather than the
 *   generic fallback -- the caller warns when the saved extent was dropped.
 */
function parseMapView(map: CimObject): { view: MapViewState; extentRestored: boolean } {
  const extent = objectValue(map.defaultExtent);
  const spatialReference =
    objectValue(extent?.spatialReference) ?? objectValue(map.spatialReference);
  const wkid =
    numberValue(spatialReference?.latestWkid) ?? numberValue(spatialReference?.wkid) ?? undefined;
  const xmin = numberValue(extent?.xmin);
  const ymin = numberValue(extent?.ymin);
  const xmax = numberValue(extent?.xmax);
  const ymax = numberValue(extent?.ymax);
  if (xmin === null || ymin === null || xmax === null || ymax === null) {
    return { view: defaultView(), extentRestored: false };
  }
  const bounds =
    wkid === 3857 || wkid === 102100
      ? [
          mercatorLongitude(xmin),
          mercatorLatitude(ymin),
          mercatorLongitude(xmax),
          mercatorLatitude(ymax),
        ]
      : wkid === 4326
        ? [xmin, ymin, xmax, ymax]
        : null;
  if (!bounds) return { view: defaultView(), extentRestored: false };
  const [west, south, east, north] = bounds;
  const longitudeSpan = Math.max(1e-9, Math.min(360, Math.abs(east - west)));
  const latitudeSpan = Math.max(1e-9, Math.min(180, Math.abs(north - south)));
  const zoom = Math.max(
    0,
    Math.min(22, Math.log2(Math.min(360 / longitudeSpan, 170 / latitudeSpan))),
  );
  return {
    view: {
      center: [(west + east) / 2, (south + north) / 2],
      zoom,
      bearing: 0,
      pitch: 0,
    },
    extentRestored: true,
  };
}

function defaultView(): MapViewState {
  return { center: [-100, 40], zoom: 2, bearing: 0, pitch: 0 };
}

function mercatorLongitude(x: number): number {
  return (x / 20037508.342789244) * 180;
}

function mercatorLatitude(y: number): number {
  const degrees = (y / 20037508.342789244) * 180;
  return (180 / Math.PI) * (2 * Math.atan(Math.exp((degrees * Math.PI) / 180)) - Math.PI / 2);
}

function parseCimJson(text: string): CimObject {
  const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!isObject(value)) throw new Error("Invalid ArcGIS CIM JSON.");
  return value;
}

function parseWorkspacePath(connection: string): string {
  const match = connection.match(/(?:^|;)DATABASE=(?:"([^"]+)"|([^;]+))/i);
  return (match?.[1] ?? match?.[2] ?? "").trim();
}

/**
 * Resolve a path saved in the project against the project file, with Windows
 * semantics where the project has them: a path rooted without a drive
 * (`\\GISData`) is on the project file's drive, and a project opened from a
 * UNC share resolves relative paths on that share rather than at the root.
 */
function resolveRelativePath(path: string, projectPath: string): string {
  // A single leading separator is the root of the project's own drive or
  // share when the project is on Windows, and the POSIX root otherwise.
  if (/^[\\/](?![\\/])/.test(path)) {
    const root =
      projectPath.match(/^[A-Za-z]:/)?.[0] ??
      projectPath.match(/^[\\/]{2}[^\\/]+[\\/][^\\/]+/)?.[0] ??
      "";
    return normalizePath(`${root}${path}`);
  }
  if (!path || isAbsolutePath(path)) return normalizePath(path);
  const directory = projectPath.replace(/\\/g, "/").replace(/\/[^/]*$/, "");
  return normalizePath(directory ? `${directory}/${path}` : path);
}

function joinPath(parent: string, child: string): string {
  return parent ? `${parent.replace(/[\\/]$/, "")}/${child}` : child;
}

function normalizePath(path: string): string {
  const windows = /^[A-Za-z]:/.test(path);
  // A UNC path keeps its `//server/share` root: `..` cannot climb above it.
  const unc = isNetworkPath(path);
  const absolute = /^[\\/]/.test(path);
  const prefix = windows ? path.slice(0, 2) : unc ? "//" : absolute ? "/" : "";
  const parts = path
    .replace(/\\/g, "/")
    .replace(/^[A-Za-z]:|^\/+/, "")
    .split("/")
    .filter(Boolean);
  const normalized: string[] = [];
  const root = unc ? Math.min(2, parts.length) : 0;
  for (const part of parts) {
    if (part === ".") continue;
    if (part === ".." && normalized.length > root) normalized.pop();
    // `..` cannot climb above an absolute root; only a relative path keeps it.
    else if (part !== ".." || !(windows || absolute)) normalized.push(part);
  }
  const separator = windows && normalized.length ? "/" : "";
  return `${prefix}${separator}${normalized.join("/")}`;
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || isNetworkPath(path) || /^[A-Za-z]:[\\/]/.test(path);
}

/** A UNC path: two leading separators of either kind (`\\\\server`, `//server`, `\\/server`). */
function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/.test(path);
}

/**
 * Whether a resolved geodatabase path is a plain local `.gdb` folder: absolute,
 * its last segment ending in `.gdb`, with no URL scheme, query or fragment, and
 * not one of GDAL's `/vsi*` virtual file systems.
 */
function isLocalFileGeodatabasePath(path: string): boolean {
  // `resolveDataSource` refuses a UNC workspace, and a relative one in a
  // project on a network share, as "network-path" first; `isAbsolutePath`
  // accepts UNC paths, so refuse them here too rather than rely on that.
  if (isNetworkPath(path) || !isAbsolutePath(path)) return false;
  const normalised = path.replace(/\\/g, "/");
  // A leading `/` in a project saved on Windows resolves to the project's
  // drive root, so `/vsizip/...` arrives as `C:/vsizip/...`.
  if (/^(?:[a-z]:)?\/vsi[a-z0-9_]*\//i.test(normalised)) return false;
  const segments = normalised.split("/");
  if (segments.some((segment) => /^[a-z][a-z0-9+.-]+:$/i.test(segment))) return false;
  return /\.gdb$/i.test(segments[segments.length - 1] ?? "") && !/[?#]/.test(normalised);
}

function extension(path: string): string {
  return path.match(/\.([a-z0-9]+)(?:$|[?#])/i)?.[1]?.toLowerCase() ?? "";
}

function fileStem(path: string): string {
  return (
    path
      .replace(/\\/g, "/")
      .split("/")
      .pop()
      ?.replace(/\.(aprx|mapx)$/i, "") ?? ""
  );
}

function cimPath(value: unknown): string {
  return normalizeEntryName(stringValue(value).replace(/^CIMPATH=/i, ""));
}

function normalizeEntryName(name: string): string {
  return name
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .toLowerCase();
}

function uniqueId(seed: string, used: Set<string>): string {
  const base =
    seed
      .replace(/^CIMPATH=/i, "")
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "arcgis-layer";
  let id = base;
  let suffix = 2;
  while (used.has(id)) id = `${base}-${suffix++}`;
  used.add(id);
  return id;
}

function asBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

function isObject(value: unknown): value is CimObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectValue(value: unknown): CimObject | undefined {
  return isObject(value) ? value : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
