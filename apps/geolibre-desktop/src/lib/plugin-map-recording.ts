import { useAppStore } from "@geolibre/core";
import type * as GeoLibrePlugins from "@geolibre/plugins";
import { create } from "zustand";
import type { RecordMapOptions } from "./map-recorder";

/** How long a plugin's recording runs when it does not say. */
export const DEFAULT_PLUGIN_RECORDING_SECONDS = 60;
/**
 * The longest a plugin can record. The take is held in memory at about 12 Mbps,
 * so this is roughly 180 MB.
 */
export const MAX_PLUGIN_RECORDING_SECONDS = 120;

/** The running plugin recording, as `PluginRecordingIndicator` shows it. */
export interface PluginRecordingStatus {
  pluginId: string;
  pluginName: string;
  elapsed: number;
  stop: () => void;
}

/** Null while no plugin is recording. Not reachable from the plugin API. */
export const usePluginRecordingStore = create<{ recording: PluginRecordingStatus | null }>(() => ({
  recording: null,
}));

/** What the plugin manager's scope adds to a plugin's call. */
export interface PluginRecordingOwner {
  id: string;
  name: string;
  /** Aborted when the plugin stops being active. */
  signal: AbortSignal;
}

/** A plugin's number inside a range, or the fallback when it is not a number. */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Records the map for a plugin with `recordMapCanvas`. Resolves once
 * capture has begun. The recording ends at the first of: the plugin's `stop()`,
 * the user's Stop button, `maxSeconds`, the plugin's deactivation, or the map
 * being replaced (a renderer switch, or a renderer that rebuilds its map).
 * Whichever it was, `finished` and `stop()` give the same take.
 */
export async function startPluginMapRecording(
  map: RecordMapOptions["map"] | null | undefined,
  options: GeoLibrePlugins.GeoLibreMapRecordingOptions | undefined,
  owner: PluginRecordingOwner,
): Promise<GeoLibrePlugins.GeoLibreMapRecordingHandle> {
  if (!map) throw new Error("The map is not ready to be recorded.");
  const { fps, maxSeconds } = options ?? {};
  const canvas = map.getCanvas();

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (owner.signal.aborted) abort();
  owner.signal.addEventListener("abort", abort, { once: true });
  const renderer = useAppStore.getState().primaryRenderer;
  const unsubscribe = useAppStore.subscribe((state) => {
    if (state.primaryRenderer !== renderer) abort();
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: PluginRecordingStatus | null = null;
  const show = (elapsed: number) => {
    shown = { pluginId: owner.id, pluginName: owner.name, elapsed, stop: abort };
    usePluginRecordingStore.setState({ recording: shown });
  };
  let markStarted = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const run = async () => {
    // Loaded on first use, as the Record Video dialog is.
    const recorder = await import("./map-recorder");
    if (controller.signal.aborted) {
      throw new Error("The recording was stopped before it started.");
    }
    if (!canvas.isConnected) {
      throw new Error("The map is not ready to be recorded.");
    }
    const text = {
      title: typeof options?.title === "string" ? options.title : "",
      caption: typeof options?.caption === "string" ? options.caption : "",
      position: recorder.DEFAULT_CAPTION_POSITION,
    };
    return recorder.recordMapCanvas({
      map,
      caption: recorder.hasCaptionText(text) ? text : null,
      fps: clampNumber(fps, recorder.MIN_FPS, recorder.MAX_FPS, recorder.DEFAULT_FPS),
      signal: controller.signal,
      onStarted: () => {
        const seconds = clampNumber(
          maxSeconds,
          1,
          MAX_PLUGIN_RECORDING_SECONDS,
          DEFAULT_PLUGIN_RECORDING_SECONDS,
        );
        timer = setTimeout(abort, seconds * 1000);
        show(0);
        markStarted();
      },
      onElapsed: (seconds) => {
        // Some renderers rebuild their map in place, for example on a new token.
        if (!canvas.isConnected) abort();
        else show(seconds);
      },
    });
  };
  const finished = run().finally(() => {
    clearTimeout(timer);
    owner.signal.removeEventListener("abort", abort);
    unsubscribe();
    if (shown && usePluginRecordingStore.getState().recording === shown) {
      usePluginRecordingStore.setState({ recording: null });
    }
  });

  // The recorder rejects where it cannot start, and resolves with an empty take
  // when it was aborted first. Racing also marks a later rejection of `finished`
  // as handled, for a plugin that does not look at it.
  await Promise.race([
    started,
    finished.then(() => {
      throw new Error("The recording was stopped before it started.");
    }),
  ]);
  return {
    finished,
    stop: () => {
      abort();
      return finished;
    },
  };
}
