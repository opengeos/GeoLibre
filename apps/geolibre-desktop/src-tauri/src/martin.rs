//! The Martin vector tile server behind PostGIS layers on desktop: downloading
//! and unpacking the pinned release binary, spawning it against a connection
//! string, waiting for it to become healthy, and stopping it. The Mac App Store
//! build keeps stub commands with the same names and signatures.

#[cfg(not(feature = "mas"))]
use crate::child_process::{child_failure_message, hide_console_window, CapturedOutput};
#[cfg(not(feature = "mas"))]
use crate::process_lifetime;
#[cfg(not(feature = "mas"))]
use crate::sidecar::loopback_http_client;
#[cfg(not(feature = "mas"))]
use flate2::read::GzDecoder;
use serde::Serialize;
#[cfg(not(feature = "mas"))]
use sha2::{Digest, Sha256};
#[cfg(not(feature = "mas"))]
use std::fs;
#[cfg(not(feature = "mas"))]
use std::io::{Cursor, Read, Write};
#[cfg(not(feature = "mas"))]
use std::net::TcpListener;
#[cfg(not(feature = "mas"))]
use std::path::{Component, Path, PathBuf};
#[cfg(not(feature = "mas"))]
use std::process::{Child, Command, Stdio};
#[cfg(not(feature = "mas"))]
use std::sync::Mutex;
#[cfg(not(feature = "mas"))]
use std::thread;
#[cfg(not(feature = "mas"))]
use std::time::Duration;
#[cfg(not(feature = "mas"))]
use tauri::Manager;

#[cfg(not(feature = "mas"))]
const MARTIN_VERSION: &str = "martin-v1.10.1";
#[cfg(not(feature = "mas"))]
const MARTIN_RELEASE_BASE_URL: &str = "https://github.com/maplibre/martin/releases/download";
/// Pinned SHA-256 digests for the official `maplibre/martin` release assets at
/// [`MARTIN_VERSION`]. Bump alongside `MARTIN_VERSION` from the official GitHub
/// release asset digests.
///
/// Upstream `martin-v1.10.1` no longer publishes an `x86_64-apple-darwin` asset
/// (only `aarch64-apple-darwin`, Linux `x86_64`/`aarch64` musl, and Windows
/// `x86_64`), so Intel macOS intentionally returns an unsupported-platform error
/// here instead of attempting a doomed 404 download.
#[cfg(not(feature = "mas"))]
const MARTIN_RELEASE_SHA256: &[(&str, &str)] = &[
    (
        "martin-x86_64-unknown-linux-musl.tar.gz",
        "b67275c7911233a43ab9094dbbc6d0462ca979275b7c55ea9c19f3ebae80ee46",
    ),
    (
        "martin-aarch64-unknown-linux-musl.tar.gz",
        "897c374e9e7a33fec2f17acaf1273e77efad424ccef554af36815f6541668f85",
    ),
    (
        "martin-aarch64-apple-darwin.tar.gz",
        "956f7ef0894cf0836563e71d668b7bdc87e54a9060ef16d11cbf6b5d1dd8109b",
    ),
    (
        "martin-x86_64-pc-windows-msvc.zip",
        "1782deeceb18b5dda11c7c3f2611b67cbf6b7fcedfc13220460a2ec02fa81125",
    ),
];
#[cfg(not(feature = "mas"))]
const MARTIN_MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
#[cfg(not(feature = "mas"))]
const MARTIN_MAX_BINARY_BYTES: u64 = 256 * 1024 * 1024;
#[cfg(not(feature = "mas"))]
const MARTIN_CONNECT_TIMEOUT_SECS: u64 = 30;
#[cfg(not(feature = "mas"))]
const MARTIN_DOWNLOAD_TIMEOUT_SECS: u64 = 600;
// Serialize concurrent binary downloads and extractions across `ensure_martin_binary`
// and `start_martin_server` so two callers never race to stage the executable.
#[cfg(not(feature = "mas"))]
static MARTIN_INSTALL_LOCK: Mutex<()> = Mutex::new(());
#[cfg(not(feature = "mas"))]
const MARTIN_START_ATTEMPTS: usize = 3;
#[cfg(not(feature = "mas"))]
const MARTIN_HEALTH_ATTEMPTS: usize = 30;
#[cfg(not(feature = "mas"))]
pub(crate) struct MartinServerState {
    pub(crate) process: Mutex<Option<MartinProcess>>,
    // Serialize concurrent starts so two callers do not race to bind ports.
    pub(crate) lifecycle: Mutex<()>,
    // Bumped immediately on stop/exit so an in-progress startup drops its child
    // instead of installing it, without making Stop wait for startup to finish.
    pub(crate) generation: std::sync::atomic::AtomicU64,
}

#[cfg(not(feature = "mas"))]
pub(crate) struct MartinProcess {
    child: Child,
}

#[cfg(not(feature = "mas"))]
impl MartinProcess {
    /// Whether the Martin child is still alive. A server that crashed or was
    /// killed from outside must not keep blocking new starts with "already
    /// running", so the start path clears the slot when this reports false.
    /// Only a confirmed exit counts: a failed `try_wait` keeps the process, so
    /// a transient inspection error can never kill a healthy server.
    fn is_running(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(Some(_)))
    }
}

/// Clear a recorded Martin process that has already exited, then report
/// whether a live one is still holding the slot.
#[cfg(not(feature = "mas"))]
fn martin_slot_is_busy(process: &mut Option<MartinProcess>) -> bool {
    if process.as_mut().is_some_and(|martin| !martin.is_running()) {
        *process = None;
    }
    process.is_some()
}

#[cfg(not(feature = "mas"))]
impl Drop for MartinProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MartinBinaryInfo {
    path: String,
    downloaded: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MartinServerInfo {
    base_url: String,
    binary_path: String,
    port: u16,
}

// Mac App Store stubs: see the note above the sidecar stubs in sidecar.rs.
#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn ensure_martin_binary(
    _app: tauri::AppHandle,
) -> Result<MartinBinaryInfo, String> {
    Err("The Martin tile server is not available in the Mac App Store build.".to_string())
}

#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn start_martin_server(
    _app: tauri::AppHandle,
    _connection_string: String,
    _default_srid: Option<String>,
) -> Result<MartinServerInfo, String> {
    Err("The Martin tile server is not available in the Mac App Store build.".to_string())
}

// The real command borrows tauri::State<MartinServerState>, but that state is
// neither defined nor managed in this build, so the stub takes no argument (the
// frontend passes none; state is injected server-side).
#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn stop_martin_server() -> Result<(), String> {
    Err("The Martin tile server is not available in the Mac App Store build.".to_string())
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn ensure_martin_binary(
    app: tauri::AppHandle,
) -> Result<MartinBinaryInfo, String> {
    tauri::async_runtime::spawn_blocking(move || ensure_martin_binary_path(&app))
        .await
        .map_err(|error| format!("Could not join Martin binary check task: {error}"))?
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn start_martin_server(
    app: tauri::AppHandle,
    connection_string: String,
    default_srid: Option<String>,
) -> Result<MartinServerInfo, String> {
    let start_gen = app
        .state::<MartinServerState>()
        .generation
        .load(std::sync::atomic::Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        start_martin_server_blocking(app, connection_string, default_srid, start_gen)
    })
    .await
    .map_err(|error| format!("Could not join Martin startup task: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn start_martin_server_blocking(
    app: tauri::AppHandle,
    connection_string: String,
    default_srid: Option<String>,
    start_gen: u64,
) -> Result<MartinServerInfo, String> {
    let trimmed_connection = connection_string.trim();
    if trimmed_connection.is_empty() {
        return Err("Enter a PostgreSQL connection string.".to_string());
    }
    // Validate SRID and PostgreSQL target once up front so invalid inputs fail
    // immediately without downloading Martin or retrying across startup attempts.
    let validated_srid = validate_martin_default_srid(default_srid.as_deref())?;
    crate::postgis_tiles::validate_postgres_connection_string(
        trimmed_connection,
        crate::postgis_tiles::allow_postgres_unix_socket(),
    )?;

    let state = app.state::<MartinServerState>();
    if state.generation.load(std::sync::atomic::Ordering::SeqCst) != start_gen {
        return Err("Martin server startup was cancelled.".to_string());
    }
    let binary = ensure_martin_binary_path(&app)?;
    let _lifecycle = state
        .lifecycle
        .lock()
        .map_err(|_| "Could not lock Martin lifecycle.".to_string())?;
    if state.generation.load(std::sync::atomic::Ordering::SeqCst) != start_gen {
        return Err("Martin server startup was cancelled.".to_string());
    }
    {
        let mut process = state
            .process
            .lock()
            .map_err(|_| "Could not lock Martin process state.".to_string())?;
        if martin_slot_is_busy(&mut process) {
            return Err(
                "A Martin server is already running. Stop it before starting a new one."
                    .to_string(),
            );
        }
    }

    let mut last_error = "Could not start Martin.".to_string();
    for _ in 0..MARTIN_START_ATTEMPTS {
        if state.generation.load(std::sync::atomic::Ordering::SeqCst) != start_gen {
            return Err("Martin server startup was cancelled.".to_string());
        }
        match spawn_martin_server(&binary.path, trimmed_connection, validated_srid) {
            Ok(info) => {
                let mut process = state
                    .process
                    .lock()
                    .map_err(|_| "Could not lock Martin process state.".to_string())?;
                if state.generation.load(std::sync::atomic::Ordering::SeqCst) != start_gen {
                    drop(process);
                    drop(info.process);
                    return Err("Martin server startup was cancelled.".to_string());
                }
                if martin_slot_is_busy(&mut process) {
                    drop(process);
                    drop(info.process);
                    return Err(
                        "A Martin server is already running. Stop it before starting a new one."
                            .to_string(),
                    );
                }
                *process = Some(info.process);
                return Ok(MartinServerInfo {
                    base_url: info.base_url,
                    binary_path: binary.path,
                    port: info.port,
                });
            }
            Err(error) => {
                last_error = error;
            }
        }
    }

    Err(last_error)
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn stop_martin_server(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || stop_martin_server_blocking(app))
        .await
        .map_err(|error| format!("Could not join Martin stop task: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn stop_martin_server_blocking(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<MartinServerState>();
    // Bump generation without blocking on `lifecycle` so Stop is immediate even
    // while a startup attempt is in flight; the startup checks `generation`
    // under `process.lock()` before storing any child.
    state
        .generation
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let mut process = state
        .process
        .lock()
        .map_err(|_| "Could not lock Martin process state.".to_string())?;
    let taken = process.take();
    drop(process);
    drop(taken);
    Ok(())
}

#[cfg(not(feature = "mas"))]
fn ensure_martin_binary_path(app: &tauri::AppHandle) -> Result<MartinBinaryInfo, String> {
    let asset_name = martin_asset_name()?;
    let martin_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?
        .join("martin")
        .join(MARTIN_VERSION)
        .join(
            asset_name
                .trim_end_matches(".tar.gz")
                .trim_end_matches(".zip"),
        );
    ensure_martin_binary_in_dir_with(&martin_dir, asset_name, |dir, asset| {
        let archive = download_martin_asset(asset)?;
        install_martin_from_archive(&archive, asset, dir)
    })
}

#[cfg(not(feature = "mas"))]
fn ensure_martin_binary_in_dir_with(
    martin_dir: &Path,
    asset_name: &str,
    install: impl FnOnce(&Path, &str) -> Result<PathBuf, String>,
) -> Result<MartinBinaryInfo, String> {
    let executable_name = martin_executable_name_for_asset(asset_name);
    let binary_path = martin_dir.join(executable_name);

    // Protect filesystem staging rather than mutable in-memory state; after a
    // panic, rechecking whether the binary exists on disk is safe.
    let _guard = MARTIN_INSTALL_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    if binary_path.is_file() {
        return Ok(MartinBinaryInfo {
            path: binary_path.to_string_lossy().to_string(),
            downloaded: false,
        });
    }

    fs::create_dir_all(martin_dir)
        .map_err(|error| format!("Could not create Martin cache directory: {error}"))?;
    let installed = install(martin_dir, asset_name)?;
    if !installed.is_file() {
        return Err(format!(
            "Martin install did not create {}",
            installed.display()
        ));
    }

    Ok(MartinBinaryInfo {
        path: installed.to_string_lossy().to_string(),
        downloaded: true,
    })
}

#[cfg(not(feature = "mas"))]
fn martin_release_asset(os: &str, arch: &str) -> Result<&'static str, String> {
    let asset_arch = match (os, arch) {
        // Upstream Martin does not publish a Windows ARM64 binary; Windows 11
        // on ARM runs the pinned x86_64 binary under Prism x64 emulation.
        ("windows", "aarch64") => "x86_64",
        _ => arch,
    };
    let target = match os {
        "linux" => "unknown-linux-musl.tar.gz",
        "macos" => "apple-darwin.tar.gz",
        "windows" => "pc-windows-msvc.zip",
        _ => "",
    };
    let wanted = format!("martin-{asset_arch}-{target}");
    MARTIN_RELEASE_SHA256
        .iter()
        .find(|(name, _)| *name == wanted)
        .map(|(name, _)| *name)
        .ok_or_else(|| {
            format!(
                "No pinned Martin {MARTIN_VERSION} binary release is available for {os}/{arch}."
            )
        })
}

#[cfg(not(feature = "mas"))]
fn martin_asset_name() -> Result<&'static str, String> {
    martin_release_asset(std::env::consts::OS, std::env::consts::ARCH)
}

#[cfg(not(feature = "mas"))]
fn pinned_martin_sha256(asset_name: &str) -> Option<&'static str> {
    MARTIN_RELEASE_SHA256
        .iter()
        .find(|(name, _)| *name == asset_name)
        .map(|(_, digest)| *digest)
}

/// Reject `bytes` unless their SHA-256 matches `expected` (lowercase hex).
#[cfg(not(feature = "mas"))]
fn verify_martin_sha256(bytes: &[u8], expected: &str) -> Result<(), String> {
    let actual: String = Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual == expected {
        Ok(())
    } else {
        Err(format!(
            "Martin download failed SHA-256 verification (expected {expected}, got {actual}); \
             refusing to install it"
        ))
    }
}

#[cfg(not(feature = "mas"))]
fn martin_executable_name_for_asset(asset_name: &str) -> &'static str {
    if asset_name.ends_with(".zip") {
        "martin.exe"
    } else {
        "martin"
    }
}

#[cfg(not(feature = "mas"))]
fn download_martin_asset(asset_name: &str) -> Result<Vec<u8>, String> {
    let url = format!("{MARTIN_RELEASE_BASE_URL}/{MARTIN_VERSION}/{asset_name}");
    crate::network_policy::check_url_str(&url)?;
    let builder = reqwest::blocking::Client::builder()
        .user_agent(crate::http_client::DEFAULT_USER_AGENT)
        .connect_timeout(Duration::from_secs(MARTIN_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(MARTIN_DOWNLOAD_TIMEOUT_SECS));
    let response = crate::http_client::apply_extra_ca_blocking(builder)?
        .build()
        .map_err(|error| format!("Could not create HTTP client: {error}"))?
        .get(&url)
        .send()
        .map_err(|error| format!("Could not download Martin: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("Martin download failed with status {status}"));
    }
    let content_length = response.content_length();
    crate::http_body::read_limited_body(response, content_length, MARTIN_MAX_ARCHIVE_BYTES)
        .map_err(|error| format!("Could not read Martin download: {error}"))
}

#[cfg(not(feature = "mas"))]
fn is_safe_archive_entry_path(path: &Path) -> bool {
    let mut saw_normal = false;
    for component in path.components() {
        match component {
            Component::Normal(_) => saw_normal = true,
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    saw_normal
}

#[cfg(not(feature = "mas"))]
fn extract_martin_binary_bytes(archive: &[u8], asset_name: &str) -> Result<Vec<u8>, String> {
    if asset_name.ends_with(".zip") {
        extract_martin_binary_bytes_from_zip(archive, martin_executable_name_for_asset(asset_name))
    } else {
        extract_martin_binary_bytes_from_tar_gz(
            archive,
            martin_executable_name_for_asset(asset_name),
        )
    }
}

#[cfg(not(feature = "mas"))]
fn extract_martin_binary_bytes_from_tar_gz(
    archive: &[u8],
    executable_name: &str,
) -> Result<Vec<u8>, String> {
    let decoder = GzDecoder::new(Cursor::new(archive));
    let mut archive = tar::Archive::new(decoder);
    let entries = archive
        .entries()
        .map_err(|error| format!("Could not read Martin archive: {error}"))?;
    let mut found: Option<Vec<u8>> = None;

    for entry in entries {
        let entry = entry.map_err(|error| format!("Could not read Martin archive: {error}"))?;
        let entry_type = entry.header().entry_type();
        let path = entry
            .path()
            .map_err(|error| format!("Could not read Martin archive path: {error}"))?
            .into_owned();
        if path.to_string_lossy().contains('\\') || !is_safe_archive_entry_path(&path) {
            return Err("Martin archive contains an unsafe entry path.".to_string());
        }
        if entry_type.is_dir() {
            continue;
        }
        if !entry_type.is_file() {
            return Err(
                "Martin archive contains a non-regular entry; refusing to extract.".to_string(),
            );
        }
        if path.file_name().and_then(|name| name.to_str()) != Some(executable_name) {
            continue;
        }
        let mut data = Vec::new();
        entry
            .take(MARTIN_MAX_BINARY_BYTES.saturating_add(1))
            .read_to_end(&mut data)
            .map_err(|error| format!("Could not extract Martin binary: {error}"))?;
        if data.len() as u64 > MARTIN_MAX_BINARY_BYTES {
            return Err(format!(
                "Martin binary exceeds the {MARTIN_MAX_BINARY_BYTES}-byte limit."
            ));
        }
        found = Some(data);
    }

    found.ok_or_else(|| "Martin archive did not contain the expected executable.".to_string())
}

#[cfg(not(feature = "mas"))]
fn extract_martin_binary_bytes_from_zip(
    archive: &[u8],
    executable_name: &str,
) -> Result<Vec<u8>, String> {
    let reader = Cursor::new(archive);
    let mut archive = zip::ZipArchive::new(reader)
        .map_err(|error| format!("Could not read Martin zip: {error}"))?;
    let mut found: Option<Vec<u8>> = None;

    for index in 0..archive.len() {
        let file = archive
            .by_index(index)
            .map_err(|error| format!("Could not read Martin zip entry: {error}"))?;
        let Some(enclosed) = file.enclosed_name() else {
            return Err("Martin zip contains an unsafe entry path.".to_string());
        };
        if file.is_symlink() {
            return Err(
                "Martin zip contains a non-regular entry; refusing to extract.".to_string(),
            );
        }
        if let Some(mode) = file.unix_mode() {
            let file_type = mode & 0o170000;
            if file_type != 0 && file_type != 0o100000 && file_type != 0o040000 {
                return Err(
                    "Martin zip contains a non-regular entry; refusing to extract.".to_string(),
                );
            }
        }
        if file.is_dir() {
            continue;
        }
        if !file.is_file() {
            return Err(
                "Martin zip contains a non-regular entry; refusing to extract.".to_string(),
            );
        }
        if enclosed.file_name().and_then(|name| name.to_str()) != Some(executable_name) {
            continue;
        }
        let mut data = Vec::new();
        file.take(MARTIN_MAX_BINARY_BYTES.saturating_add(1))
            .read_to_end(&mut data)
            .map_err(|error| format!("Could not extract Martin binary: {error}"))?;
        if data.len() as u64 > MARTIN_MAX_BINARY_BYTES {
            return Err(format!(
                "Martin binary exceeds the {MARTIN_MAX_BINARY_BYTES}-byte limit."
            ));
        }
        found = Some(data);
    }

    found.ok_or_else(|| "Martin zip did not contain the expected executable.".to_string())
}

/// Stage the extracted Martin binary at a unique `create_new(true)` path before
/// setting permissions and atomically renaming it into place.
#[cfg(not(feature = "mas"))]
fn stage_and_install_martin_binary(
    install_dir: &Path,
    executable_name: &str,
    data: &[u8],
) -> Result<PathBuf, String> {
    let mut staging = None;
    let mut file = None;
    for _ in 0..16 {
        let mut random = [0u8; 16];
        getrandom::fill(&mut random)
            .map_err(|error| format!("Could not create Martin staging name: {error}"))?;
        let nonce: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let candidate = install_dir.join(format!(".{executable_name}.{nonce}.tmp"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(opened) => {
                staging = Some(candidate);
                file = Some(opened);
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Could not stage Martin binary: {error}")),
        }
    }
    let (staging, mut file) = match (staging, file) {
        (Some(path), Some(handle)) => (path, handle),
        _ => return Err("Could not allocate a unique Martin staging file.".to_string()),
    };

    let write_result = file
        .write_all(data)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("Could not write Martin binary: {error}"));
    // Close the handle before chmod/rename/unlink (required on Windows).
    drop(file);

    let binary_path = install_dir.join(executable_name);
    let result = write_result
        .and_then(|()| make_executable(&staging))
        .and_then(|()| {
            fs::rename(&staging, &binary_path)
                .map_err(|error| format!("Could not install Martin binary: {error}"))
        });
    if let Err(error) = result {
        let _ = fs::remove_file(&staging);
        return Err(error);
    }
    Ok(binary_path)
}

/// Verify a downloaded Martin archive against its pinned SHA-256 digest, then
/// extract and atomically install the binary into `install_dir`.
#[cfg(not(feature = "mas"))]
fn install_martin_from_archive(
    archive: &[u8],
    asset_name: &str,
    install_dir: &Path,
) -> Result<PathBuf, String> {
    let expected = pinned_martin_sha256(asset_name)
        .ok_or_else(|| format!("No pinned checksum for {asset_name}"))?;
    verify_martin_sha256(archive, expected)?;
    let binary = extract_martin_binary_bytes(archive, asset_name)?;
    stage_and_install_martin_binary(
        install_dir,
        martin_executable_name_for_asset(asset_name),
        &binary,
    )
}

#[cfg(all(unix, not(feature = "mas")))]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    let mut permissions = fs::metadata(path)
        .map_err(|error| format!("Could not read Martin binary permissions: {error}"))?
        .permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(path, permissions)
        .map_err(|error| format!("Could not mark Martin executable: {error}"))
}

#[cfg(all(not(unix), not(feature = "mas")))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(not(feature = "mas"))]
struct SpawnedMartinServer {
    base_url: String,
    port: u16,
    process: MartinProcess,
}

#[cfg(not(feature = "mas"))]
fn validate_martin_default_srid(default_srid: Option<&str>) -> Result<Option<u32>, String> {
    let Some(trimmed) = default_srid
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok(None);
    };
    let srid = trimmed
        .parse::<u32>()
        .map_err(|_| format!("Invalid default SRID \"{trimmed}\": expected a positive integer."))?;
    if srid == 0 {
        return Err("Invalid default SRID \"0\": expected a positive integer.".to_string());
    }
    Ok(Some(srid))
}

#[cfg(not(feature = "mas"))]
fn spawn_martin_server(
    binary_path: &str,
    connection_string: &str,
    validated_srid: Option<u32>,
) -> Result<SpawnedMartinServer, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("Could not reserve a local Martin port: {error}"))?;
    let port = listener
        .local_addr()
        .map(|address| address.port())
        .map_err(|error| format!("Could not read local Martin port: {error}"))?;
    let listen_address = format!("127.0.0.1:{port}");
    let base_url = format!("http://127.0.0.1:{port}");
    let mut command = Command::new(binary_path);
    command
        .arg("-l")
        .arg(&listen_address)
        .env("DATABASE_URL", connection_string)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(srid) = validated_srid {
        command.env("DEFAULT_SRID", srid.to_string());
    }

    // Martin is a console program too, and it runs for as long as the PostGIS
    // connection is open.
    hide_console_window(&mut command);

    drop(listener);
    let mut child = process_lifetime::spawn_managed_child(command)
        .map_err(|error| format!("Could not start Martin: {error}"))?;
    // Drain both pipes from the moment we spawn, and for as long as Martin
    // runs. Martin logs at least one line per auto-published table before it
    // binds its port, so a database with a few hundred tables overflows the
    // pipe buffer during discovery: reading only after exit (the old shape)
    // left Martin blocked on a log write and every health poll timing out.
    let output = CapturedOutput::attach(&mut child);

    if let Err(error) = wait_for_martin_health(&base_url, &mut child, &output) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }

    Ok(SpawnedMartinServer {
        base_url,
        port,
        process: MartinProcess { child },
    })
}

#[cfg(not(feature = "mas"))]
fn wait_for_martin_health(
    base_url: &str,
    child: &mut Child,
    output: &CapturedOutput,
) -> Result<(), String> {
    let health_url = format!("{base_url}/health");
    let client =
        loopback_http_client().map_err(|error| format!("Could not create HTTP client: {error}"))?;

    for _ in 0..MARTIN_HEALTH_ATTEMPTS {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("Could not inspect Martin process: {error}"))?
        {
            return Err(child_failure_message(
                &format!("Martin exited before it was ready (exit status: {status})."),
                output,
            ));
        }

        if client
            .get(&health_url)
            .send()
            .map(|response| response.status().is_success())
            .unwrap_or(false)
        {
            return Ok(());
        }

        thread::sleep(Duration::from_millis(100));
    }

    Err(child_failure_message(
        "Martin did not become ready in time.",
        output,
    ))
}

#[cfg(all(test, not(feature = "mas")))]
mod tests {
    use super::{
        ensure_martin_binary_in_dir_with, extract_martin_binary_bytes, install_martin_from_archive,
        martin_release_asset, pinned_martin_sha256, stage_and_install_martin_binary,
        verify_martin_sha256,
    };
    #[cfg(unix)]
    use super::{martin_slot_is_busy, wait_for_martin_health, MartinProcess};
    #[cfg(unix)]
    use crate::child_process::CapturedOutput;
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::io::{Cursor, Write};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};

    fn tar_gz(members: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        ));
        for (name, data) in members {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, name, *data).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip_bytes(members: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in members {
            writer
                .start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[test]
    fn pins_cover_supported_platforms_with_valid_sha256() {
        for (os, arch) in [
            ("linux", "x86_64"),
            ("linux", "aarch64"),
            ("macos", "aarch64"),
            ("windows", "x86_64"),
            ("windows", "aarch64"),
        ] {
            let asset = martin_release_asset(os, arch).unwrap();
            let digest = pinned_martin_sha256(asset).unwrap();
            assert_eq!(digest.len(), 64);
            assert!(digest.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert_eq!(
            martin_release_asset("windows", "aarch64").unwrap(),
            "martin-x86_64-pc-windows-msvc.zip"
        );
        assert!(martin_release_asset("macos", "x86_64").is_err());
        assert!(martin_release_asset("linux", "riscv64").is_err());
    }

    #[test]
    fn checksum_mismatch_is_rejected_before_extraction() {
        let dir = crate::test_support::ScratchDir::new("martin-sha256-mismatch");
        let archive = tar_gz(&[("martin", b"tampered-binary")]);
        let err = install_martin_from_archive(
            &archive,
            "martin-x86_64-unknown-linux-musl.tar.gz",
            dir.path(),
        )
        .unwrap_err();
        assert!(err.contains("SHA-256 verification"), "{err}");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn verifies_sha256_and_extracts_regular_tar_and_zip_binaries() {
        let dir = crate::test_support::ScratchDir::new("martin-extract-regular");
        let tar_archive = tar_gz(&[("martin", b"elf-martin"), ("martin-cp", b"cp-tool")]);
        let digest: String = Sha256::digest(&tar_archive)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        verify_martin_sha256(&tar_archive, &digest).unwrap();
        let extracted =
            extract_martin_binary_bytes(&tar_archive, "martin-x86_64-unknown-linux-musl.tar.gz")
                .unwrap();
        assert_eq!(extracted, b"elf-martin");

        let installed = stage_and_install_martin_binary(dir.path(), "martin", &extracted).unwrap();
        assert_eq!(fs::read(&installed).unwrap(), b"elf-martin");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&installed).unwrap().permissions().mode();
            assert_eq!(mode & 0o111, 0o111);
        }

        let win_zip = zip_bytes(&[("martin.exe", b"pe-martin"), ("mbtiles.exe", b"other")]);
        let win_bytes =
            extract_martin_binary_bytes(&win_zip, "martin-x86_64-pc-windows-msvc.zip").unwrap();
        assert_eq!(win_bytes, b"pe-martin");
    }

    #[test]
    fn rejects_symlink_and_path_traversal_entries_in_tar_archive() {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        ));
        let mut symlink_header = tar::Header::new_gnu();
        symlink_header.set_entry_type(tar::EntryType::Symlink);
        symlink_header.set_size(0);
        symlink_header.set_cksum();
        builder
            .append_link(&mut symlink_header, "martin", "/bin/sh")
            .unwrap();
        let symlink_tar = builder.into_inner().unwrap().finish().unwrap();
        let err =
            extract_martin_binary_bytes(&symlink_tar, "martin-x86_64-unknown-linux-musl.tar.gz")
                .unwrap_err();
        assert!(err.contains("non-regular"), "{err}");

        let mut traversal_builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        ));
        let mut header = tar::Header::new_gnu();
        let bad_name = b"../martin";
        header.as_gnu_mut().unwrap().name[..bad_name.len()].copy_from_slice(bad_name);
        header.set_size(4);
        header.set_mode(0o755);
        header.set_cksum();
        traversal_builder.append(&header, &b"evil"[..]).unwrap();
        let traversal_tar = traversal_builder.into_inner().unwrap().finish().unwrap();
        let err =
            extract_martin_binary_bytes(&traversal_tar, "martin-x86_64-unknown-linux-musl.tar.gz")
                .unwrap_err();
        assert!(err.contains("unsafe entry path"), "{err}");
    }

    #[test]
    fn rejects_symlink_and_path_traversal_entries_in_zip_archive() {
        let mut symlink_writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        symlink_writer
            .add_symlink(
                "martin.exe",
                "/bin/sh",
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
        let symlink_zip = symlink_writer.finish().unwrap().into_inner();
        let err = extract_martin_binary_bytes(&symlink_zip, "martin-x86_64-pc-windows-msvc.zip")
            .unwrap_err();
        assert!(err.contains("non-regular"), "{err}");

        let traversal_zip = zip_bytes(&[("../martin.exe", b"evil")]);
        let err = extract_martin_binary_bytes(&traversal_zip, "martin-x86_64-pc-windows-msvc.zip")
            .unwrap_err();
        assert!(err.contains("unsafe entry path"), "{err}");
    }

    #[test]
    fn concurrent_installs_serialize_and_reuse_binary() {
        let dir = crate::test_support::ScratchDir::new("martin-concurrent-install");
        let calls = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(6));
        let threads: Vec<_> = (0..6)
            .map(|_| {
                let dir_path = dir.path().to_path_buf();
                let calls = Arc::clone(&calls);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    ensure_martin_binary_in_dir_with(
                        &dir_path,
                        "martin-x86_64-unknown-linux-musl.tar.gz",
                        |install_dir, _| {
                            calls.fetch_add(1, Ordering::SeqCst);
                            std::thread::sleep(std::time::Duration::from_millis(20));
                            stage_and_install_martin_binary(install_dir, "martin", b"installed")
                        },
                    )
                    .unwrap()
                })
            })
            .collect();
        let mut downloaded_count = 0usize;
        for thread in threads {
            let info = thread.join().unwrap();
            if info.downloaded {
                downloaded_count += 1;
            }
            assert_eq!(fs::read(&info.path).unwrap(), b"installed");
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(downloaded_count, 1);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    // Regression for #2677. Martin writes one or more log lines per discovered
    // table before it binds its port, so a large schema overflows the pipe
    // buffer during startup. With the pipes left unread the child blocked on
    // that write and never exited, and the waiter reported a bare timeout. A
    // child that writes well past the buffer and then exits must be seen to
    // exit, with its last line quoted.
    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn martin_waiter_drains_a_log_larger_than_the_pipe_buffer() {
        use std::process::{Command, Stdio};

        // The last line goes to stdout too: stdout and stderr are separate
        // pipes drained by separate threads, so a stderr line written after
        // the stdout flood can land in the buffer before the stdout reader
        // catches up, and the flood then evicts it from the reported tail.
        // Only one stream has a defined order to assert on.
        let mut child = Command::new("sh")
            .arg("-c")
            .arg(
                "i=0; while [ $i -lt 2000 ]; do \
                 echo \"INFO martin: source public.table_$i added, no spatial index\"; \
                 i=$((i+1)); done; echo 'error: last line'; exit 3",
            )
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn a chatty child");
        let output = CapturedOutput::attach(&mut child);
        // Port 9 (discard) is never serving HTTP, so health never succeeds and
        // the only way out before the timeout is the child exiting.
        let error = wait_for_martin_health("http://127.0.0.1:9", &mut child, &output)
            .expect_err("the child exits without becoming healthy");
        let _ = child.kill();
        let _ = child.wait();
        assert!(error.contains("exited before it was ready"), "got: {error}");
        assert!(error.contains("error: last line"), "got: {error}");
    }

    // The stderr half of the test above: a child that reports its failure on
    // stderr (with stdout quiet, so there is no cross-pipe ordering to race)
    // must have that line quoted in the waiter's error.
    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn martin_waiter_quotes_the_stderr_tail() {
        use std::process::{Command, Stdio};

        let mut child = Command::new("sh")
            .arg("-c")
            .arg("echo 'error: bind failed' >&2; exit 3")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn a failing child");
        let output = CapturedOutput::attach(&mut child);
        let error = wait_for_martin_health("http://127.0.0.1:9", &mut child, &output)
            .expect_err("the child exits without becoming healthy");
        let _ = child.kill();
        let _ = child.wait();
        assert!(error.contains("exited before it was ready"), "got: {error}");
        assert!(error.contains("error: bind failed"), "got: {error}");
    }

    // A Martin that died or was killed from outside must not keep blocking new
    // starts with "already running"; a live one still must.
    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn martin_slot_clears_an_exited_process_but_keeps_a_live_one() {
        use std::process::{Command, Stdio};

        let spawn = |script: &str| {
            Command::new("sh")
                .arg("-c")
                .arg(script)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn a child")
        };

        let mut exited = spawn("exit 0");
        exited.wait().expect("wait for the child to exit");
        let mut slot = Some(MartinProcess { child: exited });
        assert!(!martin_slot_is_busy(&mut slot));
        assert!(slot.is_none());

        let mut slot = Some(MartinProcess {
            child: spawn("sleep 30"),
        });
        assert!(martin_slot_is_busy(&mut slot));
        assert!(slot.is_some());
        // Dropping the MartinProcess kills and reaps the sleeper.
        drop(slot);

        let mut empty: Option<MartinProcess> = None;
        assert!(!martin_slot_is_busy(&mut empty));
    }

    #[test]
    fn validates_martin_default_srid() {
        assert_eq!(super::validate_martin_default_srid(None), Ok(None));
        assert_eq!(super::validate_martin_default_srid(Some("  ")), Ok(None));
        assert_eq!(
            super::validate_martin_default_srid(Some("4326")),
            Ok(Some(4326))
        );
        assert!(super::validate_martin_default_srid(Some("0")).is_err());
        assert!(super::validate_martin_default_srid(Some("-1")).is_err());
        assert!(super::validate_martin_default_srid(Some("EPSG:4326")).is_err());
    }
}
