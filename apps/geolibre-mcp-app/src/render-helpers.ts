import type { GeoLibreLayer } from "@geolibre/core";
import { sourceId } from "@geolibre/map/headless";
import type * as maplibregl from "maplibre-gl";
import type { BoundsTuple } from "./layer-inspector";
import { previewI18n } from "./preview-i18n";
import {
  classifyPreviewLayer,
  normalizePreviewLayer,
  type PreviewRenderKind,
} from "./unsupported-content";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.render");

export type PreviewMapError = maplibregl.ErrorEvent & {
  sourceId?: string;
  sourceLayer?: string;
};

export interface PlannedPreviewLayer {
  layer: GeoLibreLayer;
  kind: PreviewRenderKind;
  anchorId: string;
}

/** Whether the host environment prefers reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Find the project layer associated with a MapLibre error event's sourceId. */
export function findErrorLayer(
  event: Pick<PreviewMapError, "sourceId">,
  layers: readonly GeoLibreLayer[],
): GeoLibreLayer | undefined {
  const sourceIdValue = event.sourceId;
  if (!sourceIdValue) return undefined;
  return layers.find(
    (candidate) =>
      sourceId(candidate.id) === sourceIdValue ||
      candidate.id === sourceIdValue ||
      (typeof candidate.metadata.sourceId === "string" &&
        candidate.metadata.sourceId === sourceIdValue) ||
      (Array.isArray(candidate.metadata.sourceIds) &&
        candidate.metadata.sourceIds.includes(sourceIdValue)),
  );
}

/** Human-readable error source label for status reporting. */
export function formatErrorSource(
  event: Pick<PreviewMapError, "sourceId" | "sourceLayer">,
  layers: readonly GeoLibreLayer[],
): string {
  const sourceIdValue = event.sourceId;
  if (!sourceIdValue) return "map style";
  const layer = findErrorLayer(event, layers);
  return layer
    ? `${layer.name} (${sourceIdValue}${event.sourceLayer ? ` · ${event.sourceLayer}` : ""})`
    : event.sourceLayer
      ? `${sourceIdValue} (${event.sourceLayer})`
      : sourceIdValue;
}

/** Strip URL paths and query parameter values from error text before displaying it. */
export function safeErrorMessage(message: string): string {
  return message
    .replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
      try {
        return new URL(value).origin;
      } catch {
        return "[remote URL]";
      }
    })
    .replace(/([?&](?:[^=\s&]+)=)[^\s&]+/g, "$1[redacted]");
}

/** Plan all preview-renderable layers bottom-to-top with reserved stack anchors. */
export function planPreviewLayers(layers: readonly GeoLibreLayer[]): {
  plannedLayers: PlannedPreviewLayer[];
  plannedById: Map<string, PlannedPreviewLayer>;
  visibilityById: Map<string, boolean>;
} {
  const plannedLayers: PlannedPreviewLayer[] = [];
  const plannedById = new Map<string, PlannedPreviewLayer>();
  const visibilityById = new Map<string, boolean>();

  for (const layer of layers) {
    visibilityById.set(layer.id, layer.visible);
    const { kind } = classifyPreviewLayer(layer);
    if (!kind) continue;
    const planned: PlannedPreviewLayer = {
      layer: normalizePreviewLayer(layer, kind),
      kind,
      anchorId: `${layer.id}-preview-anchor`,
    };
    plannedLayers.push(planned);
    plannedById.set(layer.id, planned);
  }

  return { plannedLayers, plannedById, visibilityById };
}

/** Encode RGBA pixel data as PNG bytes for MapLibre's image source. */
export async function encodeRgbaPng(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<ArrayBuffer> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("canvasFailed"));
  context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error(t("encodeFailed"));
  return blob.arrayBuffer();
}

/** Fit the map camera to a layer's geographic bounds, respecting reduced motion. */
export function fitMapToBounds(
  map: {
    getZoom(): number;
    easeTo(options: maplibregl.EaseToOptions): unknown;
    fitBounds(bounds: maplibregl.LngLatBoundsLike, options?: maplibregl.FitBoundsOptions): unknown;
  },
  bounds: BoundsTuple,
): void {
  const duration = prefersReducedMotion() ? 0 : 450;
  const [west, south, east, north] = bounds;
  if (west === east && south === north) {
    map.easeTo({ center: [west, south], zoom: Math.max(map.getZoom(), 12), duration });
    return;
  }
  map.fitBounds(
    [
      [west, south],
      [east, north],
    ],
    { padding: 36, maxZoom: 15, duration },
  );
}
