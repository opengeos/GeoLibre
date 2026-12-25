import { greatCircleMeters, type LngLatLike } from "./planetary-scale-control";

/** What a rendered feature says about itself and, but for ArcGIS, about how it is drawn. */
interface RenderedFeature {
  geometry: { type: string; coordinates?: unknown } | null;
  layer?: { id: string; paint?: Record<string, unknown> };
}

/** The id of the style layer whose circles do not show, for a feature of such a layer. */
function hiddenLayerOf({ layer }: RenderedFeature): string | null {
  const paint = layer?.paint;
  const isHidden = paint?.["circle-opacity"] === 0 && paint["circle-stroke-width"] === 0;
  return layer && isHidden ? layer.id : null;
}

/**
 * Leaves out the points that do not show, except the nearest of each layer.
 *
 * A wind shows only as arrows or lines, and a click on those finds one of its points by a wide,
 * hidden circle. Where such circles overlap a click finds several, and the first is the one on top,
 * which nobody can see.
 *
 * @param features - What the map found at the click.
 * @param click - Where the click was.
 * @param layerOf - The layer of a feature that does not show, or `null` for one that does.
 * @returns The features, in the same order. Points at the same place all stay.
 */
export function keepNearestHiddenPoints<F extends RenderedFeature>(
  features: readonly F[],
  click: LngLatLike,
  layerOf: (feature: F) => string | null = hiddenLayerOf,
): F[] {
  const nearest = new Map<string, number>();
  const hidden = features.map((feature) => {
    const layerId = layerOf(feature);
    if (layerId === null || feature.geometry?.type !== "Point") return null;
    const [lng, lat] = feature.geometry.coordinates as [number, number];
    const distance = greatCircleMeters(click, { lng, lat }, 1);
    nearest.set(layerId, Math.min(distance, nearest.get(layerId) ?? Infinity));
    return { layerId, distance };
  });
  return features.filter((_, index) => {
    const point = hidden[index];
    return !point || point.distance === nearest.get(point.layerId);
  });
}
