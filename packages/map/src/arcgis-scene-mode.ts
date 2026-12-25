import type { MapProjection } from "@geolibre/core";

/**
 * How an ArcGIS pane renders: a flat `MapView`, or a `SceneView` that is
 * either a globe (`global`) or a flat 3D map (`local`).
 */
export type ArcgisSceneMode = "2d" | "global" | "local";

/**
 * The view an ArcGIS pane needs for the project's map preferences.
 *
 * The SDK splits what MapLibre does in one map across two view classes: a
 * `MapView` cannot tilt, draw a globe or drape terrain, and a `SceneView`
 * does all three. So the globe projection selects a global scene, terrain on
 * a Mercator map selects a local (projected) scene, and only a Mercator map
 * without terrain stays a `MapView`. A flat map in a projection other than
 * Web Mercator (issue #2708) is always a `MapView`: a local scene cannot use
 * it, so terrain is set aside there. The canvas rebuilds the view when the
 * answer changes.
 */
export function arcgisSceneMode(
  projection: MapProjection,
  terrainEnabled: boolean,
  customProjection = false,
): ArcgisSceneMode {
  if (projection === "globe") return "global";
  return terrainEnabled && !customProjection ? "local" : "2d";
}
