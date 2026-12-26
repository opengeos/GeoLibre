import { useStreamingLayers } from "../../hooks/desktop-shell/useStreamingLayers";
import { StreamingStatusOverlay } from "./StreamingStatusOverlay";

/**
 * Runs the project's streaming layers and shows their status over the map. The
 * shell loads it with the first streaming layer and keeps it mounted, as the
 * hook has to see the last one removed to stop it.
 */
export function StreamingLayers() {
  useStreamingLayers();
  return <StreamingStatusOverlay />;
}
