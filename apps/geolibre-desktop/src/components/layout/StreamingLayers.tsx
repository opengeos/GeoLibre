import { useStreamingLayers } from "../../hooks/desktop-shell/useStreamingLayers";
import { StreamingStatusOverlay } from "./StreamingStatusOverlay";

/**
 * Runs the project's streaming layers and shows their status over the map. The
 * shell loads it with the first streaming layer and keeps it mounted across
 * layer removals so the hook sees the last one removed to stop it; if the map
 * error boundary unmounts it, cleanup stops active streams and clears runtime
 * state before any remount.
 */
export function StreamingLayers() {
  useStreamingLayers();
  return <StreamingStatusOverlay />;
}
