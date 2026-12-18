import { useSyncExternalStore } from "react";
import { classifyFetchFailure } from "./fetch-error";
import { isTauri } from "./is-tauri";

/**
 * Where a record came from. `"app"` is a handled failure the app reported to
 * the user (an error notification, see `notify.ts`); the others are captured
 * automatically from the console, the map engine, fetch, and global handlers.
 */
export type DiagnosticCategory = "app" | "console" | "map" | "network" | "runtime";
export type DiagnosticLevel = "error" | "info" | "warning";

export interface DiagnosticRecord {
  id: string;
  timestamp: string;
  category: DiagnosticCategory;
  level: DiagnosticLevel;
  message: string;
  detail?: string;
  durationMs?: number;
  method?: string;
  source?: string;
  status?: number;
  url?: string;
}

export interface DiagnosticInput extends Omit<DiagnosticRecord, "id" | "timestamp"> {
  timestamp?: string;
}

export interface DiagnosticsSnapshot {
  records: DiagnosticRecord[];
  totalCount: number;
  errorCount: number;
  warningCount: number;
  networkCount: number;
  captureNetworkInfo: boolean;
}

const MAX_DIAGNOSTIC_RECORDS = 500;
const MAX_FIELD_LENGTH = 3000;
const CAPTURE_NETWORK_INFO_STORAGE_KEY = "geolibre.diagnostics.captureNetworkInfo";

// On some WebView2 (Windows) and WKWebView (macOS) builds the first requests to
// Tauri's custom IPC/asset protocols can momentarily fail while those schemes
// are still being registered, surfacing as a `TypeError: Failed to fetch` (or
// `Load failed` on WebKit). Tauri's IPC layer logs the warning below once and
// transparently retries every call over its postMessage interface, and MapLibre
// recovers and renders the map, so these are benign startup transients. They are
// still recorded as diagnostics, but kept out of the developer console where
// they read as fatal errors (see GitHub issue #332). Scoped to the desktop
// runtime and a short post-launch window so genuine later fetch failures are
// untouched.
//
// Tradeoff: the match is on the generic message text, not the failing origin.
// MapLibre's rejection is a plain `Failed to fetch` with no `ipc.localhost` in
// the message, so narrowing to that origin would miss the very rejection this
// targets. The cost is that a genuine plugin/network fetch that rejects within
// the startup window is also downgraded from error to warning — acceptable
// because the window is short and the event is still recorded in diagnostics.
const STARTUP_FETCH_GRACE_MS = 15_000;
const FETCH_FAILURE_MESSAGES = ["Failed to fetch", "Load failed"];
// Logged verbatim by Tauri's runtime-injected ipc-protocol.js (tauri 2.x) the
// first time the custom-protocol IPC falls back to postMessage.
const TAURI_IPC_FALLBACK_WARNING =
  "IPC custom protocol failed, Tauri will now use the postMessage interface instead";

// MapLibre warns this every time a camera animation eases around a point (the
// inertia of a rotate/tilt gesture, double-click zoom, etc.) while the globe
// projection is active — globe simply ignores the around-point and the camera
// still moves correctly. It is harmless but fires on routine interaction, so it
// is kept out of the diagnostics panel (still echoed to the console for devs).
//
// three.js warns this once when more than one copy of its module ends up in the
// page. The app and its three-based plugins share one copy (the root
// `overrides` pins it), but mapillary-js ships a prebuilt bundle with its own
// three 0.134, so opening the Mapillary viewer still loads a second copy. The
// warning is cosmetic — our three usage does not rely on cross-copy identity —
// so it is kept out of the diagnostics panel (still echoed to the console for
// devs).
const BENIGN_CONSOLE_WARNINGS = [
  "Easing around a point is not supported under globe projection.",
  "WARNING: Multiple instances of Three.js being imported.",
];

// ResizeObserver reports a delivery-cycle guard through window.onerror even
// though no application exception was thrown. The browser defers the remaining
// notifications to the next frame, so recording it as a runtime error produces
// noisy `/:0:0` diagnostics during ordinary panel and map resizing.
const BENIGN_WINDOW_ERRORS = [
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
];

/** Whether a console.warn message is a known-benign warning to drop entirely. */
function isBenignConsoleWarning(args: unknown[]): boolean {
  return (
    typeof args[0] === "string" &&
    BENIGN_CONSOLE_WARNINGS.some((needle) => (args[0] as string).includes(needle))
  );
}

// MapLibre warns once for each image a style asks for that neither its sprite
// nor the image resolver provides: OpenFreeMap Liberty, the default basemap,
// names POI icons its sprite lacks ("office", "bicycle_parking"), so every
// street-level view adds a few. The map draws those labels without an icon, and
// the warning also fires when a `styleimagemissing` listener adds the image right
// after it. Neither is something the user can act on, so it is recorded as info:
// listed in the panel, not counted in the status bar. The text mirrors
// MapLibre's `ImageManager` warning (src/render/image_manager.ts); if upstream
// rewords it, these entries fall back to counting as warnings. The `s` flag lets
// a data-driven image name contain a line break.
const MISSING_STYLE_IMAGE_WARNING =
  /^Image ".*" could not be loaded\. Please make sure you have added the image/s;

/** Whether a console.warn message is recorded as info rather than a warning. */
function isInformationalConsoleWarning(args: unknown[]): boolean {
  return typeof args[0] === "string" && MISSING_STYLE_IMAGE_WARNING.test(args[0]);
}

// Client-only header that marks a non-ok response as an expected status rather
// than an error. The diagnostics wrapper strips it before forwarding.
export const OPTIONAL_RESOURCE_HEADER = "x-geolibre-optional-resource";
export const EXPECTED_STATUS_HEADER = "x-geolibre-expected-status";

/**
 * Every client-only marker header. A transport that bypasses the Diagnostics
 * fetch wrapper (native HTTP) drops these itself so they never reach a server.
 */
export const DIAGNOSTIC_REQUEST_HEADERS = [
  OPTIONAL_RESOURCE_HEADER,
  EXPECTED_STATUS_HEADER,
] as const;

/** Whether a header name is one of the client-only Diagnostics markers. */
export function isDiagnosticRequestHeader(name: string): boolean {
  return (DIAGNOSTIC_REQUEST_HEADERS as readonly string[]).includes(name.toLowerCase());
}

/** The statuses listed in an {@link EXPECTED_STATUS_HEADER} value, e.g. "400, 404". */
export function parseExpectedStatuses(headerValue: string | null): Set<number> {
  return new Set(headerValue?.split(",").map((status) => Number(status.trim())) ?? []);
}

/** Read a single header value across the Headers/array/record init shapes. */
function readHeader(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (headers instanceof Headers) return headers.get(target);
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (key.toLowerCase() === target) return value;
    }
    return null;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

/** Read a client-side diagnostic marker using fetch's init-header precedence. */
function requestMarker(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  name: string,
): string | null {
  if (init?.headers !== undefined) return readHeader(init.headers, name);
  return input instanceof Request ? input.headers.get(name) : null;
}

/** Strip client-only diagnostic markers before forwarding the request. */
function stripRequestMarkers(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): { input: Parameters<typeof fetch>[0]; init: Parameters<typeof fetch>[1] } {
  if (init?.headers !== undefined) {
    if (!DIAGNOSTIC_REQUEST_HEADERS.some((name) => readHeader(init.headers, name) !== null)) {
      return { input, init };
    }
    const headers = new Headers(init.headers);
    for (const name of DIAGNOSTIC_REQUEST_HEADERS) headers.delete(name);
    return { input, init: { ...init, headers } };
  }
  if (
    input instanceof Request &&
    DIAGNOSTIC_REQUEST_HEADERS.some((name) => input.headers.has(name))
  ) {
    const headers = new Headers(input.headers);
    for (const name of DIAGNOSTIC_REQUEST_HEADERS) headers.delete(name);
    return { input: new Request(input, { headers }), init };
  }
  return { input, init };
}

function looksLikeFetchFailure(reason: unknown): boolean {
  const message =
    reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  return FETCH_FAILURE_MESSAGES.some((needle) => message.includes(needle));
}

// Note: called once at module import, so the initial value is frozen for the
// lifetime of the module. Tests that need a different starting state must
// mock localStorage before importing this module, or call
// setCaptureNetworkInfo() to change it afterwards.
function readStoredCaptureNetworkInfo(): boolean {
  try {
    return window.localStorage.getItem(CAPTURE_NETWORK_INFO_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();
const offlineFetchOrigins = new Set<string>();
let records: DiagnosticRecord[] = [];
let sequence = 0;
// Capturing every successful request floods the store and re-renders
// subscribers on each fetch, so info-level network entries are opt-in.
let captureNetworkInfo = readStoredCaptureNetworkInfo();
let snapshot = createSnapshot(records);
let countsSnapshot: DiagnosticsCounts = {
  errorCount: snapshot.errorCount,
  warningCount: snapshot.warningCount,
};
let captureRefCount = 0;
let captureCleanup: (() => void) | null = null;

/** Lightweight badge counters for chrome surfaces that do not render full records. */
export interface DiagnosticsCounts {
  readonly errorCount: number;
  readonly warningCount: number;
}

function createSnapshot(nextRecords: DiagnosticRecord[]): DiagnosticsSnapshot {
  let errorCount = 0;
  let warningCount = 0;
  let networkCount = 0;
  for (const record of nextRecords) {
    if (record.level === "error") errorCount += 1;
    else if (record.level === "warning") warningCount += 1;
    if (record.category === "network") networkCount += 1;
  }
  return {
    records: nextRecords,
    totalCount: nextRecords.length,
    errorCount,
    warningCount,
    networkCount,
    captureNetworkInfo,
  };
}

function emitChange(): void {
  snapshot = createSnapshot(records);
  if (
    countsSnapshot.errorCount !== snapshot.errorCount ||
    countsSnapshot.warningCount !== snapshot.warningCount
  ) {
    countsSnapshot = {
      errorCount: snapshot.errorCount,
      warningCount: snapshot.warningCount,
    };
  }
  for (const listener of [...listeners]) {
    try {
      // A void callback may still return a promise. Observe its rejection without
      // delaying notification or changing the recorded operation's outcome.
      const returned: unknown = listener();
      if (returned && typeof returned === "object" && "then" in returned)
        void Promise.resolve(returned).catch(() => {});
    } catch {
      // Observers must not change the outcome of the operation being recorded.
      // Logging here could reenter diagnostic notification.
    }
  }
}

function truncate(value: string): string {
  return value.length > MAX_FIELD_LENGTH ? `${value.slice(0, MAX_FIELD_LENGTH)}...` : value;
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;

  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(
        value,
        (_key, nestedValue: unknown) => {
          if (typeof nestedValue !== "object" || nestedValue === null) {
            return nestedValue;
          }
          if (seen.has(nestedValue)) return "[Circular]";
          seen.add(nestedValue);
          return nestedValue;
        },
        2,
        // JSON.stringify returns undefined for undefined, functions, and
        // symbols; fall back to String() so the field is never dropped.
      ) ?? String(value)
    );
  } catch {
    return String(value);
  }
}

/**
 * Renders an arbitrary thrown value as a diagnostics detail string: an Error's
 * stack (or message), a string as-is, anything else JSON-stringified. Exported
 * so callers that build their own records (e.g. native-http.ts) format errors
 * the same way.
 */
export function formatUnknown(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === "string") return value;
  return safeStringify(value);
}

function formatConsoleArgs(args: unknown[]): string {
  return args.map(formatUnknown).filter(Boolean).join(" ");
}

const REDACTED_URL_PARAMS: Record<string, true> = {
  access_token: true,
  api_key: true,
  apikey: true,
  key: true,
  token: true,
  code: true,
  state: true,
  code_verifier: true,
  refresh_token: true,
};

function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const param of [...url.searchParams.keys()]) {
      const lowered = param.toLowerCase();
      // Signed S3 and GCS URLs carry credentials and signatures here.
      if (
        Object.hasOwn(REDACTED_URL_PARAMS, lowered) ||
        lowered.startsWith("x-amz-") ||
        lowered.startsWith("x-goog-")
      ) {
        url.searchParams.set(param, "[REDACTED]");
      }
    }
    return url.toString();
  } catch {
    return raw;
  }
}

// Capture browser URLs and the hostless desktop OAuth callback in free text.
// Stop before whitespace or a closing delimiter so embedded URLs in quotes
// or parentheses retain their surrounding punctuation.
const EMBEDDED_URL = /(?:https?:\/\/|org\.geolibre\.desktop:\/)[^\s)"'<>]+/gi;

// Error strings may contain a full request or callback URL, including query
// secrets. Redact embedded URLs in diagnostic text before storing/exporting it.
function redactUrlsInText(text: string): string {
  return text.replace(EMBEDDED_URL, (match) => redactUrl(match));
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.toString();
  return String(input);
}

function requestMethod(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): string {
  return (
    init?.method ?? (input instanceof Request && input.method ? input.method : "GET")
  ).toUpperCase();
}

/** Observe snapshot changes without coupling operation outcomes to observers. */
export function subscribeDiagnostics(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): DiagnosticsSnapshot {
  return snapshot;
}

/**
 * Records a diagnostic entry (redacting URLs in every free-text field).
 *
 * @param input - The entry to record.
 * @returns The stored record, or `null` when the entry was filtered out (an
 *   info-level network entry while request logging is off).
 */
export function appendDiagnostic(input: DiagnosticInput): DiagnosticRecord | null {
  if (input.category === "network" && input.level === "info" && !captureNetworkInfo) {
    return null;
  }

  const record: DiagnosticRecord = {
    ...input,
    id: `diagnostic-${Date.now()}-${sequence++}`,
    timestamp: input.timestamp ?? new Date().toISOString(),
    // Runtime/plugin/console emitters can forward an arbitrary error or console
    // string (which may embed a tokenized URL) into either field, so redact both
    // the same way as the `url` field before storing/exporting them.
    message: truncate(redactUrlsInText(input.message)),
    detail: input.detail ? truncate(redactUrlsInText(input.detail)) : undefined,
    source: input.source ? truncate(redactUrlsInText(input.source)) : undefined,
    url: input.url ? truncate(redactUrl(input.url)) : undefined,
  };

  records = [record, ...records].slice(0, MAX_DIAGNOSTIC_RECORDS);
  emitChange();
  return record;
}

export function clearDiagnostics(): void {
  offlineFetchOrigins.clear();
  records = [];
  emitChange();
}

/**
 * Enables or disables capturing info-level network diagnostics (successful
 * and aborted requests). Disabled by default to avoid the overhead of
 * recording every request; the choice persists across sessions.
 *
 * @param enabled - Whether info-level network entries should be recorded.
 */
export function setCaptureNetworkInfo(enabled: boolean): void {
  if (captureNetworkInfo === enabled) return;
  captureNetworkInfo = enabled;
  try {
    // The key is only present when the user has explicitly opted in; the
    // default-off state matches a pristine localStorage.
    if (enabled) {
      window.localStorage.setItem(CAPTURE_NETWORK_INFO_STORAGE_KEY, "true");
    } else {
      window.localStorage.removeItem(CAPTURE_NETWORK_INFO_STORAGE_KEY);
    }
  } catch {
    // Persistence is best-effort; the in-memory flag still applies.
  }
  emitChange();
}

function getCountsSnapshot(): DiagnosticsCounts {
  return countsSnapshot;
}

function getErrorCountSnapshot(): number {
  return snapshot.errorCount;
}

export function useDiagnosticsSnapshot(): DiagnosticsSnapshot {
  return useSyncExternalStore(subscribeDiagnostics, getSnapshot, getSnapshot);
}

/**
 * Subscribe only to error and warning counts. Info-only records leave the
 * returned object identity unchanged, avoiding unrelated UI re-renders.
 */
export function useDiagnosticsCounts(): DiagnosticsCounts {
  return useSyncExternalStore(subscribeDiagnostics, getCountsSnapshot, getCountsSnapshot);
}

/**
 * Subscribe only to the diagnostics error count for badge surfaces.
 */
export function useDiagnosticsErrorCount(): number {
  return useSyncExternalStore(subscribeDiagnostics, getErrorCountSnapshot, getErrorCountSnapshot);
}

/**
 * Returns the current diagnostics snapshot outside of React (e.g. in tests).
 *
 * @returns The current diagnostics snapshot (treat as read-only).
 */
export function getDiagnosticsSnapshot(): DiagnosticsSnapshot {
  return snapshot;
}

/**
 * Installs the fetch/console/window interceptors and returns a cleanup
 * function. Ref-counted so concurrent callers share one installation; the
 * interceptors are only removed once every returned cleanup has been called.
 * Each caller must therefore invoke its cleanup exactly once (e.g. from a
 * useEffect cleanup or a single entry-point install as in main.tsx).
 */
/** A completed fetch the capture saw: enough to judge a tile layer's health. */
export interface NetworkResponseObservation {
  url: string;
  method: string;
  status: number;
  /** Optional `X-GeoLibre-Broker-Status` header from a credential broker. */
  brokerStatus?: string | null;
}

const networkResponseObservers = new Set<(observation: NetworkResponseObservation) => void>();

/**
 * Subscribes to every completed `fetch` response the capture sees (successful
 * or not, logged or not), so a feature can follow request outcomes without
 * re-patching `fetch`. Opaque responses carry no status and are not passed on.
 * Only active while {@link installDiagnosticsCapture} is installed.
 *
 * @param listener - Called once per completed response. A throw is swallowed.
 * @returns A function that unsubscribes.
 */
export function observeNetworkResponses(
  listener: (observation: NetworkResponseObservation) => void,
): () => void {
  networkResponseObservers.add(listener);
  return () => {
    networkResponseObservers.delete(listener);
  };
}

function emitNetworkResponse(observation: NetworkResponseObservation): void {
  for (const listener of networkResponseObservers) {
    try {
      listener(observation);
    } catch {
      // An observer's bug must never fail the request it observed.
    }
  }
}

/** Whether `installDiagnosticsCapture` is currently wrapping `window.fetch`. */
export function isDiagnosticsCaptureInstalled(): boolean {
  return captureCleanup !== null;
}

/**
 * Whether `url` targets a Tauri custom/local protocol (`ipc://`, `tauri://`,
 * `asset://`, `*.localhost`, or a relative app asset) rather than an external
 * internet host. Used to keep the Tauri custom-protocol warm-up downgrade from
 * mislabeling offline failures to external APIs (issue #4141).
 */
function isTauriCustomProtocolUrl(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url, "http://tauri.localhost");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    return parsed.hostname === "localhost" || parsed.hostname.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** Extract a remote HTTP(S) origin (excluding localhost/loopback), or null. */
function remoteHttpOrigin(url: string): string | null {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      host === "::1" ||
      host.endsWith(".localhost")
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Capture the app's fetch requests, console errors and warnings, and uncaught
 * errors into Diagnostics. Calls are reference-counted, so nested installs
 * share one capture.
 *
 * @returns A function that removes this install's capture.
 */
export function installDiagnosticsCapture(): () => void {
  captureRefCount += 1;
  if (captureCleanup) {
    return () => {
      captureRefCount -= 1;
      if (captureRefCount === 0) {
        captureCleanup?.();
        captureCleanup = null;
      }
    };
  }

  const installedAt = Date.now();
  const originalFetch = window.fetch.bind(window);
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;

  // Suppression only applies to the desktop runtime during the post-launch
  // window; a Tauri IPC fallback that happens later (e.g. after an OS
  // suspend/resume) stays console-visible rather than being silently swallowed.
  const inStartupWindow = (): boolean =>
    isTauri() && Date.now() - installedAt <= STARTUP_FETCH_GRACE_MS;

  // Within the startup window, a desktop "Failed to fetch" rejection/warning is
  // the Tauri custom-protocol fallback warming up rather than a real failure.
  const isBenignStartupFetch = (reason: unknown): boolean =>
    inStartupWindow() && looksLikeFetchFailure(reason);

  const patchedFetch: typeof fetch = async (input, init) => {
    const startedAt = performance.now();
    const method = requestMethod(input, init);
    const url = requestUrl(input);

    // Optional-resource requests downgrade any failure; expected-status requests
    // downgrade only listed HTTP responses. Both markers are stripped before fetch.
    const optional = requestMarker(input, init, OPTIONAL_RESOURCE_HEADER) !== null;
    const expectedStatuses = parseExpectedStatuses(
      requestMarker(input, init, EXPECTED_STATUS_HEADER),
    );
    const forwarded = stripRequestMarkers(input, init);
    try {
      const response =
        forwarded.init !== undefined
          ? await originalFetch(forwarded.input, forwarded.init)
          : await originalFetch(forwarded.input);
      // A completed `no-cors` fetch resolves to an opaque response whose real
      // status is deliberately hidden as 0 and whose `ok` flag is false. That
      // is not evidence of a failed request: genuine network failures reject
      // the fetch and are handled by the catch block below. The same applies to
      // a manually followed cross-origin redirect (`opaqueredirect`).
      const opaque = response.type === "opaque" || response.type === "opaqueredirect";
      appendDiagnostic({
        category: "network",
        level:
          response.ok || optional || opaque || expectedStatuses.has(response.status)
            ? "info"
            : "error",
        message: `${method} ${response.status} ${response.statusText}`.trim(),
        durationMs: Math.round(performance.now() - startedAt),
        method,
        status: response.status,
        url,
      });
      if (!opaque) {
        emitNetworkResponse({
          url,
          method,
          status: response.status,
          brokerStatus: response.headers?.get("x-geolibre-broker-status") ?? null,
        });
      }
      return response;
    } catch (error) {
      const isAbort =
        (error instanceof DOMException || error instanceof Error) && error.name === "AbortError";
      // A "Failed to fetch"/"Load failed" thrown during the desktop startup
      // window is the Tauri custom-protocol IPC warming up: the call is retried
      // over postMessage and the app recovers. Record it as a benign warning
      // rather than a critical network error so it does not surface as an
      // alarming failure to a user inspecting the panel at launch (issue #657).
      // It mirrors the unhandled-rejection downgrade below; genuine failures
      // outside the window are still flagged as errors.
      // Only Tauri custom-protocol / local URLs hit the IPC warm-up race; an
      // external URL failing during launch (e.g. while offline) is a real
      // network failure and must not be mislabeled as a Tauri warm-up (#4141).
      const benignStartup =
        !isAbort && !optional && isBenignStartupFetch(error) && isTauriCustomProtocolUrl(url);
      // While the browser reports being offline, remote tile/asset fetches
      // reject en masse during panning. Record a single offline warning per
      // origin instead of flooding Diagnostics with repeated "CORS" errors
      // (issue #4140). Local/loopback URLs still report normally.
      const remoteOrigin =
        !isAbort &&
        !optional &&
        !benignStartup &&
        typeof navigator !== "undefined" &&
        navigator.onLine === false &&
        looksLikeFetchFailure(error)
          ? remoteHttpOrigin(url)
          : null;
      if (remoteOrigin !== null) {
        const firstForOrigin = !offlineFetchOrigins.has(remoteOrigin);
        if (firstForOrigin) offlineFetchOrigins.add(remoteOrigin);
        if (firstForOrigin || captureNetworkInfo) {
          appendDiagnostic({
            category: "network",
            level: firstForOrigin ? "warning" : "info",
            message: `${method} request failed (offline)`,
            detail: formatUnknown(error),
            durationMs: Math.round(performance.now() - startedAt),
            method,
            url,
          });
        }
        throw error;
      }
      // Classify a genuine failure (network/TLS/CORS vs. timeout) so the panel
      // record interprets the otherwise-opaque browser error and carries an
      // actionable hint (issue #1175). Aborts, optional-resource failures, and
      // the benign startup warm-up keep their existing handling above.
      const classified = !isAbort && !optional && !benignStartup;
      const failure = classified ? classifyFetchFailure(error) : null;
      const rawDetail = isAbort ? undefined : formatUnknown(error);
      appendDiagnostic({
        category: "network",
        level: isAbort || optional ? "info" : benignStartup ? "warning" : "error",
        message: isAbort
          ? `${method} aborted`
          : benignStartup
            ? `${method} request failed (benign Tauri custom-protocol warm-up)`
            : failure && failure.kind !== "unknown"
              ? `${method} request failed (${failure.label})`
              : `${method} request failed`,
        detail: failure?.hint && rawDetail ? `${failure.hint}\n\n${rawDetail}` : rawDetail,
        durationMs: Math.round(performance.now() - startedAt),
        method,
        url,
      });
      throw error;
    }
  };

  console.error = (...args: unknown[]) => {
    try {
      appendDiagnostic({
        category: "console",
        level: "error",
        message: formatConsoleArgs(args) || "console.error",
      });
    } finally {
      originalConsoleError(...args);
    }
  };

  console.warn = (...args: unknown[]) => {
    // Known-benign third-party warnings (e.g. MapLibre's globe easing notice on
    // every rotate/tilt gesture) are echoed to the console so a contributor
    // debugging map animations still sees them, but kept out of the diagnostics
    // panel, where they would clutter the log on routine interaction.
    if (isBenignConsoleWarning(args)) {
      originalConsoleWarn(...args);
      return;
    }
    const isTauriIpcFallback =
      inStartupWindow() &&
      typeof args[0] === "string" &&
      args[0].includes(TAURI_IPC_FALLBACK_WARNING);
    try {
      appendDiagnostic({
        category: "console",
        level: isInformationalConsoleWarning(args) ? "info" : "warning",
        message: formatConsoleArgs(args) || "console.warn",
      });
    } finally {
      // Record Tauri's one-time IPC-fallback notice but don't echo it to the
      // console: the fallback is automatic and harmless, and the warning only
      // alarms users inspecting the console at startup (issue #332).
      if (!isTauriIpcFallback) originalConsoleWarn(...args);
    }
  };

  const handleWindowError = (event: ErrorEvent) => {
    if (BENIGN_WINDOW_ERRORS.includes(event.message)) {
      // Suppress Chromium/WebKit's console error as well as the diagnostics
      // entry. ResizeObserver will deliver the deferred notification next frame.
      event.preventDefault();
      return;
    }
    appendDiagnostic({
      category: "runtime",
      level: "error",
      message: event.message || "Unhandled runtime error",
      detail: event.error ? formatUnknown(event.error) : undefined,
      source: event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : undefined,
    });
  };

  const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
    const benign = isBenignStartupFetch(event.reason);
    appendDiagnostic({
      category: benign ? "network" : "runtime",
      level: benign ? "warning" : "error",
      message: benign
        ? "Benign startup fetch rejection (Tauri custom-protocol warm-up)"
        : "Unhandled promise rejection",
      detail: formatUnknown(event.reason),
    });
    // MapLibre and Tauri both recover from the custom-protocol warm-up failure,
    // so swallow the rejection to keep an "Uncaught (in promise) TypeError:
    // Failed to fetch" out of the console (issue #332). It stays in diagnostics.
    if (benign) event.preventDefault();
  };

  const handleOnline = () => {
    offlineFetchOrigins.clear();
  };

  window.fetch = patchedFetch;
  window.addEventListener("error", handleWindowError);
  window.addEventListener("unhandledrejection", handleUnhandledRejection);
  window.addEventListener("online", handleOnline);

  captureCleanup = () => {
    offlineFetchOrigins.clear();
    window.fetch = originalFetch;
    console.error = originalConsoleError;
    console.warn = originalConsoleWarn;
    window.removeEventListener("error", handleWindowError);
    window.removeEventListener("unhandledrejection", handleUnhandledRejection);
    window.removeEventListener("online", handleOnline);
  };

  return () => {
    captureRefCount -= 1;
    if (captureRefCount === 0) {
      captureCleanup?.();
      captureCleanup = null;
    }
  };
}
