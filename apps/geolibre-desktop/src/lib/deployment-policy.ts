// Typed, lenient parser for deployment.json (policy format v1).
//
// Each section is validated independently; a section with any invalid field is
// dropped whole (with a console warning) and the others still apply. Delivery
// reads the desktop config directory first, then the optional web file.
// See docs/deployment-policy.md and schema/deployment.schema.json.

import { isDeploymentCapability, type DeploymentCapability } from "@geolibre/core";
import { invoke } from "@tauri-apps/api/core";
import {
  SERVICE_KINDS,
  type ServiceFieldValue,
  type ServiceLibraryKind,
} from "../components/layout/add-data/service-library";
import { EXPERIENCE_LEVELS, type ExperienceLevel } from "../hooks/useDesktopSettings";
import { setDeploymentPolicy } from "./deployment-env";
import { OPTIONAL_RESOURCE_HEADER } from "./diagnostics";
import { isTauri } from "./is-tauri";
import { normalizeStringList } from "./string-lists";

/** The only deployment.json format version this build understands. */
export const DEPLOYMENT_POLICY_VERSION = 1;

/** UI profile filtering. */
export interface InterfacePolicy {
  enabled?: boolean;
  level?: ExperienceLevel;
  lock?: boolean;
  hiddenDataSources?: string[];
  hiddenPlugins?: string[];
  hiddenMenus?: string[];
  hiddenMenuItems?: string[];
}

/** Plugin marketplace, external loading, and built-in plugin policy. */
export interface PluginsPolicy {
  registryUrl?: string;
  allowed?: string[];
  blocked?: string[];
  /** Built-in plugin ids disabled by deployment policy. */
  disabledBuiltins?: string[];
  sideload?: boolean;
  defaultActive?: string[];
  openPanel?: string;
  fileAccess?: Record<string, string[]>;
  /**
   * Public keys trusted to sign the plugin registry document. When any is listed, the registry must come with a valid detached
   * signature (`<registry URL>.sig`) from one of them, or it is rejected.
   */
  registrySigningKeys?: SigningKeyPolicy[];
  /**
   * Public keys trusted to sign individual registry entries (publisher
   * signatures over id, version and `bundleSha256`).
   */
  publisherKeys?: SigningKeyPolicy[];
  /**
   * Whether registry entries need a reviewed `bundleSha256` before they can be
   * installed, updated or trusted from a `?plugin=` link. Default true
   * `false` restores trust-on-first-use installs.
   */
  requireBundleHash?: boolean;
  /**
   * Whether registry entries need a valid publisher signature from
   * `publisherKeys` before they can be installed. Default false.
   */
  requirePublisherSignature?: boolean;
  /**
   * Force external plugins that nothing vouches for (zip, directory, hand-typed
   * manifest URL, registry entries without `trustedHost`) into the capability
   * sandbox with no capabilities, whatever runtime their manifest asks for
   * Default false; bundled drop-ins are never affected.
   */
  requireSandboxForUntrusted?: boolean;
}

/** One trusted Ed25519 public key for registry or publisher signatures. */
export interface SigningKeyPolicy {
  /** Short identifier the detached signature names, e.g. `registry-2026`. */
  keyId: string;
  /** Signature algorithm; only `ed25519` is supported. */
  alg: "ed25519";
  /** Raw 32-byte public key, base64 (standard or URL-safe). */
  publicKey: string;
}

/** One curated web-service library entry. */
export interface DeploymentServiceEntry {
  id: string;
  name: string;
  kind: ServiceLibraryKind;
  category?: string;
  fields: Record<string, ServiceFieldValue>;
}

/** Web-service library policy. */
export interface ServicesPolicy {
  builtins?: boolean;
  catalog?: DeploymentServiceEntry[];
}

/** Read-only deployment Layer Library policy. */
export interface LayerLibraryPolicy {
  url?: string;
}

/** Basemap availability. */
export interface BasemapsPolicy {
  /**
   * `false` disables the regional basemaps (served from mainland China): the
   * picker hides them and a project that names one opens on the default basemap.
   */
  regional?: boolean;
  /**
   * `false` removes the undocumented keyless Google tile fallback from the
   * basemap catalog: Google entries then work only through the Map Tiles API
   * with the user's own key. Default true.
   */
  keylessGoogle?: boolean;
  /**
   * `false` hides catalog entries whose catalog policy status is not
   * `approved` (unreviewed, deprecated or missing). Default true.
   */
  unreviewed?: boolean;
}

/** Sharing and collaboration endpoints. */
export interface SharingPolicy {
  shareUrl?: string;
  collabUrl?: string;
  embedOrigins?: string[];
}

/** GeoLens integration. */
export interface GeoLensPolicy {
  url?: string;
}

/** OpenStreetMap data access. */
export interface OsmPolicy {
  overpassUrl?: string;
}

/**
 * Assistant provider ids a deployment may list in `ai.providers`; the same
 * list as `ASSISTANT_PROVIDER_IDS` in `lib/assistant/provider.ts` (a test
 * fails on drift) and the schema enum. Kept here so the policy parser does
 * not import the assistant module.
 */
export const AI_PROVIDER_IDS = [
  "google",
  "anthropic",
  "openai",
  "chatgpt",
  "openrouter",
  "vercel",
  "trustedrouter",
  "ollama",
  "webgpu",
  "bedrock",
  "custom",
] as const;
const AI_PROVIDER_PATTERN = new RegExp(`^(${AI_PROVIDER_IDS.join("|")})$`);

/** AI assistant settings. */
export interface AiPolicy {
  enabled?: boolean;
  model?: string;
  /**
   * Providers the assistant may use. Absent: every
   * configured provider; an empty list: none, so the assistant has nothing to
   * run on. Ids from {@link AI_PROVIDER_IDS}.
   */
  providers?: string[];
  /**
   * Origins (`http(s)://host[:port]`) an Ollama-compatible or custom
   * OpenAI-compatible endpoint must be served from. Absent: any; an empty
   * list: no such endpoint. Strict offline mode additionally requires
   * loopback whatever is listed.
   */
  endpoints?: string[];
}

/**
 * Network egress policy (strict offline and institutional modes). `mode` set
 * here is authoritative: the user's Settings toggle cannot override it.
 */
export interface NetworkDeploymentPolicy {
  mode?: NetworkDeploymentMode;
  /**
   * Origins (`https://host[:port]`) still reachable in strict-offline mode,
   * and local-network origins still reachable in institutional mode.
   */
  allowedOrigins?: string[];
  /**
   * Hosts (`host[:port]`, `*.suffix` or `*`) the processing sidecar may read
   * remote datasets (`/vsicurl/`, `s3://` …) from. Absent or empty: none.
   */
  remoteDatasetHosts?: string[];
  /**
   * Database servers the sidecar may open editable PostGIS / SQL Server
   * connections to (`host`, `host:port`, `[ipv6]:port`, or `*` alone), handed
   * to it as `GEOLIBRE_POSTGIS_HOSTS` and `GEOLIBRE_MSSQL_HOSTS`. An
   * empty list disables database connections; absent keeps the build default.
   */
  databaseHosts?: string[];
}

export type NetworkDeploymentMode = (typeof NETWORK_DEPLOYMENT_MODES)[number];
export const NETWORK_DEPLOYMENT_MODES = ["online", "strict-offline", "institutional"] as const;

/** Application branding. */
export interface BrandingPolicy {
  appName?: string;
  welcome?: boolean;
}

/** A validated deployment policy. An absent section means "not specified". */
export interface DeploymentPolicy {
  version: 1;
  capabilities?: DeploymentCapability[];
  interface?: InterfacePolicy;
  plugins?: PluginsPolicy;
  services?: ServicesPolicy;
  layerLibrary?: LayerLibraryPolicy;
  basemaps?: BasemapsPolicy;
  sharing?: SharingPolicy;
  geolens?: GeoLensPolicy;
  osm?: OsmPolicy;
  /**
   * Set (never read from the file) when the `osm` section was present but
   * invalid. The section is still dropped, but OSM downloads fail closed instead
   * of falling back to the public Overpass relay the operator meant to avoid.
   */
  osmInvalid?: true;
  ai?: AiPolicy;
  network?: NetworkDeploymentPolicy;
  branding?: BrandingPolicy;
}

type Result<T> = { value: T } | { error: string };

const SHARE_URL = /^(off|https?:\/\/\S+)$/;
const COLLAB_URL = /^wss?:\/\/\S+$/;
const EMBED_ORIGIN = /^(\*|https?:\/\/[^/\s]+)$/;
const GEOLENS_URL = /^(off|same-origin|https?:\/\/\S+)$/;
/**
 * Same source as OVERPASS_URL_PATTERN in osm-downloader-api.ts and the schema.
 * Copied, not imported, so this parser does not pull @geolibre/plugins into
 * the startup path; tests/deployment-policy.test.ts fails when they drift.
 */
export const OVERPASS_URL_PATTERN = new RegExp(
  "^(?:https://(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}|(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\\.)*(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)|http://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]))(?::(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[0-9]{1,4}))?(?:/[^\\s?#]*)?$",
);
const APP_NAME_MAX = 60;
/** A bare http(s) origin: scheme, host, optional port; no path, query or credentials. */
const NETWORK_ORIGIN = /^https?:\/\/[^/\s?#@]+$/;
/**
 * A remote dataset host entry: `host`, `host:port`, `*.suffix` or `*`. Same
 * source as the JSON Schema and the Python validators; tests fail on drift.
 */
/**
 * `network.databaseHosts` entry: the exact-host format the sidecar's database
 * allowlists accept (`db_common.parse_host_allowlist`): host, host:port,
 * bracketed IPv6 with port, or `*`. Same source as the schema and
 * `group_policies.DATABASE_HOST_PATTERN_STR`; tests fail on drift.
 */
export const DATABASE_HOST_PATTERN = new RegExp(
  "^(\\*|(\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*)(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)$",
);
export const REMOTE_DATASET_HOST_PATTERN = new RegExp(
  "^(\\*|(\\*\\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)$",
);

const TOP_LEVEL_KEYS = new Set([
  "$schema",
  "version",
  "capabilities",
  "interface",
  "plugins",
  "services",
  "layerLibrary",
  "basemaps",
  "sharing",
  "geolens",
  "osm",
  "ai",
  "network",
  "branding",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function err(error: string): { error: string } {
  return { error };
}

/** Returns an object view of `v` limited to `allowed` keys, or an error. */
function readObject(v: unknown, allowed: readonly string[]): Result<Record<string, unknown>> {
  if (!isPlainObject(v)) return err("must be an object");
  for (const key of Object.keys(v)) {
    if (!allowed.includes(key)) return err(`unknown key '${key}'`);
  }
  return { value: v };
}

function readBoolean(v: unknown, field: string): Result<boolean> {
  return typeof v === "boolean" ? { value: v } : err(`'${field}' must be a boolean`);
}

function readNonBlank(v: unknown, field: string): Result<string> {
  return typeof v === "string" && v.trim() !== ""
    ? { value: v }
    : err(`'${field}' must be a non-blank string`);
}

function readPattern(v: unknown, field: string, pattern: RegExp): Result<string> {
  return typeof v === "string" && pattern.test(v)
    ? { value: v }
    : err(`'${field}' has an invalid value`);
}

function readIdList(v: unknown, field: string, itemPattern?: RegExp): Result<string[]> {
  const bad = err(`'${field}' must be a list of unique non-blank strings`);
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) return bad;
  const normalized = normalizeStringList(v);
  if (normalized.length !== v.length) return bad;
  if (itemPattern && !normalized.every((item) => itemPattern.test(item))) {
    return err(`'${field}' has an invalid entry`);
  }
  return { value: normalized };
}

/**
 * Applies `read` to each present key of `obj` and assigns the result to `out`.
 * Returns the first error, prefixed with nothing (field names are in messages).
 */
function readFields(
  obj: Record<string, unknown>,
  readers: Record<string, (v: unknown) => Result<unknown>>,
): Result<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [key, read] of Object.entries(readers)) {
    if (obj[key] === undefined) continue;
    const r = read(obj[key]);
    if ("error" in r) return r;
    out[key] = r.value;
  }
  return { value: out };
}

function readCapabilities(v: unknown): Result<DeploymentCapability[]> {
  if (!Array.isArray(v)) return err("must be an array");
  const seen = new Set<string>();
  const out: DeploymentCapability[] = [];
  for (const item of v) {
    if (typeof item !== "string" || !isDeploymentCapability(item)) {
      return err(`unknown capability '${String(item)}'`);
    }
    if (seen.has(item)) return err(`duplicate capability '${item}'`);
    seen.add(item);
    out.push(item);
  }
  return { value: out };
}

function readInterface(v: unknown): Result<InterfacePolicy> {
  const keys = [
    "enabled",
    "level",
    "lock",
    "hiddenDataSources",
    "hiddenPlugins",
    "hiddenMenus",
    "hiddenMenuItems",
  ];
  const obj = readObject(v, keys);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    enabled: (x) => readBoolean(x, "enabled"),
    level: (x) =>
      EXPERIENCE_LEVELS.includes(x as ExperienceLevel)
        ? { value: x }
        : err("'level' must be one of " + EXPERIENCE_LEVELS.join(", ")),
    lock: (x) => readBoolean(x, "lock"),
    hiddenDataSources: (x) => readIdList(x, "hiddenDataSources"),
    hiddenPlugins: (x) => readIdList(x, "hiddenPlugins"),
    hiddenMenus: (x) => readIdList(x, "hiddenMenus"),
    hiddenMenuItems: (x) => readIdList(x, "hiddenMenuItems"),
  });
  return "error" in r ? r : { value: r.value as InterfacePolicy };
}

function readFileAccess(v: unknown): Result<Record<string, string[]>> {
  if (!isPlainObject(v)) return err("'fileAccess' must be an object");
  const result: Record<string, string[]> = {};
  for (const [key, val] of Object.entries(v)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) return err("'fileAccess' keys must be non-blank strings");
    if (Object.hasOwn(result, trimmedKey)) {
      return err(`'fileAccess.${trimmedKey}' is a duplicate key after trimming`);
    }
    const listRes = readIdList(val, `fileAccess.${trimmedKey}`);
    if ("error" in listRes) return listRes;
    // defineProperty, not assignment: a `__proto__` key must become an own
    // entry rather than replace the result's prototype.
    Object.defineProperty(result, trimmedKey, {
      value: listRes.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { value: result };
}

// A key id is short and printable so it can be shown and logged verbatim.
const SIGNING_KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Raw Ed25519 public keys are 32 bytes: 43 base64 characters plus optional
// padding, standard or URL-safe alphabet.
const RAW_ED25519_BASE64 = /^[A-Za-z0-9+/_-]{43}=?$/;

function readSigningKeys(v: unknown, field: string): Result<SigningKeyPolicy[]> {
  if (!Array.isArray(v)) return err(`'${field}' must be an array`);
  if (v.length > 32) return err(`'${field}' lists more than 32 keys`);
  const out: SigningKeyPolicy[] = [];
  const seen = new Set<string>();
  for (const [index, item] of v.entries()) {
    const label = `${field}[${index}]`;
    if (!isPlainObject(item)) return err(`'${label}' must be an object`);
    // The schema closes the object; the Python validators do too.
    for (const key of Object.keys(item)) {
      if (key !== "keyId" && key !== "alg" && key !== "publicKey") {
        return err(`'${label}.${key}' is not a known key`);
      }
    }
    const keyId = typeof item.keyId === "string" ? item.keyId.trim() : "";
    if (!SIGNING_KEY_ID.test(keyId)) {
      return err(`'${label}.keyId' must be 1-64 letters, digits, '.', '_' or '-'`);
    }
    if (seen.has(keyId)) return err(`'${label}.keyId' duplicates '${keyId}'`);
    seen.add(keyId);
    const alg = item.alg === undefined ? "ed25519" : item.alg;
    if (alg !== "ed25519") return err(`'${label}.alg' must be 'ed25519'`);
    const publicKey = typeof item.publicKey === "string" ? item.publicKey.trim() : "";
    if (!RAW_ED25519_BASE64.test(publicKey)) {
      return err(`'${label}.publicKey' must be a raw 32-byte Ed25519 key in base64`);
    }
    out.push({ keyId, alg: "ed25519", publicKey });
  }
  return { value: out };
}

function readPlugins(v: unknown): Result<PluginsPolicy> {
  const obj = readObject(v, [
    "registryUrl",
    "allowed",
    "blocked",
    "disabledBuiltins",
    "sideload",
    "defaultActive",
    "openPanel",
    "fileAccess",
    "registrySigningKeys",
    "publisherKeys",
    "requireBundleHash",
    "requirePublisherSignature",
    "requireSandboxForUntrusted",
  ]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    registryUrl: (x) => readNonBlank(x, "registryUrl"),
    registrySigningKeys: (x) => readSigningKeys(x, "registrySigningKeys"),
    publisherKeys: (x) => readSigningKeys(x, "publisherKeys"),
    requireBundleHash: (x) => readBoolean(x, "requireBundleHash"),
    requirePublisherSignature: (x) => readBoolean(x, "requirePublisherSignature"),
    requireSandboxForUntrusted: (x) => readBoolean(x, "requireSandboxForUntrusted"),
    allowed: (x) => readIdList(x, "allowed"),
    blocked: (x) => readIdList(x, "blocked"),
    disabledBuiltins: (x) => readIdList(x, "disabledBuiltins"),
    sideload: (x) => readBoolean(x, "sideload"),
    defaultActive: (x) => readIdList(x, "defaultActive"),
    openPanel: (x) => {
      const p = readNonBlank(x, "openPanel");
      return "error" in p ? p : { value: p.value.trim() };
    },
    fileAccess: (x) => readFileAccess(x),
  });
  return "error" in r ? r : { value: r.value as PluginsPolicy };
}

function isValidFieldValue(v: unknown): v is ServiceFieldValue {
  if (typeof v === "string" || typeof v === "boolean") return true;
  return (
    typeof v === "number" && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))
  );
}

function readCatalogEntry(v: unknown, index: number): Result<DeploymentServiceEntry> {
  const at = `catalog[${index}]`;
  const obj = readObject(v, ["id", "name", "kind", "category", "fields"]);
  if ("error" in obj) return err(`${at}: ${obj.error}`);
  const e = obj.value;
  const id = readNonBlank(e.id, "id");
  if ("error" in id) return err(`${at}: ${id.error}`);
  const name = readNonBlank(e.name, "name");
  if ("error" in name) return err(`${at}: ${name.error}`);
  if (typeof e.kind !== "string" || !(SERVICE_KINDS as readonly string[]).includes(e.kind)) {
    return err(`${at}.kind must be one of ${SERVICE_KINDS.join(", ")}`);
  }
  if (e.category !== undefined && typeof e.category !== "string") {
    return err(`${at}.category must be a string`);
  }
  if (!isPlainObject(e.fields) || Object.keys(e.fields).length === 0) {
    return err(`${at}.fields must be a non-empty object`);
  }
  for (const [key, value] of Object.entries(e.fields)) {
    if (!isValidFieldValue(value)) return err(`${at}.fields.${key} has an invalid value`);
  }
  const entry: DeploymentServiceEntry = {
    id: id.value.trim(),
    name: name.value.trim(),
    kind: e.kind as ServiceLibraryKind,
    fields: e.fields as Record<string, ServiceFieldValue>,
  };
  if (e.category !== undefined) entry.category = e.category as string;
  return { value: entry };
}

function readServices(v: unknown): Result<ServicesPolicy> {
  const obj = readObject(v, ["builtins", "catalog"]);
  if ("error" in obj) return obj;
  const out: ServicesPolicy = {};
  if (obj.value.builtins !== undefined) {
    const b = readBoolean(obj.value.builtins, "builtins");
    if ("error" in b) return b;
    out.builtins = b.value;
  }
  if (obj.value.catalog !== undefined) {
    if (!Array.isArray(obj.value.catalog)) return err("'catalog' must be an array");
    const seen = new Set<string>();
    const catalog: DeploymentServiceEntry[] = [];
    for (const [i, raw] of obj.value.catalog.entries()) {
      const entry = readCatalogEntry(raw, i);
      if ("error" in entry) return entry;
      const key = entry.value.id.trim();
      if (seen.has(key)) return err(`duplicate service id '${key}'`);
      seen.add(key);
      catalog.push(entry.value);
    }
    out.catalog = catalog;
  }
  return { value: out };
}

function readLayerLibrary(v: unknown): Result<LayerLibraryPolicy> {
  const obj = readObject(v, ["url"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, { url: (x) => readNonBlank(x, "url") });
  return "error" in r ? r : { value: r.value as LayerLibraryPolicy };
}

function readBasemaps(v: unknown): Result<BasemapsPolicy> {
  const obj = readObject(v, ["regional", "keylessGoogle", "unreviewed"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    regional: (x) => readBoolean(x, "regional"),
    keylessGoogle: (x) => readBoolean(x, "keylessGoogle"),
    unreviewed: (x) => readBoolean(x, "unreviewed"),
  });
  return "error" in r ? r : { value: r.value as BasemapsPolicy };
}

function readSharing(v: unknown): Result<SharingPolicy> {
  const obj = readObject(v, ["shareUrl", "collabUrl", "embedOrigins"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    shareUrl: (x) => readPattern(x, "shareUrl", SHARE_URL),
    collabUrl: (x) => readPattern(x, "collabUrl", COLLAB_URL),
    embedOrigins: (x) => readIdList(x, "embedOrigins", EMBED_ORIGIN),
  });
  return "error" in r ? r : { value: r.value as SharingPolicy };
}

function readGeoLens(v: unknown): Result<GeoLensPolicy> {
  const obj = readObject(v, ["url"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, { url: (x) => readPattern(x, "url", GEOLENS_URL) });
  return "error" in r ? r : { value: r.value as GeoLensPolicy };
}

function readOsm(v: unknown): Result<OsmPolicy> {
  const obj = readObject(v, ["overpassUrl"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    overpassUrl: (x) => readPattern(x, "overpassUrl", OVERPASS_URL_PATTERN),
  });
  return "error" in r ? r : { value: r.value as OsmPolicy };
}

function readAi(v: unknown): Result<AiPolicy> {
  const obj = readObject(v, ["enabled", "model", "providers", "endpoints"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    enabled: (x) => readBoolean(x, "enabled"),
    model: (x) => readNonBlank(x, "model"),
    providers: (x) => readIdList(x, "providers", AI_PROVIDER_PATTERN),
    endpoints: (x) => readIdList(x, "endpoints", NETWORK_ORIGIN),
  });
  return "error" in r ? r : { value: r.value as AiPolicy };
}

function readNetwork(v: unknown): Result<NetworkDeploymentPolicy> {
  const obj = readObject(v, ["mode", "allowedOrigins", "remoteDatasetHosts", "databaseHosts"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    mode: (x) =>
      typeof x === "string" && (NETWORK_DEPLOYMENT_MODES as readonly string[]).includes(x)
        ? { value: x }
        : err(`'mode' must be one of: ${NETWORK_DEPLOYMENT_MODES.join(", ")}`),
    allowedOrigins: (x) => readIdList(x, "allowedOrigins", NETWORK_ORIGIN),
    remoteDatasetHosts: (x) => readIdList(x, "remoteDatasetHosts", REMOTE_DATASET_HOST_PATTERN),
    databaseHosts: (x) => {
      const hosts = readIdList(x, "databaseHosts", DATABASE_HOST_PATTERN);
      if ("error" in hosts) return hosts;
      // Mixing `*` with hosts looks like a narrowing but disables the restriction (db_common).
      return hosts.value.includes("*") && hosts.value.length > 1
        ? err("'databaseHosts' must list '*' alone or exact host[:port] entries, not both")
        : hosts;
    },
  });
  return "error" in r ? r : { value: r.value as NetworkDeploymentPolicy };
}

function readBranding(v: unknown): Result<BrandingPolicy> {
  const obj = readObject(v, ["appName", "welcome"]);
  if ("error" in obj) return obj;
  const r = readFields(obj.value, {
    appName: (x) => {
      const name = readNonBlank(x, "appName");
      if ("error" in name) return name;
      return Array.from(name.value).length <= APP_NAME_MAX
        ? name
        : err(`'appName' must be at most ${APP_NAME_MAX} characters`);
    },
    welcome: (x) => readBoolean(x, "welcome"),
  });
  return "error" in r ? r : { value: r.value as BrandingPolicy };
}

const SECTION_READERS: Record<string, (v: unknown) => Result<unknown>> = {
  capabilities: readCapabilities,
  interface: readInterface,
  plugins: readPlugins,
  services: readServices,
  layerLibrary: readLayerLibrary,
  basemaps: readBasemaps,
  sharing: readSharing,
  geolens: readGeoLens,
  osm: readOsm,
  ai: readAi,
  network: readNetwork,
  branding: readBranding,
};

/**
 * Validates an already-parsed deployment.json value.
 *
 * Returns `null` when the value is not an object or its `version` is not 1
 * (the latter with a warning). Otherwise each section is validated on its own:
 * an invalid section is omitted with a warning and the rest are kept. Unknown
 * top-level keys are ignored with one warning.
 */
export function resolveDeploymentPolicy(raw: unknown): DeploymentPolicy | null {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== DEPLOYMENT_POLICY_VERSION) {
    const shown = raw.version === undefined ? "(missing)" : JSON.stringify(raw.version);
    console.warn(`[deployment-policy] unsupported version ${shown}; ignoring deployment.json`);
    return null;
  }

  const unknownKeys = Object.keys(raw).filter((key) => !TOP_LEVEL_KEYS.has(key));
  if (unknownKeys.length > 0) {
    console.warn(`[deployment-policy] ignoring unknown keys: ${unknownKeys.join(", ")}`);
  }

  const policy: Record<string, unknown> = { version: DEPLOYMENT_POLICY_VERSION };
  for (const [section, read] of Object.entries(SECTION_READERS)) {
    if (raw[section] === undefined) continue;
    const r = read(raw[section]);
    if ("error" in r) {
      console.warn(`[deployment-policy] ignoring invalid '${section}': ${r.error}`);
      if (section === "osm") policy.osmInvalid = true;
      continue;
    }
    policy[section] = r.value;
  }
  return policy as unknown as DeploymentPolicy;
}

export type StrictDeploymentPolicyResult =
  | { ok: true; policy: DeploymentPolicy }
  | { ok: false; error: string };

/**
 * Strictly validates a complete deployment.json v1 policy document (for example
 * a group deployment policy retrieved from the projects server).
 *
 * Unlike {@link resolveDeploymentPolicy}, which drops invalid sections leniently
 * on startup, any unknown key or invalid section fails the entire document so
 * the caller falls back to the base deployment policy and warns the user.
 */
export function validateStrictDeploymentPolicy(raw: unknown): StrictDeploymentPolicyResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "deployment policy must be a JSON object" };
  }
  if (raw.version !== DEPLOYMENT_POLICY_VERSION) {
    const shown = raw.version === undefined ? "(missing)" : JSON.stringify(raw.version);
    return { ok: false, error: `unsupported version ${shown}` };
  }
  if (raw.$schema !== undefined && typeof raw.$schema !== "string") {
    return { ok: false, error: "'$schema' must be a string" };
  }
  const unknownKeys = Object.keys(raw).filter((key) => !TOP_LEVEL_KEYS.has(key));
  if (unknownKeys.length > 0) {
    return { ok: false, error: `unknown top-level keys: ${unknownKeys.join(", ")}` };
  }

  const policy: Record<string, unknown> = { version: DEPLOYMENT_POLICY_VERSION };
  for (const [section, read] of Object.entries(SECTION_READERS)) {
    if (raw[section] === undefined) continue;
    const r = read(raw[section]);
    if ("error" in r) {
      return { ok: false, error: `invalid '${section}': ${r.error}` };
    }
    policy[section] = r.value;
  }
  return { ok: true, policy: policy as unknown as DeploymentPolicy };
}

/**
 * Parses deployment.json text. Returns `null` silently for null/empty input,
 * non-JSON (a web fetch can legitimately return an HTML fallback page) or a
 * non-object; see {@link resolveDeploymentPolicy} for the rest.
 */
export function parseDeploymentPolicy(contents: string | null): DeploymentPolicy | null {
  if (!contents) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  return resolveDeploymentPolicy(parsed);
}

/** How long startup waits for deployment.json before rendering without it. */
export const DEPLOYMENT_POLICY_TIMEOUT_MS = 3000;

export interface FetchDeploymentPolicyOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function defaultPolicyUrl(): string {
  // Read `import.meta.env` inline: Vite only rewrites that exact expression, so
  // binding import.meta to a variable first ships it to the browser unreplaced and
  // every subpath deployment fetched the policy from the site root.
  const base = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env?.BASE_URL;
  return `${base ?? "/"}deployment.json`;
}

/**
 * Fetches and parses deployment.json. Resolves `null` — never rejects — when the
 * file is absent (404, HTML fallback), unreachable, malformed or too slow: no
 * policy is the normal case and must leave the app's behavior unchanged.
 */
export async function fetchDeploymentPolicy(
  options: FetchDeploymentPolicyOptions = {},
): Promise<DeploymentPolicy | null> {
  const url = options.url ?? defaultPolicyUrl();
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEPLOYMENT_POLICY_TIMEOUT_MS,
  );
  try {
    const response = await fetchImpl(url, {
      headers: { [OPTIONAL_RESOURCE_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return parseDeploymentPolicy(await response.text());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readDeploymentPolicy(): Promise<DeploymentPolicy | null> {
  if (isTauri()) {
    try {
      const contents = await invoke<string | null>("read_deployment_policy");
      // An existing config-dir file owns the whole policy, even when invalid.
      // Only absence or a failed read permits the bundled web-file fallback.
      if (contents !== null) {
        const policy = parseDeploymentPolicy(contents);
        if (policy?.plugins?.fileAccess) {
          const isMachine = await invoke<boolean>("is_machine_deployment_policy").catch(
            () => false,
          );
          if (!isMachine) {
            console.warn(
              "[deployment-policy] ignoring 'plugins.fileAccess' in per-user deployment policy; only machine-wide deployment.json is honoured",
            );
            delete policy.plugins.fileAccess;
          }
        }
        return policy;
      }
    } catch (error) {
      console.warn("[deployment-policy] read_deployment_policy failed:", error);
    }
  }
  const policy = await fetchDeploymentPolicy();
  if (policy?.plugins?.fileAccess) {
    console.warn(
      "[deployment-policy] ignoring 'plugins.fileAccess' in web deployment policy; only machine-wide deployment.json is honoured",
    );
    delete policy.plugins.fileAccess;
  }
  return policy;
}

let loading: Promise<DeploymentPolicy | null> | null = null;

/** Loads deployment.json once and installs it before the first render. */
export function loadDeploymentPolicy(): Promise<DeploymentPolicy | null> {
  loading ??= readDeploymentPolicy().then((policy) => {
    setDeploymentPolicy(policy);
    return policy;
  });
  return loading;
}
