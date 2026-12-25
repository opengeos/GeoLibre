/**
 * The deck.gl layer for the Route Animation model marker (opengeos/GeoLibre#4225).
 *
 * A built-in aircraft is a ScenegraphLayer over its glTF file (see
 * route-aircraft-models.ts), or a SimpleMeshLayer over a generated unit mesh
 * until that file has loaded; both are drawn at the aircraft's real size. A
 * custom glTF link is a ScenegraphLayer too. All take the same attitude matrix.
 * Kept apart from the engine so the layer choice can be tested with a stand-in
 * deck.gl bundle.
 */

import type { Layer } from "@deck.gl/core";
import type { SimpleMeshLayerProps } from "@deck.gl/mesh-layers";
import type { GeoLibreDeckGL } from "../types";
import { colorToRgba } from "./deck-style-utils";
import { getAircraftDeckMesh } from "./route-aircraft-meshes";
import {
  type ResolvedAircraftModel,
  type RouteModelAttitude,
  aircraftDrawScale,
  routeModelTransformMatrix,
} from "./route-animation-model";

/** The mesh object form SimpleMeshLayer takes (its `mesh` prop without a URL or a promise). */
type DeckMesh = Exclude<NonNullable<SimpleMeshLayerProps["mesh"]>, string | Promise<unknown>>;

/**
 * Every animation of a model, `seconds` after its start. deck.gl shows an
 * animation at `(clock - startTime) * speed`, so with a start this far back
 * its own clock, which runs on while a video export waits, makes no difference.
 */
function animationsAt(seconds: number) {
  const past = 1e12;
  return { "*": { startTime: -past, speed: seconds / past } };
}

/** What {@link buildRouteModelDeckLayer} needs to draw the marker once. */
export interface RouteModelDeckOptions {
  /** Layer id. */
  id: string;
  /** `[lng, lat, height]` of the model. */
  position: [number, number, number];
  attitude: RouteModelAttitude;
  /** Clockwise correction about the model's up axis, in degrees. */
  headingOffset: number;
  /** What to draw (see `resolveAircraftModel`). */
  model: ResolvedAircraftModel;
  /** URL of the built-in aircraft's own glTF, already in the marker colour, once loaded. */
  modelUrl?: string | null;
  /** Seconds the model's animations (its rotors) have played; unset while the marker stands still. */
  animationSeconds?: number;
  /** Marker colour, used by the built-in meshes. */
  color: string;
  /** The user's size multiplier. */
  modelScale: number;
  /** Current map zoom, for the built-in mesh's minimum pixel size. */
  zoom: number;
  /** Latitude in degrees, for the same. */
  latitude: number;
  /** Called when a custom model fails to load. */
  onError?: (error: Error) => boolean | void;
  /** Called when the built-in aircraft's own glTF has loaded, on its first draw. */
  onFirstDraw?: () => void;
}

/**
 * Build the deck.gl layer for the model marker.
 *
 * Minimum size when zoomed out: a built-in mesh's `sizeScale` is computed from
 * the zoom (see `aircraftDrawScale`), which floors the whole aircraft at 48 px.
 * A custom model is NOT floored on deck.gl. ScenegraphLayer's `sizeMinPixels`
 * floors one model unit, not the model, and deck.gl 9 gives no bounding box
 * after load, so any value would inflate a model authored in large units and
 * scaled down with the slider. Cesium still floors custom models.
 *
 * @param deck - The host's deck.gl bundle
 * @param options - Position, attitude and what to draw
 * @returns The layer
 */
export function buildRouteModelDeckLayer(
  deck: GeoLibreDeckGL,
  options: RouteModelDeckOptions,
): Layer {
  const { id, position, attitude, headingOffset, model, color, modelScale, onError } = options;
  const isCustom = model.kind === "custom" && Boolean(model.url);
  const data = [{ position }];
  const common = {
    id,
    data,
    getPosition: (d: { position: [number, number, number] }) => d.position,
    // Nose correction only applies to a resolved custom model; built-ins (and the
    // fallback drone when a custom link is empty or fails) always face +Z.
    getTransformMatrix: routeModelTransformMatrix(attitude, isCustom ? headingOffset : 0),
  };
  // Animations redraw the map continuously, so they stop with the marker.
  const animations =
    options.animationSeconds === undefined ? undefined : animationsAt(options.animationSeconds);
  if (isCustom && model.url) {
    return new deck.meshLayers.ScenegraphLayer<{ position: [number, number, number] }>({
      ...common,
      scenegraph: model.url,
      sizeScale: modelScale,
      _lighting: "pbr",
      _animations: animations,
      onError,
    });
  }
  const kind = model.kind === "custom" ? "drone" : model.kind;
  const sizeScale = aircraftDrawScale(kind, modelScale, options.zoom, options.latitude);
  if (options.modelUrl) {
    return new deck.meshLayers.ScenegraphLayer<{ position: [number, number, number] }>({
      ...common,
      // deck.gl matches layers by id, and this one is of another class than the mesh.
      id: `${id}-gltf`,
      scenegraph: options.modelUrl,
      sizeScale,
      _lighting: "pbr",
      _animations: animations,
      onFirstDraw: options.onFirstDraw,
    });
  }
  return new deck.meshLayers.SimpleMeshLayer<{ position: [number, number, number] }>({
    ...common,
    mesh: getAircraftDeckMesh(kind) satisfies DeckMesh,
    getColor: colorToRgba(color, 1),
    sizeScale,
  });
}
