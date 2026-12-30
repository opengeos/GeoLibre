//! Native signed S3 XML operations (`ListBuckets`, `ListObjectsV2`, region probes).

use super::media_http::{extract_redirected_aws_region, sanitize_error_with_config};
use super::registry::{CredentialResolverFn, S3CredentialConfig};
use super::signing::{
    amz_now, canonical_query_string, encode_s3_key_segments, sign_s3_request, S3SignInput,
};
use super::url_policy::{
    format_host_header, is_standard_aws_s3_endpoint, s3_async_http_client, s3_dns_policy,
    validate_ambient_custom_endpoint, validate_bucket_name, validate_object_key,
    validate_s3_target_url, validate_signing_region, S3TargetUrl,
};
use super::{
    DEFAULT_S3_REGION, EMPTY_PAYLOAD_SHA256, MAX_XML_RESPONSE_BYTES, S3_XML_REQUEST_TIMEOUT,
};
use crate::aws_credentials::{AwsKeysInput, AwsRoleInput};
use crate::http_body::read_limited_response_body;
use crate::http_client::percent_encode_rfc3986;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::IpAddr;
use std::sync::Arc;
use tauri::http::header;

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
pub(super) fn build_s3_xml_target_url(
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

    let mut custom_prefix: Option<String> = None;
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
        if !prefix.is_empty() {
            custom_prefix = Some(prefix.to_string());
        }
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
    if let Some(prefix) = custom_prefix.as_deref() {
        let expected_prefix = format!("{prefix}/");
        if !url.path().starts_with(&expected_prefix) {
            return Err(
                "Constructed S3 request URL escaped the custom endpoint path prefix.".to_string(),
            );
        }
    }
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
pub(super) fn validate_s3_listing_xml_request(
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

pub(super) async fn execute_s3_signed_xml_request_with_resolver(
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
