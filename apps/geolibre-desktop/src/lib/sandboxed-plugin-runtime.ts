/**
 * Capability-sandboxed external plugin runtime (Pillar 6.1).
 *
 * Moves untrusted marketplace plugins off host-context `blob:` script execution
 * into isolated Web Workers or `<iframe sandbox="allow-scripts">` frames with:
 * - Explicit capability permission enforcement (`PluginPermissionEnforcer`)
 * - SSRF-hardened HTTPS network proxying restricted to manifest `allowedHosts`
 * - Pure-JSON declarative UI messaging bridge (no direct DOM / HTML injection)
 * - Scoped per-plugin key-value storage isolated from host localStorage/credentials
 */

import { isPrivateHostname } from "@geolibre/core";
import type {
  GeoLibreAppAPI,
  GeoLibreExternalPluginManifest,
  GeoLibrePlugin,
  GeoLibrePluginPermissionManifest,
  GeoLibrePluginRuntimeMode,
  GeoLibreSandboxCapability,
} from "@geolibre/plugins";
import type { FeatureCollection } from "geojson";
import type { ExternalPluginBundle } from "./plugin-archive-unpack";

export const DEFAULT_MAX_UI_NODES = 250;
const MAX_STORAGE_KEYS_PER_PLUGIN = 128;
const MAX_STORAGE_VALUE_BYTES = 64 * 1024;

export type DeclarativeUiNode =
  | {
      readonly kind: "stack";
      readonly direction?: "row" | "column";
      readonly gap?: number;
      readonly children: readonly DeclarativeUiNode[];
    }
  | {
      readonly kind: "text";
      readonly text: string;
      readonly tone?: "default" | "muted" | "error" | "success";
    }
  | {
      readonly kind: "badge";
      readonly label: string;
    }
  | {
      readonly kind: "divider";
    }
  | {
      readonly kind: "button";
      readonly id: string;
      readonly label: string;
      readonly variant?: "primary" | "secondary";
      readonly disabled?: boolean;
    }
  | {
      readonly kind: "input";
      readonly id: string;
      readonly label?: string;
      readonly value: string;
      readonly placeholder?: string;
    }
  | {
      readonly kind: "toggle";
      readonly id: string;
      readonly label: string;
      readonly checked: boolean;
    }
  | {
      readonly kind: "select";
      readonly id: string;
      readonly label?: string;
      readonly value: string;
      readonly options: readonly {
        readonly value: string;
        readonly label: string;
      }[];
    };

export interface SandboxRpcRequest {
  readonly kind: "rpc:request";
  readonly id: string;
  readonly method:
    | "map.getView"
    | "map.setView"
    | "layers.list"
    | "layers.addGeoJson"
    | "layers.remove"
    | "ui.render"
    | "network.fetch"
    | "storage.get"
    | "storage.set";
  readonly params?: Record<string, unknown>;
}

export interface SandboxRpcResponse {
  readonly kind: "rpc:response";
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export interface SandboxLifecycleMessage {
  readonly kind: "lifecycle:activate" | "lifecycle:deactivate" | "ui:event";
  readonly pluginId?: string;
  readonly controlId?: string;
  readonly value?: unknown;
}

export type SandboxHostMessage = SandboxRpcResponse | SandboxLifecycleMessage;
export type SandboxGuestMessage =
  | SandboxRpcRequest
  | { readonly kind: "lifecycle:ready" }
  | { readonly kind: "lifecycle:activate-result"; readonly ok: boolean; readonly error?: string }
  | { readonly kind: "lifecycle:deactivate-result"; readonly ok: boolean };

/** Runtime modes that execute inside the capability sandbox. */
export type SandboxedPluginRuntimeMode = Exclude<GeoLibrePluginRuntimeMode, "host">;

const VALID_RPC_METHODS = new Set<SandboxRpcRequest["method"]>([
  "map.getView",
  "map.setView",
  "layers.list",
  "layers.addGeoJson",
  "layers.remove",
  "ui.render",
  "network.fetch",
  "storage.get",
  "storage.set",
]);

/** Strictly validate an untrusted message arriving from a sandboxed guest realm. */
export function isValidSandboxGuestMessage(raw: unknown): raw is SandboxGuestMessage {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const msg = raw as Record<string, unknown>;
  switch (msg.kind) {
    case "lifecycle:ready":
      return true;
    case "lifecycle:activate-result":
      return (
        typeof msg.ok === "boolean" && (msg.error === undefined || typeof msg.error === "string")
      );
    case "lifecycle:deactivate-result":
      return typeof msg.ok === "boolean";
    case "rpc:request":
      return (
        typeof msg.id === "string" &&
        msg.id.length > 0 &&
        msg.id.length <= 128 &&
        typeof msg.method === "string" &&
        VALID_RPC_METHODS.has(msg.method as SandboxRpcRequest["method"]) &&
        (msg.params === undefined ||
          (typeof msg.params === "object" && msg.params !== null && !Array.isArray(msg.params)))
      );
    default:
      return false;
  }
}

/** Minimal bidirectional message transport implemented by Web Workers, iframes, and test harnesses. */
export interface SandboxTransport {
  postMessage(message: SandboxHostMessage): void;
  onMessage(handler: (message: SandboxGuestMessage) => void): void;
  /** Host-only callback invoked when a worker transport fails to spawn before guest code runs. */
  onSpawnError?(handler: (error: string) => void): void;
  onTerminate?(handler: () => void): void;
  terminate(): void;
}

/**
 * Enforces an external plugin's explicit {@link GeoLibrePluginPermissionManifest}
 * on every RPC crossing the sandbox boundary.
 */
function normalizeAllowedHost(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return "";
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.username || parsed.password) return "";
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return "";
    const hostname = parsed.hostname.toLowerCase();
    if (isPrivateHostname(hostname)) return "";
    return parsed.host.toLowerCase();
  } catch {
    return "";
  }
}

export class PluginPermissionEnforcer {
  readonly pluginId: string;
  private readonly capabilities: ReadonlySet<GeoLibreSandboxCapability>;
  private readonly allowedHosts: ReadonlySet<string>;
  readonly maxUiNodes: number;

  constructor(pluginId: string, manifest?: GeoLibrePluginPermissionManifest) {
    this.pluginId = pluginId;
    this.capabilities = new Set(manifest?.capabilities ?? []);
    this.allowedHosts = new Set(
      (manifest?.allowedHosts ?? []).map(normalizeAllowedHost).filter(Boolean),
    );
    this.maxUiNodes = manifest?.maxUiNodes ?? DEFAULT_MAX_UI_NODES;
  }

  has(capability: GeoLibreSandboxCapability): boolean {
    return this.capabilities.has(capability);
  }

  assertCapability(capability: GeoLibreSandboxCapability, action: string): void {
    if (!this.capabilities.has(capability)) {
      throw new Error(
        `Permission denied for plugin "${this.pluginId}": "${action}" requires the "${capability}" capability.`,
      );
    }
  }

  assertNetworkUrlAllowed(rawUrl: string): URL {
    this.assertCapability("network", "network.fetch");
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid URL for plugin "${this.pluginId}": "${rawUrl}"`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error(
        `Permission denied for plugin "${this.pluginId}": only HTTPS URLs are permitted in sandboxed network requests.`,
      );
    }
    if (parsed.username || parsed.password) {
      throw new Error(
        `Permission denied for plugin "${this.pluginId}": embedded credentials are not permitted in sandboxed network requests.`,
      );
    }
    const hostname = parsed.hostname.toLowerCase();
    if (isPrivateHostname(hostname)) {
      throw new Error(
        `Permission denied for plugin "${this.pluginId}": access to private/local host "${hostname}" is blocked.`,
      );
    }
    const isDefaultPort = parsed.port === "" || parsed.port === "443";
    const hostKey = parsed.host.toLowerCase();
    if (this.allowedHosts.size === 0 || !this.allowedHosts.has(hostKey)) {
      if (!isDefaultPort && this.allowedHosts.has(hostname)) {
        throw new Error(
          `Permission denied for plugin "${this.pluginId}": non-default port "${parsed.port}" on host "${hostname}" is not explicitly permitted in manifest permissions.allowedHosts.`,
        );
      }
      throw new Error(
        `Permission denied for plugin "${this.pluginId}": host "${hostname}" is not in manifest permissions.allowedHosts.`,
      );
    }
    return parsed;
  }
}

/**
 * Validate and bound a declarative UI JSON tree emitted by a sandboxed plugin.
 * Ensures no raw HTML, functions, or unbounded node trees cross into the host UI.
 */
function validateControlId(raw: unknown, nodeKind: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${nodeKind} UI node requires a non-empty string id.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > 120) {
    throw new Error(`${nodeKind} UI node id exceeds 120 characters.`);
  }
  return trimmed;
}

export function validateDeclarativeUiTree(
  root: unknown,
  maxNodes = DEFAULT_MAX_UI_NODES,
): DeclarativeUiNode {
  let count = 0;

  const visit = (node: unknown): DeclarativeUiNode => {
    count += 1;
    if (count > maxNodes) {
      throw new Error(`Declarative UI tree exceeds maximum node limit (${maxNodes}).`);
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      throw new Error("Declarative UI node must be a plain object.");
    }
    const rec = node as Record<string, unknown>;
    switch (rec.kind) {
      case "stack": {
        if (!Array.isArray(rec.children)) {
          throw new Error("Stack UI node requires a children array.");
        }
        const direction =
          rec.direction === "row" || rec.direction === "column" ? rec.direction : "column";
        const gap =
          typeof rec.gap === "number" && Number.isFinite(rec.gap) && rec.gap >= 0
            ? Math.min(64, rec.gap)
            : 8;
        return {
          kind: "stack",
          direction,
          gap,
          children: rec.children.map(visit),
        };
      }
      case "text": {
        if (typeof rec.text !== "string") throw new Error("Text UI node requires a string text.");
        const tone =
          rec.tone === "muted" || rec.tone === "error" || rec.tone === "success"
            ? rec.tone
            : "default";
        return { kind: "text", text: rec.text.slice(0, 4000), tone };
      }
      case "badge": {
        if (typeof rec.label !== "string") throw new Error("Badge UI node requires a label.");
        return { kind: "badge", label: rec.label.slice(0, 120) };
      }
      case "divider":
        return { kind: "divider" };
      case "button": {
        if (typeof rec.label !== "string") {
          throw new Error("Button UI node requires string id and label.");
        }
        return {
          kind: "button",
          id: validateControlId(rec.id, "Button"),
          label: rec.label.slice(0, 200),
          variant: rec.variant === "primary" ? "primary" : "secondary",
          disabled: Boolean(rec.disabled),
        };
      }
      case "input": {
        if (typeof rec.value !== "string") {
          throw new Error("Input UI node requires string id and value.");
        }
        return {
          kind: "input",
          id: validateControlId(rec.id, "Input"),
          ...(typeof rec.label === "string" ? { label: rec.label.slice(0, 200) } : {}),
          value: rec.value.slice(0, 4000),
          ...(typeof rec.placeholder === "string"
            ? { placeholder: rec.placeholder.slice(0, 200) }
            : {}),
        };
      }
      case "toggle": {
        if (typeof rec.label !== "string" || typeof rec.checked !== "boolean") {
          throw new Error("Toggle UI node requires string id, label, and boolean checked.");
        }
        return {
          kind: "toggle",
          id: validateControlId(rec.id, "Toggle"),
          label: rec.label.slice(0, 200),
          checked: rec.checked,
        };
      }
      case "select": {
        if (typeof rec.value !== "string" || !Array.isArray(rec.options)) {
          throw new Error("Select UI node requires id, value, and options array.");
        }
        const selectId = validateControlId(rec.id, "Select");
        const options = rec.options.map((opt) => {
          count += 1;
          if (count > maxNodes) {
            throw new Error(`Declarative UI tree exceeds maximum node limit (${maxNodes}).`);
          }
          if (
            !opt ||
            typeof opt !== "object" ||
            typeof (opt as { value?: unknown }).value !== "string" ||
            typeof (opt as { label?: unknown }).label !== "string"
          ) {
            throw new Error("Select option must have string value and label.");
          }
          return {
            value: (opt as { value: string }).value.slice(0, 200),
            label: (opt as { label: string }).label.slice(0, 200),
          };
        });
        return {
          kind: "select",
          id: selectId,
          ...(typeof rec.label === "string" ? { label: rec.label.slice(0, 200) } : {}),
          value: rec.value.slice(0, 200),
          options,
        };
      }
      default:
        throw new Error(`Unsupported declarative UI node kind: "${String(rec.kind)}"`);
    }
  };

  return visit(root);
}

/**
 * Determine whether a plugin manifest should run inside the capability sandbox
 * instead of host-context `blob:` execution.
 *
 * `"worker"` runs off the main thread inside an opaque-origin Web Worker bridged
 * via `MessageChannel`; `"iframe"` runs inside a CSP-hardened opaque-origin
 * `<iframe sandbox="allow-scripts">`. Capability-sandboxed plugins default to
 * `"worker"` so plugin code cannot block the host UI thread. Contradictory
 * `runtime: "host"` manifests that also declare `permissions` are rejected
 * rather than silently dropping capability checks.
 */
export function resolvePluginRuntimeMode(
  manifest: Pick<GeoLibreExternalPluginManifest, "runtime" | "permissions">,
  options?: { requireSandboxForUntrusted?: boolean },
): GeoLibrePluginRuntimeMode {
  if (manifest.runtime === "host" && manifest.permissions) {
    throw new Error(
      'Plugin manifest cannot declare "permissions" while requesting legacy "host" runtime.',
    );
  }
  if (manifest.runtime === "worker" || manifest.runtime === "iframe") {
    return manifest.runtime;
  }
  if (manifest.permissions) return "worker";
  if (options?.requireSandboxForUntrusted) return "worker";
  return manifest.runtime ?? "host";
}

function buildLockdownBlock(): string {
  // Strip ambient network/script-loading/storage globals inside the sandboxed
  // realm so plugin code cannot bypass host-enforced `network.fetch` allowlists.
  return `
const __blockedGlobals = [
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "WebTransport",
  "RTCPeerConnection",
  "EventSource",
  "importScripts",
  "Worker",
  "SharedWorker",
  "indexedDB",
  "caches",
  "BroadcastChannel",
];
for (const __g of __blockedGlobals) {
  try {
    Object.defineProperty(globalThis, __g, { value: undefined, writable: false, configurable: false });
  } catch {
    try { globalThis[__g] = undefined; } catch {}
  }
}
try {
  if (typeof navigator !== "undefined" && navigator && "storage" in navigator) {
    Object.defineProperty(navigator, "storage", { value: undefined, writable: false, configurable: false });
  }
} catch {}`;
}

function buildSandboxBootstrap(entrySource: string, mode: SandboxedPluginRuntimeMode): string {
  const lockdownBlock = buildLockdownBlock();
  const sharedGuestBody = `
const __pending = new Map();
let __seq = 0;
let __uiEventHandler = null;
const __rpc = (method, params) => new Promise((resolve, reject) => {
  const id = "rpc-" + (++__seq);
  __pending.set(id, { resolve, reject });
  __post({ kind: "rpc:request", id, method, params });
});
const __ctx = Object.freeze({
  map: Object.freeze({
    getView: () => __rpc("map.getView"),
    setView: (view) => __rpc("map.setView", { view }),
  }),
  layers: Object.freeze({
    list: () => __rpc("layers.list"),
    addGeoJson: (name, geojson) => __rpc("layers.addGeoJson", { name, geojson }),
    remove: (layerId) => __rpc("layers.remove", { layerId }),
  }),
  ui: Object.freeze({
    render: (tree) => __rpc("ui.render", { tree }),
    onEvent: (handler) => { __uiEventHandler = handler; },
  }),
  network: Object.freeze({
    fetchText: (url) => __rpc("network.fetch", { url }),
  }),
  storage: Object.freeze({
    get: (key) => __rpc("storage.get", { key }),
    set: (key, value) => __rpc("storage.set", { key, value }),
  }),
});
const __handleHostMessage = async (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "rpc:response") {
    const entry = __pending.get(msg.id);
    if (!entry) return;
    __pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || "Sandbox RPC failed"));
    return;
  }
  if (msg.kind === "lifecycle:activate") {
    try {
      const outcome = typeof __pluginModule?.activate === "function"
        ? await __pluginModule.activate(__ctx)
        : true;
      __post({ kind: "lifecycle:activate-result", ok: outcome !== false });
    } catch (err) {
      __post({
        kind: "lifecycle:activate-result",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (msg.kind === "lifecycle:deactivate") {
    try {
      if (typeof __pluginModule?.deactivate === "function") {
        await __pluginModule.deactivate();
      }
      __post({ kind: "lifecycle:deactivate-result", ok: true });
    } catch {
      __post({ kind: "lifecycle:deactivate-result", ok: false });
    }
  } else if (msg.kind === "ui:event" && typeof __uiEventHandler === "function") {
    await __uiEventHandler({ controlId: msg.controlId, value: msg.value });
  }
};
${lockdownBlock}
let __pluginModule = null;
let __loadError = null;
const __bootPlugin = () => {
  try {
    __pluginModule = ((fetch, XMLHttpRequest, WebSocket, EventSource, importScripts) => {
      const exports = {};
      const module = { exports };
      ${entrySource}
      return module.exports.default || module.exports.plugin || module.exports;
    })(undefined, undefined, undefined, undefined, undefined);
  } catch (err) {
    __loadError = err instanceof Error ? err.message : String(err);
  }
  if (__loadError !== null) {
    __post({ kind: "lifecycle:activate-result", ok: false, error: __loadError });
  } else {
    __post({ kind: "lifecycle:ready" });
  }
};`;

  if (mode === "worker") {
    return `"use strict";
let __port = null;
const __post = (msg) => {
  if (__port) __port.postMessage(msg);
  else self.postMessage(msg);
};
${sharedGuestBody}
self.onmessage = (ev) => {
  const msg = ev.data;
  if (!__port && msg && msg.kind === "sandbox:init-port" && ev.ports && ev.ports[0]) {
    __port = ev.ports[0];
    self.onmessage = null;
    __port.onmessage = (portEv) => {
      void __handleHostMessage(portEv.data);
    };
    if (typeof __port.start === "function") __port.start();
    __bootPlugin();
  }
};
`;
  }

  return `"use strict";
const __post = (msg) => { window.parent.postMessage(msg, "*"); };
${sharedGuestBody}
window.onmessage = (ev) => {
  void __handleHostMessage(ev.data);
};
__bootPlugin();
`;
}

/**
 * Build the isolated Web Worker bootstrap source that executes plugin code
 * off the main thread over a transferred `MessageChannel` port without access
 * to host DOM, window, localStorage, Tauri commands, or ambient worker network
 * globals.
 */
export function buildWorkerSandboxBootstrap(entrySource: string): string {
  return buildSandboxBootstrap(entrySource, "worker");
}

/**
 * Build the minimal launcher script executed inside the opaque-origin
 * `<iframe sandbox="allow-scripts">` host whose sole job is creating an
 * opaque-origin Web Worker from the received source and transferring the host
 * `MessageChannel` port directly to it.
 */
export function buildOpaqueWorkerLauncherScript(): string {
  return `"use strict";
let __worker = null;
let __workerUrl = null;
let __spawned = false;
const __cleanup = () => {
  if (__worker) {
    try { __worker.terminate(); } catch {}
    __worker = null;
  }
  if (__workerUrl) {
    try { URL.revokeObjectURL(__workerUrl); } catch {}
    __workerUrl = null;
  }
};
window.addEventListener("message", (ev) => {
  if (ev.source !== window.parent) return;
  const msg = ev.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.kind === "sandbox:terminate-worker") {
    __cleanup();
    return;
  }
  if (msg.kind === "sandbox:spawn-worker" && !__spawned) {
    __spawned = true;
    const port = ev.ports && ev.ports[0];
    if (!port || typeof msg.workerSource !== "string") {
      window.parent.postMessage({ kind: "sandbox:worker-error", error: "Missing worker port or source." }, "*");
      return;
    }
    try {
      const blob = new Blob([msg.workerSource], { type: "text/javascript" });
      __workerUrl = URL.createObjectURL(blob);
      __worker = new Worker(__workerUrl);
      __worker.onerror = (err) => {
        const message = err && typeof err.message === "string" && err.message ? err.message : "Sandboxed plugin worker error.";
        __cleanup();
        window.parent.postMessage({ kind: "sandbox:worker-error", error: message }, "*");
      };
      __worker.onmessageerror = () => {
        __cleanup();
        window.parent.postMessage({ kind: "sandbox:worker-error", error: "Sandboxed plugin worker message deserialization error." }, "*");
      };
      __worker.postMessage({ kind: "sandbox:init-port" }, [port]);
    } catch (err) {
      __cleanup();
      window.parent.postMessage({
        kind: "sandbox:worker-error",
        error: err instanceof Error ? err.message : String(err),
      }, "*");
    }
  }
});
window.parent.postMessage({ kind: "sandbox:worker-host-ready" }, "*");
`;
}

/**
 * Build the CSP-hardened opaque-origin `<iframe sandbox="allow-scripts">`
 * srcdoc that hosts the off-main-thread Web Worker launcher.
 *
 * Because the iframe carries `sandbox="allow-scripts"` without
 * `allow-same-origin`, its origin is opaque (`"null"`), so any `blob:` Web
 * Worker created inside it inherits an opaque origin and cannot access host
 * cookies, localStorage, IndexedDB, or DOM.
 */
export function buildOpaqueWorkerHostSrcdoc(launcherBlobUrl: string): string {
  if (typeof launcherBlobUrl !== "string" || !launcherBlobUrl.startsWith("blob:")) {
    throw new Error("Opaque worker host requires a blob: launcher URL.");
  }
  const escapedUrl = launcherBlobUrl
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';" />
</head>
<body>
  <script src="${escapedUrl}"></script>
</body>
</html>`;
}

export interface OpaqueWorkerTransportOptions {
  /** Override `MessageChannel` constructor (primarily for unit tests). */
  readonly MessageChannelCtor?: typeof MessageChannel;
}

/**
 * Create an off-main-thread sandboxed Web Worker transport isolated in an
 * opaque-origin `<iframe sandbox="allow-scripts">` host and wired directly to
 * the host via a transferred `MessageChannel` (`port1` on host, `port2` inside
 * the off-main-thread worker).
 */
export function createOpaqueWorkerTransport(
  entrySource: string,
  options: OpaqueWorkerTransportOptions = {},
): SandboxTransport {
  if (typeof document === "undefined") {
    throw new Error("Opaque worker sandbox requires a browser DOM environment.");
  }
  const ChannelCtor = options.MessageChannelCtor ?? globalThis.MessageChannel;
  if (typeof ChannelCtor !== "function") {
    throw new Error("Opaque worker sandbox requires MessageChannel support.");
  }

  const workerSource = buildWorkerSandboxBootstrap(entrySource);
  const channel = new ChannelCtor();
  const hostPort = channel.port1;
  const workerPort = channel.port2;

  const launcherBlob = new Blob([buildOpaqueWorkerLauncherScript()], {
    type: "text/javascript",
  });
  const launcherBlobUrl = URL.createObjectURL(launcherBlob);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.style.display = "none";

  let guestHandler: ((message: SandboxGuestMessage) => void) | null = null;
  let spawnErrorListener: ((error: string) => void) | null = null;
  let terminateListener: (() => void) | null = null;
  let portTransferred = false;
  let receivedPortMessage = false;
  let booted = false;
  let terminated = false;

  const terminateInternal = (notifyListener: boolean) => {
    if (terminated) return;
    terminated = true;
    iframe.removeEventListener("load", onLoad);
    window.removeEventListener("message", onHostControlMessage);
    try {
      iframe.contentWindow?.postMessage({ kind: "sandbox:terminate-worker" }, "*");
    } catch {
      // Ignore post-removal errors.
    }
    hostPort.onmessage = null;
    try {
      hostPort.close();
    } catch {
      // Ignore close errors.
    }
    if (!portTransferred) {
      try {
        workerPort.close();
      } catch {
        // Ignore close errors.
      }
    }
    iframe.remove();
    URL.revokeObjectURL(launcherBlobUrl);
    guestHandler = null;
    spawnErrorListener = null;
    const onTerm = terminateListener;
    terminateListener = null;
    if (notifyListener) {
      onTerm?.();
    }
  };

  const onLoad = () => {
    if (!booted) {
      booted = true;
      return;
    }
    terminateInternal(true);
  };

  const onHostControlMessage = (ev: MessageEvent) => {
    if (terminated) return;
    if (!iframe.contentWindow || ev.source !== iframe.contentWindow) return;
    if (ev.origin !== "null") return;
    const msg = ev.data as { kind?: unknown; error?: unknown } | null;
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "sandbox:worker-host-ready" && !portTransferred) {
      portTransferred = true;
      iframe.contentWindow.postMessage({ kind: "sandbox:spawn-worker", workerSource }, "*", [
        workerPort,
      ]);
      return;
    }
    if (msg.kind === "sandbox:worker-error") {
      const errorText =
        typeof msg.error === "string" && msg.error ? msg.error : "Sandboxed plugin worker failed.";
      if (!receivedPortMessage && spawnErrorListener) {
        const onSpawnErr = spawnErrorListener;
        onSpawnErr(errorText);
        terminateInternal(false);
        return;
      }
      const handler = guestHandler;
      if (handler) {
        handler({
          kind: "lifecycle:activate-result",
          ok: false,
          error: errorText,
        });
      }
      terminateInternal(true);
    }
  };

  hostPort.onmessage = (ev: MessageEvent) => {
    if (terminated) return;
    if (isValidSandboxGuestMessage(ev.data)) {
      receivedPortMessage = true;
      guestHandler?.(ev.data);
    }
  };
  if (typeof hostPort.start === "function") {
    hostPort.start();
  }

  window.addEventListener("message", onHostControlMessage);
  iframe.addEventListener("load", onLoad);
  iframe.srcdoc = buildOpaqueWorkerHostSrcdoc(launcherBlobUrl);
  document.body.appendChild(iframe);

  return {
    postMessage(msg) {
      if (terminated) return;
      hostPort.postMessage(msg);
    },
    onMessage(handler) {
      if (terminated) return;
      guestHandler = handler;
    },
    onSpawnError(handler) {
      if (terminated) return;
      spawnErrorListener = handler;
    },
    onTerminate(handler) {
      if (terminated) return;
      terminateListener = handler;
    },
    terminate() {
      terminateInternal(false);
    },
  };
}

/**
 * Build an `<iframe sandbox="allow-scripts">` srcdoc with a strict CSP that
 * blocks direct network access, framing, and host origin access, routing every
 * action exclusively through `window.parent.postMessage(msg, "*")`.
 *
 * When `scriptBlobUrl` is supplied (the browser runtime path), the iframe loads
 * the bootstrap via `<script src="blob:...">` with `script-src blob:` so it
 * complies with parent CSP policies that omit `'unsafe-inline'`.
 */
export function buildIframeSandboxSrcdoc(entrySource: string, scriptBlobUrl?: string): string {
  if (scriptBlobUrl) {
    const escapedUrl = scriptBlobUrl
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';" />
</head>
<body>
  <script src="${escapedUrl}"></script>
</body>
</html>`;
  }
  const safeScript = buildSandboxBootstrap(entrySource, "iframe").replace(
    /<\/script/gi,
    "<\\/script",
  );
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; style-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none';" />
</head>
<body>
  <script>${safeScript}</script>
</body>
</html>`;
}

function createBrowserIframeTransport(entrySource: string): SandboxTransport {
  if (typeof document === "undefined") {
    throw new Error("Iframe sandbox requires a browser DOM environment.");
  }
  const bootstrapBlob = new Blob([buildSandboxBootstrap(entrySource, "iframe")], {
    type: "text/javascript",
  });
  const scriptBlobUrl = URL.createObjectURL(bootstrapBlob);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.style.display = "none";

  let listener: ((ev: MessageEvent) => void) | null = null;
  let terminateListener: (() => void) | null = null;
  let booted = false;
  let terminated = false;

  const terminateInternal = (notifyListener: boolean) => {
    if (terminated) return;
    terminated = true;
    iframe.removeEventListener("load", onLoad);
    if (listener) {
      window.removeEventListener("message", listener);
      listener = null;
    }
    iframe.remove();
    URL.revokeObjectURL(scriptBlobUrl);
    const onTerm = terminateListener;
    terminateListener = null;
    if (notifyListener) {
      onTerm?.();
    }
  };

  const onLoad = () => {
    if (!booted) {
      booted = true;
      return;
    }
    terminateInternal(true);
  };

  iframe.addEventListener("load", onLoad);
  iframe.srcdoc = buildIframeSandboxSrcdoc(entrySource, scriptBlobUrl);
  document.body.appendChild(iframe);

  return {
    postMessage(msg) {
      if (terminated) return;
      iframe.contentWindow?.postMessage(msg, "*");
    },
    onMessage(handler) {
      if (listener) {
        window.removeEventListener("message", listener);
        listener = null;
      }
      if (terminated) return;
      listener = (ev: MessageEvent) => {
        if (terminated) return;
        if (!iframe.contentWindow || ev.source !== iframe.contentWindow) return;
        if (ev.origin !== "null") return;
        if (isValidSandboxGuestMessage(ev.data)) {
          handler(ev.data);
        }
      };
      window.addEventListener("message", listener);
    },
    onTerminate(handler) {
      if (terminated) return;
      terminateListener = handler;
    },
    terminate() {
      terminateInternal(false);
    },
  };
}

export interface SandboxedPluginHostOptions {
  readonly transportFactory?: (
    mode: SandboxedPluginRuntimeMode,
    entrySource: string,
  ) => SandboxTransport;
  readonly fetchImpl?: typeof fetch;
  readonly onUiRender?: (pluginId: string, tree: DeclarativeUiNode) => void;
  /**
   * Invoked when a sandboxed worker/iframe crashes or terminates unexpectedly
   * AFTER activation already succeeded, so `PluginManager` can deactivate it
   * and allow a subsequent activation to restart the worker cleanly.
   */
  readonly onUnexpectedStop?: (pluginId: string, app: GeoLibreAppAPI, error?: string) => void;
  readonly activationTimeoutMs?: number;
  /**
   * When `true` (default for `"worker"` mode), fall back once to opaque
   * `"iframe"` isolation if nested `blob:` worker creation fails before the
   * guest reports `lifecycle:ready`.
   */
  readonly fallbackToIframeOnWorkerError?: boolean;
}

const DEFAULT_ACTIVATION_TIMEOUT_MS = 60_000;

/**
 * Host controller for one capability-sandboxed external plugin instance.
 * Mediates every RPC call through {@link PluginPermissionEnforcer} and holds
 * scoped plugin storage + latest declarative UI snapshot.
 */
const MAX_NETWORK_RESPONSE_BYTES = 2 * 1024 * 1024;
const NETWORK_FETCH_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_NETWORK_FETCHES = 4;
const MAX_GEOJSON_FEATURES_PER_RPC = 50_000;
const MAX_GEOJSON_BYTES_PER_RPC = 10 * 1024 * 1024;
const MAX_STORAGE_KEY_BYTES = 256;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export type SandboxedPluginUiListener = (pluginId: string, tree: DeclarativeUiNode | null) => void;

const activeSandboxedHosts = new Map<string, SandboxedPluginHost>();
const sandboxUiListeners = new Set<SandboxedPluginUiListener>();

/** Look up an active sandboxed plugin host by plugin ID for UI rendering and event dispatch. */
export function getSandboxedPluginHost(pluginId: string): SandboxedPluginHost | undefined {
  return activeSandboxedHosts.get(pluginId);
}

/** List all currently active sandboxed plugin hosts. */
export function listSandboxedPluginHosts(): SandboxedPluginHost[] {
  return [...activeSandboxedHosts.values()];
}

/** Subscribe to declarative UI tree updates emitted by any active sandboxed plugin. */
export function subscribeSandboxedPluginUi(listener: SandboxedPluginUiListener): () => void {
  sandboxUiListeners.add(listener);
  return () => {
    sandboxUiListeners.delete(listener);
  };
}

function notifySandboxedUiListeners(pluginId: string, tree: DeclarativeUiNode | null): void {
  for (const listener of sandboxUiListeners) {
    try {
      listener(pluginId, tree);
    } catch {
      // Isolate failing UI subscribers so cleanup and sibling listeners still run.
    }
  }
}

async function readResponseTextWithCap(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Network response exceeds ${maxBytes} bytes.`);
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (UTF8_ENCODER.encode(text).byteLength > maxBytes) {
      throw new Error(`Network response exceeds ${maxBytes} bytes.`);
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Network response exceeds ${maxBytes} bytes.`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return UTF8_DECODER.decode(merged);
}

export class SandboxedPluginHost {
  readonly manifest: GeoLibreExternalPluginManifest;
  readonly runtimeMode: SandboxedPluginRuntimeMode;
  readonly enforcer: PluginPermissionEnforcer;
  private readonly entrySource: string;
  private readonly options: SandboxedPluginHostOptions;
  private readonly scopedStorage = new Map<string, string>();
  private readonly ownedLayerIds = new Set<string>();
  private transport: SandboxTransport | null = null;
  private latestUiTree: DeclarativeUiNode | null = null;
  private appApi: GeoLibreAppAPI | null = null;
  private abortController: AbortController | null = null;
  private inFlightFetches = 0;
  private activationOutcome: { ok: boolean; error?: string } | null = null;
  private activationWaiters: Array<(ok: boolean) => void> = [];
  private activationTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    bundle: ExternalPluginBundle,
    runtimeMode: SandboxedPluginRuntimeMode = "worker",
    options: SandboxedPluginHostOptions = {},
  ) {
    if (bundle.manifest.entry.endsWith(".mjs")) {
      throw new Error(
        `Sandboxed plugin "${bundle.manifest.id}" must use a classic ".js" entry script (".mjs" ES modules are not supported inside sandbox bootstrap).`,
      );
    }
    this.manifest = bundle.manifest;
    this.entrySource = bundle.entrySource;
    this.runtimeMode = runtimeMode;
    this.options = options;
    this.enforcer = new PluginPermissionEnforcer(bundle.manifest.id, bundle.manifest.permissions);
  }

  getActivationOutcome(): { ok: boolean; error?: string } | null {
    return this.activationOutcome;
  }

  getLatestUiTree(): DeclarativeUiNode | null {
    return this.latestUiTree;
  }

  async handleRpc(request: SandboxRpcRequest): Promise<SandboxRpcResponse> {
    try {
      const result = await this.dispatchRpc(request);
      return { kind: "rpc:response", id: request.id, ok: true, result };
    } catch (error) {
      return {
        kind: "rpc:response",
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async dispatchRpc(request: SandboxRpcRequest): Promise<unknown> {
    const params = request.params ?? {};
    switch (request.method) {
      case "map.getView": {
        this.enforcer.assertCapability("mapRead", "map.getView");
        const map = this.appApi?.getMap?.() ?? null;
        if (!map) return null;
        const center = map.getCenter();
        return {
          center: [center.lng, center.lat],
          zoom: map.getZoom(),
          bearing: map.getBearing(),
          pitch: map.getPitch(),
        };
      }
      case "map.setView": {
        this.enforcer.assertCapability("mapWrite", "map.setView");
        const view = params.view as
          | {
              center?: [number, number];
              zoom?: number;
              bearing?: number;
              pitch?: number;
            }
          | undefined;
        if (!view || typeof view !== "object") {
          throw new Error("map.setView requires a view object.");
        }
        const map = this.appApi?.getMap?.() ?? null;
        if (map) {
          map.jumpTo({
            ...(Array.isArray(view.center) && view.center.length === 2
              ? { center: view.center }
              : {}),
            ...(typeof view.zoom === "number" && Number.isFinite(view.zoom)
              ? { zoom: view.zoom }
              : {}),
            ...(typeof view.bearing === "number" && Number.isFinite(view.bearing)
              ? { bearing: view.bearing }
              : {}),
            ...(typeof view.pitch === "number" && Number.isFinite(view.pitch)
              ? { pitch: view.pitch }
              : {}),
          });
        }
        return { ok: true };
      }
      case "layers.list": {
        this.enforcer.assertCapability("layersRead", "layers.list");
        return (this.appApi?.listLayers?.() ?? []).map((layer) => ({
          id: layer.id,
          name: layer.name,
          type: layer.type,
          visible: layer.visible,
        }));
      }
      case "layers.addGeoJson": {
        this.enforcer.assertCapability("layersWrite", "layers.addGeoJson");
        const name =
          typeof params.name === "string" && params.name.trim()
            ? params.name.trim().slice(0, 200)
            : "Layer";
        const geojson = params.geojson as FeatureCollection | undefined;
        if (!geojson || geojson.type !== "FeatureCollection" || !Array.isArray(geojson.features)) {
          throw new Error("layers.addGeoJson requires a valid GeoJSON FeatureCollection.");
        }
        if (geojson.features.length > MAX_GEOJSON_FEATURES_PER_RPC) {
          throw new Error(
            `layers.addGeoJson exceeds maximum feature limit (${MAX_GEOJSON_FEATURES_PER_RPC}).`,
          );
        }
        const serializedBytes = UTF8_ENCODER.encode(JSON.stringify(geojson)).byteLength;
        if (serializedBytes > MAX_GEOJSON_BYTES_PER_RPC) {
          throw new Error(`layers.addGeoJson payload exceeds ${MAX_GEOJSON_BYTES_PER_RPC} bytes.`);
        }
        const layerId = this.appApi?.addGeoJsonLayer(name, geojson) ?? null;
        if (layerId) this.ownedLayerIds.add(layerId);
        return { layerId };
      }
      case "layers.remove": {
        this.enforcer.assertCapability("layersWrite", "layers.remove");
        const layerId = typeof params.layerId === "string" ? params.layerId : "";
        if (!layerId) throw new Error("layers.remove requires a layerId.");
        if (!this.ownedLayerIds.has(layerId)) {
          throw new Error(
            `Permission denied for plugin "${this.manifest.id}": layers.remove can only remove layers created by this plugin.`,
          );
        }
        if (!this.appApi?.removeLayer) {
          throw new Error(`Host app API does not support removing layer "${layerId}".`);
        }
        this.appApi.removeLayer(layerId);
        this.ownedLayerIds.delete(layerId);
        return { ok: true };
      }
      case "ui.render": {
        this.enforcer.assertCapability("ui", "ui.render");
        const validated = validateDeclarativeUiTree(params.tree, this.enforcer.maxUiNodes);
        this.latestUiTree = validated;
        this.options.onUiRender?.(this.manifest.id, validated);
        notifySandboxedUiListeners(this.manifest.id, validated);
        return { ok: true };
      }
      case "network.fetch": {
        const rawUrl = typeof params.url === "string" ? params.url : "";
        const parsed = this.enforcer.assertNetworkUrlAllowed(rawUrl);
        if (this.inFlightFetches >= MAX_CONCURRENT_NETWORK_FETCHES) {
          throw new Error(
            `network.fetch concurrency limit (${MAX_CONCURRENT_NETWORK_FETCHES}) exceeded.`,
          );
        }
        const fetchFn = this.options.fetchImpl ?? fetch;
        const reqController = new AbortController();
        const hostSignal = this.abortController?.signal;
        const onHostAbort = () => reqController.abort();
        hostSignal?.addEventListener("abort", onHostAbort, { once: true });
        const timeoutId = setTimeout(() => reqController.abort(), NETWORK_FETCH_TIMEOUT_MS);
        this.inFlightFetches += 1;
        try {
          // Use `redirect: "error"` and `credentials: "omit"` so browser fetch
          // rejects cross-host/SSRF redirects and never attaches host cookies.
          const response = await fetchFn(parsed.toString(), {
            method: "GET",
            redirect: "error",
            credentials: "omit",
            signal: reqController.signal,
          });
          if (!response.ok) {
            throw new Error(`HTTP ${response.status} fetching ${parsed.hostname}`);
          }
          return await readResponseTextWithCap(response, MAX_NETWORK_RESPONSE_BYTES);
        } finally {
          this.inFlightFetches = Math.max(0, this.inFlightFetches - 1);
          reqController.abort();
          clearTimeout(timeoutId);
          hostSignal?.removeEventListener("abort", onHostAbort);
        }
      }
      case "storage.get": {
        this.enforcer.assertCapability("storage", "storage.get");
        if (typeof params.key !== "string" || !params.key) {
          throw new Error("storage.get requires a non-empty string key.");
        }
        return this.scopedStorage.get(params.key) ?? null;
      }
      case "storage.set": {
        this.enforcer.assertCapability("storage", "storage.set");
        if (typeof params.key !== "string" || !params.key) {
          throw new Error("storage.set requires a non-empty string key.");
        }
        if (typeof params.value !== "string") {
          throw new Error("storage.set requires a string value.");
        }
        const key = params.key;
        const value = params.value;
        if (UTF8_ENCODER.encode(key).byteLength > MAX_STORAGE_KEY_BYTES) {
          throw new Error(`storage.set key exceeds ${MAX_STORAGE_KEY_BYTES} bytes.`);
        }
        if (UTF8_ENCODER.encode(value).byteLength > MAX_STORAGE_VALUE_BYTES) {
          throw new Error(`storage.set value exceeds ${MAX_STORAGE_VALUE_BYTES} bytes.`);
        }
        if (
          !this.scopedStorage.has(key) &&
          this.scopedStorage.size >= MAX_STORAGE_KEYS_PER_PLUGIN
        ) {
          throw new Error(`storage.set key limit (${MAX_STORAGE_KEYS_PER_PLUGIN}) exceeded.`);
        }
        this.scopedStorage.set(key, value);
        return { ok: true };
      }
      default:
        throw new Error(`Unsupported sandbox RPC method: "${String(request.method)}"`);
    }
  }

  private resolveActivationWaiters(ok: boolean): void {
    if (this.activationTimer !== null) {
      clearTimeout(this.activationTimer);
      this.activationTimer = null;
    }
    if (this.activationWaiters.length === 0) return;
    const waiters = this.activationWaiters;
    this.activationWaiters = [];
    for (const resolve of waiters) {
      resolve(ok);
    }
  }

  start(app: GeoLibreAppAPI): void {
    this.stop();
    this.appApi = app;
    this.abortController = new AbortController();
    this.activationOutcome = null;
    const factory =
      this.options.transportFactory ??
      ((mode: SandboxedPluginRuntimeMode, src: string) =>
        mode === "worker" ? createOpaqueWorkerTransport(src) : createBrowserIframeTransport(src));
    const allowIframeFallback =
      this.runtimeMode === "worker" && this.options.fallbackToIframeOnWorkerError !== false;
    let fellBackToIframe = false;
    let currentTryFallbackToIframe: ((reason?: string) => boolean) | null = null;
    const timeoutMs = this.options.activationTimeoutMs ?? DEFAULT_ACTIVATION_TIMEOUT_MS;

    const scheduleActivationTimer = (): void => {
      if (this.activationTimer !== null) {
        clearTimeout(this.activationTimer);
        this.activationTimer = null;
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
      this.activationTimer = setTimeout(() => {
        if (this.activationOutcome !== null) return;
        const timeoutError = `Sandboxed plugin "${this.manifest.id}" activation timed out after ${timeoutMs}ms.`;
        if (currentTryFallbackToIframe?.(timeoutError)) {
          return;
        }
        this.activationOutcome = {
          ok: false,
          error: timeoutError,
        };
        this.stop();
      }, timeoutMs);
      if (
        this.activationWaiters.length === 0 &&
        typeof this.activationTimer === "object" &&
        this.activationTimer !== null &&
        "unref" in this.activationTimer &&
        typeof this.activationTimer.unref === "function"
      ) {
        this.activationTimer.unref();
      }
    };

    const attachTransport = (mode: SandboxedPluginRuntimeMode): void => {
      const transport = factory(mode, this.entrySource);
      this.transport = transport;
      let guestReady = false;

      const tryFallbackToIframe = (reason?: string): boolean => {
        if (!allowIframeFallback || fellBackToIframe || mode !== "worker" || guestReady) {
          return false;
        }
        fellBackToIframe = true;
        console.warn(
          `[GeoLibre] Sandboxed plugin "${this.manifest.id}" worker failed to start (${reason ?? "unknown error"}); falling back to opaque iframe sandbox.`,
        );
        this.transport = null;
        try {
          transport.terminate();
        } catch {
          // Ignore teardown errors from failed worker launcher.
        }
        try {
          attachTransport("iframe");
          scheduleActivationTimer();
        } catch (fallbackError) {
          const message =
            fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          this.activationOutcome = {
            ok: false,
            error: `Sandboxed plugin "${this.manifest.id}" iframe fallback failed: ${message}`,
          };
          this.stop();
        }
        return true;
      };
      currentTryFallbackToIframe = tryFallbackToIframe;

      transport.onSpawnError?.((errorText) => {
        if (this.transport !== transport) return;
        if (tryFallbackToIframe(errorText)) {
          return;
        }
        this.activationOutcome = {
          ok: false,
          error: errorText,
        };
        this.stop();
      });

      transport.onTerminate?.(() => {
        if (this.transport !== transport) return;
        const wasActive = this.activationOutcome?.ok === true;
        const activeApp = this.appApi;
        const errorText = `Sandboxed plugin "${this.manifest.id}" terminated unexpectedly.`;
        if (!wasActive && tryFallbackToIframe(errorText)) {
          return;
        }
        if (this.activationOutcome === null) {
          this.activationOutcome = {
            ok: false,
            error: errorText,
          };
        }
        this.stop();
        if (wasActive && activeApp) {
          this.options.onUnexpectedStop?.(this.manifest.id, activeApp, errorText);
        }
      });
      transport.onMessage((msg) => {
        if (this.transport !== transport) return;
        if (!isValidSandboxGuestMessage(msg)) return;
        if (msg.kind === "lifecycle:ready") {
          guestReady = true;
          transport.postMessage({
            kind: "lifecycle:activate",
            pluginId: this.manifest.id,
          });
          return;
        }
        if (msg.kind === "lifecycle:activate-result") {
          // Guest-originated activation failures never trigger iframe fallback;
          // only host-detected worker spawn/timeout failures can fall back.
          if (this.activationTimer !== null) {
            clearTimeout(this.activationTimer);
            this.activationTimer = null;
          }
          const wasActive = this.activationOutcome?.ok === true;
          const activeApp = this.appApi;
          this.activationOutcome = {
            ok: msg.ok,
            ...(msg.error ? { error: msg.error } : {}),
          };
          if (!msg.ok) {
            this.stop();
            if (wasActive && activeApp) {
              this.options.onUnexpectedStop?.(this.manifest.id, activeApp, msg.error);
            }
          }
          this.resolveActivationWaiters(msg.ok);
          return;
        }
        if (msg.kind === "rpc:request") {
          void this.handleRpc(msg).then((response) => {
            if (this.transport === transport) {
              transport.postMessage(response);
            }
          });
        }
      });
    };

    activeSandboxedHosts.set(this.manifest.id, this);
    scheduleActivationTimer();
    attachTransport(this.runtimeMode);
  }

  /** Wait for the guest sandbox to report its `activate()` outcome. */
  waitForActivation(): Promise<boolean> {
    if (this.activationOutcome !== null) {
      return Promise.resolve(this.activationOutcome.ok);
    }
    if (
      typeof this.activationTimer === "object" &&
      this.activationTimer !== null &&
      "ref" in this.activationTimer &&
      typeof this.activationTimer.ref === "function"
    ) {
      this.activationTimer.ref();
    }
    return new Promise((resolve) => {
      this.activationWaiters.push(resolve);
    });
  }

  dispatchUiEvent(controlId: string, value?: unknown): void {
    this.transport?.postMessage({ kind: "ui:event", controlId, value });
  }

  stop(): void {
    if (this.activationTimer !== null) {
      clearTimeout(this.activationTimer);
      this.activationTimer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.transport) {
      const activeTransport = this.transport;
      this.transport = null;
      try {
        activeTransport.postMessage({
          kind: "lifecycle:deactivate",
          pluginId: this.manifest.id,
        });
      } catch {
        // Ignore post-termination errors.
      }
      activeTransport.terminate();
    }
    this.resolveActivationWaiters(false);
    this.latestUiTree = null;
    this.ownedLayerIds.clear();
    this.appApi = null;
    if (activeSandboxedHosts.get(this.manifest.id) === this) {
      activeSandboxedHosts.delete(this.manifest.id);
      notifySandboxedUiListeners(this.manifest.id, null);
    }
  }
}

/**
 * Wrap an external plugin bundle as a standard {@link GeoLibrePlugin} backed by
 * a capability-sandboxed {@link SandboxedPluginHost} (opaque-origin Web Worker
 * or sandboxed iframe).
 */
export function createSandboxedExternalPlugin(
  bundle: ExternalPluginBundle,
  runtimeMode: SandboxedPluginRuntimeMode = "worker",
  options: SandboxedPluginHostOptions = {},
): { plugin: GeoLibrePlugin; host: SandboxedPluginHost } {
  const host = new SandboxedPluginHost(bundle, runtimeMode, options);
  const plugin: GeoLibrePlugin = {
    id: bundle.manifest.id,
    name: bundle.manifest.name,
    version: bundle.manifest.version,
    pluginApiVersion: bundle.manifest.pluginApiVersion,
    engines: bundle.manifest.engines,
    assistant: bundle.manifest.assistant,
    async activate(app: GeoLibreAppAPI): Promise<boolean> {
      host.start(app);
      const ok = await host.waitForActivation();
      if (!ok) {
        const outcome = host.getActivationOutcome();
        if (outcome === null) {
          // Stopped/deactivated before the guest reported an activation outcome:
          // treat as a clean cancellation rather than an activation error.
          return false;
        }
        throw new Error(
          outcome.error ?? `Sandboxed plugin "${bundle.manifest.id}" failed to activate.`,
        );
      }
      return true;
    },
    deactivate() {
      host.stop();
    },
  };
  return { plugin, host };
}
