import {
  applyGroupEffects,
  DEFAULT_LAYER_STYLE,
  DUCKDB_VECTOR_FEATURE_WARN_COUNT,
  extrusionBaseValue,
  extrusionColorValue,
  extrusionHeightValue,
  hasLayerVectorData,
  isVectorColorExpression,
  vectorCircleColorValue,
  vectorFillColorValue,
  vectorLineColorValue,
  type GeoLibreLayer,
  type LayerStyle,
  type VectorColorValue,
  useAppStore,
  documentLocale,
  resolveLabelNumberLocale,
  runQuietly,
  subscribeHistoryStep,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import type { PropertyValueSpecification } from "maplibre-gl";
import type { VectorLayerInfo, VectorLayerOptions, VectorLayerStyle } from "maplibre-gl-vector";
import { getGeometryEditTargetLayerId } from "../geo-editor-state";
import { stacAssetAccessFromLayer, STAC_ASSET_ACCESS_METADATA_KEY } from "./stac-signing";

export const VECTOR_SOURCE_KIND = "maplibre-gl-vector";

/**
 * `metadata.sourceKind` of an Add Vector Layer layer GeoLibre has adopted: its
 * features were read out of the control into `layer.geojson` and the control's
 * copy was dropped, so GeoLibre renders and styles it like a drag-and-drop
 * layer (opengeos/GeoLibre#2715). The record keeps the control's load state
 * (`source.url`, `sourcePath`, `metadata.vectorState`), so a saved project
 * replays it through the control, which then adopts it again.
 *
 * A distinct kind rather than a flag on {@link VECTOR_SOURCE_KIND}, because
 * code across the app keys DuckDB-backed behavior on that kind (the attribute
 * table, exports, classification value loading), and an adopted layer must take
 * the ordinary GeoJSON path in every one of them.
 */
export const ADOPTED_VECTOR_SOURCE_KIND = "maplibre-gl-vector-adopted";

/**
 * Largest layer GeoLibre adopts. Matches the feature count at which a
 * drag-and-drop load switches to DuckDB, so both import paths hold the same
 * data in the store. Larger layers, tiled layers and streamed GeoParquet stay
 * with the control, which is where it earns its keep.
 */
export const VECTOR_ADOPTION_MAX_FEATURES = DUCKDB_VECTOR_FEATURE_WARN_COUNT;

// The control draws KML/KMZ placemark icons from sprites it registers itself,
// keyed by this property. GeoLibre has no equivalent, so a layer carrying them
// stays with the control rather than losing its icons on adoption.
const KML_ICON_PROPERTY = "__geolibre_kml_icon_url";

// Upper bound on a restored color expression's serialized size. Generous for a
// real categorized/graduated style (hundreds of stops are well under this) but
// blocks a hand-edited project file from smuggling a large blob into a paint
// property, matching the length caps on restored color strings.
const MAX_COLOR_EXPRESSION_CHARS = 20_000;

/**
 * The slice of the maplibre-gl-vector VectorControl surface the store sync
 * drives. Structural (rather than the concrete class) so tests can pass
 * fakes without touching DuckDB-WASM or a real map.
 */
export type VectorSyncableControl = {
  getState?: () => { collapsed: boolean };
  getLayers: () => VectorLayerInfo[];
  removeLayer: (id: string) => void;
  setLayerOpacity: (id: string, opacity: number) => void;
  setLayerVisibility: (id: string, visible: boolean) => void;
  setLayerStyle: (id: string, style: Partial<VectorLayerStyle>) => void;
};

const geometryReaders = new WeakMap<
  VectorSyncableControl,
  (info: VectorLayerInfo) => FeatureCollection | undefined
>();

/** Register the geometry backing a control rendered by a non-MapLibre engine. */
export function setVectorGeometryReader(
  control: VectorSyncableControl,
  reader: (info: VectorLayerInfo) => FeatureCollection | undefined,
): void {
  geometryReaders.set(control, reader);
}

let syncedControl: VectorSyncableControl | null = null;
let storeUnsubscribe: (() => void) | null = null;
let historyUnsubscribe: (() => void) | null = null;
// Guards the store subscriber against re-entrancy: store mutations made by
// syncVectorLayersToStore fire the subscriber synchronously, which would
// otherwise echo removeLayer calls back at the control for layers it
// already dropped from its own list.
let syncingLayersToStore = false;
// Suspends event-driven control->store syncs while this module itself is
// mutating the control (store->control pushes, project restore). The
// control emits layer* events from those calls, and syncing mid-mutation
// would observe a partially restored layer list.
let storeSyncSuspended = 0;
// The last visibility/opacity this module knows each vector to hold in the
// control. Group-folded values exist only at render time, so this record lets
// the control-to-store mirror distinguish an echoed fold from a genuine edit.
const controlRenderState = new Map<string, { visible?: boolean; opacity?: number }>();

/**
 * Record the effective render state most recently pushed to the vector control.
 *
 * @param id - The vector/store layer id.
 * @param patch - The fields the control now holds.
 */
export function rememberControlVectorRenderState(
  id: string,
  patch: { visible?: boolean; opacity?: number },
): void {
  const existing = controlRenderState.get(id);
  controlRenderState.set(id, existing ? { ...existing, ...patch } : { ...patch });
}

/**
 * Stop treating selected render fields as echoes of a prior control push.
 *
 * @param id - The vector/store layer id.
 * @param fields - The tracked fields to clear.
 */
function forgetControlVectorRenderState(
  id: string,
  fields: { visible?: boolean; opacity?: boolean },
): void {
  const existing = controlRenderState.get(id);
  if (!existing) return;
  const next = { ...existing };
  if (fields.visible) delete next.visible;
  if (fields.opacity) delete next.opacity;
  if (next.visible === undefined && next.opacity === undefined) {
    controlRenderState.delete(id);
  } else {
    controlRenderState.set(id, next);
  }
}

/**
 * Detects a layer panel entry owned by the maplibre-gl-vector control.
 *
 * @param layer - A store layer.
 * @returns True when the layer mirrors a control-managed vector layer.
 */
export function isVectorControlStoreLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.metadata.sourceKind === VECTOR_SOURCE_KIND && layer.metadata.externalNativeLayer === true
  );
}

function hasRestorableVectorUrl(layer: GeoLibreLayer): boolean {
  return typeof layer.source.url === "string" && layer.source.url.trim() !== "";
}

/**
 * Detects an Add Vector Layer layer whose data is local (no fetchable URL) and
 * so *can* be embedded in a saved project — covering a browser-picked file, a
 * desktop path-backed file, and a layer restored from previously embedded
 * GeoJSON. Used to materialize features for both the Embed choice and a Share
 * upload. A desktop path-backed layer is included on purpose: on the same
 * machine it can reload from its path, but a shared/embedded copy still needs
 * its data so it survives on a machine that lacks the file.
 *
 * @param layer - A store layer.
 * @returns True when the layer's data can be embedded.
 */
export function isEmbeddableLocalVectorLayer(layer: GeoLibreLayer): boolean {
  return isVectorControlStoreLayer(layer) && !hasRestorableVectorUrl(layer);
}

/**
 * Detects an Add Vector Layer layer that GeoLibre has adopted (see
 * {@link ADOPTED_VECTOR_SOURCE_KIND}).
 *
 * @param layer - A store layer.
 * @returns True when the layer was adopted from the vector control.
 */
export function isAdoptedVectorLayer(layer: GeoLibreLayer): boolean {
  return layer.metadata.sourceKind === ADOPTED_VECTOR_SOURCE_KIND;
}

/**
 * Detects an adopted layer whose features are not in the store yet, as after
 * reopening a project that saved it by URL or file path. Only the control can
 * read it back, so project restore replays it and the control adopts it again.
 *
 * @param layer - A store layer.
 * @returns True when the adopted layer must be replayed through the control.
 */
export function needsAdoptedVectorReplay(layer: GeoLibreLayer): boolean {
  return isAdoptedVectorLayer(layer) && !layer.geojson;
}

/**
 * Whether the control's copy of a layer is small and simple enough for GeoLibre
 * to take over. Only GeoJSON-mode layers read into a DuckDB table qualify: a
 * tiled layer or a streamed GeoParquet has no whole collection to hand over.
 *
 * @param info - The control's snapshot of the layer.
 * @returns True when the layer may be adopted.
 */
export function isAdoptableVectorInfo(
  info: Pick<VectorLayerInfo, "renderMode" | "ingestMode" | "featureCount">,
): boolean {
  return (
    info.renderMode === "geojson" &&
    info.ingestMode !== "stream" &&
    (info.featureCount ?? 0) <= VECTOR_ADOPTION_MAX_FEATURES
  );
}

/** The slice of VectorControl that adoption needs (eases testing). */
export type VectorAdoptionControl = Pick<VectorSyncableControl, "getLayers" | "removeLayer"> & {
  getLayerGeoJSON: (id: string) => Promise<FeatureCollection | null>;
};

// Metadata that only describes the control's rendering. Dropped on adoption so
// no consumer mistakes the adopted record for a control-drawn layer.
const CONTROL_RENDER_METADATA_KEYS = [
  "controlOwnsPaint",
  "customLayerType",
  "embeddedGeoJSON",
  "externalNativeLayer",
  "nativeLayerIds",
  "panelCollapsed",
  "sourceIds",
] as const;

/**
 * Builds the patch that turns a control-drawn record into an adopted one: the
 * features move into `geojson`, the control's render metadata goes, and the
 * load state (URL, file path, `vectorState`) stays so the layer can be replayed
 * from a saved project. The name, style, visibility, joins and every other
 * user edit are untouched because they are not in the patch.
 *
 * @param layer - The current store layer (control-drawn, or adopted and being
 *   replayed).
 * @param info - The control's snapshot of the layer.
 * @param geojson - The features read out of the control.
 * @returns The store patch for {@link GeoLibreLayer}.
 */
export function adoptedVectorLayerPatch(
  layer: GeoLibreLayer,
  info: VectorLayerInfo,
  geojson: FeatureCollection,
): Partial<GeoLibreLayer> {
  const metadata: Record<string, unknown> = { ...layer.metadata };
  for (const key of CONTROL_RENDER_METADATA_KEYS) delete metadata[key];
  metadata.sourceKind = ADOPTED_VECTOR_SOURCE_KIND;
  metadata.featureCount = geojson.features.length;
  metadata.vectorState = serializableVectorState(info);
  return {
    type: "geojson",
    source: { ...layer.source, type: "geojson" },
    geojson,
    metadata,
  };
}

// Ids with an adoption in flight, so overlapping triggers (a layer event and an
// addData completion) cannot read the same layer out of the control twice.
const adoptingLayerIds = new Set<string>();
// Layers whose features were read and turned out not adoptable (KML icons, or
// more features than the snapshot claimed), keyed to the source revision read.
// Every style edit fires a layer event, and re-reading a large layer on each
// one would be pure waste; a new source revision (a reload, a render-mode
// switch) gets a fresh look.
const declinedAdoptions = new Map<string, string>();

/**
 * Hands every eligible control layer over to GeoLibre: reads its features into
 * the store record, marks it adopted, and removes the control's copy (its map
 * source and its DuckDB table) in the same step, so the data is held once in
 * the store and once by MapLibre, the same as a drag-and-drop layer.
 *
 * A layer stays with the control when it is tiled, streamed, over
 * {@link VECTOR_ADOPTION_MAX_FEATURES}, carries KML icons, or its data cannot
 * be read back. The swap is no undo step of its own, since it changes who draws
 * the layer rather than the layer itself, and undoing an earlier edit does not
 * take it back. It leaves the dirty flag alone, since a restore adopts too.
 *
 * @param control - The vector control holding the layers.
 * @param options - `skip` excludes ids whose load is still in flight, so a
 *   container import can group its tables before they leave the control.
 * @returns The ids that were adopted.
 */
export async function adoptVectorControlLayers(
  control: VectorAdoptionControl,
  options: {
    skip?: (id: string) => boolean;
    canAdopt?: (layer: GeoLibreLayer) => boolean;
  } = {},
): Promise<string[]> {
  const candidates = control
    .getLayers()
    .filter(
      (info) =>
        isAdoptableVectorInfo(info) &&
        !adoptingLayerIds.has(info.id) &&
        declinedAdoptions.get(info.id) !== info.sourceId &&
        !options.skip?.(info.id),
    );
  const adopted: string[] = [];
  await Promise.all(
    candidates.map(async (info) => {
      if (!findAdoptionTarget(info.id)) return;
      adoptingLayerIds.add(info.id);
      try {
        const geojson = await control.getLayerGeoJSON(info.id);
        if (!isAdoptableCollection(geojson)) {
          declinedAdoptions.set(info.id, info.sourceId);
          return;
        }
        // The await can span a reload, a render-mode switch or a removal. Only
        // swap in data read from the source the control still shows.
        const current = control.getLayers().find((candidate) => candidate.id === info.id);
        if (!current || current.sourceId !== info.sourceId || !isAdoptableVectorInfo(current)) {
          return;
        }
        const layer = findAdoptionTarget(info.id);
        if (!layer) return;
        // Always evaluate the caller's guard before checking local edits so any
        // one-shot replay guard is consumed even when local edits short-circuit.
        const adoptionAllowed = options.canAdopt?.(layer) !== false;
        if (hasAdoptionBlockingEdits(layer) || !adoptionAllowed) {
          if (isAdoptedVectorLayer(layer)) {
            runWithVectorStoreSyncSuspended(() => {
              control.removeLayer(info.id);
            });
          }
          return;
        }
        runQuietly(() => {
          runWithVectorStoreSyncSuspended(() => {
            // Drop the control's copy first: if its cleanup throws, the record
            // stays control-drawn instead of being marked adopted beside a
            // control copy that no sync would ever remove.
            control.removeLayer(info.id);
            useAppStore
              .getState()
              .updateLayer(info.id, adoptedVectorLayerPatch(layer, current, geojson));
          });
        });
        controlRenderState.delete(info.id);
        declinedAdoptions.delete(info.id);
        adopted.push(info.id);
      } catch (error) {
        console.error(`[GeoLibre] Could not adopt vector layer "${info.name}"`, error);
      } finally {
        adoptingLayerIds.delete(info.id);
      }
    }),
  );
  return adopted;
}

/**
 * True when an adopted vector layer currently has local or in-progress edits
 * that a replayed adoption must not overwrite.
 */
function hasAdoptionBlockingEdits(layer: GeoLibreLayer): boolean {
  if (!isAdoptedVectorLayer(layer)) return false;
  return (
    layer.metadata.geometryEdited === true ||
    getGeometryEditTargetLayerId() === layer.id ||
    Boolean(useAppStore.getState().ui.attributeTableDrafts[layer.id])
  );
}

/**
 * The store record adoption may write to: the control's own record, or an
 * adopted record the control is replaying.
 *
 * @param id - The layer id.
 * @returns The store layer, or undefined when there is nothing to adopt into.
 */
function findAdoptionTarget(id: string): GeoLibreLayer | undefined {
  const layer = useAppStore.getState().layers.find((candidate) => candidate.id === id);
  if (!layer) return undefined;
  return isVectorControlStoreLayer(layer) || isAdoptedVectorLayer(layer) ? layer : undefined;
}

/**
 * Whether features read out of the control can be adopted: a FeatureCollection
 * within the size limit and without control-drawn KML icons.
 *
 * @param value - The control's getLayerGeoJSON result.
 * @returns True when the collection can live in the store.
 */
function isAdoptableCollection(value: FeatureCollection | null): value is FeatureCollection {
  if (!value || value.type !== "FeatureCollection" || !Array.isArray(value.features)) {
    return false;
  }
  if (value.features.length > VECTOR_ADOPTION_MAX_FEATURES) return false;
  return !value.features.some((feature) => feature?.properties?.[KML_ICON_PROPERTY] != null);
}

/**
 * Builds the store layer mirroring a control vector layer snapshot.
 *
 * The control creates native MapLibre sources/layers and styles them
 * itself, so the store layer registers as an external custom layer:
 * layer-sync manages ordering only (through nativeLayerIds), and
 * wireVectorStoreSync applies panel visibility/opacity back through the
 * control API.
 *
 * @param info - Public layer snapshot from VectorControl.getLayers().
 * @param panelCollapsed - Whether the Add Vector Layer panel is collapsed.
 * @returns The corresponding GeoLibre store layer.
 */
export function createVectorStoreLayer(
  info: VectorLayerInfo,
  panelCollapsed = true,
): GeoLibreLayer {
  const url = info.source.kind === "url" ? info.source.url : undefined;
  // A desktop host echoes the absolute path a local file was read from, so the
  // layer can be re-read from disk on reopen; the browser only knows the file
  // name. Prefer the path, so it (not the bare name) is what gets persisted.
  const localFilePath = info.source.kind === "file" ? info.source.path : undefined;
  const sourcePath =
    url ?? localFilePath ?? (info.source.kind === "file" ? info.source.fileName : undefined);
  return {
    id: info.id,
    name: info.name,
    type: info.renderMode === "tiles" ? "vector-tiles" : "geojson",
    source: {
      type: info.renderMode === "tiles" ? "vector" : "geojson",
      ...(url ? { url } : {}),
    },
    visible: info.visible,
    opacity: info.opacity,
    // Seed the panel style from the control's own style so the Style panel
    // reflects what is actually rendered, and so an edit to one field does
    // not reset the others back to GeoLibre defaults.
    style: { ...DEFAULT_LAYER_STYLE, ...vectorStyleToLayerStyle(info) },
    metadata: {
      customLayerType: vectorCustomLayerType(info.geometryType),
      externalNativeLayer: true,
      // The control owns its layers' paint: GeoLibre pushes style edits through
      // control.setLayerStyle (see wireVectorStoreSync), so the core sync must
      // not also re-apply paint — that would clobber control-only renderers like
      // the cluster bubble's stepped radius.
      controlOwnsPaint: true,
      // Feature inspection goes through GeoLibre's Identify tool and the Style
      // panel's Popup design, not the control's own attribute popup — that one
      // is off by default (`enablePicker: false` in maplibre-vector.ts) so the
      // two do not both answer a click. Identify queries `nativeLayerIds`
      // below, which the control does create, so it works here unchanged.
      identifiable: true,
      // The control creates real MapLibre style layers (fill/outline/
      // line/circle per geometry), so ordering moves reach them directly.
      nativeLayerIds: [...info.layerIds],
      panelCollapsed,
      sourceIds: [info.sourceId],
      sourceKind: VECTOR_SOURCE_KIND,
      // The load and visualization state is persisted so
      // restoreVectorLayers can replay URL-backed layers when a saved
      // project is reopened.
      vectorSource: info.source.kind,
      // Marks a local file the host gave an absolute path for (desktop), so
      // restoreVectorLayers re-reads it from `sourcePath` rather than dropping
      // it. A browser-picked file has no path and so no flag.
      ...(localFilePath ? { localFileReloadable: true } : {}),
      vectorState: serializableVectorState(info),
      ...(info.geometryType !== "unknown" ? { geometryType: info.geometryType } : {}),
      ...(typeof info.featureCount === "number" ? { featureCount: info.featureCount } : {}),
      // Attribute field names, so the Style panel can populate the label field
      // (and other attribute-driven) dropdowns for a control-managed layer,
      // which has no layer.geojson to read property keys from.
      ...(info.fields && info.fields.length > 0 ? { fields: [...info.fields] } : {}),
      ...(info.bbox ? { bounds: [...info.bbox] } : {}),
    },
    ...(sourcePath ? { sourcePath } : {}),
  };
}

// Metadata that follows from the data the control holds. It changes when a layer
// is reloaded, while an edit in the control's panel always changes something
// else as well. `embeddedGeoJSON` goes once a restore has replayed it.
const CONTROL_DATA_METADATA_KEYS = [
  "bounds",
  "customLayerType",
  "embeddedGeoJSON",
  "featureCount",
  "fields",
  "geometryType",
  "nativeLayerIds",
  "sourceIds",
] as const;

/** Copy of `metadata` that describes the data as `current` does. */
function withControlDataMetadata(
  metadata: Record<string, unknown>,
  current: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...metadata };
  for (const key of CONTROL_DATA_METADATA_KEYS) {
    if (key in current) next[key] = current[key];
    else delete next[key];
  }
  return next;
}

/** Whether two metadata records differ in more than what follows from the data. */
function differsBeyondControlData(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  return !recordsEqual(withControlDataMetadata(before, after), after);
}

/**
 * Makes the store layers describe the data the control holds again after an
 * undo or redo, which brings back the description from before a reload but not
 * the data. It runs while the sync is suspended too: it only reads from the
 * control, and a refresh that is given up ends without a sync.
 */
function keepControlDataMetadata(): void {
  const control = syncedControl;
  if (!control) return;
  const drawsFromStore = geometryReaders.has(control);
  const infos = new Map(control.getLayers().map((info) => [info.id, info]));
  for (const layer of useAppStore.getState().layers) {
    const info = infos.get(layer.id);
    if (!info || !isVectorControlStoreLayer(layer)) continue;
    // Such a layer draws the features that the step restored, and the restored
    // metadata describes them.
    if (drawsFromStore && hasLayerVectorData(layer)) continue;
    const metadata = withControlDataMetadata(layer.metadata, createVectorStoreLayer(info).metadata);
    if (recordsEqual(layer.metadata, metadata)) continue;
    runQuietly(() => useAppStore.getState().updateLayer(layer.id, { metadata }));
  }
}

/**
 * Diffs the control's layer list into the app store so the layer panel
 * lists control-managed vector layers. Adds new layers, drops store layers
 * whose vector layers are gone, and refreshes changed fields on existing
 * layers. The name is only seeded on creation so renames in the GeoLibre
 * layer panel survive later syncs.
 *
 * A change in what the control read from the data alone, as after a reload, is
 * no undo step: undoing it would not bring the old data back. On an engine that
 * draws the features from the store, it is one if it replaces a collection, also
 * an empty one, which the undo history counts as loaded.
 *
 * @param control - The vector control to mirror.
 * @param options - `preserveLayerIds` names store layers that must survive this
 *   diff even though the control does not have them. Restore passes the layers
 *   whose replay *failed*: their absence means a download or read error, not a
 *   removal, and pruning them would delete the user's layers from the project
 *   over a transient network fault (opengeos/GeoLibre discussion #1757). They
 *   stay in the project, and a refresh replays them (see
 *   replayVectorControlLayerById).
 */
export function syncVectorLayersToStore(
  control: VectorSyncableControl,
  options: { preserveLayerIds?: ReadonlySet<string> } = {},
): void {
  if (isVectorStoreSyncSuspended()) return;

  const preserveLayerIds = options.preserveLayerIds;
  const infos = control.getLayers();
  const infoIds = new Set(infos.map((info) => info.id));
  const panelCollapsed = vectorPanelCollapsedFromControl(control);

  // A removed vector can no longer echo a pushed render state. Clearing it also
  // prevents a future layer that reuses the id from inheriting stale state.
  for (const id of controlRenderState.keys()) {
    if (!infoIds.has(id)) controlRenderState.delete(id);
  }
  // Likewise a declined adoption: a later layer reusing the id (a restore
  // replaying a saved layer) must get a fresh look.
  for (const id of declinedAdoptions.keys()) {
    if (!infoIds.has(id)) declinedAdoptions.delete(id);
  }

  syncingLayersToStore = true;
  try {
    for (const storeLayer of useAppStore.getState().layers) {
      if (!isVectorControlStoreLayer(storeLayer)) continue;
      if (!infoIds.has(storeLayer.id) && !preserveLayerIds?.has(storeLayer.id)) {
        useAppStore.getState().removeLayer(storeLayer.id);
      }
    }

    for (const info of infos) {
      const layer = createVectorStoreLayer(info, panelCollapsed);
      const geometryReader = geometryReaders.get(control);
      if (geometryReader) {
        layer.geojson = geometryReader(info);
        // The globe draws the collection itself, so a tiled record takes the
        // GeoJSON path: the drape never creates the control's DuckDB source.
        if (layer.geojson) {
          layer.type = "geojson";
          layer.source = { ...layer.source, type: "geojson" };
        }
      }
      const existing = useAppStore.getState().layers.find((current) => current.id === layer.id);

      if (!existing) {
        useAppStore.getState().addLayer(layer);
        continue;
      }

      // The control is replaying an adopted layer (project restore, refresh).
      // Leave the record to adoptVectorControlLayers, which refills it; turning
      // it back into a control record in between would only flicker. A replay
      // that is no longer adoptable (the source grew past the limit) falls
      // through and becomes a control-drawn layer again.
      const adoptedReplay = isAdoptedVectorLayer(existing);
      if (adoptedReplay && isAdoptableVectorInfo(info)) continue;

      // A group fold pushed through the control API is reported back in the
      // next full control snapshot. Keep the child's own values for such echoes
      // so showing or unfading the group restores them. A different value came
      // from the control's UI and remains a real layer edit.
      const known = controlRenderState.get(layer.id);
      const visibleIsEcho = known?.visible !== undefined && layer.visible === known.visible;
      const opacityIsEcho =
        known?.opacity !== undefined && numbersEqual(layer.opacity, known.opacity);
      const visible = visibleIsEcho ? existing.visible : layer.visible;
      const opacity = opacityIsEcho ? existing.opacity : layer.opacity;
      const sourceUrl = typeof layer.source.url === "string" ? layer.source.url : undefined;
      const stacAssetAccess = sourceUrl ? stacAssetAccessFromLayer(existing, sourceUrl) : null;
      let metadata = stacAssetAccess
        ? { ...layer.metadata, [STAC_ASSET_ACCESS_METADATA_KEY]: stacAssetAccess }
        : layer.metadata;
      const style = geometryReader
        ? { ...existing.style, ...vectorStyleToLayerStyle(info) }
        : existing.style;
      const source = stacAssetAccess
        ? { ...layer.source, url: stacAssetAccess.href }
        : layer.source;
      const sourcePath = stacAssetAccess ? stacAssetAccess.href : layer.sourcePath;
      // Render-mode changes keep the same data, but a replacement URL, file,
      // or source kind must not inherit the previous source's edited snapshot.
      const sourceChanged =
        existing.source.url !== source.url ||
        existing.sourcePath !== sourcePath ||
        existing.metadata.vectorSource !== metadata.vectorSource;
      if (!sourceChanged && existing.metadata.geometryEdited === true) {
        metadata = { ...metadata, geometryEdited: true };
      }
      if (!sourceChanged && existing.metadata.crsTransform !== undefined) {
        metadata = { ...metadata, crsTransform: existing.metadata.crsTransform };
      }

      const geojsonChanged = geometryReader !== undefined && existing.geojson !== layer.geojson;
      // The globe turns a tiled record into a GeoJSON one once its features have
      // arrived, so the type alone is no edit. A render mode picked in the panel
      // also changes `metadata.vectorState`.
      const typeChanged =
        existing.type !== layer.type || existing.source.type !== layer.source.type;
      const isEdit =
        adoptedReplay ||
        (geojsonChanged && hasLayerVectorData(existing)) ||
        (geometryReader !== undefined && !recordsEqual({ ...existing.style }, { ...style })) ||
        existing.visible !== visible ||
        existing.opacity !== opacity ||
        existing.sourcePath !== sourcePath ||
        // Leaves the source type out: `typeChanged` writes that without a step.
        !recordsEqual({ ...existing.source, type: source.type }, source) ||
        differsBeyondControlData(existing.metadata, metadata);
      if (isEdit || typeChanged || geojsonChanged || !recordsEqual(existing.metadata, metadata)) {
        const write = () =>
          useAppStore.getState().updateLayer(layer.id, {
            // Replace control-derived metadata wholesale so stale keys (bounds,
            // featureCount, and loaded embeddedGeoJSON) cannot survive a layer
            // being swapped out under the same id. Preserve the host-owned geometry
            // edit flag and STAC access record so edits survive synchronization
            // and protected URLs can be re-signed.
            // The web Save flow re-materializes embeddedGeoJSON fresh from the
            // control (getLayerGeoJSON), so it intentionally is not preserved.
            metadata,
            ...(geometryReader ? { style } : {}),
            // An adopted layer handed back to the control drops its store copy:
            // the control's own data is what renders from here on.
            ...(geometryReader
              ? { geojson: layer.geojson }
              : sourceChanged || adoptedReplay
                ? { geojson: undefined }
                : {}),
            opacity,
            source,
            sourcePath,
            // A render-mode switch in the panel flips geojson <-> vector-tiles.
            type: layer.type,
            visible,
          });
        if (isEdit) {
          // Features that arrive along with an edit are no part of it: undoing
          // the edit must not empty the layer.
          if (geojsonChanged && !adoptedReplay && !sourceChanged && !hasLayerVectorData(existing)) {
            runQuietly(() =>
              useAppStore.getState().updateLayer(layer.id, {
                geojson: layer.geojson,
                metadata: withControlDataMetadata(existing.metadata, metadata),
                source: { ...existing.source, type: source.type },
                type: layer.type,
              }),
            );
          }
          write();
        } else runQuietly(write);
      }

      // The control uses one value for both its layer UI and map paint. After a
      // genuine control-side edit updates the child's own value, immediately
      // fold the current group chain back over it so a faded or hidden parent
      // continues to affect the rendered layer.
      if (!visibleIsEcho || !opacityIsEcho) {
        const state = useAppStore.getState();
        const effective = applyGroupEffects(state.layers, state.layerGroups).find(
          (current) => current.id === layer.id,
        );
        if (effective) {
          runWithVectorStoreSyncSuspended(() => {
            if (!visibleIsEcho) {
              if (effective.visible !== layer.visible) {
                control.setLayerVisibility(layer.id, effective.visible);
                rememberControlVectorRenderState(layer.id, { visible: effective.visible });
              } else {
                forgetControlVectorRenderState(layer.id, { visible: true });
              }
            }
            if (!opacityIsEcho) {
              if (!numbersEqual(effective.opacity, layer.opacity)) {
                control.setLayerOpacity(layer.id, effective.opacity);
                rememberControlVectorRenderState(layer.id, { opacity: effective.opacity });
              } else {
                forgetControlVectorRenderState(layer.id, { opacity: true });
              }
            }
          });
        }
      }
    }
  } finally {
    syncingLayersToStore = false;
  }
}

/**
 * Watches the store for panel-side changes to control-managed vector
 * layers. Removing a layer in the panel drops the control's layer, and
 * visibility and opacity edits are applied through the control API because
 * the control-owned native layers skip the generic paint sync in
 * layer-sync.
 *
 * Subscribes once; later calls point the sync at the latest control
 * instance.
 *
 * @param control - The vector control to receive store changes.
 */
export function wireVectorStoreSync(control: VectorSyncableControl): void {
  syncedControl = control;
  historyUnsubscribe ??= subscribeHistoryStep(keepControlDataMetadata);
  storeUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    const activeControl = syncedControl;
    if (
      !activeControl ||
      syncingLayersToStore ||
      isVectorStoreSyncSuspended() ||
      (state.layers === previous.layers && state.layerGroups === previous.layerGroups)
    ) {
      return;
    }

    // The subscriber fires on every layers change; skip the per-layer scan
    // when the previous snapshot held no control-managed layers at all.
    if (!previous.layers.some(isVectorControlStoreLayer)) return;

    // Diff effective render values so edits to a parent or nested group reach
    // vector layers whose paint is owned by the external control.
    const currentById = new Map(
      applyGroupEffects(state.layers, state.layerGroups).map((layer) => [layer.id, layer]),
    );
    const previousLayers = applyGroupEffects(previous.layers, previous.layerGroups);
    runWithVectorStoreSyncSuspended(() => {
      for (const layer of previousLayers) {
        if (!isVectorControlStoreLayer(layer)) continue;

        const current = currentById.get(layer.id);
        if (!current) {
          activeControl.removeLayer(layer.id);
          controlRenderState.delete(layer.id);
          continue;
        }

        if (current.visible !== layer.visible) {
          activeControl.setLayerVisibility(layer.id, current.visible);
          rememberControlVectorRenderState(layer.id, { visible: current.visible });
        }
        if (current.opacity !== layer.opacity) {
          activeControl.setLayerOpacity(layer.id, current.opacity);
          rememberControlVectorRenderState(layer.id, { opacity: current.opacity });
        }
        const nextStyle = layerStyleToVectorStyle(current.style);
        if (!vectorStylesEqual(layerStyleToVectorStyle(layer.style), nextStyle)) {
          activeControl.setLayerStyle(layer.id, nextStyle);
          // A pointMode change makes the control rebuild its map layers, so the
          // new layer ids replace the old ones. Refresh nativeLayerIds/sourceIds
          // from the control so the core sync orders/toggles the new layers.
          const updated = activeControl.getLayers().find((info) => info.id === layer.id);
          const metadataPatch: Record<string, unknown> = {
            ...current.metadata,
          };
          if (updated) {
            metadataPatch.nativeLayerIds = [...updated.layerIds];
            metadataPatch.sourceIds = [updated.sourceId];
          }
          // Keep the persisted control-seed style in sync so a saved project
          // restores the user-edited colors: restoreVectorLayers seeds the
          // control's addData from metadata.vectorState.style. (The control's
          // layerupdated event would normally refresh this via
          // syncVectorLayersToStore, but the suspension around this push
          // suppresses it.)
          const vectorState = current.metadata.vectorState;
          if (vectorState && typeof vectorState === "object" && !Array.isArray(vectorState)) {
            metadataPatch.vectorState = {
              ...(vectorState as Record<string, unknown>),
              style: nextStyle,
            };
          }
          useAppStore.getState().updateLayer(layer.id, {
            metadata: metadataPatch,
          });
        }
      }
    });
  });
}

/**
 * Stops the store subscription and forgets the synced control. Used when
 * the control is removed from the map.
 */
export function unwireVectorStoreSync(): void {
  storeUnsubscribe?.();
  storeUnsubscribe = null;
  historyUnsubscribe?.();
  historyUnsubscribe = null;
  syncedControl = null;
  controlRenderState.clear();
  declinedAdoptions.clear();
}

/**
 * Removes every control-managed vector layer from the store, without
 * echoing the removals back at the control.
 *
 * Deliberately NOT called from the control's onRemove teardown: the control
 * is removed on map reinitialisation, where the store layers must survive
 * so restoreVectorLayers can replay them into the successor control.
 */
export function removeVectorStoreLayers(): void {
  syncingLayersToStore = true;
  try {
    for (const layer of useAppStore.getState().layers) {
      if (isVectorControlStoreLayer(layer)) {
        useAppStore.getState().removeLayer(layer.id);
      }
    }
  } finally {
    syncingLayersToStore = false;
  }
}

/**
 * Runs a callback with event-driven control->store syncing (and the
 * store->control subscriber) suspended. Used around control mutations whose
 * intermediate states must not be mirrored.
 *
 * @param callback - The mutation to run while suspended.
 * @returns The callback's return value.
 */
export function runWithVectorStoreSyncSuspended<T>(callback: () => T): T {
  suspendVectorStoreSync();
  try {
    return callback();
  } finally {
    resumeVectorStoreSync();
  }
}

/**
 * Suspends event-driven syncs until the matching resumeVectorStoreSync.
 * Unlike maplibre-gl-raster (whose addRaster registers the raster
 * synchronously), VectorControl.addData only adds a layer to its list
 * after the data has loaded, so project restore must hold the suspension
 * across that async window — a plain synchronous wrapper cannot.
 */
export function suspendVectorStoreSync(): void {
  storeSyncSuspended += 1;
}

/**
 * Lifts one suspension level. Clamped at zero so a resume that races a
 * teardown-triggered reset cannot underflow into permanently suppressed
 * syncs going unnoticed.
 */
export function resumeVectorStoreSync(): void {
  storeSyncSuspended = Math.max(0, storeSyncSuspended - 1);
}

/**
 * Whether sync suppression is currently active.
 *
 * @returns True while a suspension is held.
 */
export function isVectorStoreSyncSuspended(): boolean {
  return storeSyncSuspended > 0;
}

/**
 * Clears the suspension counter. Called on control teardown so a control
 * torn down mid-restore cannot leave its successor permanently suppressing
 * store sync events.
 */
export function resetVectorStoreSyncSuspension(): void {
  storeSyncSuspended = 0;
}

/**
 * Reads the persisted load/visualization state from a store layer's
 * metadata, keeping only well-formed fields so a hand-edited project file
 * cannot crash the control.
 *
 * @param layer - A store layer created by createVectorStoreLayer.
 * @returns The addData options to replay through VectorControl.addData.
 */
export function savedVectorState(
  layer: GeoLibreLayer,
): Pick<
  VectorLayerOptions,
  "format" | "ingestMode" | "picker" | "renderMode" | "sourceLayer" | "style"
> {
  const raw = layer.metadata.vectorState;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const candidate = raw as Record<string, unknown>;
  const state: ReturnType<typeof savedVectorState> = {};

  if (candidate.renderMode === "geojson" || candidate.renderMode === "tiles") {
    state.renderMode = candidate.renderMode;
  }
  if (candidate.ingestMode === "table" || candidate.ingestMode === "stream") {
    state.ingestMode = candidate.ingestMode;
  }
  if (typeof candidate.picker === "boolean") {
    state.picker = candidate.picker;
  }
  // Length caps match the color validator below: legitimate container
  // layer names and format identifiers are short, and a hand-edited
  // project file must not smuggle arbitrary blobs through these fields.
  if (
    typeof candidate.sourceLayer === "string" &&
    candidate.sourceLayer &&
    candidate.sourceLayer.length <= 200
  ) {
    state.sourceLayer = candidate.sourceLayer;
  }
  // Formats are open-ended (any extension the spatial extension's GDAL
  // build reads), so no allowlist here; the control falls back to its own
  // detection for unknown names.
  if (typeof candidate.format === "string" && candidate.format && candidate.format.length <= 50) {
    state.format = candidate.format;
  }
  const style = savedVectorStyle(candidate.style);
  if (style) state.style = style;

  return state;
}

function savedVectorStyle(raw: unknown): Partial<VectorLayerStyle> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const style: Partial<VectorLayerStyle> = {};

  // Length-capped rather than parsed: valid CSS color syntax is broad and
  // MapLibre rejects unparseable values itself, but a hand-edited project
  // file must not smuggle arbitrary multi-kilobyte strings into paint
  // properties.
  const color = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0 && value.length <= 100;
  const fraction = (value: unknown): value is number =>
    typeof value === "number" && value >= 0 && value <= 1;
  const positive = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0;

  if (color(candidate.fillColor)) style.fillColor = candidate.fillColor;
  if (fraction(candidate.fillOpacity)) style.fillOpacity = candidate.fillOpacity;
  if (color(candidate.lineColor)) style.lineColor = candidate.lineColor;
  if (positive(candidate.lineWidth)) style.lineWidth = candidate.lineWidth;
  if (color(candidate.circleColor)) style.circleColor = candidate.circleColor;
  if (positive(candidate.circleRadius)) {
    style.circleRadius = candidate.circleRadius;
  }
  if (fraction(candidate.circleOpacity)) {
    style.circleOpacity = candidate.circleOpacity;
  }

  // Restore the data-driven color expressions so a saved categorized/graduated/
  // expression style renders on reload: restoreVectorLayers seeds the control's
  // addData from this style, and the post-load sync does not re-push (the
  // recomputed expression matches the persisted one). Bounded like the color
  // strings above: an array passes only when its serialized form stays small,
  // so a hand-edited project file cannot smuggle a multi-kilobyte (or deeply
  // nested) blob into a paint property. Real categorized/graduated expressions
  // are far under this cap, and MapLibre validates the expression contents.
  const colorExpression = (value: unknown): value is PropertyValueSpecification<string> => {
    if (!Array.isArray(value) || value.length === 0) return false;
    try {
      return JSON.stringify(value).length <= MAX_COLOR_EXPRESSION_CHARS;
    } catch {
      // A circular or pathologically deep array makes JSON.stringify throw;
      // reject it so a hand-edited project file cannot break restore.
      return false;
    }
  };
  if (colorExpression(candidate.fillColorExpression)) {
    style.fillColorExpression = candidate.fillColorExpression;
  }
  if (colorExpression(candidate.lineColorExpression)) {
    style.lineColorExpression = candidate.lineColorExpression;
  }
  if (colorExpression(candidate.circleColorExpression)) {
    style.circleColorExpression = candidate.circleColorExpression;
  }

  // 3D extrusion. Restored so a saved extruded polygon layer renders as an
  // extrusion immediately on reopen (the control is seeded from this style),
  // before the store sync re-pushes. The height can be a flat number or a
  // MapLibre expression array, validated with the same bounded checks as the
  // color expressions so a hand-edited project file cannot smuggle a blob in.
  if (typeof candidate.extrusionEnabled === "boolean") {
    style.extrusionEnabled = candidate.extrusionEnabled;
  }
  if (color(candidate.extrusionColor)) {
    style.extrusionColor = candidate.extrusionColor;
  }
  if (colorExpression(candidate.extrusionColorExpression)) {
    style.extrusionColorExpression = candidate.extrusionColorExpression;
  }
  if (fraction(candidate.extrusionOpacity)) {
    style.extrusionOpacity = candidate.extrusionOpacity;
  }
  // Height and base are meters; MapLibre clamps a negative
  // fill-extrusion-height/base to 0, so reject negatives here (matching the
  // >= 0 dimension guards) rather than restoring a value that renders flat.
  if (
    typeof candidate.extrusionBase === "number" &&
    Number.isFinite(candidate.extrusionBase) &&
    candidate.extrusionBase >= 0
  ) {
    style.extrusionBase = candidate.extrusionBase;
  } else if (colorExpression(candidate.extrusionBase)) {
    // A data-driven base (floors stacked from a level field), bounded the
    // same way as the height expression below.
    style.extrusionBase = candidate.extrusionBase as VectorLayerStyle["extrusionBase"];
  }
  if (
    typeof candidate.extrusionHeight === "number" &&
    Number.isFinite(candidate.extrusionHeight) &&
    candidate.extrusionHeight >= 0
  ) {
    style.extrusionHeight = candidate.extrusionHeight;
  } else if (colorExpression(candidate.extrusionHeight)) {
    // colorExpression only enforces "a small, well-formed JSON array", which is
    // exactly the bound wanted for a height expression too; the name refers to
    // its first use, not a color-only constraint.
    style.extrusionHeight = candidate.extrusionHeight as VectorLayerStyle["extrusionHeight"];
  }

  // Attribute labels. The field name is length-capped like the color strings
  // (a real attribute name is short); the rest reuse the same color/number
  // guards so a hand-edited project file cannot smuggle blobs into the symbol
  // layer's paint/layout. Only the field-based label fields are persisted —
  // LabelStyle.expression/.minZoom/.maxZoom are not mapped to the control (see
  // layerStyleToVectorStyle), so persisting them here would have no effect.
  if (
    typeof candidate.labelField === "string" &&
    candidate.labelField &&
    candidate.labelField.length <= 200
  ) {
    style.labelField = candidate.labelField;
  }
  if (positive(candidate.labelSize)) style.labelSize = candidate.labelSize;
  if (color(candidate.labelColor)) style.labelColor = candidate.labelColor;
  if (color(candidate.labelHaloColor)) {
    style.labelHaloColor = candidate.labelHaloColor;
  }
  if (
    typeof candidate.labelHaloWidth === "number" &&
    Number.isFinite(candidate.labelHaloWidth) &&
    candidate.labelHaloWidth >= 0
  ) {
    style.labelHaloWidth = candidate.labelHaloWidth;
  }
  if (candidate.labelPlacement === "point" || candidate.labelPlacement === "line") {
    style.labelPlacement = candidate.labelPlacement;
  }
  if (typeof candidate.labelAllowOverlap === "boolean") {
    style.labelAllowOverlap = candidate.labelAllowOverlap;
  }
  if (typeof candidate.labelNumberFormat === "boolean") {
    style.labelNumberFormat = candidate.labelNumberFormat;
  }
  // Same 0-10 integer range the control and LabelStyle both clamp to, so a
  // hand-edited project cannot restore a fractional or out-of-range precision.
  if (
    typeof candidate.labelNumberDecimals === "number" &&
    Number.isInteger(candidate.labelNumberDecimals) &&
    candidate.labelNumberDecimals >= 0 &&
    candidate.labelNumberDecimals <= 10
  ) {
    style.labelNumberDecimals = candidate.labelNumberDecimals;
  }
  // Length-capped like the field name; the renderer validates the tag itself
  // and falls back when Intl rejects it or the map cannot draw its separators.
  if (typeof candidate.labelNumberLocale === "string" && candidate.labelNumberLocale.length <= 35) {
    style.labelNumberLocale = candidate.labelNumberLocale;
  }

  return Object.keys(style).length > 0 ? style : null;
}

/**
 * Maps GeoLibre's shared LayerStyle onto the control's per-geometry
 * VectorLayerStyle. GeoLibre exposes one fillColor/strokeColor/fillOpacity/
 * strokeWidth for every geometry, so the fill fields also drive point circles
 * and the stroke fields drive lines and polygon outlines; the control applies
 * only the fields relevant to each layer's actual geometry.
 *
 * The collapse is intentionally lossy: circleColor/circleOpacity always track
 * fillColor/fillOpacity. Single-geometry layers round-trip cleanly; a "mixed"
 * layer's point circles unify with its fill from the first panel edit onward,
 * since GeoLibre has no separate point-fill control.
 *
 * Categorized/graduated/expression style modes produce a data-driven MapLibre
 * color expression that a flat color cannot represent, so it is carried in the
 * control's optional *ColorExpression fields (the flat colors remain the
 * fallback). The expression fields are always set — to the expression in a
 * data-driven mode, or to undefined in `single` mode — so reverting to a single
 * color clears any previously pushed expression on the control.
 *
 * @param style - The GeoLibre layer style.
 * @returns The equivalent control style patch.
 */
function layerStyleToVectorStyle(style: LayerStyle): VectorLayerStyle {
  return {
    fillColor: style.fillColor,
    fillOpacity: style.fillOpacity,
    lineColor: style.strokeColor,
    lineWidth: style.strokeWidth,
    // circleColor/circleOpacity intentionally track fillColor/fillOpacity (see
    // the doc comment): one fill edit drives both polygon fills and point
    // circles on mixed layers. Pure polygon/line layers ignore these fields;
    // pure point layers ignore fillColor/fillOpacity instead.
    circleColor: style.fillColor,
    circleOpacity: style.fillOpacity,
    circleRadius: style.circleRadius,
    fillColorExpression: colorExpressionField(vectorFillColorValue(style)),
    lineColorExpression: colorExpressionField(vectorLineColorValue(style)),
    circleColorExpression: colorExpressionField(vectorCircleColorValue(style)),
    // 3D extrusion. The control renders a fill-extrusion layer for polygons
    // when extrusionEnabled; height and color reuse GeoLibre's shared resolvers
    // so a control-managed layer extrudes identically to the core fill-extrusion
    // path. extrusionColorExpression carries the data-driven color (the flat
    // extrusionColor is the fallback), matching the fill color contract above.
    extrusionEnabled: style.extrusionEnabled,
    extrusionColor: style.extrusionColor,
    extrusionColorExpression: colorExpressionField(extrusionColorValue(style)),
    extrusionOpacity: style.extrusionOpacity,
    extrusionHeight: extrusionHeightValue(style) as VectorLayerStyle["extrusionHeight"],
    extrusionBase: extrusionBaseValue(style) as VectorLayerStyle["extrusionBase"],
    // Point renderer: GeoLibre's "single" maps to the control's "circle".
    pointMode:
      (style.pointRenderer ?? "single") === "single"
        ? "circle"
        : (style.pointRenderer as "heatmap" | "cluster"),
    heatmapRadius: style.heatmapRadius,
    heatmapIntensity: style.heatmapIntensity,
    clusterRadius: style.clusterRadius,
    clusterMaxZoom: style.clusterMaxZoom,
    // Attribute labels: GeoLibre's LabelStyle maps onto the control's flat
    // label fields. The control renders the field's value as a symbol layer;
    // an empty labelField clears it.
    //
    // Only field-based labeling is wired here. LabelStyle.expression,
    // .minZoom, and .maxZoom have no maplibre-gl-vector equivalent, so
    // they are intentionally left out of this mapping, out of vectorStylesEqual,
    // and out of savedVectorStyle. The shared Style panel still shows those
    // controls, but for a control-managed layer they are no-ops; adding them
    // here later means also wiring the equality check, persistence, and the
    // upstream control option.
    labelField: style.labels.enabled && style.labels.field.trim() !== "" ? style.labels.field : "",
    labelSize: style.labels.size,
    labelColor: style.labels.color,
    labelHaloColor: style.labels.haloColor,
    labelHaloWidth: style.labels.haloWidth,
    labelPlacement: style.labels.placement,
    labelAllowOverlap: style.labels.allowOverlap,
    labelNumberFormat: style.labels.numberFormatEnabled,
    labelNumberDecimals: style.labels.numberDecimals,
    // Resolve the "match app language" sentinel here rather than pushing the
    // empty string: the control would hand "" to Intl as the runtime default,
    // which is the browser's locale, not GeoLibre's UI language. layer-sync
    // resolves it the same way for its own layers, so both paths agree.
    labelNumberLocale: resolveLabelNumberLocale(style.labels.numberLocale, documentLocale()) ?? "",
  };
}

/**
 * Narrows a computed vector color to the control's expression field: the
 * expression when the style mode is data-driven, or undefined when it resolves
 * to a flat color (so the control falls back to fillColor/lineColor/circleColor).
 *
 * @param value - A color value from the @geolibre/core color builders.
 * @returns The expression, or undefined for a flat color.
 */
function colorExpressionField(
  value: VectorColorValue,
): PropertyValueSpecification<string> | undefined {
  return isVectorColorExpression(value) ? (value as PropertyValueSpecification<string>) : undefined;
}

/**
 * Seeds a GeoLibre LayerStyle from the control's VectorLayerStyle so the Style
 * panel reflects what the control actually rendered. Collapses the control's
 * per-geometry colors onto GeoLibre's shared fields, choosing the fill source
 * by geometry (point circles use the circle fill; everything else the polygon
 * fill).
 *
 * @param info - The control layer snapshot.
 * @returns A partial GeoLibre style to overlay on the defaults.
 */
function vectorStyleToLayerStyle(info: VectorLayerInfo): Partial<LayerStyle> {
  const style = info.style;
  // Only emit fields the control actually provided; otherwise a missing value
  // would spread an explicit `undefined` over DEFAULT_LAYER_STYLE at the seed
  // site and clobber a valid default.
  const seed: Partial<LayerStyle> = {};
  if (style.lineColor !== undefined) seed.strokeColor = style.lineColor;
  if (style.lineWidth !== undefined) seed.strokeWidth = style.lineWidth;
  if (style.circleRadius !== undefined) seed.circleRadius = style.circleRadius;

  const [fillColor, fillOpacity] =
    info.geometryType === "point"
      ? [style.circleColor, style.circleOpacity]
      : [style.fillColor, style.fillOpacity];
  if (fillColor !== undefined) seed.fillColor = fillColor;
  if (fillOpacity !== undefined) seed.fillOpacity = fillOpacity;

  // Reflect the control's point render mode in the panel ("circle" -> "single").
  if (style.pointMode !== undefined) {
    seed.pointRenderer = style.pointMode === "circle" ? "single" : style.pointMode;
  }
  if (typeof style.heatmapRadius === "number") seed.heatmapRadius = style.heatmapRadius;
  if (typeof style.heatmapIntensity === "number") {
    seed.heatmapIntensity = style.heatmapIntensity;
  }
  if (typeof style.clusterRadius === "number") seed.clusterRadius = style.clusterRadius;
  if (typeof style.clusterMaxZoom === "number") {
    seed.clusterMaxZoom = style.clusterMaxZoom;
  }

  // Reflect the control's attribute labels in the panel, so a restored project
  // (whose label state was seeded into the control via savedVectorState) shows
  // the Show-labels controls populated rather than reset to the defaults.
  if (typeof style.labelField === "string" && style.labelField.trim() !== "") {
    const defaults = DEFAULT_LAYER_STYLE.labels;
    seed.labels = {
      ...defaults,
      enabled: true,
      field: style.labelField,
      // Guard with > 0 to match savedVectorStyle's positive() check, so a
      // (never expected) labelSize of 0 from the control does not round-trip
      // to an invisible-then-reset size.
      size:
        typeof style.labelSize === "number" && style.labelSize > 0
          ? style.labelSize
          : defaults.size,
      color: style.labelColor ?? defaults.color,
      haloColor: style.labelHaloColor ?? defaults.haloColor,
      haloWidth:
        typeof style.labelHaloWidth === "number" ? style.labelHaloWidth : defaults.haloWidth,
      placement: style.labelPlacement === "line" ? "line" : "point",
      allowOverlap: style.labelAllowOverlap ?? defaults.allowOverlap,
      numberFormatEnabled: style.labelNumberFormat ?? defaults.numberFormatEnabled,
      // Range-checked like labelSize above: the control's snapshot is untrusted
      // input here (it can come from a hand-edited project), and a fractional,
      // negative or huge precision would otherwise reach LabelStyle.
      numberDecimals:
        typeof style.labelNumberDecimals === "number" &&
        Number.isInteger(style.labelNumberDecimals) &&
        style.labelNumberDecimals >= 0 &&
        style.labelNumberDecimals <= 10
          ? style.labelNumberDecimals
          : defaults.numberDecimals,
      numberLocale: style.labelNumberLocale ?? defaults.numberLocale,
    };
  }

  return seed;
}

/**
 * Shallow equality over the control style fields, so a no-op style change in
 * the store does not push a redundant setLayerStyle at the control.
 *
 * @param left - First control style.
 * @param right - Second control style.
 * @returns True when every field matches.
 */
function vectorStylesEqual(left: VectorLayerStyle, right: VectorLayerStyle): boolean {
  return (
    left.fillColor === right.fillColor &&
    left.fillOpacity === right.fillOpacity &&
    left.lineColor === right.lineColor &&
    left.lineWidth === right.lineWidth &&
    left.circleColor === right.circleColor &&
    left.circleOpacity === right.circleOpacity &&
    left.circleRadius === right.circleRadius &&
    // Color expressions are arrays (or undefined), so compare them deeply: a
    // categorized/graduated stop change reuses the same flat colors but yields
    // a different expression, which must still register as a style change.
    valuesEqual(left.fillColorExpression, right.fillColorExpression) &&
    valuesEqual(left.lineColorExpression, right.lineColorExpression) &&
    valuesEqual(left.circleColorExpression, right.circleColorExpression) &&
    // Extrusion: a toggle, an opacity/base change, or a height/color change
    // (the height is an array expression, so compare it deeply) must register
    // so it is pushed to the control, which rebuilds or repaints accordingly.
    left.extrusionEnabled === right.extrusionEnabled &&
    left.extrusionColor === right.extrusionColor &&
    left.extrusionOpacity === right.extrusionOpacity &&
    valuesEqual(left.extrusionBase, right.extrusionBase) &&
    valuesEqual(left.extrusionHeight, right.extrusionHeight) &&
    valuesEqual(left.extrusionColorExpression, right.extrusionColorExpression) &&
    // Point renderer fields: a pointMode/heatmap/cluster change must register so
    // it is pushed to the control (which rebuilds the layers structurally).
    left.pointMode === right.pointMode &&
    left.heatmapRadius === right.heatmapRadius &&
    left.heatmapIntensity === right.heatmapIntensity &&
    left.clusterRadius === right.clusterRadius &&
    left.clusterMaxZoom === right.clusterMaxZoom &&
    // Label fields: a Show-labels toggle or any label restyle must register as
    // a change so it is pushed to the control (which adds/updates/removes the
    // symbol layer).
    left.labelField === right.labelField &&
    left.labelSize === right.labelSize &&
    left.labelColor === right.labelColor &&
    left.labelHaloColor === right.labelHaloColor &&
    left.labelHaloWidth === right.labelHaloWidth &&
    left.labelPlacement === right.labelPlacement &&
    left.labelAllowOverlap === right.labelAllowOverlap &&
    left.labelNumberFormat === right.labelNumberFormat &&
    left.labelNumberDecimals === right.labelNumberDecimals &&
    left.labelNumberLocale === right.labelNumberLocale
  );
}

function vectorCustomLayerType(geometryType: VectorLayerInfo["geometryType"]): string {
  switch (geometryType) {
    case "point":
      return "circle";
    case "line":
      return "line";
    case "polygon":
      return "fill";
    default:
      return "custom";
  }
}

function vectorPanelCollapsedFromControl(control: VectorSyncableControl): boolean {
  try {
    const collapsed = control.getState?.().collapsed;
    return typeof collapsed === "boolean" ? collapsed : true;
  } catch (error) {
    // getState is optional, so only a throwing implementation lands here;
    // surface it instead of letting it look like the method being absent.
    console.warn("[GeoLibre] vectorPanelCollapsedFromControl: getState threw", error);
    return true;
  }
}

// Key-order-insensitive deep equality for source/metadata records, matching
// the helper of the same name in raster-layer-sync.ts. JSON.stringify would
// report a difference for semantically equal objects whose keys were built
// in a different order, forcing a spurious updateLayer on every event.
function recordsEqual(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!valuesEqual(left[key], right[key])) return false;
  }
  return true;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((value, index) => valuesEqual(value, right[index]));
  }

  if (isRecord(left) || isRecord(right)) {
    return isRecord(left) && isRecord(right) && recordsEqual(left, right);
  }

  return Object.is(left, right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Compare render opacities while tolerating floating-point group multiplication.
 *
 * @param left - The first opacity.
 * @param right - The second opacity.
 * @returns True when the values differ only by floating-point noise.
 */
function numbersEqual(left: number, right: number): boolean {
  return Math.abs(left - right) < 1e-9;
}

function serializableVectorState(info: VectorLayerInfo): Record<string, unknown> {
  // visible and opacity live on the top-level layer fields (the panel edits
  // them there); persisting copies here would leave two competing values in
  // a saved project file, so they are omitted.
  return {
    format: info.format,
    ingestMode: info.ingestMode,
    picker: info.picker,
    renderMode: info.renderMode,
    style: { ...info.style },
    ...(info.sourceLayer ? { sourceLayer: info.sourceLayer } : {}),
  };
}
