/**
 * Wires the strict offline policy into the running app: resolves it
 * from deployment.json and the user's Settings, keeps it current when either
 * changes, and feeds it to every enforcement point that is not the webview
 * fetch wrapper itself (installed earlier in main.tsx): MapLibre's request
 * transform, the service worker and a runtime CSP.
 */
// Subpath import on purpose: the package index would put the whole map package
// (MapCanvas, layer sync, COG, ArcGIS) on the boot path.
import { setMapRequestFilter } from "@geolibre/map/request-policy";
import { useDesktopSettingsStore } from "../hooks/useDesktopSettings";
import { getDeploymentPolicy, subscribeDeploymentPolicy } from "./deployment-env";
import { aiProviderPolicyFromDeployment, setAiProviderPolicySource } from "./ai-provider-policy";
import {
  bridgeNetworkPolicyToServiceWorker,
  getNetworkPolicy,
  isRequestAllowed,
  isStrictOffline,
  recordBlockedRequest,
  resolveNetworkPolicy,
  setNetworkPolicy,
  strictOfflineCspContent,
  type NetworkPolicy,
} from "./network-policy";

const CSP_META_ID = "geolibre-strict-offline-csp";

/** Recompute the active policy from its two sources. */
export function syncNetworkPolicy(): NetworkPolicy {
  const policy = resolveNetworkPolicy({
    deployment: getDeploymentPolicy()?.network ?? null,
    settingsStrictOffline: useDesktopSettingsStore.getState().desktopSettings.network.strictOffline,
  });
  setNetworkPolicy(policy);
  return policy;
}

/**
 * A `<meta http-equiv="Content-Security-Policy">` inserted at runtime only
 * ever tightens the page's policy, and the browser enforces it for element
 * loads (`<img>`, `<link>`, fonts, frames, workers) the fetch wrapper never
 * sees. It cannot be lifted without a reload, which Settings says.
 */
export function applyStrictOfflineCsp(doc: Document, policy: NetworkPolicy): boolean {
  if (policy.mode !== "strict-offline") return false;
  if (doc.getElementById(CSP_META_ID)) return false;
  const meta = doc.createElement("meta");
  meta.id = CSP_META_ID;
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = strictOfflineCspContent(policy);
  (doc.head ?? doc.documentElement).appendChild(meta);
  return true;
}

/** Install every policy consumer. Returns the uninstaller (tests). */
export function startNetworkPolicy(): () => void {
  const apply = () => {
    const policy = syncNetworkPolicy();
    if (typeof document !== "undefined") applyStrictOfflineCsp(document, policy);
  };
  apply();

  const unsubscribeDeployment = subscribeDeploymentPolicy(apply);
  const unsubscribeSettings = useDesktopSettingsStore.subscribe((state, previous) => {
    if (
      state.desktopSettings.network.strictOffline !== previous.desktopSettings.network.strictOffline
    ) {
      apply();
    }
  });

  setMapRequestFilter((url) => {
    if (isRequestAllowed(url, getNetworkPolicy())) return true;
    recordBlockedRequest(url, "fetch");
    return false;
  });

  // The deployment's ai.providers / ai.endpoints and the network mode decide
  // which assistant providers resolve at all.
  setAiProviderPolicySource(() =>
    aiProviderPolicyFromDeployment(getDeploymentPolicy(), isStrictOffline()),
  );

  const unbridge = bridgeNetworkPolicyToServiceWorker(
    typeof navigator === "undefined" ? undefined : navigator.serviceWorker,
  );

  return () => {
    unsubscribeDeployment();
    unsubscribeSettings();
    unbridge();
    setMapRequestFilter(null);
    setAiProviderPolicySource(null);
  };
}
