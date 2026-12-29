/**
 * Feeds the basemap catalog policy from its two inputs: the
 * deployment's `basemaps` section (`keylessGoogle`, `unreviewed`) and the
 * strict offline network policy. The Basemaps panel reads the
 * current inputs whenever it builds its catalog.
 */
import { setBasemapCatalogPolicyInputs } from "@geolibre/plugins/basemap-catalog-policy";
import { getDeploymentPolicy, subscribeDeploymentPolicy } from "../deployment-env";
import { isStrictOffline, subscribeNetworkPolicy } from "./network-policy";

export function syncBasemapCatalogPolicy(): void {
  const basemaps = getDeploymentPolicy()?.basemaps;
  setBasemapCatalogPolicyInputs({
    keylessGoogle: basemaps?.keylessGoogle ?? true,
    unreviewed: basemaps?.unreviewed ?? true,
    strictOffline: isStrictOffline(),
  });
}

/** Install once at startup, after deployment.json has been applied. Returns the uninstaller. */
export function installBasemapCatalogPolicy(): () => void {
  syncBasemapCatalogPolicy();
  const unsubscribeDeployment = subscribeDeploymentPolicy(syncBasemapCatalogPolicy);
  const unsubscribeNetwork = subscribeNetworkPolicy(syncBasemapCatalogPolicy);
  return () => {
    unsubscribeDeployment();
    unsubscribeNetwork();
  };
}
