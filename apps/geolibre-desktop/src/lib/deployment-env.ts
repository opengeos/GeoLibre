// Reads the deployment env the Docker entrypoint injects at container startup.
//
// `docker/entrypoint.sh` rewrites `geolibre-runtime-config.js` on every boot,
// setting `window.__GEOLIBRE_DEPLOYMENT_ENV__` to a JSON object of
// `VITE_*`-keyed values. `index.html` pulls that script in before the bundle, so
// the values are on `window` by the time any module reads them. This is how an
// operator repoints a *prebuilt* image with `-e GEOLIBRE_…=…` instead of
// rebuilding it.
//
// One exception to the `VITE_*` rule: the entrypoint also writes the bare
// `GEOLIBRE_NASA_OPERA_NEWS_PROXY_ENDPOINT`, whose reader is a plugin loaded from
// outside this repo and so is not bound by our naming. It is published alongside
// the `VITE_*` aliases this module reads, not instead of them, so nothing here
// needs to handle it.
//
// Precedence for anything configurable is `deployment.json` (the active policy,
// issue #2783), then this deployment env, then the build-time Vite env — each is
// a more specific statement than the next, and the published image is built with
// the defaults. The policy is folded in as an overlay on the deployment env, so
// every reader that goes through `readDeploymentEnv` honours it.

import { getBuildEnvironment } from "@geolibre/core";
import type { DeploymentPolicy, NetworkDeploymentPolicy, PluginsPolicy } from "./deployment-policy";

/** A `VITE_*`-keyed env record, from either the build or the deployment. */
export type EnvRecord = Record<string, string | undefined> | undefined;

/**
 * Stand-in `VITE_GEOLIBRE_OVERPASS_URL` for an invalid `osm` policy section. It
 * is deliberately not a URL, so the OSM downloader rejects it and fails closed.
 */
export const INVALID_OVERPASS_URL = "invalid";

let basePolicy: DeploymentPolicy | null = null;
let groupPolicy: DeploymentPolicy | null = null;
let activePolicy: DeploymentPolicy | null = null;
let policyOverlay: Record<string, string> = {};
let policyRevision = 0;
const policyListeners = new Set<() => void>();

function notifyPolicyListeners(): void {
  policyRevision += 1;
  for (const listener of policyListeners) {
    listener();
  }
}

/** Strictness order of the network modes; a group policy may only move up. */
const NETWORK_MODE_RANK = { online: 0, institutional: 1, "strict-offline": 2 } as const;

/**
 * The network section that results when a group policy meets the machine's.
 * The stricter mode wins (an unset mode counts as the least strict), and the
 * allowlists are the machine-wide document's whenever it has them: a remote
 * party must not widen what the operator opened, nor reopen what it closed.
 */
export function tightenNetworkPolicy(
  base: NetworkDeploymentPolicy,
  group: NetworkDeploymentPolicy | undefined,
): NetworkDeploymentPolicy {
  if (!group) return base;
  const baseRank = base.mode ? NETWORK_MODE_RANK[base.mode] : -1;
  const groupRank = group.mode ? NETWORK_MODE_RANK[group.mode] : -1;
  const mode = groupRank > baseRank ? group.mode : base.mode;
  const lists = (["allowedOrigins", "remoteDatasetHosts", "databaseHosts"] as const).flatMap(
    (key) => {
      const value = base[key] !== undefined ? base[key] : group[key];
      return value === undefined ? [] : [[key, value] as const];
    },
  );
  return { ...(mode ? { mode } : {}), ...Object.fromEntries(lists) };
}

function sameNetworkPolicy(a: NetworkDeploymentPolicy, b: NetworkDeploymentPolicy): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The plugin trust fields that result when a group policy meets the machine's.
 * The trust anchors (`registrySigningKeys`, `publisherKeys`) and, once the
 * machine lists registry keys, `registryUrl` stay the machine-wide document's
 * whenever it sets them; the three `require*` switches can only move towards
 * strict: a group policy cannot turn `requireBundleHash` off unless the
 * machine already did, nor turn `requirePublisherSignature` or
 * `requireSandboxForUntrusted` off once the machine turned them on. Every
 * other plugin field is the group's, as before.
 */
export function tightenPluginTrustPolicy(
  base: PluginsPolicy | undefined,
  group: PluginsPolicy | undefined,
): PluginsPolicy | undefined {
  if (!base) return group;
  const next: PluginsPolicy = { ...(group ?? {}) };
  for (const key of ["registrySigningKeys", "publisherKeys"] as const) {
    if (base[key] !== undefined) next[key] = base[key];
    else if (next[key] === undefined) delete next[key];
  }
  if (base.registrySigningKeys !== undefined && base.registrySigningKeys.length > 0) {
    if (base.registryUrl !== undefined) next.registryUrl = base.registryUrl;
    else delete next.registryUrl;
  }
  if (base.requireBundleHash !== false && next.requireBundleHash === false) {
    delete next.requireBundleHash;
  }
  for (const key of ["requirePublisherSignature", "requireSandboxForUntrusted"] as const) {
    if (base[key] === true) next[key] = true;
  }
  return group === undefined && Object.keys(next).length === 0 ? undefined : next;
}

function samePluginsPolicy(a: PluginsPolicy | undefined, b: PluginsPolicy | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function sanitizeRemoteGroupPolicy(
  policy: DeploymentPolicy,
  base: DeploymentPolicy | null,
): DeploymentPolicy {
  let next: DeploymentPolicy = policy;
  // The network egress policy of the machine belongs to its operator: a group
  // policy from the projects server may tighten it, never lift it.
  if (base?.network !== undefined) {
    const network = tightenNetworkPolicy(base.network, next.network);
    if (next.network === undefined || !sameNetworkPolicy(network, next.network)) {
      console.warn(
        "[deployment-policy] a group deployment policy can only tighten the machine-wide 'network' section; keeping the stricter mode and the machine-wide allowlists",
      );
    }
    next = { ...next, network };
  }
  if (next.plugins?.fileAccess !== undefined) {
    console.warn(
      "[deployment-policy] ignoring 'plugins.fileAccess' in group deployment policy; only machine-wide deployment.json is honoured",
    );
    const { fileAccess: _ignored, ...restPlugins } = next.plugins;
    next = { ...next, plugins: restPlugins };
  }
  // The registry trust anchors and the install/sandbox requirements belong to
  // the machine's operator too: a group policy may add to them, never remove.
  if (base?.plugins !== undefined) {
    const plugins = tightenPluginTrustPolicy(base.plugins, next.plugins);
    if (!samePluginsPolicy(plugins, next.plugins)) {
      console.warn(
        "[deployment-policy] a group deployment policy can only tighten the machine-wide plugin trust settings; keeping the machine-wide signing keys, registry URL and require* switches",
      );
      next = plugins === undefined ? next : { ...next, plugins };
    }
  }
  // Remote group policies may disable sharing ("off"), but must never redirect
  // sharing.shareUrl to a different host (which could exfiltrate member
  // credentials). Preserve the base deployment's shareUrl when set.
  if (next.sharing?.shareUrl !== undefined && next.sharing.shareUrl !== "off") {
    console.warn(
      "[deployment-policy] ignoring 'sharing.shareUrl' redirect in group deployment policy; only 'off' is honoured",
    );
    const { shareUrl: _ignoredShareUrl, ...restSharing } = next.sharing;
    next = {
      ...next,
      sharing:
        base?.sharing?.shareUrl !== undefined
          ? { ...restSharing, shareUrl: base.sharing.shareUrl }
          : Object.keys(restSharing).length > 0
            ? restSharing
            : undefined,
    };
  } else if (next.sharing?.shareUrl === undefined && base?.sharing?.shareUrl !== undefined) {
    next = {
      ...next,
      sharing: {
        ...next.sharing,
        shareUrl: base.sharing.shareUrl,
      },
    };
  }
  return next;
}

function recomputeActivePolicy(): void {
  activePolicy = groupPolicy ? sanitizeRemoteGroupPolicy(groupPolicy, basePolicy) : basePolicy;
  policyOverlay = policyEnvOverlay(activePolicy);
  notifyPolicyListeners();
}

/**
 * The `VITE_*` keys a policy contributes to the deployment env. A key appears
 * only when its source field is present; fields a string cannot express
 * ("unset", empty list) are read from the policy directly by their consumers.
 */
export function policyEnvOverlay(policy: DeploymentPolicy | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!policy) return out;
  if (policy.sharing?.shareUrl !== undefined) out.VITE_GEOLIBRE_SHARE_URL = policy.sharing.shareUrl;
  if (policy.sharing?.collabUrl !== undefined) {
    out.VITE_GEOLIBRE_COLLAB_URL = policy.sharing.collabUrl;
  }
  if (policy.geolens?.url !== undefined) out.VITE_GEOLENS_DEFAULT_URL = policy.geolens.url;
  if (policy.osm?.overpassUrl !== undefined) {
    out.VITE_GEOLIBRE_OVERPASS_URL = policy.osm.overpassUrl;
  } else if (policy.osmInvalid) {
    // Any value setOverpassEndpoint rejects makes OSM downloads fail closed.
    out.VITE_GEOLIBRE_OVERPASS_URL = INVALID_OVERPASS_URL;
  }
  if (policy.branding?.appName !== undefined) out.VITE_GEOLIBRE_APP_NAME = policy.branding.appName;
  if (policy.services?.catalog !== undefined) {
    out.VITE_GEOLIBRE_SERVICES = JSON.stringify({
      services: policy.services.catalog,
    });
  }
  if (policy.services?.builtins !== undefined) {
    out.VITE_GEOLIBRE_BUILTIN_SERVICES = policy.services.builtins ? "on" : "off";
  }
  if (policy.layerLibrary?.url !== undefined) {
    out.VITE_GEOLIBRE_LAYER_LIBRARY_URL = policy.layerLibrary.url;
  }
  if (policy.basemaps?.regional !== undefined) {
    out.VITE_GEOLIBRE_DISABLE_REGIONAL_BASEMAPS = policy.basemaps.regional ? "0" : "1";
  }
  if (policy.ai?.enabled === true) out.VITE_GEOLIBRE_AI_URL = "/ai";
  return out;
}

/** The active deployment policy (group policy when signed in and matched, else base policy). */
export function getDeploymentPolicy(): DeploymentPolicy | null {
  return activePolicy;
}

/** The base startup deployment.json policy, independent of any active group policy. */
export function getBaseDeploymentPolicy(): DeploymentPolicy | null {
  return basePolicy;
}

/** The active group deployment policy from the projects server, or null when on base policy. */
export function getGroupDeploymentPolicy(): DeploymentPolicy | null {
  return groupPolicy;
}

/** Monotonic revision incremented whenever the active deployment policy changes. */
export function getDeploymentPolicyRevision(): number {
  return policyRevision;
}

/** Subscribe to changes in the active deployment policy. */
export function subscribeDeploymentPolicy(listener: () => void): () => void {
  policyListeners.add(listener);
  return () => {
    policyListeners.delete(listener);
  };
}

/** Install (or with null, clear) the base deployment policy and clear any group policy. */
export function setDeploymentPolicy(policy: DeploymentPolicy | null): void {
  basePolicy = policy;
  groupPolicy = null;
  recomputeActivePolicy();
}

/**
 * Install a validated group deployment policy for the signed-in identity, or
 * pass null to restore the base deployment policy cleanly.
 */
export function setGroupDeploymentPolicy(policy: DeploymentPolicy | null): void {
  if (policy === null && groupPolicy === null) return;
  groupPolicy = policy;
  recomputeActivePolicy();
}

/** The deployment env on `window` overlaid only with the base startup policy (never a group policy). */
export function readBaseDeploymentEnv(): EnvRecord {
  const windowEnv =
    typeof window === "undefined"
      ? undefined
      : (window as unknown as { __GEOLIBRE_DEPLOYMENT_ENV__?: EnvRecord })
          .__GEOLIBRE_DEPLOYMENT_ENV__;
  const baseOverlay = policyEnvOverlay(basePolicy);
  if (Object.keys(baseOverlay).length === 0) return windowEnv;
  return { ...windowEnv, ...baseOverlay };
}

/**
 * Read one `VITE_*` variable from the base startup policy, runtime env, and
 * build env, bypassing any active group policy overlay.
 */
export function readBaseDeploymentEnvValue(
  key: string,
  buildEnv: EnvRecord = getBuildEnvironment() as EnvRecord,
): string | undefined {
  // Pass `{}` when no base env exists so readDeploymentEnvValue does not fall
  // back to its default `readDeploymentEnv()` parameter (which includes the
  // active group policy overlay).
  return readDeploymentEnvValue(key, readBaseDeploymentEnv() ?? {}, buildEnv);
}

/** The deployment env on `window` with the policy overlaid; undefined if neither exists. */
export function readDeploymentEnv(): EnvRecord {
  const windowEnv =
    typeof window === "undefined"
      ? undefined
      : (window as unknown as { __GEOLIBRE_DEPLOYMENT_ENV__?: EnvRecord })
          .__GEOLIBRE_DEPLOYMENT_ENV__;
  if (Object.keys(policyOverlay).length === 0) return windowEnv;
  return { ...windowEnv, ...policyOverlay };
}

/**
 * Read one `VITE_*` variable, preferring the deployment env over the build env.
 *
 * @param key - The variable name, e.g. `VITE_GEOLIBRE_SHARE_URL`.
 * @param deploymentEnv - Runtime env; defaults to the value on `window`.
 * @param buildEnv - Build-time env; defaults to the allowlisted build env.
 * @returns The first non-blank value found, or undefined when neither sets it.
 */
export function readDeploymentEnvValue(
  key: string,
  deploymentEnv: EnvRecord = readDeploymentEnv(),
  buildEnv: EnvRecord = getBuildEnvironment() as EnvRecord,
): string | undefined {
  for (const source of [deploymentEnv, buildEnv]) {
    const value = source?.[key];
    // Treat a blank string as unset: the entrypoint omits a key it has no value
    // for, but a hand-written config or a `-e VAR=` can still produce "".
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}
