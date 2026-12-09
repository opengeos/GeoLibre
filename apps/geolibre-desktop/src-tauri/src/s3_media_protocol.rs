//! Native S3/MinIO SigV4 range-streaming protocol (`geolibre-s3://`) for Tauri.
//!
//! Keeps AWS credentials strictly inside Rust and serves private S3 and
//! S3-compatible (MinIO, Cloudflare R2, Ceph, Wasabi) COG, PMTiles, COPC, and
//! GeoParquet byte-range reads natively without CORS issues or presigned URL
//! credentials in the webview.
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

use crate::aws_credentials::{
    resolve_credentials_blocking, AwsKeysInput, AwsResolvedCredentials, AwsRoleInput,
};
use crate::aws_sts::validate_region;
use crate::guarded_http::{is_disallowed_ip, SSRF_BLOCKED_MESSAGE};
use crate::http_body::read_limited_body;
use crate::http_client::{percent_encode_rfc3986, DEFAULT_USER_AGENT};
use crate::local_media_protocol::{apply_cors_headers, error_response, validated_request_origin};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};

type HmacSha256 = Hmac<Sha256>;

/// SHA-256 hex digest of an empty request body (used for signed GET/HEAD requests).
pub(crate) const EMPTY_PAYLOAD_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Default maximum upstream response body buffered per request (64 MiB).
pub(crate) const DEFAULT_MAX_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;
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
/// Upstream HTTP request timeout.
const S3_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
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

/// Encode an S3 object key or path per SigV4 S3 canonical URI rules:
/// every path segment is RFC 3986 encoded once while `/` separators stay literal.
pub(crate) fn encode_s3_path(path: &str) -> String {
    let trimmed = path.trim_start_matches('/');
    if trimmed.is_empty() {
        return "/".to_string();
    }
    let encoded = trimmed
        .split('/')
        .map(percent_encode_rfc3986)
        .collect::<Vec<_>>()
        .join("/");
    format!("/{encoded}")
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
            if segments[..6].iter().all(|&s| s == 0) && !(segments[6] == 0 && segments[7] <= 1) {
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
) -> Result<(), String> {
    match url.scheme() {
        "https" => {}
        "http" if has_custom_endpoint => {}
        other => {
            return Err(format!(
                "Refusing S3 target URL with unsupported scheme \"{other}\"."
            ));
        }
    }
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

    let encoded_key = encode_s3_path(key);
    let encoded_key_rel = encoded_key.trim_start_matches('/');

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
            format!("{scheme}://{host_header}{prefix}/{encoded_bucket}/{encoded_key_rel}")
        } else {
            format!("{scheme}://{bucket}.{host_header}{prefix}/{encoded_key_rel}")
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
            format!("https://{host}/{encoded_bucket}/{encoded_key_rel}")
        } else {
            format!("https://{bucket}.{host}/{encoded_key_rel}")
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

/// DNS resolver that enforces [`is_blocked_s3_ip`] at connection time so DNS
/// rebinding cannot reach link-local metadata or unapproved private hosts.
struct S3DnsResolver {
    allow_private: bool,
}

impl reqwest::dns::Resolve for S3DnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let allow_private = self.allow_private;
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
                    .filter(|addr| !is_blocked_s3_ip(addr.ip(), allow_private))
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

fn build_s3_http_client(allow_private: bool) -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(S3_CONNECT_TIMEOUT)
        .timeout(S3_REQUEST_TIMEOUT)
        // Never follow redirects automatically: signed Authorization and
        // x-amz-security-token headers must never be sent to an unvalidated hop.
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(Arc::new(S3DnsResolver { allow_private }))
        .user_agent(DEFAULT_USER_AGENT)
        .use_rustls_tls()
        .build()
        .map_err(|error| format!("Could not build S3 HTTP client: {error}"))
}

fn s3_http_client(allow_private: bool) -> Result<reqwest::blocking::Client, String> {
    static PUBLIC_CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    static PRIVATE_CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    if allow_private {
        PRIVATE_CLIENT
            .get_or_init(|| build_s3_http_client(true))
            .clone()
    } else {
        PUBLIC_CLIENT
            .get_or_init(|| build_s3_http_client(false))
            .clone()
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

struct S3MediaRegistryInner {
    capacity: usize,
    max_response_bytes: u64,
    tick: AtomicU64,
    entries: Mutex<HashMap<String, Arc<RegisteredObjectEntry>>>,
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
                max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
                tick: AtomicU64::new(1),
                entries: Mutex::new(HashMap::new()),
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
        max_response_bytes: u64,
        resolver: Arc<CredentialResolverFn>,
    ) -> Self {
        Self {
            inner: Arc::new(S3MediaRegistryInner {
                capacity: capacity.max(1),
                max_response_bytes,
                tick: AtomicU64::new(1),
                entries: Mutex::new(HashMap::new()),
                resolver,
            }),
        }
    }

    fn max_response_bytes(&self) -> u64 {
        self.inner.max_response_bytes
    }

    /// Validate `request`, resolve initial credentials inside Rust, and mint an
    /// unguessable capability handle.
    pub(crate) fn register(
        &self,
        request: RegisterS3MediaObjectRequest,
    ) -> Result<RegisteredS3MediaObject, String> {
        let bucket = request.bucket.trim().to_string();
        let key = request.key.trim_start_matches('/').to_string();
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
        // Private/loopback endpoints are only ever permitted with an explicit
        // user-configured custom endpoint AND explicit opt-in.
        let allow_private_endpoint = has_custom_endpoint && request.allow_private_endpoint;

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

        let initial_cached = if credential_config.is_anonymous() {
            None
        } else {
            let resolved = (self.inner.resolver)(&credential_config)
                .map_err(|error| sanitize_error_message(&error, None))?;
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
        validate_s3_target_url(&target.url, has_custom_endpoint, allow_private_endpoint)?;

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
            connection_id: request
                .connection_id
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            credential_config,
            cached_credentials: Mutex::new(initial_cached),
            expires_at,
            last_used: AtomicU64::new(self.inner.tick.fetch_add(1, Ordering::Relaxed)),
        });

        {
            let mut guard = self
                .inner
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.retain(|_, existing| existing.expires_at > now_instant);
            while guard.len() >= self.inner.capacity {
                if let Some(lru_key) = guard
                    .iter()
                    .min_by_key(|(_, existing)| existing.last_used.load(Ordering::Relaxed))
                    .map(|(handle_key, _)| handle_key.clone())
                {
                    guard.remove(&lru_key);
                } else {
                    break;
                }
            }
            guard.insert(handle.clone(), entry);
        }

        Ok(RegisteredS3MediaObject {
            handle,
            path,
            expires_at_ms,
            region: effective_region,
        })
    }

    pub(crate) fn revoke(&self, handle: &str) -> bool {
        let mut guard = self
            .inner
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(handle.trim()).is_some()
    }

    pub(crate) fn clear(&self, connection_id: Option<&str>) -> usize {
        let mut guard = self
            .inner
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match connection_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(target_id) => {
                let before = guard.len();
                guard.retain(|_, entry| entry.connection_id.as_deref() != Some(target_id));
                before.saturating_sub(guard.len())
            }
            None => {
                let count = guard.len();
                guard.clear();
                count
            }
        }
    }

    fn lookup(&self, handle: &str) -> Option<Arc<RegisteredObjectEntry>> {
        let now = Instant::now();
        let mut guard = self
            .inner
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = guard.get(handle)?.clone();
        if entry.expires_at <= now {
            guard.remove(handle);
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
        let fresh = (self.inner.resolver)(&entry.credential_config)
            .map_err(|error| sanitize_error_message(&error, None))?;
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

fn sanitize_error_message(message: &str, creds: Option<&AwsResolvedCredentials>) -> String {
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
    sanitized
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

fn execute_s3_media_request_blocking(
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
    let client = match s3_http_client(entry.allow_private_endpoint) {
        Ok(client) => client,
        Err(error) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, &error, origin_ref);
        }
    };

    let mut force_refresh_creds = false;
    let mut retried_expired = false;
    let mut retried_region = false;

    loop {
        let creds = match registry.credentials_for(&entry, force_refresh_creds) {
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

        let mut extra_headers = forwarded.headers.clone();
        if entry.requester_pays {
            extra_headers.push(("x-amz-request-payer", "requester".to_string()));
        }

        let method_str = if is_head { "HEAD" } else { "GET" };
        let mut upstream_req = if is_head {
            client.head(target.url.clone())
        } else {
            client.get(target.url.clone())
        };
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

        let upstream_resp = match upstream_req.send() {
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
        let upstream_content_length = upstream_resp.content_length();

        // Never follow redirects automatically. On standard AWS S3 only, retry
        // once if S3 indicates the authoritative bucket region.
        // Note: 304 Not Modified is in the 3xx range but is not a redirect.
        if upstream_status.is_redirection() && upstream_status != StatusCode::NOT_MODIFIED {
            let body = if is_head {
                Vec::new()
            } else {
                read_limited_body(upstream_resp, upstream_content_length, MAX_ERROR_BODY_BYTES)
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
        let body = if is_head || upstream_status == StatusCode::NOT_MODIFIED {
            Vec::new()
        } else if is_error {
            // Keep error XML bodies bounded independently of data caps; if an
            // upstream error page exceeds 64 KiB, discard it instead of turning
            // an upstream 4xx/5xx into 413 Payload Too Large.
            read_limited_body(upstream_resp, upstream_content_length, MAX_ERROR_BODY_BYTES)
                .unwrap_or_default()
        } else {
            match read_limited_body(
                upstream_resp,
                upstream_content_length,
                registry.max_response_bytes(),
            ) {
                Ok(bytes) => bytes,
                Err(error) if error.contains("exceeds the") => {
                    return error_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        &format!(
                            "S3 response exceeds the {}-byte streaming limit.",
                            registry.max_response_bytes()
                        ),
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
        if !retried_expired
            && entry.credential_config.is_refreshable()
            && is_expired_token_error(upstream_status, &body)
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

// ---------------------------------------------------------------------------
// Tauri protocol handler and commands
// ---------------------------------------------------------------------------

/// Handle a `geolibre-s3://` custom URI scheme request asynchronously.
pub(crate) fn handle_s3_media_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<S3MediaRegistry>();
        let response = execute_s3_media_request_blocking(&registry, &request);
        responder.respond(response);
    });
}

/// Register an S3/MinIO object in Rust and return an opaque session-scoped
/// capability handle for `geolibre-s3://` range streaming.
#[tauri::command]
pub async fn register_s3_media_object(
    request: RegisterS3MediaObjectRequest,
    state: tauri::State<'_, S3MediaRegistry>,
) -> Result<RegisteredS3MediaObject, String> {
    let registry = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || registry.register(request))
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
        assert!(validate_s3_target_url(&metadata_url, true, true).is_err());
        assert!(validate_s3_target_url(&metadata_url, true, false).is_err());

        let ipv6_imds = reqwest::Url::parse("http://[fd00:ec2::254]/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&ipv6_imds, true, true).is_err());

        // Loopback MinIO requires explicit `allow_private_endpoint = true`.
        let loopback_url = reqwest::Url::parse("http://127.0.0.1:9000/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&loopback_url, true, false).is_err());
        assert!(validate_s3_target_url(&loopback_url, true, true).is_ok());

        // RFC 1918 LAN MinIO also requires explicit opt-in.
        let lan_url = reqwest::Url::parse("http://192.168.1.50:9000/bucket/a.tif").unwrap();
        assert!(validate_s3_target_url(&lan_url, true, false).is_err());
        assert!(validate_s3_target_url(&lan_url, true, true).is_ok());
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
            DEFAULT_MAX_RESPONSE_BYTES,
            Arc::new(move |_| Ok(test_creds("AKIASTATIC", secret, Some(token), None))),
        );

        let registered = registry
            .register(RegisterS3MediaObjectRequest {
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
            })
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
            DEFAULT_MAX_RESPONSE_BYTES,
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

        let reg = registry
            .register(RegisterS3MediaObjectRequest {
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
            })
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
            DEFAULT_MAX_RESPONSE_BYTES,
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
}
