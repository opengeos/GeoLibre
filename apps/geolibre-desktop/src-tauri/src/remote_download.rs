//! Streamed downloads of large remote files, such as NASA Earthdata granules.
//!
//! The plugin HTTP transport (`plugin_http.rs`) buffers a whole response and
//! hands it to JavaScript as base64, capped at 64 MiB. A GEDI L2A granule is
//! 1-2 GB and the DAACs send no CORS headers, so neither that transport nor the
//! webview can fetch one. This streams the body to disk instead, reporting
//! progress over a channel, and either saves it where the user picks in a
//! native dialog or parks it in the app cache until `take_cached_download`
//! reads it back once. JavaScript never names a path to write, so the command
//! cannot be turned into an arbitrary file writer.
//!
//! A bearer token goes to the first host only: reqwest drops its sensitive
//! headers (`Authorization`, `Cookie`, `Proxy-Authorization`) when a redirect
//! changes host, which is what the DAACs expect, since they answer with a
//! presigned CloudFront URL. Other headers would follow every hop, so a request
//! that carries headers must start on HTTPS and may only carry those sensitive
//! ones plus `Accept`.

use std::{
    collections::HashMap,
    fs,
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex, OnceLock},
    time::Duration,
};

use percent_encoding::percent_decode_str;
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue},
    redirect::Policy,
    Url,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

use super::guarded_http::{guarded_async_client_builder, url_is_fetchable, MAX_HTTP_REDIRECTS};
use super::plugin_http::redirect_target_allowed;

/// A stalled transfer fails after this long without a byte, however large the
/// file. There is no overall deadline: a multi-gigabyte granule can take hours.
const READ_TIMEOUT_SECS: u64 = 60;
/// Progress is reported at most once per this many bytes.
const PROGRESS_STEP_BYTES: u64 = 1024 * 1024;
/// Maximum consecutive HTTP Range resume attempts without forward progress.
const MAX_RESUME_ATTEMPTS: usize = 3;
/// Hard ceiling on total HTTP Range resume attempts across a single transfer,
/// even when each resumed response makes forward progress. This intentionally
/// trades off unbounded retries on severely flapping links in order to cap
/// pathological 1-byte-per-206 drip loops cleanly.
const MAX_TOTAL_RESUME_ATTEMPTS: usize = 64;
/// Base backoff between HTTP Range resume attempts (doubled per attempt).
const RESUME_BASE_BACKOFF_MS: u64 = 500;
const MAX_FILE_NAME_CHARS: usize = 120;
const CACHE_SUBDIR: &str = "remote-downloads";

/// Request headers the transport sets itself.
const MANAGED_REQUEST_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "keep-alive",
    "upgrade",
    "range",
    "accept-encoding",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDownloadRequest {
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    /// Suggested file name; sanitized before it touches the filesystem.
    file_name: String,
    /// `true` asks where to save the file; `false` keeps it in the app cache
    /// for `take_cached_download`.
    save: bool,
    /// A folder picked earlier with `pick_download_folder`, by its id: the file
    /// is written there under its sanitized name, without a dialog. JavaScript
    /// only ever holds the id, never a path it could point elsewhere.
    #[serde(default)]
    folder_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickedDownloadFolder {
    id: String,
    path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDownloadProgress {
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDownloadResult {
    /// Where a saved file landed; `None` for a cached download.
    path: Option<String>,
    size: u64,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WriteFileResult {
    /// Where the written file landed.
    path: String,
    size: u64,
}

/// In-flight downloads (for cancellation) and finished cache downloads waiting
/// to be read, both keyed by the caller's request id.
#[derive(Default, Clone)]
pub(crate) struct RemoteDownloads {
    active: crate::in_flight::CancelRegistry,
    cached: Arc<Mutex<HashMap<String, PathBuf>>>,
    /// Folders the user picked for multi-file downloads, by id.
    folders: Arc<Mutex<HashMap<String, PathBuf>>>,
}

impl RemoteDownloads {
    fn cancel(&self, id: &str) {
        self.active.cancel(id);
    }
}

/// A `.part` file that is removed unless the download completes, so a failed
/// or cancelled transfer (whose future is simply dropped) leaves nothing behind.
struct PartFile {
    path: PathBuf,
    done: bool,
}

impl Drop for PartFile {
    fn drop(&mut self) {
        if !self.done {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Reserve `folder/name`, or `folder/stem (n).ext` when that is taken, by
/// creating it empty with `create_new`, so a folder download never replaces a
/// file already there, and two downloads of the same name running at once
/// never pick the same destination (the save dialog asks the user itself).
fn reserve_unique_path(folder: &Path, name: &str) -> Result<PathBuf, String> {
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name, String::new()),
    };
    for n in 0..10_000u32 {
        let candidate = if n == 0 {
            folder.join(name)
        } else {
            folder.join(format!("{stem} ({n}){extension}"))
        };
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(_) => return Ok(candidate),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Could not create the download file: {error}")),
        }
    }
    Err("Could not find a free file name in the chosen folder.".into())
}

/// Reduce a suggested name to a safe single path component.
fn sanitize_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(MAX_FILE_NAME_CHARS)
        .collect();
    let trimmed = cleaned.trim_start_matches('.').trim_end_matches('.');
    if trimmed.is_empty() {
        return "download".to_string();
    }
    if crate::fs_util::is_windows_reserved_device_name(trimmed) {
        let max_tail = MAX_FILE_NAME_CHARS.saturating_sub(1);
        return format!("_{}", &trimmed[..trimmed.len().min(max_tail)]);
    }
    trimmed.to_string()
}

/// Create a uniquely named `.part` sibling file next to `destination` using
/// `create_new(true)` so neither predictable names nor planted symlinks can be
/// abused.
fn create_unique_part_file(
    destination: &Path,
    is_cached: bool,
) -> Result<(PartFile, fs::File), String> {
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    for _ in 0..16 {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random)
            .map_err(|error| format!("Could not generate download temp name: {error}"))?;
        let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let candidate = parent.join(format!(".geolibre-download-{nonce}.part"));
        let mut open = fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        if is_cached {
            std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        }
        match open.open(&candidate) {
            Ok(file) => {
                return Ok((
                    PartFile {
                        path: candidate,
                        done: false,
                    },
                    file,
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Could not create the download file: {error}")),
        }
    }
    Err("Could not allocate a unique temporary download file.".into())
}

/// Headers a download may carry: credentials reqwest strips on a cross-host
/// redirect, and `Accept`. Anything else would be replayed to every hop.
const FORWARDABLE_REQUEST_HEADERS: &[&str] = &["authorization", "cookie", "accept"];

/// Credentials never travel over plain HTTP.
fn check_scheme(url: &Url, headers: &HeaderMap) -> Result<(), String> {
    if url.scheme() != "https" && !headers.is_empty() {
        return Err("Refusing to send credentials over a non-HTTPS URL.".into());
    }
    Ok(())
}

fn request_headers(headers: Vec<(String, String)>) -> Result<HeaderMap, String> {
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("Invalid request header name: {name}"))?;
        if MANAGED_REQUEST_HEADERS.contains(&name.as_str()) {
            continue;
        }
        if !FORWARDABLE_REQUEST_HEADERS.contains(&name.as_str()) {
            return Err(format!("Unsupported download header: {name}"));
        }
        let value = HeaderValue::from_str(&value)
            .map_err(|_| format!("Invalid value for request header {name}."))?;
        map.append(name, value);
    }
    Ok(map)
}

/// The download client. A request that carries credentials gets one whose
/// redirects must stay on HTTPS: reqwest strips credentials only when the host
/// changes, so a same-host `https` to `http` hop would otherwise resend them in
/// clear text.
fn client(credentialed: bool) -> Result<reqwest::Client, String> {
    static PLAIN: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static CREDENTIALED: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let build = move || {
        guarded_async_client_builder(Policy::custom(move |attempt| {
            if attempt.previous().len() >= MAX_HTTP_REDIRECTS {
                return attempt.error("Too many redirects.");
            }
            if credentialed && attempt.url().scheme() != "https" {
                return attempt.error("Refusing a redirect from HTTPS to plain HTTP.");
            }
            match redirect_target_allowed(attempt.url()) {
                Ok(()) => attempt.follow(),
                Err(error) => attempt.error(error),
            }
        }))?
        .read_timeout(Duration::from_secs(READ_TIMEOUT_SECS))
        .build()
        .map_err(|error| format!("Could not create the download client: {error}"))
    };
    if credentialed {
        CREDENTIALED.get_or_init(build).clone()
    } else {
        PLAIN.get_or_init(build).clone()
    }
}

/// The cache directory for downloads, emptied once per app session so files
/// from a crashed or closed session do not pile up.
fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    static CLEARED: OnceLock<()> = OnceLock::new();
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Could not resolve the app cache directory: {error}"))?
        .join(CACHE_SUBDIR);
    CLEARED.get_or_init(|| {
        let _ = fs::remove_dir_all(&dir);
    });
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Could not create the download cache: {error}"))?;
    Ok(dir)
}

/// A user-facing message for an unsuccessful status.
fn status_error(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 | 403 => format!(
            "The server refused the download ({status}). Check that your Earthdata Login token is valid and that you have accepted the dataset's EULA, if it has one."
        ),
        _ => format!("Download failed with status {status}."),
    }
}

/// Parsed byte range from an HTTP `Content-Range: bytes <start>-<end>/<total|*>` header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ContentRange {
    start: u64,
    end: u64,
    total: Option<u64>,
}

/// Parse an HTTP `Content-Range` header for a `206 Partial Content` response.
fn parse_content_range(value: &str) -> Option<ContentRange> {
    let trimmed = value.trim();
    let (unit, rest) = trimmed.split_once(char::is_whitespace)?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let rest = rest.trim_start();
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, end_str) = range_part.trim().split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    if start > end {
        return None;
    }
    let total_trimmed = total_part.trim();
    let total = if total_trimmed == "*" {
        None
    } else {
        let parsed = total_trimmed.parse::<u64>().ok()?;
        if end >= parsed {
            return None;
        }
        Some(parsed)
    };
    Some(ContentRange { start, end, total })
}

/// Parse `Content-Range: bytes */<total>` returned on `416 Range Not Satisfiable`.
fn parse_unsatisfied_content_range_total(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    let (unit, rest) = trimmed.split_once(char::is_whitespace)?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (range_part, total_part) = rest.trim_start().split_once('/')?;
    if range_part.trim() != "*" {
        return None;
    }
    total_part.trim().parse::<u64>().ok()
}

/// Parse an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`) into seconds since
/// the Unix epoch so we can determine whether `Last-Modified` qualifies as a
/// strong validator under RFC 9110 §8.8.2.2 (`Date - Last-Modified >= 1s`).
fn parse_imf_fixdate_secs(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    let (_, rest) = trimmed.split_once(',')?;
    let parts: Vec<&str> = rest.split_whitespace().collect();
    if parts.len() != 5 || parts[4] != "GMT" {
        return None;
    }
    let day: i64 = parts[0].parse().ok()?;
    let month: i64 = match parts[1] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[2].parse().ok()?;
    if !(1970..=9999).contains(&year) || !(1..=31).contains(&day) {
        return None;
    }
    let mut hms = parts[3].split(':');
    let hour: i64 = hms.next()?.parse().ok()?;
    let min: i64 = hms.next()?.parse().ok()?;
    let sec: i64 = hms.next()?.parse().ok()?;
    if hms.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&min)
        || !(0..=60).contains(&sec)
    {
        return None;
    }
    // Howard Hinnant's civil-from-days inverse algorithm.
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m_adj = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3_600 + min * 60 + sec)
}

/// Select a strong `If-Range` validator from response headers per RFC 9110 §13.1.5:
/// - If an `ETag` is present, accept it only when strong (not `W/`/`w/`); do not
///   fall back to `Last-Modified` when a weak `ETag` is present.
/// - If no `ETag` is present, accept `Last-Modified` only when a `Date` header is
///   also present and is at least 1 second later than `Last-Modified` (strong
///   validator per RFC 9110 §8.8.2.2).
fn extract_resume_validator(headers: &HeaderMap) -> Option<String> {
    if let Some(etag) = headers
        .get(reqwest::header::ETAG)
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .filter(|val| !val.is_empty())
    {
        if etag.starts_with("W/") || etag.starts_with("w/") {
            return None;
        }
        return Some(etag.to_string());
    }
    let last_modified = headers
        .get(reqwest::header::LAST_MODIFIED)
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .filter(|val| !val.is_empty())?;
    let date = headers
        .get(reqwest::header::DATE)
        .and_then(|val| val.to_str().ok())
        .map(str::trim)
        .filter(|val| !val.is_empty())?;
    let lm_secs = parse_imf_fixdate_secs(last_modified)?;
    let date_secs = parse_imf_fixdate_secs(date)?;
    if date_secs.saturating_sub(lm_secs) >= 1 {
        Some(last_modified.to_string())
    } else {
        None
    }
}

/// Whether the server allows byte-range requests. Only an explicit
/// `Accept-Ranges: none` disables Range retries.
fn server_accepts_byte_ranges(headers: &HeaderMap) -> bool {
    !headers
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|val| val.to_str().ok())
        .is_some_and(|val| val.trim().eq_ignore_ascii_case("none"))
}

/// Stream `url` into `destination`, automatically resuming with HTTP `Range`
/// and `If-Range` on mid-stream chunk errors or premature EOF. `placeholder`
/// guards the empty file a folder download reserved at `destination`, removing
/// it if the download fails or is dropped (it is created before the task is
/// spawned, so an abort before the first poll still cleans up).
async fn transfer(
    url: Url,
    headers: HeaderMap,
    destination: PathBuf,
    is_cached: bool,
    placeholder: Option<PartFile>,
    progress: tauri::ipc::Channel<RemoteDownloadProgress>,
) -> Result<u64, String> {
    let http_client = client(!headers.is_empty())?;
    transfer_with_client_and_progress(
        http_client,
        url,
        headers,
        destination,
        is_cached,
        placeholder,
        |update| {
            let _ = progress.send(update);
        },
        Duration::from_millis(RESUME_BASE_BACKOFF_MS),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn transfer_with_client_and_progress(
    http_client: reqwest::Client,
    url: Url,
    headers: HeaderMap,
    destination: PathBuf,
    is_cached: bool,
    placeholder: Option<PartFile>,
    mut on_progress: impl FnMut(RemoteDownloadProgress),
    base_backoff: Duration,
) -> Result<u64, String> {
    let initial_response = http_client
        .get(url.clone())
        .headers(headers.clone())
        // The length check below compares against Content-Length, which is the
        // encoded size; ask for the bytes as stored so the two always agree.
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|error| format!("Download failed: {}", error.without_url()))?;
    let status = initial_response.status();
    if !status.is_success() {
        return Err(status_error(status));
    }
    let mut total = initial_response.content_length();
    let mut validator = extract_resume_validator(initial_response.headers());
    let mut accepts_ranges = server_accepts_byte_ranges(initial_response.headers());
    // Stream chunks directly as `Bytes` (no per-chunk copy) into a blocking
    // writer task that owns `PartFile`, so creating/writing/syncing/renaming
    // never stalls a Tokio worker AND cancelling/aborting drops the file handle
    // before `PartFile::drop` unlinks `.part` (avoiding orphan files and
    // Windows sharing violations).
    enum WriteCommand<B> {
        Chunk(B),
        Reset,
        Finish,
    }
    struct AbortFlagGuard {
        aborted: Arc<std::sync::atomic::AtomicBool>,
        done: bool,
    }
    impl Drop for AbortFlagGuard {
        fn drop(&mut self) {
            if !self.done {
                self.aborted.store(true, Ordering::Release);
            }
        }
    }
    fn spawn_part_writer<B: AsRef<[u8]> + Send + 'static>(
        mut placeholder: Option<PartFile>,
        destination: PathBuf,
        is_cached: bool,
        aborted: Arc<std::sync::atomic::AtomicBool>,
    ) -> (
        tokio::sync::mpsc::Sender<WriteCommand<B>>,
        tauri::async_runtime::JoinHandle<Result<(), String>>,
    ) {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<WriteCommand<B>>(16);
        let handle = tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            if aborted.load(Ordering::Acquire) {
                return Ok(());
            }
            let (mut part, mut file) = create_unique_part_file(&destination, is_cached)?;
            let mut finish = false;
            while let Some(command) = rx.blocking_recv() {
                match command {
                    WriteCommand::Chunk(chunk) => {
                        file.write_all(chunk.as_ref())
                            .map_err(|error| format!("Could not write the download: {error}"))?;
                    }
                    WriteCommand::Reset => {
                        file.set_len(0)
                            .and_then(|()| file.seek(SeekFrom::Start(0)))
                            .map_err(|error| {
                                format!("Could not reset partial download file: {error}")
                            })?;
                    }
                    WriteCommand::Finish => {
                        finish = true;
                        break;
                    }
                }
            }
            if !finish || aborted.load(Ordering::Acquire) {
                // Close the handle before `part` drops so Windows can unlink `.part`.
                drop(file);
                return Ok(());
            }
            file.flush()
                .and_then(|()| file.sync_all())
                .map_err(|error| format!("Could not write the download: {error}"))?;
            drop(file);
            if aborted.load(Ordering::Acquire) {
                return Ok(());
            }
            fs::rename(&part.path, &destination)
                .map_err(|error| format!("Could not finish the download: {error}"))?;
            part.done = true;
            if let Some(reserved) = placeholder.as_mut() {
                reserved.done = true;
            }
            if is_cached && aborted.load(Ordering::Acquire) {
                // Cached paths are uniquely keyed by request_id, so unlinking on
                // post-rename cancellation cannot collide with another save path.
                let _ = fs::remove_file(&destination);
            }
            Ok(())
        });
        (tx, handle)
    }
    let aborted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut abort_guard = AbortFlagGuard {
        aborted: Arc::clone(&aborted),
        done: false,
    };
    let (tx, writer_handle) =
        spawn_part_writer(placeholder, destination.clone(), is_cached, aborted);
    let mut response = initial_response;
    let mut received: u64 = 0;
    let mut reported: u64 = 0;
    let mut resume_attempts: usize = 0;
    let mut total_resume_attempts: usize = 0;
    let mut is_resumed_partial = false;
    let mut expected_response_bytes: Option<u64> = None;
    on_progress(RemoteDownloadProgress { received, total });
    let mut read_error: Option<String>;
    let mut writer_closed = false;

    'transfer: loop {
        read_error = None;
        let mut response_received: u64 = 0;
        loop {
            let next_chunk = {
                use std::future::Future as _;
                let mut chunk_fut = std::pin::pin!(response.chunk());
                let mut closed_fut = std::pin::pin!(tx.closed());
                std::future::poll_fn(|cx| {
                    if closed_fut.as_mut().poll(cx).is_ready() {
                        return std::task::Poll::Ready(None);
                    }
                    chunk_fut.as_mut().poll(cx).map(Some)
                })
                .await
            };
            let Some(chunk_res) = next_chunk else {
                writer_closed = true;
                break 'transfer;
            };
            let chunk = match chunk_res {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(error) => {
                    read_error = Some(format!("Download interrupted: {}", error.without_url()));
                    break;
                }
            };
            let len = chunk.len() as u64;
            if let Some(expected_len) = expected_response_bytes {
                if response_received.saturating_add(len) > expected_len {
                    read_error =
                        Some("Server sent more bytes than declared in Content-Range.".to_string());
                    break 'transfer;
                }
            }
            if tx.send(WriteCommand::Chunk(chunk)).await.is_err() {
                writer_closed = true;
                break 'transfer;
            }
            response_received += len;
            received += len;
            // Reset consecutive failure count once a resumed partial response
            // delivers actual bytes, so long transfers survive multiple drops.
            if is_resumed_partial && len > 0 {
                resume_attempts = 0;
            }
            if received.saturating_sub(reported) >= PROGRESS_STEP_BYTES {
                reported = received;
                on_progress(RemoteDownloadProgress { received, total });
            }
        }

        let short_partial_body = read_error.is_none()
            && expected_response_bytes.is_some_and(|exp| response_received < exp);
        let premature_eof =
            read_error.is_none() && (short_partial_body || total.is_some_and(|t| received < t));
        let can_retry = (read_error.is_some() || premature_eof)
            && received > 0
            && resume_attempts < MAX_RESUME_ATTEMPTS
            && total_resume_attempts < MAX_TOTAL_RESUME_ATTEMPTS;
        if !can_retry {
            if (read_error.is_some() || premature_eof)
                && received > 0
                && total_resume_attempts >= MAX_TOTAL_RESUME_ATTEMPTS
                && read_error.is_none()
            {
                read_error = Some("The download was interrupted too many times to resume.".into());
            } else if short_partial_body && read_error.is_none() {
                read_error = Some("The resumed download ended before the declared range.".into());
            }
            break 'transfer;
        }

        // Retry after interruption: send HTTP Range + If-Range ONLY when we have
        // a strong validator confirming the same effective representation and
        // byte ranges are supported; otherwise restart cleanly from byte 0.
        loop {
            if resume_attempts >= MAX_RESUME_ATTEMPTS
                || total_resume_attempts >= MAX_TOTAL_RESUME_ATTEMPTS
            {
                if total_resume_attempts >= MAX_TOTAL_RESUME_ATTEMPTS && read_error.is_none() {
                    read_error =
                        Some("The download was interrupted too many times to resume.".into());
                }
                break 'transfer;
            }
            let shift = (resume_attempts as u32).min(4);
            resume_attempts += 1;
            total_resume_attempts += 1;
            let delay = base_backoff.saturating_mul(1u32 << shift);
            if !delay.is_zero() {
                let waited = {
                    use std::future::Future as _;
                    let mut sleep_fut = std::pin::pin!(tokio::time::sleep(delay));
                    let mut closed_fut = std::pin::pin!(tx.closed());
                    std::future::poll_fn(|cx| {
                        if closed_fut.as_mut().poll(cx).is_ready() {
                            return std::task::Poll::Ready(false);
                        }
                        sleep_fut.as_mut().poll(cx).map(|()| true)
                    })
                    .await
                };
                if !waited {
                    writer_closed = true;
                    break 'transfer;
                }
            }

            let use_range = accepts_ranges && validator.is_some();
            let mut req = http_client
                .get(url.clone())
                .headers(headers.clone())
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if use_range {
                req = req.header(reqwest::header::RANGE, format!("bytes={received}-"));
                if let Some(ref val) = validator {
                    req = req.header(reqwest::header::IF_RANGE, val.as_str());
                }
            }

            let send_outcome = {
                use std::future::Future as _;
                let mut send_fut = std::pin::pin!(req.send());
                let mut closed_fut = std::pin::pin!(tx.closed());
                std::future::poll_fn(|cx| {
                    if closed_fut.as_mut().poll(cx).is_ready() {
                        return std::task::Poll::Ready(None);
                    }
                    send_fut.as_mut().poll(cx).map(Some)
                })
                .await
            };
            let Some(send_res) = send_outcome else {
                writer_closed = true;
                break 'transfer;
            };
            let resumed = match send_res {
                Ok(resp) => resp,
                Err(error) => {
                    read_error = Some(format!("Download resume failed: {}", error.without_url()));
                    continue;
                }
            };
            let resumed_status = resumed.status();
            match resumed_status {
                reqwest::StatusCode::PARTIAL_CONTENT if use_range => {
                    let range_header = resumed
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|val| val.to_str().ok());
                    let Some(parsed) = range_header.and_then(parse_content_range) else {
                        read_error = Some(
                            "Server returned 206 Partial Content without a valid Content-Range header."
                                .to_string(),
                        );
                        break 'transfer;
                    };
                    if parsed.start != received {
                        read_error = Some(format!(
                            "Server returned unexpected Content-Range start byte {} (expected {received}).",
                            parsed.start
                        ));
                        break 'transfer;
                    }
                    if let (Some(expected_total), Some(resumed_total)) = (total, parsed.total) {
                        if expected_total != resumed_total {
                            read_error = Some(
                                "Remote file size changed while resuming the download.".to_string(),
                            );
                            break 'transfer;
                        }
                    } else if total.is_none() {
                        total = parsed.total;
                    }
                    if total.is_none() {
                        read_error = Some(
                            "Server returned 206 Partial Content without a total file size."
                                .to_string(),
                        );
                        break 'transfer;
                    }
                    let Some(range_len) = parsed
                        .end
                        .checked_sub(parsed.start)
                        .and_then(|diff| diff.checked_add(1))
                    else {
                        read_error =
                            Some("Server returned an invalid Content-Range byte span.".to_string());
                        break 'transfer;
                    };
                    if let Some(next_validator) = extract_resume_validator(resumed.headers()) {
                        validator = Some(next_validator);
                    }
                    is_resumed_partial = true;
                    expected_response_bytes = Some(range_len);
                    response = resumed;
                    continue 'transfer;
                }
                reqwest::StatusCode::OK => {
                    // Server ignored Range, If-Range did not match, or no strong
                    // validator was available: reset the partial file to byte 0
                    // and stream the fresh full body.
                    if tx.send(WriteCommand::Reset).await.is_err() {
                        writer_closed = true;
                        break 'transfer;
                    }
                    received = 0;
                    reported = 0;
                    total = resumed.content_length();
                    validator = extract_resume_validator(resumed.headers());
                    accepts_ranges = server_accepts_byte_ranges(resumed.headers());
                    is_resumed_partial = false;
                    expected_response_bytes = None;
                    on_progress(RemoteDownloadProgress { received, total });
                    response = resumed;
                    continue 'transfer;
                }
                reqwest::StatusCode::RANGE_NOT_SATISFIABLE if use_range => {
                    let satisfied_total = resumed
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|val| val.to_str().ok())
                        .and_then(parse_unsatisfied_content_range_total);
                    let completed = match satisfied_total {
                        Some(satisfied) => satisfied == received,
                        None => total == Some(received),
                    };
                    if completed {
                        read_error = None;
                        break 'transfer;
                    }
                    read_error = Some(status_error(resumed_status));
                    break 'transfer;
                }
                other => {
                    read_error = Some(status_error(other));
                    break 'transfer;
                }
            }
        }
    }

    if writer_closed {
        drop(tx);
        let writer_result = writer_handle
            .await
            .map_err(|error| format!("Download writer failed: {error}"))?;
        writer_result?;
        return Err("Download writer stopped unexpectedly.".into());
    }
    if let Some(error) = read_error {
        drop(tx);
        if let Ok(Err(write_err)) = writer_handle.await {
            return Err(write_err);
        }
        return Err(error);
    }
    if total.is_some_and(|total| total != received) {
        drop(tx);
        if let Ok(Err(write_err)) = writer_handle.await {
            return Err(write_err);
        }
        return Err("The download ended early.".into());
    }
    if tx.send(WriteCommand::Finish).await.is_err() {
        drop(tx);
        let writer_result = writer_handle
            .await
            .map_err(|error| format!("Download writer failed: {error}"))?;
        writer_result?;
        return Err("Download writer stopped unexpectedly.".into());
    }
    drop(tx);
    let writer_result = writer_handle
        .await
        .map_err(|error| format!("Download writer failed: {error}"))?;
    writer_result?;
    abort_guard.done = true;
    on_progress(RemoteDownloadProgress { received, total });
    Ok(received)
}

/// Ask where to save `file_name`; `None` when the user cancels.
async fn pick_save_path(
    app: &tauri::AppHandle,
    file_name: &str,
) -> Result<Option<PathBuf>, String> {
    let dialog_app = app.clone();
    let name = file_name.to_string();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_file_name(&name)
            .blocking_save_file()
    })
    .await
    .map_err(|error| format!("Could not open the save dialog: {error}"))?;
    picked
        .map(|path| {
            path.into_path()
                .map_err(|error| format!("Could not resolve the save path: {error}"))
        })
        .transpose()
}

/// Download a remote file to disk, natively and without CORS. Returns `None`
/// when the user cancels the save dialog.
#[tauri::command]
pub(crate) async fn download_remote_file(
    app: tauri::AppHandle,
    request: RemoteDownloadRequest,
    request_id: String,
    progress: tauri::ipc::Channel<RemoteDownloadProgress>,
    downloads: tauri::State<'_, RemoteDownloads>,
) -> Result<Option<RemoteDownloadResult>, String> {
    let url = Url::parse(&request.url).map_err(|_| "Invalid download URL.".to_string())?;
    let headers = request_headers(request.headers)?;
    check_scheme(&url, &headers)?;
    let checked = url.clone();
    tauri::async_runtime::spawn_blocking(move || url_is_fetchable(&checked))
        .await
        .map_err(|error| format!("URL validation failed: {error}"))??;
    // Reject a reused ID before the save dialog opens, and never let a new
    // cache entry orphan an earlier one's file.
    if downloads.active.contains_key(&request_id)
        || downloads
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(&request_id)
    {
        return Err("Duplicate request ID.".into());
    }
    let file_name = sanitize_file_name(&request.file_name);
    let folder = match &request.folder_id {
        Some(id) => Some(
            downloads
                .folders
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(id)
                .cloned()
                .ok_or_else(|| "Unknown download folder.".to_string())?,
        ),
        None => None,
    };
    let is_folder = folder.is_some();
    let saves_to_disk = request.save || is_folder;
    let mut placeholder = None;
    let request_tag = request_id_tag(&request_id);
    let destination = if let Some(folder) = folder {
        let reserve_name = file_name.clone();
        // Construct `PartFile` inside the blocking closure so cancelling while
        // awaiting the task still drops the guard and removes the placeholder.
        let reserved = tauri::async_runtime::spawn_blocking(move || {
            reserve_unique_path(&folder, &reserve_name).map(|path| PartFile { path, done: false })
        })
        .await
        .map_err(|error| format!("Could not reserve download path: {error}"))??;
        let path = reserved.path.clone();
        placeholder = Some(reserved);
        path
    } else if request.save {
        match pick_save_path(&app, &file_name).await? {
            Some(path) => path,
            None => return Ok(None),
        }
    } else {
        let cache_app = app.clone();
        let dir = tauri::async_runtime::spawn_blocking(move || cache_dir(&cache_app))
            .await
            .map_err(|error| format!("Could not prepare the download cache: {error}"))??;
        dir.join(format!("{request_tag}-{file_name}.cache"))
    };

    let (task, _guard) = downloads
        .active
        .try_register_with(request_id.clone(), || {
            let task = tauri::async_runtime::spawn(transfer(
                url,
                headers,
                destination.clone(),
                !saves_to_disk,
                placeholder,
                progress,
            ));
            let abort = task.inner().abort_handle();
            (task, Box::new(move || abort.abort()))
        })
        .map_err(|()| "Duplicate request ID.".to_string())?;
    let mut cache_guard = PartFile {
        path: destination.clone(),
        done: saves_to_disk,
    };
    let size = task.await.map_err(|error| match error {
        tauri::Error::JoinError(join) if join.is_cancelled() => "Download cancelled.".to_string(),
        other => format!("The download task failed: {other}"),
    })??;
    if saves_to_disk {
        Ok(Some(RemoteDownloadResult {
            path: Some(destination.to_string_lossy().into_owned()),
            size,
        }))
    } else {
        downloads
            .cached
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(request_id, destination);
        cache_guard.done = true;
        Ok(Some(RemoteDownloadResult { path: None, size }))
    }
}

/// Ask for a folder to save several downloads into; `None` when the user
/// cancels. The folder is remembered for the app session under the returned id,
/// which [`download_remote_file`] accepts as `folderId`.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn pick_download_folder(
    app: tauri::AppHandle,
    downloads: tauri::State<'_, RemoteDownloads>,
) -> Result<Option<PickedDownloadFolder>, String> {
    let dialog_app = app.clone();
    let picked =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<PathBuf>, String> {
            let Some(picked) = dialog_app.dialog().file().blocking_pick_folder() else {
                return Ok(None);
            };
            let path = picked
                .into_path()
                .map_err(|error| format!("Could not resolve the folder: {error}"))?;
            if !path.is_dir() {
                return Err("The chosen folder does not exist.".into());
            }
            Ok(Some(path))
        })
        .await
        .map_err(|error| format!("Could not open the folder picker: {error}"))??;
    let Some(path) = picked else {
        return Ok(None);
    };
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_FOLDER_ID: AtomicU64 = AtomicU64::new(1);
    let id = format!("folder-{}", NEXT_FOLDER_ID.fetch_add(1, Ordering::Relaxed));
    let shown = path.to_string_lossy().into_owned();
    downloads
        .folders
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(id.clone(), path);
    Ok(Some(PickedDownloadFolder { id, path: shown }))
}

/// Mobile export staging folder for [`pick_download_folder`]: iOS and Android
/// lack an arbitrary desktop folder picker, so we stage exports inside the
/// app-private `exports` cache directory so callers can immediately hand them
/// to the OS Share Sheet.
#[cfg(mobile)]
#[tauri::command]
pub(crate) async fn pick_download_folder(
    app: tauri::AppHandle,
    downloads: tauri::State<'_, RemoteDownloads>,
) -> Result<Option<PickedDownloadFolder>, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Could not resolve mobile export folder: {error}"))?
        .join("exports");
    let create_dir = dir.clone();
    tauri::async_runtime::spawn_blocking(move || {
        fs::create_dir_all(&create_dir)
            .map_err(|error| format!("Could not prepare mobile export folder: {error}"))
    })
    .await
    .map_err(|error| format!("Could not prepare mobile export folder: {error}"))??;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_MOBILE_FOLDER_ID: AtomicU64 = AtomicU64::new(1);
    let id = format!(
        "mobile-export-{}",
        NEXT_MOBILE_FOLDER_ID.fetch_add(1, Ordering::Relaxed)
    );
    let shown = dir.to_string_lossy().into_owned();
    downloads
        .folders
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(id.clone(), dir);
    Ok(Some(PickedDownloadFolder { id, path: shown }))
}

fn encode_reserved_filename_chars(name: &str) -> String {
    let mut encoded = String::with_capacity(name.len());
    for c in name.chars() {
        match c {
            '<' => encoded.push_str("%3C"),
            '>' => encoded.push_str("%3E"),
            ':' => encoded.push_str("%3A"),
            '"' => encoded.push_str("%22"),
            '|' => encoded.push_str("%7C"),
            '?' => encoded.push_str("%3F"),
            '*' => encoded.push_str("%2A"),
            '%' => encoded.push_str("%25"),
            _ => encoded.push(c),
        }
    }
    encoded
}

/// A file or folder name that is safe to create inside a picked folder.
fn checked_name(file_name: &str) -> Result<String, String> {
    let raw = file_name.rsplit(['/', '\\']).next().unwrap_or("");
    let stripped = raw.trim().trim_start_matches('.');
    if stripped.is_empty() {
        return Err("Refusing to write: file name cannot be empty.".to_string());
    }
    if stripped
        .chars()
        .any(|c| c.is_control() || matches!(c, '/' | '\\' | '\0'))
    {
        return Err("Refusing to write: invalid characters in file name.".to_string());
    }
    let is_reserved_device = crate::fs_util::is_windows_reserved_device_name(stripped);
    // Trailing spaces are checked on the raw name: Windows drops them, so
    // `report.json ` would otherwise land on an existing `report.json`.
    if is_reserved_device || stripped.ends_with('.') || raw.ends_with(char::is_whitespace) {
        return Err("Refusing to write: reserved or invalid file name on Windows.".to_string());
    }
    let sanitized = encode_reserved_filename_chars(stripped);
    if sanitized.chars().count() > MAX_FILE_NAME_CHARS {
        return Err("Refusing to write: file name exceeds maximum length.".to_string());
    }
    Ok(sanitized)
}

/// The folder `name` directly inside `folder`, made if needed. A symlink or a
/// file already at that name is refused rather than followed or replaced.
fn subfolder_in(folder: &Path, name: &str) -> Result<PathBuf, String> {
    if !folder.is_dir() {
        return Err("The chosen folder does not exist or is no longer accessible.".to_string());
    }
    if name.contains(['/', '\\']) {
        return Err("Refusing to write: a subfolder must be a single name.".to_string());
    }
    if name.trim().is_empty() {
        return Err("Refusing to write: a subfolder needs a name.".to_string());
    }
    let dir = folder.join(checked_name(name)?);
    // Make it first and look after, so nothing can appear between a check and the making.
    if let Err(error) = fs::create_dir(&dir) {
        let is_real_folder = dir.symlink_metadata().is_ok_and(|meta| meta.is_dir());
        if error.kind() != std::io::ErrorKind::AlreadyExists || !is_real_folder {
            return Err(format!(
                "Refusing to write: could not use the subfolder: {error}"
            ));
        }
    }
    Ok(dir)
}

/// Upper size guard for binary payloads transferred synchronously across Tauri
/// IPC via `take_cached_download` or `write_file_to_folder` (1 GiB).
const MAX_IPC_FILE_BYTES: u64 = 1024 * 1024 * 1024;

/// The file's bytes: the raw request body, or the JSON list Tauri's postMessage
/// fallback turns it into when the webview blocks the custom protocol.
///
/// Note: Tauri buffers (and for the JSON fallback, parses) `InvokeBody` before
/// the command handler runs, and `Request<'_>` only borrows `&InvokeBody`
/// while `spawn_blocking` needs an owned `Vec<u8>`. This check rejects
/// oversized payloads before writing to disk.
fn body_bytes(body: &tauri::ipc::InvokeBody) -> Result<Vec<u8>, String> {
    let bytes = match body {
        tauri::ipc::InvokeBody::Raw(data) => {
            if data.len() as u64 > MAX_IPC_FILE_BYTES {
                return Err("File payload exceeds the maximum IPC size limit.".to_string());
            }
            data.clone()
        }
        tauri::ipc::InvokeBody::Json(list) => {
            if list
                .as_array()
                .is_some_and(|arr| arr.len() as u64 > MAX_IPC_FILE_BYTES)
            {
                return Err("File payload exceeds the maximum IPC size limit.".to_string());
            }
            Vec::<u8>::deserialize(list)
                .map_err(|_| "write_file_to_folder expects a list of bytes.".to_string())?
        }
    };
    if bytes.len() as u64 > MAX_IPC_FILE_BYTES {
        return Err("File payload exceeds the maximum IPC size limit.".to_string());
    }
    Ok(bytes)
}

fn write_file_to_folder_in_dir(
    folder: &Path,
    file_name: &str,
    data: &[u8],
) -> Result<WriteFileResult, String> {
    if !folder.is_dir() {
        return Err("The chosen folder does not exist or is no longer accessible.".to_string());
    }
    let sanitized = checked_name(file_name)?;
    let destination = folder.join(&sanitized);
    if destination.parent() != Some(folder) {
        return Err("Refusing to write: file name resolves outside the picked folder.".into());
    }
    if let Ok(meta) = destination.symlink_metadata() {
        if meta.file_type().is_symlink() {
            return Err("Refusing to write: destination is a symlink.".into());
        }
    }
    let size = data.len() as u64;
    crate::fs_util::write_file_atomic(
        &destination,
        data,
        crate::fs_util::AtomicWriteOptions {
            create_parents: false,
            owner_only_unix: true,
            sync: true,
            preserve_permissions: None,
        },
    )
    .map_err(|error| format!("Could not write file to folder: {error}"))?;

    Ok(WriteFileResult {
        path: destination.to_string_lossy().into_owned(),
        size,
    })
}

/// A header the frontend percent-encoded with `encodeURIComponent`, decoded.
fn decoded_header(headers: &HeaderMap, name: &str) -> Result<String, String> {
    let value = headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("Missing {name} header."))?;
    percent_decode_str(value)
        .decode_utf8()
        .map(|decoded| decoded.into_owned())
        .map_err(|_| format!("The {name} header is not valid UTF-8."))
}

#[cfg(test)]
fn write_file_to_folder_core(
    folder_id: &str,
    file_name: &str,
    data: &[u8],
    downloads: &RemoteDownloads,
) -> Result<WriteFileResult, String> {
    let folder = {
        let folders = downloads
            .folders
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        folders.get(folder_id).cloned().ok_or_else(|| {
            "Unknown download folder id; call pick_download_folder first.".to_string()
        })?
    };
    write_file_to_folder_in_dir(&folder, file_name, data)
}

/// Write data directly into a folder picked earlier with [`pick_download_folder`].
///
/// Path separators are stripped from the file name, and the destination must sit
/// directly inside the picked folder. A symlink already at the destination is
/// refused rather than followed. Existing files with the same name are
/// atomically replaced, allowing plugins to checkpoint or update saved progress.
/// Blocking file I/O runs on a worker thread via
/// [`tauri::async_runtime::spawn_blocking`].
///
/// The file arrives as the raw request body and its folder and name as the
/// `x-folder-id` and `x-file-name` headers, so a large file never passes through
/// JSON on the main thread. An `x-subfolder` header writes into that folder
/// inside the picked one instead, made if needed.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn write_file_to_folder(
    request: tauri::ipc::Request<'_>,
    downloads: tauri::State<'_, RemoteDownloads>,
) -> Result<WriteFileResult, String> {
    let folder_id = decoded_header(request.headers(), "x-folder-id")?;
    let file_name = decoded_header(request.headers(), "x-file-name")?;
    let subfolder = request
        .headers()
        .contains_key("x-subfolder")
        .then(|| decoded_header(request.headers(), "x-subfolder"))
        .transpose()?;
    let data = body_bytes(request.body())?;
    let folder = {
        let folders = downloads
            .folders
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        folders.get(&folder_id).cloned().ok_or_else(|| {
            "Unknown download folder id; call pick_download_folder first.".to_string()
        })?
    };
    tauri::async_runtime::spawn_blocking(move || -> Result<WriteFileResult, String> {
        checked_name(&file_name)?; // first, so a refused name leaves no empty subfolder behind
        let target = match subfolder {
            Some(name) => subfolder_in(&folder, &name)?,
            None => folder,
        };
        write_file_to_folder_in_dir(&target, &file_name, &data)
    })
    .await
    .map_err(|error| format!("Write task failed: {error}"))?
}

/// Mobile stand-in for [`write_file_to_folder`]: writing to a picked folder is
/// desktop-only.
#[cfg(mobile)]
#[tauri::command]
pub(crate) async fn write_file_to_folder() -> Result<WriteFileResult, String> {
    Err("Writing files to a chosen folder is not supported on this platform.".into())
}

/// Abort an in-flight [`download_remote_file`].
#[tauri::command]
pub(crate) fn cancel_remote_download(
    request_id: String,
    downloads: tauri::State<'_, RemoteDownloads>,
) {
    downloads.cancel(&request_id);
}

/// Collision-free filesystem tag derived from a caller-supplied request ID.
fn request_id_tag(request_id: &str) -> String {
    let digest = Sha256::digest(request_id.as_bytes());
    let mut hex = String::with_capacity(32);
    for byte in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Read a cached download's bytes once, then delete the file.
#[tauri::command]
pub(crate) async fn take_cached_download(
    request_id: String,
    downloads: tauri::State<'_, RemoteDownloads>,
) -> Result<tauri::ipc::Response, String> {
    let path = downloads
        .cached
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&request_id)
        .ok_or_else(|| "No cached download with that ID.".to_string())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_and_remove_bounded(&path, MAX_IPC_FILE_BYTES)
    })
    .await
    .map_err(|error| format!("Could not read the download: {error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn read_and_remove_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    let result = crate::fs_util::read_file_bounded(path, max_bytes).map_err(|error| match error {
        crate::app_error::AppError::FileTooLarge { max_bytes } => {
            format!("Cached download exceeds the {max_bytes}-byte IPC size limit.")
        }
        other => format!("Could not read the download: {other}"),
    });
    let _ = fs::remove_file(path);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoded_header_undoes_encode_uri_component() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-file-name",
            HeaderValue::from_static("%E6%98%A5%20map.geojson"),
        );
        assert_eq!(
            decoded_header(&headers, "x-file-name").unwrap(),
            "\u{6625} map.geojson"
        );
        assert!(decoded_header(&headers, "x-folder-id").is_err());
    }

    #[test]
    fn body_bytes_takes_raw_bytes_and_the_postmessage_list() {
        use tauri::ipc::InvokeBody;
        assert_eq!(
            body_bytes(&InvokeBody::Raw(vec![1, 2])).unwrap(),
            vec![1, 2]
        );
        let list = InvokeBody::Json(serde_json::json!([1, 255]));
        assert_eq!(body_bytes(&list).unwrap(), vec![1, 255]);
        assert!(body_bytes(&InvokeBody::Json(serde_json::json!([256]))).is_err());
        assert!(body_bytes(&InvokeBody::Json(serde_json::json!({"a": 1}))).is_err());
    }

    #[test]
    fn subfolder_is_one_level_down_and_reused() {
        let dir = std::env::temp_dir().join(format!("geolibre-sub-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let sub = subfolder_in(&dir, "run-1").unwrap();
        assert_eq!(sub, dir.join("run-1"));
        assert_eq!(subfolder_in(&dir, "run-1").unwrap(), sub);
        write_file_to_folder_in_dir(&sub, "a.part", b"x").unwrap();
        assert_eq!(fs::read(sub.join("a.part")).unwrap(), b"x");
        assert_eq!(
            subfolder_in(&dir, " ").unwrap_err(),
            "Refusing to write: a subfolder needs a name."
        );
        assert!(subfolder_in(&dir, "..").is_err());
        assert!(subfolder_in(&dir, "a/b").is_err());
        assert!(subfolder_in(&dir, "a\\b").is_err());
        assert!(subfolder_in(&dir, "CON").is_err());
        fs::write(dir.join("taken"), b"x").unwrap();
        assert!(subfolder_in(&dir, "taken").is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn decoded_header_refuses_bytes_that_are_not_utf8() {
        let mut headers = HeaderMap::new();
        headers.insert("x-file-name", HeaderValue::from_static("%FF"));
        assert!(decoded_header(&headers, "x-file-name").is_err());
    }

    #[test]
    fn sanitizes_file_names_to_one_component() {
        assert_eq!(
            sanitize_file_name("ATL08_20230629230240_01492006_007_01.h5"),
            "ATL08_20230629230240_01492006_007_01.h5"
        );
        assert_eq!(sanitize_file_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_file_name("C:\\dir\\a b.h5"), "a_b.h5");
        assert_eq!(sanitize_file_name("..."), "download");
        assert_eq!(sanitize_file_name(".hidden"), "hidden");
        assert_eq!(sanitize_file_name(""), "download");
        assert_eq!(sanitize_file_name("bad."), "bad");
        assert_eq!(sanitize_file_name("CON"), "_CON");
        assert_eq!(sanitize_file_name("nul.h5"), "_nul.h5");
        assert_eq!(sanitize_file_name("COM1.tar.gz"), "_COM1.tar.gz");
        assert_eq!(sanitize_file_name("lpt9"), "_lpt9");
        assert_eq!(
            sanitize_file_name(&format!("con.{}", "x".repeat(200))).len(),
            MAX_FILE_NAME_CHARS
        );
        assert_eq!(
            sanitize_file_name(&"x".repeat(500)).len(),
            MAX_FILE_NAME_CHARS
        );
    }

    #[test]
    fn unique_part_files_use_random_names_and_cleanup_on_drop() {
        let dir = crate::test_support::ScratchDir::new("unique-part-file");
        let dest = dir.path().join("granule.h5");
        let (part_a, file_a) = create_unique_part_file(&dest, false).unwrap();
        let (part_b, file_b) = create_unique_part_file(&dest, true).unwrap();
        assert_ne!(part_a.path, part_b.path);
        assert_eq!(part_a.path.parent(), Some(dir.path()));
        assert!(part_a
            .path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with(".part"));
        let path_a = part_a.path.clone();
        let path_b = part_b.path.clone();
        drop(file_a);
        drop(file_b);
        drop(part_a);
        drop(part_b);
        assert!(!path_a.exists());
        assert!(!path_b.exists());
    }

    #[test]
    fn drops_transport_managed_headers() {
        let headers = request_headers(vec![
            ("Authorization".into(), "Bearer abc".into()),
            ("Host".into(), "evil.example".into()),
            ("Range".into(), "bytes=0-1".into()),
        ])
        .unwrap();
        assert_eq!(headers.len(), 1);
        assert_eq!(headers["authorization"], "Bearer abc");
        assert!(request_headers(vec![("bad name".into(), "x".into())]).is_err());
        assert!(request_headers(vec![("X-Api-Key".into(), "k".into())]).is_err());
    }

    #[test]
    fn credentials_require_https() {
        let auth = request_headers(vec![("Authorization".into(), "Bearer t".into())]).unwrap();
        let http = Url::parse("http://example.com/a.h5").unwrap();
        let https = Url::parse("https://example.com/a.h5").unwrap();
        assert!(check_scheme(&http, &auth).is_err());
        assert!(check_scheme(&https, &auth).is_ok());
        assert!(check_scheme(&http, &HeaderMap::new()).is_ok());
    }

    #[test]
    fn folder_downloads_reserve_distinct_names() {
        let dir = std::env::temp_dir().join(format!("geolibre-unique-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        // Each reservation creates its file, so back-to-back (or concurrent)
        // downloads of one name get distinct destinations.
        assert_eq!(
            reserve_unique_path(&dir, "B04.tif").unwrap(),
            dir.join("B04.tif")
        );
        assert_eq!(
            reserve_unique_path(&dir, "B04.tif").unwrap(),
            dir.join("B04 (1).tif")
        );
        assert_eq!(
            reserve_unique_path(&dir, "B04.tif").unwrap(),
            dir.join("B04 (2).tif")
        );
        fs::write(dir.join("README"), b"keep").unwrap();
        assert_eq!(
            reserve_unique_path(&dir, "README").unwrap(),
            dir.join("README (1)")
        );
        assert_eq!(fs::read(dir.join("README")).unwrap(), b"keep");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn part_file_is_removed_unless_done() {
        let dir = std::env::temp_dir().join(format!("geolibre-part-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.h5.part");
        fs::write(&path, b"x").unwrap();
        drop(PartFile {
            path: path.clone(),
            done: false,
        });
        assert!(!path.exists());
        fs::write(&path, b"x").unwrap();
        drop(PartFile {
            path: path.clone(),
            done: true,
        });
        assert!(path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_file_into_picked_folder() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-write-folder-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        let res = write_file_to_folder_core(
            "folder-1",
            "test.geojson",
            b"{\"type\":\"FeatureCollection\"}",
            &downloads,
        )
        .unwrap();

        assert_eq!(res.size, 28);
        assert_eq!(res.path, dir.join("test.geojson").to_string_lossy());
        assert_eq!(
            fs::read(dir.join("test.geojson")).unwrap(),
            b"{\"type\":\"FeatureCollection\"}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_overwrites_existing_file() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-overwrite-folder-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("checkpoint.json"), b"{\"v\":1}").unwrap();

        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        let res = write_file_to_folder_core(
            "folder-1",
            "checkpoint.json",
            b"{\"v\":2,\"checkpoint\":\"done\"}",
            &downloads,
        )
        .unwrap();

        assert_eq!(res.size, 27);
        assert_eq!(res.path, dir.join("checkpoint.json").to_string_lossy());
        assert_eq!(
            fs::read(dir.join("checkpoint.json")).unwrap(),
            b"{\"v\":2,\"checkpoint\":\"done\"}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_preserves_distinct_unicode_filenames() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-unicode-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        write_file_to_folder_core("folder-1", "春.geojson", b"spring", &downloads).unwrap();
        write_file_to_folder_core("folder-1", "秋.geojson", b"autumn", &downloads).unwrap();

        assert_eq!(fs::read(dir.join("春.geojson")).unwrap(), b"spring");
        assert_eq!(fs::read(dir.join("秋.geojson")).unwrap(), b"autumn");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_encodes_reserved_filename_characters() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-reserved-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        let res =
            write_file_to_folder_core("folder-1", "checkpoint:12.json", b"content", &downloads)
                .unwrap();

        assert_eq!(res.size, 7);
        assert!(res.path.ends_with("checkpoint%3A12.json"));
        assert_eq!(
            fs::read(dir.join("checkpoint%3A12.json")).unwrap(),
            b"content"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_rejects_windows_reserved_device_names() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-device-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();

        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        assert!(write_file_to_folder_core("folder-1", "con.txt", b"x", &downloads).is_err());
        assert!(write_file_to_folder_core("folder-1", "NUL.json", b"x", &downloads).is_err());
        assert!(write_file_to_folder_core("folder-1", "bad.", b"x", &downloads).is_err());
        assert!(write_file_to_folder_core("folder-1", "COM¹.txt", b"x", &downloads).is_err());
        assert!(write_file_to_folder_core("folder-1", "lpt³.log", b"x", &downloads).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_rejects_trailing_space_names() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-trailing-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("report.json"), b"keep").unwrap();

        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        assert!(write_file_to_folder_core("folder-1", "report.json ", b"x", &downloads).is_err());
        assert_eq!(fs::read(dir.join("report.json")).unwrap(), b"keep");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn write_file_refuses_symlink_at_destination() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-symlink-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let folder = dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        let target = dir.join("target.json");
        fs::write(&target, b"keep").unwrap();
        std::os::unix::fs::symlink(&target, folder.join("link.json")).unwrap();

        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), folder.clone());

        assert!(write_file_to_folder_core("folder-1", "link.json", b"x", &downloads).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_file_rejects_unknown_folder() {
        let downloads = RemoteDownloads::default();
        let err =
            write_file_to_folder_core("folder-missing", "a.txt", b"data", &downloads).unwrap_err();
        assert!(err.contains("Unknown download folder id"));
    }

    #[test]
    fn write_file_sanitizes_filename_and_prevents_escape() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-escape-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let downloads = RemoteDownloads::default();
        downloads
            .folders
            .lock()
            .unwrap()
            .insert("folder-1".into(), dir.clone());

        let res =
            write_file_to_folder_core("folder-1", "../../nested/escape.txt", b"safe", &downloads)
                .unwrap();

        assert_eq!(res.path, dir.join("escape.txt").to_string_lossy());
        assert_eq!(fs::read(dir.join("escape.txt")).unwrap(), b"safe");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn request_id_tag_avoids_sanitization_collisions() {
        let a = request_id_tag("req/1");
        let b = request_id_tag("req_1");
        assert_ne!(a, b);
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn read_and_remove_bounded_rejects_oversized_file_and_cleans_up() {
        let dir =
            std::env::temp_dir().join(format!("geolibre-read-bounded-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("big.bin");
        fs::write(&file, vec![0u8; 64]).unwrap();
        let err = read_and_remove_bounded(&file, 32).expect_err("oversized file must fail");
        assert!(err.contains("IPC size limit"));
        assert!(!file.exists(), "cached file must still be deleted");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_content_range_and_resume_validators() {
        assert_eq!(
            parse_content_range("bytes 10-19/20"),
            Some(ContentRange {
                start: 10,
                end: 19,
                total: Some(20)
            })
        );
        assert_eq!(
            parse_content_range("bytes 0-9/*"),
            Some(ContentRange {
                start: 0,
                end: 9,
                total: None
            })
        );
        assert_eq!(parse_content_range("bytes 10-5/20"), None);
        assert_eq!(parse_content_range("bytes 0-20/20"), None);
        assert_eq!(parse_content_range("bytes */20"), None);
        assert_eq!(
            parse_unsatisfied_content_range_total("bytes */20"),
            Some(20)
        );
        assert_eq!(parse_unsatisfied_content_range_total("bytes 0-5/20"), None);

        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::ETAG,
            HeaderValue::from_static("W/\"weak\""),
        );
        headers.insert(
            reqwest::header::LAST_MODIFIED,
            HeaderValue::from_static("Wed, 21 Oct 2025 07:28:00 GMT"),
        );
        headers.insert(
            reqwest::header::DATE,
            HeaderValue::from_static("Wed, 21 Oct 2025 07:28:05 GMT"),
        );
        // Weak ETag must NOT fall back to Last-Modified per RFC 9110 §13.1.5.
        assert_eq!(extract_resume_validator(&headers), None);
        headers.remove(reqwest::header::ETAG);
        // Without an ETag, Last-Modified is accepted when Date is >= 1s later.
        assert_eq!(
            extract_resume_validator(&headers).as_deref(),
            Some("Wed, 21 Oct 2025 07:28:00 GMT")
        );
        // Same-second Date makes Last-Modified weak.
        headers.insert(
            reqwest::header::DATE,
            HeaderValue::from_static("Wed, 21 Oct 2025 07:28:00 GMT"),
        );
        assert_eq!(extract_resume_validator(&headers), None);
        headers.insert(
            reqwest::header::ETAG,
            HeaderValue::from_static("\"strong-etag\""),
        );
        assert_eq!(
            extract_resume_validator(&headers).as_deref(),
            Some("\"strong-etag\"")
        );
    }

    #[test]
    fn transfer_resumes_interrupted_download_with_range_and_handles_200_reset() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;

        fn loopback_client() -> reqwest::Client {
            reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
        }

        fn configure_timeouts(stream: &std::net::TcpStream) {
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            stream
                .set_write_timeout(Some(Duration::from_secs(5)))
                .unwrap();
        }

        fn read_headers(stream: &mut std::net::TcpStream) -> HashMap<String, String> {
            configure_timeouts(stream);
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut req_line = String::new();
            reader.read_line(&mut req_line).unwrap();
            let mut map = HashMap::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':') {
                    map.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                }
            }
            map
        }

        // Case 1: Mid-stream drop resumes cleanly via 206 Partial Content + If-Range,
        // and survives more than MAX_RESUME_ATTEMPTS drops when each resume makes progress.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let chunks: &[(&str, &[u8])] = &[
                ("bytes 2-9/10", b"CD"),
                ("bytes 4-9/10", b"EF"),
                ("bytes 6-9/10", b"GH"),
                ("bytes 8-9/10", b"IJ"),
            ];
            let (mut s0, _) = listener.accept().unwrap();
            let _ = read_headers(&mut s0);
            s0.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nETag: \"v1\"\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\nAB",
            )
            .unwrap();
            drop(s0);

            for (i, (cr, body)) in chunks.iter().enumerate() {
                let (mut s, _) = listener.accept().unwrap();
                let h = read_headers(&mut s);
                let expected_range = format!("bytes={}-", (i + 1) * 2);
                assert_eq!(
                    h.get("range").map(String::as_str),
                    Some(expected_range.as_str())
                );
                assert_eq!(h.get("if-range").map(String::as_str), Some("\"v1\""));
                let resp = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: {cr}\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n"
                );
                s.write_all(resp.as_bytes()).unwrap();
                s.write_all(body).unwrap();
            }
        });

        let dir = crate::test_support::ScratchDir::new("remote-download-resume");
        let dest = dir.path().join("granule.h5");
        let url = Url::parse(&format!("http://{addr}/granule.h5")).unwrap();
        let received = tauri::async_runtime::block_on(transfer_with_client_and_progress(
            loopback_client(),
            url,
            HeaderMap::new(),
            dest.clone(),
            false,
            None,
            |_| {},
            Duration::from_millis(0),
        ))
        .unwrap();
        assert_eq!(received, 10);
        assert_eq!(fs::read(&dest).unwrap(), b"ABCDEFGHIJ");
        server.join().unwrap();

        // Case 2: No strong validator -> retry restarts from byte 0 (no Range header)
        // instead of appending an unvalidated 206 suffix.
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = std::thread::spawn(move || {
            let (mut s1, _) = listener2.accept().unwrap();
            let _ = read_headers(&mut s1);
            s1.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nOLD_")
                .unwrap();
            drop(s1);

            let (mut s2, _) = listener2.accept().unwrap();
            let h2 = read_headers(&mut s2);
            assert!(
                !h2.contains_key("range"),
                "retry without strong validator must restart from byte 0"
            );
            s2.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nNEWEST",
            )
            .unwrap();
        });

        let dest2 = dir.path().join("granule2.h5");
        let url2 = Url::parse(&format!("http://{addr2}/granule2.h5")).unwrap();
        let received2 = tauri::async_runtime::block_on(transfer_with_client_and_progress(
            loopback_client(),
            url2,
            HeaderMap::new(),
            dest2.clone(),
            false,
            None,
            |_| {},
            Duration::from_millis(0),
        ))
        .unwrap();
        assert_eq!(received2, 6);
        assert_eq!(fs::read(&dest2).unwrap(), b"NEWEST");
        server2.join().unwrap();

        // Case 3: 206 body exceeding its declared Content-Range span is rejected.
        let listener3 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr3 = listener3.local_addr().unwrap();
        let server3 = std::thread::spawn(move || {
            let (mut s1, _) = listener3.accept().unwrap();
            let _ = read_headers(&mut s1);
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nABCD",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener3.accept().unwrap();
            let _ = read_headers(&mut s2);
            // Declares 2 bytes (4-5) but sends 6 bytes!
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-5/10\r\nConnection: close\r\n\r\nEFGHIJ",
            )
            .unwrap();
        });

        let dest3 = dir.path().join("granule3.h5");
        let url3 = Url::parse(&format!("http://{addr3}/granule3.h5")).unwrap();
        let err3 = tauri::async_runtime::block_on(transfer_with_client_and_progress(
            loopback_client(),
            url3,
            HeaderMap::new(),
            dest3.clone(),
            false,
            None,
            |_| {},
            Duration::from_millis(0),
        ))
        .unwrap_err();
        assert!(err3.contains("Content-Range"), "unexpected error: {err3}");
        assert!(!dest3.exists());
        server3.join().unwrap();

        // Case 4: 206 with unknown total (`bytes 4-9/*`) is rejected rather than
        // accepted as complete on EOF.
        let listener4 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr4 = listener4.local_addr().unwrap();
        let server4 = std::thread::spawn(move || {
            let (mut s1, _) = listener4.accept().unwrap();
            let _ = read_headers(&mut s1);
            // Chunked initial response with no Content-Length, cut off mid-stream.
            s1.write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n4\r\nABCD\r\n",
            )
            .unwrap();
            drop(s1);

            let (mut s2, _) = listener4.accept().unwrap();
            let _ = read_headers(&mut s2);
            s2.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4-9/*\r\nConnection: close\r\n\r\nEFGHIJ",
            )
            .unwrap();
        });

        let dest4 = dir.path().join("granule4.h5");
        let url4 = Url::parse(&format!("http://{addr4}/granule4.h5")).unwrap();
        let err4 = tauri::async_runtime::block_on(transfer_with_client_and_progress(
            loopback_client(),
            url4,
            HeaderMap::new(),
            dest4.clone(),
            false,
            None,
            |_| {},
            Duration::from_millis(0),
        ))
        .unwrap_err();
        assert!(err4.contains("total file size"), "unexpected error: {err4}");
        assert!(!dest4.exists());
        server4.join().unwrap();
    }

    #[test]
    fn transfer_enforces_total_resume_attempt_ceiling() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let total_bytes: usize = 80;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let requests_bg = Arc::clone(&requests);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);

        let server = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream
                            .set_read_timeout(Some(Duration::from_secs(5)))
                            .unwrap();
                        let mut reader = BufReader::new(stream.try_clone().unwrap());
                        let mut line = String::new();
                        let _ = reader.read_line(&mut line);
                        loop {
                            let mut h = String::new();
                            if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                                break;
                            }
                        }
                        let idx = requests_bg.fetch_add(1, Ordering::SeqCst);
                        if idx == 0 {
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {total_bytes}\r\nETag: \"v1\"\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\na"
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        } else if idx < total_bytes {
                            let resp = format!(
                                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {idx}-{}/{total_bytes}\r\nETag: \"v1\"\r\nConnection: close\r\n\r\na",
                                total_bytes - 1
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let dir = crate::test_support::ScratchDir::new("remote-download-resume-ceiling");
        let dest = dir.path().join("drip.bin");
        let url = Url::parse(&format!("http://{addr}/drip.bin")).unwrap();

        let result = tauri::async_runtime::block_on(transfer_with_client_and_progress(
            client,
            url,
            HeaderMap::new(),
            dest.clone(),
            false,
            None,
            |_| {},
            Duration::from_millis(0),
        ));

        stop.store(true, Ordering::SeqCst);
        server.join().unwrap();

        assert!(
            result.is_err(),
            "1-byte-per-206 loop must terminate with an error instead of resuming indefinitely"
        );
        assert!(
            requests.load(Ordering::SeqCst) <= 65,
            "total HTTP requests ({}) exceeded the resume ceiling",
            requests.load(Ordering::SeqCst)
        );
        assert!(!dest.exists());
    }
}
