import type { MapEngine } from "@geolibre/map";
import type { RefObject } from "react";
import { createAppAPI } from "../../hooks/usePlugins";
import {
  SCRIPT_MAP_CONTROL_EVENT,
  SCRIPTABLE_MAP_CONTROLS,
  SCRIPTABLE_PANELS,
  isScriptableMapControl,
  isScriptablePanel,
  recordScriptMapControl,
  type ScriptMapControlDetail,
} from "./ui-controls";

/**
 * Show or hide a map control or toolbar panel: the `setControlVisible` command.
 *
 * Kept apart from the other commands because a project's `interaction` block
 * uses it while the project loads, and they bring the processing tools with
 * them (issue #4110).
 *
 * @param controllerRef - Ref to the live map controller, read on each access.
 * @param params - `control`, `visible`, and `options` for Measure and Minimap.
 * @returns The requested visibility.
 */
export function setControlVisible(
  controllerRef: RefObject<MapEngine | null>,
  params: Record<string, unknown>,
): boolean {
  const control = params.control;
  const visible = Boolean(params.visible);
  const options = params.options;
  if (
    options !== undefined &&
    (options === null || typeof options !== "object" || Array.isArray(options))
  ) {
    throw new Error("setControlVisible: options must be an object");
  }
  if (isScriptablePanel(control)) {
    // The shared helpers make opens idempotent. Always forward a close
    // so it can cancel initialization before a panel becomes visible.
    // Options (Measure's collapsed state and units, Minimap's size) are
    // validated by the panel itself (GeoLibre#3241).
    const app = createAppAPI(controllerRef);
    if (!visible) app.closeControlPanel(control);
    else if (options === undefined) app.openControlPanel(control);
    else app.openControlPanel(control, options);
    return visible;
  }
  if (options !== undefined) {
    throw new Error("setControlVisible: options are only supported for measure and minimap");
  }
  if (isScriptableMapControl(control)) {
    // Record before applying. The controller is created asynchronously, so a
    // command flushed right after `geolibre:ready` can find none, and a
    // renderer swap or project load drops what the old one had mounted.
    // `useScriptControlRestore` replays this record onto each new
    // controller, which is also what makes this work in `?maponly` embeds
    // where no toolbar is mounted to re-apply anything.
    recordScriptMapControl(control, visible);
    // The boolean this returns is deliberately not gated on. It is not a
    // clean success flag: on the MapLibre engine `addNavigationControl` and
    // friends return false when the control is *already* mounted, so an
    // idempotent `show_control` on a shown control -- normal for an API that
    // sets absolute state rather than toggling -- would report failure.
    // `toggleMapControl` can check it only because it always flips, so it
    // never asks for a state that already holds. Telling a real refusal
    // (Mapbox declines to hide attribution) from that benign case needs a
    // visibility getter on MapEngine, which does not exist yet.
    controllerRef.current?.setBuiltInControlVisible(control, visible);
    // The toolbar, when mounted, owns the checkmark state and re-applies it
    // on a renderer swap, so it has to hear about the change or it would
    // undo it.
    window.dispatchEvent(
      new CustomEvent<ScriptMapControlDetail>(SCRIPT_MAP_CONTROL_EVENT, {
        detail: { control, visible },
      }),
    );
    return visible;
  }
  throw new Error(
    `setControlVisible: unknown control ${JSON.stringify(control)}; expected one of ${[
      ...SCRIPTABLE_PANELS,
      ...SCRIPTABLE_MAP_CONTROLS,
    ].join(", ")}`,
  );
}
