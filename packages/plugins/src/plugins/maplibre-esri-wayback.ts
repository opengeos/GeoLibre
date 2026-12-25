import { builtInPluginProperties } from "../builtin-plugin-metadata";
import {
  DEFAULT_LAYER_STYLE,
  useAppStore,
  withoutHistory,
  type GeoLibreLayer,
} from "@geolibre/core";
import {
  DEFAULT_LAYER_ID,
  DEFAULT_SOURCE_ID,
  EsriWaybackControl,
  PERSISTENT_LAYER_PREFIX,
  formatAcquisitionDate,
  getPersistentWaybackLayerId,
  type EsriWaybackControlEventHandler,
  type EsriWaybackControlOptions,
  type EsriWaybackRelease,
  type EsriWaybackState,
} from "maplibre-gl-esri-wayback";
import type { LayerSpecification } from "maplibre-gl";
import { pluginDisplayTitle } from "../plugin-i18n";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../types";
import { mountMapControlInPanel, unmountMapControlFromPanel } from "./dockable-map-control";
import { getControlMap } from "./style-map";

const PANEL_ID = "esri-wayback-panel";

const ESRI_WAYBACK_OPTIONS = {
  // Not used for layout (the dock owns placement); the control still reads it
  // when it builds its hidden toggle.
  position: "top-left",
  collapsed: false,
  title: "Esri Wayback",
  panelWidth: 340,
  className: "geolibre-esri-wayback-control",
  metadataOnClick: true,
} satisfies EsriWaybackControlOptions;

let esriWaybackControl: EsriWaybackControl | null = null;
let releaseChangeHandler: EsriWaybackControlEventHandler | null = null;
let stateChangeHandler: EsriWaybackControlEventHandler | null = null;
let unregisterPanel: (() => void) | null = null;
let unsubscribeHistory: (() => void) | null = null;
interface MapPoint {
  lng: number;
  lat: number;
}

/**
 * Acquisition dates that loaded after a persistent layer was added, keyed by
 * release and place. A layer records where it was added in its metadata, so an
 * undo that restores an undated layer can find the right date again.
 */
const lateAcquisitionDates = new Map<string, string>();

export const maplibreEsriWaybackPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-esri-wayback"),

  // The upstream control adds raster sources/layers through the shared Style
  // Spec API; the engine adopts them under their native ids on Mapbox. On
  // ArcGIS and the Cesium globe the control's style is only recorded and the
  // engine draws the store records, whose `url` is a tile template.

  activate: (app: GeoLibreAppAPI) => {
    if (!getControlMap(app) || !app.registerRightPanel || !app.openRightPanel) return false;
    unregisterPanel = app.registerRightPanel({
      id: PANEL_ID,
      title: pluginDisplayTitle(app, "maplibre-gl-esri-wayback", "Historical imagery"),
      dock: "replace-style",
      defaultWidth: 340,
      deactivatePluginOnClose: true,
      render: (container) => {
        const control = new EsriWaybackControl({ ...ESRI_WAYBACK_OPTIONS });
        attachStoreSync(control);
        const unmount = mountMapControlInPanel(app, control, container, () => {
          detachStoreSync(control);
          app.closeRightPanel?.(PANEL_ID);
        });
        if (!unmount) return;
        esriWaybackControl = control;
        control.expand();
        // Defer past the control's first release load so the store mirrors the
        // selected release rather than an empty state.
        setTimeout(() => {
          if (esriWaybackControl !== control) return;
          syncCurrentWaybackLayer(control);
          syncPersistentWaybackLayers(control);
        }, 0);
        return () => {
          releaseControl();
          unmount();
        };
      },
    });
    if (!app.openRightPanel(PANEL_ID)) {
      unregisterPanel();
      unregisterPanel = null;
      return false;
    }
  },
  deactivate: (app: GeoLibreAppAPI) => {
    releaseControl();
    app.closeRightPanel?.(PANEL_ID);
    unregisterPanel?.();
    unregisterPanel = null;
    removeCurrentWaybackStoreLayer();
  },
};

/** Detach the live control from the store sync and the docked panel. */
function releaseControl(): void {
  if (!esriWaybackControl) return;
  detachStoreSync(esriWaybackControl);
  unmountMapControlFromPanel(esriWaybackControl);
  esriWaybackControl = null;
}

/** Mirror the control's Wayback layers into the store. @internal Exported for tests. */
export function attachStoreSync(control: EsriWaybackControl): void {
  releaseChangeHandler = () => syncCurrentWaybackLayer(control);
  stateChangeHandler = () => {
    // Acquisition dates arrive after the release was selected.
    syncCurrentWaybackAcquisitionDate(control);
    syncPersistentWaybackLayers(control);
  };
  control.on("releasechange", releaseChangeHandler);
  control.on("statechange", stateChangeHandler);

  // Date updates stay out of the undo history, so an undo or redo restores the
  // date a layer had back then. Wait for the whole history step to finish.
  const attachedHandler = stateChangeHandler;
  unsubscribeHistory = useAppStore.temporal.subscribe(() => {
    queueMicrotask(() => {
      if (stateChangeHandler !== attachedHandler) return;
      syncCurrentWaybackAcquisitionDate(control);
      restoreLateDates();
    });
  });
  restoreLateDates();
}

/** Undo {@link attachStoreSync}. @internal Exported for tests. */
export function detachStoreSync(control: EsriWaybackControl): void {
  unsubscribeHistory?.();
  unsubscribeHistory = null;
  if (releaseChangeHandler) {
    control.off("releasechange", releaseChangeHandler);
    releaseChangeHandler = null;
  }
  if (stateChangeHandler) {
    control.off("statechange", stateChangeHandler);
    stateChangeHandler = null;
  }
}

// Esri's usage terms require crediting the World Imagery (Wayback) tiles. The
// upstream control adds its raster source without an `attribution`, so set one
// so MapLibre's attribution control shows it (see applyWaybackAttribution).
const ESRI_WAYBACK_ATTRIBUTION =
  'Powered by <a href="https://www.esri.com/" target="_blank" rel="noreferrer">Esri</a> — Esri, Maxar, Earthstar Geographics, and the GIS User Community';

type WaybackMap = NonNullable<ReturnType<EsriWaybackControl["getMap"]>>;

/**
 * Attach Esri's attribution to a Wayback raster source and refresh the map's
 * attribution control. The upstream control owns the source and adds it without
 * an `attribution`, so we set it on the live source (which the attribution
 * control reads) and fire a `sourcedata` metadata event — the control only
 * re-reads attributions on source-metadata/style changes, never on tile loads.
 */
function applyWaybackAttribution(map: WaybackMap, sourceId: string): void {
  const source = map.getSource(sourceId) as unknown as { attribution?: string } | undefined;
  if (!source || source.attribution === ESRI_WAYBACK_ATTRIBUTION) return;
  source.attribution = ESRI_WAYBACK_ATTRIBUTION;
  map.fire("sourcedata", { sourceDataType: "metadata", sourceId });
}

function syncCurrentWaybackLayer(control: EsriWaybackControl | null): void {
  const map = control?.getMap();
  const state = control?.getState();
  const release = state?.selectedRelease;
  if (!map?.getLayer(DEFAULT_LAYER_ID) || !state || !release) return;
  applyWaybackAttribution(map, DEFAULT_SOURCE_ID);
  addOrUpdateWaybackStoreLayer(
    createCurrentWaybackStoreLayer(release, acquisitionDateLabel(map, state, release)),
  );
}

/**
 * Bring the current layer's acquisition date up to date with the control. The
 * date describes the map center, so it changes as the map moves; these
 * background updates stay out of the undo history.
 */
function syncCurrentWaybackAcquisitionDate(control: EsriWaybackControl): void {
  const state = control.getState();
  const release = state.selectedRelease;
  const map = control.getMap();
  const layer = useAppStore.getState().layers.find((item) => item.id === DEFAULT_LAYER_ID);
  if (!map || !release || layer?.metadata.waybackReleaseNumber !== release.releaseNum) return;

  const acquisitionDate = acquisitionDateLabel(map, state, release);
  // Keep the last known date until the new lookup settles, so the name does not flicker.
  const pending =
    state.localChangesLoading ||
    state.acquisitionDatesLoading ||
    (state.localChangesOnly && !state.error && !isDatedPoint(state, map.getCenter()));
  if (!acquisitionDate && pending) return;
  if (layer.metadata.waybackAcquisitionDate === acquisitionDate) return;
  withoutHistory(() =>
    addOrUpdateWaybackStoreLayer(createCurrentWaybackStoreLayer(release, acquisitionDate)),
  );
}

/** Whether the control's acquisition dates describe this place, to about a meter. */
function isDatedPoint(state: EsriWaybackState, center: MapPoint): boolean {
  const point = state.localChangesPoint;
  return (
    point !== null &&
    Math.abs(point.longitude - center.lng) < 1e-5 &&
    Math.abs(point.latitude - center.lat) < 1e-5
  );
}

/**
 * The `YYYY-MM-DD` acquisition date of a release at the map center, if known.
 * While the map moves, the control still holds the dates of the previous center.
 */
function acquisitionDateLabel(
  map: WaybackMap,
  state: EsriWaybackState,
  release: EsriWaybackRelease,
): string | undefined {
  const date = isDatedPoint(state, map.getCenter())
    ? state.acquisitionDates[release.releaseNum]
    : undefined;
  return date ? formatAcquisitionDate(date) : undefined;
}

/**
 * Name a Wayback layer after its release, plus when its imagery was acquired.
 * Not translated: the name is saved in the project, whatever language opens it.
 *
 * @param releaseDate - Release date label.
 * @param acquisitionDate - Acquisition date label, when known.
 * @returns The layer name.
 */
function waybackLayerName(releaseDate: unknown, acquisitionDate?: unknown): string {
  const name = `Esri Wayback ${releaseDate}`;
  return acquisitionDate ? `${name} (acquired ${acquisitionDate})` : name;
}

function syncPersistentWaybackLayers(control: EsriWaybackControl | null): void {
  const map = control?.getMap();
  const state = control?.getState();
  if (!map || !state) return;

  const activePersistentIds = new Set<string>();
  for (const styleLayer of map.getStyle().layers ?? []) {
    if (!styleLayer.id.startsWith(`${PERSISTENT_LAYER_PREFIX}-`)) continue;
    activePersistentIds.add(styleLayer.id);
    const persistentSourceId = getStyleLayerSourceId(styleLayer);
    if (persistentSourceId) applyWaybackAttribution(map, persistentSourceId);
    const release = state.releases.find(
      (item) => getPersistentWaybackLayerId(item) === styleLayer.id,
    );
    // A persistent layer keeps the date of the place it was added at: later ones
    // describe wherever the map has moved to since.
    const existing = useAppStore.getState().layers.find((item) => item.id === styleLayer.id);
    const date = release && acquisitionDateLabel(map, state, release);
    if (!existing) {
      const { lng, lat } = map.getCenter();
      const addedAt = date ? undefined : { lng, lat };
      addOrUpdateWaybackStoreLayer(
        createPersistentWaybackStoreLayer(styleLayer, release, date, addedAt),
      );
      continue;
    }

    // Without the release list, which loads after the panel opens, there is
    // nothing better than the stored name and metadata.
    if (!release) continue;
    const keptDate = existing.metadata.waybackAcquisitionDate as string | undefined;
    const addedAt = existing.metadata.waybackAddedAt as MapPoint | undefined;
    if (!keptDate && date && addedAt && isDatedPoint(state, addedAt)) {
      lateAcquisitionDates.set(lateDateKey(release.releaseNum, addedAt), date);
      restoreLateDates();
      continue;
    }
    addOrUpdateWaybackStoreLayer(
      createPersistentWaybackStoreLayer(styleLayer, release, keptDate, addedAt),
    );
  }

  const store = useAppStore.getState();
  const stalePersistentIds = store.layers
    .filter(
      (layer) =>
        layer.metadata.sourceKind === "esri-wayback-persistent" &&
        !activePersistentIds.has(layer.id),
    )
    .map((layer) => layer.id);
  for (const id of stalePersistentIds) {
    store.removeLayer(id);
  }
}

function lateDateKey(releaseNum: unknown, { lng, lat }: MapPoint): string {
  return `${releaseNum}/${lng}/${lat}`;
}

/** Give persistent layers the date that loaded after they were added, outside undo history. */
function restoreLateDates(): void {
  for (const layer of useAppStore.getState().layers) {
    const { waybackAddedAt, waybackAcquisitionDate, waybackReleaseDate, waybackReleaseNumber } =
      layer.metadata;
    if (!waybackAddedAt || waybackAcquisitionDate) continue;
    const date = lateAcquisitionDates.get(
      lateDateKey(waybackReleaseNumber, waybackAddedAt as MapPoint),
    );
    if (!date) continue;
    const metadata = { ...layer.metadata, waybackAcquisitionDate: date };
    const name = waybackLayerName(waybackReleaseDate, date);
    withoutHistory(() => addOrUpdateWaybackStoreLayer({ ...layer, name, metadata }));
  }
}

function addOrUpdateWaybackStoreLayer(layer: GeoLibreLayer): void {
  const store = useAppStore.getState();
  const existingLayer = store.layers.find((item) => item.id === layer.id);
  if (!existingLayer) {
    store.addLayer(layer);
    return;
  }

  // Within one release, a name the user typed is theirs to keep.
  const { waybackReleaseNumber, waybackReleaseDate, waybackAcquisitionDate } =
    existingLayer.metadata;
  const renamed =
    waybackReleaseNumber !== undefined &&
    waybackReleaseNumber === layer.metadata.waybackReleaseNumber &&
    existingLayer.name !== waybackLayerName(waybackReleaseDate, waybackAcquisitionDate);
  const nextLayer = renamed ? { ...layer, name: existingLayer.name } : layer;
  if (!shouldUpdateWaybackStoreLayer(existingLayer, nextLayer)) return;

  store.updateLayer(layer.id, {
    metadata: nextLayer.metadata,
    name: nextLayer.name,
    source: layer.source,
    sourcePath: layer.sourcePath,
  });
}

function shouldUpdateWaybackStoreLayer(
  existingLayer: GeoLibreLayer,
  nextLayer: GeoLibreLayer,
): boolean {
  return (
    existingLayer.name !== nextLayer.name ||
    existingLayer.sourcePath !== nextLayer.sourcePath ||
    JSON.stringify(existingLayer.metadata) !== JSON.stringify(nextLayer.metadata) ||
    JSON.stringify(existingLayer.source) !== JSON.stringify(nextLayer.source)
  );
}

function removeCurrentWaybackStoreLayer(): void {
  const store = useAppStore.getState();
  if (store.layers.some((layer) => layer.id === DEFAULT_LAYER_ID)) {
    store.removeLayer(DEFAULT_LAYER_ID);
  }
}

function createCurrentWaybackStoreLayer(
  release: EsriWaybackRelease,
  acquisitionDate?: string,
): GeoLibreLayer {
  return createWaybackStoreLayer({
    acquisitionDate,
    id: DEFAULT_LAYER_ID,
    name: waybackLayerName(release.releaseDateLabel, acquisitionDate),
    nativeLayerId: DEFAULT_LAYER_ID,
    release,
    sourceId: DEFAULT_SOURCE_ID,
    sourceKind: "esri-wayback-current",
  });
}

function createPersistentWaybackStoreLayer(
  styleLayer: LayerSpecification,
  release: EsriWaybackRelease | undefined,
  acquisitionDate?: string,
  addedAt?: MapPoint,
): GeoLibreLayer {
  return createWaybackStoreLayer({
    acquisitionDate,
    addedAt,
    id: styleLayer.id,
    name: release
      ? waybackLayerName(release.releaseDateLabel, acquisitionDate)
      : layerNameFromPersistentWaybackId(styleLayer.id),
    nativeLayerId: styleLayer.id,
    release,
    sourceId: getStyleLayerSourceId(styleLayer) ?? `${styleLayer.id}-source`,
    sourceKind: "esri-wayback-persistent",
  });
}

function createWaybackStoreLayer(options: {
  acquisitionDate?: string;
  addedAt?: MapPoint;
  id: string;
  name: string;
  nativeLayerId: string;
  release?: EsriWaybackRelease;
  sourceId: string;
  sourceKind: "esri-wayback-current" | "esri-wayback-persistent";
}): GeoLibreLayer {
  return {
    id: options.id,
    name: options.name,
    type: "raster",
    source: {
      type: "raster",
      sourceId: options.sourceId,
      url: options.release?.itemURL,
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      externalNativeLayer: true,
      identifiable: false,
      nativeLayerIds: [options.nativeLayerId],
      sourceId: options.sourceId,
      sourceIds: [options.sourceId],
      sourceKind: options.sourceKind,
      waybackItemId: options.release?.itemID,
      waybackItemUrl: options.release?.itemURL,
      waybackMetadataLayerUrl: options.release?.metadataLayerUrl,
      waybackReleaseDate: options.release?.releaseDateLabel,
      waybackReleaseNumber: options.release?.releaseNum,
      ...(options.addedAt ? { waybackAddedAt: options.addedAt } : {}),
      // Last, where restoreLateDates appends it: updates compare the JSON.
      ...(options.acquisitionDate ? { waybackAcquisitionDate: options.acquisitionDate } : {}),
    },
    sourcePath: options.release?.itemURL,
  };
}

function getStyleLayerSourceId(layer: LayerSpecification): string | undefined {
  return "source" in layer && typeof layer.source === "string" ? layer.source : undefined;
}

function layerNameFromPersistentWaybackId(layerId: string): string {
  const label = layerId.replace(`${PERSISTENT_LAYER_PREFIX}-`, "").replaceAll("-", " ");
  return label ? `Esri Wayback ${label}` : "Esri Wayback";
}
