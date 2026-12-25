import {
  PROCESSING_OUTPUT_METADATA_KEY,
  redactConfigurationCredentials,
  shouldZoomToNewLayers,
  useAppStore,
  withoutHistory,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { TerrainElevationProvider } from "@geolibre/processing";
import {
  assembleTerrainDem,
  computeViewshedAsync,
  viewshedToCogBytes,
  viewshedToRgba,
  MAX_VIEWSHED_RADIUS_METERS,
  MIN_VIEWSHED_RADIUS_METERS,
  type TerrainDem,
} from "@geolibre/processing/terrain-viewshed";
import {
  resolveCurvature,
  type CurvatureOptions,
  type ResolvedCurvature,
} from "@geolibre/processing/earth-curvature";
import { useDesktopSettingsStore } from "../hooks/useDesktopSettings";
import {
  resolveQuickAnalysisDemProvider,
  type QuickAnalysisViewshedOutputFormat,
} from "./quick-analysis-dem";
import { getTerrainVisibility } from "./terrain-visibility-settings";

/**
 * Run a viewshed from a clicked map point and add the result as a layer
 * (issue #1815).
 *
 * The result is an `image` layer — a translucent wash over the visible ground,
 * pinned to the analysed square by its corner coordinates. That reuses the
 * overlay path the Raster Georeferencer already established, so the viewshed
 * gets opacity, ordering, zoom-to and removal from the Layers panel for free,
 * with no new layer type.
 *
 * A PNG data URL rather than a blob URL: the layer is saved with the project,
 * and a blob URL would be dead the next time it opened.
 */

/** Default eye height above ground — a standing person. */
export const DEFAULT_OBSERVER_HEIGHT_METERS = 1.8;

/** Marks the layer as a viewshed result, for panels that gate on provenance. */
export const VIEWSHED_SOURCE_KIND = "viewshed";

export interface ViewshedRasterAddOptions {
  name: string;
  signal?: AbortSignal;
  zoomTo: boolean;
  metadata: ReturnType<typeof viewshedLayerMetadata>;
  state: {
    mode: "single";
    bands: number[];
    colormap: string;
    rescale: [number, number][];
    nodata: number;
    opacity: number;
  };
}

export interface RunViewshedOptions {
  lng: number;
  lat: number;
  /** Frames the result after adding it, as the sibling quick actions do. */
  mapControllerRef?: React.RefObject<MapEngine | null>;
  radiusMeters: number;
  observerHeightMeters?: number;
  /** Layer name; callers pass a translated string. */
  layerName: string;
  /** Optional abort signal to cancel terrain fetching and viewshed computation. */
  signal?: AbortSignal;
  /**
   * The Earth model. Defaults to the shared terrain-visibility settings the
   * Line of Sight panel edits, so both tools agree.
   */
  curvature?: CurvatureOptions;
  /**
   * Override the elevation provider (tests or programmatic callers). Defaults
   * to the DEM source configured under Settings -> Terrain / Analysis.
   */
  terrainSource?: TerrainElevationProvider;
  /**
   * Whether to add the result as a PNG image overlay or a georeferenced COG
   * raster layer (issue #4236). Defaults to the user's Quick Analysis setting.
   */
  outputFormat?: QuickAnalysisViewshedOutputFormat;
  /** Test seam for adding a generated COG raster layer without a live MapLibre control. */
  addRasterLayer?: (file: File, options: ViewshedRasterAddOptions) => Promise<string>;
}

export interface ViewshedRunResult {
  layerId: string;
  /** Share of the analysed area that is visible, 0-1. */
  visibleFraction: number;
  observerGroundMeters: number;
}

interface ViewshedLayerMetadataOptions {
  lng: number;
  lat: number;
  radiusMeters: number;
  observerHeightMeters: number;
  observerGroundMeters: number;
  curvature: ResolvedCurvature;
  dem: TerrainDem;
}

/** Build the persisted provenance for an interactive viewshed result. */
export function viewshedLayerMetadata(options: ViewshedLayerMetadataOptions) {
  const { dem, curvature } = options;
  return {
    [PROCESSING_OUTPUT_METADATA_KEY]: true,
    viewshed: {
      lng: options.lng,
      lat: options.lat,
      radiusMeters: options.radiusMeters,
      observerHeightMeters: options.observerHeightMeters,
      observerGroundMeters: options.observerGroundMeters,
      // Recorded so a saved result says which Earth model produced it.
      curvature: curvature.curvature,
      refractionCoefficient: curvature.refractionCoefficient,
      earthRadiusMeters: curvature.earthRadiusMeters,
      ...(dem.elevationSource
        ? {
            elevationSource: {
              ...dem.elevationSource,
              urlTemplate: redactConfigurationCredentials(dem.elevationSource.urlTemplate),
            },
          }
        : {}),
      ...(dem.terrainZoom !== undefined ? { terrainZoom: dem.terrainZoom } : {}),
      ...(dem.terrainTiles ? { terrainTiles: dem.terrainTiles } : {}),
      ...(dem.samplingResolutionMeters
        ? { samplingResolutionMeters: dem.samplingResolutionMeters }
        : {}),
    },
  };
}

/** Encode an RGBA grid as a PNG data URL. */
async function rgbaToPngDataUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<string | null> {
  try {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D | null;
    if (!context) return null;
    // Built via createImageData rather than `new ImageData(rgba, ...)`: the
    // constructor's typing requires an ArrayBuffer-backed view, and copying into
    // a context-owned buffer sidesteps that without an assertion.
    const image = context.createImageData(width, height);
    image.data.set(rgba);
    context.putImageData(image, 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

/** Build a clean `.tif` filename from a localized viewshed layer name. */
function viewshedRasterFileName(layerName: string): string {
  const stem = layerName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return `${stem || "viewshed"}.tif`;
}

/**
 * Merge viewshed provenance and processing-output metadata onto a newly added
 * raster layer when the loader did not already attach it on creation.
 */
function attachViewshedMetadataToRasterLayer(
  layerId: string,
  metadata: ReturnType<typeof viewshedLayerMetadata>,
): void {
  const existing = useAppStore.getState().layers.find((entry) => entry.id === layerId);
  if (
    !existing ||
    (existing.metadata.viewshed !== undefined &&
      existing.metadata[PROCESSING_OUTPUT_METADATA_KEY] === true)
  ) {
    return;
  }
  withoutHistory(() => {
    useAppStore.setState((state) => {
      const index = state.layers.findIndex((entry) => entry.id === layerId);
      if (index < 0) return state;
      const layer = state.layers[index];
      const layers = [...state.layers];
      layers[index] = {
        ...layer,
        metadata: {
          ...layer.metadata,
          ...metadata,
        },
      };
      return { layers };
    });
  });
}

/**
 * Compute a viewshed and add it to the map.
 *
 * @returns The new layer and coverage stats, or null when the terrain could not
 *   be fetched or the result could not be encoded.
 */
export async function runViewshed(options: RunViewshedOptions): Promise<ViewshedRunResult | null> {
  // Clamped on both bounds here, not just the max: assembleTerrainDem floors to
  // MIN_VIEWSHED_RADIUS_METERS internally, so clamping only the ceiling would
  // let computeViewshed cull against a smaller radius than the DEM was built
  // for -- the analysed square and the visibility limit would disagree.
  const radiusMeters = Math.min(
    MAX_VIEWSHED_RADIUS_METERS,
    Math.max(MIN_VIEWSHED_RADIUS_METERS, options.radiusMeters),
  );
  // Captured before the terrain fetch, so toggling the setting while tiles
  // load affects only later runs, not this one.
  // Merged per field, so a partial override keeps the rest of the stored model.
  const stored = getTerrainVisibility();
  const override = options.curvature ?? {};
  const curvature = resolveCurvature({
    curvature: override.curvature ?? stored.curvature,
    refractionCoefficient: override.refractionCoefficient ?? stored.refractionCoefficient,
    earthRadiusMeters: override.earthRadiusMeters ?? stored.earthRadiusMeters,
  });
  const demSettings = useDesktopSettingsStore.getState().desktopSettings.quickAnalysisDem;
  const outputFormat = options.outputFormat ?? demSettings.viewshedOutputFormat;
  const ownsTerrainSource = !options.terrainSource;
  const terrainSource =
    options.terrainSource ??
    (await resolveQuickAnalysisDemProvider({
      settings: demSettings,
      mapController: options.mapControllerRef?.current,
    }));
  let dem: TerrainDem | null;
  try {
    if (options.signal?.aborted) return null;
    dem = await assembleTerrainDem({
      lng: options.lng,
      lat: options.lat,
      radiusMeters,
      signal: options.signal,
      terrainSource,
    });
  } finally {
    if (ownsTerrainSource) terrainSource.dispose?.();
  }
  if (!dem) return null;

  const observerHeightMeters = options.observerHeightMeters ?? DEFAULT_OBSERVER_HEIGHT_METERS;
  const result = await computeViewshedAsync(
    dem,
    {
      lng: options.lng,
      lat: options.lat,
      heightMeters: observerHeightMeters,
    },
    radiusMeters,
    options.signal,
    curvature,
  );
  if (options.signal?.aborted) return null;
  // When the observer falls outside a partial DEM (such as a local COG), ground
  // elevation is NaN and computeViewshed returns 0 visible cells.
  if (!Number.isFinite(result.observerGroundMeters) || result.visibleCells === 0) return null;

  const metadata = viewshedLayerMetadata({
    lng: options.lng,
    lat: options.lat,
    radiusMeters,
    observerHeightMeters,
    observerGroundMeters: result.observerGroundMeters,
    curvature,
    dem,
  });

  if (outputFormat === "raster") {
    const cogBytes = await viewshedToCogBytes(result, dem);
    if (options.signal?.aborted) return null;
    const file = new File(
      [cogBytes as Uint8Array<ArrayBuffer>],
      viewshedRasterFileName(options.layerName),
      { type: "image/tiff" },
    );
    const rasterOptions: ViewshedRasterAddOptions = {
      name: options.layerName,
      signal: options.signal,
      zoomTo: shouldZoomToNewLayers(),
      metadata,
      // Mask hidden cells (0) in the renderer so the map shows the same clean
      // green visibility wash as the image overlay, while the GeoTIFF itself
      // retains 0/1 values (and NaN outside DEM coverage) for downstream tools.
      state: {
        mode: "single",
        bands: [1],
        colormap: "greens",
        rescale: [[0, 1]],
        nodata: 0,
        opacity: 0.65,
      },
    };
    let layerId: string;
    if (options.addRasterLayer) {
      layerId = await options.addRasterLayer(file, rasterOptions);
    } else if (options.mapControllerRef) {
      const [{ addRasterToMap }, { createAppAPI }] = await Promise.all([
        import("@geolibre/plugins/maplibre-raster"),
        import("../hooks/usePlugins"),
      ]);
      layerId = await addRasterToMap(createAppAPI(options.mapControllerRef), file, rasterOptions);
    } else {
      return null;
    }
    if (options.signal?.aborted) {
      useAppStore.getState().removeLayer(layerId);
      return null;
    }
    attachViewshedMetadataToRasterLayer(layerId, metadata);
    return {
      layerId,
      visibleFraction: result.visibleCells / (result.width * result.height),
      observerGroundMeters: result.observerGroundMeters,
    };
  }

  const url = await rgbaToPngDataUrl(viewshedToRgba(result), result.width, result.height);
  if (!url || options.signal?.aborted) return null;

  const [west, south, east, north] = result.bbox;
  // The store's own image-overlay action rather than a hand-rolled layer: it
  // owns id generation, the default style, `source.type`, and the metadata
  // merge, and is what the KML ground-overlay and Georeferencer paths use.
  const layerId = useAppStore.getState().addImageOverlayLayer(
    options.layerName,
    {
      url,
      // Top-left, top-right, bottom-right, bottom-left, matching the image
      // source contract in layer-sync.
      coordinates: [
        [west, north],
        [east, north],
        [east, south],
        [west, south],
      ],
    },
    {
      // fitLayer resolves an extent from geojson, then source/metadata bounds,
      // then the live source's bounds. An ImageSource exposes only coordinates,
      // so without this the Layers panel's zoom-to button does nothing.
      bounds: result.bbox,
      sourceKind: VIEWSHED_SOURCE_KIND,
      metadata,
    },
  );

  // Frame the result, like every sibling quick action does after adding its
  // layer. At the larger radii the square can fall outside the viewport even
  // though the clicked point was on screen, and a banner that flashes and
  // clears with nothing visible reads as "nothing happened".
  const added = useAppStore.getState().layers.find((entry) => entry.id === layerId);
  if (added && shouldZoomToNewLayers()) options.mapControllerRef?.current?.fitLayer(added);

  return {
    layerId,
    visibleFraction: result.visibleCells / (result.width * result.height),
    observerGroundMeters: result.observerGroundMeters,
  };
}
