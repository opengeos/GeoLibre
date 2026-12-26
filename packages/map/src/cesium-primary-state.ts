// The primary globe's state that outlives its engine or is read without it. Kept
// out of the engine modules, so the app can use it before their code is loaded.
import type * as maplibregl from "maplibre-gl";
import type { CesiumControlHost } from "./cesium-control-host";
import type { BuiltInMapControl } from "./map-engine";

let primaryCesiumControlHost: CesiumControlHost | null = null;
export function getPrimaryCesiumControlHost() {
  return primaryCesiumControlHost;
}
export function setPrimaryCesiumControlHost(host: CesiumControlHost | null) {
  primaryCesiumControlHost = host;
}

/**
 * The visibility and corner each of the primary globe's built-in controls
 * was last given, kept outside the engine because the engine does not
 * outlive the globe: a renderer swap away from Cesium and back destroys the
 * viewer, the control host, and the engine with them, while the Controls menu
 * and any plugin that moved a control keep their state. The next mount reads
 * this in {@link CesiumEngine.registerBuiltInControl} so a hidden control is
 * never mounted and a moved one lands in its corner, without waiting for the
 * menu to replay its checkboxes.
 *
 * A best-effort seed, not the authority: the menu still replays visibility
 * once the engine is ready, so a state that went stale while MapLibre was the
 * primary renderer (a new project resets the menu's checkboxes through
 * whichever engine is live) is corrected on that replay.
 */
export const primaryBuiltInControlState = new Map<
  BuiltInMapControl,
  { visible?: boolean; position?: maplibregl.ControlPosition }
>();

export function rememberPrimaryBuiltInControl(
  control: BuiltInMapControl,
  state: { visible?: boolean; position?: maplibregl.ControlPosition },
): void {
  primaryBuiltInControlState.set(control, {
    ...primaryBuiltInControlState.get(control),
    ...state,
  });
}

/**
 * Forget every remembered control state, so the next globe mounts its
 * controls visible at top-right.
 *
 * A new project resets the built-in controls through whichever engine is
 * live, which never reaches this record while MapLibre is the primary
 * renderer; the app calls this alongside that reset so a corner from the
 * previous project cannot follow the user into the new one. Tests, which
 * share the module, call it between cases.
 */
export function resetPrimaryCesiumBuiltInControlState(): void {
  primaryBuiltInControlState.clear();
}
