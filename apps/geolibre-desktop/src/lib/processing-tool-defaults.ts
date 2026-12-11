import {
  geoArrowGeometryFamily,
  resolveLayerGeoArrow,
  type GeoLibreLayer,
} from "@geolibre/core";
import { detectGeometryProfile } from "@geolibre/map/headless";
import type { AlgorithmParameter, GeometryFamily, ProcessingAlgorithm } from "@geolibre/processing";

/**
 * Whether `layer` is a GeoJSON layer matching an optional tool `geometryFilter`.
 */
export function layerMatchesGeometryFilter(
  layer: GeoLibreLayer,
  filter: GeometryFamily[] | undefined,
  supportsBatchOnly = false,
): boolean {
  if (layer.type !== "geojson") return false;
  const batch = supportsBatchOnly ? resolveLayerGeoArrow(layer) : undefined;
  if (!layer.geojson && !batch) return false;
  if (!filter?.length) return true;
  if (batch && !layer.geojson) {
    return filter.includes(geoArrowGeometryFamily(batch.geometryType));
  }
  const profile = detectGeometryProfile(layer.geojson!);
  return filter.some(
    (family) =>
      (family === "point" && profile.hasPoint) ||
      (family === "line" && profile.hasLine) ||
      (family === "polygon" && profile.hasPolygon),
  );
}

/** Primary `type: "layer"` parameter of a processing tool (preferring `id === "layer"`). */
export function primaryLayerParameter(
  tool: Pick<ProcessingAlgorithm, "parameters">,
): AlgorithmParameter | undefined {
  return (
    tool.parameters.find((param) => param.type === "layer" && param.id === "layer") ??
    tool.parameters.find((param) => param.type === "layer")
  );
}

export interface ToolDefaultsOptions {
  /** Override for a tool's `endpoint` parameter (live routing config). */
  endpoint?: string;
  /** Layer id to pre-select on the tool's primary compatible layer parameter. */
  carriedLayerId?: string | null;
  /** Project layers used to validate `carriedLayerId` against `geometryFilter`. */
  layers?: readonly GeoLibreLayer[];
  /** Whether GeoArrow batch-only layers are accepted by the active engine. */
  supportsBatchOnly?: boolean;
}

/**
 * Builds the default parameter map for `tool`, optionally seeding its live
 * `endpoint` and a session-carried primary input layer.
 */
export function buildToolDefaultParameters(
  tool: Pick<ProcessingAlgorithm, "parameters"> | undefined,
  options: ToolDefaultsOptions = {},
): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  if (!tool) return defaults;
  for (const param of tool.parameters) {
    if (param.id === "endpoint" && options.endpoint !== undefined) {
      defaults[param.id] = options.endpoint;
    } else if (param.default !== undefined) {
      defaults[param.id] = param.default;
    }
  }
  if (options.carriedLayerId && options.layers) {
    const layerParam = primaryLayerParameter(tool);
    if (layerParam) {
      const candidate = options.layers.find((layer) => layer.id === options.carriedLayerId);
      if (
        candidate &&
        layerMatchesGeometryFilter(
          candidate,
          layerParam.geometryFilter,
          Boolean(options.supportsBatchOnly),
        )
      ) {
        defaults[layerParam.id] = options.carriedLayerId;
      }
    }
  }
  return defaults;
}

/**
 * Removes `seededLayerId` from any `type: "layer"` field in `prev` when a
 * seeded dialog session closes, preserving unrelated user-edited form values.
 */
export function clearSeededLayerParams(
  prev: Record<string, unknown>,
  tool: Pick<ProcessingAlgorithm, "parameters">,
  seededLayerId: string,
): Record<string, unknown> {
  let changed = false;
  const next = { ...prev };
  for (const param of tool.parameters) {
    if (param.type === "layer" && next[param.id] === seededLayerId) {
      delete next[param.id];
      changed = true;
    }
  }
  return changed ? next : prev;
}
