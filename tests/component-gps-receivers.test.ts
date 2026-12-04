import { cleanup, fireEvent, i18n, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import type {
  AndroidBluetoothConnectTarget,
  ScannedBleDevice,
} from "../apps/geolibre-desktop/src/lib/nmea-source";
import type { TcpNmeaConfig } from "../apps/geolibre-desktop/src/lib/gnss-tcp";

const { AndroidBluetoothControls, DesktopBleControls } =
  await import("../apps/geolibre-desktop/src/components/layout/GpsBluetoothReceiverControls");
const { TcpReceiverControls } =
  await import("../apps/geolibre-desktop/src/components/layout/GpsTcpReceiverControls");

const win = window as unknown as Record<string, unknown>;
let previousTauri: unknown;

function installTauriInvoke(
  handler: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
) {
  previousTauri = win.__TAURI_INTERNALS__;
  win.__TAURI_INTERNALS__ = { invoke: handler };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  if (previousTauri === undefined) delete win.__TAURI_INTERNALS__;
  else win.__TAURI_INTERNALS__ = previousTauri;
  previousTauri = undefined;
});

describe("AndroidBluetoothControls", () => {
  it("connects paired SPP and BLE devices and scans for nearby BLE receivers", async () => {
    installTauriInvoke(async (cmd) => {
      if (cmd === "plugin:gnss-bluetooth|list_devices") {
        return {
          devices: [
            { address: "00:11:22:33:44:55", name: "Classic Puck", type: "classic" },
            { address: "66:77:88:99:AA:BB", name: "Paired BLE Rover", type: "le" },
          ],
        };
      }
      if (cmd === "plugin:gnss-bluetooth|scan_le_devices") {
        return {
          devices: [{ address: "CC:DD:EE:FF:00:11", name: "ESP32 RTK", rssi: -58 }],
        };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });

    const connected: AndroidBluetoothConnectTarget[] = [];
    render(
      createElement(AndroidBluetoothControls, {
        connecting: false,
        disabled: false,
        onConnect: (target) => connected.push(target),
      }),
    );

    await waitFor(() =>
      assert.ok(screen.getByRole("option", { name: "Classic Puck" })),
    );

    // Connect paired classic device -> transport "spp".
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.nmeaConnectReceiver") }));
    assert.deepEqual(connected[0], {
      address: "00:11:22:33:44:55",
      name: "Classic Puck",
      transport: "spp",
    });

    // Pick paired BLE-only device -> now enabled and connects with transport "ble".
    fireEvent.change(screen.getByLabelText(i18n.t("gps.nmeaPairedDevice")), {
      target: { value: "66:77:88:99:AA:BB" },
    });
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.nmeaConnectReceiver") }));
    assert.deepEqual(connected[1], {
      address: "66:77:88:99:AA:BB",
      name: "Paired BLE Rover",
      transport: "ble",
    });

    // Scan for unpaired BLE receivers and connect.
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.nmeaBleScan") }));
    await waitFor(() => assert.ok(screen.getByText("ESP32 RTK")));
    assert.ok(screen.getByText(i18n.t("gps.nmeaBleRssi", { rssi: -58 })));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.nmeaBleConnect") }));
    assert.deepEqual(connected[2], {
      address: "CC:DD:EE:FF:00:11",
      name: "ESP32 RTK",
      transport: "ble",
    });
  });
});

describe("DesktopBleControls", () => {
  it("shows empty state, errors, and connects to a scanned BLE receiver", async () => {
    let scanAttempt = 0;
    installTauriInvoke(async (cmd) => {
      if (cmd !== "gnss_ble_scan") throw new Error(`unexpected cmd: ${cmd}`);
      scanAttempt += 1;
      if (scanAttempt === 1) return { devices: [] };
      if (scanAttempt === 2) throw { code: "DISABLED", message: "Bluetooth off" };
      return { devices: [{ address: "periph-1", name: "u-blox ZED-F9P", rssi: -64 }] };
    });

    const connected: ScannedBleDevice[] = [];
    render(
      createElement(DesktopBleControls, {
        connecting: false,
        disabled: false,
        onConnect: (device) => connected.push(device),
      }),
    );

    const scanBtn = () => screen.getByRole("button", { name: i18n.t("gps.nmeaBleScan") });
    fireEvent.click(scanBtn());
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.nmeaBleNoDevices"))));

    fireEvent.click(scanBtn());
    await waitFor(() => assert.ok(screen.getByText(i18n.t("gps.nmeaBluetoothOff"))));

    fireEvent.click(scanBtn());
    await waitFor(() => assert.ok(screen.getByText("u-blox ZED-F9P")));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("gps.nmeaBleConnect") }));
    assert.deepEqual(connected, [{ address: "periph-1", name: "u-blox ZED-F9P", rssi: -64 }]);
  });
});

describe("TcpReceiverControls", () => {
  it("switches default port when toggling gpsd, validates input, and submits normalized config", () => {
    const submitted: TcpNmeaConfig[] = [];
    render(
      createElement(TcpReceiverControls, {
        connecting: false,
        disabled: false,
        onConnect: (cfg) => submitted.push(cfg),
      }),
    );

    const hostInput = screen.getByLabelText(i18n.t("gps.nmeaTcpHost")) as HTMLInputElement;
    const portInput = screen.getByLabelText(i18n.t("gps.nmeaTcpPort")) as HTMLInputElement;
    const gpsdBox = screen.getByLabelText(i18n.t("gps.nmeaTcpGpsd")) as HTMLInputElement;
    const connectBtn = screen.getByRole("button", {
      name: i18n.t("gps.nmeaTcpConnect"),
    }) as HTMLButtonElement;

    assert.equal(hostInput.value, "127.0.0.1");
    assert.equal(portInput.value, "10110");
    assert.equal(gpsdBox.checked, false);

    // Toggling gpsd on switches the default port 10110 -> 2947.
    fireEvent.click(gpsdBox);
    assert.equal(portInput.value, "2947");

    // Invalid host disables the button and shows a hint.
    fireEvent.change(hostInput, { target: { value: "bad host" } });
    assert.equal(connectBtn.disabled, true);
    assert.ok(screen.getByText(i18n.t("gps.tcpBadCharacters")));

    // Valid pasted host:port normalizes and submits.
    fireEvent.change(hostInput, { target: { value: "tcp://192.168.1.10:2948" } });
    assert.equal(connectBtn.disabled, false);
    fireEvent.click(connectBtn);
    assert.deepEqual(submitted, [{ host: "192.168.1.10", port: 2948, gpsd: true }]);
  });
});
