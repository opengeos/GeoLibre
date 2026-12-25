import type * as maplibregl from "maplibre-gl";
import { arrowAnimationLayerId, generatorArrowLayerId } from "./style-layer-ids";

/**
 * Value arrows that something draws in motion, in place of the still ones.
 *
 * The arrows stay in the style, and only the map with the animation leaves them out. So what works
 * on the arrows, like a story map's fades or Layer Swipe, still does, and a copy of the style
 * shows arrows, as no copy has the animation.
 */

const animations = new WeakMap<maplibregl.Map, Map<string, maplibregl.CustomLayerInterface>>();

/** The map state, which is no part of its style, that says a layer's arrows are left out. */
const animatedState = (layerId: string) => `geolibre-animated-arrows-${layerId}`;

/**
 * Have a custom layer draw a layer's value arrows on one map, or the arrows themselves again.
 *
 * It is placed right beneath the arrows. Following their visibility, zoom range and opacity is up
 * to it.
 *
 * @param map - The map.
 * @param layerId - The store layer.
 * @param animation - The custom layer, with {@link arrowAnimationLayerId} for its id, or `null`.
 */
export function setArrowAnimation(
  map: maplibregl.Map,
  layerId: string,
  animation: maplibregl.CustomLayerInterface | null,
): void {
  let byLayer = animations.get(map);
  if (!byLayer) animations.set(map, (byLayer = new Map()));
  if (animation) byLayer.set(layerId, animation);
  else byLayer.delete(layerId);
  placeArrowAnimation(map, layerId);
}

/** Put a layer's animation, if it has one, beneath its arrows, wherever those are now. */
export function placeArrowAnimation(map: maplibregl.Map, layerId: string): void {
  const byLayer = animations.get(map);
  // Every sync of a layer comes here, and most maps never have an animation.
  if (!byLayer) return;
  const id = arrowAnimationLayerId(layerId);
  const arrows = generatorArrowLayerId(layerId);
  const animation = map.getLayer(arrows) && byLayer.get(layerId);
  if (animation) {
    if (map.getLayer(id)) map.moveLayer(id, arrows);
    else map.addLayer(animation, arrows);
    map.setLayoutProperty(arrows, "icon-size", [
      "case",
      ["==", ["global-state", animatedState(layerId)], true],
      0,
      1,
    ]);
    map.setGlobalStateProperty(animatedState(layerId), true);
  } else if (map.getLayer(id)) {
    map.removeLayer(id);
    map.setGlobalStateProperty(animatedState(layerId), null);
  }
}
