import { rasterMosaicOf } from "./raster-mosaic-manifest";
import {
  EMBEDDED_RASTER_KEY,
  embeddedRasterSize,
  isTiff,
  MAX_EMBEDDED_RASTER_BYTES,
} from "./raster-project-data";
import {
  applyGroupEffects,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  isPlaceholderBandName,
  styleValue,
  unsignedSourceUrl,
  useAppStore,
} from "@geolibre/core";
import type { RasterLayerInfo, RasterLayerState, RenderEngine } from "maplibre-gl-raster";
import { stacAssetAccessFromLayer, STAC_ASSET_ACCESS_METADATA_KEY } from "./stac-signing";
export {
  detachProjectRasters,
  EMBEDDED_RASTER_KEY,
  embeddedRasterSize,
  encodedRasterLength,
  encodeProjectRaster,
  limitEmbeddedProjectRasters,
  type ProjectRasterAttachment,
  withoutEmbeddedProjectRaster,
} from "./raster-project-data";

export const RASTER_SOURCE_KIND = "maplibre-gl-raster";

// Absolute filesystem paths of File-backed rasters, by raster id. The control
// only ever sees a browser `File` -- the desktop host reads the bytes off disk
// and wraps them -- so the path that would let a saved project reload the
// raster is not recoverable from `RasterLayerInfo`. Hosts that opened the file
// by path record it here, and it is mirrored onto the store layer as
// `metadata.localFilePath` so it survives into the project file (issue #1463).
const localRasterPaths = new Map<string, string>();
// Extra GeoLibre-owned metadata (e.g. viewshed provenance and processing-output
// flags) supplied by callers before `control.addRaster` writes the new layer
// into the store, so the first store snapshot already carries it atomically
// without a follow-up `withoutHistory` patch (GeoLibre#4236).
const initialRasterMetadata = new Map<string, Record<string, unknown>>();

// Store layer IDs of unauthorized local rasters intentionally deferred until
// the user grants folder access via the desktop re-authorization prompt. Both
// event-driven and final control-to-store sync preserve these records instead
// of pruning them because they are not yet mounted in the raster control.
const deferredRasterLayerIds = new Set<string>();
let deferredRasterProjectGeneration: number | null = null;
// Token-owned sets of store layer IDs whose full-restore resolution/mounting is
// currently in flight. Each restore owns its own unique Symbol token so a stale
// restore's release can never decrement or clear protection held by a newer
// restore for the same layer ID.
const pendingRestoreTokens = new Map<symbol, Set<string>>();

function syncDeferredRasterGeneration(generation = useAppStore.getState().projectGeneration): void {
  if (deferredRasterProjectGeneration !== null && deferredRasterProjectGeneration !== generation) {
    deferredRasterLayerIds.clear();
    pendingRestoreTokens.clear();
  }
  deferredRasterProjectGeneration = generation;
}

function isRasterLayerRestorePending(id: string): boolean {
  for (const ids of pendingRestoreTokens.values()) {
    if (ids.has(id)) return true;
  }
  return false;
}

/** Mark raster store layer IDs as awaiting desktop folder re-authorization. */
export function markRasterLayersDeferred(ids: Iterable<string>): void {
  syncDeferredRasterGeneration();
  for (const id of ids) deferredRasterLayerIds.add(id);
}

/** Whether a raster store layer ID is currently deferred for the active project. */
export function isRasterLayerDeferred(id: string): boolean {
  syncDeferredRasterGeneration();
  return deferredRasterLayerIds.has(id);
}

/** Clear one deferred raster layer ID once restored or explicitly removed. */
export function clearDeferredRasterLayerId(id: string): void {
  deferredRasterLayerIds.delete(id);
}

/** Clear all deferred and in-flight restore raster layer IDs (project reset / panel close). */
export function clearAllDeferredRasterLayerIds(): void {
  deferredRasterLayerIds.clear();
  pendingRestoreTokens.clear();
  deferredRasterProjectGeneration = null;
}

/**
 * Protect store layer IDs whose full-restore resolution/mounting is currently
 * in flight, returning an ownership token that only releases this restore's
 * own mark.
 */
export function markRasterLayersRestorePending(ids: Iterable<string>): symbol {
  syncDeferredRasterGeneration();
  const token = Symbol("raster-restore-pending");
  const set = new Set(ids);
  if (set.size > 0) {
    pendingRestoreTokens.set(token, set);
  }
  return token;
}

/** Release in-flight restore protection owned by `token`. */
export function unmarkRasterLayersRestorePending(token: symbol): void {
  pendingRestoreTokens.delete(token);
}

/**
 * Whether an error from a desktop local raster reader indicates a confirmed
 * Tauri filesystem-scope denial (such as a symlink target escaping an
 * authorized folder) rather than a missing/deleted file or generic denial.
 */
export function isLocalScopeDeniedError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "SCOPE_DENIED" || code === "SCOPE_RESTART_REQUIRED") {
      return true;
    }
  }
  const message = (error instanceof Error ? error.message : String(error ?? "")).trim();
  if (/^\[(SCOPE_DENIED|SCOPE_RESTART_REQUIRED)\]/.test(message)) {
    return true;
  }
  return /outside the authorized filesystem scope|explicitly forbidden/i.test(message);
}

/**
 * Record (or, with `undefined`, forget) the absolute path a File-backed raster
 * was read from, so a saved project can reload it. Callers that only have a
 * browser `File` (a web drag-and-drop, a tool output) pass nothing and the
 * raster stays unrestorable, as before.
 *
 * @param id - The raster/store layer id.
 * @param path - The absolute filesystem path, or undefined to forget it.
 */
export function rememberLocalRasterPath(id: string, path: string | undefined): void {
  if (path) localRasterPaths.set(id, path);
  else localRasterPaths.delete(id);
}

/**
 * The absolute path recorded for a File-backed raster, if any.
 *
 * @param id - The raster/store layer id.
 * @returns The path, or undefined when the raster was not opened by path.
 */
export function localRasterPath(id: string): string | undefined {
  return localRasterPaths.get(id);
}

/**
 * Stage caller-supplied metadata for a raster id before `control.addRaster`
 * inserts the layer into the store. Pass `undefined` to clear it.
 */
export function rememberInitialRasterMetadata(
  id: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (metadata && Object.keys(metadata).length > 0) initialRasterMetadata.set(id, metadata);
  else initialRasterMetadata.delete(id);
}

/**
 * The slice of the maplibre-gl-raster RasterControl surface the store sync
 * drives. Structural (rather than the concrete class) so tests can pass
 * fakes without touching deck.gl or a real map.
 */
export type RasterSyncableControl = {
  getState?: () => { collapsed: boolean };
  getRasters: () => RasterLayerInfo[];
  removeRaster: (id: string) => void;
  reorderRaster: (id: string, toIndex: number) => void;
  setRasterState: (id: string, patch: Partial<RasterLayerState>) => void;
  setVisible: (id: string, visible: boolean) => void;
};

export type RasterSyncOptions = {
  interleaved?: boolean;
  /**
   * The control's active rendering backend. `maplibre-gl-raster` draws through
   * a deck.gl overlay; the other two add a real MapLibre raster source/layer
   * whose layer id is the raster id. Defaults to the deck.gl engine so callers
   * that predate the option keep their behavior.
   */
  engine?: RenderEngine;
};

/**
 * Whether an engine renders through a native MapLibre raster layer (rather than
 * a deck.gl overlay). Those layers carry a real style layer id, so layer-sync
 * can move them for ordering in every runtime -- including the desktop build,
 * where the deck.gl overlay is a separate stacked canvas with no style layer at
 * all (issue #1463).
 */
export function rendersNativeMapLibreLayer(engine: RenderEngine): boolean {
  return engine === "cog-tiler-wasm" || engine === "titiler";
}

let syncedControl: RasterSyncableControl | null = null;
let storeUnsubscribe: (() => void) | null = null;
// Guards the store subscriber against re-entrancy: store mutations made by
// syncRasterLayersToStore fire the subscriber synchronously, which would
// otherwise echo removeRaster calls back at the control for layers it
// already dropped from its own list.
let syncingLayersToStore = false;
// Suspends event-driven control->store syncs while this module itself is
// mutating the control (store->control pushes, project restore). The
// control emits raster* events synchronously from those calls, and syncing
// mid-mutation would observe a partially updated layer list.
let storeSyncSuspended = 0;
// The last visibility/opacity this module knows each raster to hold in the
// control, by layer id -- whether it got there by being pushed (a group fold,
// which never lives on the child layer and so reaches a deck.gl raster only
// through the control) or by a control-side edit this module accepted. The
// control reports its state back on every later event, and comparing against
// this is what lets syncRasterLayersToStoreWithOptions tell that echo from a
// real edit. It must track *accepted* values too, not just pushed ones: with
// only the pushed value recorded, a user toggling a control's checkbox away
// and back would land on the pushed value again and have that second edit
// misread as an echo and dropped.
const controlRenderState = new Map<string, { visible?: boolean; opacity?: number }>();
const transientControlVisibility = new Set<string>();

/** Mark visibility changes made only for a swipe comparison, not by the user. */
export function setTransientRasterVisibility(id: string, transient: boolean): void {
  if (transient) transientControlVisibility.add(id);
  else transientControlVisibility.delete(id);
}

/**
 * Record what the control now holds for a raster, so the next control->store
 * mirror can recognize it as an echo rather than a user edit. Called wherever
 * this module forces a group-folded value on the control -- its own store
 * subscriber and the project-restore replay in maplibre-raster -- and again
 * whenever the mirror accepts a control-side edit.
 *
 * @param id - The raster/store layer id.
 * @param patch - The fields the control now holds.
 */
export function rememberControlRasterRenderState(
  id: string,
  patch: { visible?: boolean; opacity?: number },
): void {
  const existing = controlRenderState.get(id);
  controlRenderState.set(id, existing ? { ...existing, ...patch } : { ...patch });
}

/**
 * Detects a layer panel entry owned by the maplibre-gl-raster control.
 *
 * @param layer - A store layer.
 * @returns True when the layer mirrors a control-managed raster.
 */
export function isRasterControlStoreLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.metadata.sourceKind === RASTER_SOURCE_KIND && layer.metadata.externalNativeLayer === true
  );
}

/**
 * Detects a raster read from a local file that a saved project cannot reload:
 * its bytes live only behind a session blob URL (stripped on save) and it has
 * no remote URL, nor a recorded file path the host can reopen. An explicit
 * browser file save can embed the bytes of these layers.
 *
 * @param layer - A store layer.
 * @param canReloadPaths - Whether the host can reopen a recorded local path.
 * @returns True when the layer needs its bytes embedded to survive a reopen.
 */
export function isUnsavableLocalRaster(layer: GeoLibreLayer, canReloadPaths: boolean): boolean {
  if (!isRasterControlStoreLayer(layer) || layer.metadata.rasterSource !== "file") return false;
  if (typeof layer.source.url === "string" && layer.source.url) return false;
  // A virtual mosaic's tile list is saved with the layer.
  if (rasterMosaicOf(layer.metadata)) return false;
  const path = layer.metadata.localFilePath;
  return !(canReloadPaths && typeof path === "string" && path.length > 0);
}

/**
 * Find the local GeoTIFFs a browser save could embed, without encoding them, so
 * the save can ask about their size first.
 *
 * @param layers - Store layers.
 * @returns Each raster's session URL and bytes by layer id, within the budget
 *   that existing attachments leave.
 */
export async function findEmbeddableRasters(
  layers: readonly GeoLibreLayer[],
): Promise<Map<string, { bytesUrl: string; blob: Blob }>> {
  const rasters = new Map<string, { bytesUrl: string; blob: Blob }>();
  // Give existing attachments priority so a newly added raster cannot crowd
  // one out on the next save.
  let remainingBytes = layers.reduce(
    (remaining, layer) => remaining - embeddedRasterSize(layer),
    MAX_EMBEDDED_RASTER_BYTES,
  );
  for (const layer of layers) {
    const bytesUrl = layer.metadata.localBytesUrl;
    if (
      remainingBytes <= 0 ||
      embeddedRasterSize(layer) > 0 ||
      !isUnsavableLocalRaster(layer, false) ||
      typeof bytesUrl !== "string" ||
      !bytesUrl.startsWith("blob:")
    ) {
      continue;
    }
    try {
      const response = await fetch(bytesUrl);
      if (!response.ok) continue;
      if (Number(response.headers.get("content-length")) > remainingBytes) {
        await response.body?.cancel();
        continue;
      }
      const blob = await response.blob();
      if (blob.size > remainingBytes) continue;
      if (!isTiff(new Uint8Array(await blob.slice(0, 4).arrayBuffer()))) continue;
      rasters.set(layer.id, { bytesUrl, blob });
      remainingBytes -= blob.size;
    } catch (error) {
      console.warn(`[GeoLibre] Could not read raster layer "${layer.name}".`, error);
    }
  }
  return rasters;
}

/**
 * Builds the store layer mirroring a control raster snapshot.
 *
 * The deck.gl COGLayer renders through the control's shared overlay, so the
 * store layer registers as an external custom layer: layer-sync manages
 * ordering only, and wireRasterStoreSync applies panel visibility/opacity
 * back through the control API.
 *
 * @param info - Public raster snapshot from RasterControl.getRasters().
 * @param panelCollapsed - Whether the Add Raster Layer panel is collapsed.
 * @returns The corresponding GeoLibre store layer.
 */
export function createRasterStoreLayer(
  info: RasterLayerInfo,
  panelCollapsed = true,
  options: RasterSyncOptions = {},
): GeoLibreLayer {
  const interleaved = options.interleaved ?? true;
  const nativeMapLibreLayer = rendersNativeMapLibreLayer(options.engine ?? "maplibre-gl-raster");
  // Desktop local paths are handed to the control as Tauri asset-protocol URLs
  // so COG reads stay range-based. The path registry distinguishes those from
  // genuinely remote URL rasters; never persist the session-specific asset URL.
  const candidateLocalPath = localRasterPaths.get(info.id);
  const localFilePath =
    info.source.kind === "file" ||
    (info.source.kind === "url" &&
      (info.source.url.startsWith("asset:") ||
        /^https?:\/\/asset\.localhost(?:\/|$)/i.test(info.source.url)))
      ? candidateLocalPath
      : undefined;
  // A presigned S3 read maps back to the `s3://` (or plain object) URL it was
  // minted from, so the store and saved projects never hold a signature.
  const url =
    info.source.kind === "url" && !localFilePath ? unsignedSourceUrl(info.source.url) : undefined;
  // The control retains a File-backed raster's original bytes behind a blob
  // URL (source.objectUrl). Surface it as metadata.localBytesUrl so in-browser
  // tools (the WASM Whitebox runner, the symbology stats reader, raster export)
  // can read the bytes back. This covers every File-add path - drag-and-drop,
  // the Add Data > Raster Layer panel's own drop zone, and tool outputs - since
  // they all funnel through the control's addRaster.
  const localBytesUrl =
    info.source.kind === "file"
      ? info.source.objectUrl
      : localFilePath && info.source.kind === "url"
        ? info.source.url
        : undefined;
  const sourcePath =
    url ??
    (localFilePath
      ? localFilePath.split(/[\\/]/).pop() || localFilePath
      : info.source.kind === "file"
        ? info.source.fileName
        : info.id);
  const initialMetadata = initialRasterMetadata.get(info.id);
  if (initialMetadata) initialRasterMetadata.delete(info.id);
  return {
    id: info.id,
    name: info.name,
    type: "cog",
    source: {
      type: "raster",
      ...(url ? { url } : {}),
    },
    visible: info.state.visible,
    opacity: info.state.opacity,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      ...(initialMetadata ?? {}),
      customLayerType: "raster",
      // Not literally a deck.gl layer under the WASM/TiTiler engines, but the
      // flag is what makes layer-sync forward the computed beforeId to the
      // control (applyRasterLayerOrder -> setRasterBeforeId). Those engines
      // re-apply their own moveLayer on every render-setting change, so without
      // it a later opacity edit would silently pull the raster back to the top.
      externalDeckLayer: true,
      externalNativeLayer: true,
      identifiable: false,
      // The WASM/TiTiler engines add a native MapLibre raster layer keyed by
      // the raster id, in every runtime. With the deck.gl engine there is a
      // style layer id only in interleaved mode, where the overlay inserts one
      // custom style layer per raster; the Tauri/WebKit fallback uses a
      // separate deck.gl canvas, so there is no MapLibre style layer to sync.
      nativeLayerIds: nativeMapLibreLayer || interleaved ? [info.id] : [],
      panelCollapsed,
      rasterOverlayMode: nativeMapLibreLayer ? "native" : interleaved ? "interleaved" : "overlaid",
      // The visualization state is persisted so restoreRasterLayers can
      // replay URL-backed rasters when a saved project is reopened.
      rasterSource: localFilePath ? "file" : info.source.kind,
      rasterRenderEngine: options.engine ?? "maplibre-gl-raster",
      rasterState: serializableRasterState(info.state),
      // Band metadata powers the symbology panel's band / RGB pickers. Known
      // only once the GeoTIFF header loads (null until then). The Map is
      // serialized to pairs so the store / project JSON and the deep-equal
      // diff below can compare it.
      bandCount: info.bandCount,
      bandNames: serializeBandNames(info.bandNames),
      sourceIds: [],
      sourceKind: RASTER_SOURCE_KIND,
      ...(localBytesUrl ? { localBytesUrl } : {}),
      // Persisted so restoreRasterLayers can re-read the file when the project
      // is reopened on the machine that holds it (desktop only -- the browser
      // has no path). Absent for a raster added from a browser File.
      ...(localFilePath ? { localFilePath } : {}),
      ...(info.bounds
        ? {
            bounds: [info.bounds.west, info.bounds.south, info.bounds.east, info.bounds.north],
          }
        : {}),
      ...(info.error ? { error: info.error.message } : {}),
    },
    sourcePath,
  };
}

/**
 * Diffs the control's raster list into the app store so the layer panel
 * lists control-managed rasters. Adds new rasters, drops store layers whose
 * rasters are gone, and refreshes changed fields on existing layers. The
 * name is only seeded on creation so panel renames survive later syncs.
 *
 * @param control - The raster control to mirror.
 */
export function syncRasterLayersToStore(control: RasterSyncableControl): void {
  syncRasterLayersToStoreWithOptions(control);
}

/**
 * Metadata keys GeoLibre writes onto control-managed raster layers that the
 * control itself knows nothing about: `rasterSymbology` (discrete
 * classification), `rasterAttributeTable` (the categorical class table,
 * #1307), and `localBytesUrl` (a blob URL retaining a File-loaded raster's
 * bytes for in-browser tools). The store sync rebuilds a raster layer's
 * metadata wholesale from the control's `RasterLayerInfo` on every control
 * event. Keys outside {@link CONTROL_METADATA_KEYS} survive that rebuild
 * anyway; this list matters for a key the control can also write (kept when the
 * control no longer reports it) or one, like STAC access, that needs its own
 * carry-forward rule.
 */
export const GEOLIBRE_OWNED_METADATA_KEYS = [
  "rasterSymbology",
  "rasterAttributeTable",
  "localBytesUrl",
  STAC_ASSET_ACCESS_METADATA_KEY,
] as const;

/**
 * Every metadata key {@link createRasterStoreLayer} can write. The sync owns
 * these and rebuilds them from the control on every event; any other key on an
 * existing layer was put there by someone else (a plugin tagging the layer it
 * added, e.g. the Sentinel-2 Explorer's scene id) and is carried forward.
 */
const CONTROL_METADATA_KEYS: ReadonlySet<string> = new Set([
  "customLayerType",
  "externalDeckLayer",
  "externalNativeLayer",
  "identifiable",
  "nativeLayerIds",
  "panelCollapsed",
  "rasterOverlayMode",
  "rasterRenderEngine",
  "rasterSource",
  "rasterState",
  "bandCount",
  "bandNames",
  "sourceIds",
  "sourceKind",
  // Never written by the control. Listed so the bytes are dropped when a raster
  // is swapped under the same id; the sync re-adds them for an unchanged source.
  EMBEDDED_RASTER_KEY,
  "localBytesUrl",
  "localFilePath",
  "bounds",
  "error",
]);

export function syncRasterLayersToStoreWithOptions(
  control: RasterSyncableControl,
  options: RasterSyncOptions = {},
): void {
  if (isRasterStoreSyncSuspended()) return;

  const infos = control.getRasters();
  const infoIds = new Set(infos.map((info) => info.id));
  const panelCollapsed = rasterPanelCollapsedFromControl(control);

  // A raster the control no longer holds can never echo again, and its id
  // could otherwise mis-suppress a future raster added under the same id.
  for (const id of controlRenderState.keys()) {
    if (!infoIds.has(id)) controlRenderState.delete(id);
  }
  // Same for a swipe's transient hide: a stale id would make a later raster
  // added under it ignore genuine control-side visibility changes.
  for (const id of transientControlVisibility) {
    if (!infoIds.has(id)) transientControlVisibility.delete(id);
  }

  syncingLayersToStore = true;
  try {
    syncDeferredRasterGeneration();
    // Drop any deferred ID whose store layer was explicitly removed by the user.
    const currentStoreIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
    for (const id of [...deferredRasterLayerIds]) {
      if (!currentStoreIds.has(id) || infoIds.has(id)) {
        deferredRasterLayerIds.delete(id);
      }
    }

    for (const storeLayer of useAppStore.getState().layers) {
      if (!isRasterControlStoreLayer(storeLayer)) continue;
      if (
        !infoIds.has(storeLayer.id) &&
        !deferredRasterLayerIds.has(storeLayer.id) &&
        !isRasterLayerRestorePending(storeLayer.id)
      ) {
        useAppStore.getState().removeLayer(storeLayer.id);
      }
    }

    for (const info of infos) {
      const layer = createRasterStoreLayer(info, panelCollapsed, options);
      const existing = useAppStore.getState().layers.find((current) => current.id === layer.id);

      if (!existing) {
        useAppStore.getState().addLayer(layer);
        continue;
      }

      // GeoLibre-owned metadata keys (see GEOLIBRE_OWNED_METADATA_KEYS) are
      // absent from RasterLayerInfo, so carry them forward across the
      // wholesale metadata rebuild instead of letting every control event
      // wipe them.
      const preserved: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(existing.metadata)) {
        if (CONTROL_METADATA_KEYS.has(key) || key === STAC_ASSET_ACCESS_METADATA_KEY) continue;
        if (value !== undefined) preserved[key] = value;
      }
      const attachment = existing.metadata[EMBEDDED_RASTER_KEY];
      const bytesUrl = layer.metadata.localBytesUrl;
      if (
        typeof attachment === "string" &&
        typeof bytesUrl === "string" &&
        (existing.metadata.localBytesUrl === bytesUrl || isRasterLayerRestorePending(layer.id))
      ) {
        preserved[EMBEDDED_RASTER_KEY] = attachment;
      }
      for (const key of GEOLIBRE_OWNED_METADATA_KEYS) {
        // The URL the control holds is the live one. A stored URL may belong to
        // an earlier control, which revoked it on removal.
        if (key === "localBytesUrl" && bytesUrl) continue;
        if (key === STAC_ASSET_ACCESS_METADATA_KEY) {
          const sourceUrl = typeof layer.source.url === "string" ? layer.source.url : undefined;
          const access = sourceUrl ? stacAssetAccessFromLayer(existing, sourceUrl) : null;
          if (access) preserved[key] = access;
          continue;
        }
        if (existing.metadata[key] !== undefined) {
          preserved[key] = existing.metadata[key];
        }
      }
      const merged =
        Object.keys(preserved).length > 0 ? { ...layer.metadata, ...preserved } : layer.metadata;
      // A virtual mosaic's file is only its tile list, so tools must not read it as raster bytes.
      let metadata = merged;
      if (rasterMosaicOf(merged) && "localBytesUrl" in merged) {
        const { localBytesUrl: _tileList, ...withoutBytes } = merged;
        metadata = withoutBytes;
      }
      const stacAssetAccess = preserved[STAC_ASSET_ACCESS_METADATA_KEY] as
        | ReturnType<typeof stacAssetAccessFromLayer>
        | undefined;
      const source = stacAssetAccess
        ? { ...layer.source, url: stacAssetAccess.href }
        : layer.source;
      const sourcePath = stacAssetAccess ? stacAssetAccess.href : layer.sourcePath;

      // A control still reporting the value this module last knows it to hold
      // is echoing that value, not recording a user edit. Mirroring the echo
      // would burn a hidden group's `false` into the layer's own `visible`,
      // leaving it hidden after the group is shown again. Anything else is a
      // genuine control-side change: take it, and remember it so the control's
      // next report is compared against the value it actually holds now.
      const known = controlRenderState.get(layer.id);
      const visibleIsEcho = known?.visible !== undefined && layer.visible === known.visible;
      const opacityIsEcho =
        known?.opacity !== undefined && numbersEqual(layer.opacity, known.opacity);
      const visible =
        transientControlVisibility.has(layer.id) || visibleIsEcho
          ? existing.visible
          : layer.visible;
      const opacity = opacityIsEcho ? existing.opacity : layer.opacity;
      if (!visibleIsEcho || !opacityIsEcho) {
        rememberControlRasterRenderState(layer.id, {
          ...(visibleIsEcho ? {} : { visible: layer.visible }),
          ...(opacityIsEcho ? {} : { opacity: layer.opacity }),
        });
      }

      if (
        existing.visible !== visible ||
        existing.opacity !== opacity ||
        existing.sourcePath !== sourcePath ||
        !recordsEqual(existing.source, source) ||
        !recordsEqual(existing.metadata, metadata)
      ) {
        useAppStore.getState().updateLayer(layer.id, {
          // Replace metadata wholesale so stale keys (error, bounds) cannot
          // survive a raster being swapped out under the same id.
          metadata,
          opacity,
          source,
          sourcePath,
          visible,
        });
      }
    }
    applyControlRasterOrder(control, infos);
  } finally {
    syncingLayersToStore = false;
  }
}

/**
 * Moves the store's rasters into the control's order, after a move made with
 * the raster panel's own up/down buttons. Only the slots rasters already occupy
 * are rewritten, so other layers keep their place in the stack. A move that
 * would split a layer group is not mirrored: the store order stands, and the
 * control is moved back to match it so the panel and the map agree.
 *
 * @param control - The raster control the panel move was made in.
 * @param infos - The control's rasters, bottom to top.
 */
function applyControlRasterOrder(control: RasterSyncableControl, infos: RasterLayerInfo[]): void {
  const { layers } = useAppStore.getState();
  const byId = new Map(layers.map((layer) => [layer.id, layer]));
  const ordered = infos.flatMap((info) => {
    const layer = byId.get(info.id);
    return layer && isRasterControlStoreLayer(layer) ? [layer] : [];
  });
  const orderedIds = new Set(ordered.map(({ id }) => id));
  let next = 0;
  const reordered = layers.map((layer) => (orderedIds.has(layer.id) ? ordered[next++] : layer));
  if (reordered.every((layer, index) => layer === layers[index])) return;
  if (splitsLayerGroup(reordered)) {
    runWithRasterStoreSyncSuspended(() => applyStoreRasterOrder(control, layers));
    return;
  }
  useAppStore.setState({ layers: reordered, isDirty: true });
}

/**
 * Whether any layer group's members are no longer contiguous in the stack. The
 * raster control knows nothing about groups, so its order can ask for this.
 *
 * @param layers - The candidate store layers, bottom to top.
 * @returns True when a group's members would be separated by another layer.
 */
function splitsLayerGroup(layers: GeoLibreLayer[]): boolean {
  const closed = new Set<string>();
  let current: string | undefined;
  for (const { groupId } of layers) {
    if (groupId === current) continue;
    if (current) closed.add(current);
    if (groupId && closed.has(groupId)) return true;
    current = groupId;
  }
  return false;
}

/**
 * Watches the store for panel-side changes to control-managed rasters.
 * Removing a layer in the panel drops the control's raster, and visibility
 * and opacity edits are applied through the control API because the deck.gl
 * custom layers skip the generic paint sync in layer-sync.
 *
 * Subscribes once; later calls point the sync at the latest control
 * instance.
 *
 * @param control - The raster control to receive store changes.
 */
export function wireRasterStoreSync(control: RasterSyncableControl): void {
  syncedControl = control;
  storeUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    const activeControl = syncedControl;
    if (
      !activeControl ||
      syncingLayersToStore ||
      isRasterStoreSyncSuspended() ||
      (state.layers === previous.layers && state.layerGroups === previous.layerGroups)
    ) {
      return;
    }

    // The subscriber fires on every layers change; skip the per-layer scan
    // when the previous snapshot held no control-managed rasters at all.
    if (!previous.layers.some(isRasterControlStoreLayer)) return;

    // Diff the *group-folded* visibility and opacity, not the layers' own
    // fields: hiding or fading a parent group never touches a child layer, so
    // watching `layer.visible` alone leaves a grouped raster on the map
    // (GeoLibre#1717). A deck.gl-rendered raster has no MapLibre style layer
    // for layer-sync to toggle, so this control push is its only channel.
    const currentById = new Map(
      applyGroupEffects(state.layers, state.layerGroups).map((layer) => [layer.id, layer]),
    );
    const previousLayers = applyGroupEffects(previous.layers, previous.layerGroups);
    runWithRasterStoreSyncSuspended(() => {
      for (const layer of previousLayers) {
        if (!isRasterControlStoreLayer(layer)) continue;

        const current = currentById.get(layer.id);
        if (!current) {
          activeControl.removeRaster(layer.id);
          controlRenderState.delete(layer.id);
          continue;
        }

        if (current.visible !== layer.visible) {
          activeControl.setVisible(layer.id, current.visible);
          rememberControlRasterRenderState(layer.id, { visible: current.visible });
        }
        if (current.opacity !== layer.opacity) {
          activeControl.setRasterState(layer.id, { opacity: current.opacity });
          rememberControlRasterRenderState(layer.id, { opacity: current.opacity });
        }
        const patch = rasterStatePatch(layer, current);
        if (patch) activeControl.setRasterState(layer.id, patch);
        const zoomPatch = zoomRangePatch(layer, current);
        if (zoomPatch) activeControl.setRasterState(layer.id, zoomPatch);
      }
      applyStoreRasterOrder(activeControl, state.layers);
    });
  });
}

/**
 * Moves the control's rasters into the store's bottom-to-top order.
 *
 * Rasters on the deck.gl engine usually share one `deck-layer-group-*`: no
 * style layer exists for layer-sync to anchor one raster to another, so they
 * all get the same beforeId and draw in the control's own list order. That list
 * is therefore the only channel for a Layers panel move between them
 * (GeoLibre#3287). The native engines also redraw in this order on every rebuild.
 *
 * A raster the store does not know about keeps its slot in the list.
 *
 * @param control - The raster control to reorder.
 * @param layers - The store layers, bottom to top.
 */
function applyStoreRasterOrder(control: RasterSyncableControl, layers: GeoLibreLayer[]): void {
  const order = control.getRasters().map(({ id }) => id);
  const known = new Set(order);
  const stored = layers
    .filter((layer) => isRasterControlStoreLayer(layer) && known.has(layer.id))
    .map(({ id }) => id);
  const storedIds = new Set(stored);
  let next = 0;
  const target = order.map((id) => (storedIds.has(id) ? stored[next++] : id));
  target.forEach((id, index) => {
    // Re-read the control's list each step instead of simulating its move, so
    // the next index is always taken from the control's actual order.
    if (control.getRasters()[index]?.id === id) return;
    control.reorderRaster(id, index);
  });
}

// The rasterState fields the symbology panel edits and pushes back to the
// control. opacity/visible are handled above (they live on top-level layer
// fields); these live in metadata.rasterState.
const SYNCED_RASTER_STATE_KEYS = [
  "mode",
  "bands",
  "index",
  "colormap",
  "reversed",
  "rescale",
  "nodata",
  "stretch",
  "gamma",
  "resampling",
] as const;

/**
 * Diffs the editable rasterState fields between two store snapshots of the
 * same layer and returns the changed subset to push through setRasterState,
 * or null when nothing relevant changed.
 *
 * @param previous - The prior store layer.
 * @param current - The current store layer.
 * @returns A partial RasterLayerState patch, or null.
 */
function rasterStatePatch(
  previous: GeoLibreLayer,
  current: GeoLibreLayer,
): Partial<RasterLayerState> | null {
  const before = rasterStateRecord(previous);
  const after = rasterStateRecord(current);
  const patch: Record<string, unknown> = {};
  let changed = false;
  for (const key of SYNCED_RASTER_STATE_KEYS) {
    if (!valuesEqual(before[key], after[key])) {
      patch[key] = after[key];
      changed = true;
    }
  }
  return changed ? (patch as Partial<RasterLayerState>) : null;
}

/**
 * Diffs a raster layer's min/max zoom between two store snapshots and returns
 * the range to push through setRasterState, or null when unchanged.
 *
 * The zoom-range control lives on `layer.style` (the shared Style-panel widget),
 * not in `metadata.rasterState`, so it is diffed separately from the symbology
 * fields. A control-managed COG is an external custom layer, so layer-sync skips
 * the native `map.setLayerZoomRange` path for it; the range reaches the raster
 * only through this bridge.
 *
 * @param previous - The prior store layer.
 * @param current - The current store layer.
 * @returns A `{ minZoom, maxZoom }` patch, or null.
 */
function zoomRangePatch(
  previous: GeoLibreLayer,
  current: GeoLibreLayer,
): Partial<RasterLayerState> | null {
  const beforeMin = styleValue(previous.style, "minZoom");
  const beforeMax = styleValue(previous.style, "maxZoom");
  const afterMin = styleValue(current.style, "minZoom");
  const afterMax = styleValue(current.style, "maxZoom");
  if (beforeMin === afterMin && beforeMax === afterMax) return null;
  return { minZoom: afterMin, maxZoom: afterMax };
}

function rasterStateRecord(layer: GeoLibreLayer): Record<string, unknown> {
  const raw = layer.metadata.rasterState;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/**
 * Serialize the control's band names for the store, dropping placeholder
 * descriptions (`*`) so the band picker falls back to "Band N" for them.
 *
 * @param bandNames - 1-indexed band number to name map from the control.
 * @returns Pairs for the store, or null when no band has a real name.
 */
export function serializeBandNames(
  bandNames: Map<number, string> | null,
): [number, string][] | null {
  if (!bandNames) return null;
  const named = [...bandNames.entries()].filter(([, name]) => !isPlaceholderBandName(name));
  return named.length > 0 ? named : null;
}

/**
 * Stops the store subscription and forgets the synced control. Used when
 * the control is removed from the map.
 */
export function unwireRasterStoreSync(): void {
  storeUnsubscribe?.();
  storeUnsubscribe = null;
  syncedControl = null;
  // The successor control has been told nothing, so no echo of this one's
  // pushes can arrive; a stale record would only mis-suppress its first sync.
  controlRenderState.clear();
}

/**
 * Removes every control-managed raster layer from the store, without
 * echoing the removals back at the control.
 *
 * Deliberately NOT called from the control's onRemove teardown: the control
 * is removed on map reinitialisation, where the store layers must survive
 * so restoreRasterLayers can replay them into the successor control.
 */
export function removeRasterStoreLayers(): void {
  syncingLayersToStore = true;
  try {
    for (const layer of useAppStore.getState().layers) {
      if (isRasterControlStoreLayer(layer)) {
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
export function runWithRasterStoreSyncSuspended<T>(callback: () => T): T {
  storeSyncSuspended += 1;
  try {
    return callback();
  } finally {
    storeSyncSuspended -= 1;
  }
}

/**
 * Whether sync suppression is currently active.
 *
 * @returns True while runWithRasterStoreSyncSuspended is executing.
 */
export function isRasterStoreSyncSuspended(): boolean {
  return storeSyncSuspended > 0;
}

/**
 * Clears the suspension counter. Called on control teardown so a control
 * torn down mid-restore cannot leave its successor permanently suppressing
 * store sync events.
 */
export function resetRasterStoreSyncSuspension(): void {
  storeSyncSuspended = 0;
}

/**
 * Reads the persisted visualization state from a store layer's metadata,
 * keeping only well-formed fields so a hand-edited project file cannot
 * crash the control.
 *
 * @param layer - A store layer created by createRasterStoreLayer.
 * @returns The state overrides to replay through RasterControl.addRaster.
 */
export function savedRasterState(layer: GeoLibreLayer): Partial<RasterLayerState> {
  const raw = layer.metadata.rasterState;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const candidate = raw as Record<string, unknown>;
  const state: Partial<RasterLayerState> = {};

  if (candidate.mode === "rgb" || candidate.mode === "single" || candidate.mode === "index") {
    state.mode = candidate.mode;
  }
  // The normalized-difference preset id (index mode). The control tolerates
  // unknown ids (falls back to the first preset), so no allowlist here.
  if (typeof candidate.index === "string" && candidate.index) {
    state.index = candidate.index;
  }
  if (
    Array.isArray(candidate.bands) &&
    candidate.bands.length > 0 &&
    candidate.bands.every((band) => typeof band === "number" && Number.isInteger(band) && band > 0)
  ) {
    state.bands = candidate.bands as number[];
  }
  // null is the control's "auto rescale from stats" state and round-trips
  // explicitly; an empty array is not a meaningful rescale value.
  if (
    candidate.rescale === null ||
    (Array.isArray(candidate.rescale) &&
      candidate.rescale.length > 0 &&
      candidate.rescale.every(
        (range) =>
          Array.isArray(range) &&
          range.length === 2 &&
          range.every((value) => typeof value === "number" && Number.isFinite(value)),
      ))
  ) {
    state.rescale = candidate.rescale as [number, number][] | null;
  }
  // The valid names are a runtime property of maplibre-gl-raster (90+
  // colormaps), so no allowlist here; the control tolerates unknown names
  // (addRaster does not validate them and rendering falls back) rather
  // than throwing on restore.
  if (typeof candidate.colormap === "string" && candidate.colormap) {
    state.colormap = candidate.colormap;
  }
  if (typeof candidate.reversed === "boolean") {
    state.reversed = candidate.reversed;
  }
  if (
    candidate.nodata === "off" ||
    candidate.nodata === "auto" ||
    (typeof candidate.nodata === "number" && Number.isFinite(candidate.nodata))
  ) {
    state.nodata = candidate.nodata;
  }
  // Gamma is a power-law exponent; zero and negative values are physically
  // meaningless and could misbehave in the shader.
  if (
    typeof candidate.gamma === "number" &&
    Number.isFinite(candidate.gamma) &&
    candidate.gamma > 0
  ) {
    state.gamma = candidate.gamma;
  }
  if (
    candidate.stretch === "linear" ||
    candidate.stretch === "log" ||
    candidate.stretch === "sqrt"
  ) {
    state.stretch = candidate.stretch;
  }
  if (candidate.resampling === "nearest" || candidate.resampling === "linear") {
    state.resampling = candidate.resampling;
  }

  return state;
}

function rasterPanelCollapsedFromControl(control: RasterSyncableControl): boolean {
  try {
    const collapsed = control.getState?.().collapsed;
    return typeof collapsed === "boolean" ? collapsed : true;
  } catch (error) {
    // getState is optional, so only a throwing implementation lands here;
    // surface it instead of letting it look like the method being absent.
    console.warn("[GeoLibre] rasterPanelCollapsedFromControl: getState threw", error);
    return true;
  }
}

// Key-order-insensitive deep equality for source/metadata records, matching
// the helper of the same name in maplibre-3d-tiles.ts. JSON.stringify would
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

// Opacity round-trips through the control as a float that a group fold has
// multiplied, so compare the echo with a tolerance rather than by identity —
// a last-bit difference would read as a user edit and overwrite the layer's
// own opacity with the folded one.
function numbersEqual(left: number, right: number): boolean {
  return Math.abs(left - right) < 1e-9;
}

function serializableRasterState(state: RasterLayerState): Record<string, unknown> {
  // visible and opacity live on the top-level layer fields (the panel edits
  // them there); persisting copies here would leave two competing values in
  // a saved project file, so they are omitted.
  const { visible: _visible, opacity: _opacity, ...vizState } = state;
  return {
    ...vizState,
    bands: [...state.bands],
    rescale: state.rescale?.map((range) => [...range]) ?? null,
  };
}
