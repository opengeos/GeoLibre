import { redactConfigurationCredentials, type GeoLibreLayer } from "@geolibre/core";
import {
  TERRARIUM_TILE_URL,
  type LineOfSightPoint,
  type SunObstructionResult,
  type TerrainElevationSourceMetadata,
} from "@geolibre/processing";
import type { Feature, FeatureCollection } from "geojson";
import type { TFunction } from "i18next";
import type * as maplibregl from "maplibre-gl";
import { fileBaseName } from "./file-io/paths";
import type { QuickAnalysisTerrainEngine } from "./quick-analysis-dem";
import { getSessionDemCogFile, type QuickAnalysisDemSettings } from "./quick-analysis-dem-settings";

/**
 * GeoJSON builders, provenance helpers, and transient MapLibre overlay for
 * Sun terrain obstruction in the Sun panel (issue #4178).
 *
 * Mirrors `line-of-sight-layer.ts`: previews draw on temporary internal
 * MapLibre sources/layers and clean up when the panel closes or its map is
 * replaced; "Save as layer" adds a persisted GeoJSON layer through the store
 * carrying all recorded provenance fields.
 */

export const SUN_VISIBLE_COLOR = "#16a34a";
export const SUN_BLOCKED_COLOR = "#dc2626";
export const SUN_UNDETERMINED_COLOR = "#d97706";
export const SUN_BELOW_HORIZON_COLOR = "#64748b";
export const SUN_OBSERVER_COLOR = "#2563eb";
export const SUN_OBSTRUCTION_COLOR = "#f97316";

export type SunObstructionPointRole = "observer" | "obstruction";

const round = (value: number, digits = 1): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

/**
 * Describe the configured Quick Analysis terrain source synchronously without
 * opening remote rasters, used when short-circuiting (below horizon) or when
 * provider resolution fails before tiles can be read.
 */
export function describeConfiguredTerrainSource(options: {
  settings: QuickAnalysisDemSettings;
  mapController?: QuickAnalysisTerrainEngine | null;
  layers?: readonly GeoLibreLayer[];
  projectTerrainSource?: string;
  sessionCogFile?: File | null;
}): TerrainElevationSourceMetadata {
  const {
    settings,
    mapController = null,
    layers = [],
    projectTerrainSource = "",
    sessionCogFile = getSessionDemCogFile(),
  } = options;
  switch (settings.mode) {
    case "default":
      return { identifier: "terrarium", urlTemplate: TERRARIUM_TILE_URL };
    case "terrain3d": {
      if (mapController?.hasCustomTerrainSource()) {
        const label =
          mapController.getTerrainCogSource() ??
          mapController.getTerrainCogSourceName?.() ??
          "3D terrain COG";
        return { identifier: "terrain3d", urlTemplate: label };
      }
      const trimmed = projectTerrainSource.trim();
      if (/^https?:\/\//i.test(trimmed)) {
        return { identifier: "terrain3d", urlTemplate: trimmed };
      }
      return { identifier: "terrarium", urlTemplate: TERRARIUM_TILE_URL };
    }
    case "layer": {
      const layer = layers.find((entry) => entry.id === settings.layerId);
      if (!layer) {
        return { identifier: "layer", urlTemplate: settings.layerId || "" };
      }
      const kind =
        layer.type === "wmts" ? "layer-wmts" : layer.type === "xyz" ? "layer-xyz" : "layer-cog";
      return { identifier: kind, urlTemplate: layer.name };
    }
    case "cog": {
      const label =
        settings.cogLocalName ||
        sessionCogFile?.name ||
        (settings.cogLocalPath ? fileBaseName(settings.cogLocalPath) : "") ||
        settings.cogUrl.trim();
      return { identifier: "cog", urlTemplate: label };
    }
    case "xyz":
      return { identifier: settings.xyzEncoding, urlTemplate: settings.xyzUrlTemplate.trim() };
    case "wmts":
      return { identifier: "wmts", urlTemplate: settings.wmtsUrlTemplate.trim() };
  }
}

/**
 * Format a concise human-readable label for a terrain source's provenance
 * metadata, redacting any embedded credentials before display or persistence.
 */
export function formatTerrainSourceProvenance(
  metadata: TerrainElevationSourceMetadata,
  t: TFunction,
): { label: string; detail: string | null } {
  const redactedUrl = metadata.urlTemplate
    ? redactConfigurationCredentials(metadata.urlTemplate)
    : "";
  const isDefaultTerrarium =
    metadata.identifier === "terrarium" && metadata.urlTemplate === TERRARIUM_TILE_URL;
  if (isDefaultTerrarium) {
    return {
      label: t("toolbar.sun.obstruction.source.defaultTerrarium"),
      detail: redactedUrl || null,
    };
  }
  switch (metadata.identifier) {
    case "terrain3d":
      return {
        label: t("toolbar.sun.obstruction.source.terrain3d"),
        detail: redactedUrl || null,
      };
    case "layer-wmts":
    case "layer-xyz":
    case "layer-cog":
    case "layer":
      return {
        label: t("toolbar.sun.obstruction.source.layer"),
        detail: redactedUrl || null,
      };
    case "cog":
      return {
        label: t("toolbar.sun.obstruction.source.cog"),
        detail: redactedUrl || null,
      };
    case "wmts":
      return {
        label: t("toolbar.sun.obstruction.source.wmts"),
        detail: redactedUrl || null,
      };
    case "mapbox":
      return {
        label: t("toolbar.sun.obstruction.source.mapbox"),
        detail: redactedUrl || null,
      };
    case "geotiff":
      return {
        label: t("toolbar.sun.obstruction.source.geotiff"),
        detail: redactedUrl || null,
      };
    case "terrarium":
      return {
        label: t("toolbar.sun.obstruction.source.terrarium"),
        detail: redactedUrl || null,
      };
    default:
      return {
        label: metadata.identifier,
        detail: redactedUrl || null,
      };
  }
}

/**
 * Transient overlay features rendered on the map for the current observer and
 * Sun terrain obstruction evaluation.
 */
export function sunObstructionOverlayCollection(state: {
  observer: LineOfSightPoint | null;
  result: SunObstructionResult | null;
  loading?: boolean;
}): FeatureCollection {
  const features: Feature[] = [];
  const { observer, result, loading = false } = state;

  if (result && result.status !== "below-horizon") {
    const start: [number, number] = [result.observer.lng, result.observer.lat];
    const end: [number, number] = [result.rayEnd.lng, result.rayEnd.lat];
    if (result.status === "terrain-blocked" && result.blockingPoint) {
      const ridge: [number, number] = [result.blockingPoint.lng, result.blockingPoint.lat];
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [start, ridge] },
        properties: { status: "terrain-blocked", segment: "to-obstruction" },
      });
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [ridge, end] },
        properties: { status: "terrain-blocked", segment: "beyond-obstruction" },
      });
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: ridge },
        properties: { role: "obstruction" satisfies SunObstructionPointRole },
      });
    } else if (result.status === "visible") {
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [start, end] },
        properties: { status: "visible", segment: "ray" },
      });
    } else if (result.status === "undetermined") {
      features.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [start, end] },
        properties: { status: "undetermined", segment: "ray" },
      });
    }
  } else if (observer && loading && result === null) {
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [observer.lng, observer.lat] },
      properties: { role: "observer" satisfies SunObstructionPointRole, pending: true },
    });
    return { type: "FeatureCollection", features };
  }

  if (observer) {
    features.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [observer.lng, observer.lat] },
      properties: { role: "observer" satisfies SunObstructionPointRole },
    });
  }
  return { type: "FeatureCollection", features };
}

/**
 * Build a self-describing GeoJSON FeatureCollection for "Save as layer",
 * including simplestyle styling and full analysis provenance properties.
 */
export function sunObstructionLayerCollection(
  result: SunObstructionResult,
  terrainSourceLabel?: string,
): FeatureCollection {
  const redactedSourceUrl = result.terrainSource.urlTemplate
    ? redactConfigurationCredentials(result.terrainSource.urlTemplate)
    : "";
  const sharedProvenance: Record<string, string | number | boolean | null> = {
    status: result.status,
    ...(result.undeterminedReason ? { undetermined_reason: result.undeterminedReason } : {}),
    analysis_time_iso: result.timestampIso,
    observer_lng: round(result.observer.lng, 6),
    observer_lat: round(result.observer.lat, 6),
    observer_ground_m:
      result.observer.groundMeters !== null ? round(result.observer.groundMeters, 1) : null,
    observer_height_m: round(result.observer.heightMeters, 1),
    sun_azimuth_deg: round(result.sun.azimuth, 2),
    sun_elevation_deg: round(result.sun.elevation, 2),
    terrain_horizon_deg: result.horizonAngleDeg !== null ? round(result.horizonAngleDeg, 2) : null,
    clearance_deg: result.clearanceDeg !== null ? round(result.clearanceDeg, 2) : null,
    terrain_source: result.terrainSource.identifier,
    terrain_source_label: terrainSourceLabel ?? result.terrainSource.identifier,
    terrain_source_url: redactedSourceUrl,
    sampling_resolution_m:
      result.sampling.resolutionMeters !== null ? round(result.sampling.resolutionMeters, 1) : null,
    sampling_zoom: result.sampling.zoom,
    sampling_distance_m: round(result.sampling.distanceMeters, 0),
    curvature: result.curvature.curvature,
    refraction_coefficient: result.curvature.refractionCoefficient,
  };

  const features: Feature[] = [];
  const start: [number, number] = [result.observer.lng, result.observer.lat];
  const end: [number, number] = [result.rayEnd.lng, result.rayEnd.lat];

  if (result.status !== "below-horizon") {
    const stroke =
      result.status === "visible"
        ? SUN_VISIBLE_COLOR
        : result.status === "terrain-blocked"
          ? SUN_BLOCKED_COLOR
          : SUN_UNDETERMINED_COLOR;
    const rayEndCoord: [number, number] =
      result.status === "terrain-blocked" && result.blockingPoint
        ? [result.blockingPoint.lng, result.blockingPoint.lat]
        : end;
    features.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: [start, rayEndCoord] },
      properties: {
        kind: "solar_ray",
        ...sharedProvenance,
        stroke,
        "stroke-width": 4,
      },
    });
  }

  features.push({
    type: "Feature",
    geometry: { type: "Point", coordinates: start },
    properties: {
      kind: "observer",
      ...sharedProvenance,
      "marker-color": SUN_OBSERVER_COLOR,
    },
  });

  if (result.blockingPoint) {
    features.push({
      type: "Feature",
      geometry: {
        type: "Point",
        coordinates: [result.blockingPoint.lng, result.blockingPoint.lat],
      },
      properties: {
        kind: "obstruction",
        ground_m: round(result.blockingPoint.elevationMeters, 1),
        from_observer_m: round(result.blockingPoint.distanceMeters, 1),
        elevation_angle_deg: round(result.blockingPoint.elevationAngleDeg, 2),
        ...sharedProvenance,
        "marker-color": SUN_OBSTRUCTION_COLOR,
      },
    });
  }

  return { type: "FeatureCollection", features };
}

// --- Transient map overlay (MapLibre) ----------------------------------------

const SOURCE_ID = "geolibre-sun-obstruction";
const CASING_LAYER = `${SOURCE_ID}-casing`;
const VISIBLE_RAY_LAYER = `${SOURCE_ID}-visible`;
const BLOCKED_RAY_LAYER = `${SOURCE_ID}-blocked`;
const BEYOND_BLOCKED_LAYER = `${SOURCE_ID}-beyond-blocked`;
const UNDETERMINED_RAY_LAYER = `${SOURCE_ID}-undetermined`;
const POINT_LAYER = `${SOURCE_ID}-points`;
const LAYER_IDS = [
  CASING_LAYER,
  VISIBLE_RAY_LAYER,
  BLOCKED_RAY_LAYER,
  BEYOND_BLOCKED_LAYER,
  UNDETERMINED_RAY_LAYER,
  POINT_LAYER,
];

const INTERNAL_METADATA = { "geolibre:internal": true };
const LINE_FILTER: maplibregl.ExpressionSpecification = ["==", ["geometry-type"], "LineString"];

function ensureOverlay(map: maplibregl.Map, data: FeatureCollection): void {
  if (!map.isStyleLoaded()) return;
  if (!map.getSource(SOURCE_ID)) map.addSource(SOURCE_ID, { type: "geojson", data });
  const add = (layer: maplibregl.LayerSpecification) => {
    if (!map.getLayer(layer.id)) map.addLayer({ ...layer, metadata: INTERNAL_METADATA });
  };
  add({
    id: CASING_LAYER,
    type: "line",
    source: SOURCE_ID,
    filter: LINE_FILTER,
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": 7, "line-opacity": 0.85 },
  });
  add({
    id: VISIBLE_RAY_LAYER,
    type: "line",
    source: SOURCE_ID,
    filter: ["all", LINE_FILTER, ["==", ["get", "status"], "visible"]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": SUN_VISIBLE_COLOR, "line-width": 4 },
  });
  add({
    id: BLOCKED_RAY_LAYER,
    type: "line",
    source: SOURCE_ID,
    filter: [
      "all",
      LINE_FILTER,
      ["==", ["get", "status"], "terrain-blocked"],
      ["==", ["get", "segment"], "to-obstruction"],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": SUN_BLOCKED_COLOR, "line-width": 4 },
  });
  add({
    id: BEYOND_BLOCKED_LAYER,
    type: "line",
    source: SOURCE_ID,
    filter: [
      "all",
      LINE_FILTER,
      ["==", ["get", "status"], "terrain-blocked"],
      ["==", ["get", "segment"], "beyond-obstruction"],
    ],
    paint: {
      "line-color": SUN_BLOCKED_COLOR,
      "line-width": 3,
      "line-opacity": 0.6,
      "line-dasharray": [1.5, 1.5],
    },
  });
  add({
    id: UNDETERMINED_RAY_LAYER,
    type: "line",
    source: SOURCE_ID,
    filter: ["all", LINE_FILTER, ["==", ["get", "status"], "undetermined"]],
    paint: { "line-color": SUN_UNDETERMINED_COLOR, "line-width": 3, "line-dasharray": [2, 1.5] },
  });
  add({
    id: POINT_LAYER,
    type: "circle",
    source: SOURCE_ID,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": ["match", ["get", "role"], "obstruction", 6, 7],
      "circle-color": [
        "match",
        ["get", "role"],
        "observer",
        SUN_OBSERVER_COLOR,
        SUN_OBSTRUCTION_COLOR,
      ],
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2,
    },
  });
}

function removeOverlay(map: maplibregl.Map): void {
  try {
    for (const id of LAYER_IDS) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(SOURCE_ID)) map.removeSource(SOURCE_ID);
  } catch {
    // Mid-style-switch the overlay already went with the old style.
  }
}

export interface SunObstructionOverlay {
  setData(data: FeatureCollection): void;
  remove(): void;
}

/**
 * Draw Sun terrain-obstruction preview features as transient internal sources
 * on a MapLibre map, restoring them across basemap switches and removing them
 * cleanly on dispose.
 */
export function createSunObstructionOverlay(map: maplibregl.Map): SunObstructionOverlay {
  let data: FeatureCollection = { type: "FeatureCollection", features: [] };
  let removed = false;
  const apply = () => {
    if (removed) return;
    ensureOverlay(map, data);
    const source = map.getSource(SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
    void source?.setData(data);
  };
  const onStyleData = () => {
    if (!map.getSource(SOURCE_ID)) apply();
  };
  map.on("styledata", onStyleData);
  return {
    setData(next) {
      data = next;
      apply();
    },
    remove() {
      if (removed) return;
      removed = true;
      map.off("styledata", onStyleData);
      removeOverlay(map);
    },
  };
}
