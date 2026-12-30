//! Outbound HTTP from the desktop process: the SSRF guard (blocked address
//! ranges, guarded DNS and redirects), the shared guarded clients with the
//! optional extra CA and mTLS identity, and the `fetch_url_bytes`,
//! `fetch_url_response` and `resolve_url_redirect` commands.

use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const REMOTE_TILE_TIMEOUT_SECS: u64 = 8;
pub(crate) const MAX_HTTP_REDIRECTS: usize = 10;
const REMOTE_TILE_CONNECT_TIMEOUT_SECS: u64 = 4;
const URL_RESOLVE_TIMEOUT_SECS: u64 = 15;
/// Ceiling for a caller-supplied `fetch_url_bytes` budget. The default suits a
/// tile; callers that download a whole dataset (Add Vector Layer) ask for more,
/// but not without bound, so a bad value cannot wedge a request indefinitely.
const MAX_FETCH_TIMEOUT_SECS: u64 = 600;
/// Error surfaced when a fetch would reach a blocked address.
pub(crate) const SSRF_BLOCKED_MESSAGE: &str =
    "Refusing to fetch a link-local, unspecified, or multicast address";

/// Whether an IP sits in a range a webview- or plugin-triggered fetch must not
/// reach. This is the SSRF guard for [`fetch_url_bytes`] and
/// [`resolve_url_redirect`]: those commands issue requests from the desktop
/// process's network position and hand the body/redirect back to the webview, so
/// without this a rogue plugin could read cloud metadata (169.254.169.254) — the
/// classic SSRF target — that browser `fetch` cannot reach because of CORS.
///
/// Loopback and private/LAN ranges are deliberately NOT blocked: the app is
/// built to load XYZ tiles, COGs, and PMTiles from a user's own
/// `http://localhost:<port>` or LAN dev server (issue #387), and these commands
/// are the desktop fetch path for that data. Blocking them would break a
/// documented workflow. Sensitive loopback services (the Python sidecar, the
/// Jupyter server) are individually token-gated, so the residual reachability of
/// loopback/LAN is acceptable; link-local/metadata, which has no such guard, is
/// blocked.
pub(crate) fn is_disallowed_ip(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            v4.is_link_local() // 169.254.0.0/16 (incl. cloud metadata)
                || v4.octets()[0] == 0 // 0.0.0.0/8 ("this network", incl. 0.0.0.0)
                || v4.is_broadcast()
                || v4.is_multicast()
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_disallowed_ip(IpAddr::V4(mapped));
            }
            let segments = v6.segments();
            // Deprecated IPv4-compatible form `::a.b.c.d` (all-zero 96-bit
            // prefix, no `ffff` marker, and not `::`/`::1`). `to_ipv4_mapped`
            // only covers `::ffff:a.b.c.d`, so classify the embedded IPv4 here
            // too — otherwise `::169.254.169.254` would slip past the guard.
            if segments[..6].iter().all(|&s| s == 0) && !(segments[6] == 0 && segments[7] <= 1) {
                let embedded = std::net::Ipv4Addr::new(
                    (segments[6] >> 8) as u8,
                    (segments[6] & 0xff) as u8,
                    (segments[7] >> 8) as u8,
                    (segments[7] & 0xff) as u8,
                );
                return is_disallowed_ip(IpAddr::V4(embedded));
            }
            // RFC 6052 well-known NAT64 prefix `64:ff9b::/96` embeds an IPv4
            // address in the final 32 bits; classify that embedded IPv4 too so
            // `64:ff9b::169.254.169.254` cannot bypass link-local/IMDS checks.
            if segments[0] == 0x0064
                && segments[1] == 0xff9b
                && segments[2..6].iter().all(|&s| s == 0)
            {
                let embedded = std::net::Ipv4Addr::new(
                    (segments[6] >> 8) as u8,
                    (segments[6] & 0xff) as u8,
                    (segments[7] >> 8) as u8,
                    (segments[7] & 0xff) as u8,
                );
                return is_disallowed_ip(IpAddr::V4(embedded));
            }
            // RFC 8215 local-use NAT64 prefix `64:ff9b:1::/48` can embed IPv4
            // addresses at variable RFC 6052 prefix lengths; reject it outright.
            if segments[0] == 0x0064 && segments[1] == 0xff9b && segments[2] == 0x0001 {
                return true;
            }
            // Not handled: 6to4 (2002::/16) and Teredo (2001::/32) also embed an
            // IPv4 address, so e.g. 2002:a9fe:a9fe:: could reach 169.254.169.254.
            // These transition mechanisms are effectively defunct and unrouted on
            // modern hosts, so the practical risk is negligible; noted so this
            // isn't mistaken for full coverage of every IPv4-embedding form.
            v6.is_unspecified()
                || v6.is_multicast()
                // fe80::/10 link-local
                || (segments[0] & 0xffc0) == 0xfe80
                // fd00:ec2::/32 AWS IPv6 IMDS (fd00:ec2::254) and EKS Pod Identity (fd00:ec2::23)
                || (segments[0] == 0xfd00 && segments[1] == 0x0ec2)
        }
    }
}

/// Validate the URL scheme and host syntax, immediately rejecting disallowed
/// IP literals without performing DNS I/O. Returns `Ok(None)` when the host is
/// an allowed IP literal, or `Ok(Some((host, port)))` when hostname DNS
/// resolution is still required.
fn validate_url_host(url: &reqwest::Url) -> Result<Option<(&str, u16)>, String> {
    match url.scheme() {
        "http" | "https" => {}
        other => return Err(format!("Unsupported URL scheme: {other}")),
    }
    let host = url
        .host_str()
        .ok_or_else(|| "URL has no host".to_string())?;
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        return if is_disallowed_ip(ip) {
            Err(SSRF_BLOCKED_MESSAGE.to_string())
        } else {
            Ok(None)
        };
    }
    let port = url.port_or_known_default().unwrap_or(0);
    Ok(Some((bare, port)))
}

/// Validate every resolved address for `bare`, rejecting the host if it
/// resolves to nothing or if *any* address falls in [`is_disallowed_ip`].
fn validate_resolved_addrs(
    bare: &str,
    addrs: impl IntoIterator<Item = std::net::SocketAddr>,
) -> Result<(), String> {
    let mut resolved_any = false;
    for addr in addrs {
        resolved_any = true;
        if is_disallowed_ip(addr.ip()) {
            return Err(SSRF_BLOCKED_MESSAGE.to_string());
        }
    }
    if resolved_any {
        Ok(())
    } else {
        Err(format!("Could not resolve host {bare}"))
    }
}

/// Reject a parsed URL that is non-HTTP(S) or whose host resolves to an address
/// [`is_disallowed_ip`] blocks (link-local, cloud metadata, unspecified or
/// multicast; loopback and LAN hosts stay allowed for local data servers).
/// Hostname hosts are resolved and rejected if *any* resolved address is
/// disallowed, so a name that points at a blocked IP cannot slip through.
pub(crate) fn url_is_fetchable(url: &reqwest::Url) -> Result<(), String> {
    use std::net::ToSocketAddrs;
    let Some((bare, port)) = validate_url_host(url)? else {
        return Ok(());
    };
    let addrs = (bare, port)
        .to_socket_addrs()
        .map_err(|error| format!("Could not resolve host {bare}: {error}"))?;
    validate_resolved_addrs(bare, addrs)
}

/// Async counterpart of [`url_is_fetchable`] that resolves hostnames on
/// Tokio's async resolver instead of blocking an async worker thread.
async fn url_is_fetchable_async(url: &reqwest::Url) -> Result<(), String> {
    let Some((bare, port)) = validate_url_host(url)? else {
        return Ok(());
    };
    let addrs = tokio::net::lookup_host((bare, port))
        .await
        .map_err(|error| format!("Could not resolve host {bare}: {error}"))?;
    validate_resolved_addrs(bare, addrs)
}

/// Parse and SSRF-validate a URL string asynchronously before a request is issued.
async fn ensure_fetchable_url_async(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|error| format!("Invalid URL: {error}"))?;
    url_is_fetchable_async(&parsed).await
}

/// Parse and SSRF-validate a URL string synchronously (used by unit tests).
#[cfg(test)]
fn ensure_fetchable_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|error| format!("Invalid URL: {error}"))?;
    url_is_fetchable(&parsed)
}

/// A redirect policy that re-applies non-blocking scheme and IP-literal checks
/// to every hop so a public URL that 3xx-redirects to a non-HTTP(S) scheme or
/// blocked IP literal is rejected immediately without blocking a Tokio worker
/// thread on synchronous DNS. Hostname redirect hops are resolved off the async
/// workers by [`GuardedDnsResolver`], which enforces the same all-addresses
/// [`is_disallowed_ip`] policy before any socket connects.
///
/// A blocked hop fails the request via `attempt.error` rather than
/// `attempt.stop`: stopping makes reqwest hand the 30x response back as `Ok`,
/// which reaches the frontend as a bland "Request failed with status 302" that
/// [`is_ssrf_guard_error`] cannot recognise, and an unrecognised failure is
/// retried by the webview's unguarded `fetch`, which would follow the very
/// redirect this policy refused. Failing with [`SSRF_BLOCKED_MESSAGE`] in the
/// error's source chain keeps that fallback closed. The hop cap still uses
/// `stop`: an over-long but otherwise allowed chain is not an SSRF rejection
/// and must not be reported as one.
fn guarded_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_HTTP_REDIRECTS {
            return attempt.stop();
        }
        match validate_url_host(attempt.url()) {
            Ok(_) => attempt.follow(),
            Err(_) => attempt.error(SSRF_BLOCKED_MESSAGE),
        }
    })
}

/// True when a reqwest failure was caused by the SSRF guard rather than by the
/// network.
///
/// Neither guard's rejection is visible in the top-level `Display`: the redirect
/// policy's error is wrapped in reqwest's "error following redirect", and
/// [`GuardedDnsResolver`]'s is wrapped by the connector. Both keep
/// [`SSRF_BLOCKED_MESSAGE`] in the source chain, so walk it.
fn is_ssrf_guard_error(error: &dyn std::error::Error) -> bool {
    let mut current = Some(error);
    while let Some(error) = current {
        if error.to_string().contains(SSRF_BLOCKED_MESSAGE) {
            return true;
        }
        current = error.source();
    }
    false
}

/// Renders a request failure for the frontend, preserving
/// [`SSRF_BLOCKED_MESSAGE`] verbatim when the guard was what refused it.
///
/// `isBlockedUrlError` in `src/lib/vector-url-fetch.ts` matches on that wording
/// to decide whether retrying in the webview is safe, so a guard rejection that
/// reaches it as a generic transport error fails *open* into an unguarded fetch.
pub(crate) fn request_error_message(error: &reqwest::Error) -> String {
    if is_ssrf_guard_error(error) {
        return SSRF_BLOCKED_MESSAGE.to_string();
    }
    format!("Request failed: {error}")
}

/// A DNS resolver that drops any address in a blocked range, so reqwest connects
/// only to IPs that passed [`is_disallowed_ip`].
///
/// [`url_is_fetchable`] validates the host *before* the request, but reqwest
/// re-resolves the name when it opens the connection, so a check-then-connect
/// gap remains: an attacker controlling DNS (short TTL) could answer the
/// pre-check with a public IP and the actual connection with `169.254.169.254`.
/// Enforcing the filter inside the resolver reqwest actually uses — for the
/// initial request and every redirect hop — closes that rebinding window.
struct GuardedDnsResolver;

impl reqwest::dns::Resolve for GuardedDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        use std::net::ToSocketAddrs;
        Box::pin(async move {
            let host = name.as_str().to_string();
            // Offload blocking std getaddrinfo onto Tokio's blocking pool so
            // slow or unreachable DNS never stalls async workers.
            let resolved = tauri::async_runtime::spawn_blocking(move || {
                (host.as_str(), 0u16)
                    .to_socket_addrs()
                    .map(|iter| iter.collect::<Vec<_>>())
            })
            .await
            .map_err(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)?;
            let addrs: Vec<std::net::SocketAddr> = match resolved {
                Ok(list) => {
                    if list.iter().any(|addr| is_disallowed_ip(addr.ip())) {
                        return Err(SSRF_BLOCKED_MESSAGE.into());
                    }
                    list
                }
                Err(error) => {
                    return Err(Box::new(error) as Box<dyn std::error::Error + Send + Sync>);
                }
            };
            if addrs.is_empty() {
                return Err(SSRF_BLOCKED_MESSAGE.into());
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// An async `reqwest` client builder with the SSRF guard
/// ([`GuardedDnsResolver`] + caller-chosen redirect policy), enterprise CAs
/// (via `rustls-tls-native-roots` and optional `GEOLIBRE_HTTP_CA_CERT`), and
/// optional mutual-TLS identity (issue #1220).
///
/// A configured system proxy is a trusted network boundary and must enforce the
/// destination-address policy when it resolves names. See docs/network-endpoints.md.
pub(crate) fn guarded_async_client_builder(
    redirects: reqwest::redirect::Policy,
) -> Result<reqwest::ClientBuilder, String> {
    let builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(REMOTE_TILE_CONNECT_TIMEOUT_SECS))
        .dns_resolver(std::sync::Arc::new(GuardedDnsResolver))
        .user_agent("GeoLibre Desktop")
        .referer(false)
        .redirect(redirects);
    crate::http_client::apply_tls_config_async(builder)
}

/// Shared async HTTP client for `fetch_url_bytes`, `fetch_url_response`, and
/// `resolve_url_redirect`.
///
/// Built once and cached: the client carries a connection pool and, when mutual
/// TLS is configured, certificate material read and parsed from disk, none of
/// which changes during a run. Callers set their own per-request deadline with
/// [`reqwest::RequestBuilder::timeout`]. reqwest's async `Client` is `Arc`-backed,
/// so cloning the cached instance is cheap. A load error is cached too: the
/// config is static, so re-reading a bad certificate would fail identically.
fn guarded_async_http_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(|| {
            guarded_async_client_builder(guarded_redirect_policy())?
                .build()
                .map_err(|error| format!("Could not create HTTP client: {error}"))
        })
        .clone()
}

/// Fetches a URL's bytes, bypassing browser CORS.
///
/// `timeout_secs` overrides the tile-sized default for callers that download a
/// whole dataset rather than a tile; it is clamped to
/// `[REMOTE_TILE_TIMEOUT_SECS, MAX_FETCH_TIMEOUT_SECS]`, so the budget can only
/// ever be raised and never removed.
/// `max_bytes`, when supplied, limits the body while it is read rather than
/// buffering an oversized response before rejecting it.
#[tauri::command]
pub(crate) async fn fetch_url_bytes(
    url: String,
    timeout_secs: Option<u64>,
    max_bytes: Option<u64>,
    no_cache: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    ensure_fetchable_url_async(&url).await?;

    let client = guarded_async_http_client()?;
    let timeout = resolve_fetch_timeout_secs(timeout_secs);

    let mut request = client.get(&url).timeout(Duration::from_secs(timeout));
    if no_cache.unwrap_or(false) {
        request = request
            .header(reqwest::header::CACHE_CONTROL, "no-cache")
            .header(reqwest::header::PRAGMA, "no-cache");
    }
    let response = request
        .send()
        .await
        .map_err(|error| request_error_message(&error))?;
    let status = response.status();
    if !status.is_success() {
        // Keep this wording: `tileErrorStatus` in `src/lib/tile-retry.ts` reads
        // the status from it to decide whether a tile is retried.
        return Err(format!("Request failed with status {status}"));
    }

    let effective_limit = resolve_max_fetch_bytes(max_bytes);
    let bytes = crate::http_body::read_limited_response_body(response, effective_limit).await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// A native response that keeps the status and body even when the status is
/// not a success, for protocols whose error answers carry a machine-readable
/// body (an OGC `ExceptionReport` on a 400, say).
#[derive(Serialize)]
pub(crate) struct NativeHttpResponse {
    status: u16,
    final_url: String,
    content_type: Option<String>,
    body: Vec<u8>,
}

/// Fetches a URL, bypassing browser CORS, and returns the status, content type
/// and body whatever the status. Same guards, timeout clamp and optional body
/// limit as [`fetch_url_bytes`], which instead rejects any non-success status.
#[tauri::command]
pub(crate) async fn fetch_url_response(
    url: String,
    timeout_secs: Option<u64>,
    max_bytes: Option<u64>,
    accept: Option<String>,
    discard_error_body: Option<bool>,
) -> Result<NativeHttpResponse, String> {
    ensure_fetchable_url_async(&url).await?;

    let client = guarded_async_http_client()?;
    let timeout = resolve_fetch_timeout_secs(timeout_secs);

    let mut request = client.get(&url).timeout(Duration::from_secs(timeout));
    if let Some(value) = accept {
        request = request.header(reqwest::header::ACCEPT, value);
    }
    let response = request
        .send()
        .await
        .map_err(|error| request_error_message(&error))?;
    let status = response.status().as_u16();
    let final_url = response.url().as_str().to_owned();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = if discard_error_body.unwrap_or(false) && !(200..300).contains(&status) {
        Vec::new()
    } else {
        let effective_limit = resolve_max_fetch_bytes(max_bytes);
        crate::http_body::read_limited_response_body(response, effective_limit).await?
    };
    Ok(NativeHttpResponse {
        status,
        final_url,
        content_type,
        body,
    })
}

/// Hard upper bound on response bodies buffered into memory by native HTTP
/// commands (256 MiB), applied even when the caller omits `max_bytes`.
const DEFAULT_MAX_FETCH_BYTES: u64 = 256 * 1024 * 1024;
/// Upper bound on response bodies inspected by `resolve_url_redirect` (1 MiB).
const MAX_URL_RESOLVE_BODY_BYTES: u64 = 1024 * 1024;

fn resolve_max_fetch_bytes(max_bytes: Option<u64>) -> u64 {
    max_bytes
        .map(|limit| limit.min(DEFAULT_MAX_FETCH_BYTES))
        .unwrap_or(DEFAULT_MAX_FETCH_BYTES)
}

/// Resolves the request budget for a fetch, defaulting to the tile timeout and
/// clamping a caller-supplied value into `[REMOTE_TILE_TIMEOUT_SECS,
/// MAX_FETCH_TIMEOUT_SECS]`. A caller can therefore only ever raise the budget,
/// and never past the ceiling or down to zero (which reqwest reads as "no
/// timeout" and would let a stalled request hang forever).
fn resolve_fetch_timeout_secs(timeout_secs: Option<u64>) -> u64 {
    timeout_secs
        .unwrap_or(REMOTE_TILE_TIMEOUT_SECS)
        .clamp(REMOTE_TILE_TIMEOUT_SECS, MAX_FETCH_TIMEOUT_SECS)
}

#[tauri::command]
pub(crate) async fn resolve_url_redirect(url: String) -> Result<String, String> {
    ensure_fetchable_url_async(&url).await?;

    let client = guarded_async_http_client()?;
    let timeout = Duration::from_secs(URL_RESOLVE_TIMEOUT_SECS);

    if let Ok(head_response) = client.head(&url).timeout(timeout).send().await {
        if has_xyz_placeholders(head_response.url().as_str()) {
            return Ok(head_response.url().to_string());
        }
    }

    let response = client
        .get(&url)
        .header("accept", "application/json, text/plain;q=0.9, */*;q=0.8")
        .timeout(timeout)
        .send()
        .await
        .map_err(|error| request_error_message(&error))?;
    if has_xyz_placeholders(response.url().as_str()) {
        return Ok(response.url().to_string());
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let body_bytes =
        crate::http_body::read_limited_response_body(response, MAX_URL_RESOLVE_BODY_BYTES)
            .await
            .map_err(|error| {
                if error.contains("exceeds the") {
                    "Redirect response body exceeded the 1 MiB limit".to_string()
                } else {
                    error
                }
            })?;
    let body = decode_redirect_body(&body_bytes, content_type.as_deref());

    resolved_url_from_body(&body).ok_or_else(|| "Could not resolve URL".to_string())
}

fn decode_redirect_body(bytes: &[u8], content_type: Option<&str>) -> String {
    let charset = content_type.and_then(|header| {
        header.split(';').skip(1).find_map(|part| {
            let (k, v) = part.split_once('=')?;
            k.trim()
                .eq_ignore_ascii_case("charset")
                .then(|| v.trim().trim_matches('"').to_ascii_lowercase())
        })
    });
    if bytes.starts_with(&[0xFF, 0xFE]) || charset.as_deref() == Some("utf-16le") {
        let payload = bytes.strip_prefix(&[0xFF, 0xFE]).unwrap_or(bytes);
        let units: Vec<u16> = (0..payload.len() / 2)
            .map(|i| u16::from_le_bytes([payload[i * 2], payload[i * 2 + 1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.starts_with(&[0xFE, 0xFF]) || charset.as_deref() == Some("utf-16be") {
        let payload = bytes.strip_prefix(&[0xFE, 0xFF]).unwrap_or(bytes);
        let units: Vec<u16> = (0..payload.len() / 2)
            .map(|i| u16::from_be_bytes([payload[i * 2], payload[i * 2 + 1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if matches!(
        charset.as_deref(),
        Some("iso-8859-1" | "latin1" | "windows-1252")
    ) {
        return bytes.iter().map(|&b| char::from(b)).collect();
    }
    let payload = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(payload).into_owned()
}

fn has_xyz_placeholders(url: &str) -> bool {
    let normalized = url.to_ascii_lowercase();
    (normalized.contains("{z}") || normalized.contains("%7bz%7d"))
        && (normalized.contains("{x}") || normalized.contains("%7bx%7d"))
        && (normalized.contains("{y}") || normalized.contains("%7by%7d"))
}

fn resolved_url_from_body(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        return Some(trimmed.to_string());
    }

    let value: Value = serde_json::from_str(trimmed).ok()?;
    resolved_url_from_json(&value)
}

fn resolved_url_from_json(value: &Value) -> Option<String> {
    if let Some(url) = value.as_str() {
        return http_url(url);
    }

    let object = value.as_object()?;
    for key in ["url", "tileUrl", "tile_url"] {
        if let Some(url) = object.get(key).and_then(Value::as_str).and_then(http_url) {
            return Some(url);
        }
    }

    object
        .get("tiles")
        .and_then(Value::as_array)
        .and_then(|tiles| tiles.first())
        .and_then(Value::as_str)
        .and_then(http_url)
}

fn http_url(url: &str) -> Option<String> {
    if url.starts_with("https://") || url.starts_with("http://") {
        Some(url.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_fetchable_url, is_disallowed_ip, is_ssrf_guard_error, resolve_fetch_timeout_secs,
        MAX_FETCH_TIMEOUT_SECS, REMOTE_TILE_TIMEOUT_SECS, SSRF_BLOCKED_MESSAGE,
    };
    use std::net::IpAddr;
    use tauri::ipc::IpcResponse;

    #[test]
    fn response_negotiates_content_and_preserves_redirect_url() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            for path in ["/start", "/resolved/coverage.json", "/error", "/error"] {
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "request did not arrive");
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(error) => panic!("accept failed: {error}"),
                    }
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                let mut request = String::new();
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    request.push_str(&line);
                }
                assert!(request.starts_with(&format!("GET {path} HTTP/1.1")));
                assert!(request
                    .to_ascii_lowercase()
                    .contains("accept: application/prs.coverage+json\r\n"));
                if path == "/start" {
                    socket.write_all(b"HTTP/1.1 302 Found\r\nLocation: /resolved/coverage.json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                } else if path == "/error" {
                    let body = "x".repeat(64);
                    write!(socket, "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{body}").unwrap();
                } else {
                    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/prs.coverage+json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").unwrap();
                }
            }
        });
        let response = tauri::async_runtime::block_on(super::fetch_url_response(
            format!("http://{address}/start"),
            Some(10),
            Some(1024),
            Some("application/prs.coverage+json".to_owned()),
            Some(false),
        ))
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(
            response.final_url,
            format!("http://{address}/resolved/coverage.json")
        );
        assert_eq!(
            response.content_type.as_deref(),
            Some("application/prs.coverage+json")
        );
        assert_eq!(response.body, b"{}");
        let error_response = tauri::async_runtime::block_on(super::fetch_url_response(
            format!("http://{address}/error"),
            Some(10),
            Some(16),
            Some("application/prs.coverage+json".to_owned()),
            Some(true),
        ))
        .unwrap();
        assert_eq!(error_response.status, 503);
        assert!(error_response.body.is_empty());
        let limited = tauri::async_runtime::block_on(super::fetch_url_response(
            format!("http://{address}/error"),
            Some(10),
            Some(16),
            Some("application/prs.coverage+json".to_owned()),
            Some(false),
        ));
        assert!(limited.err().unwrap().contains("download limit"));
        server.join().unwrap();
    }

    #[test]
    fn async_fetch_commands_preserve_ssrf_redirect_and_chunked_body_caps() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();

        let expected_requests = 7usize;
        let server = std::thread::spawn(move || {
            for _ in 0..expected_requests {
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "request did not arrive");
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(error) => panic!("accept failed: {error}"),
                    }
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                let mut first_line = String::new();
                assert!(reader.read_line(&mut first_line).unwrap() > 0);
                let mut headers_lower = Vec::new();
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    headers_lower.push(line.to_ascii_lowercase());
                }
                let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                match path {
                    "/no-cache" => {
                        let has_cc = headers_lower
                            .iter()
                            .any(|h| h.starts_with("cache-control:") && h.contains("no-cache"));
                        let has_pragma = headers_lower
                            .iter()
                            .any(|h| h.starts_with("pragma:") && h.contains("no-cache"));
                        let body: &[u8] = if has_cc && has_pragma {
                            b"fresh"
                        } else {
                            b"stale"
                        };
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        socket.write_all(resp.as_bytes()).unwrap();
                        socket.write_all(body).unwrap();
                    }
                    "/to-imds" => {
                        socket
                            .write_all(
                                b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .unwrap();
                    }
                    "/ok" => {
                        socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
                            )
                            .unwrap();
                    }
                    "/chunked-oversize" => {
                        socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n10\r\n0123456789abcdef\r\n10\r\n0123456789abcdef\r\n0\r\n\r\n",
                            )
                            .unwrap();
                    }
                    "/not-found" => {
                        socket
                            .write_all(
                                b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .unwrap();
                    }
                    "/resolve-xyz" => {
                        socket
                            .write_all(
                                b"HTTP/1.1 302 Found\r\nLocation: /tiles/{z}/{x}/{y}.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .unwrap();
                    }
                    "/tiles/%7Bz%7D/%7Bx%7D/%7By%7D.png" | "/tiles/{z}/{x}/{y}.png" => {
                        socket
                            .write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .unwrap();
                    }
                    other => panic!("unexpected path: {other}"),
                }
            }
        });

        tauri::async_runtime::block_on(async {
            // Direct SSRF URL rejected before hitting the network.
            let direct_ssrf = super::fetch_url_bytes(
                "http://169.254.169.254/latest/meta-data".to_string(),
                Some(10),
                Some(1024),
                None,
            )
            .await
            .err()
            .expect("direct SSRF must fail");
            assert_eq!(direct_ssrf, SSRF_BLOCKED_MESSAGE);

            // Redirect to link-local IMDS must surface SSRF_BLOCKED_MESSAGE verbatim.
            let redirect_ssrf = super::fetch_url_bytes(
                format!("http://{address}/to-imds"),
                Some(10),
                Some(1024),
                None,
            )
            .await
            .err()
            .expect("redirect to IMDS must fail");
            assert_eq!(redirect_ssrf, SSRF_BLOCKED_MESSAGE);

            let ok =
                super::fetch_url_bytes(format!("http://{address}/ok"), Some(10), Some(1024), None)
                    .await
                    .unwrap();
            match ok.body().unwrap() {
                tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, b"hello"),
                tauri::ipc::InvokeResponseBody::Json(_) => {
                    panic!("fetch_url_bytes must return raw binary IPC response")
                }
            }

            let fresh = super::fetch_url_bytes(
                format!("http://{address}/no-cache"),
                Some(10),
                Some(1024),
                Some(true),
            )
            .await
            .unwrap();
            match fresh.body().unwrap() {
                tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, b"fresh"),
                tauri::ipc::InvokeResponseBody::Json(_) => {
                    panic!("fetch_url_bytes must return raw binary IPC response")
                }
            }

            // Chunked body exceeding max_bytes must fail incrementally.
            let chunked_err = super::fetch_url_bytes(
                format!("http://{address}/chunked-oversize"),
                Some(10),
                Some(16),
                None,
            )
            .await
            .err()
            .expect("chunked oversize must fail");
            assert!(chunked_err.contains("download limit"));

            let status_err = super::fetch_url_bytes(
                format!("http://{address}/not-found"),
                Some(10),
                Some(1024),
                None,
            )
            .await
            .err()
            .expect("404 status must fail");
            assert!(status_err.contains("Request failed with status 404"));

            let resolved = super::resolve_url_redirect(format!("http://{address}/resolve-xyz"))
                .await
                .unwrap();
            assert!(
                resolved.starts_with(&format!("http://{address}/tiles/"))
                    && super::has_xyz_placeholders(&resolved),
                "unexpected resolved URL: {resolved}"
            );
        });

        server.join().unwrap();
    }

    // Issue #1220: a client certificate is read as PKCS#12 when its extension is
    // `.p12`/`.pfx` (case-insensitively) or a passphrase is supplied; everything
    // else is treated as PEM.
    #[test]
    fn classifies_client_cert_format() {
        use crate::http_client::client_cert_is_pkcs12;
        use std::path::Path;
        // Extension selects PKCS#12, case-insensitively.
        assert!(client_cert_is_pkcs12(Path::new("/certs/id.p12"), false));
        assert!(client_cert_is_pkcs12(Path::new("/certs/id.PFX"), false));
        // PEM (and unrecognised) extensions stay PEM without a passphrase.
        assert!(!client_cert_is_pkcs12(Path::new("/certs/id.pem"), false));
        assert!(!client_cert_is_pkcs12(Path::new("/certs/id.crt"), false));
        assert!(!client_cert_is_pkcs12(Path::new("/certs/id"), false));
        // A passphrase forces PKCS#12 even for a PEM-looking or extensionless path.
        assert!(client_cert_is_pkcs12(Path::new("/certs/id.pem"), true));
        assert!(client_cert_is_pkcs12(Path::new("/certs/id"), true));
    }

    // Issue #1220: a passphrase without a certificate path is a misconfiguration
    // (it configures nothing on its own) and must be surfaced, not dropped.
    #[test]
    fn flags_passphrase_without_certificate_path() {
        use crate::http_client::client_cert_password_without_path;
        assert!(client_cert_password_without_path(false, true));
        // A passphrase with a cert path, or no passphrase at all, is fine.
        assert!(!client_cert_password_without_path(true, true));
        assert!(!client_cert_password_without_path(false, false));
        assert!(!client_cert_password_without_path(true, false));
    }

    #[test]
    fn blocks_link_local_and_metadata_ips() {
        for ip in [
            "169.254.169.254",        // cloud metadata (link-local)
            "169.254.0.1",            // link-local
            "0.0.0.0",                // unspecified
            "255.255.255.255",        // broadcast
            "::",                     // unspecified
            "fe80::1",                // link-local
            "fd00:ec2::254",          // AWS IPv6 IMDS
            "fd00:ec2::23",           // AWS EKS Pod Identity
            "::ffff:169.254.169.254", // IPv4-mapped metadata
            "::169.254.169.254",      // IPv4-compatible metadata (deprecated)
        ] {
            assert!(
                is_disallowed_ip(ip.parse::<IpAddr>().unwrap()),
                "expected {ip} to be blocked"
            );
        }
    }

    #[test]
    fn allows_public_loopback_and_lan_ips() {
        // Public plus loopback/LAN, which stay reachable for local tile/COG
        // data (issue #387). Only link-local/metadata is blocked.
        for ip in [
            "8.8.8.8",
            "1.1.1.1",
            "93.184.216.34",
            "2606:4700:4700::1111",
            "127.0.0.1",    // loopback (local dev tile server)
            "192.168.1.10", // LAN
            "10.0.0.5",     // LAN
            "::1",          // loopback
        ] {
            assert!(
                !is_disallowed_ip(ip.parse::<IpAddr>().unwrap()),
                "expected {ip} to be allowed"
            );
        }
    }

    #[test]
    fn ensure_fetchable_url_blocks_metadata_and_bad_schemes() {
        assert!(ensure_fetchable_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(ensure_fetchable_url("file:///etc/passwd").is_err());
        assert!(ensure_fetchable_url("ftp://example.com/x").is_err());
        // Public and loopback/LAN literals are allowed (local data workflow).
        assert!(ensure_fetchable_url("https://1.1.1.1/").is_ok());
        assert!(ensure_fetchable_url("http://127.0.0.1:8081/tiles/0/0/0.png").is_ok());
        assert!(ensure_fetchable_url("http://[::1]:8081/data.pmtiles").is_ok());
    }

    #[test]
    fn ssrf_guard_error_is_detected_through_the_source_chain() {
        use std::error::Error;
        use std::fmt;

        #[derive(Debug)]
        struct Wrapper(Box<dyn Error + Send + Sync>);
        impl fmt::Display for Wrapper {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                // Deliberately hides the cause, the way reqwest's "error
                // following redirect" / connector errors hide theirs.
                write!(f, "error following redirect for url (https://example.com/)")
            }
        }
        impl Error for Wrapper {
            fn source(&self) -> Option<&(dyn Error + 'static)> {
                Some(self.0.as_ref())
            }
        }

        let blocked = Wrapper(SSRF_BLOCKED_MESSAGE.into());
        assert!(!blocked.to_string().contains(SSRF_BLOCKED_MESSAGE));
        assert!(is_ssrf_guard_error(&blocked));

        // A genuine transport failure must stay fallback-eligible.
        let transport = Wrapper("connection reset by peer".into());
        assert!(!is_ssrf_guard_error(&transport));
    }

    // Add Vector Layer downloads a whole dataset through the same command that
    // fetches tiles, so it asks for a longer budget. The clamp is what keeps
    // that override from becoming a way to disable the timeout entirely.
    #[test]
    fn clamps_the_fetch_timeout_into_the_allowed_range() {
        // No override: the tile-sized default.
        assert_eq!(resolve_fetch_timeout_secs(None), REMOTE_TILE_TIMEOUT_SECS);
        // A dataset-sized budget is honored as asked.
        assert_eq!(resolve_fetch_timeout_secs(Some(180)), 180);
        // Zero would mean "no timeout" to reqwest, so it is raised to the floor
        // rather than letting a stalled request hang forever.
        assert_eq!(
            resolve_fetch_timeout_secs(Some(0)),
            REMOTE_TILE_TIMEOUT_SECS
        );
        // Below the floor is raised; above the ceiling is capped.
        assert_eq!(
            resolve_fetch_timeout_secs(Some(1)),
            REMOTE_TILE_TIMEOUT_SECS
        );
        assert_eq!(
            resolve_fetch_timeout_secs(Some(u64::MAX)),
            MAX_FETCH_TIMEOUT_SECS
        );
    }

    #[test]
    fn caps_fetch_max_bytes_even_when_unbounded() {
        assert_eq!(
            super::resolve_max_fetch_bytes(None),
            super::DEFAULT_MAX_FETCH_BYTES
        );
        assert_eq!(super::resolve_max_fetch_bytes(Some(1024)), 1024);
        assert_eq!(
            super::resolve_max_fetch_bytes(Some(u64::MAX)),
            super::DEFAULT_MAX_FETCH_BYTES
        );
    }

    #[test]
    fn decode_redirect_body_handles_utf16_bom() {
        let url = "https://tiles.example.com/{z}/{x}/{y}.png";
        let mut utf16le = vec![0xFF, 0xFE];
        for unit in url.encode_utf16() {
            utf16le.extend_from_slice(&unit.to_le_bytes());
        }
        let decoded = super::decode_redirect_body(&utf16le, None);
        assert_eq!(
            super::resolved_url_from_body(&decoded).as_deref(),
            Some(url)
        );
    }

    #[test]
    fn is_disallowed_ip_blocks_nat64_embedded_disallowed_ipv4() {
        assert!(super::is_disallowed_ip(
            "64:ff9b::169.254.169.254".parse().unwrap()
        ));
        assert!(super::is_disallowed_ip("64:ff9b::0.0.0.0".parse().unwrap()));
        assert!(!super::is_disallowed_ip(
            "64:ff9b::93.184.216.34".parse().unwrap()
        ));
    }

    #[test]
    fn is_disallowed_ip_blocks_zero_network_and_rfc8215_nat64() {
        for ip in [
            "0.0.0.1",
            "0.123.45.67",
            "::ffff:0.0.0.1",
            "64:ff9b::0.0.0.1",
            "64:ff9b:1::169.254.169.254",
            "64:ff9b:1::93.184.216.34",
            "64:ff9b:1:a9fe:a9fe::1",
        ] {
            assert!(
                is_disallowed_ip(ip.parse::<IpAddr>().unwrap()),
                "expected {ip} to be blocked"
            );
        }
    }

    #[test]
    fn guarded_client_suppresses_referer_header_on_redirect() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();

        let server = std::thread::spawn(move || {
            for expected_path in ["/start?token=secret", "/final"] {
                let deadline = Instant::now() + Duration::from_secs(10);
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(Instant::now() < deadline, "request did not arrive");
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(error) => panic!("accept failed: {error}"),
                    }
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                let mut first_line = String::new();
                assert!(reader.read_line(&mut first_line).unwrap() > 0);
                assert!(
                    first_line.starts_with(&format!("GET {expected_path} HTTP/1.1")),
                    "unexpected request line: {first_line}"
                );
                let mut saw_referer = false;
                loop {
                    let mut line = String::new();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    if line.to_ascii_lowercase().starts_with("referer:") {
                        saw_referer = true;
                    }
                }
                if expected_path.starts_with("/start") {
                    socket
                        .write_all(
                            b"HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .unwrap();
                } else {
                    assert!(
                        !saw_referer,
                        "guarded client must not send Referer header across redirects"
                    );
                    socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                        )
                        .unwrap();
                }
            }
        });

        let response = tauri::async_runtime::block_on(super::fetch_url_response(
            format!("http://{address}/start?token=secret"),
            Some(10),
            Some(1024),
            None,
            None,
        ))
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"ok");
        server.join().unwrap();
    }
}
