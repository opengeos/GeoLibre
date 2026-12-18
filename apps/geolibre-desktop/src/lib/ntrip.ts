/**
 * NTRIP correction settings for the GPS Tracking tool (issue #3400). The client
 * itself runs natively in the Android plugin (`NtripClient.kt`), which writes
 * RTCM straight to the Bluetooth receiver; this module only holds the
 * configuration the dialog edits, its validation, and its persistence.
 *
 * The browser build has no NTRIP client: a page cannot open the raw TCP
 * connection a caster speaks, and casters do not send CORS headers.
 */

import { credentialStorageLocation } from "./credential-store";

/** Where to get corrections from, as the user typed it. */
export interface NtripConfig {
  host: string;
  port: number;
  /** Mountpoint name, without a leading slash. */
  mountpoint: string;
  username: string;
  password: string;
  /** Connect over TLS (some casters offer it, commonly on port 2102 or 443). */
  tls: boolean;
}

/** The registered NTRIP port, and what nearly every caster listens on. */
export const DEFAULT_NTRIP_PORT = 2101;

export const DEFAULT_NTRIP_CONFIG: NtripConfig = {
  host: "",
  port: DEFAULT_NTRIP_PORT,
  mountpoint: "",
  username: "",
  password: "",
  tls: false,
};

/** Why a config cannot be started, as an i18n key under `gps.`. */
export type NtripConfigProblem =
  | "ntripNeedsHost"
  | "ntripNeedsMountpoint"
  | "ntripBadPort"
  | "ntripBadCharacters"
  | "ntripBadHost";

/**
 * Trim the typed values into what the client sends: whitespace off the host
 * and mountpoint, a leading `/` off the mountpoint (casters list them both
 * ways), and a scheme or path off a pasted host (`http://caster.example:2101/`).
 * A port in the pasted host wins over the port field, and an https:// scheme
 * turns TLS on. Credentials are left exactly as typed.
 */
export function normalizeNtripConfig(config: NtripConfig): NtripConfig {
  let host = config.host.trim();
  // A pasted https:// URL asks for TLS; dropping the scheme must not drop
  // that and send the login in clear text.
  const tls = config.tls || /^https:\/\//i.test(host);
  host = host.replace(/^[a-z]+:\/\//i, "");
  host = host.split("/")[0];
  let port = config.port;
  const withPort = /^(\[[^\]\s]+\]|[^:\s]+):(\d+)$/.exec(host);
  if (withPort) {
    host = withPort[1];
    port = Number(withPort[2]);
  }
  return {
    ...config,
    host,
    port,
    tls,
    mountpoint: config.mountpoint.trim().replace(/^\/+/, ""),
  };
}

/** The first thing stopping `config` from starting, or null when it can. */
export function ntripConfigProblem(config: NtripConfig): NtripConfigProblem | null {
  const normalized = normalizeNtripConfig(config);
  if (!normalized.host) return "ntripNeedsHost";
  if (!Number.isInteger(normalized.port) || normalized.port < 1 || normalized.port > 65535)
    return "ntripBadPort";
  if (!normalized.mountpoint) return "ntripNeedsMountpoint";
  // Both go into the request line and Host header verbatim: an inner space
  // breaks the request, and a CR or LF would inject a header.
  if (/[\s\p{Cc}]/u.test(normalized.host) || /[\s\p{Cc}]/u.test(normalized.mountpoint))
    return "ntripBadCharacters";
  // What is left after normalization must be a name or a bracketed IPv6
  // literal: a colon here is a bare IPv6 address or a port that is not a
  // number, either of which yields a Host header the caster rejects.
  if (!normalized.host.startsWith("[") && normalized.host.includes(":")) return "ntripBadHost";
  return null;
}

export const NTRIP_STORAGE_KEY = "geolibre.gpsTracking.ntrip";

/** In-memory caster password used while browser session-only mode is active. */
let sessionNtripPassword = "";
let sessionNtripPasswordWritten = false;

/**
 * What the dialog remembers between sessions: the caster settings, and
 * whether corrections were running when the receiver was last used, so they
 * restart on their own when it reconnects.
 */
export interface StoredNtripSettings {
  config: NtripConfig;
  autoStart: boolean;
}

/**
 * Load the remembered settings. Like the app's other saved credentials on
 * mobile, the password lives in this WebView's localStorage; there is no OS
 * credential store in the Android build. In browser session-only mode, the
 * password is read from memory only and never from localStorage.
 */
export function loadNtripSettings(storage: Storage | null = safeStorage()): StoredNtripSettings {
  const sessionOnly = credentialStorageLocation() === "session";
  const fallback = {
    config: {
      ...DEFAULT_NTRIP_CONFIG,
      password: sessionOnly ? sessionNtripPassword : "",
    },
    autoStart: false,
  };
  try {
    const raw = storage?.getItem(NTRIP_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { config?: Partial<NtripConfig>; autoStart?: unknown };
    const c: Partial<NtripConfig> = parsed.config ?? {};
    return {
      config: {
        host: typeof c.host === "string" ? c.host : "",
        port: typeof c.port === "number" ? c.port : DEFAULT_NTRIP_PORT,
        mountpoint: typeof c.mountpoint === "string" ? c.mountpoint : "",
        username: typeof c.username === "string" ? c.username : "",
        password: sessionOnly
          ? sessionNtripPassword
          : typeof c.password === "string"
            ? c.password
            : "",
        tls: c.tls === true,
      },
      autoStart: parsed.autoStart === true,
    };
  } catch {
    return fallback;
  }
}

export function saveNtripSettings(
  settings: StoredNtripSettings,
  storage: Storage | null = safeStorage(),
): void {
  const sessionOnly = credentialStorageLocation() === "session";
  const toPersist = sessionOnly
    ? { ...settings, config: { ...settings.config, password: "" } }
    : settings;
  if (sessionOnly) {
    sessionNtripPassword = settings.config.password;
    sessionNtripPasswordWritten = true;
  }
  try {
    storage?.setItem(NTRIP_STORAGE_KEY, JSON.stringify(toPersist));
  } catch {
    // Best-effort; the session keeps the in-memory settings.
  }
}

/** Copies any browser-stored NTRIP password into memory before entering session-only mode. */
export function snapshotBrowserNtripPasswordToMemory(
  storage: Storage | null = safeStorage(),
): void {
  if (sessionNtripPasswordWritten || credentialStorageLocation() === "keychain") return;
  try {
    const raw = storage?.getItem(NTRIP_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { config?: Partial<NtripConfig> };
    if (typeof parsed.config?.password === "string" && parsed.config.password) {
      sessionNtripPassword = parsed.config.password;
    }
  } catch {
    // Ignore malformed or unreadable storage; purge below removes it.
  }
}

/**
 * Strips any stored NTRIP caster password from localStorage without dropping
 * non-secret caster settings. Returns false if localStorage rejected the write.
 */
export function purgeBrowserNtripPasswordFromStorage(
  storage: Storage | null = safeStorage(),
): boolean {
  if (!storage) return true;
  try {
    const raw = storage.getItem(NTRIP_STORAGE_KEY);
    if (raw === null) return true;
    try {
      const parsed = JSON.parse(raw) as { config?: Partial<NtripConfig>; autoStart?: unknown };
      if (!parsed?.config?.password) return true;
      storage.setItem(
        NTRIP_STORAGE_KEY,
        JSON.stringify({
          ...parsed,
          config: { ...parsed.config, password: "" },
        }),
      );
      return true;
    } catch {
      storage.removeItem(NTRIP_STORAGE_KEY);
      return true;
    }
  } catch {
    return false;
  }
}

/**
 * Flushes an in-memory NTRIP password back to localStorage when leaving browser
 * session-only mode. Returns whether persistence succeeded.
 */
export function flushSessionNtripPasswordToBrowserStorage(
  options?: { onlyExplicitSessionWrites?: boolean },
  storage: Storage | null = safeStorage(),
): boolean {
  if (credentialStorageLocation() !== "browser") return true;
  const onlyExplicit = options?.onlyExplicitSessionWrites === true;
  const shouldWrite = onlyExplicit ? sessionNtripPasswordWritten : sessionNtripPassword !== "";
  if (!shouldWrite) {
    sessionNtripPassword = "";
    sessionNtripPasswordWritten = false;
    return true;
  }
  if (!storage) return false;
  try {
    const raw = storage.getItem(NTRIP_STORAGE_KEY);
    const parsed = raw
      ? (JSON.parse(raw) as { config?: Partial<NtripConfig>; autoStart?: unknown })
      : null;
    const next: StoredNtripSettings = {
      config: {
        ...DEFAULT_NTRIP_CONFIG,
        ...(parsed?.config ?? {}),
        password: sessionNtripPassword,
      },
      autoStart: parsed?.autoStart === true,
    };
    storage.setItem(NTRIP_STORAGE_KEY, JSON.stringify(next));
    sessionNtripPassword = "";
    sessionNtripPasswordWritten = false;
    return true;
  } catch {
    return false;
  }
}

/** Clears the in-memory session-only NTRIP password when the page session ends. */
export function clearSessionNtripPassword(): void {
  sessionNtripPassword = "";
  sessionNtripPasswordWritten = false;
}

function safeStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** State of the correction stream, as the native client reports it. */
export type NtripState = "connecting" | "connected" | "error" | "stopped";

/**
 * `auth-failed`, `mountpoint` and `tls` stop the client (retrying cannot
 * help); `failed` is retried by the client every few seconds. `not-started`
 * means the native client never started, so nothing is running either.
 */
export type NtripErrorCode = "auth-failed" | "mountpoint" | "tls" | "failed" | "not-started";

/** Whether a session in `status` is still live (connecting, streaming, or retrying). */
export function ntripSessionRunning(status: NtripStatus | null): boolean {
  if (!status || status.state === "stopped") return false;
  return status.state !== "error" || status.code === "failed";
}

export interface NtripStatus {
  state: NtripState;
  /** Correction bytes written to the receiver this session. */
  bytes: number;
  message?: string;
  code?: NtripErrorCode;
}

/** Map the plugin's error code onto {@link NtripErrorCode}. */
export function ntripErrorCode(native: string | undefined): NtripErrorCode {
  if (native === "AUTH_FAILED") return "auth-failed";
  if (native === "MOUNTPOINT") return "mountpoint";
  if (native === "TLS_FAILED") return "tls";
  return "failed";
}

/** "12.3 kB"-style size for the correction counter. */
export function formatNtripBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} kB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}
