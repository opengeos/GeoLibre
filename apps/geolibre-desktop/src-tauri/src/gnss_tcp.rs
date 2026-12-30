//! Native TCP client NMEA transport for GPS Tracking (GeoLibre#3828).
//!
//! Connects to a local or LAN TCP server that streams NMEA 0183 sentences
//! (e.g. a phone receiver relay app on `127.0.0.1`, `gpsd` on port 2947,
//! RTKLIB `str2str` / RTKNAVI, or a network GNSS receiver) and forwards
//! received bytes to the webview over a Tauri `Channel`, where `nmea.ts`
//! parses them like any other NMEA transport.
//!
//! Outbound connections only: no listening socket is bound, so this runs on
//! every Tauri target (Windows, macOS including Mac App Store, Linux, Android,
//! iOS). The client never writes user-supplied bytes to the socket; when `gpsd`
//! mode is requested it sends only the fixed `?WATCH` command below.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{lookup_host, TcpStream};
use tokio::sync::{watch, Semaphore};

use crate::guarded_http::{is_disallowed_ip, SSRF_BLOCKED_MESSAGE};

/// Bound on establishing the TCP connection.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Silence bound on an open stream; a stalled half-open socket closes instead
/// of leaving the UI believing positions are still live.
const READ_TIMEOUT: Duration = Duration::from_secs(30);
/// Bytes per socket read; NMEA at 10 Hz is well under this per read.
const READ_BUFFER_BYTES: usize = 4096;
/// Upper bound on concurrent open TCP NMEA streams.
const MAX_TCP_CONNECTIONS: usize = 4;
/// Fixed gpsd watch command requesting raw NMEA sentences.
const GPSD_WATCH_CMD: &[u8] = b"?WATCH={\"enable\":true,\"nmea\":true}\n";

/// One message pushed over a native GNSS transport's Tauri `Channel`.
/// Shared by both `gnss_tcp` and `gnss_ble` and matching the Android plugin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum GnssStreamEvent {
    Data {
        data: String,
    },
    Closed {
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

/// Structured command error serialized as `{ code, message }` so `nmea-source.ts`
/// maps recognized failures to localized messages.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GnssNativeError {
    pub code: &'static str,
    pub message: String,
}

impl GnssNativeError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Metadata returned when a TCP NMEA connection succeeds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TcpConnectedInfo {
    pub id: u32,
    pub label: String,
}

/// Managed Tauri state tracking open TCP NMEA streams so they can be closed on
/// disconnect or app exit.
pub struct GnssTcpState {
    connections: Arc<Mutex<HashMap<u32, watch::Sender<bool>>>>,
    slots: Arc<Semaphore>,
    next_id: AtomicU32,
}

impl Default for GnssTcpState {
    fn default() -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
            slots: Arc::new(Semaphore::new(MAX_TCP_CONNECTIONS)),
            next_id: AtomicU32::new(0),
        }
    }
}

impl GnssTcpState {
    /// Signal every live TCP NMEA pump to shut down cleanly (used on app exit).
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

/// Validated TCP endpoint ready to dial.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ValidatedTcpTarget {
    /// Host without IPv6 brackets, suitable for `TcpStream::connect((host, port))`.
    pub dial_host: String,
    pub port: u16,
    /// Display label (`host:port` or `[ipv6]:port`).
    pub label: String,
}

/// Validate host and port before opening a socket.
pub(crate) fn validate_tcp_target(
    host: &str,
    port: u16,
) -> Result<ValidatedTcpTarget, GnssNativeError> {
    let trimmed = host.trim();
    if trimmed.is_empty() {
        return Err(GnssNativeError::new(
            "INVALID_CONFIG",
            "Enter a TCP host or IP address.",
        ));
    }
    if port == 0 {
        return Err(GnssNativeError::new(
            "INVALID_CONFIG",
            "Enter a port between 1 and 65535.",
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(GnssNativeError::new(
            "INVALID_CONFIG",
            "The TCP host cannot contain spaces or control characters.",
        ));
    }
    let (dial_host, label) = if trimmed.starts_with('[') && trimmed.ends_with(']') {
        let inner = &trimmed[1..trimmed.len() - 1];
        if inner.is_empty() || inner.contains('[') || inner.contains(']') {
            return Err(GnssNativeError::new(
                "INVALID_CONFIG",
                "Enter a valid host or bracketed IPv6 address.",
            ));
        }
        (inner.to_string(), format!("{trimmed}:{port}"))
    } else if trimmed.contains(':') {
        return Err(GnssNativeError::new(
            "INVALID_CONFIG",
            "Put brackets around an IPv6 address, e.g. [::1].",
        ));
    } else {
        (trimmed.to_string(), format!("{trimmed}:{port}"))
    };
    crate::network_policy::check_host(&dial_host, port)
        .map_err(|message| GnssNativeError::new("BLOCKED", message))?;
    Ok(ValidatedTcpTarget {
        dial_host,
        port,
        label,
    })
}

/// Encode raw bytes as ISO-8859-1 (one Unicode scalar per byte) so interleaved
/// binary RTCM/UBX frames never corrupt surrounding NMEA sentences.
pub(crate) fn encode_iso_8859_1(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| char::from(b)).collect()
}

/// Resolve `target` and reject any address blocked by the SSRF guard
/// (link-local, cloud metadata, unspecified, multicast). Loopback and LAN
/// hosts stay allowed for local relay apps, `gpsd`, and LAN receivers.
async fn resolve_allowed_addrs(
    target: &ValidatedTcpTarget,
    connect_timeout: Duration,
) -> Result<Vec<SocketAddr>, GnssNativeError> {
    if let Ok(ip) = target.dial_host.parse::<std::net::IpAddr>() {
        if is_disallowed_ip(ip) {
            return Err(GnssNativeError::new(
                "INVALID_CONFIG",
                SSRF_BLOCKED_MESSAGE,
            ));
        }
        return Ok(vec![SocketAddr::new(ip, target.port)]);
    }

    let addrs: Vec<SocketAddr> = tokio::time::timeout(
        connect_timeout,
        lookup_host((target.dial_host.as_str(), target.port)),
    )
    .await
    .map_err(|_| {
        GnssNativeError::new(
            "TIMEOUT",
            format!("Timed out resolving {}.", target.label),
        )
    })?
    .map_err(|err| {
        GnssNativeError::new(
            "CONNECT_FAILED",
            format!("Could not resolve {}: {err}", target.label),
        )
    })?
    .collect();

    if addrs.is_empty() {
        return Err(GnssNativeError::new(
            "CONNECT_FAILED",
            format!("Could not resolve {}.", target.label),
        ));
    }
    if addrs.iter().any(|addr| is_disallowed_ip(addr.ip())) {
        return Err(GnssNativeError::new(
            "INVALID_CONFIG",
            SSRF_BLOCKED_MESSAGE,
        ));
    }
    Ok(addrs)
}

/// Open a TCP NMEA connection, send the optional `gpsd` watch command, and
/// return the live stream ready to pump.
async fn open_tcp_stream(
    target: &ValidatedTcpTarget,
    gpsd: bool,
    connect_timeout: Duration,
) -> Result<TcpStream, GnssNativeError> {
    let addrs = resolve_allowed_addrs(target, connect_timeout).await?;
    // Connect directly to the vetted SocketAddrs to prevent DNS rebinding
    // between the SSRF check and dialing.
    let mut stream = tokio::time::timeout(connect_timeout, TcpStream::connect(addrs.as_slice()))
        .await
        .map_err(|_| {
            GnssNativeError::new(
                "TIMEOUT",
                format!("Timed out connecting to {}.", target.label),
            )
        })?
        .map_err(|err| {
            GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Could not connect to {}: {err}", target.label),
            )
        })?;

    if gpsd {
        tokio::time::timeout(connect_timeout, async {
            stream.write_all(GPSD_WATCH_CMD).await?;
            stream.flush().await
        })
        .await
        .map_err(|_| {
            GnssNativeError::new(
                "TIMEOUT",
                format!("Timed out initializing gpsd on {}.", target.label),
            )
        })?
        .map_err(|err| {
            GnssNativeError::new(
                "CONNECT_FAILED",
                format!("Could not send gpsd watch command to {}: {err}", target.label),
            )
        })?;
    }

    Ok(stream)
}

/// Pump bytes from `stream` into `emit` until the peer closes, `read_timeout`
/// elapses, `shutdown_rx` fires, or `emit` returns `false`.
async fn pump_tcp_stream<F>(
    mut stream: TcpStream,
    mut shutdown_rx: watch::Receiver<bool>,
    read_timeout: Duration,
    emit: F,
) where
    F: Fn(GnssStreamEvent) -> bool,
{
    let mut buf = [0u8; READ_BUFFER_BYTES];
    let mut user_closed = false;
    let mut failure: Option<String> = None;

    loop {
        if *shutdown_rx.borrow() {
            user_closed = true;
            break;
        }
        tokio::select! {
            biased;
            changed = shutdown_rx.changed() => {
                // Sender either signaled true or was dropped on disconnect/exit.
                let _ = changed;
                user_closed = true;
                break;
            }
            read = tokio::time::timeout(read_timeout, stream.read(&mut buf)) => {
                match read {
                    Ok(Ok(0)) => break,
                    Ok(Ok(n)) => {
                        if !emit(GnssStreamEvent::Data {
                            data: encode_iso_8859_1(&buf[..n]),
                        }) {
                            user_closed = true;
                            break;
                        }
                    }
                    Ok(Err(err)) => {
                        failure = Some(err.to_string());
                        break;
                    }
                    Err(_) => {
                        failure = Some(format!(
                            "No NMEA data received from the TCP server for {} s.",
                            read_timeout.as_secs()
                        ));
                        break;
                    }
                }
            }
        }
    }

    let _ = stream.shutdown().await;
    if !user_closed {
        let _ = emit(GnssStreamEvent::Closed { error: failure });
    }
}

/// Connect to a TCP NMEA server and stream its bytes to `channel`.
#[tauri::command]
pub async fn gnss_tcp_connect(
    state: tauri::State<'_, GnssTcpState>,
    host: String,
    port: u16,
    gpsd: Option<bool>,
    channel: Channel<GnssStreamEvent>,
) -> Result<TcpConnectedInfo, GnssNativeError> {
    let target = validate_tcp_target(&host, port)?;
    let permit = Arc::clone(&state.slots)
        .try_acquire_owned()
        .map_err(|_| GnssNativeError::new("BUSY", "Too many open TCP GNSS connections."))?;

    let stream = open_tcp_stream(&target, gpsd.unwrap_or(false), CONNECT_TIMEOUT).await?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    {
        let mut map = state
            .connections
            .lock()
            .map_err(|_| GnssNativeError::new("FAILED", "TCP state lock poisoned."))?;
        map.insert(id, shutdown_tx);
    }

    let connections = Arc::clone(&state.connections);
    tauri::async_runtime::spawn(async move {
        let _permit = permit;
        pump_tcp_stream(stream, shutdown_rx, READ_TIMEOUT, move |event| {
            channel.send(event).is_ok()
        })
        .await;
        if let Ok(mut map) = connections.lock() {
            map.remove(&id);
        }
    });

    Ok(TcpConnectedInfo {
        id,
        label: target.label,
    })
}

/// Disconnect an active TCP NMEA connection. Safe to call if already closed.
#[tauri::command]
pub fn gnss_tcp_disconnect(state: tauri::State<'_, GnssTcpState>, id: u32) -> Result<(), String> {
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
    use tokio::net::TcpListener;

    #[test]
    fn validates_hosts_and_ports() {
        let ipv4 = validate_tcp_target(" 127.0.0.1 ", 2947).unwrap();
        assert_eq!(ipv4.dial_host, "127.0.0.1");
        assert_eq!(ipv4.label, "127.0.0.1:2947");

        let ipv6 = validate_tcp_target("[::1]", 10110).unwrap();
        assert_eq!(ipv6.dial_host, "::1");
        assert_eq!(ipv6.label, "[::1]:10110");

        assert_eq!(validate_tcp_target("", 2947).unwrap_err().code, "INVALID_CONFIG");
        assert_eq!(
            validate_tcp_target("127.0.0.1", 0).unwrap_err().code,
            "INVALID_CONFIG"
        );
        assert_eq!(
            validate_tcp_target("bad host", 2947).unwrap_err().code,
            "INVALID_CONFIG"
        );
        assert_eq!(
            validate_tcp_target("bad\r\nhost", 2947).unwrap_err().code,
            "INVALID_CONFIG"
        );
        assert_eq!(
            validate_tcp_target("::1", 2947).unwrap_err().code,
            "INVALID_CONFIG"
        );
    }

    #[test]
    fn encodes_iso_8859_1_without_loss() {
        let encoded = encode_iso_8859_1(&[0x24, 0xD3, 0xFF, 0x0A]);
        let chars: Vec<u32> = encoded.chars().map(u32::from).collect();
        assert_eq!(chars, vec![0x24, 0xD3, 0xFF, 0x0A]);
    }

    #[tokio::test]
    async fn streams_nmea_from_local_tcp_listener_and_reports_clean_eof() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let sample = "$GNGGA,174512.00,3557.5432,N,08355.1234,W,1,09,0.92,268.4,M,-33.2,M,,*62\r\n";

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            sock.write_all(&sample.as_bytes()[..20]).await.unwrap();
            sock.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(10)).await;
            sock.write_all(&sample.as_bytes()[20..]).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let target = validate_tcp_target("127.0.0.1", port).unwrap();
        let stream = open_tcp_stream(&target, false, Duration::from_secs(2))
            .await
            .unwrap();
        let (_tx, rx) = watch::channel(false);
        let events = Arc::new(Mutex::new(Vec::<GnssStreamEvent>::new()));
        let events_clone = Arc::clone(&events);

        pump_tcp_stream(stream, rx, Duration::from_secs(2), move |ev| {
            events_clone.lock().unwrap().push(ev);
            true
        })
        .await;
        server.await.unwrap();

        let recorded = events.lock().unwrap();
        let combined: String = recorded
            .iter()
            .filter_map(|e| match e {
                GnssStreamEvent::Data { data } => Some(data.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(combined, sample);
        assert_eq!(
            recorded.last(),
            Some(&GnssStreamEvent::Closed { error: None })
        );
    }

    #[tokio::test]
    async fn gpsd_mode_sends_watch_command_before_reading() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; GPSD_WATCH_CMD.len()];
            sock.read_exact(&mut buf).await.unwrap();
            assert_eq!(&buf, GPSD_WATCH_CMD);
            sock.write_all(b"$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47\r\n")
                .await
                .unwrap();
            sock.shutdown().await.unwrap();
        });

        let target = validate_tcp_target("127.0.0.1", port).unwrap();
        let stream = open_tcp_stream(&target, true, Duration::from_secs(2))
            .await
            .unwrap();
        let (_tx, rx) = watch::channel(false);
        let events = Arc::new(Mutex::new(Vec::<GnssStreamEvent>::new()));
        let events_clone = Arc::clone(&events);

        pump_tcp_stream(stream, rx, Duration::from_secs(2), move |ev| {
            events_clone.lock().unwrap().push(ev);
            true
        })
        .await;
        server.await.unwrap();

        let recorded = events.lock().unwrap();
        let combined: String = recorded
            .iter()
            .filter_map(|e| match e {
                GnssStreamEvent::Data { data } => Some(data.as_str()),
                _ => None,
            })
            .collect();
        assert!(combined.contains("$GPGGA"));
    }

    #[tokio::test]
    async fn blocks_link_local_and_metadata_targets() {
        for host in ["169.254.169.254", "[fe80::1]", "[fd00:ec2::254]", "0.0.0.0"] {
            let target = validate_tcp_target(host, 80).unwrap();
            let err = open_tcp_stream(&target, false, Duration::from_secs(1))
                .await
                .unwrap_err();
            assert_eq!(err.code, "INVALID_CONFIG", "expected SSRF block for {host}");
        }
    }

    #[tokio::test]
    async fn disconnect_signal_stops_pump_without_emitting_closed_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let _server = tokio::spawn(async move {
            let (_sock, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let target = validate_tcp_target("127.0.0.1", port).unwrap();
        let stream = open_tcp_stream(&target, false, Duration::from_secs(2))
            .await
            .unwrap();
        let (tx, rx) = watch::channel(false);
        let events = Arc::new(Mutex::new(Vec::<GnssStreamEvent>::new()));
        let events_clone = Arc::clone(&events);

        let pump = tokio::spawn(async move {
            pump_tcp_stream(stream, rx, Duration::from_secs(5), move |ev| {
                events_clone.lock().unwrap().push(ev);
                true
            })
            .await;
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        tx.send(true).unwrap();
        pump.await.unwrap();

        assert!(events.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn read_timeout_closes_stalled_connection_with_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let _server = tokio::spawn(async move {
            let (_sock, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
        });

        let target = validate_tcp_target("127.0.0.1", port).unwrap();
        let stream = open_tcp_stream(&target, false, Duration::from_secs(2))
            .await
            .unwrap();
        let (_tx, rx) = watch::channel(false);
        let events = Arc::new(Mutex::new(Vec::<GnssStreamEvent>::new()));
        let events_clone = Arc::clone(&events);

        pump_tcp_stream(stream, rx, Duration::from_millis(50), move |ev| {
            events_clone.lock().unwrap().push(ev);
            true
        })
        .await;

        let recorded = events.lock().unwrap();
        assert!(matches!(
            recorded.last(),
            Some(GnssStreamEvent::Closed { error: Some(_) })
        ));
    }

    #[tokio::test]
    async fn refused_port_returns_connect_failed() {
        // Bind and immediately drop a loopback listener to obtain an unused port.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let target = validate_tcp_target("127.0.0.1", port).unwrap();
        let err = open_tcp_stream(&target, false, Duration::from_secs(2))
            .await
            .unwrap_err();
        assert_eq!(err.code, "CONNECT_FAILED");
    }
}
