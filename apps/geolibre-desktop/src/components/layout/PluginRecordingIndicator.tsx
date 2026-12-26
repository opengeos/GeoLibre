import { Circle, Square } from "lucide-react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useFullscreenElement } from "../../hooks/useFullscreenElement";
import { pluginDisplayName } from "../../lib/plugin-display-name";
import { usePluginRecordingStore } from "../../lib/plugin-map-recording";

/**
 * Shown for as long as a plugin records the map, with a Stop button. Mounted at
 * the app root so it is there in every layout, above everything else, and moved
 * into the fullscreen element when there is one. The plugin API has no way to
 * hide it. It is not part of the video, which captures only the map canvas.
 */
export function PluginRecordingIndicator() {
  const { t } = useTranslation();
  const recording = usePluginRecordingStore((state) => state.recording);
  const fullscreenEl = useFullscreenElement(recording !== null);
  const message = recording
    ? t("recordVideo.pluginRecording", {
        plugin: pluginDisplayName(t, { id: recording.pluginId, name: recording.pluginName }),
      })
    : "";
  const minutes = Math.floor((recording?.elapsed ?? 0) / 60);
  const seconds = String((recording?.elapsed ?? 0) % 60).padStart(2, "0");

  const pill = recording && (
    <div
      data-testid="plugin-recording-indicator"
      // An open dialog must not take a click on Stop for a click outside it.
      onPointerDown={(event) => event.stopPropagation()}
      className="pointer-events-auto fixed start-1/2 top-3 z-[2147483647] flex max-w-[min(92vw,32rem)] -translate-x-1/2 items-center gap-2 rounded-full border bg-card px-3 py-1 text-xs font-medium text-card-foreground shadow-lg rtl:translate-x-1/2"
    >
      <Circle
        aria-hidden="true"
        className="h-2.5 w-2.5 shrink-0 fill-current text-red-500 motion-safe:animate-pulse"
      />
      <span className="truncate">{message}</span>
      <span className="tabular-nums text-muted-foreground">{`${minutes}:${seconds}`}</span>
      <button
        type="button"
        onClick={recording.stop}
        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-destructive px-2 py-0.5 text-destructive-foreground hover:bg-destructive/90"
      >
        <Square aria-hidden="true" className="h-2.5 w-2.5 fill-current" />
        {t("recordVideo.stop")}
      </button>
    </div>
  );

  return (
    <>
      {/* Always mounted: a live region added together with its text is often not announced. */}
      <span role="status" className="sr-only">
        {message}
      </span>
      {fullscreenEl ? createPortal(pill, fullscreenEl) : pill}
    </>
  );
}
