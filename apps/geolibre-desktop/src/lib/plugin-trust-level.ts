// Plugin trust levels and the sandbox policy they imply.
//
// Every external plugin that loads is classed by where its code came from and
// what vouches for it, and the class decides whether the deployment may force
// it into the capability sandbox. The class and the runtime that actually ran
// are recorded per plugin so Manage Plugins can show them as badges instead of
// the user inferring trust from a URL.

import type {
  GeoLibreExternalPluginManifest,
  GeoLibrePluginRuntimeMode,
  GeoLibreSandboxCapability,
} from "@geolibre/plugins/runtime";
import type { DeploymentPolicy } from "./deployment-policy";
import type { PluginSource } from "./plugin-policy";
import { resolvePluginRuntimeMode } from "./sandboxed-plugin-runtime";

/**
 * - `first-party-bundled`: a drop-in baked into the build (`public/plugins/<id>/`),
 *   reviewed in-repo; host runtime allowed.
 * - `registry-reviewed`: installed from the deployment's registry with a reviewed
 *   `bundleSha256` pin (and optionally a publisher signature).
 * - `local-unsigned`: a zip, a plugin directory, or a manifest URL typed by hand;
 *   nothing but the user's say-so vouches for it.
 */
export type PluginTrustLevel = "first-party-bundled" | "registry-reviewed" | "local-unsigned";

export interface PluginTrustInput {
  source: PluginSource;
  /** Whether a reviewed bundle hash from the registry pins this plugin. */
  reviewedHash?: boolean;
}

export function classifyPluginTrust(input: PluginTrustInput): PluginTrustLevel {
  if (input.source === "bundled") return "first-party-bundled";
  if (input.source === "registry" && input.reviewedHash) return "registry-reviewed";
  return "local-unsigned";
}

export interface PluginSandboxDecisionInput extends PluginTrustInput {
  /** Registry entries may vouch for host execution with `trustedHost: true`. */
  trustedHost?: boolean;
}

/**
 * Whether deployment policy forces this plugin into the sandbox whatever its
 * manifest asks for. `plugins.requireSandboxForUntrusted` is off unless set:
 * plugins written for the host runtime keep working by default, and a
 * locked-down deployment turns the default-deny on.
 */
export function sandboxForcedByPolicy(
  input: PluginSandboxDecisionInput,
  policy: DeploymentPolicy | null,
): boolean {
  if (policy?.plugins?.requireSandboxForUntrusted !== true) return false;
  const trust = classifyPluginTrust(input);
  if (trust === "first-party-bundled") return false;
  if (trust === "registry-reviewed" && input.trustedHost === true) return false;
  return true;
}

export interface PluginRuntimeDecision {
  trust: PluginTrustLevel;
  runtime: GeoLibrePluginRuntimeMode;
  /** True when the manifest asked for the host runtime and policy overrode it. */
  sandboxForced: boolean;
}

/**
 * Resolve the runtime an external plugin runs in, after policy. A manifest that
 * declares `permissions` or asks for `worker`/`iframe` is sandboxed anyway; a
 * host-runtime manifest from an untrusted source is sandboxed when policy says
 * so, with no capabilities granted (default deny).
 */
export function decidePluginRuntime(
  manifest: Pick<GeoLibreExternalPluginManifest, "runtime" | "permissions">,
  input: PluginSandboxDecisionInput,
  policy: DeploymentPolicy | null,
): PluginRuntimeDecision {
  const trust = classifyPluginTrust(input);
  const forced = sandboxForcedByPolicy(input, policy);
  const unforced = resolvePluginRuntimeMode(manifest);
  const runtime = forced
    ? resolvePluginRuntimeMode(manifest, { requireSandboxForUntrusted: true })
    : unforced;
  return { trust, runtime, sandboxForced: forced && unforced === "host" };
}

/** What Manage Plugins shows for one loaded external plugin. */
export interface PluginTrustRecord extends PluginRuntimeDecision {
  pluginId: string;
  source: PluginSource;
  /** Capabilities the manifest requested; empty for a host plugin or a forced sandbox. */
  permissions: readonly GeoLibreSandboxCapability[];
  /**
   * Whether the hash the loaded code was checked against was announced by the
   * registry (a reviewed install or update). A trust-on-first-use pin, which
   * vouches for nothing but the first download, does not count.
   */
  hashPinned: boolean;
}

export function buildPluginTrustRecord(
  manifest: GeoLibreExternalPluginManifest,
  input: PluginSandboxDecisionInput,
  policy: DeploymentPolicy | null,
): PluginTrustRecord {
  const decision = decidePluginRuntime(manifest, input, policy);
  return {
    pluginId: manifest.id,
    source: input.source,
    ...decision,
    permissions: decision.runtime === "host" ? [] : (manifest.permissions?.capabilities ?? []),
    hashPinned: input.reviewedHash === true,
  };
}

/** The trust level a registry entry would get once installed. */
export function registryEntryTrustLevel(entry: { bundleSha256?: string }): PluginTrustLevel {
  return entry.bundleSha256 ? "registry-reviewed" : "local-unsigned";
}
