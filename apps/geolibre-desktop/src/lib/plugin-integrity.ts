// SHA-256 pinning for remotely-loaded plugin bundles.
//
// A plugin manifest URL the user installs in settings auto-loads on every app
// launch (loadPluginUrlBundles) and its entry JS is dynamically import()-ed with
// full renderer privileges (Tauri APIs on desktop). Trust is otherwise "trust
// on first use, forever": if the host is later compromised — or the author
// pushes a rogue update — the new code runs on the next launch with no re-prompt
// (a silent-update / supply-chain vector).
//
// Pinning records the bundle's SHA-256 on first trusted load. On later launches
// a bundle whose hash no longer matches the pin is NOT executed: it is held back
// and surfaced so the user can review and explicitly reload it (which re-pins).
// Local plugins (installed zips, filesystem drop-ins) are not pinned here — the
// vector is remote fetch-and-execute.

const PIN_STORAGE_KEY = "geolibre.pluginBundlePins";

export const PLUGIN_BUNDLE_HASH_V2_PREFIX = "v2:";
const LEGACY_SHA256_RE = /^[0-9a-f]{64}$/;
const VERSIONED_SHA256_RE = /^(?:v2:)?[0-9a-f]{64}$/;

export interface PluginBundleForHashing {
  entrySource: string;
  styleSource?: string | null;
  manifest?: {
    id?: string;
    runtime?: string;
    permissions?: unknown;
    assistant?: unknown;
    activeByDefault?: boolean;
  };
}

/** Whether a string is a valid bundle hash (either legacy bare SHA-256 or versioned `v2:<sha256>`). */
export function isValidPluginBundleHash(value: string): boolean {
  return VERSIONED_SHA256_RE.test(value);
}

/** Whether a hash string uses the legacy unversioned (v1) bare 64-hex format. */
export function isLegacyPluginBundleHash(value: string): boolean {
  return LEGACY_SHA256_RE.test(value);
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`).join(",")}}`;
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Compute the legacy unversioned (v1) lowercase hex SHA-256 digest of a bundle.
 * Retained strictly for backward-compatible verification of existing v1 pin
 * records, registry hashes, and blocklist entries.
 */
export async function computeLegacyPluginBundleHash(
  bundle: PluginBundleForHashing,
): Promise<string> {
  const encoder = new TextEncoder();
  const hasSecurityMeta =
    bundle.manifest?.runtime !== undefined || bundle.manifest?.permissions !== undefined;
  const digests = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(bundle.entrySource)),
    crypto.subtle.digest("SHA-256", encoder.encode(bundle.styleSource ?? "")),
    ...(hasSecurityMeta
      ? [
          crypto.subtle.digest(
            "SHA-256",
            encoder.encode(
              canonicalizeJson({
                runtime: bundle.manifest?.runtime ?? null,
                permissions: bundle.manifest?.permissions ?? null,
              }),
            ),
          ),
        ]
      : []),
  ]);
  const combined = new Uint8Array(digests.flatMap((d) => Array.from(new Uint8Array(d))));
  return toHex(await crypto.subtle.digest("SHA-256", combined));
}

/**
 * Compute the versioned (`v2:<sha256>`) digest of a plugin bundle's executable
 * and style sources together with its manifest metadata (`id`, `runtime`,
 * `permissions`, `assistant`, and `activeByDefault`), so changes to manifest
 * declarations cannot slip past a pinned bundle hash.
 *
 * @param bundle - The fetched entry source, optional style source, and optional manifest metadata.
 * @returns The versioned digest in the form `v2:<64 lowercase hex characters>`.
 */
export async function computePluginBundleHash(bundle: PluginBundleForHashing): Promise<string> {
  // Hash each component independently to fixed-length SHA-256 digests before
  // combining them, avoiding delimiter-boundary ambiguity.
  const encoder = new TextEncoder();
  const manifestMeta = canonicalizeJson({
    id: bundle.manifest?.id ?? null,
    runtime: bundle.manifest?.runtime ?? null,
    permissions: bundle.manifest?.permissions ?? null,
    assistant: bundle.manifest?.assistant ?? null,
    activeByDefault: bundle.manifest?.activeByDefault ?? false,
  });
  const digests = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode("geolibre-plugin-bundle-v2")),
    crypto.subtle.digest("SHA-256", encoder.encode(bundle.entrySource)),
    crypto.subtle.digest("SHA-256", encoder.encode(bundle.styleSource ?? "")),
    crypto.subtle.digest("SHA-256", encoder.encode(manifestMeta)),
  ]);
  const combined = new Uint8Array(digests.flatMap((d) => Array.from(new Uint8Array(d))));
  const hex = toHex(await crypto.subtle.digest("SHA-256", combined));
  return `${PLUGIN_BUNDLE_HASH_V2_PREFIX}${hex}`;
}

/**
 * Check whether `bundle` matches `expectedHash`, supporting both versioned
 * (`v2:<sha256>`) digests and legacy unversioned (v1) bare 64-hex digests.
 *
 * Used by explicit user-initiated installs and updates (which immediately
 * re-pin the accepted bundle under v2). Automatic silent `v1 -> v2` pin
 * upgrades are separately gated in {@link verifyPluginBundleIntegrity} so
 * unreviewed `assistant` or `activeByDefault` fields require user approval.
 */
export async function matchesPluginBundleHash(
  bundle: PluginBundleForHashing,
  expectedHash: string,
  precomputedV2Hash?: string,
): Promise<boolean> {
  if (isLegacyPluginBundleHash(expectedHash)) {
    return (await computeLegacyPluginBundleHash(bundle)) === expectedHash;
  }
  const currentHash = precomputedV2Hash ?? (await computePluginBundleHash(bundle));
  return currentHash === expectedHash;
}

interface PinRecord {
  hash: string;
  /** Manifest version at the time of pinning; absent on pins written before versions were recorded. */
  version?: string;
  /** Optional plugin id recorded with the pin (for example from a registry install). */
  pluginId?: string;
  /**
   * The hash was announced by the configured plugin registry (a marketplace
   * install or update), not learnt from the first download. Installed URL
   * settings do not retain their marketplace origin, so this is what lets a
   * later load class the plugin as registry-reviewed without a registry fetch.
   */
  registryReviewed?: true;
}

/**
 * Registry installs accepted in this page session whose bundle has not been
 * checked yet, by manifest URL, with the announced hash. The install is the
 * user's acceptance of the entry, so its first check lets an `assistant` block
 * through, which a v1 hash does not cover. Kept in memory on purpose: a load
 * that comes after a restart is no longer the one the user asked for.
 */
const acceptedInstalls = new Map<string, string>();

function hasUnreviewedV2ManifestFields(
  manifest: PluginBundleForHashing["manifest"],
  options: { ignoreAssistant?: boolean } = {},
): boolean {
  if (!manifest) return false;
  if (manifest.activeByDefault === true) return true;
  if (options.ignoreAssistant) return false;
  const assistant = manifest.assistant;
  if (assistant === undefined || assistant === null) return false;
  if (typeof assistant === "string") return assistant.trim().length > 0;
  if (typeof assistant === "object") {
    if (Array.isArray(assistant)) return assistant.length > 0;
    return Object.values(assistant as Record<string, unknown>).some((value) => {
      if (value === undefined || value === null) return false;
      if (typeof value === "string") return value.trim().length > 0;
      return true;
    });
  }
  return Boolean(assistant);
}

function readPins(): Record<string, PinRecord> {
  const pins: Record<string, PinRecord> = {};
  try {
    const raw = localStorage.getItem(PIN_STORAGE_KEY);
    if (!raw) return pins;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [url, value] of Object.entries(parsed as Record<string, unknown>)) {
        // Legacy pins are a bare hash string.
        if (typeof value === "string") {
          pins[url] = { hash: value };
        } else if (value && typeof value === "object") {
          const { hash, version, pluginId, registryReviewed } = value as Partial<PinRecord>;
          if (typeof hash === "string") {
            pins[url] = {
              hash,
              ...(typeof version === "string" ? { version } : {}),
              ...(typeof pluginId === "string" ? { pluginId } : {}),
              ...(registryReviewed === true ? { registryReviewed: true as const } : {}),
            };
          }
        }
      }
    }
  } catch {
    // Malformed or unavailable storage: treat as no pins.
  }
  return pins;
}

function writePins(pins: Record<string, PinRecord>): void {
  try {
    localStorage.setItem(PIN_STORAGE_KEY, JSON.stringify(pins));
  } catch {
    // Storage may be unavailable or full; pinning is best-effort.
  }
}

/** The trusted hash pinned for a URL, or null if it has never been pinned. */
export function getPluginBundlePin(url: string): string | null {
  return readPins()[url]?.hash ?? null;
}

/** The manifest version recorded with a URL's pin, or null when none was recorded. */
export function getPluginBundlePinVersion(url: string): string | null {
  return readPins()[url]?.version ?? null;
}

/** Whether the hash pinned for a URL was announced by the plugin registry. */
export function isPluginBundlePinRegistryReviewed(url: string): boolean {
  return readPins()[url]?.registryReviewed === true;
}

/**
 * Record (or overwrite) the trusted hash for a URL. Called on first trusted load
 * and whenever the user explicitly reloads/accepts a new version.
 *
 * @param url - The plugin manifest URL.
 * @param hash - The bundle hash to trust from now on.
 * @param version - The manifest version of the pinned bundle, kept so a later
 *   registry release can be offered as an update instead of a failure.
 * @param pluginId - The plugin id the pin belongs to, when known.
 */
export function pinPluginBundle(
  url: string,
  hash: string,
  version?: string,
  pluginId?: string,
  // Whether the registry announced this hash (see PinRecord.registryReviewed);
  // a pin learnt from the first download never did.
  registryReviewed?: boolean,
): void {
  const pins = readPins();
  pins[url] = {
    hash,
    ...(version !== undefined ? { version } : {}),
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(registryReviewed === true ? { registryReviewed: true as const } : {}),
  };
  writePins(pins);
}

/**
 * Let the next integrity check of a URL accept the bundle of a registry install,
 * if it matches the announced hash. Call it with the pin already written.
 *
 * @param url - The plugin manifest URL.
 * @param hash - The bundle hash the registry announces.
 */
export function acceptPluginInstall(url: string, hash: string): void {
  acceptedInstalls.set(url, hash);
}

/**
 * Forget the pin for a URL (e.g. when it is removed from settings).
 *
 * @param url - The plugin manifest URL.
 */
export function removePluginBundlePin(url: string): void {
  acceptedInstalls.delete(url);
  const pins = readPins();
  if (url in pins) {
    delete pins[url];
    writePins(pins);
  }
}

export type PluginBundleIntegrity =
  /** No prior pin; pinned now and allowed (trust on first use). */
  | { status: "pinned-first-use" }
  /** Hash matches the pin; allowed. */
  | { status: "unchanged" }
  /** Hash differs from the pin; blocked until the user reloads it. */
  | {
      status: "changed";
      pinnedHash: string;
      currentHash: string;
      /** Version recorded with the pin, or null for a legacy pin. */
      pinnedVersion: string | null;
    };

/**
 * Verify a freshly-fetched URL bundle against its pinned hash.
 *
 * First sight of a URL pins it and allows the load (the user added the URL to
 * settings). A matching hash is allowed. A differing hash is reported as
 * `"changed"` and NOT re-pinned, so the caller can block the automatic load and
 * require an explicit reload.
 *
 * @param url - The plugin manifest URL that produced the bundle.
 * @param bundle - The fetched entry/style sources.
 * @param version - The bundle's manifest version, recorded with the pin.
 * @param precomputedHash - The bundle's hash, when the caller already has it.
 * @param expectedPluginId - Optional expected plugin id to enforce during a
 *   legacy v1-to-v2 pin upgrade when the legacy pin did not record `pluginId`.
 *   Note: pre-existing legacy v1 pins written before v2 did not store
 *   `pluginId`; when neither `pin.pluginId` nor `expectedPluginId` is known,
 *   an otherwise safe upgrade locks the fetched `manifest.id` into the new v2
 *   pin on first upgrade.
 * @returns The integrity verdict.
 */
export async function verifyPluginBundleIntegrity(
  url: string,
  bundle: PluginBundleForHashing,
  version?: string,
  precomputedHash?: string,
  expectedPluginId?: string,
): Promise<PluginBundleIntegrity> {
  const currentHash = precomputedHash ?? (await computePluginBundleHash(bundle));
  const pin = readPins()[url];
  // Used up by this check, whatever its outcome.
  const accepted = pin !== undefined && acceptedInstalls.get(url) === pin.hash;
  acceptedInstalls.delete(url);
  if (!pin) {
    pinPluginBundle(url, currentHash, version, bundle.manifest?.id);
    return { status: "pinned-first-use" };
  }
  if (pin.hash === currentHash) {
    // Record the fetched manifest's version: a legacy pin has none, and a
    // registry install pins the entry's announced version before the manifest
    // is fetched. The update check compares against this, so it must describe
    // the bundle the hash belongs to.
    if (version !== undefined && pin.version !== version) {
      pinPluginBundle(
        url,
        currentHash,
        version,
        bundle.manifest?.id ?? pin.pluginId,
        pin.registryReviewed,
      );
    }
    return { status: "unchanged" };
  }
  if (isLegacyPluginBundleHash(pin.hash)) {
    const legacyHash = await computeLegacyPluginBundleHash(bundle);
    const knownPluginId = pin.pluginId ?? expectedPluginId;
    const idMatches = knownPluginId === undefined || bundle.manifest?.id === knownPluginId;
    if (
      pin.hash === legacyHash &&
      idMatches &&
      !hasUnreviewedV2ManifestFields(bundle.manifest, { ignoreAssistant: accepted })
    ) {
      // Only auto-upgrade a legacy v1 pin silently when the manifest carries no
      // unreviewed assistant or activeByDefault declarations (and matches any
      // pinned or expected plugin id). Otherwise report "changed" so the user
      // explicitly reviews and accepts the newly covered v2 manifest fields.
      // The first check of a registry install has that acceptance: the registry
      // announces v1 hashes, so holding it back would block every new install
      // of a plugin with an assistant block (#4403). Turning itself on by
      // default is not part of it, and stays for the user to review.
      pinPluginBundle(
        url,
        currentHash,
        version ?? pin.version,
        bundle.manifest?.id ?? knownPluginId,
        pin.registryReviewed,
      );
      return { status: "unchanged" };
    }
  }
  return {
    status: "changed",
    pinnedHash: pin.hash,
    currentHash,
    pinnedVersion: pin.version ?? null,
  };
}
