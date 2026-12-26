// The Zarr layer control, the programmatic Zarr / Cloud-Optimized NetCDF
// adds, and the Zarr time axis.
// Split out of maplibre-components.ts (opengeos/GeoLibre#2633).

import type {
  QueryGeometry,
  QueryOptions,
  QueryResult,
  Selector,
  ZarrLayer,
} from "@carbonplan/zarr-layer";
import {
  clearExternalNativePaintBridge,
  DEFAULT_LAYER_STYLE,
  type GeoLibreLayer,
  interpolateRampColors,
  setExternalNativePaintBridge,
  useAppStore,
  wrapLongitude,
  type ZarrLayerSelector,
} from "@geolibre/core";
import {
  DEFAULT_ICECHUNK_BRANCH,
  icechunkLayerUrl,
  readNativeZarrDimensions,
  openIcechunkStore,
  parseIcechunkLayerUrl,
  registerZarrHeaders,
  registerZarrStore,
  zarrRequestHeaders,
} from "@geolibre/map/zarr-source";
import { icechunkTimeAttributesReader, repositoryOpenError } from "../stac-icechunk";
import type {
  ZarrLayerControl,
  ZarrLayerControlOptions,
  ZarrLayerEventHandler,
  ZarrLayerInfo,
  ZarrLocalStoreProvider,
} from "maplibre-gl-components";
import type { AsyncReadable } from "zarrita";
import type { GeoLibreAppAPI, GeoLibreMapControlPosition } from "../../types";
import { localizedMessage } from "../../localized-error";
import {
  assertSecureRequestHeaders,
  KerchunkReferenceStore,
  type KerchunkRefs,
  loadKerchunkReference,
} from "../kerchunk-reference-store";
import { ensureMercatorProjection } from "../map-projection-utils";
import {
  nearestTimeIndex,
  registerTemporalLayer,
  unregisterTemporalLayer,
} from "../temporal-layers";
import {
  createDirectoryZarrMetadataReader,
  localZarrStoreUrl,
  type ZarrDirectoryReader,
  ZarrDirectoryStore,
} from "../zarr-directory-store";
import {
  parseCfTimeUnits,
  pickTimeAttributes,
  pickTimeDimension,
  pointSeriesFromQueryResult,
  readCoordinateTimeAttributes,
  resolveZarrSelector,
  resolveZarrTimeAxis,
  type ZarrTimeAttributes,
  type ZarrTimeAxis,
  zarrIndexSeriesSelector,
} from "../zarr-time-axis";
import { getComponentsConstructors, type ZarrLayerControlConstructor } from "./constructors";
import { layerNameFromUrl } from "./shared";

/** `metadata.sourceKind` written onto Zarr store layers. */
export const ZARR_SOURCE_KIND = "zarr-url";

const zarrControlPosition: GeoLibreMapControlPosition = "top-left";

/**
 * Whether `renderer` draws Zarr layers itself from the store record, rather
 * than through the MapLibre Zarr control: the ArcGIS view and the Cesium globe
 * (opengeos/GeoLibre#2261). Neither mounts the control, so their layers are
 * added, restored, and time-stepped through the record alone.
 */
export function isNativeZarrRenderer(renderer: string | undefined): boolean {
  // This package's components load in node tests that cannot import the
  // @geolibre/map index, so these are the renderers whose `nativeZarr` is set;
  // tests/renderer-capabilities.test.ts keeps the two in step.
  // eslint-disable-next-line local/no-renderer-kind-checks -- see above
  return renderer === "arcgis" || renderer === "cesium";
}

const ZARR_SAMPLE_URL =
  "https://carbonplan-maps.s3.us-west-2.amazonaws.com/v2/demo/4d/tavg-prec-month";
/**
 * A cube with a real time axis, so the Zarr panel can demonstrate the Time
 * Slider binding. The CarbonPlan sample above cannot: its non-spatial dims are
 * `band` and a bare 1-12 `month` climatology with no CF `units`, which is not a
 * series of instants, so no temporal adapter is registered for it and the
 * Layers panel correctly offers no bind action.
 *
 * NOAA OI SST V2 monthly means, 1981-2023 on a 1-degree global grid, chunked
 * one time step per chunk (~165 KiB) so stepping the timeline is a single small
 * read. Land cells are NaN (masked with NOAA PSL's land-sea mask), so the
 * field draws over the oceans only. Public domain (U.S. Government work); see
 * the store's own attributes for the citation.
 */
const ZARR_TIME_SERIES_SAMPLE_URL =
  "https://data.source.coop/opengeos/data/zarr/noaa-oisst-v2-monthly.zarr";

// Matches the stop count of the control's own default colormap, so a named ramp
// renders with the same smoothness as the built-in Zarr panel default. Declared
// above ZARR_OPTIONS because that initializer resolves a ramp for its samples.
const ZARR_COLORMAP_STOPS = 9;

const ZARR_OPTIONS = {
  backgroundColor: "hsl(var(--popover))",
  className: "geolibre-zarr-control",
  collapsed: false,
  defaultClim: [0, 300],
  defaultColormap: [
    "#f7fbff",
    "#deebf7",
    "#c6dbef",
    "#9ecae1",
    "#6baed6",
    "#4292c6",
    "#2171b5",
    "#08519c",
    "#08306b",
  ],
  defaultOpacity: 0.85,
  defaultPickable: false,
  defaultSelector: { band: "prec", month: 1 },
  // The SST entry carries its own settings because the `default*` options above
  // are the CarbonPlan sample's: a -2..35 degree field drawn against a 0-300
  // ramp is a flat wash, and `{ band, month }` names dimensions it does not
  // have. Needs maplibre-gl-components >= 0.28.0, which applies these on select.
  sampleData: [
    { label: "Climate (CarbonPlan)", url: ZARR_SAMPLE_URL },
    {
      label: "Sea surface temperature, monthly (NOAA)",
      url: ZARR_TIME_SERIES_SAMPLE_URL,
      variable: "sst",
      clim: [-2, 32],
      colormap: interpolateRampColors("turbo", ZARR_COLORMAP_STOPS),
      // This store's only non-spatial dimension is `time`, which the Time
      // Slider drives; an empty selector clears the climate sample's.
      selector: {},
    },
  ],
  defaultVariable: "climate",
  fontColor: "hsl(var(--popover-foreground))",
} satisfies ZarrLayerControlOptions;

/**
 * A selector as the Zarr control's types take it. They allow only bare values,
 * but the control hands the selector to the renderer untouched, which reads
 * the explicit `{ selected, type }` form.
 *
 * The copy keeps a caller's later edits to its own entries out of the layer.
 *
 * @param selector - The layer selector.
 * @returns The same object, typed for the control.
 */
function controlSelector(selector: ZarrLayerSelector): Record<string, number | string> {
  return structuredClone(selector) as Record<string, number | string>;
}

let zarrControl: ZarrLayerControl | null = null;
let zarrControlApp: GeoLibreAppAPI | null = null;
let zarrControlMounted = false;
let zarrStoreUnsubscribe: (() => void) | null = null;
const arcgisZarrTemporalUnsubscribes = new Map<string, () => void>();
const restoredArcgisZarrLayerIds = new Set<string>();
let restoredArcgisZarrStoreUnsubscribe: (() => void) | null = null;
/** Cached non-spatial coordinates and decoded time axis per live Zarr layer. */
const zarrLayerDimensions = new Map<
  string,
  { dimensionValues: Record<string, (number | string)[]>; axis: ZarrTimeAxis | null }
>();
/** Pending dimension-context loads per live Zarr layer, settled once coordinates land or fail. */
const pendingZarrDimensionLoads = new Map<string, { promise: Promise<void>; settle: () => void }>();
/** Unwrapped `setSelector` per wrapped ZarrLayer instance (also marks wrapped instances). */
const rawZarrSetSelectors = new WeakMap<
  object,
  (selector: ZarrLayerSelector) => Promise<void> | void
>();
/** Monotonic per-layer selector sequence for ordering waits across programmatic and panel edits. */
const selectorSequence = new Map<string, number>();
/** Latest accepted renderer `setSelector` token per layer, so rejected edits never block saves. */
const rendererSelectorToken = new Map<string, object>();
/** Active selector error banners keyed by layer id, so one layer's success never clears another's. */
const zarrSelectorErrors = new Map<string, string>();
/** Last banner text written by {@link reportZarrSelectorProblem}, to avoid clearing unrelated errors. */
let lastReportedSelectorError: string | null = null;

export function openZarrLayerPanel(app: GeoLibreAppAPI): void {
  void openStandaloneZarrControl(app);
}

/**
 * The host's folder picker for the Zarr panel's "Browse folder" button, and the
 * folders it has opened so far.
 *
 * Reading a folder needs a filesystem API the plugins package does not have
 * (Tauri's `fs`, or the browser's `showDirectoryPicker`), so the app registers
 * one at startup. It stays null where neither exists, and the panel then shows
 * no button at all rather than one that cannot deliver.
 */
let zarrLocalStoreProvider: ZarrLocalStoreProvider | null = null;

/**
 * Readers for the local stores opened so far, keyed by the identifier the layer
 * was added under.
 *
 * A local cube's `url` is not an address, so the Time Slider's usual metadata
 * walk over HTTP has nothing to fetch. Keeping the reader lets
 * {@link registerZarrTemporalAdapter} read the store's CF `units`/`calendar`
 * out of the folder instead, for a layer the *panel* added — where, unlike a
 * programmatic add, the caller has no chance to pass its own context.
 */
const zarrLocalStoreReaders = new Map<string, ZarrDirectoryReader>();

/**
 * Register the host's folder picker for the Zarr panel.
 *
 * @param provider - Opens a folder dialog and returns read access to the chosen
 *   Zarr store, or null when dismissed. Pass null to remove the button.
 */
export function setZarrLocalStoreProvider(
  provider: (() => Promise<ZarrDirectoryReader | null>) | null,
): void {
  if (!provider) {
    zarrLocalStoreProvider = null;
    return;
  }
  zarrLocalStoreProvider = async () => {
    const reader = await provider();
    if (!reader) return null;
    // A reader holds a directory handle — memory, and the capability to read
    // that folder — so drop the ones no layer is using before taking another.
    pruneZarrLocalStoreReaders();
    // Mint the identifier here rather than let the control derive one, so the
    // reader can be filed under the same string the layer will carry.
    const url = localZarrStoreUrl(reader.name);
    zarrLocalStoreReaders.set(url, reader);
    return { name: reader.name, store: new ZarrDirectoryStore(reader), url };
  };
}

/**
 * Forget the folder readers no live Zarr layer is backed by.
 *
 * Run after a layer is removed, and before a new folder is taken: between the
 * two it also covers a folder the user browsed to and then never added, which
 * no layer removal would ever account for.
 */
function pruneZarrLocalStoreReaders(): void {
  if (zarrLocalStoreReaders.size === 0) return;
  const live = new Set(
    useAppStore
      .getState()
      .layers.filter(isZarrControlLayer)
      .map((layer) => layer.sourcePath),
  );
  for (const url of zarrLocalStoreReaders.keys()) {
    if (!live.has(url)) zarrLocalStoreReaders.delete(url);
  }
}

/** Options for {@link addCloudNetcdfLayer}. */
export interface CloudNetcdfLayerOptions {
  /** URL of the kerchunk reference manifest (JSON) for the NetCDF/HDF file. */
  url: string;
  /**
   * Pre-loaded, normalized reference map. When provided, the manifest is not
   * fetched again (avoids a second download of a potentially large manifest).
   */
  refs?: KerchunkRefs;
  /** Variable (array) to render. */
  variable: string;
  /** Slice of each non-spatial dim, e.g. `{ time: { selected: 0, type: "index" } }`. */
  selector?: ZarrLayerSelector;
  /** Color limits `[min, max]`. */
  clim?: [number, number];
  /**
   * A named GeoLibre ramp (e.g. `"viridis"`) or an explicit list of hex colors,
   * matching {@link ZarrRasterLayerOptions.colormap}. An unrecognized name falls
   * back to the renderer's default ramp.
   */
  colormap?: string | string[];
  /** Layer opacity (0-1). */
  opacity?: number;
  /**
   * Explicit spatial bounds `[west, south, east, north]`. Recorded on the layer
   * so "Zoom to layer" and the Metadata panel know where the grid is: the
   * renderer resolves the extent internally and never reports it back, so
   * without this the layer has no bounds the host can fly to.
   */
  bounds?: [number, number, number, number];
  /** Optional request headers (e.g. for authenticated stores). */
  headers?: Record<string, string>;
}

/**
 * Add a Cloud-Optimized NetCDF/HDF5 layer by rendering it through the shared
 * Zarr control with a kerchunk reference store. The reference manifest is
 * fetched and normalized, a {@link KerchunkReferenceStore} resolves each chunk
 * to an HTTP byte range inside the original file, and the store is handed to
 * `ZarrLayerControl.addLayer(url, variable, { store })`. The resulting layer is
 * tracked in the store like any other Zarr layer.
 *
 * @param app The GeoLibre app API.
 * @param options Reference URL, variable, and optional styling/selector.
 * @throws If the Zarr control cannot be mounted, the reference fails to load,
 *   or the control reports that the store or variable failed to load.
 */
export async function addCloudNetcdfLayer(
  app: GeoLibreAppAPI,
  options: CloudNetcdfLayerOptions,
): Promise<void> {
  if (isNativeZarrRenderer(app.getMapRenderer?.())) {
    const refs =
      options.refs ?? (await loadKerchunkReference(options.url, { headers: options.headers }));
    await addNativeArcgisZarrLayer(
      {
        ...options,
        store: new KerchunkReferenceStore(refs, {
          headers: options.headers,
          sourceUrl: options.url,
        }),
      },
      refs,
    );
    return;
  }
  const { ZarrLayerControl: ZarrLayerControlClass } = await getComponentsConstructors();

  zarrControl ??= createZarrControl(ZarrLayerControlClass);
  zarrControlApp = app;
  if (!zarrControlMounted) {
    const added = app.addMapControl(zarrControl, zarrControlPosition);
    if (!added) {
      zarrControl = null;
      zarrControlApp = null;
      throw new Error("Could not add the Zarr control to the map.");
    }
    zarrControlMounted = true;
    // Mounted only to borrow its render path, exactly as addZarrRasterLayer
    // does. ZARR_OPTIONS sets `collapsed: false` for the "open the Zarr panel"
    // flow, so without this the panel unfolds over the map the moment a dialog
    // add lands — on top of the extent the camera has just been flown to.
    zarrControl.hide();
  }

  // The untiled Zarr renderer draws in Web Mercator; switch off globe first
  // (matching the COG raster flow) so the layer paints, on either 2D engine.
  // engine-audit-allow: arcgis-null-map: only 2D maps need this projection guard; null is a no-op.
  ensureMercatorProjection(app.getMap?.() ?? app.getMapboxMap?.());

  const refs =
    options.refs ?? (await loadKerchunkReference(options.url, { headers: options.headers }));
  const store = new KerchunkReferenceStore(refs, {
    headers: options.headers,
    sourceUrl: options.url,
  });

  // The control is a module-level singleton and may have been torn down (set to
  // null on plugin deactivation) during the await above.
  if (!zarrControl) {
    throw new Error("The Zarr control was removed while loading the reference.");
  }

  // Success is tracked by the control's "layeradd" event (see createZarrControl),
  // which adds the layer to the store. We intentionally do not read
  // getState().error here: the control is shared, so the error may be stale from
  // a prior operation, and addLayer resolves before async chunk loading finishes.
  // Queued with every other programmatic add, because the event carries no
  // correlation id: overlapping adds would each latch onto the other's event.
  const control = zarrControl;
  await queueZarrAdd(async () => {
    // The same event names the new layer, which the temporal registration below
    // needs so this add's own references reach the time-axis lookup.
    let addedLayerId: string | null = null;
    let failure: string | null = null;
    const captureLayerId: ZarrLayerEventHandler = (event) => {
      if (event.layerId) addedLayerId = event.layerId;
    };
    // The control reports a failed load by emitting "error" rather than
    // rejecting. Listening only while this add runs (the queue keeps adds from
    // overlapping) scopes the failure to this request.
    const captureError: ZarrLayerEventHandler = (event) => {
      failure = event.error ?? null;
    };
    control.on("layeradd", captureLayerId);
    control.on("error", captureError);
    // Claim this add, so the shared handler leaves the adapter to us.
    const endAdd = beginProgrammaticZarrAdd(options.url);
    try {
      await control.addLayer(options.url, options.variable, {
        store,
        zarrVersion: 2,
        // Never undefined. The control reads a missing selector as "use mine",
        // and its own is the CarbonPlan sample's `{ band, month }` (or whatever
        // the panel last used), which a NetCDF cube does not have: the renderer
        // then throws "selector 'band', 'month' does not name a dimension" and
        // the layer never draws.
        selector: controlSelector(options.selector ?? {}),
        clim: options.clim,
        colormap: resolveZarrColormap(options.colormap),
        opacity: options.opacity,
        bounds: options.bounds,
      });
    } finally {
      control.off("layeradd", captureLayerId);
      control.off("error", captureError);
      endAdd();
    }

    // Without a layer the add failed, whether or not the control said why, so
    // reject and let the dialog show the error instead of closing as if the
    // add succeeded.
    if (!addedLayerId) {
      throw new Error(failure ?? "Failed to add the NetCDF layer.");
    }

    // The references carry the coordinate attributes inline, which is the only
    // way to read a NetCDF cube's CF units: its `url` names the kerchunk
    // manifest, not a Zarr store whose metadata documents could be walked.
    // Session-only, as for addZarrRasterLayer: never on the layer record.
    registerZarrHeaders(addedLayerId, options.headers);
    void registerZarrTemporalAdapter(addedLayerId, options.url, {
      refs,
      headers: options.headers,
    });
    // Record the extent on the layer itself. The control accepts `bounds` as a
    // render hint but does not always carry it back on the "layeradd" event,
    // and the renderer never reports the extent it resolved — so without this
    // write the Layers panel's "Zoom to layer" has nothing to fly to.
    if (options.bounds) applyZarrLayerBounds(addedLayerId, options.bounds);
    // The url names a kerchunk manifest, not a Zarr store: record that, so a
    // reopened project reads it through the references again
    // (restoreZarrLayers) instead of asking the manifest URL for Zarr metadata.
    const added = useAppStore.getState().layers.find((item) => item.id === addedLayerId);
    if (added) {
      useAppStore.getState().updateLayer(addedLayerId, {
        source: { ...added.source, kerchunk: true },
      });
    }
  });

  // Unlike openZarrLayerPanel, the dialog-based flow intentionally leaves the
  // Zarr control collapsed/hidden: the layer is managed from the layer and
  // style panels. Users can still open the Zarr panel from the menu to tweak
  // colormap/clim.
}

/**
 * Write a layer's spatial extent onto its store record, so the Layers panel's
 * "Zoom to layer" and the Metadata panel can read it back.
 *
 * @param layerId The layer added by the Zarr control.
 * @param bounds `[west, south, east, north]`.
 */
function applyZarrLayerBounds(layerId: string, bounds: [number, number, number, number]): void {
  const store = useAppStore.getState();
  const layer = store.layers.find((item) => item.id === layerId);
  if (!layer) return;
  store.updateLayer(layerId, {
    source: { ...layer.source, bounds },
    metadata: { ...layer.metadata, bounds },
  });
}

/** Options for {@link addZarrRasterLayer}. */
export interface ZarrRasterLayerOptions {
  /** URL of a plain Zarr store (v2/v3). Anything else is read through `store`. */
  url: string;
  /** Layer name shown in the Layers panel. Defaults to `<store> - <variable>`. */
  name?: string;
  /** Array/variable to render. Required: the renderer cannot guess it. */
  variable: string;
  /** Slice of each non-spatial dim, e.g. `{ time: { selected: 0, type: "index" } }`. */
  selector?: ZarrLayerSelector;
  /** Color limits `[min, max]`. */
  clim?: [number, number];
  /**
   * A named GeoLibre ramp (e.g. `"viridis"`) or an explicit list of hex colors.
   * An unrecognized name falls back to the default ramp, as `addCogLayer` does.
   */
  colormap?: string | string[];
  /** Layer opacity (0-1). */
  opacity?: number;
  /** Zarr metadata version. Defaults to the renderer's detection. */
  zarrVersion?: 2 | 3;
  /** CRS of the store for built-in projections, e.g. `"EPSG:32633"`. */
  crs?: string;
  /** proj4 definition for a CRS the renderer does not know built-in. */
  proj4?: string;
  /** Explicit spatial bounds `[xMin, yMin, xMax, yMax]` in the store's CRS. */
  bounds?: [number, number, number, number];
  /** Override the names of the spatial dimensions when they are not lat/lon. */
  spatialDimensions?: { lat?: string; lon?: string };
  /** Request headers for an authenticated store. */
  headers?: Record<string, string>;
  /** Insert the new layer directly beneath this layer. */
  beforeLayerId?: string | null;
  /**
   * A zarrita `Readable` to read the store through, instead of fetching `url`.
   * With one supplied, `url` is only an identifier (see
   * {@link localZarrStoreUrl}): it names the layer and keys the control's state,
   * and is never requested. This is how a Zarr store on local disk renders.
   */
  store?: ZarrReadableStore;
  /**
   * Read `url` as an Icechunk repository rather than a plain Zarr store. The
   * repository is opened on `branch` (default `"main"`) and handed to the
   * renderer as its `store`, and the layer is recorded under
   * {@link icechunkLayerUrl}, so saving, restoring and the Time Slider work as
   * for a repository added from the STAC panel. Ignored when `store` is given.
   */
  icechunk?: ZarrIcechunkOptions;
  /**
   * Read the CF `units`/`calendar` of a coordinate, for a store the Time Slider
   * cannot look up over HTTP (again: a local folder). Consulted in place of the
   * metadata walk when the layer turns out to have a time axis.
   */
  readTimeAttributes?: ZarrTimeAttributesReader;
  /**
   * The lowest zoom the renderer fetches at. It is set on the renderer as soon as
   * the layer is on the map, before its metadata loads, so a view zoomed out while
   * the layer initializes cannot start a whole-globe read.
   */
  minZoom?: number;
}

/** Which snapshot of an Icechunk repository to read. */
export interface ZarrIcechunkOptions {
  /** The branch to read. Defaults to `"main"`. */
  branch?: string;
}

/** The minimum of zarrita's `Readable` that the renderer calls. */
export interface ZarrReadableStore {
  get(key: string): Promise<Uint8Array | undefined>;
}

/** Capture the source and project that asynchronous Zarr work may update. */
function zarrLayerOwnership(layer: GeoLibreLayer | undefined): () => boolean {
  const generation = useAppStore.getState().projectGeneration;
  const id = layer?.id;
  const url = layer?.source.url;
  const variable = layer?.source.variable;
  return () => {
    const state = useAppStore.getState();
    return (
      state.projectGeneration === generation &&
      state.layers.some(
        (current) =>
          current.id === id &&
          current.type === "zarr" &&
          current.source.url === url &&
          current.source.variable === variable,
      )
    );
  };
}

/**
 * Reads one coordinate's CF time attributes out of a store's own metadata.
 *
 * @param dimension - The coordinate's name, e.g. `"time"`.
 * @returns Its `units`/`calendar`, or null when it declares neither.
 */
export type ZarrTimeAttributesReader = (dimension: string) => Promise<ZarrTimeAttributes | null>;

/**
 * Add a Zarr layer through GeoLibre's own `@carbonplan/zarr-layer` instance and
 * mirror it into the layer store, without opening the Zarr panel.
 *
 * This is the Zarr counterpart of `app.addCogLayer`: the host owns the
 * renderer, so an external plugin does not bundle a second copy of
 * `@carbonplan/zarr-layer` (plus its numcodecs WASM) and does not have to add a
 * raw MapLibre custom layer whose paint the Style panel cannot reach
 * (opengeos/GeoLibre#1445).
 *
 * `crs`/`proj4` are forwarded to the renderer, which reprojects on the GPU, so a
 * store in a projected CRS (a national grid on `EPSG:32633`, say) lands in the
 * right place instead of being read as WGS84.
 *
 * The Zarr control is mounted hidden when this is the first Zarr layer, so the
 * user does not get a map button they never asked for; a panel they already
 * opened is left alone.
 *
 * @param app The GeoLibre app API.
 * @param options Store URL, variable, and optional styling/CRS/selector.
 * @returns The new layer's id (the Layers-panel entry and the native layer id).
 * @throws If the control cannot be mounted, `variable` is missing, or the store
 *   fails to load.
 */
export async function addZarrRasterLayer(
  app: GeoLibreAppAPI,
  options: ZarrRasterLayerOptions,
): Promise<string> {
  const url = options.url?.trim();
  if (!url) {
    throw new Error("A Zarr store URL is required.");
  }
  // The control renders `state.variable` and reports "Please enter a variable
  // name" on its (hidden) panel when it is empty, so fail here with a message
  // that names the option instead.
  const variable = options.variable?.trim();
  if (!variable) {
    throw new Error("A Zarr variable is required (pass options.variable).");
  }

  let layerUrl = url;
  // A repository add waits on the repository open and then on the add queue; a
  // project opened during either wait must not receive the previous project's
  // layer. Plain-URL adds keep their existing behavior.
  let assertSameProject = () => {};
  // `icechunk: null` reads as absent, as every other optional option does.
  if (options.icechunk != null && !options.store) {
    const generation = useAppStore.getState().projectGeneration;
    assertSameProject = () => {
      if (useAppStore.getState().projectGeneration !== generation) {
        throw new Error("The project changed while the Icechunk layer was being added.");
      }
    };
    const repository = await icechunkRepositoryOptions(url, options.icechunk, options.headers);
    assertSameProject();
    options = { ...options, ...repository };
    layerUrl = repository.url;
  }

  if (isNativeZarrRenderer(app.getMapRenderer?.()))
    return addNativeArcgisZarrLayer({ ...options, url: layerUrl, variable });
  return queueZarrAdd(() => {
    assertSameProject();
    return addZarrLayerExclusively(app, options, layerUrl, variable);
  });
}

/**
 * Open the Icechunk repository a programmatic add names, and the layer options
 * that read it: the store, the branch-qualified layer URL, and the Time
 * Slider's attribute reader (opengeos/GeoLibre#3831).
 *
 * @param url The repository's HTTP(S) URL.
 * @param icechunk The branch to read, `"main"` when omitted.
 * @param headers Request headers, which the repository reader cannot send.
 * @returns The options to merge over the caller's.
 * @throws If the URL is not HTTP(S), the branch is empty, headers were given, or
 *   the repository does not open.
 */
async function icechunkRepositoryOptions(
  url: string,
  icechunk: ZarrIcechunkOptions,
  headers: Record<string, string> | undefined,
): Promise<Required<Pick<ZarrRasterLayerOptions, "url" | "store" | "readTimeAttributes">>> {
  // Untyped JS plugins call this too: a bare string such as "dev" would
  // otherwise read `main` silently.
  if (typeof icechunk !== "object") {
    throw new Error('The icechunk option must be an object, such as { branch: "main" }.');
  }
  // A saved layer URL (`<repository>#icechunk=<branch>`) names its own branch:
  // it is used when none is given, and a different one is refused rather than
  // silently mixed up.
  const saved = url.includes("#icechunk=") ? parseIcechunkLayerUrl(url) : null;
  const repository = saved?.url ?? url.split("#")[0];
  if (!/^https?:\/\//i.test(repository)) {
    throw new Error("An Icechunk repository requires an HTTP(S) URL.");
  }
  // A null branch means the default; other non-strings are refused.
  const requested: unknown = icechunk.branch ?? saved?.branch ?? DEFAULT_ICECHUNK_BRANCH;
  if (typeof requested !== "string") throw new Error("An Icechunk branch must be a string.");
  const branch = requested.trim();
  if (!branch) throw new Error("An Icechunk branch must not be empty.");
  if (saved && saved.branch !== branch) {
    throw new Error(
      `The URL names Icechunk branch "${saved.branch}" but the icechunk option names "${branch}".`,
    );
  }
  // The repository reader fetches without them, so a private repository would
  // fail with a confusing 403 rather than this message.
  if (headers && Object.keys(headers).length) {
    throw new Error("Request headers are not supported for an Icechunk repository.");
  }
  // Logged with its cause for the Diagnostics panel, as the STAC panel does.
  const store = await openIcechunkStore(repository, branch).catch((error: unknown) => {
    throw repositoryOpenError(error, `The Icechunk repository ${repository} could not be opened.`);
  });
  return {
    // The url is only an identifier once a store is supplied; it carries the
    // branch so two branches of one repository are two layers, and so a saved
    // project reopens the repository (resolveZarrStore parses it back).
    url: icechunkLayerUrl(repository, branch),
    // The renderer's `get(key: string)` takes the reader's rooted keys: zarrita
    // addresses keys absolutely, as the STAC panel relies on too.
    store,
    readTimeAttributes: icechunkTimeAttributesReader(store),
  };
}

async function addNativeArcgisZarrLayer(
  options: ZarrRasterLayerOptions,
  refs?: KerchunkRefs,
): Promise<string> {
  const id = crypto.randomUUID();
  const layer = createZarrStoreLayer(id, {
    id,
    url: options.url,
    variable: options.variable,
    name: options.name,
    selector: options.selector && controlSelector(options.selector),
    clim: options.clim ?? [0, 1],
    colormap: resolveZarrColormap(options.colormap) ?? interpolateRampColors("viridis", 256),
    opacity: options.opacity ?? 1,
    crs: options.crs,
    proj4: options.proj4,
    bounds: options.bounds,
  });
  layer.source = {
    ...layer.source,
    // Local NetCDF refs inline the entire decoded raster. Keep those in the
    // session store so saving a project cannot embed megabytes of base64 data.
    ...(refs && !options.url.startsWith("local:") ? { kerchunkRefs: refs } : {}),
    spatialDimensions: options.spatialDimensions,
    ...(options.minZoom !== undefined ? { minZoom: options.minZoom } : {}),
  };
  // Headers are credentials: keep them in the session map the renderer reads,
  // never on `layer.source`, which is saved and shared with the project.
  registerZarrHeaders(id, options.headers);
  if (options.store) {
    const dispose = registerZarrStore(id, options.store);
    const ownsLayer = zarrLayerOwnership(layer);
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (
        state.layers === previous.layers &&
        state.projectGeneration === previous.projectGeneration
      )
        return;
      if (!ownsLayer()) {
        dispose();
        unsubscribe();
      }
    });
  }
  useAppStore.getState().addLayer(layer, options.beforeLayerId);
  trackRestoredArcgisZarrLayer(id);
  void registerZarrTemporalAdapter(id, options.url, {
    refs,
    headers: options.headers,
    ...(options.readTimeAttributes ? { readAttributes: options.readTimeAttributes } : {}),
  }).then((registered) => {
    if (!registered) restoredArcgisZarrLayerIds.delete(id);
  });
  return id;
}

function trackRestoredArcgisZarrLayer(layerId: string): void {
  restoredArcgisZarrLayerIds.add(layerId);
  if (restoredArcgisZarrStoreUnsubscribe) return;
  restoredArcgisZarrStoreUnsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.layers === previous.layers) return;
    if (state.projectGeneration !== previous.projectGeneration) restoredArcgisZarrLayerIds.clear();
    const currentIds = new Set(state.layers.map((layer) => layer.id));
    for (const id of restoredArcgisZarrLayerIds) {
      if (!currentIds.has(id)) restoredArcgisZarrLayerIds.delete(id);
    }
    if (restoredArcgisZarrLayerIds.size) return;
    restoredArcgisZarrStoreUnsubscribe?.();
    restoredArcgisZarrStoreUnsubscribe = null;
  });
}

// One add at a time: see the queue comment on queueZarrAdd.
let zarrAddQueue: Promise<void> = Promise.resolve();

/**
 * Run a Zarr add exclusively.
 *
 * The Zarr control is a shared singleton whose url/variable live in one state
 * slot, and its `layeradd` event carries no correlation id, so two overlapping
 * adds would each see the other's event and could return (and then patch, or
 * resolve the time axis of) the wrong layer. **Every** programmatic add goes
 * through here — both `addZarrRasterLayer` and `addCloudNetcdfLayer`, which
 * would otherwise overlap each other even for the same store. A failed add must
 * not break the chain.
 *
 * @param run - The add to run once the queue drains.
 * @returns Whatever the add resolves to.
 */
function queueZarrAdd<T>(run: () => Promise<T>): Promise<T> {
  const result = zarrAddQueue.then(run);
  zarrAddQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function addZarrLayerExclusively(
  app: GeoLibreAppAPI,
  options: ZarrRasterLayerOptions,
  url: string,
  variable: string,
): Promise<string> {
  const { ZarrLayerControl: ZarrLayerControlClass } = await getComponentsConstructors();

  zarrControl ??= createZarrControl(ZarrLayerControlClass);
  zarrControlApp = app;
  if (!zarrControlMounted) {
    const added = app.addMapControl(zarrControl, zarrControlPosition);
    if (!added) {
      zarrControl = null;
      zarrControlApp = null;
      throw new Error("Could not add the Zarr control to the map.");
    }
    zarrControlMounted = true;
    // Mounted only to borrow its render path — keep it out of sight.
    zarrControl.hide();
  }

  // Zarr renders correctly in globe (proj4js reprojects on the GPU), so — unlike the
  // COG/deck.gl path — do not force Mercator here. This keeps addZarrLayer consistent
  // with the Add Data → Zarr panel, which never switched projection. See #1466.

  const control = zarrControl;
  const headers = options.headers;

  let addedLayerId: string | null = null;
  let failure: string | null = null;
  const handleLayerAdd: ZarrLayerEventHandler = (event) => {
    if (!event.layerId) return;
    addedLayerId = event.layerId;
    // The control emits this synchronously after `map.addLayer`, before the
    // renderer's metadata (and so its first fetch, gated on `minZoom`) loads.
    if (options.minZoom !== undefined) {
      const renderer = control.getLayersMap().get(event.layerId) as
        | { minZoom?: unknown }
        | undefined;
      if (renderer) renderer.minZoom = options.minZoom;
    }
  };
  const handleError: ZarrLayerEventHandler = (event) => {
    failure = event.error ?? null;
  };

  control.on("layeradd", handleLayerAdd);
  control.on("error", handleError);
  // Claim this add, so the shared `layeradd` handler leaves the adapter to the
  // registration below, which knows both the layer id and these headers.
  const endAdd = beginProgrammaticZarrAdd(url);
  try {
    // The control awaits its own load before resolving and reports failure by
    // emitting "error" rather than rejecting, so both outcomes are already
    // recorded above by the time this returns.
    await control.addLayer(url, variable, {
      // Never undefined: see addCloudNetcdfLayer.
      selector: controlSelector(options.selector ?? {}),
      clim: options.clim,
      colormap: resolveZarrColormap(options.colormap),
      opacity: options.opacity,
      ...(options.store ? { store: options.store } : {}),
      zarrVersion: options.zarrVersion,
      crs: options.crs,
      proj4: options.proj4,
      bounds: options.bounds,
      spatialDimensions: options.spatialDimensions,
      ...(headers && Object.keys(headers).length > 0
        ? { transformRequest: (requestUrl: string) => ({ url: requestUrl, headers }) }
        : {}),
    });
  } finally {
    control.off("layeradd", handleLayerAdd);
    control.off("error", handleError);
    endAdd();
  }

  if (!addedLayerId) {
    throw new Error(failure ?? "Failed to add the Zarr layer.");
  }

  // A cube with a time axis becomes drivable by the Time Slider. Registered
  // here rather than from the shared `layeradd` handler so this add's own
  // headers reach the metadata lookup even when another add of the same store
  // overlaps it (opengeos/GeoLibre#1448 review).
  // Remembered for the session (never on the layer record) so the ArcGIS
  // renderer can still authenticate this layer after a renderer swap.
  registerZarrHeaders(addedLayerId, headers);
  void registerZarrTemporalAdapter(addedLayerId, url, {
    headers,
    ...(options.readTimeAttributes ? { readAttributes: options.readTimeAttributes } : {}),
  });

  // `createZarrLayerAddHandler` has already mirrored the layer into the store
  // (the control emits "layeradd" synchronously) along with the spatial
  // reference the renderer resolved, so only the fields the caller alone knows
  // are left to apply.
  const store = useAppStore.getState();
  const patch: Partial<GeoLibreLayer> = {};
  const name = options.name?.trim();
  if (name) patch.name = name;
  // The control has put the layer on top. A layer of the project gives it its place in the list;
  // any other id is a layer of the basemap's style, which the map looks up.
  const { beforeLayerId } = options;
  const target = beforeLayerId
    ? store.layers.find((entry) => entry.id === beforeLayerId && entry.id !== addedLayerId)
    : undefined;
  if (beforeLayerId && !target) patch.beforeId = beforeLayerId;
  if (options.minZoom !== undefined) {
    const layer = store.layers.find((entry) => entry.id === addedLayerId);
    if (layer) patch.source = { ...layer.source, minZoom: options.minZoom };
  }
  if (Object.keys(patch).length > 0) {
    store.updateLayer(addedLayerId, patch);
  }
  if (target) {
    const targetGroupId =
      target.groupId && store.layerGroups.some((group) => group.id === target.groupId)
        ? target.groupId
        : null;
    store.moveLayerToGroup(addedLayerId, targetGroupId, beforeLayerId);
  }

  return addedLayerId;
}

/** Maximum time to wait for a layer's initial dimension load before falling back to raw selector. */
const ZARR_DIMENSION_WAIT_TIMEOUT_MS = 10_000;

/** Whether `selector` contains any non-index entry that needs coordinate context to resolve. */
function selectorNeedsDimensionContext(selector: Record<string, unknown>): boolean {
  for (const entry of Object.values(selector)) {
    if (entry === null || entry === undefined) continue;
    if (typeof entry === "object" && !Array.isArray(entry)) {
      if ((entry as { type?: string }).type !== "index") return true;
      continue;
    }
    return true;
  }
  return false;
}

/** Non-spatial dimension names reported by a loaded `@carbonplan/zarr-layer` 0.13 instance. */
function zarrSelectableDimensions(instance: unknown): Set<string> | null {
  const dimIndices = (
    instance as { regionRenderer?: { dimIndices?: Record<string, unknown> } | null } | undefined
  )?.regionRenderer?.dimIndices;
  if (!dimIndices || Object.keys(dimIndices).length === 0) return null;
  return new Set(Object.keys(dimIndices).filter((name) => name !== "lat" && name !== "lon"));
}

/** Settle and drop a pending dimension-context load entry. */
function settlePendingZarrDimensionLoad(
  layerId: string,
  entry?: { promise: Promise<void>; settle: () => void },
): void {
  const current = pendingZarrDimensionLoads.get(layerId);
  if (entry) {
    if (current === entry) pendingZarrDimensionLoads.delete(layerId);
    entry.settle();
    return;
  }
  if (!current) return;
  pendingZarrDimensionLoads.delete(layerId);
  current.settle();
}

/**
 * Wait for a layer's initial dimension load when `selector` needs coordinate
 * context. Returns `false` if the wait timed out while loading is still pending.
 */
async function waitForZarrDimensionContext(
  layerId: string,
  selector: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (zarrLayerDimensions.has(layerId)) return true;
  const pending = pendingZarrDimensionLoads.get(layerId);
  if (!pending || !selectorNeedsDimensionContext(selector)) return true;
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ready);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };
    const timer = setTimeout(() => finish(false), ZARR_DIMENSION_WAIT_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.promise.then(
      () => finish(true),
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Rewrite bare numeric arrays in a `queryData` selector to explicit index
 * arrays, resolving each member value-first before falling back to an index.
 */
function resolveQueryArraySelector(
  selector: Selector,
  dimensionValues: Record<string, ReadonlyArray<number | string> | undefined>,
): Selector {
  let changed = false;
  const next: Selector = { ...selector };
  for (const [dimension, entry] of Object.entries(selector)) {
    const raw = dimensionValues[dimension];
    if (!raw || raw.length === 0 || !Array.isArray(entry) || entry.length === 0) continue;
    if (!entry.every((value): value is number => typeof value === "number")) continue;
    const indices: number[] = [];
    let allMatchedValue = true;
    let allResolved = true;
    for (const value of entry) {
      const valueIndex = Number.isFinite(value) ? raw.indexOf(value) : -1;
      if (valueIndex >= 0) {
        indices.push(valueIndex);
      } else if (Number.isInteger(value) && value >= 0 && value < raw.length) {
        allMatchedValue = false;
        indices.push(value);
      } else {
        allResolved = false;
        break;
      }
    }
    if (!allMatchedValue && allResolved) {
      next[dimension] = { selected: indices, type: "index" };
      changed = true;
    }
  }
  return changed ? next : selector;
}

/** Drop cached selector/dimension state for a removed Zarr layer. */
function cleanupZarrLayerState(layerId: string, clearError = true): void {
  zarrLayerDimensions.delete(layerId);
  selectorSequence.delete(layerId);
  rendererSelectorToken.delete(layerId);
  settlePendingZarrDimensionLoad(layerId);
  if (clearError) clearZarrSelectorProblem(layerId);
}

/**
 * Re-select the non-spatial dimensions of a live Zarr layer, e.g. to step a
 * plugin's own time slider through `{ time: { selected: n, type: "index" } }`
 * without rebuilding the layer.
 *
 * The renderer keeps the fetched chunks, so this is much cheaper than removing
 * and re-adding the layer. The new selector is written back to the store layer
 * so the Metadata panel and the project file show what is on screen.
 *
 * @param layerId A layer id returned by {@link addZarrRasterLayer}.
 * @param selector The dimension selector, e.g. `{ time: { selected: 3, type: "index" } }`.
 * @returns True when the current project layer accepted and saved the selector,
 *   false when that layer is absent, rejected the selector, or was replaced
 *   while the renderer updated.
 */
export async function setZarrLayerSelector(
  layerId: string,
  selector: ZarrLayerSelector,
): Promise<boolean> {
  const ownsLayer = zarrLayerOwnership(
    useAppStore.getState().layers.find((layer) => layer.id === layerId),
  );
  const native =
    isNativeZarrRenderer(useAppStore.getState().primaryRenderer) &&
    useAppStore.getState().layers.some((layer) => layer.id === layerId && layer.type === "zarr");
  let instance = zarrControl?.getLayersMap().get(layerId) as
    | { setSelector?: (selector: ZarrLayerSelector) => Promise<void> | void }
    | undefined;
  if (!native && (!instance || typeof instance.setSelector !== "function")) return false;

  // Claim the sequence before any wait so an older queued update cannot
  // overtake a newer update that did not need to wait for coordinates.
  const sequence = (selectorSequence.get(layerId) ?? 0) + 1;
  selectorSequence.set(layerId, sequence);

  // Keep the caller's own entries out of the renderer and the project record.
  let applied = structuredClone(selector);
  if (!native) {
    if (!zarrLayerDimensions.has(layerId) && pendingZarrDimensionLoads.has(layerId)) {
      const ready = await waitForZarrDimensionContext(layerId, applied);
      if (!ready || !ownsLayer() || selectorSequence.get(layerId) !== sequence) return false;
      instance = zarrControl?.getLayersMap().get(layerId) as
        | { setSelector?: (selector: ZarrLayerSelector) => Promise<void> | void }
        | undefined;
      if (!instance || typeof instance.setSelector !== "function") return false;
    }
    const context = zarrLayerDimensions.get(layerId);
    const selectable = zarrSelectableDimensions(instance);
    if (context || selectable) {
      const { selector: resolved, unresolved } = resolveZarrSelector(
        applied,
        context?.dimensionValues,
        context?.axis ?? null,
        selectable,
      );
      if (unresolved.length > 0) {
        reportZarrSelectorProblem(layerId, unresolved, applied);
        return false;
      }
      if (resolved) applied = resolved;
    }
  }
  const token = {};
  rendererSelectorToken.set(layerId, token);
  const rawSetSelector = instance
    ? (rawZarrSetSelectors.get(instance) ?? instance.setSelector?.bind(instance))
    : undefined;
  await rawSetSelector?.(applied);
  if (!ownsLayer() || rendererSelectorToken.get(layerId) !== token) return false;

  const store = useAppStore.getState();
  const layer = store.layers.find((item) => item.id === layerId);
  if (layer) {
    store.updateLayer(layerId, {
      source: { ...layer.source, selector: applied },
      metadata: { ...layer.metadata, selector: applied },
    });
  }
  clearZarrSelectorProblem(layerId);
  return true;
}

/**
 * The variable a store Zarr layer renders, e.g. `"sst"`.
 *
 * @param layerId - The layer id.
 * @returns The variable name, or undefined when the layer is gone.
 */
function zarrLayerVariable(layerId: string): string | undefined {
  const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
  const variable = layer?.source.variable;
  return typeof variable === "string" ? variable : undefined;
}

/**
 * Read the data values of a live Zarr layer under a GeoJSON geometry: a `Point`
 * for click-to-value, a `Polygon`/`MultiPolygon` for region statistics.
 *
 * The read side of {@link setZarrLayerSelector}, and the reason a plugin does
 * not need its own zarrita point reader: the renderer already holds the store's
 * grid, so it does the CRS reprojection and fill-value masking itself. Pass a
 * WGS84 `[lng, lat]` straight from a map click; the returned `coordinates` are
 * in the store's **source** CRS (Web Mercator meters for EPSG:3857, degrees for
 * EPSG:4326, source units for a custom proj4 dataset).
 *
 * The renderer answers with empty value arrays rather than an error when the
 * geometry falls outside the store's grid, or when the layer has not finished
 * loading its first chunks — so a query fired immediately after the add can
 * come back empty even though the id is live. An aborted query rejects.
 *
 * `selector` scopes the read only: the layer keeps rendering the slice it is on,
 * so an Identify readout for another time leaves the map alone. Moving the
 * display is {@link setZarrLayerSelector}'s job.
 *
 * @param layerId A layer id returned by {@link addZarrRasterLayer} (or a layer
 *   the Zarr panel added).
 * @param geometry The query geometry, in WGS84.
 * @param selector Dimensions to read instead of the layer's current selector,
 *   e.g. `{ time: { selected: 12, type: "index" } }`. Omit to read the slice on screen.
 * @param options `signal` to cancel the read, `includeSpatialCoordinates` to
 *   drop the per-pixel coordinate arrays (default: included).
 * @returns The renderer's result, or null when there is no live Zarr layer with
 *   that id (the counterpart of {@link setZarrLayerSelector} returning false).
 */
export async function queryZarrLayer(
  layerId: string,
  geometry: QueryGeometry,
  selector?: Selector,
  options?: QueryOptions,
): Promise<QueryResult | null> {
  let instance = zarrControl?.getLayersMap().get(layerId) as
    | Pick<ZarrLayer, "queryData">
    | undefined;
  if (!instance || typeof instance.queryData !== "function") return null;

  let querySelector = selector;
  if (selector) {
    const ready = await waitForZarrDimensionContext(layerId, selector, options?.signal);
    if (!ready) {
      throw new Error("Timed out waiting for Zarr layer dimension coordinates.");
    }
    instance = zarrControl?.getLayersMap().get(layerId) as Pick<ZarrLayer, "queryData"> | undefined;
    if (!instance || typeof instance.queryData !== "function") return null;
    const context = zarrLayerDimensions.get(layerId);
    if (context) {
      const { selector: resolved } = resolveZarrSelector(
        selector as ZarrLayerSelector,
        context.dimensionValues,
        context.axis,
      );
      querySelector = resolveQueryArraySelector(
        (resolved as Selector | null) ?? selector,
        context.dimensionValues,
      );
    }
  }
  return instance.queryData(geometry, querySelector, options);
}
// ----- Zarr time axis --------------------------------------------------------
// A Zarr cube's time is an internal dimension, so the Time Slider drives it
// through a temporal adapter (see `temporal-layers.ts`) rather than by filtering
// features or swapping sources. Registration is best-effort and silent: a store
// with no time axis simply never becomes bindable.

/**
 * What resolving a new layer's time axis needs but the `layeradd` event does not
 * carry: an authenticated store's request headers, and — for a layer whose `url`
 * is not something the metadata walk can fetch — a way to read the coordinate
 * attributes anyway. Cloud-Optimized NetCDF supplies the kerchunk references
 * whose inline `.zattrs` hold them (its `url` names the manifest); a store on
 * local disk supplies a reader over the folder.
 */
interface ZarrTemporalContext {
  headers?: Record<string, string>;
  refs?: KerchunkRefs;
  readAttributes?: ZarrTimeAttributesReader;
  /**
   * Drop the layer when a selector value matches nothing on a decoded time
   * axis. Set only for a layer the user just added in the Zarr panel, so a
   * failed selector leaves the panel's error instead of an empty layer row.
   * Never set for a restored project layer, which must not vanish on open, nor
   * for a programmatic add (`addZarrRasterLayer`, `addCloudNetcdfLayer`, used
   * by STAC, dynamical and the NetCDF dialog), whose caller keeps using the id
   * it was given.
   */
  removeIfUnmatched?: boolean;
}

/**
 * Store URLs with a programmatic add in flight, refcounted.
 *
 * The `layeradd` event carries no correlation token, so a handler firing for one
 * add cannot tell which caller's headers or references belong to it — and two
 * adds of the *same* URL can overlap, because `addCloudNetcdfLayer` runs off
 * `addZarrRasterLayer`'s queue. Rather than guess, the shared handler skips any
 * layer whose URL has a programmatic add running: those callers know both the
 * layer id and their own context, and register the adapter themselves once the
 * add resolves. Only the Zarr panel's own adds (which have no context to get
 * wrong) are registered by the handler.
 */
const programmaticZarrAdds = new Map<string, number>();

/** Mark a programmatic add in flight, returning a disposer for its `finally`. */
function beginProgrammaticZarrAdd(url: string): () => void {
  programmaticZarrAdds.set(url, (programmaticZarrAdds.get(url) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (programmaticZarrAdds.get(url) ?? 1) - 1;
    if (remaining > 0) programmaticZarrAdds.set(url, remaining);
    else programmaticZarrAdds.delete(url);
  };
}

// How long to wait for `@carbonplan/zarr-layer` to finish loading its coordinate
// arrays. `addLayer` resolves once the store's metadata is read, but the
// dimension values land a moment later, so the read polls rather than assuming.
const ZARR_DIMENSION_POLL_MS = 250;
const ZARR_DIMENSION_ATTEMPTS = 24;
// Store reads of the coordinates a layer may try before giving up: a failed
// read is retried on the next poll, but a store that cannot be read should not
// be fetched on every one.
const ZARR_DIMENSION_STORE_READS = 3;

/** Where `@carbonplan/zarr-layer` keeps the coordinate values it loaded. */
interface ZarrDimensionCache {
  dimensionValues?: Record<string, (number | string)[]>;
}

/**
 * The raw non-spatial coordinate values `@carbonplan/zarr-layer` loaded for a
 * layer.
 *
 * The renderer's coordinate cache is **not** part of the package's public type
 * surface: from 0.13 it lives on the layer's private `regionRenderer` (created
 * when the layer loads), and fills only for dimensions whose selector names a
 * value, so an index selector (`{ time: { selected: 0, type: "index" } }`) or
 * omitted dimension leaves that axis out. Once the renderer exists and any
 * non-spatial dimension is missing from its cache, the coordinates are read
 * from the store the renderer opened (its private `zarrStore.store`, or the
 * layer's own when that is missing), as the globe renderers do.
 * `tests/zarr-time-axis.test.ts` checks that the installed package still keeps
 * `regionRenderer`, `zarrStore`, `dimensionValues`, `dimIndices`, and
 * `this.store =`, so a move shows up in CI rather than as a missing binding.
 *
 * @param layerId - A live Zarr layer id.
 * @param onAttributes - Receives each coordinate's attributes when the values
 *   are read from the store rather than from the renderer's cache.
 * @returns The coordinate values, or null when the layer went away or loaded none.
 */
async function readZarrDimensionValues(
  layerId: string,
  onAttributes?: (dimension: string, attributes: Record<string, unknown>) => void,
): Promise<Record<string, (number | string)[]> | null> {
  if (isNativeZarrRenderer(useAppStore.getState().primaryRenderer)) {
    const layer = useAppStore.getState().layers.find((layer) => layer.id === layerId);
    return layer ? readNativeZarrDimensions(layer, undefined, onAttributes) : null;
  }
  let storeReads = 0;
  for (let attempt = 0; attempt < ZARR_DIMENSION_ATTEMPTS; attempt += 1) {
    const instance = zarrControl?.getLayersMap().get(layerId) as
      | (ZarrDimensionCache & {
          regionRenderer?:
            | (ZarrDimensionCache & {
                dimIndices?: Record<string, unknown>;
              })
            | null;
          zarrStore?: { store?: AsyncReadable } | null;
        })
      | undefined;
    if (!instance) return null;
    if (!("dimensionValues" in instance) && !("regionRenderer" in instance)) return null;
    if ("dimensionValues" in instance) {
      // Pre-0.13 shape (and legacy test stubs): the layer caches every
      // non-spatial dimension on itself as it loads.
      const values = [instance.regionRenderer?.dimensionValues, instance.dimensionValues].find(
        (cache) => cache && Object.keys(cache).length > 0,
      );
      if (values) return values;
    } else if (instance.regionRenderer) {
      // 0.13+: `regionRenderer.dimensionValues` only caches dimensions queried
      // by value, so a multi-dimension cube with mixed value + index selectors
      // can have a non-empty cache that still omits `time` or other axes.
      // zarr-layer's `identifyDimensionIndices` keys the spatial dimensions as
      // "lat"/"lon" in `dimIndices` even for x/y or latitude/longitude cubes.
      const cached = instance.regionRenderer.dimensionValues;
      const expected = Object.keys(instance.regionRenderer.dimIndices ?? {}).filter(
        (name) => name !== "lat" && name !== "lon",
      );
      const hasAllExpected =
        expected.length > 0 &&
        Boolean(cached) &&
        expected.every((name) => (cached?.[name]?.length ?? 0) > 0);
      if (hasAllExpected) return cached!;
      if (
        expected.length === 0 &&
        !instance.zarrStore?.store &&
        cached &&
        Object.keys(cached).length > 0
      ) {
        return cached;
      }
      if (storeReads < ZARR_DIMENSION_STORE_READS) {
        storeReads += 1;
        const layer = useAppStore.getState().layers.find((layer) => layer.id === layerId);
        if (!layer) return null;
        // Read only dimensions absent from the renderer's cache so an I/O
        // failure on an already-cached axis cannot block reading missing ones.
        const missing = expected.filter((name) => (cached?.[name]?.length ?? 0) === 0);
        const read = await readNativeZarrDimensions(
          layer,
          instance.zarrStore?.store,
          onAttributes,
          missing.length > 0 ? new Set(missing) : undefined,
        ).catch((error) => {
          console.warn("[zarr] Could not read the store's coordinates", error);
          return null;
        });
        if (read && Object.keys(read).length > 0) {
          return cached ? { ...read, ...cached } : read;
        }
      }
      if (storeReads >= ZARR_DIMENSION_STORE_READS && cached && Object.keys(cached).length > 0) {
        return cached;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, ZARR_DIMENSION_POLL_MS));
  }
  return null;
}

/**
 * A reader for the CF `units`/`calendar` of a local store's coordinate, or null
 * when this layer is not folder-backed.
 *
 * Coordinates sit beside the data variables, which in a multiscale pyramid is
 * one level down, so both places are tried.
 *
 * @param url - The identifier the layer was added under.
 * @returns A reader over that folder's coordinate attributes, or null.
 */
function localZarrTimeAttributesReader(url: string): ZarrTimeAttributesReader | null {
  const reader = zarrLocalStoreReaders.get(url);
  if (!reader) return null;
  const read = createDirectoryZarrMetadataReader(reader);
  return (dimension: string) => readCoordinateTimeAttributes(read, dimension);
}

/** Read a coordinate's `units`/`calendar` out of an inline kerchunk `.zattrs`. */
function zarrTimeAttributesFromRefs(
  refs: KerchunkRefs | undefined,
  dimension: string,
): { units?: string; calendar?: string } | null {
  const entry = refs?.[`${dimension}/.zattrs`];
  if (typeof entry !== "string") return null;
  try {
    const parsed = JSON.parse(entry) as Record<string, unknown>;
    const units = typeof parsed.units === "string" ? parsed.units : undefined;
    const calendar = typeof parsed.calendar === "string" ? parsed.calendar : undefined;
    return units === undefined && calendar === undefined ? null : { units, calendar };
  } catch {
    return null;
  }
}

/**
 * Swap date strings in a just-added layer's selector for time indices, and say
 * so in the panel when a value matches nothing.
 *
 * The renderer only matches a string against raw coordinate values, so a CF
 * time axis never matches `{ "time": "2020-08-01" }`; it logs a warning and
 * draws nothing while the panel reports success (#3470).
 *
 * @param layerId - The new layer's id.
 * @param dimensionValues - Raw coordinate values the renderer loaded.
 * @param axis - The decoded time axis, or null when the store has none.
 * @param removeIfUnmatched - Remove the layer when a value matched nothing.
 * @returns Whether the layer was removed.
 */
async function applyZarrSelectorDates(
  layerId: string,
  dimensionValues: Record<string, (number | string)[]>,
  axis: ZarrTimeAxis | null,
  removeIfUnmatched = false,
): Promise<boolean> {
  const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
  const selector = layer?.source.selector as ZarrLayerSelector | undefined;
  const selectable = zarrSelectableDimensions(zarrControl?.getLayersMap().get(layerId));
  const { selector: resolved, unresolved } = resolveZarrSelector(
    selector,
    dimensionValues,
    axis,
    selectable,
  );
  if (unresolved.length > 0) {
    // The renderer throws on any value it cannot resolve, so the whole slice
    // fails and the layer draws nothing; a fresh panel add is dropped rather
    // than left as an empty layer row (#3492, #4108). Removing it from the
    // store also removes it from the control; the error is reported after, so
    // the control's re-render on removal does not clear it.
    // A string on the time dimension when CF metadata failed to load (`axis ===
    // null`) was never checked against dates, so keep the layer in that case.
    const timeDimension = pickTimeDimension(dimensionValues);
    const hasDefiniteMismatch =
      axis !== null ||
      unresolved.some((dimension) => {
        const entry = selector?.[dimension];
        const value = entry !== null && typeof entry === "object" ? entry.selected : entry;
        return typeof value === "number" || dimension !== timeDimension;
      });
    const removed = removeIfUnmatched && hasDefiniteMismatch && Boolean(layer);
    if (removed) {
      cleanupZarrLayerState(layerId, false);
      unregisterTemporalLayer(layerId);
      useAppStore.getState().removeLayer(layerId);
    }
    reportZarrSelectorProblem(layerId, unresolved, selector ?? {});
    if (removed) return true;
  }
  if (unresolved.length === 0 && resolved) await setZarrLayerSelector(layerId, resolved);
  return false;
}

/**
 * Wrap a live `ZarrLayer` instance's public `setSelector` method so live edits
 * from `ZarrLayerControl`'s Selector (JSON) input resolve bare numbers and date
 * strings against the loaded coordinates, show a visible error on unmatched
 * values instead of swallowing it, and keep the layer store in sync (#4108).
 *
 * @param layerId - The live layer id in `zarrControl`.
 */
function wrapZarrInstanceSelector(layerId: string): void {
  const instance = zarrControl?.getLayersMap().get(layerId) as
    | { setSelector?: (selector: ZarrLayerSelector) => Promise<void> | void }
    | undefined;
  if (
    !instance ||
    typeof instance.setSelector !== "function" ||
    rawZarrSetSelectors.has(instance)
  ) {
    return;
  }
  const originalSetSelector = instance.setSelector.bind(instance);
  rawZarrSetSelectors.set(instance, originalSetSelector);
  instance.setSelector = async (selector: ZarrLayerSelector) => {
    const ownsLayer = zarrLayerOwnership(
      useAppStore.getState().layers.find((item) => item.id === layerId),
    );
    const sequence = (selectorSequence.get(layerId) ?? 0) + 1;
    selectorSequence.set(layerId, sequence);
    if (!zarrLayerDimensions.has(layerId) && pendingZarrDimensionLoads.has(layerId)) {
      const ready = await waitForZarrDimensionContext(layerId, selector);
      if (!ready) {
        throw new Error("Timed out waiting for Zarr layer dimension coordinates.");
      }
      if (!ownsLayer() || selectorSequence.get(layerId) !== sequence) return;
    }
    const context = zarrLayerDimensions.get(layerId);
    const selectable = zarrSelectableDimensions(instance);
    let applied = selector;
    if (context || selectable) {
      const { selector: resolved, unresolved } = resolveZarrSelector(
        selector,
        context?.dimensionValues,
        context?.axis ?? null,
        selectable,
      );
      if (unresolved.length > 0) {
        const message = reportZarrSelectorProblem(layerId, unresolved, selector);
        throw new Error(message);
      }
      if (resolved) applied = resolved;
    }
    const token = {};
    rendererSelectorToken.set(layerId, token);
    await originalSetSelector(applied);
    if (!ownsLayer() || rendererSelectorToken.get(layerId) !== token) return;
    const store = useAppStore.getState();
    const layer = store.layers.find((item) => item.id === layerId);
    if (layer) {
      const stored = structuredClone(applied);
      store.updateLayer(layerId, {
        source: { ...layer.source, selector: stored },
        metadata: { ...layer.metadata, selector: stored },
      });
    }
    clearZarrSelectorProblem(layerId);
  };
}

/**
 * Clear an error banner previously written for `layerId` by
 * {@link reportZarrSelectorProblem}, without clearing another live layer's
 * active selector error.
 */
function clearZarrSelectorProblem(layerId: string): void {
  const liveIds = new Set(useAppStore.getState().layers.map((layer) => layer.id));
  let changed = zarrSelectorErrors.delete(layerId);
  for (const id of zarrSelectorErrors.keys()) {
    if (!liveIds.has(id)) {
      zarrSelectorErrors.delete(id);
      changed = true;
    }
  }
  const control = zarrControl as unknown as {
    _state?: { error?: string | null; status?: string | null };
    _render?: () => void;
  } | null;
  if (!changed) {
    // ZarrLayerControl.removeLayer clears `_state.error` before emitting
    // `layerremove`; restore a surviving live layer's error if the banner was wiped.
    const surviving = [...zarrSelectorErrors.values()].at(-1) ?? null;
    if (surviving && control?._state && !control._state.error) {
      lastReportedSelectorError = surviving;
      control._state.error = surviving;
      control._render?.();
    }
    return;
  }
  if (!control?._state) {
    if (zarrSelectorErrors.size === 0) lastReportedSelectorError = null;
    return;
  }
  const remaining = [...zarrSelectorErrors.values()].at(-1) ?? null;
  if (remaining) {
    if (control._state.error === lastReportedSelectorError || !control._state.error) {
      lastReportedSelectorError = remaining;
      control._state.error = remaining;
      control._render?.();
    }
    return;
  }
  if (control._state.error && control._state.error === lastReportedSelectorError) {
    control._state.error = null;
    control._render?.();
  }
  lastReportedSelectorError = null;
}

/**
 * Replace the panel's "added successfully" with an error naming the selector
 * values that matched nothing. The panel exposes no API for this, so its state
 * is set the same way its own failure path does. Logged as well, for a layer
 * added while the panel is hidden.
 *
 * @param layerId - The layer whose selector failed to resolve.
 * @param dimensions - The dimensions whose values matched nothing.
 * @param selector - The selector those values came from.
 * @returns The localized error message.
 */
function reportZarrSelectorProblem(
  layerId: string,
  dimensions: string[],
  selector: ZarrLayerSelector,
): string {
  const values = dimensions
    .map((dimension) => {
      const entry = selector[dimension];
      return `${dimension}: "${typeof entry === "object" ? entry.selected : entry}"`;
    })
    .join(", ");
  const message = localizedMessage(
    "zarrPanel.selectorUnmatched",
    "Selector value not found ({{values}}). Use a coordinate value, a date on the time axis, or an index.",
    { values },
  );
  console.warn(`[zarr] ${message}`);
  const control = zarrControl as unknown as {
    _state?: { error?: string | null; status?: string | null };
    _render?: () => void;
  } | null;
  if (!control?._state) return message;
  zarrSelectorErrors.set(layerId, message);
  lastReportedSelectorError = message;
  control._state.error = message;
  control._state.status = null;
  control._render?.();
  return message;
}

/**
 * Resolve a freshly added Zarr layer's time axis and, when it has one, register
 * the temporal adapter that lets the Time Slider step it via
 * {@link setZarrLayerSelector}.
 *
 * The caller supplies its own {@link ZarrTemporalContext}: the `layeradd` event
 * carries no correlation token, so context can only be attributed reliably by
 * the code that started the add.
 *
 * @param layerId - The new layer's id.
 * @param url - The store URL (or kerchunk manifest URL).
 * @param context - The add's headers, references, or attribute reader, when the
 *   caller has them.
 */
function registerZarrTemporalAdapter(
  layerId: string,
  url: string | undefined,
  context: ZarrTemporalContext = {},
): Promise<boolean> {
  const { headers, refs } = context;
  const storeUrl = url?.trim();
  // A folder the panel opened is not something the caller could have passed
  // context for, so fall back to the reader filed under this layer's own url.
  let readAttributes =
    context.readAttributes ?? localZarrTimeAttributesReader(storeUrl ?? "") ?? undefined;
  // A removal decided after another project opened would act on a record this
  // add did not create, so it is dropped once the project changes.
  const target = useAppStore.getState().layers.find((layer) => layer.id === layerId);
  const ownsLayer = zarrLayerOwnership(target);
  const startSequence = selectorSequence.get(layerId) ?? 0;
  let pendingLoad: { promise: Promise<void>; settle: () => void } | undefined;
  if (!isNativeZarrRenderer(useAppStore.getState().primaryRenderer)) {
    settlePendingZarrDimensionLoad(layerId);
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    pendingLoad = { promise, settle };
    pendingZarrDimensionLoads.set(layerId, pendingLoad);
  }
  return (async () => {
    try {
      if (!ownsLayer() || String(target?.source.url).trim() !== storeUrl) return true;
      const repository = parseIcechunkLayerUrl(storeUrl ?? "");
      if (!readAttributes && repository) {
        const reader = await openIcechunkStore(repository.url, repository.branch);
        readAttributes = icechunkTimeAttributesReader(reader);
      }
      if (!ownsLayer()) return true;
      const nodeAttributes = new Map<string, Record<string, unknown>>();
      const dimensionValues = await readZarrDimensionValues(layerId, (name, attrs) =>
        nodeAttributes.set(name, attrs),
      );
      if (!ownsLayer()) return true;
      if (!dimensionValues) return true;
      const dimension = pickTimeDimension(dimensionValues) ?? "time";
      // Units read with the values come from the same node, so they win: the other
      // sources look the coordinate up by name, at the root and level 0 only. A
      // store's own reader may still supply units the node lacks or writes in a form
      // that cannot be decoded, but the node's calendar stands. Any source
      // replaces the HTTP metadata walk, which for a manifest, a folder or a
      // repository would only produce a run of failed requests.
      const nodeRead = nodeAttributes.has(dimension);
      const own = pickTimeAttributes(nodeAttributes.get(dimension));
      let attributes: ZarrTimeAttributes | null | undefined;
      if (parseCfTimeUnits(own?.units) || (nodeRead && (refs || !readAttributes))) attributes = own;
      else if (refs) attributes = zarrTimeAttributesFromRefs(refs, dimension);
      else if (readAttributes) {
        const read = await readAttributes(dimension).catch(() => null);
        attributes = { ...read, ...own, units: read?.units ?? own?.units };
      }
      const axis = await resolveZarrTimeAxis(storeUrl ?? "", dimensionValues, {
        ...(headers ? { headers } : {}),
        ...(attributes !== undefined ? { attributes } : {}),
      });
      if (!ownsLayer()) return true;
      const nativeRenderer = isNativeZarrRenderer(useAppStore.getState().primaryRenderer);
      if (!nativeRenderer) {
        zarrLayerDimensions.set(layerId, { dimensionValues, axis });
        wrapZarrInstanceSelector(layerId);
      }
      settlePendingZarrDimensionLoad(layerId, pendingLoad);
      // Non-fatal: a rejected setSelector must not stop the Time Slider binding below.
      // Skip if a newer selector update already ran while coordinates were loading.
      if ((selectorSequence.get(layerId) ?? 0) === startSequence) {
        try {
          if (
            await applyZarrSelectorDates(
              layerId,
              dimensionValues,
              axis,
              context.removeIfUnmatched === true,
            )
          )
            return true;
        } catch (error) {
          console.warn("[zarr] Could not apply date selector values", error);
        }
      }
      if (!ownsLayer() || !axis) return true;
      // The layer may have been removed while the axis was being resolved.
      if (!useAppStore.getState().layers.some((layer) => layer.id === layerId)) return true;
      if (
        !isNativeZarrRenderer(useAppStore.getState().primaryRenderer) &&
        !zarrControl?.getLayersMap().has(layerId)
      )
        return true;
      registerTemporalLayer(layerId, {
        dimension: axis.dimension,
        getTimeValues: () => axis.values,
        setTime: async (date) => {
          if (!ownsLayer()) return;
          const index = nearestTimeIndex(axis.values, date.getTime());
          if (index < 0) return;
          const current = useAppStore.getState().layers.find((layer) => layer.id === layerId);
          const applied = await setZarrLayerSelector(layerId, {
            ...((current?.source.selector as ZarrLayerSelector) ?? {}),
            // Explicit: a bare number may be read as a coordinate value (#4108).
            [axis.dimension]: { selected: index, type: "index" },
          });
          // Reject while the layer is still owned so the Time Slider drops its
          // memoized index and retries once any blocking selector is fixed.
          if (!applied && ownsLayer()) {
            throw new Error("Could not apply Zarr time selector.");
          }
        },
        valueName: zarrLayerVariable(layerId),
        // Lets the Time Slider's pixel time-series chart plot this cube: one query
        // reads every requested slice at the click, without moving the map off
        // the slice on screen. A getter, read when the chart looks for layers:
        // on a native renderer (ArcGIS, Cesium) the layer is not in zarrControl,
        // so queryZarrLayer has nothing to ask and the chart is not offered.
        get readPointSeries() {
          if (!ownsLayer()) return undefined;
          if (isNativeZarrRenderer(useAppStore.getState().primaryRenderer)) return undefined;
          return async (
            lngLat: [number, number],
            indices: readonly number[],
            signal?: AbortSignal,
          ): Promise<Map<number, number | null>> => {
            const result = await queryZarrLayer(
              layerId,
              { type: "Point", coordinates: [wrapLongitude(lngLat[0]), lngLat[1]] },
              zarrIndexSeriesSelector(axis.dimension, indices),
              { signal, includeSpatialCoordinates: false },
            );
            return pointSeriesFromQueryResult(
              result as Record<string, unknown> | null,
              zarrLayerVariable(layerId),
              indices,
            );
          };
        },
      });
      if (isNativeZarrRenderer(useAppStore.getState().primaryRenderer)) {
        // Native layers have no Zarr control to own their temporal cleanup.
        arcgisZarrTemporalUnsubscribes.get(layerId)?.();
        const unsubscribe = useAppStore.subscribe((state, previous) => {
          if (
            state.layers === previous.layers &&
            state.projectGeneration === previous.projectGeneration
          )
            return;
          if (ownsLayer()) return;
          cleanupZarrLayerState(layerId);
          unregisterTemporalLayer(layerId);
          unsubscribe();
          arcgisZarrTemporalUnsubscribes.delete(layerId);
        });
        arcgisZarrTemporalUnsubscribes.set(layerId, unsubscribe);
      }
      return true;
    } finally {
      settlePendingZarrDimensionLoad(layerId, pendingLoad);
    }
  })().catch((error) => {
    console.warn("[zarr] Could not register the time axis", error);
    return false;
  });
}

export function restoreArcgisZarrLayers(): void {
  for (const layer of useAppStore.getState().layers) {
    if (layer.type !== "zarr") continue;
    if (restoredArcgisZarrLayerIds.has(layer.id)) continue;
    trackRestoredArcgisZarrLayer(layer.id);
    void registerZarrTemporalAdapter(layer.id, String(layer.source.url), {
      headers: zarrRequestHeaders(layer),
      refs: layer.source.kerchunkRefs as KerchunkRefs | undefined,
    }).then((registered) => {
      if (!registered) restoredArcgisZarrLayerIds.delete(layer.id);
    });
  }
}

/** A saved Zarr record being re-added to the control, see {@link restoreZarrLayers}. */
interface PendingZarrRestore {
  /** The store id the inert record currently has. Changes if it is moved aside. */
  placeholderId: string;
  /** The record as saved, whose name, visibility, opacity and style are kept. */
  layer: GeoLibreLayer;
  url: string;
  generation: number;
  /** The live layer's id, once the swap has taken over the record. */
  restoredId?: string;
}

/**
 * The store record a restore is for, if it is still there and still the same
 * layer. Ids are `zarr-layer-<n>` in every project, so a project opened while
 * an earlier one's restore was loading can hold a different layer under the
 * same id; matching the store URL and variable keeps the stale restore off it.
 */
function zarrRestoreTarget(entry: PendingZarrRestore): GeoLibreLayer | undefined {
  if (useAppStore.getState().projectGeneration !== entry.generation) return undefined;
  const record = useAppStore.getState().layers.find((layer) => layer.id === entry.placeholderId);
  if (!record || record.type !== "zarr") return undefined;
  const url = typeof record.source.url === "string" ? record.source.url.trim() : "";
  if (url !== entry.url || record.source.variable !== entry.layer.source.variable) return undefined;
  return record;
}

/** A copy of `record` without its undefined values, so a spread keeps the saved ones. */
function definedEntries(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

/**
 * Whether a saved record's URL names a kerchunk reference manifest rather than
 * a Zarr store. New Cloud NetCDF adds record `source.kerchunk`; projects saved
 * before that only have the manifest URL, which is JSON where a store is not.
 */
function isKerchunkReferenceRecord(source: Record<string, unknown>, url: string): boolean {
  if (source.kerchunk === true) return true;
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".json");
  } catch {
    return false;
  }
}

/** The restore whose `layeradd` the shared handler should swap in, if any. */
let activeZarrRestore: PendingZarrRestore | null = null;
/** Restores queued or running, so a re-run of the restore effect skips them. */
const pendingZarrRestores = new Set<PendingZarrRestore>();

/**
 * Whether a Zarr record can be drawn again from what the project saved.
 *
 * A plain store URL (or a kerchunk reference, inline or by URL) carries
 * everything the renderer needs. A local folder or file (`local-zarr:`,
 * `local:`) uses a session-only reader. An Icechunk repository retains its
 * branch in `#icechunk=` and can reconstruct its reader after reopening.
 *
 * @param layer - A store layer.
 * @returns True for a Zarr record the restore can re-add.
 */
function isRestorableZarrLayer(layer: GeoLibreLayer): boolean {
  if (layer.type !== "zarr") return false;
  const rawUrl = layer.source.url;
  const variable = layer.source.variable;
  if (typeof rawUrl !== "string" || typeof variable !== "string") return false;
  const url = rawUrl.trim();
  if (!url || !variable.trim()) return false;
  if (/^local(-zarr)?:/.test(url)) return false;
  return true;
}

/**
 * Draw the Zarr layers of an opened project on a MapLibre or Mapbox map.
 *
 * A saved Zarr layer comes back as an inert store record: its pixels are drawn
 * by the Zarr control, not by layer sync, so without this the layer shows in the
 * Layers panel but renders nothing. Each record the control does not hold is
 * re-added through the control with its saved URL, variable, selector, color
 * range, colormap and spatial reference. The control picks the new layer's id,
 * so the record is swapped for the live layer in place (see
 * {@link swapRestoredZarrLayer}), keeping its name, visibility, opacity, style,
 * group and position.
 *
 * The engines that draw Zarr from the record (ArcGIS, Cesium) restore through
 * {@link restoreArcgisZarrLayers} instead. Safe to call repeatedly: records
 * already live or already queued are skipped.
 *
 * @param app - The GeoLibre app API.
 * @returns Resolves once every queued restore has settled. A record whose store
 *   fails to load stays in the project, inert, with a console warning.
 */
export async function restoreZarrLayers(app: GeoLibreAppAPI): Promise<void> {
  if (isNativeZarrRenderer(app.getMapRenderer?.())) return;
  const live = zarrControl?.getLayersMap();
  const queued = new Set(
    [...pendingZarrRestores].filter(zarrRestoreTarget).map((entry) => entry.placeholderId),
  );
  const restores = useAppStore
    .getState()
    .layers.filter(
      (layer) => isRestorableZarrLayer(layer) && !live?.has(layer.id) && !queued.has(layer.id),
    )
    .map(
      (layer): PendingZarrRestore => ({
        placeholderId: layer.id,
        layer,
        url: String(layer.source.url).trim(),
        generation: useAppStore.getState().projectGeneration,
      }),
    );
  for (const entry of restores) pendingZarrRestores.add(entry);
  await Promise.all(
    restores.map((entry) =>
      queueZarrAdd(() => restoreZarrLayerExclusively(app, entry))
        .catch((error: unknown) => {
          console.warn("[zarr] Could not restore the saved Zarr layer", entry.url, error);
        })
        .finally(() => pendingZarrRestores.delete(entry)),
    ),
  );
}

async function restoreZarrLayerExclusively(
  app: GeoLibreAppAPI,
  entry: PendingZarrRestore,
): Promise<void> {
  // Removed, replaced by another project, or already restored, while queued.
  if (!zarrRestoreTarget(entry)) return;
  if (zarrControl?.getLayersMap().has(entry.placeholderId)) return;

  const { ZarrLayerControl: ZarrLayerControlClass } = await getComponentsConstructors();
  zarrControl ??= createZarrControl(ZarrLayerControlClass);
  zarrControlApp = app;
  if (!zarrControlMounted) {
    const added = app.addMapControl(zarrControl, zarrControlPosition);
    if (!added) {
      zarrControl = null;
      zarrControlApp = null;
      throw new Error("Could not add the Zarr control to the map.");
    }
    zarrControlMounted = true;
    // Mounted only to borrow its render path, as for a programmatic add.
    zarrControl.hide();
  }

  const { layer, url } = entry;
  const source = layer.source;
  const headers = zarrRequestHeaders(layer);
  // The project file names the URL and this runs on open, without a click (a
  // `?url=` link can open one), so never send credentials over plain HTTP.
  assertSecureRequestHeaders(url, headers);
  let refs = source.kerchunkRefs as KerchunkRefs | undefined;
  const repository = refs ? null : parseIcechunkLayerUrl(url);
  if (!repository && !refs && isKerchunkReferenceRecord(source, url)) {
    refs = await loadKerchunkReference(url, { headers });
  }
  const icechunk = repository
    ? await openIcechunkStore(repository.url, repository.branch)
    : undefined;
  if (!zarrRestoreTarget(entry)) return;
  const control = zarrControl;
  if (!control) throw new Error("The Zarr control was removed while loading the reference.");

  let addedLayerId: string | null = null;
  let failure: string | null = null;
  const handleLayerAdd: ZarrLayerEventHandler = (event) => {
    if (!event.layerId) return;
    addedLayerId = event.layerId;
    // Set the saved regional guard before metadata can trigger its first fetch.
    if (typeof source.minZoom === "number" && Number.isFinite(source.minZoom)) {
      const renderer = control.getLayersMap().get(event.layerId) as
        | { minZoom?: unknown }
        | undefined;
      if (renderer) renderer.minZoom = source.minZoom;
    }
  };
  const handleError: ZarrLayerEventHandler = (event) => {
    failure = event.error ?? null;
  };
  control.on("layeradd", handleLayerAdd);
  control.on("error", handleError);
  const endAdd = beginProgrammaticZarrAdd(url);
  activeZarrRestore = entry;
  try {
    await control.addLayer(url, String(source.variable), {
      // Never undefined: the control reads a missing selector as "use the
      // panel's", which names the CarbonPlan sample's dimensions.
      selector: controlSelector((source.selector as ZarrLayerSelector | undefined) ?? {}),
      clim: source.clim as [number, number] | undefined,
      colormap: resolveZarrColormap(source.colormap as string | string[] | undefined),
      opacity: layer.opacity,
      ...(icechunk ? { store: icechunk } : {}),
      ...(refs
        ? {
            store: new KerchunkReferenceStore(refs, { headers, sourceUrl: url }),
            zarrVersion: 2 as const,
          }
        : {}),
      ...(typeof source.crs === "string" ? { crs: source.crs } : {}),
      ...(typeof source.proj4 === "string" ? { proj4: source.proj4 } : {}),
      ...(Array.isArray(source.bounds)
        ? { bounds: source.bounds as [number, number, number, number] }
        : {}),
      ...(source.spatialDimensions
        ? { spatialDimensions: source.spatialDimensions as { lat?: string; lon?: string } }
        : {}),
      ...(headers && Object.keys(headers).length > 0
        ? { transformRequest: (requestUrl: string) => ({ url: requestUrl, headers }) }
        : {}),
    });
  } finally {
    activeZarrRestore = null;
    control.off("layeradd", handleLayerAdd);
    control.off("error", handleError);
    endAdd();
  }
  if (!addedLayerId) throw new Error(failure ?? "Failed to restore the Zarr layer.");
  // The record was removed (or another project opened) while the store
  // loaded, so the swap had nothing to take over: drop the live layer too, or
  // it would draw with no Layers entry.
  if (entry.restoredId !== addedLayerId) {
    control.removeLayer(addedLayerId);
    clearExternalNativePaintBridge(addedLayerId);
    return;
  }

  registerZarrHeaders(addedLayerId, headers);
  void registerZarrTemporalAdapter(addedLayerId, url, {
    headers,
    refs,
    ...(icechunk ? { readAttributes: icechunkTimeAttributesReader(icechunk) } : {}),
  });
  // Read back, so a visibility change made while the store loaded is kept.
  const restored = useAppStore.getState().layers.find((item) => item.id === addedLayerId);
  if (restored && !restored.visible) {
    control.setLayerVisibility(addedLayerId, false, restored.opacity);
  }
}

/**
 * Replace a restored layer's inert record with the live layer the control just
 * added, in a single store update.
 *
 * The control names layers `zarr-layer-<n>` from its own counter, so the new id
 * can differ from the saved one, and can even be the id another record still
 * holds (one waiting to be restored, or a local store the restore skips). That
 * record is renamed aside in the same update rather
 * than removed and re-added in a second one: between two updates the Zarr
 * control's store listener would see the id vanish and remove the live layer
 * that now carries it. The trade-off: a skipped record renamed this way loses
 * anything keyed by its old id (selection, a Time Slider binding). It draws
 * nothing on this engine either way, and the control offers no way to choose
 * the live layer's id instead.
 *
 * @param entry - The restore in progress.
 * @param live - The record built from the control's `layeradd` state.
 */
function swapRestoredZarrLayer(entry: PendingZarrRestore, live: GeoLibreLayer): void {
  // The record as it is now, so edits made while the store loaded are kept.
  const saved = zarrRestoreTarget(entry);
  if (!saved) return;
  const restored: GeoLibreLayer = {
    ...saved,
    id: live.id,
    // The control can report a field as undefined (a selector it was not
    // given); that must not erase the saved value.
    source: { ...saved.source, ...definedEntries(live.source) },
    metadata: { ...saved.metadata, ...definedEntries(live.metadata) },
    sourcePath: live.sourcePath,
  };
  const placeholderId = entry.placeholderId;
  const layers = useAppStore.getState().layers;
  // Any record can hold the id, not only a pending restore: a local folder or
  // Icechunk record the restore skips keeps its saved id too.
  const clashes = live.id !== placeholderId && layers.some((layer) => layer.id === live.id);
  const clash = clashes
    ? [...pendingZarrRestores].find((pending) => pending.placeholderId === live.id)
    : undefined;
  const asideId = clashes ? `${live.id}:restoring:${crypto.randomUUID()}` : null;
  useAppStore.setState((state) => ({
    layers: state.layers.map((layer) => {
      if (layer.id === placeholderId) return restored;
      if (asideId && layer.id === live.id) return { ...layer, id: asideId };
      return layer;
    }),
  }));
  if (clash && asideId) clash.placeholderId = asideId;
  entry.placeholderId = live.id;
  entry.restoredId = live.id;
}

// The control takes an explicit list of hex colors; the public option also
// accepts a named GeoLibre ramp so a JS plugin need not spell out the stops.
// `interpolateRampColors` falls back to the first built-in ramp for an unknown
// name, mirroring how addCogLayer treats an unrecognized colormap.
function resolveZarrColormap(colormap: string | string[] | undefined): string[] | undefined {
  if (colormap === undefined) return undefined;
  if (Array.isArray(colormap)) return colormap.length > 0 ? colormap : undefined;
  const name = colormap.trim();
  if (!name) return undefined;
  return interpolateRampColors(name, ZARR_COLORMAP_STOPS);
}

async function openStandaloneZarrControl(app: GeoLibreAppAPI): Promise<boolean> {
  const { ZarrLayerControl: ZarrLayerControlClass } = await getComponentsConstructors();

  zarrControl ??= createZarrControl(ZarrLayerControlClass);
  zarrControlApp = app;

  if (!zarrControlMounted) {
    const added = app.addMapControl(zarrControl, zarrControlPosition);
    if (!added) {
      zarrControl = null;
      zarrControlApp = null;
      return false;
    }
    zarrControlMounted = true;
  }

  setTimeout(() => {
    zarrControl?.show();
    zarrControl?.expand();
  }, 0);
  return true;
}

function createZarrControl(ZarrLayerControlClass: ZarrLayerControlConstructor): ZarrLayerControl {
  const control = new ZarrLayerControlClass({
    ...ZARR_OPTIONS,
    // Only when the host registered one: without the option the panel shows no
    // Browse folder button, which is what a browser with no directory picker
    // should see.
    ...(zarrLocalStoreProvider ? { localStoreProvider: zarrLocalStoreProvider } : {}),
  });
  control.on("collapse", () => control.hide());
  control.on("layeradd", createZarrLayerAddHandler());
  control.on("layerremove", (event) => {
    const store = useAppStore.getState();
    const activeLayerIds = new Set(event.state.layers.map((layer) => layer.id));
    for (const layer of store.layers) {
      if (!isZarrControlLayer(layer)) continue;
      const shouldRemove = event.layerId
        ? layer.id === event.layerId
        : !activeLayerIds.has(layer.id);
      if (shouldRemove) {
        cleanupZarrLayerState(layer.id);
        unregisterTemporalLayer(layer.id);
        store.removeLayer(layer.id);
      }
    }
    pruneZarrLocalStoreReaders();
  });
  zarrStoreUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    const currentById = new Map(state.layers.map((layer) => [layer.id, layer]));

    // Visibility and opacity are applied by the paint bridge (see
    // registerZarrPaintBridge), which layer-sync drives like every other layer
    // property. Only removal is handled here, because a layer dropped from the
    // store no longer reaches sync at all.
    for (const layer of previous.layers) {
      if (!isZarrControlLayer(layer)) continue;
      if (currentById.has(layer.id)) continue;
      unregisterTemporalLayer(layer.id);
      clearExternalNativePaintBridge(layer.id);
      if (zarrControl?.getLayersMap().has(layer.id)) {
        zarrControl.removeLayer(layer.id);
      }
      cleanupZarrLayerState(layer.id);
    }
    pruneZarrLocalStoreReaders();
  });
  return control;
}

// The members of `@carbonplan/zarr-layer`'s `ZarrLayer` that re-attaching
// relies on; most are private upstream. `tests/upstream-contracts.test.ts`
// checks them against the published bundle (see docs/maintenance.md).
interface ReattachableZarrLayer {
  id: string;
  type: "custom";
  map?: unknown;
  initPromise?: unknown;
  isRemoved?: boolean;
  onAdd?: (map: unknown, gl: unknown) => void;
  invalidate?: () => void;
}

/**
 * Re-attach a live `ZarrLayer` custom layer to the map after a full style swap
 * (`map.setStyle(..., { diff: false })`) dropped it from MapLibre's style.
 *
 * MapLibre's `Style._remove` discards custom layers without invoking `onRemove`,
 * so the `ZarrLayer`'s WebGL renderer, store, cached chunks, and map listeners
 * remain intact on the same map instance. Temporarily suppressing `onAdd` while
 * calling `map.addLayer` re-registers the custom layer at `beforeId` without
 * re-fetching metadata, leaking WebGL resources, or duplicating map listeners.
 */
function reattachZarrLayer(layerId: string, beforeId?: string): void {
  const map = zarrControlApp?.getMap?.();
  if (!map || map.getLayer(layerId)) return;
  const instance = zarrControl?.getLayersMap().get(layerId) as ReattachableZarrLayer | undefined;
  if (!instance || instance.type !== "custom" || typeof instance.id !== "string") return;
  if (instance.isRemoved) return;

  const targetBeforeId = beforeId && map.getLayer(beforeId) ? beforeId : undefined;
  const alreadyInitializedOnSameMap = instance.map === map && Boolean(instance.initPromise);
  const hadOwnOnAdd = Object.prototype.hasOwnProperty.call(instance, "onAdd");
  const savedOnAdd = instance.onAdd;
  if (alreadyInitializedOnSameMap) {
    instance.onAdd = () => {};
  }
  try {
    map.addLayer(instance as never, targetBeforeId);
  } finally {
    if (alreadyInitializedOnSameMap) {
      if (hadOwnOnAdd) {
        instance.onAdd = savedOnAdd;
      } else {
        delete instance.onAdd;
      }
    }
  }
  if (typeof instance.invalidate === "function") {
    instance.invalidate();
  } else {
    map.triggerRepaint?.();
  }
}

// Route the panels' opacity/visibility to the Zarr control's setters, and
// re-attach the custom layer after full basemap style swaps. The control
// expresses "hidden" as opacity 0 (a custom layer has no paint), so a hidden
// layer's stored opacity has to travel with the visibility call or re-showing
// it would restore full opacity instead of the user's value.
function registerZarrPaintBridge(layerId: string): void {
  setExternalNativePaintBridge(layerId, {
    setOpacity: (opacity) => {
      const layer = useAppStore.getState().layers.find((item) => item.id === layerId);
      if (layer && !layer.visible) {
        zarrControl?.setLayerVisibility(layerId, false, opacity);
        return;
      }
      zarrControl?.setLayerOpacity(layerId, opacity);
    },
    setVisibility: (visible) => {
      const opacity =
        useAppStore.getState().layers.find((item) => item.id === layerId)?.opacity ?? 1;
      zarrControl?.setLayerVisibility(layerId, visible, opacity);
    },
    restore: (beforeId) => {
      reattachZarrLayer(layerId, beforeId);
    },
  });
}

export function teardownZarrControl(app: GeoLibreAppAPI): void {
  zarrStoreUnsubscribe?.();
  zarrStoreUnsubscribe = null;
  if (zarrControl && zarrControlMounted) {
    app.removeMapControl(zarrControl);
  }
  zarrControl = null;
  zarrControlApp = null;
  zarrControlMounted = false;
  zarrLayerDimensions.clear();
  selectorSequence.clear();
  rendererSelectorToken.clear();
  for (const pending of pendingZarrDimensionLoads.values()) pending.settle();
  pendingZarrDimensionLoads.clear();
  zarrSelectorErrors.clear();
  lastReportedSelectorError = null;
}

function createZarrLayerAddHandler(): ZarrLayerEventHandler {
  return (event) => {
    if (!event.layerId) return;
    const layerInfo = event.state.layers.find((layer) => layer.id === event.layerId);
    if (!layerInfo) return;

    const store = useAppStore.getState();
    const layer = createZarrStoreLayer(event.layerId, layerInfo);
    // The renderer owns the pixels, so the panel's opacity/visibility reach it
    // through the control's setters rather than MapLibre paint properties.
    registerZarrPaintBridge(layer.id);
    wrapZarrInstanceSelector(layer.id);
    // A saved layer being drawn again: take over its record (restoreZarrLayers
    // registers the time axis itself, with the record's headers).
    const restore = activeZarrRestore;
    if (restore && restore.url === layerInfo.url) {
      activeZarrRestore = null;
      swapRestoredZarrLayer(restore, layer);
      return;
    }
    // A cube with a time axis becomes drivable by the Time Slider. Resolving the
    // axis needs the renderer's async metadata load plus a store lookup, so it
    // runs on its own and registers the adapter whenever it lands.
    //
    // Only for the Zarr panel's own adds: a programmatic add knows both its
    // layer id and its own headers/references, which this event cannot be
    // attributed to (see `programmaticZarrAdds`), so it registers its own.
    if (store.layers.some((item) => item.id === layer.id)) {
      store.updateLayer(layer.id, {
        metadata: layer.metadata,
        opacity: layer.opacity,
        source: layer.source,
        style: layer.style,
        visible: layer.visible,
      });
    } else {
      store.addLayer(layer);
    }
    if (!programmaticZarrAdds.has(layerInfo.url ?? "")) {
      void registerZarrTemporalAdapter(layer.id, layerInfo.url, { removeIfUnmatched: true });
    }
  };
}

function createZarrStoreLayer(id: string, layerInfo: ZarrLayerInfo): GeoLibreLayer {
  const name =
    layerInfo.name ||
    [layerNameFromUrl(layerInfo.url, id), layerInfo.variable].filter(Boolean).join(" - ");

  return {
    id,
    name,
    type: "zarr",
    source: {
      clim: layerInfo.clim,
      colormap: layerInfo.colormap,
      selector: layerInfo.selector,
      sourceId: layerInfo.id,
      type: "raster",
      url: layerInfo.url,
      variable: layerInfo.variable,
      // The spatial reference the renderer actually used, whether it came from
      // the panel's CRS fields, an addZarrLayer option, or the store's own
      // metadata. Recorded so the Metadata panel and the project file show how a
      // projected store was placed.
      ...(layerInfo.crs ? { crs: layerInfo.crs } : {}),
      ...(layerInfo.proj4 ? { proj4: layerInfo.proj4 } : {}),
      ...(layerInfo.bounds ? { bounds: layerInfo.bounds } : {}),
    },
    visible: true,
    opacity: layerInfo.opacity,
    style: {
      ...DEFAULT_LAYER_STYLE,
      fillOpacity: 1,
    },
    metadata: {
      clim: layerInfo.clim,
      colormap: layerInfo.colormap,
      externalNativeLayer: true,
      identifiable: false,
      nativeLayerIds: [layerInfo.id],
      // A Zarr layer is a MapLibre custom (WebGL) layer with no paint
      // properties: brightness/saturation/contrast/hue would be inert sliders.
      // The Style panel therefore shows the generic controls only, and opacity
      // reaches the renderer through the paint bridge registered alongside this
      // record (opengeos/GeoLibre#1445).
      paintMode: "plugin",
      ...(layerInfo.crs ? { crs: layerInfo.crs } : {}),
      ...(layerInfo.proj4 ? { proj4: layerInfo.proj4 } : {}),
      selector: layerInfo.selector,
      sourceId: layerInfo.id,
      sourceKind: ZARR_SOURCE_KIND,
      tileType: "raster",
      variable: layerInfo.variable,
    },
    sourcePath: layerInfo.url,
  };
}

function isZarrControlLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "zarr" &&
    layer.metadata.sourceKind === ZARR_SOURCE_KIND &&
    layer.metadata.externalNativeLayer === true
  );
}
