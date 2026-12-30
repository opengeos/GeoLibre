use super::media_http::*;
use super::registry::*;
use super::signing::*;
use super::url_policy::*;
use super::xml::*;
use super::*;
use crate::aws_credentials::{AwsKeysInput, AwsResolvedCredentials};
use crate::http_client::{
    extra_ca_certificates_from_path, load_client_identity_from, HTTP_CLIENT_CERT_PASSWORD_ENV,
};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::http::{header, Method, Request, StatusCode};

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
    assert!(build_s3_target_url("good-bucket", "../escape.tif", "us-east-1", None, false).is_err());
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
        parse_s3_media_handle(&format!("geolibre-s3://localhost/object/{handle}/dem.tif")).unwrap(),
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
        s1.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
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
    assert!(
        validate_ambient_custom_endpoint("keys", Some("https://minio.example.com"), &empty).is_ok()
    );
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
            line2.starts_with("GET /geo-bucket/?list-type=2&max-keys=1&prefix=data%2F HTTP/1.1"),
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

    let buckets_resp = tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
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

    let list_resp = tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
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
    assert!(read_ambient_endpoint_allowlist_in_dir(dir.path())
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
        let key_err = tauri::async_runtime::block_on(execute_s3_signed_xml_request_with_resolver(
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

#[test]
fn rejects_dot_traversal_bucket_names_and_preserves_custom_endpoint_prefix() {
    for bad in [".", "..", ".leading", "trailing.", "a..b", "..."] {
        assert!(
            validate_bucket_name(bad).is_err(),
            "expected bucket {bad:?} to be rejected"
        );
        assert!(
            build_s3_target_url(
                bad,
                "secret.tif",
                "us-east-1",
                Some("http://127.0.0.1:9000/s3"),
                true,
            )
            .is_err(),
            "expected build_s3_target_url to reject bucket {bad:?}"
        );
        assert!(
            build_s3_xml_target_url(
                bad,
                "",
                "us-east-1",
                Some("http://127.0.0.1:9000/s3"),
                true,
                &[],
            )
            .is_err(),
            "expected build_s3_xml_target_url to reject bucket {bad:?}"
        );
    }

    // Valid dotted bucket names remain accepted and preserve the custom prefix.
    assert!(validate_bucket_name("my.geo.bucket").is_ok());
    let target = build_s3_target_url(
        "my.geo.bucket",
        "tiles/dem.tif",
        "us-east-1",
        Some("http://127.0.0.1:9000/s3"),
        true,
    )
    .unwrap();
    assert!(target.url.path().starts_with("/s3/my.geo.bucket/"));
}
