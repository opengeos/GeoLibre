/**
 * Live NMEA transports for the GPS Tracking tool (issue #1617): read a sentence
 * stream off a serial port or a Bluetooth receiver and hand {@link GpsFix}
 * records to the caller. The parsing half lives in `nmea.ts`; this module is
 * only I/O, so it stays thin and the interesting logic stays unit testable.
 *
 * Two transports, because "Bluetooth or COM port" covers three different kinds
 * of hardware:
 *
 * - **Web Serial** ({@link connectSerialNmea}) reads USB and RS-232 receivers.
 *   It also covers the common *classic* Bluetooth GNSS puck, which speaks the
 *   Serial Port Profile: those pair at the OS level and show up as an ordinary
 *   virtual COM port (`COM4`, `/dev/rfcomm0`), which is a serial port as far as
 *   the browser is concerned.
 * - **Web Bluetooth** ({@link connectBluetoothNmea}) reads receivers that
 *   stream over Bluetooth Low Energy. Web Bluetooth cannot reach classic
 *   Serial Port Profile devices at all, which is exactly why the serial path
 *   above is the one that handles most Bluetooth pucks.
 *
 * Both APIs are Chromium-only and require a secure context, and neither is
 * available in the Tauri webviews (WebKitGTK, WebView2, the Android WebView).
 * Callers must gate the UI on {@link serialNmeaSupported} /
 * {@link bluetoothNmeaSupported} and show the reason rather than offering a
 * button that cannot work.
 *
 * A third transport fills the gap in the Android app (issue #3397):
 * {@link connectAndroidBluetoothNmea} goes through the in-repo
 * `tauri-plugin-gnss-bluetooth` plugin, which opens the Serial Port Profile
 * socket of a receiver paired in Android settings natively and streams its
 * bytes back over a Tauri channel. Gate it on
 * {@link androidBluetoothNmeaSupported}.
 */
import { Channel, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { IS_MAS_BUILD } from "./build-flags";
import type { GpsFix } from "./gps-tracking";
import { normalizeTcpNmeaConfig, type TcpNmeaConfig } from "./gnss-tcp";
import { isAndroid, isDesktopRuntime } from "./is-mobile";
import { isTauri } from "./is-tauri";
import { NmeaAssembler, type NmeaStreamStats, splitNmeaLines } from "./nmea";
import {
  normalizeNtripConfig,
  ntripErrorCode,
  type NtripConfig,
  type NtripState,
  type NtripStatus,
} from "./ntrip";

/**
 * Minimal structural types for Web Serial and Web Bluetooth. Neither API is in
 * TypeScript's DOM library, and declaring the handful of members used here
 * avoids pulling in `@types/w3c-web-serial` and `@types/web-bluetooth` for two
 * functions.
 */
interface SerialPortLike {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
}

interface SerialLike {
  requestPort(options?: { filters?: unknown[] }): Promise<SerialPortLike>;
}

interface BluetoothCharacteristicLike extends EventTarget {
  startNotifications(): Promise<BluetoothCharacteristicLike>;
  stopNotifications(): Promise<BluetoothCharacteristicLike>;
  value?: DataView;
}

interface BluetoothServiceLike {
  getCharacteristic(uuid: string): Promise<BluetoothCharacteristicLike>;
}

interface BluetoothServerLike {
  connected: boolean;
  getPrimaryService(uuid: string): Promise<BluetoothServiceLike>;
  disconnect(): void;
}

interface BluetoothDeviceLike extends EventTarget {
  name?: string;
  gatt?: { connect(): Promise<BluetoothServerLike> };
}

interface BluetoothLike {
  requestDevice(options: {
    filters?: unknown[];
    optionalServices?: string[];
    acceptAllDevices?: boolean;
  }): Promise<BluetoothDeviceLike>;
}

function serialApi(): SerialLike | null {
  return (navigator as Navigator & { serial?: SerialLike }).serial ?? null;
}

function bluetoothApi(): BluetoothLike | null {
  return (navigator as Navigator & { bluetooth?: BluetoothLike }).bluetooth ?? null;
}

/** True when this browser exposes Web Serial (Chromium desktop, secure context). */
export function serialNmeaSupported(): boolean {
  return serialApi() != null;
}

/** True when this browser exposes Web Bluetooth. */
export function bluetoothNmeaSupported(): boolean {
  return bluetoothApi() != null;
}

/**
 * Baud rates offered for a serial receiver. 4800 is the NMEA 0183 standard rate
 * and what older pucks use; 9600 is the common default on modern USB GNSS, and
 * high-rate receivers run faster still.
 */
export const NMEA_BAUD_RATES = [4800, 9600, 19200, 38400, 57600, 115200] as const;

/** Default when the user has not chosen: the modern receiver default. */
export const DEFAULT_NMEA_BAUD_RATE = 9600;

/**
 * BLE services known to carry an NMEA stream, tried in order. Nordic UART is by
 * far the most common (it is what most BLE serial bridges expose); the others
 * cover the HM-10 style modules and u-blox's own port service.
 */
export const BLE_NMEA_SERVICES: { service: string; notify: string; label: string }[] = [
  {
    label: "Nordic UART",
    service: "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
    notify: "6e400003-b5a3-f393-e0a9-e50e24dcca9e",
  },
  {
    label: "u-blox SPS",
    service: "2456e1b9-26e2-8f83-e744-f34f01e9d701",
    notify: "2456e1b9-26e2-8f83-e744-f34f01e9d703",
  },
  {
    label: "HM-10 serial",
    service: "0000ffe0-0000-1000-8000-00805f9b34fb",
    notify: "0000ffe1-0000-1000-8000-00805f9b34fb",
  },
];

/**
 * Classification of an {@link NmeaError}, so the UI can localize the cases it
 * recognizes. `failed` covers everything else, where the message is relayed
 * from the browser (a `DOMException` string) and is more informative than a
 * generic sentence would be.
 */
export type NmeaErrorCode =
  | "cancelled"
  | "unavailable"
  | "unsupported-device"
  | "disconnected"
  | "bluetooth-off"
  | "permission-denied"
  | "connect-failed"
  | "busy"
  | "not-paired"
  | "not-found"
  | "timeout"
  | "failed";

/** Why an NMEA connection could not be established or was lost. */
export class NmeaError extends Error {
  constructor(
    message: string,
    readonly code: NmeaErrorCode = "failed",
  ) {
    super(message);
    this.name = "NmeaError";
  }

  /** The user dismissed the browser's device chooser. */
  get cancelled(): boolean {
    return this.code === "cancelled";
  }
}

/** A live connection to an NMEA receiver. */
export interface NmeaConnection {
  /** Human-readable device label for the dialog, e.g. "Serial port @ 9600 baud". */
  readonly label: string;
  /** Stream health for the readout; recomputed on demand. */
  stats(): NmeaStreamStats;
  /**
   * Stop reading and release the port or GATT server. Safe to call twice, and
   * guaranteed not to deliver another fix once it has been called.
   */
  close(): Promise<void>;
  /**
   * RTK corrections fed to this receiver from an NTRIP caster (issue #3400).
   * Present only on transports that can write to the receiver natively,
   * which today is the Android Bluetooth one.
   */
  readonly corrections?: NmeaCorrections;
}

/** Control of the NTRIP session feeding one connected receiver. */
export interface NmeaCorrections {
  /**
   * Start (or restart with new settings) pulling corrections into the
   * receiver. Resolves once the client is running; connection progress,
   * byte counts, and errors arrive through `onStatus`. The client retries a
   * dropped caster by itself and stops on a rejected login or mountpoint.
   */
  start(config: NtripConfig, onStatus: (status: NtripStatus) => void): Promise<void>;
  /** Stop the session. Safe to call when none is running. */
  stop(): Promise<void>;
}

interface ConnectHandlers {
  onFix: (fix: GpsFix) => void;
  /** A recoverable stream problem, or the connection dropping. */
  onError: (err: NmeaError) => void;
}

/** True for the DOMException browsers throw when a chooser is dismissed. */
function isChooserCancellation(err: unknown): boolean {
  return err instanceof Error && err.name === "NotFoundError";
}

/**
 * Cap on the unterminated tail carried between reads. A device that never emits
 * a line terminator would otherwise grow the buffer without bound.
 */
const MAX_LINE_BUFFER_BYTES = 8192;

/**
 * Fold one decoded chunk into the assembler, emitting whatever fixes it
 * completes, and return the unterminated remainder to carry into the next
 * chunk. Shared by both transports so their line-splitting and overflow rules
 * cannot drift apart.
 */
function consumeChunk(
  chunk: string,
  buffer: string,
  assembler: NmeaAssembler,
  onFix: (fix: GpsFix) => void,
): string {
  const { lines, rest } = splitNmeaLines(buffer + chunk);
  for (const line of lines) {
    const fix = assembler.push(line);
    if (fix) onFix(fix);
  }
  return rest.length > MAX_LINE_BUFFER_BYTES ? "" : rest;
}

/**
 * Open a serial port chosen by the user and stream fixes from it.
 *
 * Must be called from a user gesture: `requestPort()` shows the browser's port
 * chooser, which browsers only permit in response to a click.
 */
export async function connectSerialNmea(
  { baudRate }: { baudRate: number },
  { onFix, onError }: ConnectHandlers,
): Promise<NmeaConnection> {
  const serial = serialApi();
  if (!serial) throw new NmeaError("Web Serial is not available in this browser.", "unavailable");

  let port: SerialPortLike;
  try {
    port = await serial.requestPort();
  } catch (err) {
    if (isChooserCancellation(err)) throw new NmeaError("No port selected.", "cancelled");
    throw new NmeaError(err instanceof Error ? err.message : "Could not open the serial port.");
  }

  try {
    await port.open({ baudRate });
  } catch (err) {
    throw new NmeaError(err instanceof Error ? err.message : "Could not open the serial port.");
  }

  const assembler = new NmeaAssembler();
  let closed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const pump = async (): Promise<void> => {
    const readable = port.readable;
    if (!readable) {
      onError(new NmeaError("The serial port has no readable stream.", "disconnected"));
      return;
    }
    // Decoding is done here rather than with a piped TextDecoderStream so the
    // reader can be cancelled directly on close without the pipe locking the
    // port and blocking `port.close()`.
    const decoder = new TextDecoder();
    reader = readable.getReader();
    let buffer = "";
    let failure: NmeaError | null = null;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        // `closed` is re-checked here, not just at the error dispatch below: a
        // read that resolved just before close() runs would otherwise deliver a
        // fix afterwards, and handleFix re-creates the marker and map sources
        // that teardown has already removed, leaving a stray overlay behind.
        // The Bluetooth transport gets this for free, since removing the
        // listener in close() is synchronous.
        if (done || closed) break;
        if (!value) continue;
        buffer = consumeChunk(decoder.decode(value, { stream: true }), buffer, assembler, onFix);
      }
    } catch (err) {
      failure = new NmeaError(err instanceof Error ? err.message : "Serial read failed.");
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Already released by a concurrent cancel; nothing to do.
      }
    }
    // A read failure and a clean end-of-stream both end the session while still
    // connected, so report exactly one error, preferring the specific cause.
    if (!closed)
      onError(failure ?? new NmeaError("The serial device disconnected.", "disconnected"));
  };

  void pump();

  return {
    label: `Serial @ ${baudRate} baud`,
    stats: () => assembler.getStats(),
    close: async () => {
      if (closed) return;
      closed = true;
      // The half-assembled final epoch is deliberately dropped rather than
      // emitted: closing races with the caller's own teardown, so a late fix
      // can land after the position readout has already been cleared. At 1 Hz
      // that costs at most the last second of a track.
      try {
        await reader?.cancel();
      } catch {
        // The stream may already have errored out; closing the port is what matters.
      }
      try {
        await port.close();
      } catch {
        // Port already gone (device unplugged); nothing left to release.
      }
    },
  };
}

/**
 * Connect to a Bluetooth Low Energy receiver chosen by the user and stream
 * fixes from its NMEA notification characteristic.
 *
 * Must be called from a user gesture. Note this reaches BLE devices only: a
 * classic Bluetooth (Serial Port Profile) puck is unreachable from Web
 * Bluetooth and should be paired at the OS level and opened with
 * {@link connectSerialNmea} instead.
 */
export async function connectBluetoothNmea({
  onFix,
  onError,
}: ConnectHandlers): Promise<NmeaConnection> {
  const bluetooth = bluetoothApi();
  if (!bluetooth)
    throw new NmeaError("Web Bluetooth is not available in this browser.", "unavailable");

  const services = BLE_NMEA_SERVICES.map((s) => s.service);
  let device: BluetoothDeviceLike;
  try {
    device = await bluetooth.requestDevice({
      filters: services.map((service) => ({ services: [service] })),
      optionalServices: services,
    });
  } catch (err) {
    if (isChooserCancellation(err)) throw new NmeaError("No device selected.", "cancelled");
    throw new NmeaError(err instanceof Error ? err.message : "Could not open the device chooser.");
  }

  if (!device.gatt)
    throw new NmeaError("The selected device does not support GATT.", "unsupported-device");
  let server: BluetoothServerLike;
  try {
    server = await device.gatt.connect();
  } catch (err) {
    // Out of range, already bonded to another host, or refusing the connection:
    // normalize to NmeaError like every other failure path in this module, so
    // the caller never has to handle a raw DOMException.
    throw new NmeaError(err instanceof Error ? err.message : "Could not connect to the device.");
  }

  // The chooser filters on the services above, but a device may advertise one
  // and expose another, so try each until a notify characteristic is found.
  let characteristic: BluetoothCharacteristicLike | null = null;
  let serviceLabel = "";
  for (const candidate of BLE_NMEA_SERVICES) {
    try {
      const service = await server.getPrimaryService(candidate.service);
      characteristic = await service.getCharacteristic(candidate.notify);
      serviceLabel = candidate.label;
      break;
    } catch {
      // Not this one; try the next known NMEA service.
    }
  }
  if (!characteristic) {
    server.disconnect();
    throw new NmeaError(
      "No known NMEA service on this device. It may be a classic Bluetooth receiver, which must be paired in your system settings and opened as a serial port instead.",
      "unsupported-device",
    );
  }

  const assembler = new NmeaAssembler();
  const decoder = new TextDecoder();
  let buffer = "";
  let closed = false;

  const onValueChanged = (event: Event) => {
    const target = event.target as BluetoothCharacteristicLike;
    const value = target.value;
    if (!value) return;
    buffer = consumeChunk(decoder.decode(value, { stream: true }), buffer, assembler, onFix);
  };

  const onDisconnected = () => {
    if (!closed) onError(new NmeaError("The Bluetooth device disconnected.", "disconnected"));
  };

  characteristic.addEventListener("characteristicvaluechanged", onValueChanged);
  device.addEventListener("gattserverdisconnected", onDisconnected);
  try {
    await characteristic.startNotifications();
  } catch (err) {
    characteristic.removeEventListener("characteristicvaluechanged", onValueChanged);
    device.removeEventListener("gattserverdisconnected", onDisconnected);
    server.disconnect();
    throw new NmeaError(
      err instanceof Error ? err.message : "Could not subscribe to the device's NMEA stream.",
    );
  }

  const notifying = characteristic;
  return {
    label: device.name ? `${device.name} (${serviceLabel})` : `Bluetooth (${serviceLabel})`,
    stats: () => assembler.getStats(),
    close: async () => {
      if (closed) return;
      closed = true;
      // The half-assembled final epoch is dropped for the same reason as the
      // serial transport: a late fix would race the caller's teardown.
      notifying.removeEventListener("characteristicvaluechanged", onValueChanged);
      device.removeEventListener("gattserverdisconnected", onDisconnected);
      try {
        await notifying.stopNotifications();
      } catch {
        // The device may already be gone; disconnecting is what matters.
      }
      if (server.connected) server.disconnect();
    },
  };
}

/** True in the packaged Android app, where the native Bluetooth plugin runs. */
export function androidBluetoothNmeaSupported(): boolean {
  return isTauri() && isAndroid();
}

/**
 * True in desktop Tauri builds that include `btleplug` (Windows, Linux, and
 * Developer ID macOS; compiled out in Mac App Store builds).
 */
export function desktopBleNmeaSupported(mas: boolean = IS_MAS_BUILD): boolean {
  return isDesktopRuntime() && !mas;
}

/** True in any Tauri app (desktop, Android, iOS), where native TCP sockets work. */
export function tcpNmeaSupported(): boolean {
  return isTauri();
}

/** Bluetooth link type for the Android plugin (`spp` classic RFCOMM or `ble` GATT). */
export type NativeBluetoothTransport = "spp" | "ble";

/** A receiver paired in Android's Bluetooth settings. */
export interface PairedBluetoothDevice {
  /** MAC address, the id {@link connectAndroidBluetoothNmea} connects to. */
  address: string;
  /** The device's Bluetooth name, or its address when it has none. */
  name: string;
  /**
   * Bluetooth flavor. `classic` and `dual` devices speak the Serial Port
   * Profile; `le` devices connect over Bluetooth LE GATT (#3827).
   */
  type: "classic" | "le" | "dual" | "unknown";
}

/** A Bluetooth LE receiver discovered by an Android or desktop BLE scan (#3827). */
export interface ScannedBleDevice {
  /** MAC address (Android) or platform peripheral id (desktop). */
  address: string;
  /** Advertised or local name, falling back to `address`. */
  name: string;
  /** Signal strength in dBm. */
  rssi: number;
}

/** Target passed to {@link connectAndroidBluetoothNmea}. */
export type AndroidBluetoothConnectTarget = Pick<PairedBluetoothDevice, "address" | "name"> & {
  transport?: NativeBluetoothTransport;
};

/** One message a native GNSS transport pushes over its Tauri channel. */
type NativeBluetoothEvent =
  | { event: "data"; data: string }
  | { event: "closed"; error?: string }
  | { event: "ntrip"; state: NtripState; bytes: number; message?: string; code?: string };

/**
 * The slice of the Tauri IPC the native GNSS transports use, injectable so
 * tests can stand in for the native plugin or Rust commands without hardware.
 */
export interface NativeBluetoothBridge {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  createChannel: (onMessage: (event: NativeBluetoothEvent) => void) => unknown;
}

const tauriBridge: NativeBluetoothBridge = {
  invoke: (cmd, args) => tauriInvoke(cmd, args),
  createChannel: (onMessage) => {
    const channel = new Channel<NativeBluetoothEvent>();
    channel.onmessage = onMessage;
    return channel;
  },
};

/**
 * Map a native plugin or Rust command rejection to an {@link NmeaError}. Both
 * reject with `{ message, code }`; anything else is relayed as `failed`.
 */
function nativeBluetoothError(err: unknown): NmeaError {
  const message =
    typeof err === "string"
      ? err
      : err && typeof err === "object" && "message" in err
        ? String((err as { message: unknown }).message)
        : "Native GNSS request failed.";
  const nativeCode =
    err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
  const codes: Record<string, NmeaErrorCode> = {
    UNAVAILABLE: "unavailable",
    DISABLED: "bluetooth-off",
    PERMISSION_DENIED: "permission-denied",
    CONNECT_FAILED: "connect-failed",
    BUSY: "busy",
    NOT_PAIRED: "not-paired",
    NOT_FOUND: "not-found",
    TIMEOUT: "timeout",
    UNSUPPORTED_DEVICE: "unsupported-device",
  };
  return new NmeaError(message, codes[nativeCode] ?? "failed");
}

/**
 * List the Bluetooth devices paired in Android settings, asking for the
 * Bluetooth permission first if it has not been granted. Pairing itself stays
 * in the system settings, as with any Android Bluetooth accessory.
 */
export async function listPairedBluetoothDevices(
  bridge: NativeBluetoothBridge = tauriBridge,
): Promise<PairedBluetoothDevice[]> {
  try {
    const { devices } = await bridge.invoke<{ devices: PairedBluetoothDevice[] }>(
      "plugin:gnss-bluetooth|list_devices",
    );
    // Classic/dual receivers first, then BLE-only, then by name.
    const rank = (d: PairedBluetoothDevice) => (d.type === "le" ? 1 : 0);
    return [...devices].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  } catch (err) {
    throw nativeBluetoothError(err);
  }
}

/**
 * Scan for nearby BLE GNSS receivers advertising a known NMEA service on
 * Android (issue #3827). Asks for BLUETOOTH_SCAN (Android 12+) or location
 * (Android 11 and older) if not yet granted.
 */
export async function scanAndroidBleDevices(
  durationMs?: number,
  bridge: NativeBluetoothBridge = tauriBridge,
): Promise<ScannedBleDevice[]> {
  try {
    const { devices } = await bridge.invoke<{ devices: ScannedBleDevice[] }>(
      "plugin:gnss-bluetooth|scan_le_devices",
      durationMs != null ? { durationMs } : {},
    );
    return [...devices].sort((a, b) => b.rssi - a.rssi || a.name.localeCompare(b.name));
  } catch (err) {
    throw nativeBluetoothError(err);
  }
}

/**
 * Scan for nearby BLE GNSS receivers advertising a known NMEA service in the
 * desktop app via `btleplug` (issue #3827).
 */
export async function scanDesktopBleDevices(
  durationMs?: number,
  bridge: NativeBluetoothBridge = tauriBridge,
): Promise<ScannedBleDevice[]> {
  try {
    const { devices } = await bridge.invoke<{ devices: ScannedBleDevice[] }>(
      "gnss_ble_scan",
      durationMs != null ? { durationMs } : {},
    );
    return [...devices].sort((a, b) => b.rssi - a.rssi || a.name.localeCompare(b.name));
  } catch (err) {
    throw nativeBluetoothError(err);
  }
}

interface NativeChannelSessionOptions<TOpened extends { id: number }> {
  connectCmd: string;
  disconnectCmd: string;
  args: Record<string, unknown>;
  disconnectMessage: string;
  handlers: ConnectHandlers;
  bridge: NativeBluetoothBridge;
  onNtripEvent?: (status: NtripStatus) => void;
  formatLabel: (opened: TOpened) => string;
  buildCorrections?: (opened: TOpened, isClosed: () => boolean) => NmeaCorrections | undefined;
}

/**
 * Shared lifecycle for Tauri `Channel`-backed NMEA transports (Android SPP/BLE,
 * desktop BLE, and cross-platform TCP): handles ISO-8859-1 line assembly, a
 * `closed` event racing ahead of the connect promise, and idempotent teardown.
 */
async function openNativeChannelNmea<TOpened extends { id: number }>({
  connectCmd,
  disconnectCmd,
  args,
  disconnectMessage,
  handlers: { onFix, onError },
  bridge,
  onNtripEvent,
  formatLabel,
  buildCorrections,
}: NativeChannelSessionOptions<TOpened>): Promise<NmeaConnection> {
  const assembler = new NmeaAssembler();
  let buffer = "";
  let closed = false;
  // Set once connect resolves. A "closed" event can race ahead of that (the
  // link opens, then drops at once), so it is held until the id is known.
  let connectionId: number | null = null;
  let droppedBeforeOpen: NmeaError | null = null;

  const channel = bridge.createChannel((message) => {
    if (closed) return;
    if (message.event === "ntrip") {
      onNtripEvent?.({
        state: message.state,
        bytes: message.bytes,
        message: message.message,
        code: message.state === "error" ? ntripErrorCode(message.code) : undefined,
      });
      return;
    }
    if (message.event === "data") {
      // Native transports decode bytes as ISO-8859-1, one char per byte, so
      // chunks concatenate exactly and split sentences reassemble across them.
      buffer = consumeChunk(message.data, buffer, assembler, onFix);
      return;
    }
    const err = new NmeaError(message.error ?? disconnectMessage, "disconnected");
    if (connectionId == null) droppedBeforeOpen = err;
    else {
      closed = true;
      onError(err);
    }
  });

  let opened: TOpened;
  try {
    opened = await bridge.invoke<TOpened>(connectCmd, {
      ...args,
      channel,
    });
  } catch (err) {
    closed = true;
    throw nativeBluetoothError(err);
  }
  connectionId = opened.id;
  if (droppedBeforeOpen) {
    closed = true;
    throw droppedBeforeOpen;
  }

  const corrections = buildCorrections?.(opened, () => closed);

  return {
    label: formatLabel(opened),
    stats: () => assembler.getStats(),
    ...(corrections ? { corrections } : {}),
    close: async () => {
      if (closed) return;
      closed = true;
      try {
        await bridge.invoke(disconnectCmd, { id: connectionId });
      } catch {
        // The underlying link may already be gone; nothing left to release.
      }
    },
  };
}

/**
 * Connect to an Android Bluetooth receiver (classic SPP or Bluetooth LE GATT)
 * through the native plugin and stream fixes from it.
 */
export async function connectAndroidBluetoothNmea(
  device: AndroidBluetoothConnectTarget,
  handlers: ConnectHandlers,
  bridge: NativeBluetoothBridge = tauriBridge,
): Promise<NmeaConnection> {
  let onNtripStatus: ((status: NtripStatus) => void) | null = null;
  const transport: NativeBluetoothTransport = device.transport ?? "spp";

  const conn = await openNativeChannelNmea<{ id: number; name: string; writable?: boolean }>({
    connectCmd: "plugin:gnss-bluetooth|connect",
    disconnectCmd: "plugin:gnss-bluetooth|disconnect",
    args: { address: device.address, transport },
    disconnectMessage: "The Bluetooth device disconnected.",
    handlers,
    bridge,
    onNtripEvent: (status) => onNtripStatus?.(status),
    formatLabel: (opened) => opened.name || device.name,
    buildCorrections: (opened, isClosed) => {
      if (opened.writable === false) return undefined;
      return {
        start: async (config, onStatus) => {
          if (isClosed()) throw new NmeaError("The receiver is not connected.", "disconnected");
          const { host, port, mountpoint, username, password, tls } = normalizeNtripConfig(config);
          onNtripStatus = onStatus;
          try {
            await bridge.invoke("plugin:gnss-bluetooth|start_corrections", {
              id: opened.id,
              host,
              port,
              mountpoint,
              username,
              password,
              tls,
            });
          } catch (err) {
            onNtripStatus = null;
            throw nativeBluetoothError(err);
          }
        },
        stop: async () => {
          onNtripStatus = null;
          if (isClosed()) return;
          try {
            await bridge.invoke("plugin:gnss-bluetooth|stop_corrections", { id: opened.id });
          } catch {
            // The receiver may already be gone, which stops the session too.
          }
        },
      };
    },
  });

  const baseClose = conn.close;
  return {
    ...conn,
    close: async () => {
      onNtripStatus = null;
      await baseClose();
    },
  };
}

/**
 * Connect to a Bluetooth LE GNSS receiver in the desktop app via `btleplug`
 * and stream its NMEA notifications (issue #3827).
 */
export async function connectDesktopBleNmea(
  device: Pick<ScannedBleDevice, "address" | "name">,
  handlers: ConnectHandlers,
  bridge: NativeBluetoothBridge = tauriBridge,
): Promise<NmeaConnection> {
  return openNativeChannelNmea<{ id: number; name: string; serviceLabel?: string }>({
    connectCmd: "gnss_ble_connect",
    disconnectCmd: "gnss_ble_disconnect",
    args: { address: device.address },
    disconnectMessage: "The Bluetooth device disconnected.",
    handlers,
    bridge,
    formatLabel: (opened) => opened.name || device.name,
  });
}

/**
 * Connect to a TCP NMEA server (receiver relay app, gpsd, RTKLIB, or network
 * receiver) via the Rust `tokio::net::TcpStream` command (issue #3828).
 */
export async function connectTcpNmea(
  config: TcpNmeaConfig,
  handlers: ConnectHandlers,
  bridge: NativeBluetoothBridge = tauriBridge,
): Promise<NmeaConnection> {
  const { host, port, gpsd } = normalizeTcpNmeaConfig(config);
  try {
    return await openNativeChannelNmea<{ id: number; label: string }>({
      connectCmd: "gnss_tcp_connect",
      disconnectCmd: "gnss_tcp_disconnect",
      args: { host, port, gpsd },
      disconnectMessage: "The TCP connection closed.",
      handlers,
      bridge,
      formatLabel: (opened) => {
        const base = opened.label || `${host}:${port}`;
        return gpsd ? `${base} (gpsd)` : base;
      },
    });
  } catch (err) {
    // Keep native TCP error detail instead of mapping CONNECT_FAILED / BUSY
    // through Bluetooth-specific copy in nmeaErrorText.
    if (err instanceof NmeaError && (err.code === "connect-failed" || err.code === "busy")) {
      throw new NmeaError(err.message, "failed");
    }
    throw err;
  }
}
