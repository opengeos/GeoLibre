import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { nmeaChecksum } from "../apps/geolibre-desktop/src/lib/nmea";
import type { GpsFix } from "../apps/geolibre-desktop/src/lib/gps-tracking";
import {
  BLE_NMEA_SERVICES,
  connectAndroidBluetoothNmea,
  connectDesktopBleNmea,
  connectSerialNmea,
  connectTcpNmea,
  listPairedBluetoothDevices,
  scanAndroidBleDevices,
  scanDesktopBleDevices,
  type NativeBluetoothBridge,
  NmeaError,
  serialNmeaSupported,
} from "../apps/geolibre-desktop/src/lib/nmea-source";

const sentence = (payload: string) => `$${payload}*${nmeaChecksum(payload)}\r\n`;

/** One complete 1 Hz epoch at the given `hhmmss.ss`. */
function epoch(time: string): string {
  return (
    sentence(`GNGGA,${time},3557.5432,N,08355.1234,W,1,09,0.92,268.4,M,-33.2,M,,`) +
    sentence(`GNRMC,${time},A,3557.5432,N,08355.1234,W,4.5,187.3,010826,,,A`)
  );
}

interface FakePort {
  controller: ReadableStreamDefaultController<Uint8Array>;
  closeCalls: number;
}

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

/**
 * Replace the whole `navigator` global rather than mutating the real one,
 * matching the convention in tests/geolocation.test.ts. That keeps the stub
 * from depending on the runtime providing an extensible `navigator`.
 */
function setSerialApi(serial: unknown): void {
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "node", serial },
    configurable: true,
    writable: true,
  });
}

function restoreNavigator(): void {
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
}

/**
 * Install a fake `navigator.serial` whose port streams whatever the test
 * enqueues. Only the browser API boundary is faked; the transport, the parser,
 * and the assembler all run for real.
 */
function installFakeSerial(): { port: () => FakePort; restore: () => void } {
  let fake: FakePort | undefined;
  const makePort = () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const port = {
      open: async () => {},
      close: async () => {
        if (fake) fake.closeCalls += 1;
      },
      get readable() {
        return stream;
      },
    };
    fake = { controller, closeCalls: 0 };
    return port;
  };
  setSerialApi({ requestPort: async () => makePort() });
  return {
    port: () => {
      assert.ok(fake, "no port was requested");
      return fake;
    },
    restore: restoreNavigator,
  };
}

const encode = (text: string) => new TextEncoder().encode(text);
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("connectSerialNmea", () => {
  it("reports Web Serial support from the presence of navigator.serial", () => {
    const serial = installFakeSerial();
    try {
      assert.equal(serialNmeaSupported(), true);
    } finally {
      serial.restore();
    }
  });

  it("streams fixes assembled from the sentences the port emits", async () => {
    const serial = installFakeSerial();
    try {
      const fixes: GpsFix[] = [];
      const conn = await connectSerialNmea(
        { baudRate: 9600 },
        { onFix: (f) => fixes.push(f), onError: () => {} },
      );
      // The second epoch's first sentence is what closes the first epoch.
      serial.port().controller.enqueue(encode(epoch("174512.00") + epoch("174513.00")));
      await settle();
      assert.equal(fixes.length, 1, "one completed epoch");
      assert.ok(Math.abs(fixes[0].lat - 35.9590533) < 1e-6);
      assert.ok(Math.abs(fixes[0].speed! - 2.315) < 1e-3, "carried RMC speed");
      assert.equal(conn.stats().fixes, 1);
      await conn.close();
    } finally {
      serial.restore();
    }
  });

  it("delivers no further fix once close() has been called", async () => {
    const serial = installFakeSerial();
    try {
      const fixes: GpsFix[] = [];
      const conn = await connectSerialNmea(
        { baudRate: 9600 },
        { onFix: (f) => fixes.push(f), onError: () => {} },
      );
      serial.port().controller.enqueue(encode(epoch("174512.00") + epoch("174513.00")));
      await settle();
      const delivered = fixes.length;
      assert.equal(delivered, 1, "precondition: the stream is live");

      // Enqueue data that would complete another fix and close in the same turn,
      // so the pending read() resolves only after close() has set its flag. The
      // contract is that close() never delivers another fix: a late one would
      // re-create the map overlays that teardown has already removed.
      serial.port().controller.enqueue(encode(epoch("174514.00") + epoch("174515.00")));
      await conn.close();
      await settle();
      assert.equal(fixes.length, delivered, "no fix arrived after close()");
    } finally {
      serial.restore();
    }
  });

  it("is safe to close twice and releases the port once", async () => {
    const serial = installFakeSerial();
    try {
      const conn = await connectSerialNmea(
        { baudRate: 9600 },
        { onFix: () => {}, onError: () => {} },
      );
      await conn.close();
      await conn.close();
      assert.equal(serial.port().closeCalls, 1);
    } finally {
      serial.restore();
    }
  });

  it("classifies a dismissed port chooser as cancelled rather than a failure", async () => {
    setSerialApi({
      requestPort: async () => {
        // What Chromium throws when the user dismisses the port picker.
        const err = new Error("No port selected by the user.");
        err.name = "NotFoundError";
        throw err;
      },
    });
    try {
      await assert.rejects(
        connectSerialNmea({ baudRate: 9600 }, { onFix: () => {}, onError: () => {} }),
        (err: unknown) => err instanceof NmeaError && err.cancelled && err.code === "cancelled",
      );
    } finally {
      restoreNavigator();
    }
  });
});

/**
 * A stand-in for the native Android plugin: records invokes and lets the test
 * push channel events, so the transport, parser, and assembler run for real.
 */
function fakeBridge(responses: Record<string, (args?: Record<string, unknown>) => unknown> = {}): {
  bridge: NativeBluetoothBridge;
  calls: { cmd: string; args?: Record<string, unknown> }[];
  push: (
    event:
      | { event: "data"; data: string }
      | { event: "closed"; error?: string }
      | { event: "ntrip"; state: string; bytes: number; message?: string; code?: string },
  ) => void;
} {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  let listener: ((event: never) => void) | null = null;
  const bridge: NativeBluetoothBridge = {
    invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      const respond = responses[cmd];
      return (respond ? await respond(args) : undefined) as T;
    },
    createChannel: (onMessage) => {
      listener = onMessage as (event: never) => void;
      return { id: "fake-channel" };
    },
  };
  return {
    bridge,
    calls,
    push: (event) => {
      assert.ok(listener, "no channel was created");
      listener(event as never);
    },
  };
}

const CONNECT = "plugin:gnss-bluetooth|connect";
const DISCONNECT = "plugin:gnss-bluetooth|disconnect";
const LIST = "plugin:gnss-bluetooth|list_devices";
const SCAN_LE = "plugin:gnss-bluetooth|scan_le_devices";
const DESKTOP_BLE_SCAN = "gnss_ble_scan";
const DESKTOP_BLE_CONNECT = "gnss_ble_connect";
const DESKTOP_BLE_DISCONNECT = "gnss_ble_disconnect";
const TCP_CONNECT = "gnss_tcp_connect";
const TCP_DISCONNECT = "gnss_tcp_disconnect";
const receiver = { address: "00:11:22:33:44:55", name: "TX2" };

describe("connectAndroidBluetoothNmea", () => {
  it("streams fixes from channel data split mid-sentence", async () => {
    const fake = fakeBridge({ [CONNECT]: () => ({ id: 7, name: "TX2 rover" }) });
    const fixes: GpsFix[] = [];
    const conn = await connectAndroidBluetoothNmea(
      receiver,
      { onFix: (f) => fixes.push(f), onError: () => {} },
      fake.bridge,
    );
    assert.equal(conn.label, "TX2 rover");
    assert.deepEqual(fake.calls[0].args, {
      address: receiver.address,
      transport: "spp",
      channel: { id: "fake-channel" },
    });
    const stream = epoch("174512.00") + epoch("174513.00");
    fake.push({ event: "data", data: stream.slice(0, 50) });
    fake.push({ event: "data", data: stream.slice(50) });
    assert.equal(fixes.length, 1, "one completed epoch across the split");
    assert.ok(Math.abs(fixes[0].lat - 35.9590533) < 1e-6);
    await conn.close();
    assert.deepEqual(fake.calls.at(-1), { cmd: DISCONNECT, args: { id: 7 } });
  });

  it("reports a dropped socket once and delivers nothing after close", async () => {
    const fake = fakeBridge({ [CONNECT]: () => ({ id: 1, name: "TX2" }) });
    const errors: NmeaError[] = [];
    const fixes: GpsFix[] = [];
    await connectAndroidBluetoothNmea(
      receiver,
      { onFix: (f) => fixes.push(f), onError: (e) => errors.push(e) },
      fake.bridge,
    );
    fake.push({ event: "closed", error: "socket closed" });
    fake.push({ event: "data", data: epoch("174512.00") + epoch("174513.00") });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "disconnected");
    assert.equal(fixes.length, 0);
  });

  it("starts corrections with a normalized config and relays status events", async () => {
    const fake = fakeBridge({ [CONNECT]: () => ({ id: 3, name: "TX2" }) });
    const conn = await connectAndroidBluetoothNmea(
      receiver,
      { onFix: () => {}, onError: () => {} },
      fake.bridge,
    );
    assert.ok(conn.corrections, "the Android transport can take corrections");
    const statuses: unknown[] = [];
    await conn.corrections.start(
      {
        host: "http://caster.example.com:2102/",
        port: 2101,
        mountpoint: "/MOUNT",
        username: "u",
        password: "p",
        tls: true,
      },
      (s) => statuses.push(s),
    );
    assert.deepEqual(fake.calls.at(-1), {
      cmd: "plugin:gnss-bluetooth|start_corrections",
      args: {
        id: 3,
        host: "caster.example.com",
        port: 2102,
        mountpoint: "MOUNT",
        username: "u",
        password: "p",
        tls: true,
      },
    });
    fake.push({ event: "ntrip", state: "connected", bytes: 512 });
    fake.push({ event: "ntrip", state: "error", bytes: 512, message: "bad", code: "AUTH_FAILED" });
    assert.deepEqual(statuses, [
      { state: "connected", bytes: 512, message: undefined, code: undefined },
      { state: "error", bytes: 512, message: "bad", code: "auth-failed" },
    ]);
    await conn.corrections.stop();
    assert.deepEqual(fake.calls.at(-1), {
      cmd: "plugin:gnss-bluetooth|stop_corrections",
      args: { id: 3 },
    });
    fake.push({ event: "ntrip", state: "connected", bytes: 1024 });
    assert.equal(statuses.length, 2, "no status after stop");
  });

  it("maps native rejection codes to NmeaError codes", async () => {
    const cases: [string, string][] = [
      ["DISABLED", "bluetooth-off"],
      ["PERMISSION_DENIED", "permission-denied"],
      ["CONNECT_FAILED", "connect-failed"],
      ["UNAVAILABLE", "unavailable"],
      ["BUSY", "busy"],
      ["NOT_PAIRED", "not-paired"],
      ["NOT_FOUND", "not-found"],
      ["TIMEOUT", "timeout"],
      ["UNSUPPORTED_DEVICE", "unsupported-device"],
      ["SOMETHING_ELSE", "failed"],
    ];
    for (const [nativeCode, code] of cases) {
      const fake = fakeBridge({
        [CONNECT]: () => Promise.reject({ message: "nope", code: nativeCode }),
      });
      await assert.rejects(
        connectAndroidBluetoothNmea(receiver, { onFix: () => {}, onError: () => {} }, fake.bridge),
        (err: unknown) => err instanceof NmeaError && err.code === code && err.message === "nope",
      );
    }
  });

  it("scans Android BLE receivers sorted by RSSI and connects with transport=ble", async () => {
    const fake = fakeBridge({
      [SCAN_LE]: () => ({
        devices: [
          { address: "AA:BB", name: "Weak rover", rssi: -82 },
          { address: "CC:DD", name: "Strong rover", rssi: -48 },
        ],
      }),
      [CONNECT]: () => ({ id: 9, name: "Strong rover (Nordic UART)", writable: true }),
    });
    const found = await scanAndroidBleDevices(4000, fake.bridge);
    assert.deepEqual(fake.calls[0], { cmd: SCAN_LE, args: { durationMs: 4000 } });
    assert.deepEqual(
      found.map((d) => d.name),
      ["Strong rover", "Weak rover"],
    );

    const fixes: GpsFix[] = [];
    const conn = await connectAndroidBluetoothNmea(
      { address: "CC:DD", name: "Strong rover", transport: "ble" },
      { onFix: (f) => fixes.push(f), onError: () => {} },
      fake.bridge,
    );
    assert.equal(conn.label, "Strong rover (Nordic UART)");
    assert.ok(conn.corrections, "writable BLE receiver exposes NTRIP corrections");
    assert.deepEqual(fake.calls[1].args, {
      address: "CC:DD",
      transport: "ble",
      channel: { id: "fake-channel" },
    });
    fake.push({ event: "data", data: epoch("174512.00") + epoch("174513.00") });
    assert.equal(fixes.length, 1);
    await conn.close();
    assert.deepEqual(fake.calls.at(-1), { cmd: DISCONNECT, args: { id: 9 } });
  });

  it("omits corrections when an Android BLE receiver has no writable characteristic", async () => {
    const fake = fakeBridge({
      [CONNECT]: () => ({ id: 10, name: "ReadOnly (Nordic UART)", writable: false }),
    });
    const conn = await connectAndroidBluetoothNmea(
      { address: "EE:FF", name: "ReadOnly", transport: "ble" },
      { onFix: () => {}, onError: () => {} },
      fake.bridge,
    );
    assert.equal(conn.corrections, undefined);
    await conn.close();
  });

  it("lists paired devices with classic receivers before BLE-only ones", async () => {
    const fake = fakeBridge({
      [LIST]: () => ({
        devices: [
          { address: "a", name: "Watch", type: "le" },
          { address: "b", name: "Zed rover", type: "classic" },
          { address: "c", name: "Alpha rover", type: "dual" },
        ],
      }),
    });
    const devices = await listPairedBluetoothDevices(fake.bridge);
    assert.deepEqual(
      devices.map((d) => d.name),
      ["Alpha rover", "Zed rover", "Watch"],
    );
  });
});

describe("connectDesktopBleNmea", () => {
  it("scans, connects, streams fixes, and disconnects cleanly", async () => {
    const fake = fakeBridge({
      [DESKTOP_BLE_SCAN]: () => ({
        devices: [
          { address: "id-2", name: "Far ESP32", rssi: -80 },
          { address: "id-1", name: "Near ESP32", rssi: -55 },
        ],
      }),
      [DESKTOP_BLE_CONNECT]: () => ({
        id: 4,
        name: "Near ESP32 (Nordic UART)",
        serviceLabel: "Nordic UART",
      }),
    });
    const scanned = await scanDesktopBleDevices(undefined, fake.bridge);
    assert.deepEqual(fake.calls[0], { cmd: DESKTOP_BLE_SCAN, args: {} });
    assert.deepEqual(
      scanned.map((d) => d.address),
      ["id-1", "id-2"],
    );

    const fixes: GpsFix[] = [];
    const conn = await connectDesktopBleNmea(
      scanned[0],
      { onFix: (f) => fixes.push(f), onError: () => {} },
      fake.bridge,
    );
    assert.equal(conn.label, "Near ESP32 (Nordic UART)");
    assert.equal(conn.corrections, undefined);
    fake.push({ event: "data", data: epoch("174512.00") + epoch("174513.00") });
    assert.equal(fixes.length, 1);
    await conn.close();
    assert.deepEqual(fake.calls.at(-1), { cmd: DESKTOP_BLE_DISCONNECT, args: { id: 4 } });
  });
});

describe("connectTcpNmea", () => {
  it("normalizes host/port, passes gpsd flag, streams fixes, and disconnects", async () => {
    const fake = fakeBridge({
      [TCP_CONNECT]: () => ({ id: 12, label: "127.0.0.1:2947" }),
    });
    const fixes: GpsFix[] = [];
    const conn = await connectTcpNmea(
      { host: "tcp://127.0.0.1:2947/", port: 10110, gpsd: true },
      { onFix: (f) => fixes.push(f), onError: () => {} },
      fake.bridge,
    );
    assert.equal(conn.label, "127.0.0.1:2947 (gpsd)");
    assert.deepEqual(fake.calls[0], {
      cmd: TCP_CONNECT,
      args: {
        host: "127.0.0.1",
        port: 2947,
        gpsd: true,
        channel: { id: "fake-channel" },
      },
    });
    const stream = epoch("174512.00") + epoch("174513.00");
    fake.push({ event: "data", data: stream.slice(0, 35) });
    fake.push({ event: "data", data: stream.slice(35) });
    assert.equal(fixes.length, 1);
    await conn.close();
    assert.deepEqual(fake.calls.at(-1), { cmd: TCP_DISCONNECT, args: { id: 12 } });
  });

  it("maps TCP timeouts, preserves connect/busy detail, and reports remote closes", async () => {
    const failing = fakeBridge({
      [TCP_CONNECT]: () => Promise.reject({ code: "TIMEOUT", message: "timed out" }),
    });
    await assert.rejects(
      connectTcpNmea(
        { host: "127.0.0.1", port: 10110, gpsd: false },
        { onFix: () => {}, onError: () => {} },
        failing.bridge,
      ),
      (err: unknown) => err instanceof NmeaError && err.code === "timeout",
    );

    const refused = fakeBridge({
      [TCP_CONNECT]: () =>
        Promise.reject({
          code: "CONNECT_FAILED",
          message: "Could not connect to 127.0.0.1:10110: Connection refused",
        }),
    });
    await assert.rejects(
      connectTcpNmea(
        { host: "127.0.0.1", port: 10110, gpsd: false },
        { onFix: () => {}, onError: () => {} },
        refused.bridge,
      ),
      (err: unknown) =>
        err instanceof NmeaError &&
        err.code === "failed" &&
        err.message.includes("Connection refused"),
    );

    const busy = fakeBridge({
      [TCP_CONNECT]: () =>
        Promise.reject({ code: "BUSY", message: "Too many open TCP GNSS connections." }),
    });
    await assert.rejects(
      connectTcpNmea(
        { host: "127.0.0.1", port: 10110, gpsd: false },
        { onFix: () => {}, onError: () => {} },
        busy.bridge,
      ),
      (err: unknown) =>
        err instanceof NmeaError &&
        err.code === "failed" &&
        err.message.includes("Too many open TCP GNSS connections."),
    );

    const live = fakeBridge({
      [TCP_CONNECT]: () => ({ id: 13, label: "127.0.0.1:10110" }),
    });
    const errors: NmeaError[] = [];
    await connectTcpNmea(
      { host: "127.0.0.1", port: 10110, gpsd: false },
      { onFix: () => {}, onError: (e) => errors.push(e) },
      live.bridge,
    );
    live.push({ event: "closed" });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "disconnected");
  });
});

describe("BLE NMEA profile UUID parity across TypeScript, Kotlin, and Rust", () => {
  it("keeps (service, notify) UUID pairs identical across all three implementations", () => {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const kotlinSrc = readFileSync(
      `${repoRoot}apps/geolibre-desktop/src-tauri/plugins/tauri-plugin-gnss-bluetooth/android/src/main/java/BleNmea.kt`,
      "utf8",
    );
    const rustSrc = readFileSync(
      `${repoRoot}apps/geolibre-desktop/src-tauri/src/gnss_ble.rs`,
      "utf8",
    );

    const expected = BLE_NMEA_SERVICES.map((p) => [
      p.service.toLowerCase(),
      p.notify.toLowerCase(),
    ]);

    const kotlinPairs = [
      ...kotlinSrc.matchAll(
        /BleNmeaProfile\([\s\S]*?serviceUuid\s*=\s*UUID\.fromString\("([^"]+)"\)[\s\S]*?notifyUuid\s*=\s*UUID\.fromString\("([^"]+)"\)/g,
      ),
    ].map(([, service, notify]) => [service.toLowerCase(), notify.toLowerCase()]);

    const hexToUuid = (hex: string) => {
      const clean = hex.toLowerCase().replaceAll("_", "");
      return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
    };
    const rustPairs = [
      ...rustSrc.matchAll(
        /BleNmeaProfile\s*\{[\s\S]*?service_uuid:\s*Uuid::from_u128\(0x([0-9a-fA-F_]+)\)[\s\S]*?notify_uuid:\s*Uuid::from_u128\(0x([0-9a-fA-F_]+)\)/g,
      ),
    ].map(([, service, notify]) => [hexToUuid(service), hexToUuid(notify)]);

    assert.deepEqual(kotlinPairs, expected);
    assert.deepEqual(rustPairs, expected);
  });
});
