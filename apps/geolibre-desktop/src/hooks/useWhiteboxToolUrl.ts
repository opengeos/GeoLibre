import { useAppStore } from "@geolibre/core";
import i18next from "i18next";
import { useEffect } from "react";

import { notify } from "../lib/notify";
import { WHITEBOX_TOOL_PARAM } from "../lib/whitebox-tool-param";

/**
 * Opens the Processing (Whitebox toolbox) dialog on a specific tool when the app
 * is loaded with a `?tool=<id>` deep link, optionally pre-filling the tool's
 * parameters from the remaining query params, e.g.
 * `…/?tool=extract_cog_subset&url=https%3A%2F%2F…%2Fdem.tif&bbox_crs=4326`.
 *
 * The id is validated against the checked-in menu catalog
 * (`whiteboxToolFromSearch`), which loads only when the link is there. A
 * **known** id preselects the tool — and, when the URL carries parameters,
 * dispatches a re-run-style request so the dialog overlays those values on the
 * tool's defaults once its catalog finishes loading, exactly like the History
 * "re-run" path (`ProcessingDialog` consumes `ui.processingRerun` +
 * `ui.processingInitialTool`). A present-but-**unknown** id still opens the
 * dialog with no preselection rather than silently doing nothing; its
 * parameters can't be mapped without a tool, so they are dropped.
 *
 * The query string is read once on mount, so later in-app state changes never
 * re-trigger it. Works identically in the web and desktop builds: it touches
 * only `window.location.search` and the shared store.
 */
export function useWhiteboxToolUrl(): void {
  const setProcessingOpen = useAppStore((state) => state.setProcessingOpen);
  const setProcessingInitialTool = useAppStore((state) => state.setProcessingInitialTool);
  const setProcessingRerun = useAppStore((state) => state.setProcessingRerun);

  useEffect(() => {
    const { search } = window.location;
    if (!new URLSearchParams(search).get(WHITEBOX_TOOL_PARAM)?.trim()) return;
    let cancelled = false;

    void import("../lib/whitebox-tool-url").then(
      ({ whiteboxToolFromSearch }) => {
        const target = whiteboxToolFromSearch(search);
        if (cancelled || !target) return;

        if (!target.known) {
          // Unknown id: open Processing without preselecting a tool. Clear any stale
          // pending id so the dialog lands on its default tool rather than a leftover.
          setProcessingInitialTool(null);
          setProcessingOpen(true);
          return;
        }

        // Known id. When the URL carries tool parameters, queue a re-run-style
        // request that pre-fills the form (the rerun effect overlays the values on
        // the tool's defaults once the catalog is loaded). Pair it with the
        // initial-tool stash, which clears the list filters and selects the tool —
        // exactly how the History panel opens a whitebox re-run.
        if (Object.keys(target.parameters).length > 0) {
          setProcessingRerun({
            kind: "whitebox",
            toolId: target.toolId,
            parameters: target.parameters,
          });
        }
        setProcessingInitialTool(target.toolId);
        setProcessingOpen(true);
      },
      (error: unknown) => {
        if (cancelled) return;
        console.warn("[tool link] failed to load the tool catalog", error);
        notify.error(i18next.t("notifications.dialogLoadFailed"), { error });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [setProcessingInitialTool, setProcessingRerun, setProcessingOpen]);
}
