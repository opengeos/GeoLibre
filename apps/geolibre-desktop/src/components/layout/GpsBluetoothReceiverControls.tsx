/**
 * Native Bluetooth receiver pickers for GPS Tracking (issues #3397 and #3827):
 * - Android: paired receivers (classic SPP and paired BLE) plus an on-demand
 *   Bluetooth LE scan for unpaired receivers advertising NMEA services.
 * - Desktop: Bluetooth LE scan and connect via Rust `btleplug`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { nmeaErrorText } from "../../lib/gps-nmea-errors";
import { Button, Label, Select } from "@geolibre/ui";
import { Bluetooth, Radio, RefreshCw } from "lucide-react";
import { appendDiagnostic, formatUnknown } from "../../lib/diagnostics";
import {
  listPairedBluetoothDevices,
  NmeaError,
  scanAndroidBleDevices,
  scanDesktopBleDevices,
  type AndroidBluetoothConnectTarget,
  type PairedBluetoothDevice,
  type ScannedBleDevice,
} from "../../lib/nmea-source";

/** Remembered paired receiver in the Android app, preselected on the next visit. */
const NMEA_BLUETOOTH_DEVICE_STORAGE_KEY = "geolibre.gpsTracking.bluetoothDevice";

function loadStoredBluetoothAddress(): string | null {
  try {
    return window.localStorage.getItem(NMEA_BLUETOOTH_DEVICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

interface BleScannerSectionProps {
  scan: () => Promise<ScannedBleDevice[]>;
  connecting: boolean;
  disabled: boolean;
  onConnect: (device: ScannedBleDevice) => void;
}

/** Shared BLE receiver scan button and discovered-device list (Android and desktop). */
function BleScannerSection({ scan, connecting, disabled, onConnect }: BleScannerSectionProps) {
  const { t } = useTranslation();
  const [scanning, setScanning] = useState(false);
  const [devices, setDevices] = useState<ScannedBleDevice[] | null>(null);
  const [scanError, setScanError] = useState<NmeaError | null>(null);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runScan = useCallback(async () => {
    const request = ++requestRef.current;
    const current = () => mountedRef.current && request === requestRef.current;
    setScanning(true);
    setScanError(null);
    try {
      const found = await scan();
      if (!current()) return;
      setDevices(found);
    } catch (err) {
      if (!current()) return;
      setDevices(null);
      setScanError(
        err instanceof NmeaError
          ? err
          : new NmeaError(err instanceof Error ? err.message : String(err)),
      );
      appendDiagnostic({
        category: "runtime",
        level: "warning",
        message: "GPS: Bluetooth LE receiver scan failed",
        detail: formatUnknown(err),
        source: "gps-tracking",
      });
    } finally {
      if (current()) setScanning(false);
    }
  }, [scan]);

  return (
    <div className="space-y-2">
      <Button
        size="sm"
        variant="outline"
        disabled={scanning || disabled}
        onClick={() => void runScan()}
      >
        <Radio className={`me-1 h-3.5 w-3.5 ${scanning ? "animate-pulse" : ""}`} />
        {scanning ? t("gps.nmeaBleScanning") : t("gps.nmeaBleScan")}
      </Button>
      {devices && devices.length === 0 && (
        <p className="text-xs text-muted-foreground">{t("gps.nmeaBleNoDevices")}</p>
      )}
      {devices && devices.length > 0 && (
        <ul className="space-y-1.5">
          {devices.map((device) => (
            <li
              key={device.address}
              className="flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{device.name}</div>
                <div className="text-muted-foreground tabular-nums">
                  {t("gps.nmeaBleRssi", { rssi: device.rssi })}
                </div>
              </div>
              <Button size="sm" disabled={disabled} onClick={() => onConnect(device)}>
                <Bluetooth className="me-1 h-3.5 w-3.5" />
                {connecting ? t("gps.nmeaConnecting") : t("gps.nmeaBleConnect")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {scanError && <p className="text-xs text-destructive">{nmeaErrorText(scanError, t)}</p>}
    </div>
  );
}

interface AndroidBluetoothControlsProps {
  connecting: boolean;
  disabled: boolean;
  onConnect: (target: AndroidBluetoothConnectTarget) => void;
}

/**
 * Receiver picker for the Android app (issues #3397, #3827): lists paired
 * devices (connecting classic/dual over SPP and paired LE over GATT) and lets
 * the user scan for unpaired Bluetooth LE GNSS receivers.
 */
export function AndroidBluetoothControls({
  connecting,
  disabled,
  onConnect,
}: AndroidBluetoothControlsProps) {
  const { t } = useTranslation();
  const [devices, setDevices] = useState<PairedBluetoothDevice[] | null>(null);
  const [address, setAddress] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<NmeaError | null>(null);
  const mountedRef = useRef(true);

  // Each listing gets an id; only the newest may touch state, so a slow,
  // superseded request (a double tap on Refresh) cannot overwrite a newer list.
  const requestRef = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    const current = () => mountedRef.current && request === requestRef.current;
    setLoading(true);
    setListError(null);
    try {
      const paired = await listPairedBluetoothDevices();
      if (!current()) return;
      setDevices(paired);
      const stored = loadStoredBluetoothAddress();
      setAddress((currentAddr) => {
        const keep = [currentAddr, stored].find((a) => a && paired.some((d) => d.address === a));
        return keep ?? paired[0]?.address ?? "";
      });
    } catch (err) {
      if (!current()) return;
      setDevices(null);
      // Kept as the error, not its text, so a language change re-renders it
      // without listing the devices again.
      setListError(
        err instanceof NmeaError
          ? err
          : new NmeaError(err instanceof Error ? err.message : String(err)),
      );
      appendDiagnostic({
        category: "runtime",
        level: "warning",
        message: "GPS: could not list paired Bluetooth devices",
        detail: formatUnknown(err),
        source: "gps-tracking",
      });
    } finally {
      if (current()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    return () => {
      mountedRef.current = false;
    };
  }, [refresh]);

  const selected = devices?.find((d) => d.address === address) ?? null;

  const connectPaired = () => {
    if (!selected) return;
    try {
      window.localStorage.setItem(NMEA_BLUETOOTH_DEVICE_STORAGE_KEY, selected.address);
    } catch {
      // Best-effort; the user just picks the receiver again next time.
    }
    onConnect({
      address: selected.address,
      name: selected.name,
      transport: selected.type === "le" ? "ble" : "spp",
    });
  };

  const scanAndroidBle = useCallback(() => scanAndroidBleDevices(), []);

  return (
    <div className="space-y-2 rounded-md border p-2">
      <Label htmlFor="gps-nmea-bt-device" className="text-xs font-normal text-muted-foreground">
        {t("gps.nmeaPairedDevice")}
      </Label>
      <div className="flex gap-2">
        <Select
          id="gps-nmea-bt-device"
          className="min-w-0 flex-1"
          value={address}
          disabled={loading || !devices?.length}
          onChange={(e) => setAddress(e.target.value)}
        >
          {devices?.length ? (
            devices.map((d) => (
              <option key={d.address} value={d.address}>
                {d.type === "le" ? t("gps.nmeaDeviceBle", { name: d.name }) : d.name}
              </option>
            ))
          ) : (
            <option value="">
              {loading ? t("gps.nmeaLoadingDevices") : t("gps.nmeaNoPairedDevices")}
            </option>
          )}
        </Select>
        <Button
          size="icon"
          variant="outline"
          disabled={loading}
          onClick={() => void refresh()}
          aria-label={t("gps.nmeaRefreshDevices")}
          title={t("gps.nmeaRefreshDevices")}
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!selected || disabled} onClick={connectPaired}>
          <Bluetooth className="me-1 h-3.5 w-3.5" />
          {connecting ? t("gps.nmeaConnecting") : t("gps.nmeaConnectReceiver")}
        </Button>
      </div>
      {listError && <p className="text-xs text-destructive">{nmeaErrorText(listError, t)}</p>}
      <div className="border-t pt-2">
        <BleScannerSection
          scan={scanAndroidBle}
          connecting={connecting}
          disabled={disabled}
          onConnect={(device) =>
            onConnect({ address: device.address, name: device.name, transport: "ble" })
          }
        />
      </div>
      <p className="text-xs text-muted-foreground">{t("gps.nmeaAndroidBluetoothHint")}</p>
    </div>
  );
}

interface DesktopBleControlsProps {
  connecting: boolean;
  disabled: boolean;
  onConnect: (device: ScannedBleDevice) => void;
}

/**
 * Bluetooth LE receiver scanner for the desktop Tauri app (issue #3827).
 * Hidden in Mac App Store builds where `btleplug` is compiled out.
 */
export function DesktopBleControls({ connecting, disabled, onConnect }: DesktopBleControlsProps) {
  const { t } = useTranslation();
  const scanDesktopBle = useCallback(() => scanDesktopBleDevices(), []);

  return (
    <div className="space-y-2 rounded-md border p-2">
      <div className="text-sm font-medium">{t("gps.nmeaBleTitle")}</div>
      <BleScannerSection
        scan={scanDesktopBle}
        connecting={connecting}
        disabled={disabled}
        onConnect={onConnect}
      />
      <p className="text-xs text-muted-foreground">{t("gps.nmeaBleHint")}</p>
    </div>
  );
}
