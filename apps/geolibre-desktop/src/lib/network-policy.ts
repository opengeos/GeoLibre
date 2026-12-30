/**
 * Network egress policy: strict offline and institutional modes.
 *
 * One policy decides whether the app may talk to anything that is not the
 * page itself, the loopback sidecar or a local custom protocol. It comes
 * from `deployment.json` (`network.mode`, which an operator sets and the user
 * cannot override) or, when the deployment leaves it open, from the user's
 * Settings ▸ Network toggle. Three modes:
 *
 * - `online`: anything, as upstream GeoLibre behaves;
 * - `institutional`: the public internet only. Hosts on the user's own
 *   network (private, link-local, carrier-grade NAT and cloud-metadata
 *   ranges, `*.local`/`*.internal` names, single-label names) are refused
 *   unless the deployment lists their origin in `allowedOrigins`, so a URL
 *   taken from a project, a plugin or the assistant cannot pivot into the
 *   LAN (SSRF). Loopback stays open for the sidecar and Tauri's protocols;
 * - `strict-offline`: nothing but the page, loopback and `allowedOrigins`.
 *
 * It is enforced, not merely displayed:
 *
 * - webview: `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and
 *   `navigator.sendBeacon` are wrapped here (MapLibre, deck.gl, loaders.gl
 *   and Cesium all go through `fetch`/XHR);
 * - desktop native HTTP: every `invoke` that opens a socket from Rust is
 *   guarded in its JS wrapper with {@link assertNetworkAllowed};
 * - service worker: `public/sw-network-policy.js` receives the policy and
 *   answers blocked cross-origin requests (images, workers, CSS) with 503;
 * - sidecar: launched with `GEOLIBRE_NETWORK_MODE`, see
 *   `backend/geolibre_server/geolibre_server/app/network_policy.py`;
 * - plugins: host-runtime plugins use the wrapped globals and the guarded
 *   `nativeFetch`.
 *
 * Every refusal is recorded (host, kind, time) for Settings ▸ Network and
 * the diagnostics, so "why is this blank" has an answer.
 */

import { isPrivateHostname } from "@geolibre/core";

export type NetworkMode = "online" | "strict-offline" | "institutional";

export interface NetworkPolicySection {
  mode?: NetworkMode;
  /**
   * Extra origins (`https://host[:port]`) still reachable in strict mode, and
   * local-network origins still reachable in institutional mode.
   */
  allowedOrigins?: string[];
  /** Hosts the processing sidecar may read remote datasets from. */
  remoteDatasetHosts?: string[];
  /** Database servers the sidecar may connect to; absent keeps the build default. */
  databaseHosts?: string[];
}

export interface NetworkPolicy {
  mode: NetworkMode;
  allowedOrigins: readonly string[];
  /** Where the mode came from: the deployment wins over the user setting. */
  source: "deployment" | "settings" | "default";
  /**
   * Hosts (`host[:port]`, `*.suffix` or `*`) the sidecar may read remote
   * datasets (`/vsicurl/`, `s3://` …) from; handed to it at launch as
   * `GEOLIBRE_REMOTE_DATASET_HOSTS`. Empty means no remote dataset at all.
   */
  remoteDatasetHosts?: readonly string[];
  /**
   * Database servers (`host[:port]`, `[ipv6]:port` or `*`) the sidecar may
   * open editable PostGIS / SQL Server connections to; handed to it at launch
   * as `GEOLIBRE_POSTGIS_HOSTS` and `GEOLIBRE_MSSQL_HOSTS`. `undefined` means
   * the deployment did not say (the desktop keeps its default), an empty list
   * disables database connections.
   */
  databaseHosts?: readonly string[];
}

export type BlockedRequestKind =
  | "fetch"
  | "xhr"
  | "websocket"
  | "eventsource"
  | "beacon"
  | "native"
  | "plugin";

export interface BlockedRequest {
  url: string;
  host: string;
  kind: BlockedRequestKind;
  at: number;
}

export const DEFAULT_NETWORK_POLICY: NetworkPolicy = {
  mode: "online",
  allowedOrigins: [],
  source: "default",
  remoteDatasetHosts: [],
};

export const NETWORK_MODES: readonly NetworkMode[] = ["online", "strict-offline", "institutional"];

export function isNetworkMode(value: unknown): value is NetworkMode {
  return typeof value === "string" && (NETWORK_MODES as readonly string[]).includes(value);
}

/** Schemes that never leave the machine: local protocols and in-page data. */
const LOCAL_SCHEMES: ReadonlySet<string> = new Set([
  "blob:",
  "data:",
  "about:",
  "javascript:",
  "tauri:",
  "ipc:",
  "asset:",
  "mbtiles:",
  "local-pmtiles:",
  "local-cog:",
  "local-lidar:",
  "local-vector:",
  "local-media:",
  "file:",
]);

/**
 * Schemes whose handler opens a socket from the desktop process or from a
 * worker: the app's signed S3 protocol and the cloud object stores DuckDB and
 * the Iceberg loader read through httpfs. They are judged like a remote URL
 * whose host is unknown here: refused in strict offline mode, left to the
 * native layer's own checks otherwise.
 */
const NETWORK_SCHEMES: ReadonlySet<string> = new Set([
  "geolibre-s3:",
  "s3:",
  "s3a:",
  "gs:",
  "gcs:",
  "az:",
  "azure:",
  "abfss:",
  "r2:",
  "hf:",
]);

/** The `http://<scheme>.localhost` form (Windows, Android) of a network protocol above. */
const NETWORK_PSEUDO_LOCAL_HOSTS: ReadonlySet<string> = new Set(["geolibre-s3.localhost"]);

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** The IPv4 loopback block beyond 127.0.0.1 (`127.x.y.z`). */
const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  // Tauri serves its custom protocols as http://<scheme>.localhost on Windows
  // and Android (macOS, Linux and iOS use <scheme>://localhost), so every
  // `*.localhost` name is the local machine by definition (RFC 6761 reserves
  // the TLD for loopback).
  return LOOPBACK_HOSTS.has(host) || LOOPBACK_V4.test(host) || host.endsWith(".localhost");
}

/**
 * Whether a request may go out under `policy`. Relative URLs resolve against
 * `base` (the page), so same-origin asset and API paths are always allowed.
 * In institutional mode a host is judged by its name only (the webview cannot
 * resolve DNS): a public name that points at a private address is caught by
 * the sidecar's resolver check and, for link-local/metadata ranges, by the
 * desktop's Rust guard.
 */
export function isRequestAllowed(
  url: string | URL,
  policy: NetworkPolicy,
  base: string = typeof location === "undefined" ? "http://localhost/" : location.href,
): boolean {
  if (policy.mode === "online") return true;
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url, base);
  } catch {
    // An unparseable URL cannot open a socket either; let the caller fail on it.
    return true;
  }
  if (LOCAL_SCHEMES.has(parsed.protocol)) return true;
  if (
    NETWORK_SCHEMES.has(parsed.protocol) ||
    NETWORK_PSEUDO_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return policy.mode !== "strict-offline";
  }
  if (
    parsed.protocol === "http:" ||
    parsed.protocol === "https:" ||
    parsed.protocol === "ws:" ||
    parsed.protocol === "wss:"
  ) {
    if (isLoopbackHost(parsed.hostname)) return true;
    let pageOrigin: string | null = null;
    try {
      pageOrigin = new URL(base).origin;
    } catch {
      pageOrigin = null;
    }
    if (pageOrigin && pageOrigin !== "null" && parsed.origin === pageOrigin) return true;
    if (policy.allowedOrigins.some((origin) => sameOrigin(origin, parsed))) return true;
    if (policy.mode === "strict-offline") return false;
    return !isPrivateHostname(parsed.hostname);
  }
  // Unknown schemes (e.g. a plugin's own protocol) are left to the handler.
  return true;
}

function sameOrigin(allowed: string, url: URL): boolean {
  try {
    const origin = new URL(allowed).origin;
    if (origin === url.origin) return true;
    // `wss://host` and `https://host` share a socket policy.
    const alt = url.protocol === "wss:" ? "https:" : url.protocol === "ws:" ? "http:" : null;
    return alt !== null && origin === `${alt}//${url.host}`;
  } catch {
    return false;
  }
}

/** Thrown (or rejected with) when the network policy refuses a request. */
export class NetworkBlockedError extends Error {
  readonly url: string;
  /** Which policy refused it: `strict-offline` or `institutional`. */
  readonly code: "strict-offline" | "institutional";

  constructor(url: string, kind: BlockedRequestKind, mode: NetworkMode = "strict-offline") {
    const code = mode === "institutional" ? "institutional" : "strict-offline";
    super(
      `Blocked by ${code === "institutional" ? "institutional network policy" : "strict offline mode"} (${kind}): ${redactForLog(url)}`,
    );
    this.name = "NetworkBlockedError";
    this.url = url;
    this.code = code;
  }
}

export function isNetworkBlockedError(error: unknown): error is NetworkBlockedError {
  if (error instanceof NetworkBlockedError) return true;
  const code = (error as { code?: unknown })?.code;
  return code === "strict-offline" || code === "institutional";
}

function redactForLog(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url;
  }
}

// --- policy store -------------------------------------------------------------

let currentPolicy: NetworkPolicy = DEFAULT_NETWORK_POLICY;
let pendingPolicy: Promise<unknown> | null = null;
const policyListeners = new Set<() => void>();
const blocked: BlockedRequest[] = [];
const BLOCKED_LOG_LIMIT = 200;
const blockedListeners = new Set<() => void>();

export function getNetworkPolicy(): NetworkPolicy {
  return currentPolicy;
}

/**
 * The arguments of the desktop's `set_network_policy` command: the resolved
 * mode and the origins still reachable, so the Rust side (PostGIS, GNSS TCP,
 * downloads, the updater, the signed S3 protocol) judges its own sockets by
 * the same policy.
 */
export function nativeNetworkPolicyPayload(policy: NetworkPolicy): {
  mode: NetworkMode;
  allowedOrigins: string[];
} {
  return { mode: policy.mode, allowedOrigins: [...policy.allowedOrigins] };
}

export function isStrictOffline(): boolean {
  return currentPolicy.mode === "strict-offline";
}

export function isInstitutional(): boolean {
  return currentPolicy.mode === "institutional";
}

export function subscribeNetworkPolicy(listener: () => void): () => void {
  policyListeners.add(listener);
  return () => {
    policyListeners.delete(listener);
  };
}

/** Replace the active policy; listeners (UI, service worker bridge) are told when it changed. */
export function setNetworkPolicy(next: NetworkPolicy): void {
  if (
    next.mode === currentPolicy.mode &&
    next.source === currentPolicy.source &&
    sameList(next.allowedOrigins, currentPolicy.allowedOrigins) &&
    sameList(next.remoteDatasetHosts ?? [], currentPolicy.remoteDatasetHosts ?? []) &&
    sameOptionalList(next.databaseHosts, currentPolicy.databaseHosts)
  ) {
    return;
  }
  currentPolicy = {
    ...next,
    allowedOrigins: [...next.allowedOrigins],
    remoteDatasetHosts: [...(next.remoteDatasetHosts ?? [])],
    ...(next.databaseHosts ? { databaseHosts: [...next.databaseHosts] } : {}),
  };
  for (const listener of policyListeners) {
    try {
      listener();
    } catch (error) {
      console.error("A network policy listener failed:", error);
    }
  }
}

/**
 * While the deployment policy is still loading, cross-origin `fetch` calls
 * wait for it instead of racing ahead with the pre-deployment policy. The
 * promise's value is ignored; a rejection ends the wait.
 */
export function setNetworkPolicyPending(promise: Promise<unknown> | null): void {
  pendingPolicy = promise
    ? promise.then(
        () => undefined,
        () => undefined,
      )
    : null;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Combine the sources: a deployment `network.mode` is authoritative; without
 * one, the user's Settings toggle decides; the allowlists only ever come from
 * the deployment.
 */
export function resolveNetworkPolicy(inputs: {
  deployment?: NetworkPolicySection | null;
  settingsStrictOffline?: boolean;
}): NetworkPolicy {
  const allowedOrigins = normalizeOrigins(inputs.deployment?.allowedOrigins);
  const remoteDatasetHosts = normalizeHosts(inputs.deployment?.remoteDatasetHosts);
  // Unlike the dataset list, "not set" and "empty" differ here: absent keeps
  // the build default, an empty list disables database connections.
  const databaseHosts = inputs.deployment?.databaseHosts
    ? { databaseHosts: normalizeHosts(inputs.deployment.databaseHosts) }
    : {};
  if (inputs.deployment?.mode) {
    return {
      mode: inputs.deployment.mode,
      allowedOrigins,
      source: "deployment",
      remoteDatasetHosts,
      ...databaseHosts,
    };
  }
  if (inputs.settingsStrictOffline) {
    return {
      mode: "strict-offline",
      allowedOrigins,
      source: "settings",
      remoteDatasetHosts,
      ...databaseHosts,
    };
  }
  return {
    mode: "online",
    allowedOrigins,
    source: "default",
    remoteDatasetHosts,
    ...databaseHosts,
  };
}

function sameOptionalList(a: readonly string[] | undefined, b: readonly string[] | undefined) {
  if (a === undefined || b === undefined) return a === b;
  return sameList(a, b);
}

/** Lower-cased, trimmed, deduplicated host entries; blanks dropped. */
export function normalizeHosts(values: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const value of values ?? []) {
    const host = value.trim().toLowerCase();
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** Keep well-formed `scheme://host[:port]` origins only, deduplicated. */
export function normalizeOrigins(values: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const value of values ?? []) {
    try {
      const origin = new URL(value).origin;
      if (origin !== "null" && !out.includes(origin)) out.push(origin);
    } catch {
      // skip
    }
  }
  return out;
}

export function getBlockedRequests(): readonly BlockedRequest[] {
  return blocked;
}

export function subscribeBlockedRequests(listener: () => void): () => void {
  blockedListeners.add(listener);
  return () => {
    blockedListeners.delete(listener);
  };
}

export function clearBlockedRequests(): void {
  if (blocked.length === 0) return;
  blocked.length = 0;
  for (const listener of blockedListeners) listener();
}

export function recordBlockedRequest(url: string, kind: BlockedRequestKind): BlockedRequest {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    host = url.slice(0, 80);
  }
  const record: BlockedRequest = { url: redactForLog(url), host, kind, at: Date.now() };
  blocked.push(record);
  if (blocked.length > BLOCKED_LOG_LIMIT) blocked.splice(0, blocked.length - BLOCKED_LOG_LIMIT);
  for (const listener of blockedListeners) listener();
  return record;
}

/**
 * Guard for every code path that opens a socket outside the webview's own
 * `fetch` (Tauri HTTP commands, plugin native fetch). Throws
 * {@link NetworkBlockedError} and records the refusal.
 */
export function assertNetworkAllowed(url: string | URL, kind: BlockedRequestKind = "native"): void {
  if (isRequestAllowed(url, currentPolicy)) return;
  const href = url instanceof URL ? url.href : url;
  recordBlockedRequest(href, kind);
  throw new NetworkBlockedError(href, kind, currentPolicy.mode);
}

/** Wrap a fetch-like native transport so it consults the policy first. */
export function guardNativeFetch<F extends (input: never, init?: never) => Promise<unknown>>(
  fetchImpl: F,
  kind: BlockedRequestKind = "native",
): F {
  return ((input: RequestInfo | URL, init?: unknown) => {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    try {
      assertNetworkAllowed(href, kind);
    } catch (error) {
      return Promise.reject(error);
    }
    return (fetchImpl as unknown as (i: RequestInfo | URL, n?: unknown) => Promise<unknown>)(
      input,
      init,
    );
  }) as unknown as F;
}

// --- webview interceptors -----------------------------------------------------

interface InterceptableWindow {
  fetch: typeof globalThis.fetch;
  XMLHttpRequest?: typeof XMLHttpRequest;
  WebSocket?: typeof WebSocket;
  EventSource?: typeof EventSource;
  navigator?: { sendBeacon?: Navigator["sendBeacon"] };
  location?: { href: string };
}

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/**
 * Wrap the page's network globals. Each wrapper reads the *current* policy per
 * call, so flipping the mode later needs no reinstall. Returns the uninstaller.
 */
export function installNetworkPolicyInterceptors(win: InterceptableWindow): () => void {
  const originalFetch = win.fetch;
  const base = () => win.location?.href ?? "http://localhost/";

  const guardedFetch: typeof globalThis.fetch = (input, init) => {
    const href = requestUrl(input);
    const decide = (): Promise<Response> => {
      if (isRequestAllowed(href, currentPolicy, base()))
        return originalFetch.call(win, input, init);
      recordBlockedRequest(href, "fetch");
      return Promise.reject(new NetworkBlockedError(href, "fetch", currentPolicy.mode));
    };
    // A cross-origin request issued before deployment.json has answered waits
    // for it rather than slipping out under the provisional policy.
    if (
      pendingPolicy &&
      !isRequestAllowed(href, { ...currentPolicy, mode: "strict-offline" }, base())
    ) {
      return pendingPolicy.then(decide);
    }
    return decide();
  };
  win.fetch = guardedFetch;

  const restorers: Array<() => void> = [
    () => {
      win.fetch = originalFetch;
    },
  ];

  const Xhr = win.XMLHttpRequest;
  if (Xhr) {
    const originalOpen = Xhr.prototype.open;
    Xhr.prototype.open = function open(this: XMLHttpRequest, ...args: unknown[]) {
      const href = String(args[1] ?? "");
      if (!isRequestAllowed(href, currentPolicy, base())) {
        recordBlockedRequest(href, "xhr");
        throw new NetworkBlockedError(href, "xhr", currentPolicy.mode);
      }
      return (originalOpen as unknown as (...a: unknown[]) => void).apply(this, args);
    } as typeof Xhr.prototype.open;
    restorers.push(() => {
      Xhr.prototype.open = originalOpen;
    });
  }

  const Ws = win.WebSocket;
  if (Ws) {
    const Guarded = function WebSocket(
      this: unknown,
      url: string | URL,
      protocols?: string | string[],
    ) {
      const href = url instanceof URL ? url.href : String(url);
      if (!isRequestAllowed(href, currentPolicy, base())) {
        recordBlockedRequest(href, "websocket");
        throw new NetworkBlockedError(href, "websocket", currentPolicy.mode);
      }
      return protocols === undefined ? new Ws(url) : new Ws(url, protocols);
    } as unknown as typeof WebSocket;
    Guarded.prototype = Ws.prototype;
    for (const key of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"] as const) {
      Object.defineProperty(Guarded, key, { value: Ws[key], enumerable: true });
    }
    win.WebSocket = Guarded;
    restorers.push(() => {
      win.WebSocket = Ws;
    });
  }

  const Es = win.EventSource;
  if (Es) {
    const Guarded = function EventSource(this: unknown, url: string | URL, init?: EventSourceInit) {
      const href = url instanceof URL ? url.href : String(url);
      if (!isRequestAllowed(href, currentPolicy, base())) {
        recordBlockedRequest(href, "eventsource");
        throw new NetworkBlockedError(href, "eventsource", currentPolicy.mode);
      }
      return new Es(url, init);
    } as unknown as typeof EventSource;
    Guarded.prototype = Es.prototype;
    win.EventSource = Guarded;
    restorers.push(() => {
      win.EventSource = Es;
    });
  }

  const nav = win.navigator;
  const originalBeacon = nav?.sendBeacon;
  if (nav && originalBeacon) {
    nav.sendBeacon = function sendBeacon(url: string | URL, data?: BodyInit | null) {
      const href = url instanceof URL ? url.href : String(url);
      if (!isRequestAllowed(href, currentPolicy, base())) {
        recordBlockedRequest(href, "beacon");
        return false;
      }
      return originalBeacon.call(nav, url, data);
    } as Navigator["sendBeacon"];
    restorers.push(() => {
      nav.sendBeacon = originalBeacon;
    });
  }

  return () => {
    for (const restore of restorers.reverse()) restore();
  };
}

// --- runtime CSP ---------------------------------------------------------------

/** Directives a runtime `<meta>` CSP may carry that control element-initiated loads. */
const CSP_FETCH_DIRECTIVES = [
  "connect-src",
  "img-src",
  "media-src",
  "font-src",
  "frame-src",
  "worker-src",
  "child-src",
] as const;

/** Local schemes a CSP source list can name (in-page and pseudo schemes excluded). */
const CSP_LOCAL_SCHEMES = [...LOCAL_SCHEMES].filter(
  (scheme) => !["blob:", "data:", "about:", "javascript:", "file:"].includes(scheme),
);

/**
 * Content for a `<meta http-equiv="Content-Security-Policy">` that confines
 * element loads to the page, loopback, local schemes and the allowlist. Only
 * fetch directives are set, so the build's own `script-src`/`style-src` stay
 * as they are (an unset directive here falls back to nothing, not to a
 * default-src, because none is given).
 */
export function strictOfflineCspContent(policy: NetworkPolicy): string {
  const sources = [
    "'self'",
    "blob:",
    "data:",
    "http://localhost:*",
    "https://localhost:*",
    "ws://localhost:*",
    "wss://localhost:*",
    "http://127.0.0.1:*",
    "https://127.0.0.1:*",
    "ws://127.0.0.1:*",
    "wss://127.0.0.1:*",
    "http://[::1]:*",
    "https://[::1]:*",
    "ws://[::1]:*",
    "wss://[::1]:*",
    "http://*.localhost",
    "https://*.localhost",
    // The app's own protocols (MBTiles, local PMTiles/COG/LiDAR/vector/media,
    // Tauri's asset and IPC schemes): on macOS, Linux and iOS they are served
    // as <scheme>://localhost, which a meta CSP without the scheme would refuse
    // even though the build CSP allows it. Same set as the request matcher's.
    ...CSP_LOCAL_SCHEMES,
    ...policy.allowedOrigins,
  ];
  const list = sources.join(" ");
  return CSP_FETCH_DIRECTIVES.map((directive) => `${directive} ${list}`).join("; ");
}

// --- service worker bridge ----------------------------------------------------

export const SW_NETWORK_POLICY_MESSAGE = "geolibre:network-policy";

export interface ServiceWorkerPolicyMessage {
  type: typeof SW_NETWORK_POLICY_MESSAGE;
  mode: NetworkMode;
  allowedOrigins: string[];
}

export function serviceWorkerPolicyMessage(
  policy: NetworkPolicy = currentPolicy,
): ServiceWorkerPolicyMessage {
  return {
    type: SW_NETWORK_POLICY_MESSAGE,
    mode: policy.mode,
    allowedOrigins: [...policy.allowedOrigins],
  };
}

/**
 * Keep the registered service worker in step with the policy: on every change
 * and whenever a new worker takes control. Returns the uninstaller.
 */
export function bridgeNetworkPolicyToServiceWorker(
  container:
    | Pick<ServiceWorkerContainer, "controller" | "addEventListener" | "removeEventListener">
    | undefined,
): () => void {
  if (!container) return () => undefined;
  const send = () => {
    try {
      container.controller?.postMessage(serviceWorkerPolicyMessage());
    } catch {
      // A worker mid-update can reject the message; the next change resends.
    }
  };
  send();
  const unsubscribe = subscribeNetworkPolicy(send);
  container.addEventListener("controllerchange", send);
  return () => {
    unsubscribe();
    container.removeEventListener("controllerchange", send);
  };
}

/** Test hook: reset the store to defaults. */
export function resetNetworkPolicyForTests(): void {
  currentPolicy = DEFAULT_NETWORK_POLICY;
  pendingPolicy = null;
  blocked.length = 0;
}
