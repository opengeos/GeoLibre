// Loader for the deployment policy's read-only Layer Library bundle (issue #4242).
//
// Reads `layerLibrary.url` from the active deployment policy (falling back to
// `VITE_GEOLIBRE_LAYER_LIBRARY_URL`), fetches the JSON bundle separately from
// startup, normalizes entries through `normalizeLayerLibraryEntries`, prefixes
// each id with `deployment:` so user imports cannot collide with it, and stores
// the entries in the separate `deploymentLayerLibrary` slice.

import {
  DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX,
  LAYER_LIBRARY_BUNDLE_TYPE,
  LAYER_LIBRARY_BUNDLE_VERSION,
  normalizeLayerLibraryEntries,
  useAppStore,
  type LayerLibraryEntry,
} from "@geolibre/core";
import {
  getDeploymentPolicy,
  getDeploymentPolicyRevision,
  getGroupDeploymentPolicy,
  readDeploymentEnvValue,
} from "./deployment-env";
import { withoutLocalFileAccess } from "./deployment-library-local-files";

/** How long a bundle fetch may take before failing into the section error state. */
export const DEPLOYMENT_LAYER_LIBRARY_TIMEOUT_MS = 15_000;

/**
 * Resolve the configured deployment Layer Library URL, preferring the active
 * deployment policy over the runtime/build env (which a group policy ignores). Relative URLs are resolved
 * against the page's base URI when running in a browser.
 */
export function resolveDeploymentLayerLibraryUrl(): string | null {
  // A group policy replaces the startup library, so one that names none offers
  // none: the env fallback would bring back the startup library's URL, which the
  // container also writes to the runtime config.
  const raw =
    getDeploymentPolicy()?.layerLibrary?.url ??
    (getGroupDeploymentPolicy()
      ? undefined
      : readDeploymentEnvValue("VITE_GEOLIBRE_LAYER_LIBRARY_URL"));
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (typeof document !== "undefined" && document.baseURI) {
    try {
      return new URL(trimmed, document.baseURI).href;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Parse a deployment Layer Library JSON bundle (either a `geolibre-layer-library`
 * v1 envelope or a bare entries array), normalize its entries, and prefix every
 * id with {@link DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX}.
 *
 * Unlike manual file import, an empty `entries: []` array is accepted cleanly,
 * and entries cannot refer to files on the user's machine.
 */
export function parseDeploymentLayerLibraryBundle(json: string): LayerLibraryEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Deployment layer library is not valid JSON.");
  }
  let rawEntries: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (record.type === LAYER_LIBRARY_BUNDLE_TYPE) {
      if (record.version !== LAYER_LIBRARY_BUNDLE_VERSION) {
        throw new Error("Unsupported deployment layer library version.");
      }
      if (!Array.isArray(record.entries)) {
        throw new Error("Deployment layer library entries must be an array.");
      }
      rawEntries = record.entries;
    }
  }
  if (rawEntries === null) {
    throw new Error("Not a valid deployment layer library bundle.");
  }
  const normalized = normalizeLayerLibraryEntries(withoutLocalFileAccess(rawEntries));
  const prefixed: LayerLibraryEntry[] = [];
  const seen = new Set<string>();
  for (const entry of normalized) {
    const id = entry.id.startsWith(DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX)
      ? entry.id
      : `${DEPLOYMENT_LAYER_LIBRARY_ID_PREFIX}${entry.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    prefixed.push({ ...entry, id });
  }
  return prefixed;
}

export interface LoadDeploymentLayerLibraryOptions {
  url?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

let activeLoadGeneration = 0;
let activeLoadAbort: AbortController | null = null;
let activeLoadPromise: Promise<LayerLibraryEntry[]> | null = null;
let lastLoadedUrl: string | null = null;
let lastLoadedPolicyRevision = -1;

/**
 * Load (or reload) the deployment Layer Library bundle into the store.
 *
 * Never rejects: on a network, HTTP, timeout, or parse failure, logs a warning,
 * empties the deployment list, and marks `deploymentLayerLibraryStatus` as
 * `"error"` so the Browser panel can tell the user while the rest of the app
 * keeps working.
 */
export function loadDeploymentLayerLibrary(
  options: LoadDeploymentLayerLibraryOptions = {},
): Promise<LayerLibraryEntry[]> {
  const url = options.url !== undefined ? options.url : resolveDeploymentLayerLibraryUrl();
  const policyRevision = getDeploymentPolicyRevision();

  activeLoadAbort?.abort();
  activeLoadAbort = null;
  const generation = ++activeLoadGeneration;
  const urlChanged = lastLoadedUrl !== url;
  lastLoadedUrl = url;
  lastLoadedPolicyRevision = policyRevision;

  if (!url) {
    useAppStore.getState().setDeploymentLayerLibrary([], "idle", null);
    activeLoadPromise = Promise.resolve([]);
    return activeLoadPromise;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  activeLoadAbort = controller;
  const timeoutMs = options.timeoutMs ?? DEPLOYMENT_LAYER_LIBRARY_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // Another bundle's entries (a group policy that ended, say) must not stay
  // addable while this one loads. A reload of the same bundle keeps its rows.
  if (urlChanged) useAppStore.getState().setDeploymentLayerLibrary([], "loading", null);
  else useAppStore.getState().setDeploymentLayerLibraryStatus("loading", null);

  const run = (async (): Promise<LayerLibraryEntry[]> => {
    try {
      const response = await fetchImpl(url, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      }
      const text = await response.text();
      const entries = parseDeploymentLayerLibraryBundle(text);
      if (generation !== activeLoadGeneration) return entries;
      useAppStore.getState().setDeploymentLayerLibrary(entries, "loaded", null);
      return entries;
    } catch (error) {
      if (generation !== activeLoadGeneration) return [];
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[deployment-layer-library] Failed to load "${url}":`, error);
      useAppStore.getState().setDeploymentLayerLibrary([], "error", message);
      return [];
    } finally {
      clearTimeout(timer);
      if (activeLoadAbort === controller) {
        activeLoadAbort = null;
      }
    }
  })();

  activeLoadPromise = run;
  return run;
}

/**
 * Resolves once the active deployment policy's Layer Library bundle has loaded
 * or failed. Starts the load on demand if a URL is configured and has not been
 * fetched for the current policy revision yet. A load that a policy change
 * replaces is not the end of the wait: the replacement is awaited too.
 */
export async function waitForDeploymentLayerLibrary(): Promise<void> {
  for (;;) {
    const url = resolveDeploymentLayerLibraryUrl();
    const revision = getDeploymentPolicyRevision();
    if (!url) {
      if (lastLoadedUrl !== null) void loadDeploymentLayerLibrary({ url: null });
      return;
    }
    const isCurrent =
      activeLoadPromise !== null &&
      lastLoadedUrl === url &&
      lastLoadedPolicyRevision === revision &&
      useAppStore.getState().deploymentLayerLibraryStatus !== "idle";
    const load = isCurrent ? activeLoadPromise : loadDeploymentLayerLibrary({ url });
    await load;
    if (load === activeLoadPromise && getDeploymentPolicyRevision() === revision) return;
  }
}

/** Reset internal loader state between unit tests. */
export function __resetDeploymentLayerLibraryForTests(): void {
  activeLoadAbort?.abort();
  activeLoadAbort = null;
  activeLoadGeneration += 1;
  activeLoadPromise = null;
  lastLoadedUrl = null;
  lastLoadedPolicyRevision = -1;
}
