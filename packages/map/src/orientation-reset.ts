/**
 * How long the orientation resets (north, flat, or both) animate, in
 * milliseconds. Shared by every engine so one click runs at one speed whichever
 * renderer draws. Shorter than MapLibre's own 1 s, which read as a shortcut that
 * had not been accepted (#4137).
 */
export const ORIENTATION_RESET_MS = 300;

/** The camera angles a reset returns to 0. An absent one is left alone. */
export interface OrientationTarget {
  bearing?: 0;
  pitch?: 0;
  /** MapLibre only. */
  roll?: 0;
}

/** The camera surface the helper needs, common to MapLibre and Mapbox maps. */
interface OrientationMap {
  easeTo(options: OrientationTarget & { duration: number }, eventData?: object): unknown;
  isMoving(): boolean;
  on(type: "moveend", listener: (event: object) => void): unknown;
  off(type: "moveend", listener: (event: object) => void): unknown;
}

/** The reset still animating on each map. */
const running = new WeakMap<OrientationMap, OrientationTarget>();

/**
 * Animate the given angles back to 0, finishing a reset that is still running.
 *
 * `easeTo` interrupts the animation in flight and holds every angle it is not
 * given at its current, partly turned value. A reset to flat pressed during a
 * reset to north would therefore leave the map stuck between bearings, so the
 * running reset's angles are carried into the new one (#4137). Any other camera
 * move, the user's own included, still cancels a reset for good: it ends it with
 * a `moveend`, which forgets the angles.
 */
export function resetOrientation(map: OrientationMap, target: OrientationTarget): void {
  const carried = map.isMoving() ? running.get(map) : undefined;
  const merged: OrientationTarget = { ...carried, ...target };
  // Interrupting the previous reset fires its `moveend` from inside `easeTo`,
  // so each reset recognises its own by the object tagged onto the event.
  const onMoveEnd = (event: object) => {
    if ((event as { orientationReset?: unknown }).orientationReset !== merged) return;
    map.off("moveend", onMoveEnd);
    if (running.get(map) === merged) running.delete(map);
  };
  // Set before `easeTo`, which ends synchronously under reduced motion.
  running.set(map, merged);
  map.on("moveend", onMoveEnd);
  map.easeTo({ ...merged, duration: ORIENTATION_RESET_MS }, { orientationReset: merged });
}
