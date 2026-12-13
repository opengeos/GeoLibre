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

mod media_http;
mod registry;
mod signing;
#[cfg(test)]
mod tests;
mod url_policy;
mod xml;

use std::sync::Arc;
use std::time::Duration;
use tauri::http::Request;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[allow(unused_imports)]
pub(crate) use crate::sigv4::EMPTY_PAYLOAD_SHA256;
use media_http::execute_s3_media_request;
#[allow(unused_imports)]
pub(crate) use media_http::parse_s3_media_handle;
pub(crate) use registry::S3MediaRegistry;
pub use registry::{RegisterS3MediaObjectRequest, RegisteredS3MediaObject};
#[allow(unused_imports)]
pub(crate) use signing::{
    canonical_query_string, encode_s3_key_segments, sign_s3_request, S3SignInput, SignedS3Headers,
};
#[allow(unused_imports)]
pub(crate) use url_policy::{
    build_s3_target_url, is_ambient_credential_source, is_blocked_s3_ip, is_private_or_loopback_ip,
    is_standard_aws_s3_endpoint, normalize_ambient_endpoint_origin,
    validate_ambient_custom_endpoint, S3TargetUrl,
};
pub use xml::{S3SignedXmlRequest, S3SignedXmlResponse};

use registry::default_credential_resolver;
use url_policy::{
    load_effective_ambient_allowlist, load_effective_ambient_allowlist_checked,
    set_ambient_endpoint_allowed_checked,
};
use xml::execute_s3_signed_xml_request_with_resolver;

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
