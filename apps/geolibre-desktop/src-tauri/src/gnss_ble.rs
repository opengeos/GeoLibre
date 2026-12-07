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
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use btleplug::api::{
    Central, CharPropFlags, Characteristic, Manager as _, Peripheral as _, ScanFilter, WriteType,
};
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
/// Bound on waiting for BLE unsubscribe/disconnect teardown on disconnect or exit.
const DISCONNECT_TIMEOUT: Duration = Duration::from_secs(2);
/// Initial RX credits granted to credit-controlled u-blox SPS receivers and
/// packet threshold before replenishing credits.
const UBLOX_SPS_INITIAL_CREDITS: u8 = 16;
const UBLOX_SPS_CREDIT_REFILL: u8 = 8;

/// One known BLE serial-bridge profile used by GNSS receivers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BleNmeaProfile {
    pub label: &'static str,
    pub service_uuid: Uuid,
    pub notify_uuid: Uuid,
    /// Optional flow-control Credits characteristic (used by u-blox SPS).
    pub credits_uuid: Option<Uuid>,
}

/// Matches `BLE_NMEA_SERVICES` in `nmea-source.ts` and `BLE_NMEA_PROFILES` in
/// the Android plugin.
pub(crate) const BLE_NMEA_PROFILES: &[BleNmeaProfile] = &[
    BleNmeaProfile {
        label: "Nordic UART",
        service_uuid: Uuid::from_u128(0x6e400001_b5a3_f393_e0a9_e50e24dcca9e),
        notify_uuid: Uuid::from_u128(0x6e400003_b5a3_f393_e0a9_e50e24dcca9e),
        credits_uuid: None,
    },
    BleNmeaProfile {
        label: "u-blox SPS",
        service_uuid: Uuid::from_u128(0x2456e1b9_26e2_8f83_e744_f34f01e9d701),
        notify_uuid: Uuid::from_u128(0x2456e1b9_26e2_8f83_e744_f34f01e9d703),
        credits_uuid: Some(Uuid::from_u128(0x2456e1b9_26e2_8f83_e744_f34f01e9d704)),
    },
    BleNmeaProfile {
        label: "HM-10 serial",
        service_uuid: Uuid::from_u128(0x0000ffe0_0000_1000_8000_00805f9b34fb),
        notify_uuid: Uuid::from_u128(0x0000ffe1_0000_1000_8000_00805f9b34fb),
        credits_uuid: None,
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

/// Completion handle for an active BLE stream task so callers (disconnect or
/// app exit) can wait for `unsubscribe()` and `disconnect()` to finish.
struct ActiveBleConnection {
    shutdown_tx: watch::Sender<bool>,
    done_rx: watch::Receiver<bool>,
    done_sync: Arc<(Mutex<bool>, Condvar)>,
}

/// Managed Tauri state for desktop BLE scanning and active notification streams.
#[derive(Default)]
pub struct GnssBleState {
    /// Initialized once and reused across scans so active `Peripheral` handles
    /// stay valid on CoreBluetooth / WinRT even if the user rescans while streaming.
    manager: tokio::sync::Mutex<Option<Arc<Manager>>>,
    discovered: Mutex<HashMap<String, Peripheral>>,
    connections: Arc<Mutex<HashMap<u32, ActiveBleConnection>>>,
    next_id: AtomicU32,
    scanning: AtomicBool,
    connecting: AtomicBool,
}

impl GnssBleState {
    pub fn shutdown_all(&self) {
        let active: Vec<ActiveBleConnection> = match self.connections.lock() {
            Ok(mut map) => map.drain().map(|(_, conn)| conn).collect(),
            Err(_) => Vec::new(),
        };
        for conn in &active {
            let _ = conn.shutdown_tx.send(true);
        }
        let deadline = Instant::now() + DISCONNECT_TIMEOUT;
        for conn in &active {
            let (lock, cvar) = &*conn.done_sync;
            if let Ok(mut done) = lock.lock() {
                while !*done {
                    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    let Ok((guard, _)) = cvar.wait_timeout(done, remaining) else {
                        break;
                    };
                    done = guard;
                }
            }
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
pub(crate) fn match_ble_profile(
    characteristics: &[(Uuid, Uuid)],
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
) -> Option<(
    &'static BleNmeaProfile,
    Characteristic,
    Option<Characteristic>,
)> {
    let pairs: Vec<(Uuid, Uuid)> = characteristics
        .iter()
        .map(|c| (c.service_uuid, c.uuid))
        .collect();
    let profile = match_ble_profile(&pairs)?;
    let ch = characteristics
        .iter()
        .find(|c| c.service_uuid == profile.service_uuid && c.uuid == profile.notify_uuid)?
        .clone();
    let credits = profile.credits_uuid.and_then(|credits_uuid| {
        characteristics
            .iter()
            .find(|c| c.service_uuid == profile.service_uuid && c.uuid == credits_uuid)
            .cloned()
    });
    Some((profile, ch, credits))
}

fn credits_write_type(ch: &Characteristic) -> WriteType {
    if ch
        .properties
        .contains(CharPropFlags::WRITE_WITHOUT_RESPONSE)
    {
        WriteType::WithoutResponse
    } else {
        WriteType::WithResponse
    }
}

async fn disconnect_best_effort(peripheral: &Peripheral) {
    let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, peripheral.disconnect()).await;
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
            format!(
                "Bluetooth LE operation timed out after {} s.",
                dur.as_secs()
            ),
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

    let manager = {
        let mut guard = state.manager.lock().await;
        if let Some(existing) = guard.as_ref() {
            Arc::clone(existing)
        } else {
            let created = Arc::new(Manager::new().await.map_err(map_btleplug_error)?);
            *guard = Some(Arc::clone(&created));
            created
        }
    };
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

    let handshake = tokio::time::timeout(CONNECT_TIMEOUT, async {
        peripheral.connect().await?;
        peripheral.discover_services().await
    })
    .await;
    match handshake {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            disconnect_best_effort(&peripheral).await;
            return Err(GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Could not connect to {display_name}: {err}"),
            ));
        }
        Err(_) => {
            disconnect_best_effort(&peripheral).await;
            return Err(GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Timed out connecting to {display_name}."),
            ));
        }
    }

    let chars = peripheral.characteristics();
    let Some((profile, notify_char, credits_char)) = find_notify_characteristic(&chars) else {
        disconnect_best_effort(&peripheral).await;
        return Err(GnssNativeError::new(
            "UNSUPPORTED_DEVICE",
            format!("No known NMEA service on {display_name}."),
        ));
    };

    // Open the notification stream and finish GATT subscriptions under the
    // connection timeout so a stalled receiver cannot hold `state.connecting`.
    let gatt_setup = async {
        let notifications = peripheral.notifications().await.map_err(|err| {
            GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Could not open notification stream: {err}"),
            )
        })?;

        // Per u-blox SPS Figure 5, Credits CCCD must be enabled BEFORE FIFO CCCD
        // on unbonded receivers so the server selects credit-controlled mode.
        if let Some(ref credits) = credits_char {
            peripheral.subscribe(credits).await.map_err(|err| {
                GnssNativeError::new(
                    "CONNECT_FAILED",
                    format!("Could not subscribe to u-blox SPS credits: {err}"),
                )
            })?;
        }

        if let Err(err) = peripheral.subscribe(&notify_char).await {
            if let Some(ref credits) = credits_char {
                let _ = peripheral.unsubscribe(credits).await;
            }
            return Err(GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Could not subscribe to NMEA notifications: {err}"),
            ));
        }

        if let Some(ref credits) = credits_char {
            if let Err(err) = peripheral
                .write(
                    credits,
                    &[UBLOX_SPS_INITIAL_CREDITS],
                    credits_write_type(credits),
                )
                .await
            {
                let _ = peripheral.unsubscribe(&notify_char).await;
                let _ = peripheral.unsubscribe(credits).await;
                return Err(GnssNativeError::new(
                    "CONNECT_FAILED",
                    format!("Could not grant initial u-blox SPS credits: {err}"),
                ));
            }
        }
        Ok(notifications)
    };

    let mut notifications = match tokio::time::timeout(CONNECT_TIMEOUT, gatt_setup).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(err)) => {
            disconnect_best_effort(&peripheral).await;
            return Err(err);
        }
        Err(_) => {
            disconnect_best_effort(&peripheral).await;
            return Err(GnssNativeError::new(
                "CONNECT_TIMEOUT",
                format!("Timed out configuring GATT notifications on {display_name}."),
            ));
        }
    };

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
    let (done_tx, done_rx) = watch::channel(false);
    let done_sync = Arc::new((Mutex::new(false), Condvar::new()));
    let inserted = match state.connections.lock() {
        Ok(mut map) => {
            map.insert(
                id,
                ActiveBleConnection {
                    shutdown_tx,
                    done_rx,
                    done_sync: Arc::clone(&done_sync),
                },
            );
            true
        }
        Err(_) => false,
    };
    if !inserted {
        if let Some(ref credits) = credits_char {
            let _ = peripheral.unsubscribe(credits).await;
        }
        let _ = peripheral.unsubscribe(&notify_char).await;
        disconnect_best_effort(&peripheral).await;
        return Err(GnssNativeError::new("FAILED", "BLE state lock poisoned."));
    }

    let notify_uuid = notify_char.uuid;
    let credits_uuid = credits_char.as_ref().map(|c| c.uuid);
    let connections = Arc::clone(&state.connections);
    tauri::async_runtime::spawn(async move {
        let mut user_closed = false;
        let mut failure: Option<String> = None;
        let mut sps_packets_since_refill: u8 = 0;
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
                            if Some(notif.uuid) == credits_uuid {
                                // Per u-blox SPS spec, 0xFF (-1) closes/rejects the session.
                                if notif.value.first() == Some(&0xFF) {
                                    failure = Some("The u-blox SPS receiver closed the session.".to_string());
                                    break;
                                }
                                continue;
                            }
                            if notif.uuid != notify_uuid || notif.value.is_empty() {
                                continue;
                            }
                            if let Some(ref credits) = credits_char {
                                sps_packets_since_refill = sps_packets_since_refill.saturating_add(1);
                                if sps_packets_since_refill >= UBLOX_SPS_CREDIT_REFILL {
                                    sps_packets_since_refill = 0;
                                    match tokio::time::timeout(
                                        DISCONNECT_TIMEOUT,
                                        peripheral.write(
                                            credits,
                                            &[UBLOX_SPS_CREDIT_REFILL],
                                            credits_write_type(credits),
                                        ),
                                    )
                                    .await
                                    {
                                        Ok(Ok(())) => {}
                                        Ok(Err(err)) => {
                                            failure = Some(format!("Failed to replenish u-blox SPS credits: {err}"));
                                            break;
                                        }
                                        Err(_) => {
                                            failure = Some("Timed out replenishing u-blox SPS credits.".to_string());
                                            break;
                                        }
                                    }
                                }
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
        if let Some(ref credits) = credits_char {
            let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, peripheral.unsubscribe(credits)).await;
        }
        let _ =
            tokio::time::timeout(DISCONNECT_TIMEOUT, peripheral.unsubscribe(&notify_char)).await;
        disconnect_best_effort(&peripheral).await;
        if let Ok(mut map) = connections.lock() {
            map.remove(&id);
        }
        let _ = done_tx.send(true);
        let (lock, cvar) = &*done_sync;
        if let Ok(mut done) = lock.lock() {
            *done = true;
            cvar.notify_all();
        }
        if !user_closed {
            let _ = channel.send(GnssStreamEvent::Closed { error: failure });
        }
    });

    Ok(BleConnectedInfo {
        id,
        name: format!("{display_name} ({})", profile.label),
        service_label: profile.label.to_string(),
    })
}

/// Disconnect an active desktop BLE GNSS connection and wait (bounded) for the
/// underlying peripheral link to be released so an immediate reconnect cannot race.
#[tauri::command]
pub async fn gnss_ble_disconnect(
    state: tauri::State<'_, GnssBleState>,
    id: u32,
) -> Result<(), String> {
    let conn = state
        .connections
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&id));
    if let Some(mut conn) = conn {
        let _ = conn.shutdown_tx.send(true);
        if !*conn.done_rx.borrow() {
            let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, conn.done_rx.changed()).await;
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
