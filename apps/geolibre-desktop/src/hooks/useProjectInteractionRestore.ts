import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import i18next from "i18next";
import { useEffect, useRef } from "react";

import { notify } from "../lib/notify";

import {
  getUserMapControlVersion,
  isScriptableMapControl,
  isScriptablePanel,
  type ScriptableMapControl,
} from "../lib/scripting/ui-controls";

type SetControlVisibleModule = typeof import("../lib/scripting/set-control-visible");

const loadSetControlVisibleDefault = (): Promise<SetControlVisibleModule> =>
  import("../lib/scripting/set-control-visible");

/**
 * Show or hide the map controls and toolbar panels a project's `interaction`
 * block names, once per loaded project (issue #2688).
 *
 * The Identify half of the block is applied by the store's `loadProject`; the
 * controls need the live map, so they are applied here through the same
 * `setControlVisible` command the Python widget replays. That records map
 * controls for `useScriptControlRestore`, so a renderer swap keeps them.
 *
 * Each project is applied only once, and only after the controller exists: a
 * later renderer swap must not reopen a panel the user has since closed.
 *
 * Args:
 *     mapControllerRef: Ref to the live MapController.
 *     mapReadyGeneration: Bumped whenever the controller/style reinitialises.
 *     projectGeneration: Bumped whenever a project is loaded.
 *     loadSetControlVisible: Optional dynamic loader override (tests).
 */
export function useProjectInteractionRestore(
  mapControllerRef: React.RefObject<MapEngine | null>,
  mapReadyGeneration: number,
  projectGeneration: number,
  loadSetControlVisible: () => Promise<SetControlVisibleModule> = loadSetControlVisibleDefault,
): void {
  const appliedGeneration = useRef<number | null>(null);
  const baselineRef = useRef<{
    generation: number;
    versions: Map<ScriptableMapControl, number>;
  } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (appliedGeneration.current === projectGeneration) return;
    if (!mapControllerRef.current) return;
    appliedGeneration.current = projectGeneration;
    const controls = useAppStore.getState().projectInteraction?.controls;
    if (!controls) return;
    // Reuse the initial baseline across retries of the same project generation
    // so a user toggle made after a failed first load is still preserved.
    if (baselineRef.current?.generation !== projectGeneration) {
      const versions = new Map<ScriptableMapControl, number>();
      for (const control of Object.keys(controls)) {
        if (isScriptableMapControl(control)) {
          versions.set(control, getUserMapControlVersion(control));
        }
      }
      baselineRef.current = { generation: projectGeneration, versions };
    }
    const userControlVersions = baselineRef.current.versions;
    const report = (control: string, error: unknown) => {
      console.warn(`[GeoLibre] could not apply the project's "${control}" control`, error);
      notify.warning(i18next.t("notifications.projectControlFailed", { control }), {
        dedupeKey: `project-control:${control}`,
      });
    };
    const isStale = () =>
      !mountedRef.current ||
      appliedGeneration.current !== projectGeneration ||
      useAppStore.getState().projectGeneration !== projectGeneration;
    // Loaded only for a project that has the block (issue #4110). A project opened
    // meanwhile has its own controls, so this one's are dropped.
    void loadSetControlVisible().then(
      ({ setControlVisible }) => {
        if (isStale()) return;
        for (const [control, setting] of Object.entries(controls)) {
          if (!isScriptablePanel(control) && !isScriptableMapControl(control)) continue;
          // Preserve an explicit user toggle made while the helper chunk was loading.
          if (
            isScriptableMapControl(control) &&
            getUserMapControlVersion(control) !== userControlVersions.get(control)
          ) {
            continue;
          }
          // `{ visible, ...options }` carries the control's options (issue #3241).
          // Only Measure and Minimap take any; other controls ignore them, so a
          // stray option cannot stop the control itself from being applied.
          const visible = typeof setting === "boolean" ? setting : setting.visible;
          const params: Record<string, unknown> = { control, visible };
          if (typeof setting !== "boolean" && (control === "measure" || control === "minimap")) {
            const { visible: _visible, ...options } = setting;
            if (Object.keys(options).length > 0) params.options = options;
          }
          try {
            setControlVisible(mapControllerRef, params);
          } catch (error) {
            report(control, error);
          }
        }
      },
      (error) => {
        if (isStale()) return;
        appliedGeneration.current = null;
        for (const control of Object.keys(controls)) {
          if (isScriptablePanel(control) || isScriptableMapControl(control)) {
            report(control, error);
          }
        }
      },
    );
  }, [mapControllerRef, mapReadyGeneration, projectGeneration, loadSetControlVisible]);
}
