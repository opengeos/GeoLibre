//! Native S3/MinIO SigV4 range-streaming protocol (`geolibre-s3://`) for Tauri.
//!
//! Resolves AWS credentials natively inside Rust for `profile`, `environment`,
//! `instance`, and STS `AssumeRole` sources (never exposing resolved secret keys
//! or session tokens to the webview) and serves private S3 and S3-compatible
//! (MinIO, Cloudflare R2, Ceph, Wasabi) COG, PMTiles, COPC, and GeoParquet
//! byte-range reads natively without CORS issues or presigned URL signatures in
//! the webview. For `keys` connections (access keys entered in Settings), the
//! frontend sends those keys once at registration time; Rust stores them in
//! process memory and never returns secrets or embeds them in protocol URLs.
//!
//! Workflow:
//! 1. The frontend calls `register_s3_media_object` with a target bucket, key,
//!    endpoint/region config, and credential source (`profile`, `environment`,
//!    `instance`, `keys`, or `anonymous`).
//! 2. Rust validates the target, resolves/caches credentials internally, and
//!    returns an opaque 256-bit capability handle and path (never returning
//!    `secret_access_key` or `session_token`).
//! 3. Webview readers (`geotiff.js`, `pmtiles`, `@loaders.gl`/`copc`,
//!    DuckDB-WASM, `hyparquet`) issue standard `GET` / `HEAD` / `OPTIONS`
//!    requests with `Range` headers to `geolibre-s3://localhost/object/<handle>/...`
//!    (macOS/Linux/iOS) or `http://geolibre-s3.localhost/object/<handle>/...`
//!    (Windows/Android).
//! 4. This protocol handler validates the bundled app origin and capability
//!    handle, signs the upstream S3/MinIO request with AWS SigV4 inside Rust,
//!    enforces SSRF guards, redirect rejection, timeouts, and body size caps,
//!    and returns the binary response with full range and CORS headers.
//!    Because Tauri's `UriSchemeResponder` delivers a complete `Response<Vec<u8>>`,
//!    each response body is bounded-buffered in Rust (up to 64 MiB for ranged
//!    reads and 256 MiB for unranged whole-object downloads) before handover.

use crate::aws_credentials::{
    resolve_credentials_blocking, AwsKeysInput, AwsResolvedCredentials, AwsRoleInput,
};
use crate::aws_sts::validate_region;
use crate::guarded_http::{is_disallowed_ip, SSRF_BLOCKED_MESSAGE};
use crate::http_body::read_limited_response_body;
use crate::http_client::{apply_tls_config_async, percent_encode_rfc3986, DEFAULT_USER_AGENT};
use crate::local_media_protocol::{apply_cors_headers, error_response, validated_request_origin};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::{IpAddr, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

type HmacSha256 = Hmac<Sha256>;

/// SHA-256 hex digest of an empty request body (used for signed GET/HEAD requests).
pub(crate) const EMPTY_PAYLOAD_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Default maximum upstream response body buffered for a ranged (`Range`) read (64 MiB).
pub(crate) const DEFAULT_MAX_RANGE_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;
/// Default maximum upstream response body buffered for an unranged full-object
/// download (256 MiB, matching `guarded_http.rs` so whole-file vector downloads
/// keep their existing size limit).
pub(crate) const DEFAULT_MAX_UNRANGED_RESPONSE_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum response body size for signed S3 XML operations (`ListBuckets`,
/// `ListObjectsV2`, region probes): 16 MiB.
const MAX_XML_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
/// Timeout for signed S3 XML listing and region-probe requests.
const S3_XML_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Rust-owned allowlist of custom non-AWS endpoint origins that the user has
/// explicitly opted into pairing with ambient AWS credentials (`profile`,
/// `environment`, `instance`).
const AMBIENT_ENDPOINTS_FILE: &str = "s3-ambient-endpoints.json";
/// Optional comma-separated list of custom endpoint origins permitted for
/// ambient AWS credentials (for enterprise or headless deployments).
const AMBIENT_ENDPOINTS_ENV: &str = "GEOLIBRE_S3_ALLOW_AMBIENT_ENDPOINTS";
/// Maximum number of concurrently registered object handles in a session.
const MAX_REGISTERED_OBJECTS: usize = 512;
/// Default lifetime of a registered object handle (12 hours).
const DEFAULT_HANDLE_TTL_SECS: u64 = 12 * 60 * 60;
/// Hard ceiling for a registered object handle's lifetime (24 hours).
const MAX_HANDLE_TTL_SECS: u64 = 24 * 60 * 60;
/// Minimum handle lifetime (60 seconds).
const MIN_HANDLE_TTL_SECS: u64 = 60;
/// Refresh temporary credentials when they expire within this window (60 seconds).
const TOKEN_REFRESH_SKEW_MS: i64 = 60_000;
/// Re-resolve non-expiring profile/environment/instance credentials after 15 minutes.
const STATIC_CREDENTIAL_TTL: Duration = Duration::from_secs(15 * 60);
/// Upstream HTTP connect timeout.
const S3_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Upstream HTTP timeout for ranged (`Range`) and `HEAD` requests.
const S3_RANGE_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Upstream HTTP timeout for unranged whole-object downloads (matches
/// `VECTOR_DOWNLOAD_TIMEOUT_SECS` in `app-api.ts`).
const S3_UNRANGED_REQUEST_TIMEOUT: Duration = Duration::from_secs(180);
/// Maximum error XML body inspected from upstream S3 (64 KiB).
const MAX_ERROR_BODY_BYTES: u64 = 64 * 1024;
/// Default AWS region when none is provided or discovered.
const DEFAULT_S3_REGION: &str = "us-east-1";

const EXPOSED_CORS_HEADERS: &str =
    "Accept-Ranges, Content-Range, Content-Length, ETag, Last-Modified, Content-Type";
const ALLOWED_CORS_HEADERS: &str =
    "Range, If-Range, If-None-Match, If-Modified-Since, Content-Type, Cache-Control";

// ---------------------------------------------------------------------------
// SigV4 canonical signing for S3
// ---------------------------------------------------------------------------

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn sha256_hex(data: &[u8]) -> String {
    hex_lower(&Sha256::digest(data))
}

fn hmac_sha256(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC-SHA256 accepts any key length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// Encode each `/`-delimited segment of an S3 key once per SigV4 RFC 3986
/// rules, preserving empty segments (such as a leading `/` for keys addressed
/// via `https://bucket.s3.amazonaws.com//key`).
pub(crate) fn encode_s3_key_segments(key: &str) -> String {
    key.split('/')
        .map(percent_encode_rfc3986)
        .collect::<Vec<_>>()
        .join("/")
}

/// Encode an S3 object key or path per SigV4 S3 canonical URI rules:
/// every path segment is RFC 3986 encoded once while `/` separators stay literal.
#[cfg(test)]
pub(crate) fn encode_s3_path(path: &str) -> String {
    if path.is_empty() {
        return "/".to_string();
    }
    format!("/{}", encode_s3_key_segments(path))
}

/// Canonicalize query parameters per SigV4 (RFC 3986 encoded, sorted by name then value).
pub(crate) fn canonical_query_string(params: &[(String, String)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let mut encoded: Vec<(String, String)> = params
        .iter()
        .map(|(name, value)| (percent_encode_rfc3986(name), percent_encode_rfc3986(value)))
        .collect();
    encoded.sort();
    encoded
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// Apply SigV4 `Trimall` normalization to a header value: trim outer whitespace
/// and collapse sequential internal spaces/tabs to a single space.
fn normalize_header_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut prev_space = false;
    for ch in value.trim().chars() {
        if ch == ' ' || ch == '\t' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out
}

/// Parameters for canonical AWS SigV4 S3 header signing.
pub(crate) struct S3SignInput<'a> {
    pub(crate) method: &'a str,
    pub(crate) host: &'a str,
    /// Already canonicalized S3 URI path starting with `/`.
    pub(crate) canonical_uri: &'a str,
    /// Already canonicalized query string (without leading `?`).
    pub(crate) canonical_query: &'a str,
    /// Additional headers to include in the signature (name will be lowercased).
    pub(crate) extra_headers: &'a [(&'a str, String)],
    /// Payload hash (`EMPTY_PAYLOAD_SHA256` or `"UNSIGNED-PAYLOAD"`).
    pub(crate) payload_hash: &'a str,
    pub(crate) region: &'a str,
    /// `YYYYMMDDTHHMMSSZ`.
    pub(crate) amz_date: &'a str,
    pub(crate) access_key_id: &'a str,
    pub(crate) secret_access_key: &'a str,
    pub(crate) session_token: Option<&'a str>,
}

/// Signed SigV4 headers to attach to the outbound S3 request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SignedS3Headers {
    pub(crate) authorization: String,
    pub(crate) amz_date: String,
    pub(crate) content_sha256: String,
    pub(crate) signed_headers: String,
    pub(crate) signature: String,
}

/// Compute the canonical AWS Signature Version 4 headers for an S3 request.
pub(crate) fn sign_s3_request(input: &S3SignInput<'_>) -> SignedS3Headers {
    let mut headers: Vec<(String, String)> = Vec::with_capacity(input.extra_headers.len() + 4);
    for (name, value) in input.extra_headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "x-amz-date" | "x-amz-content-sha256" | "x-amz-security-token"
        ) {
            continue;
        }
        headers.push((lower, normalize_header_value(value)));
    }
    headers.push(("host".to_string(), normalize_header_value(input.host)));
    headers.push((
        "x-amz-content-sha256".to_string(),
        input.payload_hash.to_string(),
    ));
    headers.push(("x-amz-date".to_string(), input.amz_date.to_string()));
    if let Some(token) = input.session_token {
        headers.push((
            "x-amz-security-token".to_string(),
            normalize_header_value(token),
        ));
    }
    headers.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let canonical_headers: String = headers
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect();
    let signed_headers = headers
        .iter()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>()
        .join(";");

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        input.method,
        input.canonical_uri,
        input.canonical_query,
        canonical_headers,
        signed_headers,
        input.payload_hash
    );

    let day = &input.amz_date[..8];
    let scope = format!("{day}/{}/s3/aws4_request", input.region);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
        input.amz_date,
        sha256_hex(canonical_request.as_bytes())
    );

    let date_key = hmac_sha256(format!("AWS4{}", input.secret_access_key).as_bytes(), day);
    let region_key = hmac_sha256(&date_key, input.region);
    let service_key = hmac_sha256(&region_key, "s3");
    let signing_key = hmac_sha256(&service_key, "aws4_request");
    let signature = hex_lower(&hmac_sha256(&signing_key, &string_to_sign));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        input.access_key_id
    );

    SignedS3Headers {
        authorization,
        amz_date: input.amz_date.to_string(),
        content_sha256: input.payload_hash.to_string(),
        signed_headers,
        signature,
    }
}

fn amz_now() -> String {
    chrono::DateTime::<chrono::Utc>::from(SystemTime::now())
        .format("%Y%m%dT%H%M%SZ")
        .to_string()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Target validation, URL building, and SSRF protection
// ---------------------------------------------------------------------------

fn validate_bucket_name(bucket: &str) -> Result<(), String> {
    if bucket.is_empty()
        || bucket.len() > 255
        || !bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(format!("Invalid S3 bucket name \"{bucket}\"."));
    }
    Ok(())
}

fn validate_object_key(key: &str) -> Result<(), String> {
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

fn validate_signing_region(region: &str, has_custom_endpoint: bool) -> Result<(), String> {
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

fn validate_s3_target_url(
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

fn format_host_header(url: &reqwest::Url) -> Result<String, String> {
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
enum S3DnsPolicy {
    PublicOnly,
    AllowPrivate,
    /// Authenticated plain-HTTP requests must resolve strictly to private or
    /// loopback addresses so DNS rebinding cannot transmit signed headers over
    /// cleartext HTTP to a public host.
    PrivateOnly,
    /// Authenticated plain-HTTP without `allow_private` must fail closed.
    DenyAll,
}

fn s3_dns_policy(url_scheme: &str, is_authenticated: bool, allow_private: bool) -> S3DnsPolicy {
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

fn is_allowed_s3_dns_ip(ip: IpAddr, policy: S3DnsPolicy) -> bool {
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
struct S3DnsResolver {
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
fn is_aws_region_label(label: &str) -> bool {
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

fn read_ambient_endpoint_allowlist_in_dir(app_data_dir: &Path) -> Result<HashSet<String>, String> {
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

fn write_ambient_endpoint_allowlist_in_dir(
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

fn set_ambient_endpoint_allowed_in_dir(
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

fn set_ambient_endpoint_allowed_checked(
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

fn env_allowed_ambient_endpoints() -> HashSet<String> {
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

fn load_effective_ambient_allowlist_in_dir_checked(
    app_data_dir: &Path,
) -> Result<HashSet<String>, String> {
    let mut allowed = env_allowed_ambient_endpoints();
    let persisted = read_ambient_endpoint_allowlist_in_dir(app_data_dir)?;
    allowed.extend(persisted);
    Ok(allowed)
}

fn load_effective_ambient_allowlist_checked(app: &AppHandle) -> Result<HashSet<String>, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    load_effective_ambient_allowlist_in_dir_checked(&app_data_dir)
}

fn load_effective_ambient_allowlist(app: &AppHandle) -> HashSet<String> {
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
fn build_s3_async_http_client(policy: S3DnsPolicy) -> Result<reqwest::Client, String> {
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

fn s3_async_http_client(policy: S3DnsPolicy) -> Result<reqwest::Client, String> {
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

// ---------------------------------------------------------------------------
// Capability handle registry and credential management
// ---------------------------------------------------------------------------

/// Input payload for `register_s3_media_object`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterS3MediaObjectRequest {
    pub bucket: String,
    pub key: String,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub path_style: bool,
    #[serde(default)]
    pub requester_pays: bool,
    /// Must be explicitly `true` to connect to loopback or private LAN MinIO/S3
    /// endpoints. Ignored when `endpoint` is empty.
    #[serde(default)]
    pub allow_private_endpoint: bool,
    /// Optional connection ID tag so `clear_s3_media_objects` can revoke handles
    /// belonging to a single connection.
    #[serde(default)]
    pub connection_id: Option<String>,
    /// Credential source: `"profile"`, `"environment"`, `"instance"`, `"keys"`,
    /// or `"anonymous"`.
    pub source: String,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub keys: Option<AwsKeysInput>,
    #[serde(default)]
    pub role: Option<AwsRoleInput>,
    /// Optional handle lifetime in seconds (clamped to 60s..24h).
    #[serde(default)]
    pub ttl_secs: Option<u64>,
}

/// Non-secret handle metadata returned to the webview after registration.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredS3MediaObject {
    /// Unguessable 256-bit hex capability handle.
    pub handle: String,
    /// Protocol path (`/object/<handle>/<basename>` or `/object/<handle>`).
    pub path: String,
    /// Epoch milliseconds when this handle expires.
    pub expires_at_ms: i64,
    /// Signing region selected for this object.
    pub region: String,
    /// Handles evicted from the registry (by expiry or LRU capacity) during this
    /// registration so the frontend cache can drop stale entries immediately.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evicted_handles: Vec<String>,
}

#[derive(Clone)]
struct S3CredentialConfig {
    source: String,
    profile: Option<String>,
    keys: Option<AwsKeysInput>,
    role: Option<AwsRoleInput>,
    requested_region: Option<String>,
}

impl std::fmt::Debug for S3CredentialConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3CredentialConfig")
            .field("source", &self.source)
            .field("profile", &self.profile)
            .field("keys", &self.keys.as_ref().map(|_| "[REDACTED]"))
            .field("role", &self.role)
            .field("requested_region", &self.requested_region)
            .finish()
    }
}

impl S3CredentialConfig {
    fn is_anonymous(&self) -> bool {
        self.source == "anonymous"
    }

    fn is_refreshable(&self) -> bool {
        !self.is_anonymous() && (self.source != "keys" || self.role.is_some())
    }
}

#[derive(Clone)]
struct CachedCredentials {
    creds: AwsResolvedCredentials,
    fetched_at: Instant,
}

impl CachedCredentials {
    fn needs_refresh(&self, refreshable: bool, now_epoch_ms: i64) -> bool {
        if !refreshable {
            return false;
        }
        if let Some(expiration_ms) = self.creds.expiration {
            return expiration_ms - TOKEN_REFRESH_SKEW_MS <= now_epoch_ms;
        }
        self.fetched_at.elapsed() >= STATIC_CREDENTIAL_TTL
    }
}

struct RegisteredObjectEntry {
    bucket: String,
    key: String,
    region: Mutex<String>,
    endpoint: Option<String>,
    path_style: bool,
    requester_pays: bool,
    allow_private_endpoint: bool,
    connection_id: Option<String>,
    credential_config: S3CredentialConfig,
    cached_credentials: Mutex<Option<CachedCredentials>>,
    /// Serializes credential refreshes on this entry so concurrent range reads
    /// coalesce onto one STS/SSO/process refresh instead of storming the provider.
    refresh_lock: Mutex<()>,
    expires_at: Instant,
    last_used: AtomicU64,
}

type CredentialResolverFn =
    dyn Fn(&S3CredentialConfig) -> Result<AwsResolvedCredentials, String> + Send + Sync + 'static;

fn default_credential_resolver(
    config: &S3CredentialConfig,
) -> Result<AwsResolvedCredentials, String> {
    resolve_credentials_blocking(
        &config.source,
        config.profile.clone(),
        config.keys.clone(),
        config.role.clone(),
        config.requested_region.clone(),
    )
}

#[derive(Default)]
struct RegistryState {
    entries: HashMap<String, Arc<RegisteredObjectEntry>>,
    global_clear_gen: u64,
    connection_clear_gen: HashMap<String, u64>,
    ambient_origin_clear_gen: HashMap<String, u64>,
}

fn entry_ambient_custom_origin(source: &str, endpoint: Option<&str>) -> Option<String> {
    if !is_ambient_credential_source(source) {
        return None;
    }
    let ep = endpoint.map(str::trim).filter(|value| !value.is_empty())?;
    if is_standard_aws_s3_endpoint(ep) {
        return None;
    }
    normalize_ambient_endpoint_origin(ep).ok()
}

struct S3MediaRegistryInner {
    capacity: usize,
    max_range_response_bytes: u64,
    max_unranged_response_bytes: u64,
    tick: AtomicU64,
    state: Mutex<RegistryState>,
    resolver: Arc<CredentialResolverFn>,
}

/// Managed Tauri state holding session-scoped S3 object capability handles and
/// their Rust-side credential caches.
#[derive(Clone)]
pub(crate) struct S3MediaRegistry {
    inner: Arc<S3MediaRegistryInner>,
}

impl Default for S3MediaRegistry {
    fn default() -> Self {
        Self {
            inner: Arc::new(S3MediaRegistryInner {
                capacity: MAX_REGISTERED_OBJECTS,
                max_range_response_bytes: DEFAULT_MAX_RANGE_RESPONSE_BYTES,
                max_unranged_response_bytes: DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
                tick: AtomicU64::new(1),
                state: Mutex::new(RegistryState::default()),
                resolver: Arc::new(default_credential_resolver),
            }),
        }
    }
}

fn generate_capability_handle() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("Could not generate handle: {error}"))?;
    Ok(hex_lower(&bytes))
}

fn sanitize_display_basename(key: &str) -> Option<String> {
    let trimmed = key.trim_end_matches('/');
    let basename = trimmed.rsplit('/').next()?.trim();
    if basename.is_empty()
        || basename == "."
        || basename == ".."
        || basename.len() > 255
        || basename.chars().any(char::is_control)
    {
        return None;
    }
    Some(basename.to_string())
}

fn format_object_path(handle: &str, key: &str) -> String {
    match sanitize_display_basename(key) {
        Some(name) => format!("/object/{handle}/{}", percent_encode_rfc3986(&name)),
        None => format!("/object/{handle}"),
    }
}

impl S3MediaRegistry {
    #[cfg(test)]
    fn with_resolver_and_limits(
        capacity: usize,
        max_range_response_bytes: u64,
        max_unranged_response_bytes: u64,
        resolver: Arc<CredentialResolverFn>,
    ) -> Self {
        Self {
            inner: Arc::new(S3MediaRegistryInner {
                capacity: capacity.max(1),
                max_range_response_bytes,
                max_unranged_response_bytes,
                tick: AtomicU64::new(1),
                state: Mutex::new(RegistryState::default()),
                resolver,
            }),
        }
    }

    fn max_response_bytes(&self, is_ranged: bool) -> u64 {
        if is_ranged {
            self.inner.max_range_response_bytes
        } else {
            self.inner.max_unranged_response_bytes
        }
    }

    /// Validate `request`, resolve initial credentials inside Rust, and mint an
    /// unguessable capability handle.
    #[cfg(test)]
    pub(crate) fn register(
        &self,
        request: RegisterS3MediaObjectRequest,
    ) -> Result<RegisteredS3MediaObject, String> {
        self.register_with_ambient_allowlist(request, &HashSet::new())
    }

    /// Validate `request` against the Rust-owned ambient endpoint allowlist,
    /// resolve initial credentials inside Rust, and mint an unguessable
    /// capability handle.
    #[cfg(test)]
    pub(crate) fn register_with_ambient_allowlist(
        &self,
        request: RegisterS3MediaObjectRequest,
        allowed_ambient_origins: &HashSet<String>,
    ) -> Result<RegisteredS3MediaObject, String> {
        self.register_with_ambient_allowlist_loader(request, || allowed_ambient_origins.clone())
    }

    /// Capture revocation generations BEFORE loading the ambient allowlist
    /// snapshot so a revocation completing while the allowlist is being read
    /// or credentials are resolving can never be bypassed by a stale snapshot.
    pub(crate) fn register_with_ambient_allowlist_loader(
        &self,
        request: RegisterS3MediaObjectRequest,
        load_allowlist: impl FnOnce() -> HashSet<String>,
    ) -> Result<RegisteredS3MediaObject, String> {
        let bucket = request.bucket.trim().to_string();
        // Preserve the raw key (including any leading `/` from double-slash S3
        // URLs such as `https://bucket.s3.amazonaws.com//tiles.pmtiles`).
        let key = request.key;
        validate_bucket_name(&bucket)?;
        validate_object_key(&key)?;

        let source = request.source.trim().to_ascii_lowercase();
        if !matches!(
            source.as_str(),
            "profile" | "environment" | "instance" | "keys" | "anonymous"
        ) {
            return Err(format!("Unsupported S3 credential source \"{source}\"."));
        }

        let endpoint = request
            .endpoint
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());
        let has_custom_endpoint = endpoint.is_some();
        let is_custom_non_aws = endpoint
            .as_deref()
            .is_some_and(|ep| !is_standard_aws_s3_endpoint(ep));
        // Private/loopback endpoints are only permitted for custom non-AWS
        // endpoints when `allow_private_endpoint` is true (standard AWS S3
        // endpoints always enforce public IPs).
        let allow_private_endpoint = is_custom_non_aws && request.allow_private_endpoint;

        let connection_id = request
            .connection_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let requested_region = request
            .region
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        if let Some(region) = requested_region.as_deref() {
            validate_signing_region(region, has_custom_endpoint)?;
        }

        let ambient_custom_origin = entry_ambient_custom_origin(&source, endpoint.as_deref());

        // Capture clear generations BEFORE reading the ambient allowlist
        // snapshot or resolving credentials so a `clear()` or ambient endpoint
        // revocation that runs at any point afterward prevents publishing a
        // stale handle.
        let (start_global_gen, start_conn_gen, start_ambient_origin_gen) = {
            let guard = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let conn_gen = connection_id
                .as_deref()
                .and_then(|id| guard.connection_clear_gen.get(id).copied())
                .unwrap_or(0);
            let ambient_gen = ambient_custom_origin
                .as_deref()
                .and_then(|origin| guard.ambient_origin_clear_gen.get(origin).copied())
                .unwrap_or(0);
            (guard.global_clear_gen, conn_gen, ambient_gen)
        };

        if ambient_custom_origin.is_some() {
            let allowed_ambient_origins = load_allowlist();
            validate_ambient_custom_endpoint(
                &source,
                endpoint.as_deref(),
                &allowed_ambient_origins,
            )?;
        }

        let credential_config = S3CredentialConfig {
            source,
            profile: request
                .profile
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            keys: request.keys,
            role: request.role,
            requested_region: requested_region.clone(),
        };

        let initial_cached = if credential_config.is_anonymous() {
            None
        } else {
            let resolved = (self.inner.resolver)(&credential_config).map_err(|error| {
                sanitize_error_with_config(&error, None, Some(&credential_config))
            })?;
            Some(CachedCredentials {
                creds: resolved,
                fetched_at: Instant::now(),
            })
        };

        let effective_region = requested_region
            .or_else(|| {
                initial_cached
                    .as_ref()
                    .and_then(|cached| cached.creds.region.clone())
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| validate_signing_region(value, has_custom_endpoint).is_ok())
            })
            .unwrap_or_else(|| DEFAULT_S3_REGION.to_string());

        let target = build_s3_target_url(
            &bucket,
            &key,
            &effective_region,
            endpoint.as_deref(),
            request.path_style,
        )?;
        validate_s3_target_url(
            &target.url,
            has_custom_endpoint,
            allow_private_endpoint,
            !credential_config.is_anonymous(),
        )?;

        let ttl_secs = request
            .ttl_secs
            .unwrap_or(DEFAULT_HANDLE_TTL_SECS)
            .clamp(MIN_HANDLE_TTL_SECS, MAX_HANDLE_TTL_SECS);
        let now_instant = Instant::now();
        let expires_at = now_instant + Duration::from_secs(ttl_secs);
        let expires_at_ms = now_ms().saturating_add((ttl_secs as i64).saturating_mul(1000));
        let handle = generate_capability_handle()?;
        let path = format_object_path(&handle, &key);

        let entry = Arc::new(RegisteredObjectEntry {
            bucket,
            key,
            region: Mutex::new(effective_region.clone()),
            endpoint,
            path_style: request.path_style,
            requester_pays: request.requester_pays,
            allow_private_endpoint,
            connection_id: connection_id.clone(),
            credential_config,
            cached_credentials: Mutex::new(initial_cached),
            refresh_lock: Mutex::new(()),
            expires_at,
            last_used: AtomicU64::new(self.inner.tick.fetch_add(1, Ordering::Relaxed)),
        });

        let mut evicted_handles = Vec::new();
        {
            let mut guard = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let current_conn_gen = connection_id
                .as_deref()
                .and_then(|id| guard.connection_clear_gen.get(id).copied())
                .unwrap_or(0);
            let current_ambient_gen = ambient_custom_origin
                .as_deref()
                .and_then(|origin| guard.ambient_origin_clear_gen.get(origin).copied())
                .unwrap_or(0);
            if guard.global_clear_gen != start_global_gen
                || current_conn_gen != start_conn_gen
                || current_ambient_gen != start_ambient_origin_gen
            {
                return Err(
                    "S3 media registration was cancelled because credentials were cleared."
                        .to_string(),
                );
            }
            guard.entries.retain(|existing_handle, existing| {
                if existing.expires_at > now_instant {
                    true
                } else {
                    evicted_handles.push(existing_handle.clone());
                    false
                }
            });
            while guard.entries.len() >= self.inner.capacity {
                if let Some(lru_key) = guard
                    .entries
                    .iter()
                    .min_by_key(|(_, existing)| existing.last_used.load(Ordering::Relaxed))
                    .map(|(handle_key, _)| handle_key.clone())
                {
                    guard.entries.remove(&lru_key);
                    evicted_handles.push(lru_key);
                } else {
                    break;
                }
            }
            guard.entries.insert(handle.clone(), entry);
        }

        Ok(RegisteredS3MediaObject {
            handle,
            path,
            expires_at_ms,
            region: effective_region,
            evicted_handles,
        })
    }

    pub(crate) fn revoke(&self, handle: &str) -> bool {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entries.remove(handle.trim()).is_some()
    }

    /// Evict all active handles that pair ambient AWS credentials (`profile`,
    /// `environment`, `instance`) with the custom non-AWS endpoint origin
    /// matching `endpoint`, and advance its clear generation so any in-flight
    /// registration for that origin is also rejected.
    pub(crate) fn revoke_ambient_endpoint_origin(&self, endpoint: &str) -> usize {
        let Ok(origin) = normalize_ambient_endpoint_origin(endpoint) else {
            return 0;
        };
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let counter = guard
            .ambient_origin_clear_gen
            .entry(origin.clone())
            .or_insert(0);
        *counter = counter.saturating_add(1);
        let before = guard.entries.len();
        guard.entries.retain(|_, entry| {
            entry_ambient_custom_origin(&entry.credential_config.source, entry.endpoint.as_deref())
                .as_deref()
                != Some(origin.as_str())
        });
        before.saturating_sub(guard.entries.len())
    }

    pub(crate) fn clear(&self, connection_id: Option<&str>) -> usize {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match connection_id {
            Some(raw) => {
                let target_id = raw.trim();
                // Reserve global clear for an omitted `connection_id`; a
                // supplied blank string is a no-op so unrelated handles stay valid.
                if target_id.is_empty() {
                    return 0;
                }
                let counter = guard
                    .connection_clear_gen
                    .entry(target_id.to_string())
                    .or_insert(0);
                *counter = counter.saturating_add(1);
                let before = guard.entries.len();
                guard
                    .entries
                    .retain(|_, entry| entry.connection_id.as_deref() != Some(target_id));
                before.saturating_sub(guard.entries.len())
            }
            None => {
                guard.global_clear_gen = guard.global_clear_gen.saturating_add(1);
                let count = guard.entries.len();
                guard.entries.clear();
                count
            }
        }
    }

    fn lookup(&self, handle: &str) -> Option<Arc<RegisteredObjectEntry>> {
        let now = Instant::now();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = guard.entries.get(handle)?.clone();
        if entry.expires_at <= now {
            guard.entries.remove(handle);
            return None;
        }
        entry.last_used.store(
            self.inner.tick.fetch_add(1, Ordering::Relaxed),
            Ordering::Relaxed,
        );
        Some(entry)
    }

    fn credentials_for(
        &self,
        entry: &RegisteredObjectEntry,
        force_refresh: bool,
    ) -> Result<Option<AwsResolvedCredentials>, String> {
        if entry.credential_config.is_anonymous() {
            return Ok(None);
        }
        let refreshable = entry.credential_config.is_refreshable();
        let started_at = Instant::now();
        if !force_refresh {
            let guard = entry
                .cached_credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                if !cached.needs_refresh(refreshable, now_ms()) {
                    return Ok(Some(cached.creds.clone()));
                }
            }
        }
        // Single-flight credential refresh on this entry so parallel COG/PMTiles
        // range reads coalesce onto one STS/SSO/process refresh.
        let _refresh_guard = entry
            .refresh_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let guard = entry
                .cached_credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                let refreshed_by_peer = cached.fetched_at >= started_at;
                if (!force_refresh || refreshed_by_peer)
                    && !cached.needs_refresh(refreshable, now_ms())
                {
                    return Ok(Some(cached.creds.clone()));
                }
            }
        }
        let fresh = (self.inner.resolver)(&entry.credential_config).map_err(|error| {
            sanitize_error_with_config(&error, None, Some(&entry.credential_config))
        })?;
        let mut guard = entry
            .cached_credentials
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(CachedCredentials {
            creds: fresh.clone(),
            fetched_at: Instant::now(),
        });
        Ok(Some(fresh))
    }

    async fn credentials_for_async(
        &self,
        entry: &Arc<RegisteredObjectEntry>,
        force_refresh: bool,
    ) -> Result<Option<AwsResolvedCredentials>, String> {
        if entry.credential_config.is_anonymous() {
            return Ok(None);
        }
        let refreshable = entry.credential_config.is_refreshable();
        if !force_refresh {
            let guard = entry
                .cached_credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                if !cached.needs_refresh(refreshable, now_ms()) {
                    return Ok(Some(cached.creds.clone()));
                }
            }
        }
        let registry = self.clone();
        let entry = Arc::clone(entry);
        tauri::async_runtime::spawn_blocking(move || {
            registry.credentials_for(&entry, force_refresh)
        })
        .await
        .map_err(|error| format!("S3 credential refresh task failed: {error}"))?
    }
}

// ---------------------------------------------------------------------------
// URI parsing, error redaction, and S3 XML helpers
// ---------------------------------------------------------------------------

/// Parse a `geolibre-s3` custom protocol URI and extract its opaque handle.
///
/// Accepts:
/// - `geolibre-s3://localhost/object/<handle>`
/// - `geolibre-s3://localhost/object/<handle>/<basename>`
/// - `http://geolibre-s3.localhost/object/<handle>[/<basename>]`
/// - `https://geolibre-s3.localhost/object/<handle>[/<basename>]`
pub(crate) fn parse_s3_media_handle(uri: &str) -> Result<String, String> {
    let url = tauri::Url::parse(uri).map_err(|error| format!("Invalid S3 media URI: {error}"))?;
    let valid_origin = match url.scheme() {
        "geolibre-s3" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("geolibre-s3.localhost"),
        _ => false,
    };
    if !valid_origin {
        return Err("Unsupported S3 media protocol origin.".to_string());
    }
    let segments: Vec<&str> = url
        .path_segments()
        .map(|segments| segments.filter(|segment| !segment.is_empty()).collect())
        .unwrap_or_default();
    let handle = match segments.as_slice() {
        ["object", handle] | ["object", handle, _] => *handle,
        _ => return Err("Expected S3 media URL with /object/<handle>.".to_string()),
    };
    if handle.len() < 32
        || handle.len() > 128
        || !handle.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("Invalid S3 media capability handle.".to_string());
    }
    Ok(handle.to_string())
}

fn xml_tag(body: &str, tag: &str) -> Option<String> {
    let start = body.find(&format!("<{tag}>"))? + tag.len() + 2;
    let end = body[start..].find(&format!("</{tag}>"))? + start;
    Some(body[start..end].trim().to_string())
}

fn is_expired_token_error(status: StatusCode, body: &[u8]) -> bool {
    if status != StatusCode::FORBIDDEN && status != StatusCode::BAD_REQUEST {
        return false;
    }
    let text = String::from_utf8_lossy(body);
    matches!(
        xml_tag(&text, "Code").as_deref(),
        Some("ExpiredToken" | "ExpiredTokenException" | "InvalidToken" | "RequestExpired")
    )
}

fn extract_redirected_aws_region(
    headers: &reqwest::header::HeaderMap,
    body: &[u8],
) -> Option<String> {
    if let Some(region) = headers
        .get("x-amz-bucket-region")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| validate_region(value).is_ok())
    {
        return Some(region);
    }
    let text = String::from_utf8_lossy(body);
    xml_tag(&text, "Region")
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| validate_region(value).is_ok())
}

fn sanitize_error_with_config(
    message: &str,
    creds: Option<&AwsResolvedCredentials>,
    config: Option<&S3CredentialConfig>,
) -> String {
    let mut sanitized = message.to_string();
    if let Some(creds) = creds {
        if !creds.secret_access_key.is_empty() {
            sanitized = sanitized.replace(&creds.secret_access_key, "[REDACTED]");
        }
        if let Some(token) = creds
            .session_token
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            sanitized = sanitized.replace(token, "[REDACTED]");
        }
    }
    if let Some(keys) = config.and_then(|cfg| cfg.keys.as_ref()) {
        if !keys.secret_access_key.is_empty() {
            sanitized = sanitized.replace(&keys.secret_access_key, "[REDACTED]");
        }
        if let Some(token) = keys
            .session_token
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            sanitized = sanitized.replace(token, "[REDACTED]");
        }
    }
    sanitized
}

fn sanitize_error_message(message: &str, creds: Option<&AwsResolvedCredentials>) -> String {
    sanitize_error_with_config(message, creds, None)
}

fn sanitize_safe_header_value(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.chars().any(|ch| ch.is_control() && ch != '\t')
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn infer_content_type_from_key(key: &str) -> &'static str {
    let lower = key.to_ascii_lowercase();
    if lower.ends_with(".tif") || lower.ends_with(".tiff") {
        "image/tiff"
    } else if lower.ends_with(".json") || lower.ends_with(".geojson") {
        "application/json"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".xml") {
        "application/xml"
    } else {
        "application/octet-stream"
    }
}

fn s3_cors_preflight_response(allowed_origin: Option<&str>) -> Response<Vec<u8>> {
    apply_cors_headers(
        Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, ALLOWED_CORS_HEADERS)
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_CORS_HEADERS)
            .header(header::ACCESS_CONTROL_MAX_AGE, "600"),
        allowed_origin,
    )
    .body(Vec::new())
    .unwrap_or_else(|_| Response::new(Vec::new()))
}

// ---------------------------------------------------------------------------
// Core request execution (shared by Tauri handler and unit tests)
// ---------------------------------------------------------------------------

struct ForwardedRequestHeaders {
    headers: Vec<(&'static str, String)>,
}

fn extract_forwarded_headers(request: &Request<Vec<u8>>) -> ForwardedRequestHeaders {
    let mut headers = Vec::new();
    for (header_name, canonical_name) in [
        (header::RANGE, "range"),
        (header::IF_RANGE, "if-range"),
        (header::IF_NONE_MATCH, "if-none-match"),
        (header::IF_MODIFIED_SINCE, "if-modified-since"),
    ] {
        if let Some(value) = request
            .headers()
            .get(&header_name)
            .and_then(|val| val.to_str().ok())
            .and_then(sanitize_safe_header_value)
        {
            headers.push((canonical_name, value));
        }
    }
    ForwardedRequestHeaders { headers }
}

async fn execute_s3_media_request(
    registry: &S3MediaRegistry,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let allowed_origin = match validated_request_origin(request) {
        Ok(origin) => origin,
        Err(error) => {
            return error_response(StatusCode::FORBIDDEN, &error, None);
        }
    };
    let origin_ref = allowed_origin.as_deref();

    if request.method() == Method::OPTIONS {
        return s3_cors_preflight_response(origin_ref);
    }

    let is_head = match *request.method() {
        Method::GET => false,
        Method::HEAD => true,
        _ => {
            return apply_cors_headers(
                Response::builder()
                    .status(StatusCode::METHOD_NOT_ALLOWED)
                    .header(header::ALLOW, "GET, HEAD, OPTIONS")
                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                origin_ref,
            )
            .body(b"Method not allowed; use GET, HEAD, or OPTIONS.".to_vec())
            .unwrap_or_else(|_| Response::new(Vec::new()));
        }
    };

    let handle = match parse_s3_media_handle(&request.uri().to_string()) {
        Ok(handle) => handle,
        Err(error) => return error_response(StatusCode::BAD_REQUEST, &error, origin_ref),
    };

    let Some(entry) = registry.lookup(&handle) else {
        return error_response(
            StatusCode::FORBIDDEN,
            "S3 media handle is unknown, expired, or has been revoked.",
            origin_ref,
        );
    };

    let forwarded = extract_forwarded_headers(request);

    let mut force_refresh_creds = false;
    let mut retried_expired = false;
    let mut retried_region = false;

    loop {
        let creds = match registry
            .credentials_for_async(&entry, force_refresh_creds)
            .await
        {
            Ok(creds) => creds,
            Err(error) => {
                return error_response(StatusCode::UNAUTHORIZED, &error, origin_ref);
            }
        };
        force_refresh_creds = false;

        let region = entry
            .region
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();

        let target = match build_s3_target_url(
            &entry.bucket,
            &entry.key,
            &region,
            entry.endpoint.as_deref(),
            entry.path_style,
        ) {
            Ok(target) => target,
            Err(error) => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    &sanitize_error_message(&error, creds.as_ref()),
                    origin_ref,
                );
            }
        };

        let dns_policy = s3_dns_policy(
            target.url.scheme(),
            creds.is_some(),
            entry.allow_private_endpoint,
        );
        let client = match s3_async_http_client(dns_policy) {
            Ok(client) => client,
            Err(error) => {
                return error_response(StatusCode::INTERNAL_SERVER_ERROR, &error, origin_ref);
            }
        };

        let mut extra_headers = forwarded.headers.clone();
        if entry.requester_pays {
            extra_headers.push(("x-amz-request-payer", "requester".to_string()));
        }

        let method_str = if is_head { "HEAD" } else { "GET" };
        let has_range_header = forwarded.headers.iter().any(|(name, _)| *name == "range");
        let request_timeout = if is_head || has_range_header {
            S3_RANGE_REQUEST_TIMEOUT
        } else {
            S3_UNRANGED_REQUEST_TIMEOUT
        };
        let mut upstream_req = if is_head {
            client.head(target.url.clone())
        } else {
            client.get(target.url.clone())
        }
        .timeout(request_timeout);
        for (name, value) in &extra_headers {
            upstream_req = upstream_req.header(*name, value);
        }

        if let Some(creds_ref) = creds.as_ref() {
            let query_pairs: Vec<(String, String)> = target
                .url
                .query_pairs()
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            let canonical_query = canonical_query_string(&query_pairs);
            let amz_date = amz_now();
            let signed = sign_s3_request(&S3SignInput {
                method: method_str,
                host: &target.host_header,
                canonical_uri: &target.canonical_uri,
                canonical_query: &canonical_query,
                extra_headers: &extra_headers,
                payload_hash: EMPTY_PAYLOAD_SHA256,
                region: &region,
                amz_date: &amz_date,
                access_key_id: &creds_ref.access_key_id,
                secret_access_key: &creds_ref.secret_access_key,
                session_token: creds_ref.session_token.as_deref(),
            });
            upstream_req = upstream_req
                .header("x-amz-date", signed.amz_date)
                .header("x-amz-content-sha256", signed.content_sha256)
                .header(header::AUTHORIZATION, signed.authorization);
            if let Some(token) = creds_ref.session_token.as_deref() {
                upstream_req = upstream_req.header("x-amz-security-token", token);
            }
        }

        let upstream_resp = match upstream_req.send().await {
            Ok(response) => response,
            Err(error) => {
                let message = sanitize_error_message(
                    &format!("Upstream S3 request failed: {error}"),
                    creds.as_ref(),
                );
                return error_response(StatusCode::BAD_GATEWAY, &message, origin_ref);
            }
        };

        let upstream_status = StatusCode::from_u16(upstream_resp.status().as_u16())
            .unwrap_or(StatusCode::BAD_GATEWAY);
        let upstream_headers = upstream_resp.headers().clone();

        // Never follow redirects automatically. On standard AWS S3 only, retry
        // once if S3 indicates the authoritative bucket region.
        // Note: 304 Not Modified is in the 3xx range but is not a redirect.
        if upstream_status.is_redirection() && upstream_status != StatusCode::NOT_MODIFIED {
            let body = if is_head {
                Vec::new()
            } else {
                read_limited_response_body(upstream_resp, MAX_ERROR_BODY_BYTES)
                    .await
                    .unwrap_or_default()
            };
            if entry.endpoint.is_none() && !retried_region {
                if let Some(new_region) = extract_redirected_aws_region(&upstream_headers, &body) {
                    if new_region != region {
                        *entry
                            .region
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner()) = new_region;
                        retried_region = true;
                        continue;
                    }
                }
            }
            return error_response(
                StatusCode::BAD_GATEWAY,
                "Refusing to follow unvalidated redirect from upstream S3 endpoint.",
                origin_ref,
            );
        }

        // Read bounded body (empty for HEAD or 304 Not Modified).
        let is_error = upstream_status.is_client_error() || upstream_status.is_server_error();
        let is_ranged = upstream_status == StatusCode::PARTIAL_CONTENT
            || forwarded.headers.iter().any(|(name, _)| *name == "range");
        let response_limit = registry.max_response_bytes(is_ranged);
        let body = if is_head || upstream_status == StatusCode::NOT_MODIFIED {
            Vec::new()
        } else if is_error {
            // Keep error XML bodies bounded independently of data caps; if an
            // upstream error page exceeds 64 KiB, discard it instead of turning
            // an upstream 4xx/5xx into 413 Payload Too Large.
            read_limited_response_body(upstream_resp, MAX_ERROR_BODY_BYTES)
                .await
                .unwrap_or_default()
        } else {
            match read_limited_response_body(upstream_resp, response_limit).await {
                Ok(bytes) => bytes,
                Err(error) if error.contains("exceeds the") => {
                    return error_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        &format!("S3 response exceeds the {response_limit}-byte streaming limit."),
                        origin_ref,
                    );
                }
                Err(error) => {
                    let message = sanitize_error_message(&error, creds.as_ref());
                    return error_response(StatusCode::BAD_GATEWAY, &message, origin_ref);
                }
            }
        };

        // Retry once on wrong-region 400 AuthorizationHeaderMalformed (standard AWS S3).
        if upstream_status == StatusCode::BAD_REQUEST && entry.endpoint.is_none() && !retried_region
        {
            if let Some(new_region) = extract_redirected_aws_region(&upstream_headers, &body) {
                if new_region != region {
                    *entry
                        .region
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = new_region;
                    retried_region = true;
                    continue;
                }
            }
        }

        // Retry once when upstream S3 reports an expired temporary token.
        // HEAD responses carry no body, so retry a refreshable HEAD on 403 once.
        if !retried_expired
            && entry.credential_config.is_refreshable()
            && (is_expired_token_error(upstream_status, &body)
                || (is_head && upstream_status == StatusCode::FORBIDDEN))
        {
            retried_expired = true;
            force_refresh_creds = true;
            continue;
        }

        // Build response with safe headers and CORS headers for webview readers.
        let mut builder = apply_cors_headers(
            Response::builder()
                .status(upstream_status)
                .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, EXPOSED_CORS_HEADERS),
            origin_ref,
        );

        let content_type = upstream_headers
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|val| val.to_str().ok())
            .and_then(sanitize_safe_header_value)
            .unwrap_or_else(|| {
                if is_error {
                    "text/plain; charset=utf-8".to_string()
                } else {
                    infer_content_type_from_key(&entry.key).to_string()
                }
            });
        builder = builder.header(header::CONTENT_TYPE, content_type);

        if matches!(
            upstream_status,
            StatusCode::OK | StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE
        ) {
            builder = builder.header(header::ACCEPT_RANGES, "bytes");
        }

        if let Some(content_range) = upstream_headers
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|val| val.to_str().ok())
            .and_then(sanitize_safe_header_value)
        {
            builder = builder.header(header::CONTENT_RANGE, content_range);
        }

        if let Some(etag) = upstream_headers
            .get(reqwest::header::ETAG)
            .and_then(|val| val.to_str().ok())
            .and_then(sanitize_safe_header_value)
        {
            builder = builder.header(header::ETAG, etag);
        }

        if let Some(last_modified) = upstream_headers
            .get(reqwest::header::LAST_MODIFIED)
            .and_then(|val| val.to_str().ok())
            .and_then(sanitize_safe_header_value)
        {
            builder = builder.header(header::LAST_MODIFIED, last_modified);
        }

        let cache_control = upstream_headers
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|val| val.to_str().ok())
            .and_then(sanitize_safe_header_value)
            .unwrap_or_else(|| "private, no-store".to_string());
        builder = builder.header(header::CACHE_CONTROL, cache_control);

        let response_body = if is_error && !body.is_empty() {
            let text = String::from_utf8_lossy(&body);
            sanitize_error_message(&text, creds.as_ref()).into_bytes()
        } else {
            body
        };

        if is_head {
            // For HEAD responses, reqwest/hyper reports body `content_length()`
            // as 0 because there is no response body; forward the upstream
            // `Content-Length` header directly so readers learn object size.
            if let Some(len) = upstream_headers
                .get(reqwest::header::CONTENT_LENGTH)
                .and_then(|val| val.to_str().ok())
                .and_then(sanitize_safe_header_value)
            {
                builder = builder.header(header::CONTENT_LENGTH, len);
            }
        } else if upstream_status != StatusCode::NOT_MODIFIED {
            builder = builder.header(header::CONTENT_LENGTH, response_body.len().to_string());
        }

        return builder
            .body(response_body)
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }
}

#[cfg(test)]
fn execute_s3_media_request_blocking(
    registry: &S3MediaRegistry,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    tauri::async_runtime::block_on(execute_s3_media_request(registry, request))
}

// ---------------------------------------------------------------------------
// Native signed S3 XML operations (ListBuckets, ListObjectsV2, region probe)
// ---------------------------------------------------------------------------

/// Input payload for `s3_signed_xml_request`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3SignedXmlRequest {
    /// Bucket name, or empty string for service-level `ListBuckets` (`GET /`).
    #[serde(default)]
    pub bucket: String,
    /// Optional object key (normally empty for bucket listings).
    #[serde(default)]
    pub key: String,
    /// Query parameters (e.g. `list-type=2`, `prefix=...`, `max-keys=200`).
    #[serde(default)]
    pub query: Vec<(String, String)>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub path_style: bool,
    #[serde(default)]
    pub allow_private_endpoint: bool,
    pub source: String,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub keys: Option<AwsKeysInput>,
    #[serde(default)]
    pub role: Option<AwsRoleInput>,
}

/// Response returned by `s3_signed_xml_request` (never carries credentials).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct S3SignedXmlResponse {
    pub status: u16,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

/// Build the target URL, `Host` header, and canonical URI for an S3 XML request
/// (supporting empty bucket for `ListBuckets` and empty key for `ListObjectsV2`).
fn build_s3_xml_target_url(
    bucket: &str,
    key: &str,
    region: &str,
    endpoint: Option<&str>,
    path_style: bool,
    query: &[(String, String)],
) -> Result<(S3TargetUrl, String), String> {
    if !bucket.is_empty() {
        validate_bucket_name(bucket)?;
    }
    if !key.is_empty() {
        validate_object_key(key)?;
    }
    let trimmed_endpoint = endpoint
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.trim_end_matches('/'));
    validate_signing_region(region, trimmed_endpoint.is_some())?;

    let encoded_key = if key.is_empty() {
        String::new()
    } else {
        encode_s3_key_segments(key)
    };

    let base_url = if let Some(ep) = trimmed_endpoint {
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
        if bucket.is_empty() {
            format!("{scheme}://{host_header}{prefix}/")
        } else {
            let base_host = base.host_str().unwrap_or_default();
            let bare = base_host.trim_start_matches('[').trim_end_matches(']');
            let force_path_style = path_style
                || bucket.contains('.')
                || bare.parse::<IpAddr>().is_ok()
                || bare.eq_ignore_ascii_case("localhost");
            if force_path_style {
                let encoded_bucket = percent_encode_rfc3986(bucket);
                if encoded_key.is_empty() {
                    format!("{scheme}://{host_header}{prefix}/{encoded_bucket}/")
                } else {
                    format!("{scheme}://{host_header}{prefix}/{encoded_bucket}/{encoded_key}")
                }
            } else if encoded_key.is_empty() {
                format!("{scheme}://{bucket}.{host_header}{prefix}/")
            } else {
                format!("{scheme}://{bucket}.{host_header}{prefix}/{encoded_key}")
            }
        }
    } else {
        let host = if region == "us-east-1" {
            "s3.amazonaws.com".to_string()
        } else if region.starts_with("cn-") {
            format!("s3.{region}.amazonaws.com.cn")
        } else {
            format!("s3.{region}.amazonaws.com")
        };
        if bucket.is_empty() {
            format!("https://{host}/")
        } else if path_style || bucket.contains('.') {
            let encoded_bucket = percent_encode_rfc3986(bucket);
            if encoded_key.is_empty() {
                format!("https://{host}/{encoded_bucket}/")
            } else {
                format!("https://{host}/{encoded_bucket}/{encoded_key}")
            }
        } else if encoded_key.is_empty() {
            format!("https://{bucket}.{host}/")
        } else {
            format!("https://{bucket}.{host}/{encoded_key}")
        }
    };

    let canonical_query = canonical_query_string(query);
    let full_url = if canonical_query.is_empty() {
        base_url
    } else {
        format!("{base_url}?{canonical_query}")
    };
    let url = reqwest::Url::parse(&full_url)
        .map_err(|error| format!("Could not construct S3 request URL: {error}"))?;
    let host_header = format_host_header(&url)?;
    let canonical_uri = if url.path().is_empty() {
        "/".to_string()
    } else {
        url.path().to_string()
    };
    Ok((
        S3TargetUrl {
            url,
            host_header,
            canonical_uri,
        },
        canonical_query,
    ))
}

/// Restrict `s3_signed_xml_request` strictly to bucket/service listing
/// operations (`ListBuckets`, `ListObjectsV2`, `ListObjects`) so a compromised
/// webview cannot use it as a general-purpose signed GET to read arbitrary
/// objects or bucket subresources (`acl`, `policy`, `tagging`, `versions`, etc.).
fn validate_s3_listing_xml_request(
    bucket: &str,
    key: &str,
    query: &[(String, String)],
) -> Result<(), String> {
    if !key.is_empty() {
        return Err(
            "s3_signed_xml_request only supports bucket and service listing operations (key must be empty)."
                .to_string(),
        );
    }
    for (param_name, param_value) in query {
        let trimmed = param_name.trim();
        let lower = trimmed.to_ascii_lowercase();
        let allowed = if bucket.is_empty() {
            matches!(
                lower.as_str(),
                "max-buckets" | "continuation-token" | "prefix" | "bucket-region"
            )
        } else {
            matches!(
                lower.as_str(),
                "list-type"
                    | "prefix"
                    | "delimiter"
                    | "continuation-token"
                    | "max-keys"
                    | "start-after"
                    | "marker"
                    | "encoding-type"
                    | "fetch-owner"
            )
        };
        if !allowed {
            return Err(format!(
                "Query parameter \"{trimmed}\" is not permitted for S3 listing requests."
            ));
        }
        if lower == "list-type" && param_value.trim() != "2" {
            return Err(format!(
                "Unsupported S3 list-type \"{}\" (expected \"2\").",
                param_value.trim()
            ));
        }
    }
    Ok(())
}

async fn execute_s3_signed_xml_request_with_resolver(
    request: S3SignedXmlRequest,
    auto_retry_region: bool,
    allowed_ambient_origins: &HashSet<String>,
    resolver: Arc<CredentialResolverFn>,
) -> Result<S3SignedXmlResponse, String> {
    let bucket = request.bucket.trim().to_string();
    let key = request.key;
    validate_s3_listing_xml_request(&bucket, &key, &request.query)?;
    if !bucket.is_empty() {
        validate_bucket_name(&bucket)?;
    }
    let source = request.source.trim().to_ascii_lowercase();
    if !matches!(
        source.as_str(),
        "profile" | "environment" | "instance" | "keys" | "anonymous"
    ) {
        return Err(format!("Unsupported S3 credential source \"{source}\"."));
    }
    let endpoint = request
        .endpoint
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty());
    validate_ambient_custom_endpoint(&source, endpoint.as_deref(), allowed_ambient_origins)?;
    let has_custom_endpoint = endpoint.is_some();
    let is_custom_non_aws = endpoint
        .as_deref()
        .is_some_and(|ep| !is_standard_aws_s3_endpoint(ep));
    let allow_private_endpoint = is_custom_non_aws && request.allow_private_endpoint;

    let requested_region = request
        .region
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    if let Some(region) = requested_region.as_deref() {
        validate_signing_region(region, has_custom_endpoint)?;
    }

    let credential_config = S3CredentialConfig {
        source,
        profile: request
            .profile
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty()),
        keys: request.keys,
        role: request.role,
        requested_region: requested_region.clone(),
    };

    let creds = if credential_config.is_anonymous() {
        None
    } else {
        let cfg = credential_config.clone();
        let resolved = tauri::async_runtime::spawn_blocking(move || resolver(&cfg))
            .await
            .map_err(|error| format!("S3 credential resolution task failed: {error}"))?
            .map_err(|error| sanitize_error_with_config(&error, None, Some(&credential_config)))?;
        Some(resolved)
    };

    let mut region = if bucket.is_empty() && !has_custom_endpoint {
        requested_region.unwrap_or_else(|| DEFAULT_S3_REGION.to_string())
    } else {
        requested_region
            .or_else(|| {
                creds
                    .as_ref()
                    .and_then(|c| c.region.clone())
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| validate_signing_region(value, has_custom_endpoint).is_ok())
            })
            .unwrap_or_else(|| DEFAULT_S3_REGION.to_string())
    };

    let mut retried_region = false;
    loop {
        let (target, canonical_query) = build_s3_xml_target_url(
            &bucket,
            &key,
            &region,
            endpoint.as_deref(),
            request.path_style,
            &request.query,
        )?;
        let target_url = target.url.clone();
        let is_authenticated = creds.is_some();
        tauri::async_runtime::spawn_blocking(move || {
            validate_s3_target_url(
                &target_url,
                has_custom_endpoint,
                allow_private_endpoint,
                is_authenticated,
            )
        })
        .await
        .map_err(|error| format!("S3 target validation failed: {error}"))??;

        let dns_policy =
            s3_dns_policy(target.url.scheme(), creds.is_some(), allow_private_endpoint);
        let client = s3_async_http_client(dns_policy)?;
        let mut upstream_req = client
            .get(target.url.clone())
            .timeout(S3_XML_REQUEST_TIMEOUT);

        if let Some(creds_ref) = creds.as_ref() {
            let amz_date = amz_now();
            let signed = sign_s3_request(&S3SignInput {
                method: "GET",
                host: &target.host_header,
                canonical_uri: &target.canonical_uri,
                canonical_query: &canonical_query,
                extra_headers: &[],
                payload_hash: EMPTY_PAYLOAD_SHA256,
                region: &region,
                amz_date: &amz_date,
                access_key_id: &creds_ref.access_key_id,
                secret_access_key: &creds_ref.secret_access_key,
                session_token: creds_ref.session_token.as_deref(),
            });
            upstream_req = upstream_req
                .header("x-amz-date", signed.amz_date)
                .header("x-amz-content-sha256", signed.content_sha256)
                .header(header::AUTHORIZATION, signed.authorization);
            if let Some(token) = creds_ref.session_token.as_deref() {
                upstream_req = upstream_req.header("x-amz-security-token", token);
            }
        }

        let upstream_resp = upstream_req.send().await.map_err(|error| {
            sanitize_error_with_config(
                &format!("S3 request failed: {error}"),
                creds.as_ref(),
                Some(&credential_config),
            )
        })?;
        let status = upstream_resp.status().as_u16();
        let upstream_headers = upstream_resp.headers().clone();
        let body_bytes = read_limited_response_body(upstream_resp, MAX_XML_RESPONSE_BYTES)
            .await
            .map_err(|error| {
                sanitize_error_with_config(&error, creds.as_ref(), Some(&credential_config))
            })?;

        let is_standard_aws_endpoint = endpoint.as_deref().is_none_or(is_standard_aws_s3_endpoint);
        let learned_region = if !bucket.is_empty() {
            if is_standard_aws_endpoint {
                extract_redirected_aws_region(&upstream_headers, &body_bytes)
            } else {
                upstream_headers
                    .get("x-amz-bucket-region")
                    .and_then(|value| value.to_str().ok())
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| validate_signing_region(value, true).is_ok())
            }
        } else {
            None
        };

        if auto_retry_region
            && endpoint.is_none()
            && !retried_region
            && matches!(status, 301 | 307 | 400)
            && learned_region.as_deref().is_some_and(|r| r != region)
        {
            region = learned_region.unwrap();
            retried_region = true;
            continue;
        }

        // Preserve object keys in successful 2xx XML payloads (e.g. an object
        // key that happens to contain a short disposable secret such as
        // `minioadmin/dem.tif`). Apply credential redaction only to error
        // responses and diagnostic messages.
        let raw_body = String::from_utf8_lossy(&body_bytes);
        let body_text = if (200..300).contains(&status) {
            raw_body.into_owned()
        } else {
            sanitize_error_with_config(&raw_body, creds.as_ref(), Some(&credential_config))
        };
        let reported_region = learned_region.or_else(|| {
            if status == 200 && !bucket.is_empty() && is_standard_aws_endpoint {
                Some(region.clone())
            } else {
                None
            }
        });
        return Ok(S3SignedXmlResponse {
            status,
            body: body_text,
            region: reported_region,
        });
    }
}

/// Execute a signed S3 XML request (`ListBuckets`, `ListObjectsV2`, etc.)
/// natively inside Rust so Rust-resolved ambient AWS credentials (`profile`,
/// `environment`, `instance`, and STS `AssumeRole`) never cross IPC into the
/// webview. For user-entered `keys` connections, the webview sends those keys
/// in the request for signing.
#[tauri::command]
pub async fn s3_signed_xml_request(
    app: AppHandle,
    request: S3SignedXmlRequest,
) -> Result<S3SignedXmlResponse, String> {
    let app_for_allowlist = app.clone();
    let allowed_ambient = tauri::async_runtime::spawn_blocking(move || {
        load_effective_ambient_allowlist(&app_for_allowlist)
    })
    .await
    .map_err(|error| format!("Could not read ambient S3 endpoint allowlist: {error}"))?;
    execute_s3_signed_xml_request_with_resolver(
        request,
        true,
        &allowed_ambient,
        Arc::new(default_credential_resolver),
    )
    .await
}

/// Add or remove a custom non-AWS endpoint origin in the Rust-owned ambient
/// credential allowlist (`<app_data_dir>/s3-ambient-endpoints.json`).
/// Adding a new origin requires native OS confirmation so webview JavaScript
/// cannot silently allowlist an arbitrary custom endpoint for ambient AWS
/// credentials. Revoking an origin immediately evicts any active ambient
/// `geolibre-s3://` capability handles targeting that origin.
#[tauri::command]
pub async fn s3_set_ambient_custom_endpoint_allowed(
    app: AppHandle,
    endpoint: String,
    allowed: bool,
) -> Result<Vec<String>, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    let app_for_dialog = app.clone();
    let endpoint_for_eviction = endpoint.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        set_ambient_endpoint_allowed_checked(&app_data_dir, &endpoint, allowed, |origin| {
            // Security-boundary dialog copy intentionally stays owned by trusted
            // Rust rather than webview IPC arguments so a compromised webview
            // cannot spoof the confirmation prompt.
            app_for_dialog
                .dialog()
                .message(format!(
                    "Allow GeoLibre to send AWS profile, environment, or instance credentials to this custom S3 endpoint?\n\n{origin}\n\nOnly allow endpoints you trust, as signed requests include your AWS key ID and session token."
                ))
                .title("Allow ambient AWS credentials")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Allow".to_string(),
                    "Cancel".to_string(),
                ))
                .blocking_show()
        })
    })
    .await
    .map_err(|error| format!("Could not update ambient S3 endpoint allowlist: {error}"))?;
    if !allowed {
        app.state::<S3MediaRegistry>()
            .revoke_ambient_endpoint_origin(&endpoint_for_eviction);
    }
    result
}

/// List custom non-AWS endpoint origins currently opted into ambient AWS
/// credentials (combining persisted settings and `GEOLIBRE_S3_ALLOW_AMBIENT_ENDPOINTS`).
/// Propagates persisted allowlist read errors so Settings never treats a
/// partial env-only list as proof that a saved origin is already revoked.
#[tauri::command]
pub async fn s3_list_ambient_custom_endpoints(app: AppHandle) -> Result<Vec<String>, String> {
    let app_for_allowlist = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut list: Vec<String> = load_effective_ambient_allowlist_checked(&app_for_allowlist)?
            .into_iter()
            .collect();
        list.sort();
        Ok(list)
    })
    .await
    .map_err(|error| format!("Could not list ambient S3 endpoints: {error}"))?
}

// ---------------------------------------------------------------------------
// Tauri protocol handler and commands
// ---------------------------------------------------------------------------

/// Handle a `geolibre-s3://` custom URI scheme request asynchronously on the
/// Tokio async runtime without occupying a blocking thread-pool worker for
/// network I/O.
pub(crate) fn handle_s3_media_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    tauri::async_runtime::spawn(async move {
        let registry = app.state::<S3MediaRegistry>().inner().clone();
        let response = execute_s3_media_request(&registry, &request).await;
        responder.respond(response);
    });
}

/// Register an S3/MinIO object in Rust and return an opaque session-scoped
/// capability handle for `geolibre-s3://` range streaming.
#[tauri::command]
pub async fn register_s3_media_object(
    app: AppHandle,
    request: RegisterS3MediaObjectRequest,
    state: tauri::State<'_, S3MediaRegistry>,
) -> Result<RegisteredS3MediaObject, String> {
    let registry = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        registry.register_with_ambient_allowlist_loader(request, || {
            load_effective_ambient_allowlist(&app)
        })
    })
    .await
    .map_err(|error| format!("S3 media registration task failed: {error}"))?
}

/// Revoke a single `geolibre-s3` capability handle.
#[tauri::command]
pub fn revoke_s3_media_object(
    handle: String,
    state: tauri::State<'_, S3MediaRegistry>,
) -> Result<bool, String> {
    Ok(state.revoke(&handle))
}

/// Revoke all `geolibre-s3` capability handles (or only those tagged with
/// `connection_id`).
#[tauri::command]
pub fn clear_s3_media_objects(
    connection_id: Option<String>,
    state: tauri::State<'_, S3MediaRegistry>,
) -> Result<usize, String> {
    Ok(state.clear(connection_id.as_deref()))
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_client::{
        extra_ca_certificates_from_path, load_client_identity_from, HTTP_CLIENT_CERT_PASSWORD_ENV,
    };
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    fn test_creds(
        access_key: &str,
        secret_key: &str,
        session_token: Option<&str>,
        expiration: Option<i64>,
    ) -> AwsResolvedCredentials {
        AwsResolvedCredentials {
            access_key_id: access_key.to_string(),
            secret_access_key: secret_key.to_string(),
            session_token: session_token.map(String::from),
            expiration,
            region: Some("us-east-1".to_string()),
        }
    }

    #[test]
    fn signs_official_aws_s3_get_range_test_vector() {
        // Official AWS S3 SigV4 documentation example: "Example: GET Object"
        // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
        let extra = vec![("range", "bytes=0-9".to_string())];
        let signed = sign_s3_request(&S3SignInput {
            method: "GET",
            host: "examplebucket.s3.amazonaws.com",
            canonical_uri: "/test.txt",
            canonical_query: "",
            extra_headers: &extra,
            payload_hash: EMPTY_PAYLOAD_SHA256,
            region: "us-east-1",
            amz_date: "20130524T000000Z",
            access_key_id: "AKIAIOSFODNN7EXAMPLE",
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            session_token: None,
        });
        assert_eq!(
            signed.signed_headers,
            "host;range;x-amz-content-sha256;x-amz-date"
        );
        assert_eq!(
            signed.signature,
            "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
        assert_eq!(
            signed.authorization,
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, \
             SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, \
             Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn signs_with_session_token_requester_pays_and_path_style_minio_special_chars() {
        let target = build_s3_target_url(
            "my-bucket",
            "folder/dem + 2026 (v1).tif",
            "us-east-1",
            Some("http://127.0.0.1:9000/s3"),
            true,
        )
        .unwrap();
        assert_eq!(target.host_header, "127.0.0.1:9000");
        assert_eq!(
            target.canonical_uri,
            "/s3/my-bucket/folder/dem%20%2B%202026%20%28v1%29.tif"
        );
        assert_eq!(
            target.url.as_str(),
            "http://127.0.0.1:9000/s3/my-bucket/folder/dem%20%2B%202026%20%28v1%29.tif"
        );

        let extra = vec![
            ("range", "bytes=0-1023".to_string()),
            ("x-amz-request-payer", "requester".to_string()),
        ];
        let signed = sign_s3_request(&S3SignInput {
            method: "GET",
            host: &target.host_header,
            canonical_uri: &target.canonical_uri,
            canonical_query: "",
            extra_headers: &extra,
            payload_hash: EMPTY_PAYLOAD_SHA256,
            region: "us-east-1",
            amz_date: "20260401T120000Z",
            access_key_id: "ASIATESTKEY",
            secret_access_key: "super-secret-value",
            session_token: Some("session-tok-abc"),
        });
        assert_eq!(
            signed.signed_headers,
            "host;range;x-amz-content-sha256;x-amz-date;x-amz-request-payer;x-amz-security-token"
        );
        assert_eq!(signed.signature.len(), 64);
        assert!(!signed.authorization.contains("super-secret-value"));
        assert!(!signed.authorization.contains("session-tok-abc"));
    }

    #[test]
    fn encodes_s3_paths_and_rejects_traversal_and_unsafe_buckets() {
        assert_eq!(encode_s3_path(""), "/");
        assert_eq!(
            encode_s3_path("a/b c/d+e~f_g-h.tif"),
            "/a/b%20c/d%2Be~f_g-h.tif"
        );
        assert_eq!(
            canonical_query_string(&[
                ("b".to_string(), "2".to_string()),
                ("a".to_string(), "x y".to_string()),
            ]),
            "a=x%20y&b=2"
        );
        assert!(
            build_s3_target_url("good-bucket", "../escape.tif", "us-east-1", None, false).is_err()
        );
        assert!(build_s3_target_url("good-bucket", "a/./b.tif", "us-east-1", None, false).is_err());
        assert!(build_s3_target_url("bad@bucket", "a.tif", "us-east-1", None, false).is_err());
    }

    #[test]
    fn enforces_ssrf_guard_and_requires_opt_in_for_private_minio() {
        // Metadata / link-local IPs are always blocked even with opt-in.
        let metadata_url = reqwest::Url::parse("http://169.254.169.254/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&metadata_url, true, true, true).is_err());
        assert!(validate_s3_target_url(&metadata_url, true, false, true).is_err());

        let ipv6_imds = reqwest::Url::parse("http://[fd00:ec2::254]/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&ipv6_imds, true, true, true).is_err());

        // Loopback MinIO requires `allow_private_endpoint = true`.
        let loopback_url = reqwest::Url::parse("http://127.0.0.1:9000/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&loopback_url, true, false, true).is_err());
        assert!(validate_s3_target_url(&loopback_url, true, true, true).is_ok());

        // RFC 1918 LAN MinIO also requires `allow_private_endpoint = true`.
        let lan_url = reqwest::Url::parse("http://192.168.1.50:9000/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&lan_url, true, false, true).is_err());
        assert!(validate_s3_target_url(&lan_url, true, true, true).is_ok());

        // Plaintext HTTP to a public IP is refused for authenticated connections,
        // while HTTPS to the same public IP and anonymous HTTP are permitted.
        let public_http = reqwest::Url::parse("http://93.184.216.34/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&public_http, true, true, true).is_err());
        assert!(validate_s3_target_url(&public_http, true, true, false).is_ok());
        let public_https = reqwest::Url::parse("https://93.184.216.34/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&public_https, true, true, true).is_ok());
    }

    #[test]
    fn parses_platform_uri_forms_and_rejects_bad_handles() {
        let handle = "a".repeat(64);
        assert_eq!(
            parse_s3_media_handle(&format!("geolibre-s3://localhost/object/{handle}/dem.tif"))
                .unwrap(),
            handle
        );
        assert_eq!(
            parse_s3_media_handle(&format!(
                "http://geolibre-s3.localhost/object/{handle}/tiles.pmtiles"
            ))
            .unwrap(),
            handle
        );
        assert_eq!(
            parse_s3_media_handle(&format!("geolibre-s3://localhost/object/{handle}")).unwrap(),
            handle
        );
        assert!(parse_s3_media_handle("geolibre-s3://localhost/object/too-short").is_err());
        assert!(parse_s3_media_handle(&format!("https://evil.example/object/{handle}")).is_err());
        assert!(
            parse_s3_media_handle(&format!("geolibre-s3://localhost/object/{handle}/a/b")).is_err()
        );
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> (String, HashMap<String, String>) {
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut request_line = String::new();
        reader.read_line(&mut request_line).unwrap();
        let mut headers = HashMap::new();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).unwrap();
            if n == 0 || line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
        (request_line.trim().to_string(), headers)
    }

    #[test]
    fn end_to_end_range_get_head_options_and_revocation() {
        let payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // 1. GET with Range: bytes=4-11
            let (mut s1, _) = listener.accept().unwrap();
            let (line1, h1) = read_http_request(&mut s1);
            assert!(
                line1.starts_with("GET /private-bkt/rasters/dem.tif HTTP/1.1"),
                "{line1}"
            );
            assert_eq!(h1.get("range").map(String::as_str), Some("bytes=4-11"));
            assert!(h1
                .get("authorization")
                .is_some_and(|v| v.starts_with("AWS4-HMAC-SHA256 Credential=AKIASTATIC/")));
            assert_eq!(
                h1.get("x-amz-content-sha256").map(String::as_str),
                Some(EMPTY_PAYLOAD_SHA256)
            );
            assert_eq!(
                h1.get("x-amz-security-token").map(String::as_str),
                Some("SECRET_SESSION_TOKEN_XYZ")
            );
            assert_eq!(
                h1.get("x-amz-request-payer").map(String::as_str),
                Some("requester")
            );
            let slice = &payload[4..=11];
            let resp1 = format!(
                "HTTP/1.1 206 Partial Content\r\n\
                 Content-Type: image/tiff\r\n\
                 Content-Length: {}\r\n\
                 Content-Range: bytes 4-11/{}\r\n\
                 Accept-Ranges: bytes\r\n\
                 ETag: \"etag-123\"\r\n\
                 Last-Modified: Wed, 01 Apr 2026 00:00:00 GMT\r\n\
                 Connection: close\r\n\r\n",
                slice.len(),
                payload.len()
            );
            s1.write_all(resp1.as_bytes()).unwrap();
            s1.write_all(slice).unwrap();

            // 2. HEAD request
            let (mut s2, _) = listener.accept().unwrap();
            let (line2, h2) = read_http_request(&mut s2);
            assert!(
                line2.starts_with("HEAD /private-bkt/rasters/dem.tif HTTP/1.1"),
                "{line2}"
            );
            assert!(h2.contains_key("authorization"));
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: image/tiff\r\n\
                 Content-Length: {}\r\n\
                 Accept-Ranges: bytes\r\n\
                 ETag: \"etag-123\"\r\n\
                 Connection: close\r\n\r\n",
                payload.len()
            );
            s2.write_all(resp2.as_bytes()).unwrap();
        });

        let secret = "VERY_SECRET_AWS_KEY_DO_NOT_LEAK";
        let token = "SECRET_SESSION_TOKEN_XYZ";
        let registry = S3MediaRegistry::with_resolver_and_limits(
            16,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| Ok(test_creds("AKIASTATIC", secret, Some(token), None))),
        );

        let allowlist = HashSet::from([format!("http://{addr}")]);
        let registered = registry
            .register_with_ambient_allowlist(
                RegisterS3MediaObjectRequest {
                    bucket: "private-bkt".to_string(),
                    key: "rasters/dem.tif".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some(format!("http://{addr}")),
                    path_style: true,
                    requester_pays: true,
                    allow_private_endpoint: true,
                    connection_id: Some("conn-1".to_string()),
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                    ttl_secs: Some(300),
                },
                &allowlist,
            )
            .unwrap();
        assert_eq!(registered.handle.len(), 64);
        assert!(registered.path.ends_with("/dem.tif"));

        let uri = format!("geolibre-s3://localhost{}", registered.path);

        // OPTIONS CORS preflight
        let preflight = Request::builder()
            .method(Method::OPTIONS)
            .uri(&uri)
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();
        let preflight_resp = execute_s3_media_request_blocking(&registry, &preflight);
        assert_eq!(preflight_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            preflight_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap(),
            "tauri://localhost"
        );
        assert!(preflight_resp
            .headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("Content-Range"));

        // GET with Range -> 206 Partial Content
        let range_req = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::ORIGIN, "tauri://localhost")
            .header(header::RANGE, "bytes=4-11")
            .body(Vec::new())
            .unwrap();
        let range_resp = execute_s3_media_request_blocking(&registry, &range_req);
        assert_eq!(range_resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(range_resp.body(), b"456789AB");
        assert_eq!(
            range_resp.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes 4-11/36"
        );
        assert_eq!(
            range_resp.headers().get(header::ACCEPT_RANGES).unwrap(),
            "bytes"
        );
        assert_eq!(
            range_resp.headers().get(header::ETAG).unwrap(),
            "\"etag-123\""
        );
        assert_eq!(
            range_resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap(),
            "tauri://localhost"
        );

        // HEAD request
        let head_req = Request::builder()
            .method(Method::HEAD)
            .uri(&uri)
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();
        let head_resp = execute_s3_media_request_blocking(&registry, &head_req);
        assert_eq!(head_resp.status(), StatusCode::OK);
        assert!(head_resp.body().is_empty());
        assert_eq!(
            head_resp.headers().get(header::CONTENT_LENGTH).unwrap(),
            "36"
        );
        assert_eq!(
            head_resp.headers().get(header::ACCEPT_RANGES).unwrap(),
            "bytes"
        );

        // Invalid / unknown handle -> 403 Forbidden
        let bad_req = Request::builder()
            .method(Method::GET)
            .uri(format!("geolibre-s3://localhost/object/{}", "0".repeat(64)))
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            execute_s3_media_request_blocking(&registry, &bad_req).status(),
            StatusCode::FORBIDDEN
        );

        // Non-bundled remote origin -> 403 Forbidden
        let evil_origin_req = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::ORIGIN, "https://evil.example")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            execute_s3_media_request_blocking(&registry, &evil_origin_req).status(),
            StatusCode::FORBIDDEN
        );

        // Revoke handle -> subsequent GET returns 403 Forbidden
        assert!(registry.revoke(&registered.handle));
        assert!(!registry.revoke(&registered.handle));
        let revoked_resp = execute_s3_media_request_blocking(&registry, &range_req);
        assert_eq!(revoked_resp.status(), StatusCode::FORBIDDEN);

        server.join().unwrap();
    }

    #[test]
    fn rejects_redirects_enforces_size_cap_and_never_leaks_secrets() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let secret = "TOP_SECRET_KEY_987654";
        let token = "TOP_SECRET_TOKEN_123456";

        let server = std::thread::spawn(move || {
            // 1. 302 Redirect must NOT be followed
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 302 Found\r\nLocation: http://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();

            // 2. Oversized 200 OK body (exceeds 16-byte test cap)
            let (mut s2, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s2);
            s2.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 32\r\nConnection: close\r\n\r\n01234567890123456789012345678901",
            )
            .unwrap();

            // 3. Error echoing secret/token must be sanitized
            let (mut s3, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s3);
            let err_body = format!(
                "<Error><Code>AccessDenied</Code><Message>leaked {secret} and {token}</Message></Error>"
            );
            write!(
                s3,
                "HTTP/1.1 403 Forbidden\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_body}",
                err_body.len()
            )
            .unwrap();
        });

        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            16,
            16,
            Arc::new(move |_| Ok(test_creds("AKIACAP", secret, Some(token), None))),
        );
        let reg = registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "big.parquet".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: Some(format!("http://{addr}")),
                path_style: true,
                requester_pays: false,
                allow_private_endpoint: true,
                connection_id: None,
                source: "keys".to_string(),
                profile: None,
                keys: None,
                role: None,
                ttl_secs: None,
            })
            .unwrap();
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("geolibre-s3://localhost{}", reg.path))
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();

        // 1. Redirect rejected with 502 Bad Gateway
        let redirect_resp = execute_s3_media_request_blocking(&registry, &req);
        assert_eq!(redirect_resp.status(), StatusCode::BAD_GATEWAY);

        // 2. Oversized response rejected with 413 Payload Too Large
        let cap_resp = execute_s3_media_request_blocking(&registry, &req);
        assert_eq!(cap_resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // 3. Error body never leaks secret_access_key or session_token
        let err_resp = execute_s3_media_request_blocking(&registry, &req);
        assert_eq!(err_resp.status(), StatusCode::FORBIDDEN);
        let err_text = String::from_utf8_lossy(err_resp.body());
        assert!(!err_text.contains(secret), "secret leaked: {err_text}");
        assert!(!err_text.contains(token), "token leaked: {err_text}");
        assert!(err_text.contains("[REDACTED]"));

        server.join().unwrap();
    }

    #[test]
    fn automatically_refreshes_expired_credentials_proactively_and_on_403() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // 1. First request arrives with token-2 (proactively refreshed from expired token-1)
            //    and mock S3 responds 403 ExpiredToken to trigger reactive retry.
            let (mut s1, _) = listener.accept().unwrap();
            let (_, h1) = read_http_request(&mut s1);
            assert_eq!(
                h1.get("x-amz-security-token").map(String::as_str),
                Some("token-2")
            );
            let expired_xml =
                "<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>";
            write!(
                s1,
                "HTTP/1.1 403 Forbidden\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{expired_xml}",
                expired_xml.len()
            )
            .unwrap();

            // 2. Retry arrives with token-3 and succeeds with 206 Partial Content.
            let (mut s2, _) = listener.accept().unwrap();
            let (_, h2) = read_http_request(&mut s2);
            assert_eq!(
                h2.get("x-amz-security-token").map(String::as_str),
                Some("token-3")
            );
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/10\r\nContent-Length: 4\r\nConnection: close\r\n\r\nGOOD",
            )
            .unwrap();
        });

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_resolver = Arc::clone(&calls);
        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| {
                let n = calls_resolver.fetch_add(1, AtomicOrdering::SeqCst) + 1;
                let expiration = if n == 1 {
                    // Already near expiry on registration -> triggers proactive refresh before request 1.
                    Some(now_ms() + 1_000)
                } else {
                    Some(now_ms() + 3_600_000)
                };
                Ok(test_creds(
                    &format!("ASIA{n}"),
                    &format!("secret-{n}"),
                    Some(&format!("token-{n}")),
                    expiration,
                ))
            }),
        );

        let allowlist = HashSet::from([format!("http://{addr}")]);
        let reg = registry
            .register_with_ambient_allowlist(
                RegisterS3MediaObjectRequest {
                    bucket: "bkt".to_string(),
                    key: "cloud.copc.laz".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some(format!("http://{addr}")),
                    path_style: true,
                    requester_pays: false,
                    allow_private_endpoint: true,
                    connection_id: Some("sso-conn".to_string()),
                    source: "profile".to_string(),
                    profile: Some("sso".to_string()),
                    keys: None,
                    role: None,
                    ttl_secs: Some(600),
                },
                &allowlist,
            )
            .unwrap();

        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("geolibre-s3://localhost{}", reg.path))
            .header(header::ORIGIN, "tauri://localhost")
            .header(header::RANGE, "bytes=0-3")
            .body(Vec::new())
            .unwrap();

        let resp = execute_s3_media_request_blocking(&registry, &req);
        assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(resp.body(), b"GOOD");
        // 1 initial registration + 1 proactive refresh + 1 reactive 403 ExpiredToken retry.
        assert_eq!(calls.load(AtomicOrdering::SeqCst), 3);

        // Clearing by connection_id removes the handle.
        assert_eq!(registry.clear(Some("other-conn")), 0);
        assert_eq!(registry.clear(Some("sso-conn")), 1);

        server.join().unwrap();
    }

    #[test]
    fn forwards_conditional_headers_and_preserves_304_and_416_status_codes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // 1. 304 Not Modified with If-None-Match forwarded and signed
            let (mut s1, _) = listener.accept().unwrap();
            let (_, h1) = read_http_request(&mut s1);
            assert_eq!(
                h1.get("if-none-match").map(String::as_str),
                Some("\"etag-v1\"")
            );
            assert!(h1
                .get("authorization")
                .is_some_and(|v| v.contains("if-none-match")));
            s1.write_all(
                b"HTTP/1.1 304 Not Modified\r\nETag: \"etag-v1\"\r\nConnection: close\r\n\r\n",
            )
            .unwrap();

            // 2. 416 Range Not Satisfiable with Content-Range preserved
            let (mut s2, _) = listener.accept().unwrap();
            let (_, h2) = read_http_request(&mut s2);
            assert_eq!(
                h2.get("range").map(String::as_str),
                Some("bytes=9999-10000")
            );
            assert_eq!(h2.get("if-range").map(String::as_str), Some("\"etag-v1\""));
            s2.write_all(
                b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */512\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        });

        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(|_| Ok(test_creds("AKIACOND", "secret", None, None))),
        );
        let reg = registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "tiles.pmtiles".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: Some(format!("http://{addr}")),
                path_style: true,
                requester_pays: false,
                allow_private_endpoint: true,
                connection_id: None,
                source: "keys".to_string(),
                profile: None,
                keys: None,
                role: None,
                ttl_secs: None,
            })
            .unwrap();
        let uri = format!("http://geolibre-s3.localhost{}", reg.path);

        let req_304 = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::ORIGIN, "http://tauri.localhost")
            .header(header::IF_NONE_MATCH, "\"etag-v1\"")
            .body(Vec::new())
            .unwrap();
        let resp_304 = execute_s3_media_request_blocking(&registry, &req_304);
        assert_eq!(resp_304.status(), StatusCode::NOT_MODIFIED);
        assert!(resp_304.body().is_empty());
        assert_eq!(resp_304.headers().get(header::ETAG).unwrap(), "\"etag-v1\"");

        let req_416 = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::ORIGIN, "http://tauri.localhost")
            .header(header::RANGE, "bytes=9999-10000")
            .header(header::IF_RANGE, "\"etag-v1\"")
            .body(Vec::new())
            .unwrap();
        let resp_416 = execute_s3_media_request_blocking(&registry, &req_416);
        assert_eq!(resp_416.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(
            resp_416.headers().get(header::CONTENT_RANGE).unwrap(),
            "bytes */512"
        );
        assert_eq!(
            resp_416.headers().get(header::ACCEPT_RANGES).unwrap(),
            "bytes"
        );

        server.join().unwrap();
    }

    #[test]
    fn head_retries_once_on_403_with_refreshed_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // 1. Initial HEAD fails with 403 (empty body, as HTTP HEAD has no body).
            let (mut s1, _) = listener.accept().unwrap();
            let (line1, h1) = read_http_request(&mut s1);
            assert!(line1.starts_with("HEAD /bkt/dem.tif HTTP/1.1"), "{line1}");
            assert_eq!(
                h1.get("x-amz-security-token").map(String::as_str),
                Some("token-1")
            );
            s1.write_all(
                b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();

            // 2. Retried HEAD arrives with refreshed token-2 and returns 200 OK.
            let (mut s2, _) = listener.accept().unwrap();
            let (line2, h2) = read_http_request(&mut s2);
            assert!(line2.starts_with("HEAD /bkt/dem.tif HTTP/1.1"), "{line2}");
            assert_eq!(
                h2.get("x-amz-security-token").map(String::as_str),
                Some("token-2")
            );
            s2.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: image/tiff\r\nContent-Length: 4096\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
        });

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_resolver = Arc::clone(&calls);
        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| {
                let n = calls_resolver.fetch_add(1, AtomicOrdering::SeqCst) + 1;
                Ok(test_creds(
                    &format!("ASIA{n}"),
                    &format!("secret-{n}"),
                    Some(&format!("token-{n}")),
                    Some(now_ms() + 3_600_000),
                ))
            }),
        );

        let allowlist = HashSet::from([format!("http://{addr}")]);
        let reg = registry
            .register_with_ambient_allowlist(
                RegisterS3MediaObjectRequest {
                    bucket: "bkt".to_string(),
                    key: "dem.tif".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some(format!("http://{addr}")),
                    path_style: true,
                    requester_pays: false,
                    allow_private_endpoint: true,
                    connection_id: Some("sso".to_string()),
                    source: "profile".to_string(),
                    profile: Some("sso".to_string()),
                    keys: None,
                    role: None,
                    ttl_secs: Some(600),
                },
                &allowlist,
            )
            .unwrap();

        let head_req = Request::builder()
            .method(Method::HEAD)
            .uri(format!("geolibre-s3://localhost{}", reg.path))
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();

        let resp = execute_s3_media_request_blocking(&registry, &head_req);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get(header::CONTENT_LENGTH).unwrap(), "4096");
        assert_eq!(calls.load(AtomicOrdering::SeqCst), 2);

        server.join().unwrap();
    }

    #[test]
    fn preserves_leading_slash_keys_for_double_slash_s3_urls() {
        let normal =
            build_s3_target_url("geo-data", "tiles.pmtiles", "us-east-1", None, false).unwrap();
        assert_eq!(
            normal.url.as_str(),
            "https://geo-data.s3.amazonaws.com/tiles.pmtiles"
        );
        assert_eq!(normal.canonical_uri, "/tiles.pmtiles");

        let leading =
            build_s3_target_url("geo-data", "/tiles.pmtiles", "us-east-1", None, false).unwrap();
        assert_eq!(
            leading.url.as_str(),
            "https://geo-data.s3.amazonaws.com//tiles.pmtiles"
        );
        assert_eq!(leading.canonical_uri, "//tiles.pmtiles");

        let path_style = build_s3_target_url(
            "geo-data",
            "/tiles.pmtiles",
            "us-east-1",
            Some("http://127.0.0.1:9000"),
            true,
        )
        .unwrap();
        assert_eq!(
            path_style.url.as_str(),
            "http://127.0.0.1:9000/geo-data//tiles.pmtiles"
        );
        assert_eq!(path_style.canonical_uri, "/geo-data//tiles.pmtiles");

        // Ensure register() does not strip leading `/` either.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let (line, _) = read_http_request(&mut stream);
            assert!(
                line.starts_with("GET /geo-data//tiles.pmtiles HTTP/1.1"),
                "expected preserved leading slash in request line, got: {line}"
            );
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK")
                .unwrap();
        });

        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(|_| Ok(test_creds("AKIA", "secret", None, None))),
        );
        let reg = registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "geo-data".to_string(),
                key: "/tiles.pmtiles".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: Some(format!("http://{addr}")),
                path_style: true,
                requester_pays: false,
                allow_private_endpoint: true,
                connection_id: None,
                source: "keys".to_string(),
                profile: None,
                keys: None,
                role: None,
                ttl_secs: None,
            })
            .unwrap();
        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("geolibre-s3://localhost{}", reg.path))
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();
        let resp = execute_s3_media_request_blocking(&registry, &req);
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.body(), b"OK");
        server.join().unwrap();
    }

    #[test]
    fn enforces_separate_range_and_unranged_size_caps() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // 1. Unranged GET returns 24 bytes -> allowed under 32-byte unranged cap
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 24\r\nConnection: close\r\n\r\n012345678901234567890123",
            )
            .unwrap();

            // 2. Ranged GET returns 16 bytes -> rejected under 8-byte range cap (413)
            let (mut s2, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s2);
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-15/24\r\nContent-Length: 16\r\nConnection: close\r\n\r\n0123456789012345",
            )
            .unwrap();
        });

        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            8,
            32,
            Arc::new(|_| Ok(test_creds("AKIACAP", "secret", None, None))),
        );
        let reg = registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "vector.geojson".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: Some(format!("http://{addr}")),
                path_style: true,
                requester_pays: false,
                allow_private_endpoint: true,
                connection_id: None,
                source: "keys".to_string(),
                profile: None,
                keys: None,
                role: None,
                ttl_secs: None,
            })
            .unwrap();
        let uri = format!("geolibre-s3://localhost{}", reg.path);

        let full_req = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::ORIGIN, "tauri://localhost")
            .body(Vec::new())
            .unwrap();
        let full_resp = execute_s3_media_request_blocking(&registry, &full_req);
        assert_eq!(full_resp.status(), StatusCode::OK);
        assert_eq!(full_resp.body().len(), 24);

        let range_req = Request::builder()
            .method(Method::GET)
            .uri(&uri)
            .header(header::ORIGIN, "tauri://localhost")
            .header(header::RANGE, "bytes=0-15")
            .body(Vec::new())
            .unwrap();
        let range_resp = execute_s3_media_request_blocking(&registry, &range_req);
        assert_eq!(range_resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        server.join().unwrap();
    }

    #[test]
    fn reports_evicted_handles_on_lru_eviction_and_ignores_blank_clear_id() {
        let registry = S3MediaRegistry::with_resolver_and_limits(
            2,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(|_| Ok(test_creds("AKIALRU", "secret", None, None))),
        );
        let make_req = |key: &str, conn: &str| RegisterS3MediaObjectRequest {
            bucket: "bkt".to_string(),
            key: key.to_string(),
            region: Some("us-east-1".to_string()),
            endpoint: None,
            path_style: false,
            requester_pays: false,
            allow_private_endpoint: false,
            connection_id: Some(conn.to_string()),
            source: "keys".to_string(),
            profile: None,
            keys: None,
            role: None,
            ttl_secs: None,
        };

        let first = registry.register(make_req("a.tif", "c1")).unwrap();
        assert!(first.evicted_handles.is_empty());
        let second = registry.register(make_req("b.tif", "c2")).unwrap();
        assert!(second.evicted_handles.is_empty());

        // Touch `first` so `second` becomes the LRU entry.
        assert!(registry.lookup(&first.handle).is_some());

        let third = registry.register(make_req("c.tif", "c1")).unwrap();
        assert_eq!(third.evicted_handles, vec![second.handle.clone()]);
        assert!(registry.lookup(&second.handle).is_none());
        assert!(registry.lookup(&first.handle).is_some());

        // Blank connection_id must NOT trigger a global clear.
        assert_eq!(registry.clear(Some("")), 0);
        assert_eq!(registry.clear(Some("   ")), 0);
        assert!(registry.lookup(&first.handle).is_some());
        assert!(registry.lookup(&third.handle).is_some());

        // Omitted connection_id (None) performs a global clear.
        assert_eq!(registry.clear(None), 2);
        assert!(registry.lookup(&first.handle).is_none());
    }

    #[test]
    fn clear_during_credential_resolution_prevents_stale_handle_publication() {
        use std::sync::mpsc;

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Arc::new(Mutex::new(release_rx));

        let registry = S3MediaRegistry::with_resolver_and_limits(
            8,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| {
                let _ = entered_tx.send(());
                let _ = release_rx.lock().unwrap().recv();
                Ok(test_creds("AKIARACE", "secret", Some("tok"), None))
            }),
        );

        let reg_clone = registry.clone();
        let handle_thread = std::thread::spawn(move || {
            reg_clone.register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "race.tif".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: None,
                path_style: false,
                requester_pays: false,
                allow_private_endpoint: false,
                connection_id: Some("conn-race".to_string()),
                source: "profile".to_string(),
                profile: Some("dev".to_string()),
                keys: None,
                role: None,
                ttl_secs: None,
            })
        });

        // Wait until registration is inside the credential resolver, then clear.
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(registry.clear(Some("conn-race")), 0);
        release_tx.send(()).unwrap();

        let result = handle_thread.join().unwrap();
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("cleared"));
    }

    #[test]
    fn loads_extra_ca_certificates_and_rejects_invalid_pem() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-s3-ca-test-{}",
            generate_capability_handle().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let bad_path = dir.join("invalid.pem");
        std::fs::write(&bad_path, b"not a pem certificate").unwrap();
        let err = extra_ca_certificates_from_path(&bad_path).unwrap_err();
        assert!(err.contains("Could not parse CA certificate"), "{err}");

        let missing_err = extra_ca_certificates_from_path(&dir.join("missing.pem")).unwrap_err();
        assert!(
            missing_err.contains("Could not read CA certificate"),
            "{missing_err}"
        );

        // Client identity validation (mTLS): stray password without cert path
        // and invalid PEM fail with clear errors.
        assert!(load_client_identity_from(None, None).unwrap().is_none());
        let stray_pw = load_client_identity_from(None, Some("secret"))
            .err()
            .expect("stray password must fail");
        assert!(
            stray_pw.contains(HTTP_CLIENT_CERT_PASSWORD_ENV),
            "{stray_pw}"
        );
        let bad_client = load_client_identity_from(Some(&bad_path), None)
            .err()
            .expect("invalid PEM must fail");
        assert!(
            bad_client.contains("Could not load PEM client certificate"),
            "{bad_client}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn redacts_configured_key_secrets_on_resolver_error_and_coalesces_refresh() {
        use std::sync::Barrier;

        let secret = "KEYS_SECRET_SHOULD_REDACT";
        let token = "KEYS_TOKEN_SHOULD_REDACT";
        let err_registry = S3MediaRegistry::with_resolver_and_limits(
            4,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| Err(format!("boom {secret} {token}"))),
        );
        let err = err_registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "a.tif".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: None,
                path_style: false,
                requester_pays: false,
                allow_private_endpoint: false,
                connection_id: None,
                source: "keys".to_string(),
                profile: None,
                keys: Some(AwsKeysInput {
                    access_key_id: "AKIA".to_string(),
                    secret_access_key: secret.to_string(),
                    session_token: Some(token.to_string()),
                }),
                role: None,
                ttl_secs: None,
            })
            .unwrap_err();
        assert!(!err.contains(secret), "{err}");
        assert!(!err.contains(token), "{err}");

        // Single-flight credential refresh across concurrent threads on one entry.
        let resolve_calls = Arc::new(AtomicUsize::new(0));
        let resolve_calls_inner = Arc::clone(&resolve_calls);
        let registry = S3MediaRegistry::with_resolver_and_limits(
            4,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| {
                let n = resolve_calls_inner.fetch_add(1, AtomicOrdering::SeqCst) + 1;
                if n > 1 {
                    std::thread::sleep(Duration::from_millis(50));
                }
                let expiration = if n == 1 {
                    // Already near expiry so concurrent readers both trigger refresh.
                    Some(now_ms() + 1_000)
                } else {
                    Some(now_ms() + 3_600_000)
                };
                Ok(test_creds(
                    &format!("ASIA{n}"),
                    "secret",
                    Some(&format!("tok-{n}")),
                    expiration,
                ))
            }),
        );
        let reg = registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "cog.tif".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: None,
                path_style: false,
                requester_pays: false,
                allow_private_endpoint: false,
                connection_id: None,
                source: "profile".to_string(),
                profile: Some("dev".to_string()),
                keys: None,
                role: None,
                ttl_secs: None,
            })
            .unwrap();
        let entry = registry.lookup(&reg.handle).unwrap();
        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let reg_c = registry.clone();
            let entry_c = Arc::clone(&entry);
            let barrier_c = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier_c.wait();
                reg_c.credentials_for(&entry_c, false).unwrap().unwrap()
            }));
        }
        for h in handles {
            let creds = h.join().unwrap();
            assert_eq!(creds.session_token.as_deref(), Some("tok-2"));
        }
        // 1 initial registration + exactly 1 coalesced refresh for all 4 threads.
        assert_eq!(resolve_calls.load(AtomicOrdering::SeqCst), 2);
    }

    #[test]
    fn authenticated_http_dns_policy_blocks_public_rebinding() {
        let policy = s3_dns_policy("http", true, true);
        assert_eq!(policy, S3DnsPolicy::PrivateOnly);
        assert!(is_allowed_s3_dns_ip(
            "127.0.0.1".parse().unwrap(),
            S3DnsPolicy::PrivateOnly
        ));
        assert!(is_allowed_s3_dns_ip(
            "10.0.0.5".parse().unwrap(),
            S3DnsPolicy::PrivateOnly
        ));
        assert!(!is_allowed_s3_dns_ip(
            "93.184.216.34".parse().unwrap(),
            S3DnsPolicy::PrivateOnly
        ));
        assert!(!is_allowed_s3_dns_ip(
            "169.254.169.254".parse().unwrap(),
            S3DnsPolicy::PrivateOnly
        ));
        assert_eq!(
            s3_dns_policy("https", true, true),
            S3DnsPolicy::AllowPrivate
        );
        assert_eq!(s3_dns_policy("https", true, false), S3DnsPolicy::PublicOnly);
        assert_eq!(s3_dns_policy("http", true, false), S3DnsPolicy::DenyAll);
        assert!(!is_allowed_s3_dns_ip(
            "127.0.0.1".parse().unwrap(),
            S3DnsPolicy::DenyAll
        ));
        assert!(!is_allowed_s3_dns_ip(
            "93.184.216.34".parse().unwrap(),
            S3DnsPolicy::DenyAll
        ));
        assert!(is_blocked_s3_ip("64:ff9b::a00:1".parse().unwrap(), false));
        assert!(is_blocked_s3_ip("64:ff9b::7f00:1".parse().unwrap(), false));
        assert!(!is_blocked_s3_ip(
            "64:ff9b::5db8:d822".parse().unwrap(),
            false
        ));
    }

    #[test]
    fn restricts_ambient_credentials_on_custom_non_aws_endpoints() {
        // Standard AWS S3 endpoints are permitted for ambient sources without opt-in.
        assert!(is_standard_aws_s3_endpoint("https://s3.amazonaws.com"));
        assert!(is_standard_aws_s3_endpoint(
            "https://s3.us-west-2.amazonaws.com"
        ));
        assert!(is_standard_aws_s3_endpoint(
            "https://s3.dualstack.eu-west-1.amazonaws.com"
        ));
        assert!(is_standard_aws_s3_endpoint(
            "https://s3-fips.us-east-1.amazonaws.com"
        ));
        assert!(is_standard_aws_s3_endpoint(
            "https://s3-fips.dualstack.us-gov-west-1.amazonaws.com"
        ));
        assert!(is_standard_aws_s3_endpoint(
            "https://s3-us-west-2.amazonaws.com"
        ));
        assert!(is_standard_aws_s3_endpoint(
            "https://s3.cn-north-1.amazonaws.com.cn"
        ));
        // Bucket-prefixed hosts (including buckets whose name starts with `s3-`)
        // must be treated as custom endpoints so ambient credentials cannot be
        // sent to an arbitrary bucket host without opt-in.
        assert!(!is_standard_aws_s3_endpoint(
            "https://attacker-bucket.s3.amazonaws.com"
        ));
        assert!(!is_standard_aws_s3_endpoint(
            "https://attacker-bucket.s3.us-east-1.amazonaws.com"
        ));
        assert!(!is_standard_aws_s3_endpoint(
            "https://s3-owned.s3.us-east-1.amazonaws.com"
        ));
        assert!(!is_standard_aws_s3_endpoint(
            "https://s3-owned.amazonaws.com"
        ));
        assert!(!is_standard_aws_s3_endpoint("http://s3.amazonaws.com"));
        assert!(!is_standard_aws_s3_endpoint("https://minio.example.com"));
        assert!(!is_standard_aws_s3_endpoint("http://127.0.0.1:9000"));
        assert!(!is_standard_aws_s3_endpoint(
            "https://evil-s3.amazonaws.com.attacker.test"
        ));

        let empty = HashSet::new();
        let allowed_minio = HashSet::from(["https://minio.example.com".to_string()]);
        for source in ["profile", "environment", "instance"] {
            assert!(validate_ambient_custom_endpoint(
                source,
                Some("https://minio.example.com"),
                &empty
            )
            .is_err());
            assert!(validate_ambient_custom_endpoint(
                source,
                Some("https://minio.example.com/custom-prefix/"),
                &allowed_minio
            )
            .is_ok());
            assert!(validate_ambient_custom_endpoint(
                source,
                Some("https://s3.us-west-2.amazonaws.com"),
                &empty
            )
            .is_ok());
            assert!(validate_ambient_custom_endpoint(source, None, &empty).is_ok());
        }
        // Explicit keys and anonymous access are unaffected by the ambient guard.
        assert!(validate_ambient_custom_endpoint(
            "keys",
            Some("https://minio.example.com"),
            &empty
        )
        .is_ok());
        assert!(validate_ambient_custom_endpoint(
            "anonymous",
            Some("https://minio.example.com"),
            &empty
        )
        .is_ok());

        // Rust-owned allowlist persists normalized origins atomically and fails closed on corrupt JSON.
        let dir = crate::test_support::ScratchDir::new("s3-ambient-allowlist");
        assert!(read_ambient_endpoint_allowlist_in_dir(dir.path())
            .unwrap()
            .is_empty());
        let saved = set_ambient_endpoint_allowed_in_dir(
            dir.path(),
            "https://MinIO.Example.COM:443/prefix",
            true,
        )
        .unwrap();
        assert_eq!(saved, vec!["https://minio.example.com".to_string()]);
        let loaded = read_ambient_endpoint_allowlist_in_dir(dir.path()).unwrap();
        assert!(loaded.contains("https://minio.example.com"));
        let removed =
            set_ambient_endpoint_allowed_in_dir(dir.path(), "https://minio.example.com", false)
                .unwrap();
        assert!(removed.is_empty());
        std::fs::write(dir.path().join(AMBIENT_ENDPOINTS_FILE), b"{corrupt").unwrap();
        assert!(read_ambient_endpoint_allowlist_in_dir(dir.path()).is_err());

        // S3MediaRegistry::register enforces the guard before calling the resolver.
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_ref = Arc::clone(&calls);
        let registry = S3MediaRegistry::with_resolver_and_limits(
            4,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            Arc::new(move |_| {
                calls_ref.fetch_add(1, AtomicOrdering::SeqCst);
                Ok(test_creds("AKIA", "secret", None, None))
            }),
        );
        let err = registry
            .register(RegisterS3MediaObjectRequest {
                bucket: "bkt".to_string(),
                key: "dem.tif".to_string(),
                region: Some("us-east-1".to_string()),
                endpoint: Some("http://127.0.0.1:9000".to_string()),
                path_style: true,
                requester_pays: false,
                allow_private_endpoint: true,
                connection_id: None,
                source: "instance".to_string(),
                profile: None,
                keys: None,
                role: None,
                ttl_secs: None,
            })
            .unwrap_err();
        assert!(err.contains("ambient AWS credentials"), "{err}");
        assert_eq!(calls.load(AtomicOrdering::SeqCst), 0);
    }

    #[test]
    fn signed_xml_request_lists_buckets_and_objects_natively() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = std::thread::spawn(move || {
            // 1. ListBuckets (GET /)
            let (mut s1, _) = listener.accept().unwrap();
            let (line1, h1) = read_http_request(&mut s1);
            assert!(line1.starts_with("GET / HTTP/1.1"), "{line1}");
            assert!(h1.contains_key("authorization"));
            assert_eq!(
                h1.get("x-amz-security-token").map(String::as_str),
                Some("xml-tok")
            );
            let buckets_xml = "<ListAllMyBucketsResult><Buckets><Bucket><Name>geo-bucket</Name></Bucket></Buckets></ListAllMyBucketsResult>";
            write!(
                s1,
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{buckets_xml}",
                buckets_xml.len()
            )
            .unwrap();

            // 2. ListObjectsV2 with query params
            let (mut s2, _) = listener.accept().unwrap();
            let (line2, h2) = read_http_request(&mut s2);
            assert!(
                line2
                    .starts_with("GET /geo-bucket/?list-type=2&max-keys=1&prefix=data%2F HTTP/1.1"),
                "{line2}"
            );
            assert!(h2.contains_key("authorization"));
            let list_xml = "<ListBucketResult><KeyCount>1</KeyCount><Contents><Key>xml-secret/dem.tif</Key></Contents></ListBucketResult>";
            write!(
                s2,
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{list_xml}",
                list_xml.len()
            )
            .unwrap();

            // 3. Error response redacts secrets while 200 XML preserves keys.
            let (mut s3, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s3);
            let err_xml = "<Error><Message>Bad key xml-secret</Message></Error>";
            write!(
                s3,
                "HTTP/1.1 403 Forbidden\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{err_xml}",
                err_xml.len()
            )
            .unwrap();
        });

        let resolver: Arc<CredentialResolverFn> =
            Arc::new(|_| Ok(test_creds("AKIAXML", "xml-secret", Some("xml-tok"), None)));
        let allowlist = HashSet::from([format!("http://{addr}")]);

        let buckets_resp =
            tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
                S3SignedXmlRequest {
                    bucket: String::new(),
                    key: String::new(),
                    query: Vec::new(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some(format!("http://{addr}")),
                    path_style: true,
                    allow_private_endpoint: true,
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                },
                true,
                &allowlist,
                Arc::clone(&resolver),
            ))
            .unwrap();
        assert_eq!(buckets_resp.status, 200);
        assert!(buckets_resp.body.contains("<Name>geo-bucket</Name>"));

        let list_resp =
            tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
                S3SignedXmlRequest {
                    bucket: "geo-bucket".to_string(),
                    key: String::new(),
                    query: vec![
                        ("prefix".to_string(), "data/".to_string()),
                        ("list-type".to_string(), "2".to_string()),
                        ("max-keys".to_string(), "1".to_string()),
                    ],
                    region: Some("us-east-1".to_string()),
                    endpoint: Some(format!("http://{addr}")),
                    path_style: true,
                    allow_private_endpoint: true,
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                },
                true,
                &allowlist,
                Arc::clone(&resolver),
            ))
            .unwrap();
        assert_eq!(list_resp.status, 200);
        assert!(list_resp.body.contains("<Key>xml-secret/dem.tif</Key>"));

        let err_resp = tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
            S3SignedXmlRequest {
                bucket: "geo-bucket".to_string(),
                key: String::new(),
                query: Vec::new(),
                region: Some("us-east-1".to_string()),
                endpoint: Some(format!("http://{addr}")),
                path_style: true,
                allow_private_endpoint: true,
                source: "profile".to_string(),
                profile: Some("dev".to_string()),
                keys: None,
                role: None,
            },
            true,
            &allowlist,
            resolver,
        ))
        .unwrap();
        assert_eq!(err_resp.status, 403);
        assert!(!err_resp.body.contains("xml-secret"));

        server.join().unwrap();
    }

    #[test]
    fn ambient_allowlist_requires_confirmation_on_add_and_serializes_updates() {
        let dir = crate::test_support::ScratchDir::new("s3-ambient-confirm");
        let err = super::set_ambient_endpoint_allowed_checked(
            dir.path(),
            "https://minio.example.com/bucket",
            true,
            |_| false,
        )
        .unwrap_err();
        assert!(err.contains("cancelled"), "{err}");
        assert!(super::read_ambient_endpoint_allowlist_in_dir(dir.path())
            .unwrap()
            .is_empty());

        let mut confirm_calls = 0usize;
        let list = super::set_ambient_endpoint_allowed_checked(
            dir.path(),
            "https://minio.example.com/bucket",
            true,
            |origin| {
                assert_eq!(origin, "https://minio.example.com");
                confirm_calls += 1;
                true
            },
        )
        .unwrap();
        assert_eq!(confirm_calls, 1);
        assert_eq!(list, vec!["https://minio.example.com".to_string()]);

        // Re-adding an already allowlisted origin skips confirmation.
        let list2 = super::set_ambient_endpoint_allowed_checked(
            dir.path(),
            "https://minio.example.com/other",
            true,
            |_| {
                confirm_calls += 1;
                true
            },
        )
        .unwrap();
        assert_eq!(confirm_calls, 1);
        assert_eq!(list2, vec!["https://minio.example.com".to_string()]);

        // Removing does not prompt.
        let list3 = super::set_ambient_endpoint_allowed_checked(
            dir.path(),
            "https://minio.example.com",
            false,
            |_| {
                confirm_calls += 1;
                true
            },
        )
        .unwrap();
        assert_eq!(confirm_calls, 1);
        assert!(list3.is_empty());
    }

    #[test]
    fn revoking_ambient_endpoint_immediately_evicts_existing_handles() {
        let resolver: Arc<CredentialResolverFn> = Arc::new(|_| {
            Ok(test_creds(
                "AKIAAMB",
                "ambient-secret",
                Some("ambient-tok"),
                None,
            ))
        });
        let registry = S3MediaRegistry::with_resolver_and_limits(
            16,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            resolver,
        );
        let allowlist = HashSet::from([
            "http://127.0.0.1:9000".to_string(),
            "http://127.0.0.1:9001".to_string(),
        ]);

        let ambient_minio = registry
            .register_with_ambient_allowlist(
                RegisterS3MediaObjectRequest {
                    bucket: "geo".to_string(),
                    key: "a.tif".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some("http://127.0.0.1:9000/subpath".to_string()),
                    path_style: true,
                    requester_pays: false,
                    allow_private_endpoint: true,
                    connection_id: None,
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                    ttl_secs: None,
                },
                &allowlist,
            )
            .unwrap();
        let keys_minio = registry
            .register_with_ambient_allowlist(
                RegisterS3MediaObjectRequest {
                    bucket: "geo".to_string(),
                    key: "b.tif".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some("http://127.0.0.1:9000".to_string()),
                    path_style: true,
                    requester_pays: false,
                    allow_private_endpoint: true,
                    connection_id: None,
                    source: "keys".to_string(),
                    profile: None,
                    keys: Some(AwsKeysInput {
                        access_key_id: "AKIAKEY".to_string(),
                        secret_access_key: "key-secret".to_string(),
                        session_token: None,
                    }),
                    role: None,
                    ttl_secs: None,
                },
                &allowlist,
            )
            .unwrap();
        let ambient_other = registry
            .register_with_ambient_allowlist(
                RegisterS3MediaObjectRequest {
                    bucket: "geo".to_string(),
                    key: "c.tif".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some("http://127.0.0.1:9001".to_string()),
                    path_style: true,
                    requester_pays: false,
                    allow_private_endpoint: true,
                    connection_id: None,
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                    ttl_secs: None,
                },
                &allowlist,
            )
            .unwrap();

        assert_eq!(
            registry.revoke_ambient_endpoint_origin("http://127.0.0.1:9000"),
            1
        );
        assert!(registry.lookup(&ambient_minio.handle).is_none());
        assert!(registry.lookup(&keys_minio.handle).is_some());
        assert!(registry.lookup(&ambient_other.handle).is_some());

        let req = Request::builder()
            .method(Method::GET)
            .uri(format!("geolibre-s3://localhost{}", ambient_minio.path))
            .header(header::ORIGIN, "http://tauri.localhost")
            .body(Vec::new())
            .unwrap();
        let resp = tauri::async_runtime::block_on(execute_s3_media_request(&registry, &req));
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn probe_bucket_region_does_not_default_custom_endpoints_to_us_east_1() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            // 1. Custom endpoint 200 without x-amz-bucket-region -> None
            let (mut s1, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s1);
            let xml = "<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>";
            write!(
                s1,
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                xml.len()
            )
            .unwrap();

            // 2. Custom endpoint 200 with explicit x-amz-bucket-region -> Some("eu-central-1")
            let (mut s2, _) = listener.accept().unwrap();
            let _ = read_http_request(&mut s2);
            write!(
                s2,
                "HTTP/1.1 200 OK\r\nContent-Type: application/xml\r\nx-amz-bucket-region: eu-central-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{xml}",
                xml.len()
            )
            .unwrap();
        });

        let resolver: Arc<CredentialResolverFn> =
            Arc::new(|_| Ok(test_creds("AKIAPROBE", "probe-secret", None, None)));
        let allowlist = HashSet::from([format!("http://{addr}")]);

        let make_req = || S3SignedXmlRequest {
            bucket: "custom-bucket".to_string(),
            key: String::new(),
            query: Vec::new(),
            region: None,
            endpoint: Some(format!("http://{addr}")),
            path_style: true,
            allow_private_endpoint: true,
            source: "profile".to_string(),
            profile: Some("dev".to_string()),
            keys: None,
            role: None,
        };

        let inferred_none =
            tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
                make_req(),
                false,
                &allowlist,
                Arc::clone(&resolver),
            ))
            .unwrap()
            .region;
        assert_eq!(inferred_none, None);

        let explicit_region = tauri::async_runtime::block_on(
            execute_s3_signed_xml_request_with_resolver(make_req(), false, &allowlist, resolver),
        )
        .unwrap()
        .region;
        assert_eq!(explicit_region.as_deref(), Some("eu-central-1"));

        server.join().unwrap();
    }

    #[test]
    fn signed_xml_request_rejects_object_keys_and_non_listing_subresources() {
        let resolver: Arc<CredentialResolverFn> =
            Arc::new(|_| Ok(test_creds("AKIALIST", "list-secret", None, None)));
        let allowlist = HashSet::new();

        for bad_key in ["secrets/data.json", " ", "\t"] {
            let key_err =
                tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
                    S3SignedXmlRequest {
                        bucket: "geo-bucket".to_string(),
                        key: bad_key.to_string(),
                        query: Vec::new(),
                        region: Some("us-east-1".to_string()),
                        endpoint: None,
                        path_style: false,
                        allow_private_endpoint: false,
                        source: "profile".to_string(),
                        profile: Some("dev".to_string()),
                        keys: None,
                        role: None,
                    },
                    false,
                    &allowlist,
                    Arc::clone(&resolver),
                ))
                .unwrap_err();
            assert!(key_err.contains("key must be empty"), "{key_err}");
        }

        for subresource in [
            "acl", "policy", "tagging", "versions", "uploads", "location",
        ] {
            let err = tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
                S3SignedXmlRequest {
                    bucket: "geo-bucket".to_string(),
                    key: String::new(),
                    query: vec![(subresource.to_string(), String::new())],
                    region: Some("us-east-1".to_string()),
                    endpoint: None,
                    path_style: false,
                    allow_private_endpoint: false,
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                },
                false,
                &allowlist,
                Arc::clone(&resolver),
            ))
            .unwrap_err();
            assert!(
                err.contains("not permitted"),
                "expected subresource {subresource} to be rejected, got {err}"
            );
        }
    }

    #[test]
    fn registration_rejects_stale_allowlist_when_revoked_before_publish() {
        let resolver: Arc<CredentialResolverFn> =
            Arc::new(|_| Ok(test_creds("AKIARACE", "race-secret", None, None)));
        let registry = S3MediaRegistry::with_resolver_and_limits(
            16,
            DEFAULT_MAX_RANGE_RESPONSE_BYTES,
            DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
            resolver,
        );
        let registry_for_revoke = registry.clone();
        let err = registry
            .register_with_ambient_allowlist_loader(
                RegisterS3MediaObjectRequest {
                    bucket: "geo".to_string(),
                    key: "a.tif".to_string(),
                    region: Some("us-east-1".to_string()),
                    endpoint: Some("http://127.0.0.1:9000".to_string()),
                    path_style: true,
                    requester_pays: false,
                    allow_private_endpoint: true,
                    connection_id: None,
                    source: "profile".to_string(),
                    profile: Some("dev".to_string()),
                    keys: None,
                    role: None,
                    ttl_secs: None,
                },
                move || {
                    // Simulate reading `{A}` and then a concurrent revocation
                    // removing A before registration publishes the handle.
                    let snapshot = HashSet::from(["http://127.0.0.1:9000".to_string()]);
                    registry_for_revoke.revoke_ambient_endpoint_origin("http://127.0.0.1:9000");
                    snapshot
                },
            )
            .unwrap_err();
        assert!(err.contains("cancelled"), "{err}");
    }

    #[test]
    fn checked_ambient_allowlist_loader_propagates_persisted_read_errors() {
        let dir = crate::test_support::ScratchDir::new("s3-ambient-list-checked");
        // Missing allowlist file succeeds cleanly with an empty persisted set.
        assert!(load_effective_ambient_allowlist_in_dir_checked(dir.path()).is_ok());

        // Corrupt JSON must return Err instead of silently returning an incomplete list.
        std::fs::write(dir.path().join(AMBIENT_ENDPOINTS_FILE), b"{not valid json").unwrap();
        let corrupt_err = load_effective_ambient_allowlist_in_dir_checked(dir.path()).unwrap_err();
        assert!(corrupt_err.contains("parse"), "{corrupt_err}");

        // I/O read failure (directory in place of file) must also return Err.
        let io_dir = crate::test_support::ScratchDir::new("s3-ambient-list-io-err");
        std::fs::create_dir(io_dir.path().join(AMBIENT_ENDPOINTS_FILE)).unwrap();
        let io_err = load_effective_ambient_allowlist_in_dir_checked(io_dir.path()).unwrap_err();
        assert!(io_err.contains("read"), "{io_err}");
    }
}
