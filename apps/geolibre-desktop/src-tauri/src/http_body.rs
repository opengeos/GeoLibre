//! Bounded buffering for native downloads whose callers supply a size limit.
use std::io::Read;
use std::time::Instant;

#[cfg_attr(not(test), allow(dead_code))]
pub fn read_limited_body(
    reader: impl Read,
    content_length: Option<u64>,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let too_large = || format!("Response exceeds the {max_bytes}-byte download limit");
    if content_length.is_some_and(|length| length > max_bytes) {
        return Err(too_large());
    }
    // Read one extra byte to distinguish an exact-limit body from a larger
    // response, including chunked responses and inaccurate Content-Length.
    let mut bytes = Vec::new();
    reader
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read response body: {error}"))?;
    if bytes.len() as u64 > max_bytes {
        return Err(too_large());
    }
    Ok(bytes)
}

/// Read a blocking response body into memory while enforcing both `max_bytes`
/// and a single whole-body `deadline` across all read calls (preventing a
/// slow-trickle response from extending a per-read socket timeout indefinitely).
pub fn read_limited_body_with_deadline(
    mut reader: impl Read,
    content_length: Option<u64>,
    max_bytes: u64,
    deadline: Instant,
) -> Result<Vec<u8>, String> {
    let too_large = || format!("Response exceeds the {max_bytes}-byte download limit");
    if content_length.is_some_and(|length| length > max_bytes) {
        return Err(too_large());
    }
    if Instant::now() >= deadline {
        return Err("Timed out reading response body".to_string());
    }
    let mut bytes = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let remaining = max_bytes
            .saturating_add(1)
            .saturating_sub(bytes.len() as u64);
        if remaining == 0 {
            return Err(too_large());
        }
        let to_read = (buf.len() as u64).min(remaining) as usize;
        match reader.read(&mut buf[..to_read]) {
            Ok(0) => break,
            Ok(n) => {
                bytes.extend_from_slice(&buf[..n]);
                if bytes.len() as u64 > max_bytes {
                    return Err(too_large());
                }
                if Instant::now() >= deadline {
                    return Err("Timed out reading response body".to_string());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {
                if Instant::now() >= deadline {
                    return Err("Timed out reading response body".to_string());
                }
                continue;
            }
            Err(error) => return Err(format!("Could not read response body: {error}")),
        }
    }
    Ok(bytes)
}

/// Stream an async `reqwest::Response` body into memory while enforcing
/// `max_bytes` both from `Content-Length` (if declared) and incrementally as
/// chunks arrive (for chunked or inaccurate `Content-Length` responses).
pub async fn read_limited_response_body(
    mut response: reqwest::Response,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let too_large = || format!("Response exceeds the {max_bytes}-byte download limit");
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes)
    {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Could not read response body: {}", error.without_url()))?
    {
        if (chunk.len() as u64) > max_bytes.saturating_sub(bytes.len() as u64) {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::read_limited_body;
    use std::io::{self, Read};

    #[test]
    fn rejects_large_headers_without_reading() {
        struct Unreadable;
        impl Read for Unreadable {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                panic!("must reject the header before reading");
            }
        }
        assert!(read_limited_body(Unreadable, Some(5), 4).is_err());
    }

    #[test]
    fn accepts_exact_limit_and_rejects_oversize_streams() {
        assert_eq!(read_limited_body(&b"1234"[..], None, 4).unwrap(), b"1234");
        for declared in [None, Some(1)] {
            let mut reader = &b"123456789"[..];
            assert!(read_limited_body(&mut reader, declared, 4).is_err());
            assert_eq!(reader, b"6789");
        }
    }

    #[test]
    fn propagates_read_failures() {
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("connection closed"))
            }
        }
        assert!(read_limited_body(Broken, None, 4)
            .unwrap_err()
            .contains("connection closed"));
    }

    #[test]
    fn read_limited_body_with_deadline_enforces_size_and_whole_body_deadline() {
        use super::read_limited_body_with_deadline;
        use std::time::{Duration, Instant};

        let future = Instant::now() + Duration::from_secs(5);
        assert_eq!(
            read_limited_body_with_deadline(&b"1234"[..], None, 4, future).unwrap(),
            b"1234"
        );
        assert!(
            read_limited_body_with_deadline(&b"12345"[..], None, 4, future)
                .unwrap_err()
                .contains("download limit")
        );

        let expired = Instant::now() - Duration::from_millis(1);
        assert!(
            read_limited_body_with_deadline(&b"12"[..], None, 4, expired)
                .unwrap_err()
                .contains("Timed out")
        );

        // Trickle reader delivering 1 byte per read with a small sleep exceeds
        // the overall deadline even though every single read succeeds quickly.
        struct Trickle {
            remaining: usize,
        }
        impl Read for Trickle {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if self.remaining == 0 {
                    return Ok(0);
                }
                std::thread::sleep(Duration::from_millis(15));
                buf[0] = b'a';
                self.remaining -= 1;
                Ok(1)
            }
        }
        let short_deadline = Instant::now() + Duration::from_millis(30);
        let err =
            read_limited_body_with_deadline(Trickle { remaining: 20 }, None, 1024, short_deadline)
                .expect_err("slow trickle exceeding whole-body deadline must time out");
        assert!(err.contains("Timed out"), "{err}");
    }
}
