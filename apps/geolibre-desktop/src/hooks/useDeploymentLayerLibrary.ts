import { useEffect } from "react";
import { subscribeDeploymentPolicy } from "../lib/deployment-env";
import { loadDeploymentLayerLibrary } from "../lib/deployment-layer-library";

/**
 * Load the deployment policy's read-only Layer Library bundle on startup and
 * reload it whenever the active deployment policy changes (for example when a
 * group deployment policy activates or clears).
 */
export function useDeploymentLayerLibrary(): void {
  useEffect(() => {
    void loadDeploymentLayerLibrary();
    return subscribeDeploymentPolicy(() => {
      void loadDeploymentLayerLibrary();
    });
  }, []);
}
