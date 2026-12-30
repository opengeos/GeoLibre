//! Target validation, URL construction, DNS/SSRF policy, and ambient custom
//! endpoint allowlist management for `geolibre-s3://`.

use super::signing::encode_s3_key_segments;
use super::{AMBIENT_ENDPOINTS_ENV, AMBIENT_ENDPOINTS_FILE, S3_CONNECT_TIMEOUT};
use crate::aws_sts::validate_region;
use crate::guarded_http::{is_disallowed_ip, SSRF_BLOCKED_MESSAGE};
use crate::http_client::{apply_tls_config_async, percent_encode_rfc3986, DEFAULT_USER_AGENT};
use std::collections::HashSet;
use std::fs;
use std::net::{IpAddr, ToSocketAddrs};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager};

// ---------------------------------------------------------------------------
// Target validation, URL building, and SSRF protection
// ---------------------------------------------------------------------------

pub(super) fn validate_bucket_name(bucket: &str) -> Result<(), String> {
    if bucket.is_empty()
        || bucket.len() > 255
        || bucket.starts_with('.')
        || bucket.ends_with('.')
        || bucket.contains("..")
        || !bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(format!("Invalid S3 bucket name \"{bucket}\"."));
    }
    Ok(())
}

pub(super) fn validate_object_key(key: &str) -> Result<(), String> {
    if key.is_empty() {
        return Err("S3 object key must not be empty.".to_string());
    }
    if key.len() > 4096 || key.chars().any(char::is_control) {
        return Err("S3 object key is too long or contains control characters.".to_string());
    }
    if key
        .split('/')
        .any(|segment| segment == "." || segment == "..")
    {
        return Err("S3 object key must not contain '.' or '..' path segments.".to_string());
    }
    Ok(())
}

pub(super) fn validate_signing_region(
    region: &str,
    has_custom_endpoint: bool,
) -> Result<(), String> {
    if !has_custom_endpoint {
        return validate_region(region);
    }
    if region.is_empty()
        || region.len() > 64
        || !region
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
    {
        return Err(format!("\"{region}\" is not a valid S3 signing region."));
    }
    Ok(())
}

/// True when `ip` is loopback, RFC 1918 private LAN, CGNAT, or IPv6 ULA.
pub(crate) fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                // 100.64.0.0/10 shared address space (CGNAT)
                || (octets[0] == 100 && (octets[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_loopback_ip(IpAddr::V4(mapped));
            }
            let segments = v6.segments();
            let is_nat64 = segments[0] == 0x0064
                && segments[1] == 0xff9b
                && segments[2] == 0
                && segments[3] == 0
                && segments[4] == 0
                && segments[5] == 0;
            if is_nat64
                || (segments[..6].iter().all(|&s| s == 0)
                    && !(segments[6] == 0 && segments[7] <= 1))
            {
                let embedded = std::net::Ipv4Addr::new(
                    (segments[6] >> 8) as u8,
                    (segments[6] & 0xff) as u8,
                    (segments[7] >> 8) as u8,
                    (segments[7] & 0xff) as u8,
                );
                return is_private_or_loopback_ip(IpAddr::V4(embedded));
            }
            v6.is_loopback() || (segments[0] & 0xfe00) == 0xfc00
        }
    }
}

/// True when `ip` must not be contacted by the S3 media client.
///
/// Link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`),
/// unspecified, broadcast, and multicast addresses are ALWAYS blocked.
/// Loopback and private LAN addresses are blocked unless `allow_private` was
/// explicitly opted in for a custom MinIO/S3-compatible endpoint.
pub(crate) fn is_blocked_s3_ip(ip: IpAddr, allow_private: bool) -> bool {
    if is_disallowed_ip(ip) {
        return true;
    }
    !allow_private && is_private_or_loopback_ip(ip)
}

pub(super) fn validate_s3_target_url(
    url: &reqwest::Url,
    has_custom_endpoint: bool,
    allow_private: bool,
    is_authenticated: bool,
) -> Result<(), String> {
    let is_plain_http = match url.scheme() {
        "https" => false,
        "http" if has_custom_endpoint => true,
        other => {
            return Err(format!(
                "Refusing S3 target URL with unsupported scheme \"{other}\"."
            ));
        }
    };
    if !url.username().is_empty() || url.password().is_some() {
        return Err("S3 endpoint URL must not include embedded credentials.".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "S3 target URL has no host.".to_string())?;
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if is_blocked_s3_ip(ip, allow_private) {
            return Err(if is_disallowed_ip(ip) {
                SSRF_BLOCKED_MESSAGE.to_string()
            } else {
                "Refusing private or loopback S3 endpoint without explicit opt-in.".to_string()
            });
        }
        if is_plain_http && is_authenticated && !is_private_or_loopback_ip(ip) {
            return Err(
                "Refusing to send signed S3 credentials over plaintext HTTP to a public host; use HTTPS."
                    .to_string(),
            );
        }
        return Ok(());
    }
    // Check known localhost hostnames before DNS so tests and offline checks
    // reject unapproved loopback endpoints immediately.
    if !allow_private
        && (bare.eq_ignore_ascii_case("localhost")
            || bare.to_ascii_lowercase().ends_with(".localhost"))
    {
        return Err(
            "Refusing private or loopback S3 endpoint without explicit opt-in.".to_string(),
        );
    }
    let port = url.port_or_known_default().unwrap_or(443);
    // Resolve hostnames for custom endpoints at registration time; for standard
    // AWS endpoints we still guard connections in `S3DnsResolver` so unit tests
    // without network access can validate URLs cleanly.
    if has_custom_endpoint {
        let mut resolved_any = false;
        for addr in (bare, port)
            .to_socket_addrs()
            .map_err(|error| format!("Could not resolve S3 endpoint host \"{bare}\": {error}"))?
        {
            resolved_any = true;
            if is_blocked_s3_ip(addr.ip(), allow_private) {
                return Err(if is_disallowed_ip(addr.ip()) {
                    SSRF_BLOCKED_MESSAGE.to_string()
                } else {
                    "Refusing private or loopback S3 endpoint without explicit opt-in.".to_string()
                });
            }
            if is_plain_http && is_authenticated && !is_private_or_loopback_ip(addr.ip()) {
                return Err(
                    "Refusing to send signed S3 credentials over plaintext HTTP to a public host; use HTTPS."
                        .to_string(),
                );
            }
        }
        if !resolved_any {
            return Err(format!("Could not resolve S3 endpoint host \"{bare}\"."));
        }
    }
    Ok(())
}

/// Built target URL components for signing and sending an S3 request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct S3TargetUrl {
    pub(crate) url: reqwest::Url,
    /// `Host` header value (`host` or `host:port` when non-default).
    pub(crate) host_header: String,
    /// Canonical URI path starting with `/`.
    pub(crate) canonical_uri: String,
}

pub(super) fn format_host_header(url: &reqwest::Url) -> Result<String, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "S3 URL has no host.".to_string())?;
    match url.port() {
        Some(port) => Ok(format!("{host}:{port}")),
        None => Ok(host.to_string()),
    }
}

/// Build the target HTTPS/HTTP URL, `Host` header, and SigV4 canonical path
/// for an S3 or S3-compatible object.
pub(crate) fn build_s3_target_url(
    bucket: &str,
    key: &str,
    region: &str,
    endpoint: Option<&str>,
    path_style: bool,
) -> Result<S3TargetUrl, String> {
    validate_bucket_name(bucket)?;
    validate_object_key(key)?;
    let trimmed_endpoint = endpoint
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.trim_end_matches('/'));
    validate_signing_region(region, trimmed_endpoint.is_some())?;

    let encoded_key = encode_s3_key_segments(key);

    let mut custom_prefix: Option<String> = None;
    let raw_url = if let Some(ep) = trimmed_endpoint {
        let with_scheme = if ep.contains("://") {
            ep.to_string()
        } else {
            format!("https://{ep}")
        };
        let base = reqwest::Url::parse(&with_scheme)
            .map_err(|error| format!("Invalid custom S3 endpoint URL: {error}"))?;
        if !base.username().is_empty() || base.password().is_some() {
            return Err("S3 endpoint URL must not include embedded credentials.".to_string());
        }
        let scheme = base.scheme();
        if scheme != "http" && scheme != "https" {
            return Err(format!(
                "Custom S3 endpoint must use http or https, got \"{scheme}\"."
            ));
        }
        let host_header = format_host_header(&base)?;
        let prefix = base.path().trim_end_matches('/');
        if !prefix.is_empty() {
            custom_prefix = Some(prefix.to_string());
        }
        let base_host = base.host_str().unwrap_or_default();
        let bare = base_host.trim_start_matches('[').trim_end_matches(']');
        let force_path_style = path_style
            || bucket.contains('.')
            || bare.parse::<IpAddr>().is_ok()
            || bare.eq_ignore_ascii_case("localhost");
        if force_path_style {
            let encoded_bucket = percent_encode_rfc3986(bucket);
            format!("{scheme}://{host_header}{prefix}/{encoded_bucket}/{encoded_key}")
        } else {
            format!("{scheme}://{bucket}.{host_header}{prefix}/{encoded_key}")
        }
    } else {
        let host = if region == "us-east-1" {
            "s3.amazonaws.com".to_string()
        } else if region.starts_with("cn-") {
            format!("s3.{region}.amazonaws.com.cn")
        } else {
            format!("s3.{region}.amazonaws.com")
        };
        if path_style || bucket.contains('.') {
            let encoded_bucket = percent_encode_rfc3986(bucket);
            format!("https://{host}/{encoded_bucket}/{encoded_key}")
        } else {
            format!("https://{bucket}.{host}/{encoded_key}")
        }
    };

    let url = reqwest::Url::parse(&raw_url)
        .map_err(|error| format!("Could not construct S3 object URL: {error}"))?;
    if let Some(prefix) = custom_prefix.as_deref() {
        let expected_prefix = format!("{prefix}/");
        if !url.path().starts_with(&expected_prefix) {
            return Err(
                "Constructed S3 object URL escaped the custom endpoint path prefix.".to_string(),
            );
        }
    }
    let host_header = format_host_header(&url)?;
    let canonical_uri = if url.path().is_empty() {
        "/".to_string()
    } else {
        url.path().to_string()
    };
    Ok(S3TargetUrl {
        url,
        host_header,
        canonical_uri,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum S3DnsPolicy {
    PublicOnly,
    AllowPrivate,
    /// Authenticated plain-HTTP requests must resolve strictly to private or
    /// loopback addresses so DNS rebinding cannot transmit signed headers over
    /// cleartext HTTP to a public host.
    PrivateOnly,
    /// Authenticated plain-HTTP without `allow_private` must fail closed.
    DenyAll,
}

pub(super) fn s3_dns_policy(
    url_scheme: &str,
    is_authenticated: bool,
    allow_private: bool,
) -> S3DnsPolicy {
    if url_scheme == "http" && is_authenticated {
        if allow_private {
            S3DnsPolicy::PrivateOnly
        } else {
            S3DnsPolicy::DenyAll
        }
    } else if allow_private {
        S3DnsPolicy::AllowPrivate
    } else {
        S3DnsPolicy::PublicOnly
    }
}

pub(super) fn is_allowed_s3_dns_ip(ip: IpAddr, policy: S3DnsPolicy) -> bool {
    match policy {
        S3DnsPolicy::PublicOnly => !is_blocked_s3_ip(ip, false),
        S3DnsPolicy::AllowPrivate => !is_blocked_s3_ip(ip, true),
        S3DnsPolicy::PrivateOnly => !is_blocked_s3_ip(ip, true) && is_private_or_loopback_ip(ip),
        S3DnsPolicy::DenyAll => false,
    }
}

/// DNS resolver that enforces [`is_allowed_s3_dns_ip`] at connection time so DNS
/// rebinding cannot reach link-local metadata, unapproved private hosts, or
/// public hosts over authenticated cleartext HTTP.
pub(super) struct S3DnsResolver {
    policy: S3DnsPolicy,
}

impl reqwest::dns::Resolve for S3DnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let policy = self.policy;
        Box::pin(async move {
            let host = name.as_str().to_string();
            let resolved = tauri::async_runtime::spawn_blocking(move || {
                (host.as_str(), 0u16)
                    .to_socket_addrs()
                    .map(|iter| iter.collect::<Vec<_>>())
            })
            .await
            .map_err(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)?;
            let addrs: Vec<std::net::SocketAddr> = match resolved {
                Ok(list) => list
                    .into_iter()
                    .filter(|addr| is_allowed_s3_dns_ip(addr.ip(), policy))
                    .collect(),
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

/// Whether `source` resolves ambient machine/session AWS credentials rather than
/// explicit per-connection keys or anonymous access.
pub(crate) fn is_ambient_credential_source(source: &str) -> bool {
    matches!(source, "profile" | "environment" | "instance")
}

/// Whether `label` looks like an AWS region identifier (e.g. `us-east-1`,
/// `us-gov-west-1`, `cn-north-1`, `eu-central-2`, `us-iso-east-1`, or legacy
/// `external-1`).
pub(super) fn is_aws_region_label(label: &str) -> bool {
    if label == "external-1" {
        return true;
    }
    let parts: Vec<&str> = label.split('-').collect();
    if parts.len() < 3 {
        return false;
    }
    let first = parts[0];
    let last = parts[parts.len() - 1];
    first.len() == 2
        && first.bytes().all(|b| b.is_ascii_lowercase())
        && !last.is_empty()
        && last.bytes().all(|b| b.is_ascii_digit())
        && parts[1..parts.len() - 1]
            .iter()
            .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_lowercase()))
}

/// Whether `endpoint` refers to a standard HTTPS AWS S3 service endpoint
/// (`s3.amazonaws.com`, `s3.<region>.amazonaws.com`, `s3-<region>.amazonaws.com`,
/// `s3.dualstack.<region>.amazonaws.com`, `s3-fips.<region>.amazonaws.com`,
/// `s3-fips.dualstack.<region>.amazonaws.com`, `s3.fips.<region>.amazonaws.com`,
/// `s3-accelerate[.dualstack].amazonaws.com`, or their `.amazonaws.com.cn`
/// partition equivalents) rather than a custom host or a bucket-prefixed
/// virtual-hosted endpoint (such as `attacker-bucket.s3.amazonaws.com` or
/// `s3-owned.s3.us-east-1.amazonaws.com`).
pub(crate) fn is_standard_aws_s3_endpoint(endpoint: &str) -> bool {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return true;
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let Ok(url) = reqwest::Url::parse(&with_scheme) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    if host == "s3.amazonaws.com" {
        return true;
    }
    let aws_suffix = host
        .strip_suffix(".amazonaws.com")
        .or_else(|| host.strip_suffix(".amazonaws.com.cn"));
    let Some(prefix) = aws_suffix else {
        return false;
    };
    let labels: Vec<&str> = prefix.split('.').collect();
    match labels.as_slice() {
        ["s3"] | ["s3-accelerate"] | ["s3-accelerate", "dualstack"] => true,
        [single] => single.strip_prefix("s3-").is_some_and(is_aws_region_label),
        ["s3", region] | ["s3-fips", region] => is_aws_region_label(region),
        ["s3", "dualstack", region]
        | ["s3", "fips", region]
        | ["s3-fips", "dualstack", region]
        | ["s3", "dualstack", "fips", region] => is_aws_region_label(region),
        _ => false,
    }
}

/// Normalize a custom S3 endpoint URL into its canonical origin
/// (`scheme://host` or `scheme://host:port` for non-default ports).
pub(crate) fn normalize_ambient_endpoint_origin(endpoint: &str) -> Result<String, String> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("S3 endpoint URL must not be empty.".to_string());
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    };
    let url = reqwest::Url::parse(&with_scheme)
        .map_err(|error| format!("Invalid custom S3 endpoint URL: {error}"))?;
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(format!(
            "Custom S3 endpoint must use http or https, got \"{scheme}\"."
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("S3 endpoint URL must not include embedded credentials.".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "S3 endpoint URL has no host.".to_string())?
        .to_ascii_lowercase();
    match url.port() {
        Some(port) => Ok(format!("{scheme}://{host}:{port}")),
        None => Ok(format!("{scheme}://{host}")),
    }
}

pub(super) fn read_ambient_endpoint_allowlist_in_dir(
    app_data_dir: &Path,
) -> Result<HashSet<String>, String> {
    let path = app_data_dir.join(AMBIENT_ENDPOINTS_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(error) => return Err(format!("Could not read {}: {error}", path.display())),
    };
    let raw: Vec<String> = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Could not parse {}: {error}", path.display()))?;
    let mut normalized = HashSet::with_capacity(raw.len());
    for entry in raw {
        if let Ok(origin) = normalize_ambient_endpoint_origin(&entry) {
            normalized.insert(origin);
        }
    }
    Ok(normalized)
}

pub(super) fn write_ambient_endpoint_allowlist_in_dir(
    app_data_dir: &Path,
    endpoints: &HashSet<String>,
) -> Result<Vec<String>, String> {
    let mut sorted: Vec<String> = endpoints.iter().cloned().collect();
    sorted.sort();
    let json = serde_json::to_vec_pretty(&sorted)
        .map_err(|error| format!("Could not serialize ambient S3 endpoint allowlist: {error}"))?;
    crate::fs_util::write_file_atomic(
        &app_data_dir.join(AMBIENT_ENDPOINTS_FILE),
        &json,
        crate::fs_util::AtomicWriteOptions {
            create_parents: true,
            owner_only_unix: true,
            sync: true,
            preserve_permissions: None,
        },
    )
    .map_err(|error| format!("Could not save ambient S3 endpoint allowlist: {error}"))?;
    Ok(sorted)
}

static AMBIENT_ALLOWLIST_LOCK: Mutex<()> = Mutex::new(());

pub(super) fn set_ambient_endpoint_allowed_in_dir(
    app_data_dir: &Path,
    endpoint: &str,
    allowed: bool,
) -> Result<Vec<String>, String> {
    let origin = normalize_ambient_endpoint_origin(endpoint)?;
    let _guard = AMBIENT_ALLOWLIST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut allowlist = read_ambient_endpoint_allowlist_in_dir(app_data_dir)?;
    if allowed {
        allowlist.insert(origin);
    } else {
        allowlist.remove(&origin);
    }
    write_ambient_endpoint_allowlist_in_dir(app_data_dir, &allowlist)
}

pub(super) fn set_ambient_endpoint_allowed_checked(
    app_data_dir: &Path,
    endpoint: &str,
    allowed: bool,
    confirm_grant: impl FnOnce(&str) -> bool,
) -> Result<Vec<String>, String> {
    let origin = normalize_ambient_endpoint_origin(endpoint)?;
    if allowed {
        {
            let _guard = AMBIENT_ALLOWLIST_LOCK
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let allowlist = read_ambient_endpoint_allowlist_in_dir(app_data_dir)?;
            if allowlist.contains(&origin) {
                // Return directly under the initial lock without releasing and
                // later reinserting, so a concurrent revoke cannot be undone
                // without fresh native confirmation.
                let mut sorted: Vec<String> = allowlist.into_iter().collect();
                sorted.sort();
                return Ok(sorted);
            }
        }
        if !confirm_grant(&origin) {
            return Err(
                "Allowing ambient AWS credentials for this custom S3 endpoint was cancelled."
                    .to_string(),
            );
        }
    }
    set_ambient_endpoint_allowed_in_dir(app_data_dir, &origin, allowed)
}

pub(super) fn env_allowed_ambient_endpoints() -> HashSet<String> {
    let Ok(raw) = std::env::var(AMBIENT_ENDPOINTS_ENV) else {
        return HashSet::new();
    };
    raw.split(',')
        .filter_map(|item| {
            let trimmed = item.trim();
            if trimmed.is_empty() {
                None
            } else {
                normalize_ambient_endpoint_origin(trimmed).ok()
            }
        })
        .collect()
}

pub(super) fn load_effective_ambient_allowlist_in_dir_checked(
    app_data_dir: &Path,
) -> Result<HashSet<String>, String> {
    let mut allowed = env_allowed_ambient_endpoints();
    let persisted = read_ambient_endpoint_allowlist_in_dir(app_data_dir)?;
    allowed.extend(persisted);
    Ok(allowed)
}

pub(super) fn load_effective_ambient_allowlist_checked(
    app: &AppHandle,
) -> Result<HashSet<String>, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    load_effective_ambient_allowlist_in_dir_checked(&app_data_dir)
}

pub(super) fn load_effective_ambient_allowlist(app: &AppHandle) -> HashSet<String> {
    let mut allowed = env_allowed_ambient_endpoints();
    if let Ok(app_data_dir) = app.path().app_data_dir() {
        match read_ambient_endpoint_allowlist_in_dir(&app_data_dir) {
            Ok(persisted) => allowed.extend(persisted),
            Err(error) => {
                // Fail closed when the persisted allowlist is unreadable or corrupt.
                eprintln!("GeoLibre: {error}; ignoring persisted ambient S3 endpoint allowlist.");
            }
        }
    }
    allowed
}

/// Reject pairing ambient AWS credentials (`profile`, `environment`, `instance`)
/// with a custom non-AWS endpoint unless its normalized origin is present in the
/// Rust-owned `allowed_origins` allowlist (stored in `<app_data_dir>/s3-ambient-endpoints.json`
/// or `GEOLIBRE_S3_ALLOW_AMBIENT_ENDPOINTS`).
pub(crate) fn validate_ambient_custom_endpoint(
    source: &str,
    endpoint: Option<&str>,
    allowed_origins: &HashSet<String>,
) -> Result<(), String> {
    if !is_ambient_credential_source(source) {
        return Ok(());
    }
    let Some(ep) = endpoint.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    if is_standard_aws_s3_endpoint(ep) {
        return Ok(());
    }
    if let Ok(origin) = normalize_ambient_endpoint_origin(ep) {
        if allowed_origins.contains(&origin) {
            return Ok(());
        }
    }
    Err(
        "Refusing to send ambient AWS credentials (profile, environment, or instance role) to a custom non-AWS endpoint. Enable \"Allow ambient AWS credentials for this custom endpoint\" in Settings > Cloud Storage."
            .to_string(),
    )
}

/// Build the async S3 HTTP client for direct or proxied connections.
///
/// Direct connections enforce [`is_blocked_s3_ip`] inside [`S3DnsResolver`] at
/// connect time. System proxy settings are retained for enterprise deployments;
/// because a configured HTTPS proxy resolves destination hostnames itself, the
/// proxy is a trusted network boundary and must enforce the same destination
/// policy (blocking link-local/metadata, unspecified, broadcast, multicast, and
/// private/loopback destinations for non-private S3 endpoints). See
/// `docs/network-endpoints.md`.
///
/// Additional CA certificates configured via `GEOLIBRE_HTTP_CA_CERT` and mutual
/// TLS client identities configured via `GEOLIBRE_HTTP_CLIENT_CERT` /
/// `GEOLIBRE_HTTP_CLIENT_CERT_PASSWORD` are applied via
/// [`crate::http_client::apply_tls_config_async`] while keeping server
/// certificate verification, destination checks, and redirect rejection active.
/// Per-request timeouts are set on each request builder (60s for ranged/HEAD
/// reads, 180s for unranged whole-object downloads, 30s for XML operations).
pub(super) fn build_s3_async_http_client(policy: S3DnsPolicy) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(S3_CONNECT_TIMEOUT)
        // Never follow redirects automatically: signed Authorization and
        // x-amz-security-token headers must never be sent to an unvalidated hop.
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(Arc::new(S3DnsResolver { policy }))
        .user_agent(DEFAULT_USER_AGENT);
    if policy == S3DnsPolicy::PrivateOnly {
        // Private/loopback plain-HTTP endpoints connect directly rather than
        // routing cleartext credentials through a public-hostname proxy.
        builder = builder.no_proxy();
    }
    apply_tls_config_async(builder)?
        .build()
        .map_err(|error| format!("Could not build S3 HTTP client: {error}"))
}

pub(super) fn s3_async_http_client(policy: S3DnsPolicy) -> Result<reqwest::Client, String> {
    static PUBLIC_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static PRIVATE_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static PRIVATE_ONLY_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static DENY_ALL_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    match policy {
        S3DnsPolicy::PublicOnly => PUBLIC_CLIENT
            .get_or_init(|| build_s3_async_http_client(S3DnsPolicy::PublicOnly))
            .clone(),
        S3DnsPolicy::AllowPrivate => PRIVATE_CLIENT
            .get_or_init(|| build_s3_async_http_client(S3DnsPolicy::AllowPrivate))
            .clone(),
        S3DnsPolicy::PrivateOnly => PRIVATE_ONLY_CLIENT
            .get_or_init(|| build_s3_async_http_client(S3DnsPolicy::PrivateOnly))
            .clone(),
        S3DnsPolicy::DenyAll => DENY_ALL_CLIENT
            .get_or_init(|| build_s3_async_http_client(S3DnsPolicy::DenyAll))
            .clone(),
    }
}
