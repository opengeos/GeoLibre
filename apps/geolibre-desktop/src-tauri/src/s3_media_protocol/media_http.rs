//! Custom URI parsing, response/error sanitization, and upstream range-streaming
//! HTTP execution for `geolibre-s3://`.

use super::registry::{S3CredentialConfig, S3MediaRegistry};
use super::signing::{amz_now, canonical_query_string, sign_s3_request, S3SignInput};
use super::url_policy::{build_s3_target_url, s3_async_http_client, s3_dns_policy};
use super::{
    ALLOWED_CORS_HEADERS, EMPTY_PAYLOAD_SHA256, EXPOSED_CORS_HEADERS, MAX_ERROR_BODY_BYTES,
    S3_RANGE_REQUEST_TIMEOUT, S3_UNRANGED_REQUEST_TIMEOUT,
};
use crate::aws_credentials::AwsResolvedCredentials;
use crate::aws_sts::validate_region;
use crate::http_body::read_limited_response_body;
use crate::local_media_protocol::{apply_cors_headers, error_response, validated_request_origin};
use tauri::http::{header, Method, Request, Response, StatusCode};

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

pub(super) fn xml_tag(body: &str, tag: &str) -> Option<String> {
    let start = body.find(&format!("<{tag}>"))? + tag.len() + 2;
    let end = body[start..].find(&format!("</{tag}>"))? + start;
    Some(body[start..end].trim().to_string())
}

pub(super) fn is_expired_token_error(status: StatusCode, body: &[u8]) -> bool {
    if status != StatusCode::FORBIDDEN && status != StatusCode::BAD_REQUEST {
        return false;
    }
    let text = String::from_utf8_lossy(body);
    matches!(
        xml_tag(&text, "Code").as_deref(),
        Some("ExpiredToken" | "ExpiredTokenException" | "InvalidToken" | "RequestExpired")
    )
}

pub(super) fn extract_redirected_aws_region(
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

pub(super) fn sanitize_error_with_config(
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

pub(super) fn sanitize_error_message(
    message: &str,
    creds: Option<&AwsResolvedCredentials>,
) -> String {
    sanitize_error_with_config(message, creds, None)
}

pub(super) fn sanitize_safe_header_value(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed.chars().any(|ch| ch.is_control() && ch != '\t')
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub(super) fn infer_content_type_from_key(key: &str) -> &'static str {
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

pub(super) fn s3_cors_preflight_response(allowed_origin: Option<&str>) -> Response<Vec<u8>> {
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

pub(super) struct ForwardedRequestHeaders {
    headers: Vec<(&'static str, String)>,
}

pub(super) fn extract_forwarded_headers(request: &Request<Vec<u8>>) -> ForwardedRequestHeaders {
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

pub(super) async fn execute_s3_media_request(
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
pub(super) fn execute_s3_media_request_blocking(
    registry: &S3MediaRegistry,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    tauri::async_runtime::block_on(execute_s3_media_request(registry, request))
}
