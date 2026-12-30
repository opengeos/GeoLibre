import type {
  GeoLibreAppAPI,
  GeoLibreExternalPluginManifest,
  GeoLibrePlugin,
  GeoLibrePluginCapability,
  GeoLibrePluginRuntimeMode,
  PluginManager,
} from "@geolibre/plugins";
import {
  assertPluginApiCompatible,
  isValidPluginApiVersionRange,
  PluginApiIncompatibleError,
  resolveHostPluginApiVersion,
} from "@geolibre/plugins/runtime";
import { invoke } from "@tauri-apps/api/core";
import { sealSecureCredentialReads } from "./credential-store";
import {
  deletePluginArchive,
  getAllPluginArchives,
  putPluginArchive,
  type StoredPluginArchive,
} from "./plugin-archive-store";
import {
  bundleFromZipBytes,
  type ExternalPluginBundle,
  isExternalPluginManifest,
  isPluginAssistantInfo,
  isPluginEngineList,
  MAX_PLUGIN_ASSET_BYTES,
  MAX_PLUGIN_ASSISTANT_DESCRIPTION_LENGTH,
} from "./plugin-archive-unpack";
import {
  isManagedUrlSource,
  managedUrlSourcesForIds,
  pluginAssetUrlFromSource,
  resolvePluginAssetUrl,
  withPluginAssetCacheToken,
} from "./plugin-asset-url";
import { readBodyBytesWithCap } from "./capped-body";
import { isSafePluginAssetRelativePath } from "./plugin-asset-path";
import { loadPluginStyleReader } from "./plugin-layer-style";
import {
  computeLegacyPluginBundleHash,
  computePluginBundleHash,
  isPluginBundlePinRegistryReviewed,
  matchesPluginBundleHash,
  pinPluginBundle,
  removePluginBundlePin,
  verifyPluginBundleIntegrity,
} from "./plugin-integrity";
import {
  ensurePluginBlocklistLoaded,
  getBlocklistedBundle,
  hasPluginBlocklistEntries,
} from "./plugin-blocklist";
import {
  createSandboxedExternalPlugin,
  resolvePluginRuntimeMode,
} from "./sandboxed-plugin-runtime";
import { buildPluginTrustRecord, type PluginTrustRecord } from "./plugin-trust-level";
import { isTauri } from "./tauri-io";
import type { DeploymentPolicy } from "./deployment-policy";
import { getDeploymentPolicy } from "./deployment-env";
import {
  blocklistedDecision,
  evaluatePlugin,
  type PluginDenialDecision,
  type PluginPolicyDenial,
  type PluginSource,
} from "./plugin-policy";

export class PluginPolicyError extends Error implements ExternalPluginLoadIssue {
  public readonly policyDenial: PluginPolicyDenial;

  constructor(
    public readonly archiveName: string,
    decision: PluginDenialDecision,
    public readonly sourceUrl?: string,
  ) {
    super(decision.reason);
    this.name = "PluginPolicyError";
    this.policyDenial = decision.denial;
  }
}

function enforcePluginPolicy(
  id: string,
  source: PluginSource,
  policy: DeploymentPolicy | null,
  archiveName: string,
  sourceUrl?: string,
): void {
  const decision = evaluatePlugin(id, source, policy);
  if (!decision.allowed) throw new PluginPolicyError(archiveName, decision, sourceUrl);
}

interface ExternalPluginBundleError {
  archiveName: string;
  message: string;
}

interface ExternalPluginBundleLoadResult {
  pluginsDirectories: string[];
  bundles: ExternalPluginBundle[];
  errors: ExternalPluginBundleError[];
}

export interface ExternalPluginLoadIssue {
  archiveName: string;
  sourceUrl?: string;
  pluginId?: string;
  message: string;
  policyDenial?: PluginPolicyDenial;
  apiIncompatibleError?: PluginApiIncompatibleError;
  integrityStatus?: "changed";
  /** Set when the changed version is a registry-announced update. */
  heldBack?: HeldBackPluginBundle;
}

export interface HeldBackPluginBundle {
  pluginId: string;
  /** Version recorded with the pin, or null for a pin written before versions were kept. */
  pinnedVersion: string | null;
  /** Version in the manifest now served at the URL. */
  version: string;
}

export interface ExternalPluginLoadResult {
  pluginsDirectories: string[];
  pluginSources: string[];
  loadedPluginIds: string[];
  issues: ExternalPluginLoadIssue[];
}

// Plugin IDs registered by previous loadExternalPlugins calls, mapped to the
// source that loaded them. A settings change triggers a re-scan; plugins
// already loaded from the same source are skipped silently, while the same ID
// arriving from a different source is reported so the user knows a restart is
// needed to pick it up. Removing a plugin source does not unregister its
// plugins until the app restarts.
const externallyLoadedPluginSources = new Map<string, string>();

// Trust level and runtime of every loaded external plugin, by id. Replaced as a whole on each change so React external-store
// subscribers see a new snapshot.
let externalPluginTrustRecords: ReadonlyMap<string, PluginTrustRecord> = new Map();
const externalPluginTrustListeners = new Set<() => void>();

/** Trust level and runtime of the loaded external plugins, keyed by plugin id. */
export function getExternalPluginTrustRecords(): ReadonlyMap<string, PluginTrustRecord> {
  return externalPluginTrustRecords;
}

export function subscribeToExternalPluginTrust(listener: () => void): () => void {
  externalPluginTrustListeners.add(listener);
  return () => externalPluginTrustListeners.delete(listener);
}

function notifyExternalPluginTrust(): void {
  for (const listener of externalPluginTrustListeners) listener();
}

/** Remember how a plugin was classed and where it runs; the loader calls this once it imports. */
export function recordExternalPluginTrust(record: PluginTrustRecord): void {
  const next = new Map(externalPluginTrustRecords);
  next.set(record.pluginId, record);
  externalPluginTrustRecords = next;
  notifyExternalPluginTrust();
}

/** Drop a plugin's trust record once it is unregistered. */
export function forgetExternalPluginTrust(pluginId: string): void {
  if (!externalPluginTrustRecords.has(pluginId)) return;
  const next = new Map(externalPluginTrustRecords);
  next.delete(pluginId);
  externalPluginTrustRecords = next;
  notifyExternalPluginTrust();
}

/**
 * The runtime a loaded plugin actually runs in: the recorded, policy-adjusted
 * one, or the manifest's own answer before any record exists.
 */
function loadedPluginRuntime(manifest: GeoLibreExternalPluginManifest): GeoLibrePluginRuntimeMode {
  return externalPluginTrustRecords.get(manifest.id)?.runtime ?? resolvePluginRuntimeMode(manifest);
}

/** What vouches for a bundle, so the import can class it and apply the sandbox policy. */
interface ImportTrustOptions {
  source: PluginSource;
  policy: DeploymentPolicy | null;
  /** The registry lists a reviewed `bundleSha256` for this plugin. */
  reviewedHash?: boolean;
  /** The registry entry carries `trustedHost: true`. */
  trustedHost?: boolean;
}

// External plugin ids whose `defaultActive` mark was applied from the active
// deployment policy (as opposed to a bundled manifest's own `activeByDefault`),
// so dynamic policy switches can cleanly clear stale policy defaults.
const policyDefaultActivePluginIds = new Set<string>();

// In-flight upgrade promises keyed by manifest URL. reloadExternalUrlPlugin is
// otherwise not re-entrant-safe: concurrent calls for the same URL capture the
// same existingId/wasActive snapshot and would double-register. Coalescing them
// onto one promise makes the function safe even if the UI's busyId guard is
// bypassed (e.g. the dialog is closed and reopened mid-upgrade). The
// expectations ride along: a call may only share a reload that checks the same
// version and registry hash it was asked to check.
const inFlightUrlUpgrades = new Map<
  string,
  {
    promise: Promise<GeoLibrePlugin>;
    expectedVersion?: string;
    expectedHash?: string;
  }
>();

// Manifest URLs this session has tried to load under the SHA-256 pin (bundled
// drop-ins are exempt from pinning and never appear here). Uninstalling a URL
// has to drop its pin, and the loaded-source map above cannot say which URLs
// need that: a bundle the pin held back never registers a plugin, so it is
// absent from that map. Leaving its pin behind made the block unrecoverable
// through the UI, because reinstalling matched the same stale pin and failed
// again (#2318). Recording the attempt instead of the registration covers it.
const pinnedUrlLoadAttempts = new Set<string>();

// External plugin sources whose bundles were refused for API incompatibility
// before registration, keyed by source URL or archive name -> plugin id, so
// uninstalling a source clears its compatibility deferral on the plugin manager
// once no other refused source still references that id.
const apiIncompatiblePluginIdsBySource = new Map<string, string>();

function releaseApiIncompatibleSource(manager: PluginManager, sourceKey: string): void {
  const refusedPluginId = apiIncompatiblePluginIdsBySource.get(sourceKey);
  if (refusedPluginId === undefined) return;
  apiIncompatiblePluginIdsBySource.delete(sourceKey);
  for (const remainingId of apiIncompatiblePluginIdsBySource.values()) {
    if (remainingId === refusedPluginId) return;
  }
  manager.clearApiIncompatible(refusedPluginId);
}

// Bundles the pin held back this session, by manifest URL. The marketplace's
// Update action registers one of these as a fresh plugin (there is no loaded
// version to replace) and re-pins it.
const heldBackBundles = new Map<string, HeldBackPluginBundle>();

export async function loadExternalPlugins(
  manager: PluginManager,
  additionalPluginDirectories: string[] = [],
  pluginManifestUrls: string[] = [],
  options: {
    /**
     * Manifest URLs of bundled drop-ins (public/plugins/<id>/). Deployer-baked
     * drop-ins are as trusted as built-ins: they are served by the same
     * deployment as the app, so anyone able to swap one could equally swap the
     * app's own chunks. Two privileges follow, and only these URLs get them.
     *
     * They may use `activeByDefault`, while runtime-installed zips and URL
     * plugins must not force themselves active.
     *
     * They are exempt from the SHA-256 pin (see plugin-integrity.ts), which
     * cannot detect the attack it was written for when the bundle and the app
     * share an origin, and whose cost is real: the hash changes on every
     * redeploy that touches the plugin, so a returning user's baked-in plugin
     * would stop loading until they reloaded it from Settings.
     */
    bundledManifestUrls?: readonly string[];
    policy?: DeploymentPolicy | null;
    /** URLs recognized by the configured registry, not arbitrary installed URLs. */
    registryManifestUrls?: readonly string[];
    /** Registry URLs whose entry carries a reviewed `bundleSha256` (trust level `registry-reviewed`). */
    registryReviewedManifestUrls?: readonly string[];
    /** Registry URLs whose entry carries `trustedHost: true` (host runtime kept under the sandbox policy). */
    registryTrustedHostManifestUrls?: readonly string[];
    /**
     * Whether the three registry lists above come from a registry fetched in
     * this load. When they do not (the default policy consults no registry,
     * or the fetch failed), a URL whose pinned hash the registry announced at
     * install time still classes as `registry` / reviewed from the pin; the
     * `trustedHost` vouch is never taken from the pin.
     */
    registryConsulted?: boolean;
    /** Original settings directories when the caller suppresses them for policy. */
    configuredPluginDirectories?: readonly string[];
    /** Override host plugin API version for compatibility checks (defaults to resolveHostPluginApiVersion()). */
    hostApiVersion?: string;
    /** Aborts in-flight URL fetches and prevents stale scans from registering plugins. */
    signal?: AbortSignal;
  } = {},
): Promise<ExternalPluginLoadResult> {
  const issues: ExternalPluginLoadIssue[] = [];
  const bundledUrls = new Set(options.bundledManifestUrls ?? []);
  const policy = options.policy === undefined ? getDeploymentPolicy() : options.policy;
  if (policy?.plugins?.sideload === false) {
    const decision = evaluatePlugin("", "directory", policy);
    if (!decision.allowed) {
      for (const directory of options.configuredPluginDirectories ?? additionalPluginDirectories) {
        issues.push({
          archiveName: directory,
          message: decision.reason,
          policyDenial: decision.denial,
        });
      }
    }
  }
  const registryUrls = new Set(options.registryManifestUrls ?? []);
  const registryReviewedUrls = new Set(options.registryReviewedManifestUrls ?? []);
  const registryTrustedHostUrls = new Set(options.registryTrustedHostManifestUrls ?? []);
  // Installed URL settings do not retain their marketplace origin. The registry
  // lists say what the registry vouches for now; where no registry was
  // consulted, the pin a marketplace install wrote (and the hash check above
  // confirmed) says what vouched at install time.
  const pinnedByRegistry = (url: string): boolean =>
    options.registryConsulted !== true && isPluginBundlePinRegistryReviewed(url);
  const urlSource = (url: string): PluginSource =>
    bundledUrls.has(url)
      ? "bundled"
      : registryUrls.has(url) || pinnedByRegistry(url)
        ? "registry"
        : "manifest-url";
  // The filesystem scan (Tauri IPC + disk), the manifest URL fetches (network),
  // and the IndexedDB read (web-installed archives) are independent, so overlap
  // them. Web-installed archives are the browser counterpart of the desktop
  // filesystem scan: the desktop build copies an installed zip onto disk and
  // re-scans it, while the web build replays the unpacked bundle stored here.
  const [filesystemResult, urlBundles, webBundles] = await Promise.all([
    isTauri()
      ? loadFilesystemPluginBundles(
          policy?.plugins?.sideload === false ? [] : additionalPluginDirectories,
        )
      : Promise.resolve<ExternalPluginBundleLoadResult>({
          pluginsDirectories: [],
          bundles: [],
          errors: [],
        }),
    loadPluginUrlBundles(
      pluginManifestUrls,
      issues,
      bundledUrls,
      policy,
      urlSource,
      options.signal,
    ),
    loadWebInstalledPluginBundles(),
  ]);
  if (options.signal?.aborted) {
    return {
      pluginsDirectories: filesystemResult.pluginsDirectories,
      pluginSources: [...pluginManifestUrls, ...filesystemResult.pluginsDirectories],
      loadedPluginIds: [],
      issues: [],
    };
  }
  for (const error of filesystemResult.errors) {
    issues.push({
      archiveName: error.archiveName,
      message: error.message,
    });
  }
  const loadedPluginIds: string[] = [];
  const registeredPluginIds = new Set(manager.list().map((plugin) => plugin.id));

  // Tag each bundle with its policy source at construction, where the origin is
  // unambiguous, instead of re-deriving it from the concatenation order.
  const bundles: Array<{ bundle: ExternalPluginBundle; source: PluginSource }> = [
    ...filesystemResult.bundles.map((bundle) => ({
      bundle,
      source: "directory" as const,
    })),
    ...urlBundles.map((bundle) => ({
      bundle,
      source: urlSource(bundle.sourceUrl ?? ""),
    })),
    ...webBundles.map((bundle) => ({ bundle, source: "zip" as const })),
  ];
  for (const { bundle, source } of bundles) {
    if (options.signal?.aborted) break;
    try {
      enforcePluginPolicy(bundle.manifest.id, source, policy, bundle.archiveName, bundle.sourceUrl);
      // URL bundles were hash-checked when fetched; archives and plugin
      // directories are checked here, before their code runs.
      if (source === "zip" || source === "directory") {
        await assertBundleNotBlocklisted(bundle);
      }
      if (options.signal?.aborted) break;
      const loadedFrom = externallyLoadedPluginSources.get(bundle.manifest.id);
      if (loadedFrom !== undefined) {
        // Already loaded by a previous scan; a settings change re-runs the
        // scan and should not warn about plugins it loaded itself. A copy
        // from a different source needs a restart to replace the loaded one.
        if (loadedFrom !== bundle.archiveName) {
          issues.push({
            archiveName: bundle.archiveName,
            sourceUrl: bundle.sourceUrl,
            message: `Plugin id '${bundle.manifest.id}' is already loaded from '${loadedFrom}'. Restart GeoLibre to load this copy.`,
          });
        }
        continue;
      }
      if (registeredPluginIds.has(bundle.manifest.id)) {
        issues.push({
          archiveName: bundle.archiveName,
          sourceUrl: bundle.sourceUrl,
          message: `Plugin id '${bundle.manifest.id}' is already registered.`,
        });
        continue;
      }

      const { plugin, trustRecord } = await importExternalPlugin(
        bundle,
        manager,
        resolveHostPluginApiVersion(options.hostApiVersion),
        {
          source,
          policy,
          reviewedHash:
            bundle.sourceUrl !== undefined &&
            (registryReviewedUrls.has(bundle.sourceUrl) || pinnedByRegistry(bundle.sourceUrl)),
          trustedHost:
            bundle.sourceUrl !== undefined && registryTrustedHostUrls.has(bundle.sourceUrl),
        },
      );
      if (options.signal?.aborted) break;
      apiIncompatiblePluginIdsBySource.delete(bundle.sourceUrl ?? bundle.archiveName);
      manager.register(plugin);
      recordExternalPluginTrust(trustRecord);
      // Deployment defaults may opt permitted external plugins in; manifest
      // activeByDefault remains bundled-only. Restore uses these marks only
      // when the project has no saved plugin state.
      const bundledDefaultActive =
        bundle.manifest.activeByDefault === true &&
        bundle.sourceUrl !== undefined &&
        bundledUrls.has(bundle.sourceUrl);
      const policyDefaultActive = Boolean(policy?.plugins?.defaultActive?.includes(plugin.id));
      if (policyDefaultActive || bundledDefaultActive) {
        manager.markDefaultActive(plugin.id);
        if (policyDefaultActive && !bundledDefaultActive) {
          policyDefaultActivePluginIds.add(plugin.id);
        }
      }
      registeredPluginIds.add(plugin.id);
      externallyLoadedPluginSources.set(plugin.id, bundle.archiveName);
      // Inject the style only after registration succeeds, and only for legacy
      // host-context plugins; sandboxed worker/iframe plugins must not inject
      // arbitrary CSS into the host document.
      if (bundle.styleSource && loadedPluginRuntime(bundle.manifest) === "host") {
        injectExternalPluginStyle(bundle.manifest.id, bundle.styleSource);
      }
      loadedPluginIds.push(plugin.id);
    } catch (error) {
      if (
        error instanceof PluginApiIncompatibleError &&
        !registeredPluginIds.has(bundle.manifest.id)
      ) {
        manager.markApiIncompatible(bundle.manifest.id, error);
        apiIncompatiblePluginIdsBySource.set(
          bundle.sourceUrl ?? bundle.archiveName,
          bundle.manifest.id,
        );
      }
      issues.push({
        archiveName: bundle.archiveName,
        sourceUrl: bundle.sourceUrl,
        pluginId: bundle.manifest.id,
        message: error instanceof Error ? error.message : "Could not load external plugin.",
        ...(error instanceof PluginPolicyError ? { policyDenial: error.policyDenial } : {}),
        ...(error instanceof PluginApiIncompatibleError ? { apiIncompatibleError: error } : {}),
      });
    }
  }

  return {
    pluginsDirectories: filesystemResult.pluginsDirectories,
    pluginSources: [...pluginManifestUrls, ...filesystemResult.pluginsDirectories],
    loadedPluginIds,
    issues,
  };
}

/**
 * Refuse a bundle whose exact code the registry's blocklist names (a single
 * bad release, blocked by `bundleSha256`). A whole-plugin block is already
 * refused by the policy gate. Call before the bundle's code is evaluated.
 *
 * @param bundle - The bundle about to be imported.
 * @throws When the bundle is blocklisted.
 */
async function findBlocklistedBundle(bundle: ExternalPluginBundle, precomputedV2Hash?: string) {
  if (!hasPluginBlocklistEntries()) return undefined;
  const v2Hash = precomputedV2Hash ?? (await computePluginBundleHash(bundle));
  return (
    getBlocklistedBundle(bundle.manifest.id, v2Hash) ??
    getBlocklistedBundle(bundle.manifest.id, await computeLegacyPluginBundleHash(bundle))
  );
}

export async function assertBundleNotBlocklisted(bundle: ExternalPluginBundle): Promise<void> {
  // Nothing to compare against: skip hashing (the usual case).
  if (!hasPluginBlocklistEntries()) return;
  const blocklisted = await findBlocklistedBundle(bundle);
  if (blocklisted) {
    throw new PluginPolicyError(
      bundle.archiveName,
      blocklistedDecision(bundle.manifest.id, blocklisted.reason),
      bundle.sourceUrl,
    );
  }
}

/**
 * Whether a plugin id was loaded from an external source (a zip archive, a
 * manifest URL, a bundled drop-in, or a web "install from file"). Built-in
 * plugins registered at module load are not tracked here and return false. The
 * toolbar uses this to render external plugin menus after the Help menu.
 */
export function isExternalPluginId(pluginId: string): boolean {
  return externallyLoadedPluginSources.has(pluginId);
}

/**
 * The manifest URLs backing the given loaded plugin ids, in the order the ids
 * are supplied and de-duplicated.
 *
 * Only managed URL sources qualify. A filesystem source is a path, and a web
 * archive source is a synthetic id (see `webPluginSource`) - neither is
 * something a recipient could fetch, so recording either in a project would
 * only produce a trust prompt that can never be satisfied. Built-in plugins are
 * not tracked in the source map at all and contribute nothing.
 *
 * Used when serializing a project to record just the plugins that project
 * actually needs, rather than everything the author happens to have installed.
 */
export function pluginManifestUrlsForIds(pluginIds: Iterable<string>): string[] {
  return managedUrlSourcesForIds(pluginIds, (pluginId) =>
    externallyLoadedPluginSources.get(pluginId),
  );
}

async function loadFilesystemPluginBundles(
  additionalPluginDirectories: string[],
): Promise<ExternalPluginBundleLoadResult> {
  return invoke<ExternalPluginBundleLoadResult>("load_external_plugin_bundles", {
    additionalPluginDirectories,
  });
}

async function loadPluginUrlBundles(
  manifestUrls: string[],
  issues: ExternalPluginLoadIssue[],
  /** Manifest URLs of deployer-baked drop-ins, exempt from SHA-256 pinning. */
  bundledUrls: ReadonlySet<string>,
  policy: DeploymentPolicy | null,
  urlSource: (url: string) => PluginSource,
  signal?: AbortSignal,
): Promise<ExternalPluginBundle[]> {
  const bundles: ExternalPluginBundle[] = [];
  // Record the attempt before the fetch, not after a successful verification:
  // a URL whose host is down this session still carries a pin from an earlier
  // one, and uninstalling it must clear that pin too.
  for (const manifestUrl of manifestUrls) {
    if (!bundledUrls.has(manifestUrl)) pinnedUrlLoadAttempts.add(manifestUrl);
  }
  const results = await Promise.allSettled(
    manifestUrls.map((manifestUrl) =>
      loadPluginUrlBundle(manifestUrl, signal, policy, urlSource(manifestUrl)),
    ),
  );
  if (signal?.aborted) return [];
  for (const [index, result] of results.entries()) {
    if (result.status === "fulfilled") {
      const bundle = result.value;
      // Bundled drop-ins are exempt from the pin; see `bundledManifestUrls` in
      // loadExternalPlugins for why. Everything else still goes through it.
      if (!bundledUrls.has(manifestUrls[index])) {
        // Refuse to auto-execute a URL bundle whose code changed since it was
        // last trusted (a silent-update / compromised-host vector). First sight
        // pins it; a changed hash is held back until the user reloads it
        // explicitly (which re-pins). Isolate a verification failure (e.g.
        // crypto.subtle unavailable) to this one URL — letting it throw here would
        // reject the whole loadExternalPlugins Promise.all and drop every plugin.
        try {
          // A bundle the registry's blocklist names is never executed, whatever
          // the pin says (a whole-plugin block was already refused by policy).
          const bundleHash = await computePluginBundleHash(bundle);
          const blocklisted = await findBlocklistedBundle(bundle, bundleHash);
          if (blocklisted) {
            const decision = blocklistedDecision(bundle.manifest.id, blocklisted.reason);
            issues.push({
              archiveName: bundle.archiveName,
              sourceUrl: bundle.sourceUrl,
              message: decision.reason,
              policyDenial: decision.denial,
            });
            continue;
          }
          const integrity = await verifyPluginBundleIntegrity(
            manifestUrls[index],
            bundle,
            bundle.manifest.version,
            bundleHash,
          );
          if (integrity.status === "changed") {
            const heldBack: HeldBackPluginBundle = {
              pluginId: bundle.manifest.id,
              pinnedVersion: integrity.pinnedVersion,
              version: bundle.manifest.version,
            };
            heldBackBundles.set(manifestUrls[index], heldBack);
            issues.push({
              heldBack,
              archiveName: bundle.archiveName,
              sourceUrl: bundle.sourceUrl,
              integrityStatus: integrity.status,
              message: heldBackPluginMessage(bundle.sourceUrl ?? manifestUrls[index], heldBack),
            });
            continue;
          }
        } catch (error) {
          issues.push({
            archiveName: bundle.archiveName,
            sourceUrl: bundle.sourceUrl,
            message:
              error instanceof Error
                ? `Could not verify plugin integrity: ${error.message}`
                : "Could not verify plugin bundle integrity.",
          });
          continue;
        }
        heldBackBundles.delete(manifestUrls[index]);
      }
      bundles.push(bundle);
    } else {
      issues.push({
        archiveName: manifestUrls[index],
        sourceUrl: manifestUrls[index],
        message:
          result.reason instanceof Error
            ? result.reason.message
            : "Could not load plugin manifest URL.",
        ...(result.reason instanceof PluginPolicyError
          ? { policyDenial: result.reason.policyDenial }
          : {}),
      });
    }
  }
  return bundles;
}

/**
 * Explains why a URL bundle whose hash no longer matches its pin was not loaded.
 *
 * The registry can offer an announced version as an explicit Update in
 * Settings → Plugins, so that comes first; otherwise uninstalling clears the
 * pin and reinstalling re-pins the published bundle after review.
 *
 * @param sourceUrl The manifest URL the bundle was fetched from.
 * @param heldBack The pinned and served versions of the held-back bundle.
 * @returns The message logged and shown for the held-back plugin.
 */
export function heldBackPluginMessage(sourceUrl: string, heldBack: HeldBackPluginBundle): string {
  const versions =
    heldBack.pinnedVersion === null
      ? ` (now ${heldBack.version})`
      : heldBack.pinnedVersion === heldBack.version
        ? ` (${heldBack.version}, contents changed)`
        : ` (${heldBack.pinnedVersion} → ${heldBack.version})`;
  return (
    `Plugin at '${sourceUrl}' changed since you last trusted it${versions} and was not loaded. ` +
    "If Settings → Plugins offers Update, use it; otherwise uninstall it and install it again " +
    "to review and accept the update."
  );
}

async function loadPluginUrlBundle(
  manifestUrl: string,
  signal?: AbortSignal,
  policy: DeploymentPolicy | null = getDeploymentPolicy(),
  source: PluginSource = "manifest-url",
): Promise<ExternalPluginBundle> {
  // Sideload denial needs no manifest request; ID gates run after plugin.json.
  if (policy?.plugins?.sideload === false && source !== "registry" && source !== "bundled") {
    enforcePluginPolicy("", source, policy, manifestUrl, manifestUrl);
  }
  // Revalidate every request (manifest, entry, style) instead of serving from
  // the HTTP cache. A static host can hand the manifest and the entry very
  // different cache lifetimes (e.g. GitHub Pages / Fastly cache JSON for ~10
  // minutes but JS for hours), so after a version bump the loader can otherwise
  // read a fresh plugin.json against a stale, still-cached entry and reject the
  // pair with "Exported plugin version does not match plugin.json." Forcing
  // revalidation keeps the manifest and entry version-consistent. `no-cache`
  // still allows a cheap 304 when nothing changed, so this is not a full
  // re-download on every load.
  const manifestResponse = await fetch(manifestUrl, {
    cache: "no-cache",
    signal,
  });
  if (!manifestResponse.ok) {
    throw new Error(`Could not fetch plugin manifest: HTTP ${manifestResponse.status}`);
  }

  const manifest = (await manifestResponse.json()) as unknown;
  if (!isExternalPluginManifest(manifest)) {
    throw new Error("Plugin manifest is invalid.");
  }
  enforcePluginPolicy(manifest.id, source, policy, manifestUrl, manifestUrl);

  const cacheToken = pluginAssetCacheToken(manifestResponse, manifest);
  const entryUrl = withPluginAssetCacheToken(
    resolvePluginAssetUrl(manifestUrl, manifest.entry),
    cacheToken,
  );
  const styleUrl = manifest.style
    ? withPluginAssetCacheToken(resolvePluginAssetUrl(manifestUrl, manifest.style), cacheToken)
    : null;
  const [entrySource, styleSource] = await Promise.all([
    fetchPluginText(entryUrl, "plugin entry", signal),
    styleUrl ? fetchPluginText(styleUrl, "plugin style", signal) : Promise.resolve(null),
  ]);

  return {
    archiveName: manifestUrl,
    sourceUrl: manifestUrl,
    manifest,
    entrySource,
    styleSource,
  };
}

function pluginAssetCacheToken(
  response: Response,
  manifest: GeoLibreExternalPluginManifest,
): string {
  return [
    manifest.id,
    manifest.version,
    response.headers.get("etag"),
    response.headers.get("last-modified"),
  ]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join("|");
}

async function fetchPluginText(url: string, label: string, signal?: AbortSignal): Promise<string> {
  // `no-cache` revalidates so the entry/style stay in sync with the manifest
  // version even when a static host caches them for much longer than the
  // manifest (see loadPluginUrlBundle).
  const response = await fetch(url, { cache: "no-cache", signal });
  if (!response.ok) {
    throw new Error(`Could not fetch ${label}: HTTP ${response.status}`);
  }

  // One bounded reader for every URL path: declared length first, then the
  // stream (a chunked response has no content-length to trust).
  return new TextDecoder().decode(
    await readBodyBytesWithCap(response, MAX_PLUGIN_ASSET_BYTES, label),
  );
}

/**
 * Imports an external plugin bundle by creating an ephemeral object URL, verifying its export contract,
 * and propagating manifest engines and assistant metadata when omitted by the candidate plugin.
 *
 * @param bundle - The unpacked external plugin bundle.
 * @returns A promise resolving to the validated {@link GeoLibrePlugin}.
 */
/** An evaluated plugin and the trust record the caller stores once it is registered. */
interface ImportedExternalPlugin {
  plugin: GeoLibrePlugin;
  trustRecord: PluginTrustRecord;
}

// The trust record is returned, not stored here: a caller that then refuses
// the plugin (an id clash, a failed archive write) must leave the record of
// whatever is loaded under that id untouched, so it records after registering.
async function importExternalPlugin(
  bundle: ExternalPluginBundle,
  manager?: PluginManager,
  hostApiVersion: string = resolveHostPluginApiVersion(),
  trust: ImportTrustOptions = { source: "manifest-url", policy: getDeploymentPolicy() },
): Promise<ImportedExternalPlugin> {
  // Refuse manifests whose `plugin.json` declares an incompatible or invalid
  // `pluginApiVersion` before evaluating plugin code or spawning a sandbox.
  // Declarations present only on the exported plugin object are checked below
  // after module evaluation and before registration or activation.
  assertPluginApiCompatible(bundle.manifest, hostApiVersion);
  // Plugin code running in the host context can call any Tauri command; saved
  // credentials must be unreadable first (#2858). Sandboxed worker/iframe
  // plugins execute in isolation with explicit manifest capability enforcement.
  await sealSecureCredentialReads();
  // Plugins call `importLayerStyle` synchronously, so its readers load before their code runs.
  await loadPluginStyleReader();
  // Class the bundle by what vouches for it and let deployment policy force an
  // untrusted host-runtime manifest into the sandbox. The
  // record is what Manage Plugins shows as trust and runtime badges.
  const trustRecord = buildPluginTrustRecord(bundle.manifest, trust, trust.policy);
  const runtimeMode = trustRecord.runtime;
  if (runtimeMode === "worker" || runtimeMode === "iframe") {
    const sandboxed = createSandboxedExternalPlugin(bundle, runtimeMode, {
      onUnexpectedStop(pluginId, activeApp) {
        if (manager?.isActive(pluginId)) {
          manager.deactivate(pluginId, activeApp);
        }
      },
    }).plugin;
    return { plugin: sandboxed, trustRecord };
  }

  const moduleUrl = URL.createObjectURL(
    new Blob([bundle.entrySource], { type: "text/javascript" }),
  );

  try {
    const module = (await import(/* @vite-ignore */ moduleUrl)) as {
      default?: unknown;
      plugin?: unknown;
    };
    const candidate = module.default ?? module.plugin;
    if (!isGeoLibrePlugin(candidate)) {
      throw new Error("Entry must export a GeoLibrePlugin as default or plugin.");
    }
    validateManifestMatchesPlugin(bundle.manifest, candidate);
    if (candidate.activeByDefault) {
      throw new Error("External plugins cannot use activeByDefault.");
    }
    // The manifest's engines are validated by isExternalPluginManifest; the
    // exported plugin's own engines are not, so check them here rather than
    // letting an unexpected value reach isPluginEngineSupported.
    if (candidate.engines !== undefined && !isPluginEngineList(candidate.engines)) {
      throw new Error('Plugin engines must be an array of "maplibre" or "cesium".');
    }
    if (bundle.manifest.engines && !candidate.engines) {
      candidate.engines = bundle.manifest.engines;
    }
    if (candidate.assistant !== undefined && !isPluginAssistantInfo(candidate.assistant)) {
      throw new Error(
        `Plugin assistant must be an object with a description of at most ${MAX_PLUGIN_ASSISTANT_DESCRIPTION_LENGTH} characters.`,
      );
    }
    if (bundle.manifest.assistant && !candidate.assistant) {
      candidate.assistant = bundle.manifest.assistant;
    }
    if (candidate.pluginApiVersion !== undefined) {
      if (!isValidPluginApiVersionRange(candidate.pluginApiVersion)) {
        throw new PluginApiIncompatibleError({
          pluginId: candidate.id,
          pluginName: candidate.name,
          declaredApiVersion: String(candidate.pluginApiVersion),
          hostApiVersion,
          reason: "invalid-declaration",
        });
      }
      if (
        bundle.manifest.pluginApiVersion !== undefined &&
        candidate.pluginApiVersion !== bundle.manifest.pluginApiVersion
      ) {
        throw new Error("Exported plugin pluginApiVersion does not match plugin.json.");
      }
      assertPluginApiCompatible(candidate, hostApiVersion);
    } else if (bundle.manifest.pluginApiVersion) {
      candidate.pluginApiVersion = bundle.manifest.pluginApiVersion;
    }
    return { plugin: candidate, trustRecord };
  } finally {
    URL.revokeObjectURL(moduleUrl);
  }
}

function isGeoLibrePlugin(value: unknown): value is GeoLibrePlugin {
  if (!value || typeof value !== "object") return false;
  const plugin = value as Partial<GeoLibrePlugin>;
  return (
    typeof plugin.id === "string" &&
    typeof plugin.name === "string" &&
    typeof plugin.version === "string" &&
    typeof plugin.activate === "function" &&
    typeof plugin.deactivate === "function"
  );
}

function validateManifestMatchesPlugin(
  manifest: GeoLibreExternalPluginManifest,
  plugin: GeoLibrePlugin,
): void {
  if (plugin.id !== manifest.id) {
    throw new Error("Exported plugin id does not match plugin.json.");
  }
  if (plugin.name !== manifest.name) {
    throw new Error("Exported plugin name does not match plugin.json.");
  }
  if (plugin.version !== manifest.version) {
    throw new Error("Exported plugin version does not match plugin.json.");
  }
}

function injectExternalPluginStyle(pluginId: string, styleSource: string): void {
  const styleId = `geolibre-external-plugin-style:${pluginId}`;
  if (document.getElementById(styleId)) return;

  const style = document.createElement("style");
  style.id = styleId;
  style.dataset.geolibreExternalPlugin = pluginId;
  style.textContent = styleSource;
  document.head.append(style);
}

function removeExternalPluginStyle(pluginId: string): void {
  document.getElementById(`geolibre-external-plugin-style:${pluginId}`)?.remove();
}

// ---------------------------------------------------------------------------
// Web "install from file": unpack an uploaded .zip in the browser, register the
// plugin, and persist the unpacked bundle in IndexedDB so it reloads on the next
// visit. This is the web counterpart of the desktop Tauri install command, which
// copies the zip onto disk for the startup filesystem scan instead.
// ---------------------------------------------------------------------------

export interface InstalledWebPlugin {
  id: string;
  name: string;
  version: string;
  archiveName: string;
  capabilities?: GeoLibrePluginCapability[];
}

export type InstalledArchivePlugin = InstalledWebPlugin;

// Synthetic source recorded in externallyLoadedPluginSources for an
// IndexedDB-installed plugin. It is intentionally not an http(s)/tauri URL so
// unloadRemovedUrlPlugins (which only touches managed URL sources) leaves it
// alone, and it is stable per id so a re-scan dedupes the same plugin.
function webPluginSource(pluginId: string): string {
  return `indexeddb:${pluginId}`;
}

async function loadWebInstalledPluginBundles(): Promise<ExternalPluginBundle[]> {
  let records: StoredPluginArchive[];
  try {
    records = await getAllPluginArchives();
  } catch {
    // IndexedDB unavailable (private mode, blocked storage); the scan continues
    // with the other sources rather than failing entirely.
    return [];
  }
  return records.map((record) => ({
    archiveName: webPluginSource(record.id),
    manifest: record.manifest,
    entrySource: record.entrySource,
    styleSource: record.styleSource,
  }));
}

/**
 * Install a plugin from an uploaded `.zip` in the browser: validate it, persist
 * the unpacked bundle in IndexedDB, and register it immediately (no re-scan).
 * Reinstalling the same id overwrites the stored copy and reloads the plugin,
 * preserving its active state. A collision with a built-in or otherwise already
 * registered plugin id is rejected. Returns the installed plugin id.
 */
export async function installWebPluginArchive(
  manager: PluginManager,
  fileName: string,
  bytes: Uint8Array,
  app: GeoLibreAppAPI,
  policy: DeploymentPolicy | null = getDeploymentPolicy(),
): Promise<string> {
  // The blocklist check below must not run against a list still loading.
  await ensurePluginBlocklistLoaded();
  if (policy?.plugins?.sideload === false) {
    enforcePluginPolicy("", "zip", policy, fileName);
  }
  const bundle = await bundleFromZipBytes(fileName, bytes);
  enforcePluginPolicy(bundle.manifest.id, "zip", policy, fileName);
  await assertBundleNotBlocklisted(bundle);
  // importExternalPlugin validates the exported plugin, that it matches the
  // manifest id/name/version, checks pluginApiVersion, and rejects activeByDefault.
  const { plugin, trustRecord } = await importExternalPlugin(
    bundle,
    manager,
    resolveHostPluginApiVersion(app),
    { source: "zip", policy },
  );

  const existingSource = externallyLoadedPluginSources.get(plugin.id);
  if (existingSource === undefined) {
    // No record of loading this id from any external source; a clash with a
    // built-in (or a not-yet-tracked plugin) must not be silently overwritten.
    if (manager.list().some((registered) => registered.id === plugin.id)) {
      throw new Error(`Plugin id '${plugin.id}' is already registered.`);
    }
  }

  await putPluginArchive({
    id: plugin.id,
    archiveName: fileName,
    manifest: bundle.manifest,
    entrySource: bundle.entrySource,
    styleSource: bundle.styleSource ?? null,
    installedAt: pluginInstallTimestamp(),
  });

  const wasActive = existingSource !== undefined && manager.isActive(plugin.id);
  if (existingSource !== undefined) {
    manager.unregister(plugin.id, app);
    removeExternalPluginStyle(plugin.id);
    externallyLoadedPluginSources.delete(plugin.id);
  }

  manager.register(plugin);
  recordExternalPluginTrust(trustRecord);
  if (policy?.plugins?.defaultActive?.includes(plugin.id)) {
    manager.markDefaultActive(plugin.id);
    policyDefaultActivePluginIds.add(plugin.id);
  }
  externallyLoadedPluginSources.set(plugin.id, webPluginSource(plugin.id));
  if (bundle.styleSource && loadedPluginRuntime(bundle.manifest) === "host") {
    injectExternalPluginStyle(plugin.id, bundle.styleSource);
  }
  if (wasActive) void manager.activate(plugin.id, app);

  return plugin.id;
}

/**
 * Uninstall a web-installed plugin: remove it from IndexedDB, unregister it
 * (tearing down any map control), and drop its injected style. A no-op for ids
 * that were not installed from a file.
 */
export async function uninstallWebPlugin(
  manager: PluginManager,
  pluginId: string,
  app: GeoLibreAppAPI,
): Promise<void> {
  await deletePluginArchive(pluginId);
  releaseApiIncompatibleSource(manager, webPluginSource(pluginId));
  const source = externallyLoadedPluginSources.get(pluginId);
  if (source === webPluginSource(pluginId)) {
    manager.unregister(pluginId, app);
    removeExternalPluginStyle(pluginId);
    externallyLoadedPluginSources.delete(pluginId);
    forgetExternalPluginTrust(pluginId);
  }
}

/** List plugins installed from a file (for the Manage Plugins UI). */
export async function listInstalledWebPlugins(): Promise<InstalledWebPlugin[]> {
  let records: StoredPluginArchive[];
  try {
    records = await getAllPluginArchives();
  } catch {
    return [];
  }
  return records.map((record) => ({
    id: record.id,
    name: record.manifest.name,
    version: record.manifest.version,
    archiveName: record.archiveName,
    ...(record.manifest.capabilities?.length ? { capabilities: record.manifest.capabilities } : {}),
  }));
}

/** List `.zip` plugins installed in the desktop app-data plugins directory. */
export async function listInstalledDesktopPlugins(): Promise<InstalledArchivePlugin[]> {
  if (!isTauri()) return [];
  try {
    return await invoke<InstalledArchivePlugin[]>("list_installed_plugin_archives");
  } catch {
    return [];
  }
}

/**
 * Uninstall a desktop `.zip` plugin: delete its archive from the app-data
 * plugins directory, unregister it, and remove its injected stylesheet.
 */
export async function uninstallDesktopPluginArchive(
  manager: PluginManager,
  pluginId: string,
  app: GeoLibreAppAPI,
): Promise<void> {
  if (!isTauri()) return;
  const result = await invoke<{
    removedPaths: string[];
    pluginsDir?: string | null;
    error?: string | null;
  }>("uninstall_external_plugin_archive", { pluginId });
  if (result.removedPaths.length > 0) {
    unloadFilesystemPlugin(manager, pluginId, app, result.removedPaths);
  } else if (!result.error && result.pluginsDir) {
    // The archive was already removed from disk; only unregister a stale
    // instance whose recorded source lives inside the app-data plugins
    // directory so plugins loaded from additionalPluginDirectories are untouched.
    unloadFilesystemPlugin(manager, pluginId, app, undefined, result.pluginsDir);
  }
  if (result.error) {
    throw new Error(result.error);
  }
}

// new Date()/Date.now() are awkward to stub in tests; isolate the one timestamp
// read so the install flow stays deterministic if a test needs to override it.
function pluginInstallTimestamp(): number {
  return Date.now();
}

/**
 * Resolve a fetchable URL for an asset shipped alongside a loaded plugin's
 * manifest (e.g. sample data bundled in the plugin folder). The plugin's
 * recorded source is its manifest URL, so `relativePath` resolves against the
 * plugin's own directory. Returns null when the plugin is unknown, was loaded
 * from the desktop filesystem (no URL base), or when `relativePath` would
 * escape the plugin directory. This is exposed to plugins via the app API so a
 * plugin can locate its own bundled assets without GeoLibre knowing anything
 * about that specific plugin.
 */
export function resolvePluginAssetUrlForLoadedPlugin(
  pluginId: string,
  relativePath: string,
): string | null {
  return pluginAssetUrlFromSource(externallyLoadedPluginSources.get(pluginId), relativePath);
}

/** Deadline for one URL asset read, covering the body as well as the headers. */
const PLUGIN_ASSET_TIMEOUT_MS = 30_000;

/**
 * Read one asset file from a loaded external plugin's own bundle, as raw
 * bytes. Filesystem plugins (an installed zip or a development directory) read
 * through the desktop command, which serves only bundles its last scan loaded;
 * URL-installed plugins fetch the same asset URL
 * {@link resolvePluginAssetUrlForLoadedPlugin} resolves. Resolves null when the
 * plugin is unknown or built-in, the path is unsafe or the asset is missing,
 * or off-desktop, where web-installed archives persist only their entry and
 * style sources.
 */
export async function readPluginAssetForLoadedPlugin(
  pluginId: string,
  relativePath: string,
): Promise<Uint8Array | null> {
  const source = externallyLoadedPluginSources.get(pluginId);
  if (source === undefined || !isSafePluginAssetRelativePath(relativePath)) {
    return null;
  }
  if (isManagedUrlSource(source)) {
    try {
      // Revalidate like the loader does: the asset may change at the same URL
      // between the scan and this read. The deadline covers the body read too,
      // since the signal stays live until the body is consumed.
      const url = pluginAssetUrlFromSource(source, relativePath);
      if (url === null) {
        return null;
      }
      const response = await fetch(url, {
        cache: "no-cache",
        signal: AbortSignal.timeout(PLUGIN_ASSET_TIMEOUT_MS),
      });
      if (!response.ok) {
        return null;
      }
      // The reader throws on an oversized or failed body; this function
      // reports both as null.
      return await readBodyBytesWithCap(response, MAX_PLUGIN_ASSET_BYTES, "plugin asset");
    } catch {
      return null;
    }
  }
  if (!isTauri()) {
    // Web-installed archives persist only their entry and style sources, so
    // arbitrary bundle assets are not available in the web build.
    return null;
  }
  try {
    const bytes = await invoke<ArrayBuffer>("read_external_plugin_asset", {
      sourcePath: source,
      relativePath,
    });
    return new Uint8Array(bytes);
  } catch {
    return null;
  }
}

/**
 * Unregister URL-loaded plugins whose manifest URL is no longer present in
 * `currentManifestUrls` (e.g. a marketplace or manual removal). Filesystem and
 * bundled plugins are untouched: filesystem sources are not URLs, and bundled
 * URLs are always re-injected into the current list. Deactivates each plugin
 * (removing its map control) and drops its injected style, then the manager
 * notifies so the Plugins menu updates without a reload.
 * `installedManifestUrls` may retain policy-ineligible URLs: unloading those
 * must preserve their integrity pins until the user actually uninstalls them.
 */
export function unloadRemovedUrlPlugins(
  manager: PluginManager,
  currentManifestUrls: string[],
  app: GeoLibreAppAPI,
  installedManifestUrls: readonly string[] = currentManifestUrls,
): string[] {
  const keep = new Set(currentManifestUrls);
  const pinKeep =
    installedManifestUrls === currentManifestUrls ? keep : new Set(installedManifestUrls);
  // Collect first, then mutate: manager.unregister notifies subscribers
  // synchronously, so removing entries in a separate pass avoids mutating the
  // map while iterating it.
  const toRemove: string[] = [];
  const removedUrls = new Set<string>();
  for (const [pluginId, source] of externallyLoadedPluginSources) {
    if (isManagedUrlSource(source) && !keep.has(source)) {
      toRemove.push(pluginId);
      removedUrls.add(source);
    }
  }
  for (const pluginId of toRemove) {
    manager.unregister(pluginId, app);
    removeExternalPluginStyle(pluginId);
    externallyLoadedPluginSources.delete(pluginId);
    forgetExternalPluginTrust(pluginId);
  }
  // Drop integrity pins for URLs no longer installed, so re-adding one later
  // re-pins from a fresh review rather than silently matching a stale hash.
  // Registering a plugin is not a precondition: a bundle the pin held back
  // (see plugin-integrity.ts) never reaches the loaded-source map, and keying
  // this off `toRemove` alone left exactly that plugin stuck: uninstall could
  // not clear its pin, and reinstalling hit the same stale hash (#2318).
  for (const url of pinnedUrlLoadAttempts) {
    if (!pinKeep.has(url)) removedUrls.add(url);
  }
  for (const source of apiIncompatiblePluginIdsBySource.keys()) {
    if (isManagedUrlSource(source) && !pinKeep.has(source)) removedUrls.add(source);
  }
  for (const url of removedUrls) {
    if (pinKeep.has(url)) continue;
    releaseApiIncompatibleSource(manager, url);
    pinnedUrlLoadAttempts.delete(url);
    heldBackBundles.delete(url);
    removePluginBundlePin(url);
  }
  return toRemove;
}

/**
 * Unregister any currently loaded external plugin (URL, bundled drop-in, web zip,
 * or desktop filesystem/directory) that the active deployment policy now denies,
 * and reconcile policy-applied `defaultActive` marks for remaining external plugins.
 *
 * Integrity pins and installed archives are preserved so restoring a more
 * permissive policy (for example on sign-out) can cleanly re-load them.
 */
export function unloadPolicyDeniedExternalPlugins(
  manager: PluginManager,
  policy: DeploymentPolicy | null,
  app: GeoLibreAppAPI,
  options: {
    bundledManifestUrls?: readonly string[];
    registryManifestUrls?: readonly string[];
  } = {},
): string[] {
  const bundledUrls = new Set(options.bundledManifestUrls ?? []);
  const registryUrls = new Set(options.registryManifestUrls ?? []);
  const toRemove: string[] = [];

  for (const [pluginId, source] of externallyLoadedPluginSources) {
    let pluginSource: PluginSource;
    if (source === webPluginSource(pluginId)) {
      pluginSource = "zip";
    } else if (bundledUrls.has(source)) {
      pluginSource = "bundled";
    } else if (registryUrls.has(source)) {
      pluginSource = "registry";
    } else if (isManagedUrlSource(source)) {
      pluginSource = "manifest-url";
    } else {
      pluginSource = "directory";
    }
    if (!evaluatePlugin(pluginId, pluginSource, policy).allowed) {
      toRemove.push(pluginId);
    }
  }

  for (const pluginId of toRemove) {
    manager.unregister(pluginId, app);
    removeExternalPluginStyle(pluginId);
    externallyLoadedPluginSources.delete(pluginId);
    forgetExternalPluginTrust(pluginId);
    policyDefaultActivePluginIds.delete(pluginId);
  }

  const nextDefaults = new Set(policy?.plugins?.defaultActive ?? []);
  for (const pluginId of Array.from(policyDefaultActivePluginIds)) {
    if (!nextDefaults.has(pluginId)) {
      manager.unmarkDefaultActive(pluginId);
      policyDefaultActivePluginIds.delete(pluginId);
    }
  }
  for (const pluginId of externallyLoadedPluginSources.keys()) {
    if (nextDefaults.has(pluginId) && !manager.isDefaultActive(pluginId)) {
      manager.markDefaultActive(pluginId);
      policyDefaultActivePluginIds.add(pluginId);
    }
  }

  return toRemove;
}

/**
 * Return whether `pluginId` is currently loaded from a local filesystem or
 * installed archive source (as opposed to a managed URL or built-in plugin).
 */
export function isFilesystemPluginLoaded(pluginId: string): boolean {
  const source = externallyLoadedPluginSources.get(pluginId);
  return source !== undefined && !isManagedUrlSource(source);
}

function normalizePluginSourcePath(source: string): string {
  return source.replace(/\\/g, "/").replace(/^\/\/\?\//, "");
}

function isPluginSourceWithinDirectory(source: string, directory: string): boolean {
  const normalizedSource = normalizePluginSourcePath(source);
  const normalizedDir = normalizePluginSourcePath(directory).replace(/\/+$/, "");
  if (!normalizedDir) return false;
  return normalizedSource.startsWith(`${normalizedDir}/`);
}

/**
 * Forget a plugin previously loaded from the desktop filesystem so the next scan
 * re-registers it from its (possibly updated) archive. Used when a plugin is
 * reinstalled from a zip: the archive is overwritten in place under the same id,
 * so without dropping the loaded-source record the re-scan would treat the id as
 * already loaded and skip it. Managed URL and bundled plugins are left untouched
 * (their lifecycle runs through unloadRemovedUrlPlugins / reloadExternalUrlPlugin).
 * Deactivates the plugin (removing any map control) and drops its injected style.
 * Returns true when a filesystem plugin was unloaded.
 */
export function unloadFilesystemPlugin(
  manager: PluginManager,
  pluginId: string,
  app: GeoLibreAppAPI,
  onlyMatchingSources?: readonly string[],
  onlyWithinDirectory?: string,
): boolean {
  for (const [refusedSource, refusedId] of Array.from(apiIncompatiblePluginIdsBySource)) {
    if (refusedId !== pluginId || isManagedUrlSource(refusedSource)) continue;
    if (
      onlyMatchingSources &&
      !onlyMatchingSources.some(
        (candidate) =>
          normalizePluginSourcePath(candidate) === normalizePluginSourcePath(refusedSource),
      )
    ) {
      continue;
    }
    if (
      onlyWithinDirectory !== undefined &&
      !isPluginSourceWithinDirectory(refusedSource, onlyWithinDirectory)
    ) {
      continue;
    }
    releaseApiIncompatibleSource(manager, refusedSource);
  }
  const source = externallyLoadedPluginSources.get(pluginId);
  if (source === undefined || isManagedUrlSource(source)) return false;
  if (onlyMatchingSources) {
    const normalizedSource = normalizePluginSourcePath(source);
    const matches = onlyMatchingSources.some(
      (candidate) => normalizePluginSourcePath(candidate) === normalizedSource,
    );
    if (!matches) return false;
  }
  if (
    onlyWithinDirectory !== undefined &&
    !isPluginSourceWithinDirectory(source, onlyWithinDirectory)
  ) {
    return false;
  }
  manager.unregister(pluginId, app);
  removeExternalPluginStyle(pluginId);
  externallyLoadedPluginSources.delete(pluginId);
  forgetExternalPluginTrust(pluginId);
  return true;
}

/**
 * Re-fetch and re-register the plugin loaded from `manifestUrl` to upgrade it to
 * the version currently published at that URL. The new version is fetched
 * before the old one is torn down, so a failed upgrade leaves the installed
 * plugin intact. Active state is preserved: an active plugin is reactivated
 * after the new version registers. Returns the new plugin.
 *
 * Concurrent calls for the same manifest URL with the same `expectedVersion`
 * and `expectedHash` are coalesced onto a single in-flight promise, so the
 * function is re-entrant-safe even if a caller's own guard (e.g. the dialog's
 * `busyId`) is bypassed by closing and reopening the dialog mid-upgrade. A call
 * with different expectations waits for the in-flight reload to settle and then
 * runs its own, so every caller's hash is checked against its own download. If the plugin is uninstalled mid-fetch the returned
 * plugin is fetched and validated but NOT registered in the manager.
 */
export function reloadExternalUrlPlugin(
  manager: PluginManager,
  manifestUrl: string,
  app: GeoLibreAppAPI,
  options: {
    policy?: DeploymentPolicy | null;
    source?: PluginSource;
    expectedVersion?: string;
    /** Registry-announced bundle hash; a download that differs is refused. */
    expectedHash?: string;
    /** The registry entry carries `trustedHost: true`. */
    trustedHost?: boolean;
  } = {},
): Promise<GeoLibrePlugin> {
  const inFlight = inFlightUrlUpgrades.get(manifestUrl);
  if (inFlight) {
    if (
      inFlight.expectedVersion === options.expectedVersion &&
      inFlight.expectedHash === options.expectedHash
    ) {
      return inFlight.promise;
    }
    // The running reload checks other expectations, so its result proves
    // nothing about this caller's: wait for it to settle, then run (or share)
    // a reload that checks this call's own version and hash.
    const retry = () => reloadExternalUrlPlugin(manager, manifestUrl, app, options);
    return inFlight.promise.then(retry, retry);
  }
  const promise = reloadExternalUrlPluginUncoalesced(manager, manifestUrl, app, options).finally(
    () => {
      inFlightUrlUpgrades.delete(manifestUrl);
    },
  );
  inFlightUrlUpgrades.set(manifestUrl, {
    promise,
    expectedVersion: options.expectedVersion,
    expectedHash: options.expectedHash,
  });
  return promise;
}

async function reloadExternalUrlPluginUncoalesced(
  manager: PluginManager,
  manifestUrl: string,
  app: GeoLibreAppAPI,
  options: {
    policy?: DeploymentPolicy | null;
    source?: PluginSource;
    expectedVersion?: string;
    /** Registry-announced bundle hash; a download that differs is refused. */
    expectedHash?: string;
    /** The registry entry carries `trustedHost: true`. */
    trustedHost?: boolean;
  },
): Promise<GeoLibrePlugin> {
  const policy = options.policy === undefined ? getDeploymentPolicy() : options.policy;
  // A registry update that names the hash it expects is a reviewed install;
  // the pin written below remembers that for later loads.
  const reviewedHash = options.source === "registry" && options.expectedHash !== undefined;
  let existingId: string | null = null;
  for (const [id, source] of externallyLoadedPluginSources) {
    if (source === manifestUrl) {
      existingId = id;
      break;
    }
  }
  if (existingId !== null) {
    enforcePluginPolicy(
      existingId,
      options.source ?? "manifest-url",
      policy,
      manifestUrl,
      manifestUrl,
    );
  }

  // Fetch and validate the new version first; if this throws the old plugin is
  // untouched. Bound the fetch so a stalled endpoint can't leave the Update
  // button spinning forever (the manifest + entry/style requests are aborted).
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let bundle: ExternalPluginBundle;
  let bundleHash: string;
  let plugin: GeoLibrePlugin;
  let trustRecord: PluginTrustRecord;
  try {
    bundle = await loadPluginUrlBundle(
      manifestUrl,
      controller.signal,
      policy,
      options.source ?? "manifest-url",
    );
    // The user consented to a specific version; the URL may have moved on since
    // the dialog offered it.
    if (
      options.expectedVersion !== undefined &&
      bundle.manifest.version !== options.expectedVersion
    ) {
      throw new Error(
        `Cannot update plugin: expected version ${options.expectedVersion} but the registry now serves ${bundle.manifest.version}. Refresh the plugin list and try again.`,
      );
    }
    // Hash before importing: code that doesn't match the reviewed bundle the
    // registry announced must never be evaluated.
    bundleHash = await computePluginBundleHash(bundle);
    if (
      options.expectedHash !== undefined &&
      !(await matchesPluginBundleHash(bundle, options.expectedHash, bundleHash))
    ) {
      throw new Error(
        `Cannot update plugin: the code downloaded from '${manifestUrl}' does not match the version the registry lists. It may still be publishing; refresh the plugin list and try again in a few minutes.`,
      );
    }
    const blocklisted = await findBlocklistedBundle(bundle, bundleHash);
    if (blocklisted) {
      throw new PluginPolicyError(
        manifestUrl,
        blocklistedDecision(bundle.manifest.id, blocklisted.reason),
        manifestUrl,
      );
    }
    // The timeout only bounds the fetch/stream above; a dynamic import() of a
    // local blob URL can't be aborted, but it evaluates near-instantly so it is
    // not a practical hang risk.
    ({ plugin, trustRecord } = await importExternalPlugin(
      bundle,
      undefined,
      resolveHostPluginApiVersion(app),
      {
        source: options.source ?? "manifest-url",
        policy,
        reviewedHash,
        trustedHost: options.trustedHost,
      },
    ));
  } finally {
    clearTimeout(timeout);
  }

  // The pin held this URL's bundle back, so nothing is loaded for it. The user
  // asked for this update explicitly, which is the consent the pin wants: load
  // the new bundle as a fresh plugin and pin it.
  const heldBack = heldBackBundles.get(manifestUrl);
  if (existingId === null && heldBack !== undefined) {
    if (plugin.id !== heldBack.pluginId || manager.list().some((p) => p.id === plugin.id)) {
      throw new Error(
        `Cannot update plugin: '${plugin.id}' does not match the held-back plugin '${heldBack.pluginId}' or is already registered. Reinstall it manually.`,
      );
    }
    manager.register(plugin);
    recordExternalPluginTrust(trustRecord);
    externallyLoadedPluginSources.set(plugin.id, manifestUrl);
    pinPluginBundle(manifestUrl, bundleHash, bundle.manifest.version, plugin.id, reviewedHash);
    heldBackBundles.delete(manifestUrl);
    if (bundle.styleSource && loadedPluginRuntime(bundle.manifest) === "host") {
      injectExternalPluginStyle(plugin.id, bundle.styleSource);
    }
    return plugin;
  }

  // Nothing was loaded for this URL (existingId null — e.g. the manifest is in
  // settings but its initial load failed). Throw rather than registering the
  // fetched plugin as a side effect, so the caller surfaces the inconsistency
  // instead of the UI reporting a silent, invisible "success".
  if (existingId === null) {
    throw new Error(
      `Cannot update plugin: no loaded version was found for '${manifestUrl}'. Try reloading the app.`,
    );
  }

  // If the plugin was uninstalled while we were fetching (its source was
  // removed from the loaded map by unloadRemovedUrlPlugins), don't resurrect it.
  if (!externallyLoadedPluginSources.has(existingId)) return plugin;

  // A version that changes its plugin id (e.g. the author renamed it) would
  // leave the marketplace's installed/version state pointing at the old id.
  // Refuse rather than silently register a mismatched plugin.
  if (existingId !== plugin.id) {
    throw new Error(
      `Cannot update plugin: the published version exports id '${plugin.id}' but the installed version has id '${existingId}'. Reinstall it manually.`,
    );
  }

  // Read active state right before unregistering rather than before the
  // network fetch so a user toggling the plugin mid-download is respected.
  const wasActive = manager.isActive(existingId);
  manager.unregister(existingId, app);
  removeExternalPluginStyle(existingId);
  externallyLoadedPluginSources.delete(existingId);
  forgetExternalPluginTrust(existingId);
  manager.register(plugin);
  recordExternalPluginTrust(trustRecord);
  if (policy?.plugins?.defaultActive?.includes(plugin.id)) {
    manager.markDefaultActive(plugin.id);
    policyDefaultActivePluginIds.add(plugin.id);
  }
  externallyLoadedPluginSources.set(plugin.id, manifestUrl);
  // Explicit user reload: accept this version as the new trusted baseline so the
  // next auto-scan doesn't flag it as changed.
  pinPluginBundle(manifestUrl, bundleHash, bundle.manifest.version, plugin.id, reviewedHash);
  if (bundle.styleSource && loadedPluginRuntime(bundle.manifest) === "host") {
    injectExternalPluginStyle(plugin.id, bundle.styleSource);
  }
  if (wasActive) void manager.activate(plugin.id, app);
  return plugin;
}
