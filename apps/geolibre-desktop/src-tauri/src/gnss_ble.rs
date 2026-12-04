//! Native Bluetooth Low Energy GNSS receiver transport for the desktop app
//! (GeoLibre#3827).
//!
//! WebView2 (Windows) and WebKitGTK (Linux) have no Web Bluetooth API, and
//! WKWebView (macOS) does not expose it either. This module uses `btleplug` to
//! scan for BLE receivers advertising known NMEA serial services (Nordic UART,
//! u-blox SPS, HM-10), connect to a discovered peripheral, subscribe to its
//! notification characteristic, and stream bytes over a Tauri `Channel` in the
//! exact same format as `gnss_tcp` and the Android Bluetooth plugin.
//!
//! Compiled out of the Mac App Store (`mas`) build via the `desktop-ble` Cargo
//! feature so no Bluetooth sandbox entitlement is required there.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use btleplug::api::{Central, Characteristic, Manager as _, Peripheral as _, ScanFilter};
use btleplug::platform::{Manager, Peripheral};
use futures_util::StreamExt;
use serde::Serialize;
use tauri::ipc::Channel;
use tokio::sync::watch;
use uuid::Uuid;

use crate::gnss_tcp::{encode_iso_8859_1, GnssNativeError, GnssStreamEvent};

/// Default and bounds for a desktop BLE scan window.
const DEFAULT_SCAN_MS: u64 = 5_000;
const MIN_SCAN_MS: u64 = 1_000;
const MAX_SCAN_MS: u64 = 15_000;
/// Bound on connecting and discovering services on a BLE peripheral.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// One known BLE serial-bridge profile used by GNSS receivers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BleNmeaProfile {
    pub label: &'static str,
    pub service_uuid: Uuid,
    pub notify_uuid: Uuid,
}

/// Matches `BLE_NMEA_SERVICES` in `nmea-source.ts` and `BLE_NMEA_PROFILES` in
/// the Android plugin.
pub(crate) const BLE_NMEA_PROFILES: &[BleNmeaProfile] = &[
    BleNmeaProfile {
        label: "Nordic UART",
        service_uuid: Uuid::from_u128(0x6e400001_b5a3_f393_e0a9_e50e24dcca9e),
        notify_uuid: Uuid::from_u128(0x6e400003_b5a3_f393_e0a9_e50e24dcca9e),
    },
    BleNmeaProfile {
        label: "u-blox SPS",
        service_uuid: Uuid::from_u128(0x2456e1b9_26e2_8f83_e744_f34f01e9d701),
        notify_uuid: Uuid::from_u128(0x2456e1b9_26e2_8f83_e744_f34f01e9d703),
    },
    BleNmeaProfile {
        label: "HM-10 serial",
        service_uuid: Uuid::from_u128(0x0000ffe0_0000_1000_8000_00805f9b34fb),
        notify_uuid: Uuid::from_u128(0x0000ffe1_0000_1000_8000_00805f9b34fb),
    },
];

/// One BLE GNSS receiver returned by [`gnss_ble_scan`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedBleDevice {
    pub address: String,
    pub name: String,
    pub rssi: i16,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BleScanResult {
    pub devices: Vec<ScannedBleDevice>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BleConnectedInfo {
    pub id: u32,
    pub name: String,
    pub service_label: String,
}

/// Managed Tauri state for desktop BLE scanning and active notification streams.
#[derive(Default)]
pub struct GnssBleState {
    discovered: Mutex<HashMap<String, Peripheral>>,
    connections: Arc<Mutex<HashMap<u32, watch::Sender<bool>>>>,
    next_id: AtomicU32,
    scanning: AtomicBool,
    connecting: AtomicBool,
}

impl GnssBleState {
    pub fn shutdown_all(&self) {
        let senders: Vec<watch::Sender<bool>> = match self.connections.lock() {
            Ok(mut map) => map.drain().map(|(_, tx)| tx).collect(),
            Err(_) => Vec::new(),
        };
        for tx in senders {
            let _ = tx.send(true);
        }
    }
}

/// Reset an `AtomicBool` flag when leaving scope.
struct FlagGuard<'a>(&'a AtomicBool);
impl Drop for FlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub(crate) fn is_nmea_service_uuid(uuid: &Uuid) -> bool {
    BLE_NMEA_PROFILES.iter().any(|p| &p.service_uuid == uuid)
}

/// Pick the highest-priority known NMEA profile whose service and notify
/// characteristic exist in `characteristics`.
pub(crate) fn match_ble_profile<'a>(
    characteristics: &'a [(Uuid, Uuid)],
) -> Option<&'static BleNmeaProfile> {
    for profile in BLE_NMEA_PROFILES {
        if characteristics
            .iter()
            .any(|(svc, ch)| *svc == profile.service_uuid && *ch == profile.notify_uuid)
        {
            return Some(profile);
        }
    }
    None
}

fn find_notify_characteristic(
    characteristics: &BTreeSet<Characteristic>,
) -> Option<(&'static BleNmeaProfile, Characteristic)> {
    let pairs: Vec<(Uuid, Uuid)> = characteristics
        .iter()
        .map(|c| (c.service_uuid, c.uuid))
        .collect();
    let profile = match_ble_profile(&pairs)?;
    let ch = characteristics
        .iter()
        .find(|c| c.service_uuid == profile.service_uuid && c.uuid == profile.notify_uuid)?
        .clone();
    Some((profile, ch))
}

fn map_btleplug_error(err: btleplug::Error) -> GnssNativeError {
    match err {
        btleplug::Error::PermissionDenied => {
            GnssNativeError::new("PERMISSION_DENIED", "Bluetooth permission was denied.")
        }
        btleplug::Error::NotSupported(msg) => GnssNativeError::new("UNAVAILABLE", msg),
        btleplug::Error::DeviceNotFound => {
            GnssNativeError::new("NOT_FOUND", "The Bluetooth LE device was not found.")
        }
        btleplug::Error::TimedOut(dur) => GnssNativeError::new(
            "CONNECT_FAILED",
            format!("Bluetooth LE operation timed out after {} s.", dur.as_secs()),
        ),
        other => {
            let text = other.to_string();
            let lower = text.to_lowercase();
            if lower.contains("powered off") || lower.contains("disabled") {
                GnssNativeError::new("DISABLED", text)
            } else if lower.contains("permission") || lower.contains("unauthorized") {
                GnssNativeError::new("PERMISSION_DENIED", text)
            } else {
                GnssNativeError::new("FAILED", text)
            }
        }
    }
}

/// Scan for nearby BLE GNSS receivers advertising a known NMEA service UUID.
#[tauri::command]
pub async fn gnss_ble_scan(
    state: tauri::State<'_, GnssBleState>,
    duration_ms: Option<u64>,
) -> Result<BleScanResult, GnssNativeError> {
    if state
        .scanning
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(GnssNativeError::new(
            "BUSY",
            "A Bluetooth LE scan is already running.",
        ));
    }
    let _guard = FlagGuard(&state.scanning);

    let manager = Manager::new().await.map_err(map_btleplug_error)?;
    let adapters = manager.adapters().await.map_err(map_btleplug_error)?;
    let adapter = adapters.into_iter().next().ok_or_else(|| {
        GnssNativeError::new("UNAVAILABLE", "This device has no Bluetooth adapter.")
    })?;

    let services: Vec<Uuid> = BLE_NMEA_PROFILES.iter().map(|p| p.service_uuid).collect();
    adapter
        .start_scan(ScanFilter { services })
        .await
        .map_err(map_btleplug_error)?;

    let window = Duration::from_millis(
        duration_ms
            .unwrap_or(DEFAULT_SCAN_MS)
            .clamp(MIN_SCAN_MS, MAX_SCAN_MS),
    );
    tokio::time::sleep(window).await;
    let _ = adapter.stop_scan().await;

    let peripherals = adapter.peripherals().await.map_err(map_btleplug_error)?;
    let mut devices = Vec::new();
    let mut cached = HashMap::new();

    for peripheral in peripherals {
        let Ok(Some(props)) = peripheral.properties().await else {
            continue;
        };
        if !props.services.iter().any(is_nmea_service_uuid) {
            continue;
        }
        let id = peripheral.id().to_string();
        let name = props
            .local_name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| id.clone());
        let rssi = props.rssi.unwrap_or(-127);
        cached.insert(id.clone(), peripheral);
        devices.push(ScannedBleDevice {
            address: id,
            name,
            rssi,
        });
    }

    devices.sort_by(|a, b| {
        b.rssi
            .cmp(&a.rssi)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    if let Ok(mut discovered) = state.discovered.lock() {
        *discovered = cached;
    }

    Ok(BleScanResult { devices })
}

/// Connect to a BLE GNSS receiver discovered by [`gnss_ble_scan`] and stream
/// its notifications over `channel`.
#[tauri::command]
pub async fn gnss_ble_connect(
    state: tauri::State<'_, GnssBleState>,
    address: String,
    channel: Channel<GnssStreamEvent>,
) -> Result<BleConnectedInfo, GnssNativeError> {
    if state
        .connecting
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(GnssNativeError::new(
            "BUSY",
            "Another receiver is already connecting.",
        ));
    }
    let _guard = FlagGuard(&state.connecting);

    let peripheral = {
        let discovered = state
            .discovered
            .lock()
            .map_err(|_| GnssNativeError::new("FAILED", "BLE state lock poisoned."))?;
        discovered.get(&address).cloned()
    }
    .ok_or_else(|| {
        GnssNativeError::new(
            "NOT_FOUND",
            "Receiver not found. Scan for BLE receivers first.",
        )
    })?;

    let display_name = peripheral
        .properties()
        .await
        .ok()
        .flatten()
        .and_then(|p| p.local_name)
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| address.clone());

    tokio::time::timeout(CONNECT_TIMEOUT, async {
        peripheral.connect().await?;
        peripheral.discover_services().await
    })
    .await
    .map_err(|_| {
        GnssNativeError::new(
            "CONNECT_FAILED",
            format!("Timed out connecting to {display_name}."),
        )
    })?
    .map_err(|err| {
        let _ = err;
        GnssNativeError::new(
            "CONNECT_FAILED",
            format!("Could not connect to {display_name}."),
        )
    })?;

    let chars = peripheral.characteristics();
    let Some((profile, notify_char)) = find_notify_characteristic(&chars) else {
        let _ = peripheral.disconnect().await;
        return Err(GnssNativeError::new(
            "UNSUPPORTED_DEVICE",
            format!("No known NMEA service on {display_name}."),
        ));
    };

    if let Err(err) = peripheral.subscribe(&notify_char).await {
        let _ = peripheral.disconnect().await;
        return Err(GnssNativeError::new(
            "CONNECT_FAILED",
            format!("Could not subscribe to NMEA notifications: {err}"),
        ));
    }

    let mut notifications = match peripheral.notifications().await {
        Ok(stream) => stream,
        Err(err) => {
            let _ = peripheral.disconnect().await;
            return Err(GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Could not open notification stream: {err}"),
            ));
        }
    };

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    {
        let mut map = state
            .connections
            .lock()
            .map_err(|_| GnssNativeError::new("FAILED", "BLE state lock poisoned."))?;
        map.insert(id, shutdown_tx);
    }

    let notify_uuid = notify_char.uuid;
    let connections = Arc::clone(&state.connections);
    tauri::async_runtime::spawn(async move {
        let mut user_closed = false;
        loop {
            if *shutdown_rx.borrow() {
                user_closed = true;
                break;
            }
            tokio::select! {
                biased;
                _ = shutdown_rx.changed() => {
                    user_closed = true;
                    break;
                }
                item = notifications.next() => {
                    match item {
                        Some(notif) => {
                            if notif.uuid != notify_uuid || notif.value.is_empty() {
                                continue;
                            }
                            if channel
                                .send(GnssStreamEvent::Data {
                                    data: encode_iso_8859_1(&notif.value),
                                })
                                .is_err()
                            {
                                user_closed = true;
                                break;
                            }
                        }
                        None => break,
                    }
                }
            }
        }
        let _ = peripheral.unsubscribe(&notify_char).await;
        let _ = peripheral.disconnect().await;
        if let Ok(mut map) = connections.lock() {
            map.remove(&id);
        }
        if !user_closed {
            let _ = channel.send(GnssStreamEvent::Closed { error: None });
        }
    });

    Ok(BleConnectedInfo {
        id,
        name: format!("{display_name} ({})", profile.label),
        service_label: profile.label.to_string(),
    })
}

/// Disconnect an active desktop BLE GNSS connection.
#[tauri::command]
pub fn gnss_ble_disconnect(state: tauri::State<'_, GnssBleState>, id: u32) -> Result<(), String> {
    if let Ok(mut map) = state.connections.lock() {
        if let Some(tx) = map.remove(&id) {
            let _ = tx.send(true);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_ble_profiles_in_priority_order() {
        let nus = &BLE_NMEA_PROFILES[0];
        let ublox = &BLE_NMEA_PROFILES[1];
        let hm10 = &BLE_NMEA_PROFILES[2];

        let both = vec![
            (hm10.service_uuid, hm10.notify_uuid),
            (nus.service_uuid, nus.notify_uuid),
        ];
        assert_eq!(match_ble_profile(&both).unwrap().label, "Nordic UART");

        let only_ublox = vec![(ublox.service_uuid, ublox.notify_uuid)];
        assert_eq!(match_ble_profile(&only_ublox).unwrap().label, "u-blox SPS");

        let only_hm10 = vec![(hm10.service_uuid, hm10.notify_uuid)];
        assert_eq!(match_ble_profile(&only_hm10).unwrap().label, "HM-10 serial");

        let wrong_char = vec![(
            nus.service_uuid,
            Uuid::from_u128(0x6e400002_b5a3_f393_e0a9_e50e24dcca9e),
        )];
        assert!(match_ble_profile(&wrong_char).is_none());
    }

    #[test]
    fn recognizes_nmea_service_uuids() {
        assert!(is_nmea_service_uuid(&BLE_NMEA_PROFILES[0].service_uuid));
        assert!(is_nmea_service_uuid(&BLE_NMEA_PROFILES[1].service_uuid));
        assert!(is_nmea_service_uuid(&BLE_NMEA_PROFILES[2].service_uuid));
        assert!(!is_nmea_service_uuid(&Uuid::nil()));
    }
}
