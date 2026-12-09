/**
 * TCP client settings for the GPS Tracking tool (issue #3828). The socket
 * itself runs natively in Rust (`src-tauri/src/gnss_tcp.rs`); this module holds
 * the configuration the dialog edits, its validation, and its persistence.
 *
 * Browsers cannot open raw TCP sockets, so the web build gates the TCP source
 * out with a short explanation.
 */

/** Where to read an NMEA TCP stream from, as the user typed it. */
export interface TcpNmeaConfig {
  host: string;
  port: number;
  /** Send `?WATCH={"enable":true,"nmea":true}\n` after connecting (gpsd). */
  gpsd: boolean;
}

/** Local loopback host, the common default for phone relay apps and gpsd. */
export const DEFAULT_TCP_NMEA_HOST = "127.0.0.1";

/** IANA-registered NMEA 0183 over TCP port. */
export const DEFAULT_TCP_NMEA_PORT = 10110;

/** Standard gpsd daemon port. */
export const GPSD_DEFAULT_PORT = 2947;

export const DEFAULT_TCP_NMEA_CONFIG: TcpNmeaConfig = {
  host: DEFAULT_TCP_NMEA_HOST,
  port: DEFAULT_TCP_NMEA_PORT,
  gpsd: false,
};

/** Why a TCP config cannot connect, as an i18n key under `gps.`. */
export type TcpNmeaConfigProblem =
  | "tcpNeedsHost"
  | "tcpBadPort"
  | "tcpBadCharacters"
  | "tcpBadHost";

/**
 * Trim whitespace, strip a pasted scheme (`tcp://`) or path, and extract a
 * trailing `:port` (including bracketed IPv6 like `[::1]:2947`).
 */
export function normalizeTcpNmeaConfig(config: TcpNmeaConfig): TcpNmeaConfig {
  let host = config.host.trim();
  host = host.replace(/^[a-z]+:\/\//i, "");
  host = host.split("/")[0];
  let port = config.port;
  const withPort = /^(\[[^\]\s]+\]|[^:\s]+):(\d+)$/.exec(host);
  if (withPort) {
    host = withPort[1];
    port = Number(withPort[2]);
  }
  return {
    host,
    port,
    gpsd: config.gpsd === true,
  };
}

/** The first thing stopping `config` from connecting, or null when valid. */
export function tcpNmeaConfigProblem(config: TcpNmeaConfig): TcpNmeaConfigProblem | null {
  const normalized = normalizeTcpNmeaConfig(config);
  if (!normalized.host) return "tcpNeedsHost";
  if (!Number.isInteger(normalized.port) || normalized.port < 1 || normalized.port > 65535)
    return "tcpBadPort";
  if (/[\s\p{Cc}]/u.test(normalized.host)) return "tcpBadCharacters";
  if (normalized.host.startsWith("[")) {
    if (!normalized.host.endsWith("]") || normalized.host.length <= 2) return "tcpBadHost";
    const inner = normalized.host.slice(1, -1);
    if (inner.includes("[") || inner.includes("]")) return "tcpBadHost";
  } else if (normalized.host.includes(":")) {
    return "tcpBadHost";
  }
  return null;
}

const TCP_NMEA_STORAGE_KEY = "geolibre.gpsTracking.tcp";

export function loadTcpNmeaConfig(storage: Storage | null = safeStorage()): TcpNmeaConfig {
  const fallback = { ...DEFAULT_TCP_NMEA_CONFIG };
  try {
    const raw = storage?.getItem(TCP_NMEA_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<TcpNmeaConfig>;
    return {
      host: typeof parsed.host === "string" ? parsed.host : DEFAULT_TCP_NMEA_HOST,
      port: typeof parsed.port === "number" ? parsed.port : DEFAULT_TCP_NMEA_PORT,
      gpsd: parsed.gpsd === true,
    };
  } catch {
    return fallback;
  }
}

export function saveTcpNmeaConfig(
  config: TcpNmeaConfig,
  storage: Storage | null = safeStorage(),
): void {
  try {
    storage?.setItem(TCP_NMEA_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Best-effort persistence; the session keeps the in-memory settings.
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}
