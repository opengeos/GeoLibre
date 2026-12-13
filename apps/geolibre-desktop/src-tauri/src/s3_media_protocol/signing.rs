//! S3-specific SigV4 signing helpers delegating canonical signing to [`crate::sigv4`].

use crate::sigv4;
use std::time::{SystemTime, UNIX_EPOCH};

/// Encode each `/`-delimited segment of an S3 key once per SigV4 RFC 3986
/// rules, preserving empty segments (such as a leading `/` for keys addressed
/// via `https://bucket.s3.amazonaws.com//key`).
pub(crate) fn encode_s3_key_segments(key: &str) -> String {
    sigv4::encode_path_segments(key)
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
    sigv4::canonical_query_string(params)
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
    let signed = sigv4::sign_request(&sigv4::SigV4Request {
        method: input.method,
        host: input.host,
        canonical_uri: input.canonical_uri,
        canonical_query: input.canonical_query,
        extra_headers: input.extra_headers,
        payload_hash: input.payload_hash,
        include_content_sha256_header: true,
        region: input.region,
        service: "s3",
        amz_date: input.amz_date,
        access_key_id: input.access_key_id,
        secret_access_key: input.secret_access_key,
        session_token: input.session_token,
    });
    SignedS3Headers {
        authorization: signed.authorization,
        amz_date: signed.amz_date,
        content_sha256: signed.content_sha256,
        signed_headers: signed.signed_headers,
        signature: signed.signature,
    }
}

pub(super) fn amz_now() -> String {
    sigv4::amz_now()
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}
