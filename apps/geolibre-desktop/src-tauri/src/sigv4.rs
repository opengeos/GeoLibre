//! Shared AWS Signature Version 4 (SigV4) canonical request signing.
//!
//! Used by both [`crate::aws_sts`] (STS `AssumeRole` / query API) and
//! [`crate::s3_media_protocol`] (S3 object reads and signed XML listings) so
//! HMAC-SHA256 key derivation, header canonicalization, and RFC 3986 encoding
//! live in a single audited implementation.

use crate::http_client::percent_encode_rfc3986;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use std::time::SystemTime;

type HmacSha256 = Hmac<Sha256>;

/// SHA-256 hex digest of an empty request body (used for signed GET/HEAD requests).
pub(crate) const EMPTY_PAYLOAD_SHA256: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Encode raw bytes as lowercase hexadecimal.
pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Compute the lowercase hex SHA-256 digest of `data`.
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    hex_lower(&Sha256::digest(data))
}

/// Compute an HMAC-SHA256 tag over UTF-8 `data` with `key`.
pub(crate) fn hmac_sha256(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC-SHA256 accepts any key length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

/// Format the current UTC wall-clock timestamp as SigV4 `YYYYMMDDTHHMMSSZ`.
pub(crate) fn amz_now() -> String {
    chrono::DateTime::<chrono::Utc>::from(SystemTime::now())
        .format("%Y%m%dT%H%M%SZ")
        .to_string()
}

/// RFC 3986 percent-encoding used for SigV4 query parameters, form bodies, and
/// URI path segments.
pub(crate) fn uri_encode(value: &str) -> String {
    percent_encode_rfc3986(value)
}

/// Encode each `/`-delimited segment of a path once per SigV4 RFC 3986 rules,
/// preserving empty segments (such as leading `/` for double-slash S3 keys).
pub(crate) fn encode_path_segments(path: &str) -> String {
    path.split('/')
        .map(percent_encode_rfc3986)
        .collect::<Vec<_>>()
        .join("/")
}

/// Canonicalize query parameters per SigV4 (RFC 3986 encoded, sorted by name
/// then value).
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
pub(crate) fn normalize_header_value(value: &str) -> String {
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

/// Inputs for AWS Signature Version 4 header signing.
pub(crate) struct SigV4Request<'a> {
    pub(crate) method: &'a str,
    pub(crate) host: &'a str,
    /// Already canonicalized URI path starting with `/`.
    pub(crate) canonical_uri: &'a str,
    /// Already canonicalized query string (without leading `?`).
    pub(crate) canonical_query: &'a str,
    /// Additional headers to sign (names are lowercased automatically).
    pub(crate) extra_headers: &'a [(&'a str, String)],
    /// Hex SHA-256 of the request body, or `"UNSIGNED-PAYLOAD"`.
    pub(crate) payload_hash: &'a str,
    /// Whether to include `x-amz-content-sha256` as a signed header (required
    /// for S3; omitted for STS form POSTs).
    pub(crate) include_content_sha256_header: bool,
    pub(crate) region: &'a str,
    pub(crate) service: &'a str,
    /// `YYYYMMDDTHHMMSSZ`.
    pub(crate) amz_date: &'a str,
    pub(crate) access_key_id: &'a str,
    pub(crate) secret_access_key: &'a str,
    pub(crate) session_token: Option<&'a str>,
}

/// Signed SigV4 output headers and metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SigV4Signature {
    pub(crate) authorization: String,
    pub(crate) amz_date: String,
    pub(crate) content_sha256: String,
    pub(crate) signed_headers: String,
    pub(crate) signature: String,
}

/// Compute the canonical AWS Signature Version 4 `Authorization` header and
/// supporting signature metadata for `input`.
pub(crate) fn sign_request(input: &SigV4Request<'_>) -> SigV4Signature {
    let mut headers: Vec<(String, String)> = Vec::with_capacity(input.extra_headers.len() + 4);
    for (name, value) in input.extra_headers {
        let lower = name.to_ascii_lowercase();
        // Always drop caller-supplied security-token and signing-managed headers
        // from `extra_headers`; callers supply session tokens exclusively via
        // `SigV4Request.session_token`.
        let skip = matches!(
            lower.as_str(),
            "host" | "x-amz-date" | "x-amz-security-token"
        ) || (input.include_content_sha256_header && lower == "x-amz-content-sha256");
        if skip {
            continue;
        }
        headers.push((lower, normalize_header_value(value)));
    }
    headers.push(("host".to_string(), normalize_header_value(input.host)));
    if input.include_content_sha256_header {
        headers.push((
            "x-amz-content-sha256".to_string(),
            input.payload_hash.to_string(),
        ));
    }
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
    let scope = format!("{day}/{}/{}/aws4_request", input.region, input.service);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
        input.amz_date,
        sha256_hex(canonical_request.as_bytes())
    );

    let date_key = hmac_sha256(format!("AWS4{}", input.secret_access_key).as_bytes(), day);
    let region_key = hmac_sha256(&date_key, input.region);
    let service_key = hmac_sha256(&region_key, input.service);
    let signing_key = hmac_sha256(&service_key, "aws4_request");
    let signature = hex_lower(&hmac_sha256(&signing_key, &string_to_sign));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        input.access_key_id
    );

    SigV4Signature {
        authorization,
        amz_date: input.amz_date.to_string(),
        content_sha256: input.payload_hash.to_string(),
        signed_headers,
        signature,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_payload_sha256_matches_digest_of_empty_slice() {
        assert_eq!(sha256_hex(b""), EMPTY_PAYLOAD_SHA256);
    }

    #[test]
    fn normalize_header_value_trims_and_collapses_whitespace() {
        assert_eq!(
            normalize_header_value("  foo\t  bar   baz  "),
            "foo bar baz"
        );
        assert_eq!(normalize_header_value("bytes=0-1023"), "bytes=0-1023");
    }

    #[test]
    fn canonical_query_string_encodes_and_sorts_by_name_then_value() {
        let params = vec![
            ("prefix".to_string(), "a/b c".to_string()),
            ("list-type".to_string(), "2".to_string()),
            ("delimiter".to_string(), "/".to_string()),
        ];
        assert_eq!(
            canonical_query_string(&params),
            "delimiter=%2F&list-type=2&prefix=a%2Fb%20c"
        );
    }

    #[test]
    fn sign_request_matches_aws_s3_get_object_vector() {
        // AWS official SigV4 GET Object example:
        // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
        let extra = [("Range", "bytes=0-9".to_string())];
        let signed = sign_request(&SigV4Request {
            method: "GET",
            host: "examplebucket.s3.amazonaws.com",
            canonical_uri: "/test.txt",
            canonical_query: "",
            extra_headers: &extra,
            payload_hash: EMPTY_PAYLOAD_SHA256,
            include_content_sha256_header: true,
            region: "us-east-1",
            service: "s3",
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
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn sign_request_omits_content_sha256_header_for_sts_requests() {
        let extra = [(
            "content-type",
            "application/x-www-form-urlencoded; charset=utf-8".to_string(),
        )];
        let payload_hash = sha256_hex(b"Action=GetCallerIdentity&Version=2011-06-15");
        let signed = sign_request(&SigV4Request {
            method: "POST",
            host: "sts.us-east-1.amazonaws.com",
            canonical_uri: "/",
            canonical_query: "",
            extra_headers: &extra,
            payload_hash: &payload_hash,
            include_content_sha256_header: false,
            region: "us-east-1",
            service: "sts",
            amz_date: "20240101T000000Z",
            access_key_id: "AKIAIOSFODNN7EXAMPLE",
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            session_token: Some("session-token-123"),
        });
        assert_eq!(
            signed.signed_headers,
            "content-type;host;x-amz-date;x-amz-security-token"
        );
        assert!(!signed.authorization.contains("x-amz-content-sha256"));
    }

    #[test]
    fn sign_request_ignores_caller_supplied_security_token_in_extra_headers() {
        let extra = [("x-amz-security-token", "spoofed-token".to_string())];
        let signed = sign_request(&SigV4Request {
            method: "GET",
            host: "examplebucket.s3.amazonaws.com",
            canonical_uri: "/test.txt",
            canonical_query: "",
            extra_headers: &extra,
            payload_hash: EMPTY_PAYLOAD_SHA256,
            include_content_sha256_header: true,
            region: "us-east-1",
            service: "s3",
            amz_date: "20130524T000000Z",
            access_key_id: "AKIAIOSFODNN7EXAMPLE",
            secret_access_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            session_token: None,
        });
        assert_eq!(
            signed.signed_headers,
            "host;x-amz-content-sha256;x-amz-date"
        );
        assert!(!signed.authorization.contains("x-amz-security-token"));
    }
}
