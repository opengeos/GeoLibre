import type { DeploymentPolicy } from "./deployment-policy";
import type { AssistantProviderConfig, AssistantProviderId } from "./assistant/provider";
import { isLoopbackHost } from "./network-policy";

/**
 * Local model option by deployment policy.
 *
 * `deployment.json › ai.providers` names the assistant providers an
 * installation may use and `ai.endpoints` the origins an Ollama-compatible or
 * custom OpenAI-compatible endpoint must be served from. This module turns
 * those two lists and the network mode into one verdict per resolved provider
 * configuration, applied inside `configForProvider` so every consumer (the
 * assistant panel, profiles, auto-selection) sees only what the deployment
 * allows. In strict offline mode a provider is usable only when it is local:
 * the in-browser WebGPU model, or an endpoint on loopback. No model call and
 * no UI live here; the module is pure apart from the installed policy source.
 */

export type AiProviderRefusal = "provider-not-listed" | "endpoint-not-listed" | "strict-offline";

export interface AiProviderPolicy {
  /** `ai.providers`; `undefined` allows every provider. */
  providers?: readonly string[];
  /** `ai.endpoints`; `undefined` allows any endpoint origin. */
  endpoints?: readonly string[];
  strictOffline: boolean;
}

export type AiProviderVerdict =
  | { ok: true; local: boolean }
  | { ok: false; local: boolean; reason: AiProviderRefusal };

/** Providers that reach a model through a base URL the user or deployment chose. */
const ENDPOINT_PROVIDERS: ReadonlySet<AssistantProviderId> = new Set(["ollama", "custom"]);

/** Origin (`scheme://host[:port]`, lower-case) of a base URL, or null when it does not parse. */
export function endpointOrigin(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin.toLowerCase();
  } catch {
    return null;
  }
}

/** True when the configuration never leaves the machine: WebGPU, or an endpoint on loopback. */
export function isLocalProviderConfig(
  config: Pick<AssistantProviderConfig, "provider" | "baseURL">,
): boolean {
  if (config.provider === "webgpu") return true;
  if (!ENDPOINT_PROVIDERS.has(config.provider)) return false;
  try {
    return Boolean(config.baseURL) && isLoopbackHost(new URL(config.baseURL!).hostname);
  } catch {
    return false;
  }
}

/** Decide whether a resolved configuration may be used under the policy. */
export function judgeProviderConfig(
  config: Pick<AssistantProviderConfig, "provider" | "baseURL">,
  policy: AiProviderPolicy,
): AiProviderVerdict {
  const local = isLocalProviderConfig(config);
  if (policy.providers && !policy.providers.includes(config.provider)) {
    return { ok: false, local, reason: "provider-not-listed" };
  }
  if (policy.endpoints && ENDPOINT_PROVIDERS.has(config.provider)) {
    const origin = endpointOrigin(config.baseURL);
    const listed = new Set(
      policy.endpoints.map((entry) => endpointOrigin(entry) ?? entry.toLowerCase()),
    );
    if (!origin || !listed.has(origin)) return { ok: false, local, reason: "endpoint-not-listed" };
  }
  if (policy.strictOffline && !local) return { ok: false, local, reason: "strict-offline" };
  return { ok: true, local };
}

/** The policy a parsed deployment document and the current network mode yield. */
export function aiProviderPolicyFromDeployment(
  deployment: Pick<DeploymentPolicy, "ai"> | null | undefined,
  strictOffline: boolean,
): AiProviderPolicy {
  return {
    ...(deployment?.ai?.providers ? { providers: [...deployment.ai.providers] } : {}),
    ...(deployment?.ai?.endpoints ? { endpoints: [...deployment.ai.endpoints] } : {}),
    strictOffline,
  };
}

const OPEN_POLICY: AiProviderPolicy = { strictOffline: false };
let policySource: (() => AiProviderPolicy) | null = null;

/** Install the host's policy source (deployment policy + network mode); `null` restores "everything allowed". */
export function setAiProviderPolicySource(source: (() => AiProviderPolicy) | null): void {
  policySource = source;
}

export function currentAiProviderPolicy(): AiProviderPolicy {
  return policySource ? policySource() : OPEN_POLICY;
}

/** `config` when the installed policy allows it, else `null` (the provider reads as "not configured"). */
export function applyAiProviderPolicy<
  T extends Pick<AssistantProviderConfig, "provider" | "baseURL">,
>(config: T | null): T | null {
  if (!config) return null;
  return judgeProviderConfig(config, currentAiProviderPolicy()).ok ? config : null;
}

let availabilityProbe: (() => boolean) | null = null;

/**
 * The assistant module registers a probe answering "is any provider usable
 * right now" (after the policy); callers ask it in strict offline mode, where
 * only a local model keeps the assistant on.
 */
export function registerAssistantAvailabilityProbe(probe: (() => boolean) | null): void {
  availabilityProbe = probe;
}

export function localAssistantAvailable(): boolean {
  try {
    return availabilityProbe ? availabilityProbe() : false;
  } catch {
    return false;
  }
}
