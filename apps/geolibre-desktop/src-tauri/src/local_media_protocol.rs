//! Pooled local tile and COG streaming over Tauri custom URI schemes
//! (`mbtiles://`, `local-pmtiles://`, and `local-cog://`) with HTTP `Range`
//! support.
//!
//! Replacing per-tile SQLite open/close and JSON `Vec<u8>` IPC with bounded
//! LRU connection/file pools and binary HTTP responses eliminates connection
//! churn and base64/JSON serialization overhead on local tile and raster reads.

use rusqlite::limits::Limit;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::collections::HashMap;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};
use tauri_plugin_fs::FsExt;

/// Maximum number of simultaneously open read-only MBTiles SQLite connections.
const MAX_POOLED_MBTILES: usize = 16;
/// Maximum number of simultaneously open read-only PMTiles/COG file handles.
const MAX_POOLED_FILES: usize = 24;
/// Idle TTL after which cached handles are evicted so Windows files do not stay
/// locked indefinitely after a layer is closed.
pub(crate) const DEFAULT_POOL_IDLE_TTL: Duration = Duration::from_secs(60);
/// Maximum response body size for a non-Range `200 OK` request (64 MiB).
const MAX_UNRANGED_MEDIA_BYTES: u64 = 64 * 1024 * 1024;
/// Maximum byte length served by a single HTTP `Range` request (32 MiB).
const MAX_RANGE_CHUNK_BYTES: u64 = 32 * 1024 * 1024;
/// Default TTL for short-lived temporary export tokens served over `local-media://`.
pub(crate) const DEFAULT_TEMP_EXPORT_TTL: Duration = Duration::from_secs(120);
/// Maximum concurrent temporary export files tracked by [`TempExportRegistry`].
const MAX_TEMP_EXPORTS: usize = 32;
/// Expected length (in lowercase ASCII hex chars) of a 32-byte temporary export token.
const TEMP_EXPORT_TOKEN_HEX_LEN: usize = 64;

/// Open a local read-only SQLite archive with untrusted-schema, size, and VDBE
/// limits enabled so hostile views or expressions cannot trigger unbounded
/// allocations or CPU exhaustion.
pub(crate) fn open_hardened_readonly_sqlite(
    path: &Path,
    label: &str,
    max_columns: i32,
    max_length: i32,
) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("Could not open {label}: {error}"))?;
    // Scale SQL length with max_columns so app-generated SELECT lists for wide
    // GeoPackage tables fit within the limit while keeping untrusted view SQL bounded.
    let max_sql_length = max_columns.saturating_mul(256).clamp(64 * 1024, 1_048_576);
    for (limit, value) in [
        (Limit::SQLITE_LIMIT_LENGTH, max_length),
        (Limit::SQLITE_LIMIT_SQL_LENGTH, max_sql_length),
        (Limit::SQLITE_LIMIT_COLUMN, max_columns),
        (Limit::SQLITE_LIMIT_EXPR_DEPTH, 64),
        (Limit::SQLITE_LIMIT_COMPOUND_SELECT, 16),
        (Limit::SQLITE_LIMIT_VDBE_OP, 250_000),
        (Limit::SQLITE_LIMIT_ATTACHED, 0),
        (Limit::SQLITE_LIMIT_TRIGGER_DEPTH, 0),
        (Limit::SQLITE_LIMIT_WORKER_THREADS, 0),
    ] {
        connection
            .set_limit(limit, value)
            .map_err(|error| format!("Could not configure SQLite limits for {label}: {error}"))?;
    }
    connection
        .execute_batch(
            "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-2048; PRAGMA temp_store=FILE;",
        )
        .map_err(|error| format!("Could not harden SQLite connection for {label}: {error}"))?;
    Ok(connection)
}

/// Platform file identity captured from an opened file or stat call so
/// replacing a file at the same path with identical length and mtime still
/// invalidates cached readers. For SQLite pools, WAL sidecar metadata is also
/// folded in so WAL-mode writes invalidate cached metadata and statements.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct FileIdentity {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    wal_len: u64,
    wal_modified: Option<SystemTime>,
}

fn sqlite_wal_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

impl FileIdentity {
    pub(crate) fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                dev: meta.dev(),
                ino: meta.ino(),
                wal_len: 0,
                wal_modified: None,
            }
        }
        #[cfg(not(unix))]
        {
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                wal_len: 0,
                wal_modified: None,
            }
        }
    }

    pub(crate) fn with_wal_metadata(mut self, canonical: &Path) -> Self {
        let wal_path = sqlite_wal_path(canonical);
        if let Ok(wal_meta) = fs::metadata(&wal_path) {
            self.wal_len = wal_meta.len();
            self.wal_modified = wal_meta.modified().ok();
        }
        self
    }

    pub(crate) fn from_sqlite_path(canonical: &Path, label: &str) -> Result<Self, String> {
        let link_meta = fs::symlink_metadata(canonical)
            .map_err(|error| format!("Could not inspect {label}: {error}"))?;
        if link_meta.file_type().is_symlink() || !link_meta.is_file() {
            return Err(format!("{label} path is not a regular file"));
        }
        Ok(Self::from_metadata(&link_meta).with_wal_metadata(canonical))
    }
}

/// Open `canonical` as a regular file and verify that the opened file descriptor
/// still matches the canonicalized, non-symlink pathname that passed the scope
/// check.
pub(crate) fn open_verified_regular_file(canonical: &Path) -> Result<(File, FileIdentity), String> {
    let link_meta = fs::symlink_metadata(canonical)
        .map_err(|error| format!("Could not inspect local media file: {error}"))?;
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Err("Local media path is not a regular file".to_string());
    }
    let expected = FileIdentity::from_metadata(&link_meta);

    let file = File::open(canonical)
        .map_err(|error| format!("Could not open local media file: {error}"))?;
    let opened_meta = file
        .metadata()
        .map_err(|error| format!("Could not inspect opened local media handle: {error}"))?;
    if !opened_meta.is_file() {
        return Err("Opened local media handle is not a regular file".to_string());
    }
    let actual = FileIdentity::from_metadata(&opened_meta);
    #[cfg(unix)]
    if actual.dev != expected.dev || actual.ino != expected.ino {
        return Err("Local media file changed on disk between authorization and open".to_string());
    }
    #[cfg(not(unix))]
    let _ = expected;

    Ok((file, actual))
}

pub(crate) fn open_verified_sqlite_identity(
    canonical: &Path,
) -> Result<(File, FileIdentity), String> {
    let (file, identity) = open_verified_regular_file(canonical)?;
    Ok((file, identity.with_wal_metadata(canonical)))
}

struct HandlePoolEntry<V> {
    handle: Arc<V>,
    last_used: u64,
    last_used_at: Instant,
    identity: FileIdentity,
}

/// Generic bounded LRU + idle-TTL handle pool keyed by canonical filesystem
/// path and validated against [`FileIdentity`]. A lightweight on-demand reaper
/// thread releases idle handles after `idle_ttl` even when no further requests
/// arrive, so Windows file handles do not stay locked after a layer closes.
pub(crate) struct LocalHandlePool<V: Send + Sync + 'static> {
    capacity: usize,
    idle_ttl: Duration,
    reaper_name: &'static str,
    tick: AtomicU64,
    entries: Arc<Mutex<HashMap<PathBuf, HandlePoolEntry<V>>>>,
    reaper_running: Arc<AtomicBool>,
    /// Serializes cache-miss opens so concurrent first reads of the same file
    /// coalesce into a single handle and respect `capacity`.
    open_lock: Mutex<()>,
}

impl<V: Send + Sync + 'static> LocalHandlePool<V> {
    pub(crate) fn new(capacity: usize, idle_ttl: Duration, reaper_name: &'static str) -> Self {
        Self {
            capacity: capacity.max(1),
            idle_ttl,
            reaper_name,
            tick: AtomicU64::new(1),
            entries: Arc::new(Mutex::new(HashMap::new())),
            reaper_running: Arc::new(AtomicBool::new(false)),
            open_lock: Mutex::new(()),
        }
    }

    fn evict_expired(
        entries: &mut HashMap<PathBuf, HandlePoolEntry<V>>,
        now: Instant,
        ttl: Duration,
    ) {
        entries.retain(|_, entry| now.saturating_duration_since(entry.last_used_at) <= ttl);
    }

    fn ensure_reaper_running(&self) {
        if self
            .reaper_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let entries_weak = Arc::downgrade(&self.entries);
        let running_weak = Arc::downgrade(&self.reaper_running);
        let ttl = self.idle_ttl;
        let sleep_step = ttl
            .min(Duration::from_secs(5))
            .max(Duration::from_millis(10));
        let spawned = std::thread::Builder::new()
            .name(self.reaper_name.to_string())
            .spawn(move || loop {
                std::thread::sleep(sleep_step);
                let should_exit = {
                    let Some(entries) = entries_weak.upgrade() else {
                        break;
                    };
                    let mut guard = entries
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    Self::evict_expired(&mut guard, Instant::now(), ttl);
                    let empty = guard.is_empty();
                    if empty {
                        // Clear while still holding `entries` so a concurrent insertion
                        // either lands before this check (keeping us alive) or after
                        // this store (spawning a replacement reaper).
                        if let Some(running) = running_weak.upgrade() {
                            running.store(false, Ordering::SeqCst);
                        }
                    }
                    empty
                };
                if should_exit {
                    break;
                }
            });
        if spawned.is_err() {
            self.reaper_running.store(false, Ordering::SeqCst);
        }
    }

    pub(crate) fn invalidate(&self, canonical: &Path) {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(canonical);
    }

    pub(crate) fn release(&self, path: &Path, label: &str) -> Result<(), String> {
        self.entries
            .lock()
            .map_err(|_| format!("{label} is unavailable"))?
            .remove(path);
        Ok(())
    }

    pub(crate) fn get_or_open<F>(
        &self,
        canonical: &Path,
        current_identity: FileIdentity,
        open: F,
    ) -> Result<Arc<V>, String>
    where
        F: FnOnce() -> Result<(V, FileIdentity), String>,
    {
        let now_tick = self.tick.fetch_add(1, Ordering::Relaxed);
        let now_instant = Instant::now();

        {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Self::evict_expired(&mut guard, now_instant, self.idle_ttl);
            if let Some(entry) = guard.get_mut(canonical) {
                if entry.identity == current_identity {
                    entry.last_used = now_tick;
                    entry.last_used_at = now_instant;
                    return Ok(Arc::clone(&entry.handle));
                }
                guard.remove(canonical);
            }
        }

        // Coalesce concurrent cache misses for the same path.
        let _open_guard = self
            .open_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(entry) = guard.get_mut(canonical) {
                if entry.identity == current_identity {
                    entry.last_used = now_tick;
                    entry.last_used_at = now_instant;
                    return Ok(Arc::clone(&entry.handle));
                }
                guard.remove(canonical);
            }
        }

        let (value, verified_identity) = open()?;
        let handle = Arc::new(value);

        {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Self::evict_expired(&mut guard, Instant::now(), self.idle_ttl);
            while guard.len() >= self.capacity && !guard.contains_key(canonical) {
                if let Some(lru_key) = guard
                    .iter()
                    .min_by_key(|(_, entry)| entry.last_used)
                    .map(|(key, _)| key.clone())
                {
                    guard.remove(&lru_key);
                } else {
                    break;
                }
            }
            guard.insert(
                canonical.to_path_buf(),
                HandlePoolEntry {
                    handle: Arc::clone(&handle),
                    last_used: now_tick,
                    last_used_at: Instant::now(),
                    identity: verified_identity,
                },
            );
        }
        self.ensure_reaper_running();
        Ok(handle)
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    #[cfg(test)]
    pub(crate) fn backdate_all_for_test(&self, age: Duration) {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let backdated = Instant::now() - age;
        for entry in guard.values_mut() {
            entry.last_used_at = backdated;
        }
    }
}

struct CachedMbtilesMetadata {
    metadata: crate::mbtiles::MbtilesMetadata,
    has_explicit_name: bool,
}

/// A pooled read-only MBTiles SQLite connection with cached static metadata
/// (`scheme` and lazily populated [`crate::mbtiles::MbtilesMetadata`]).
pub(crate) struct PooledMbtiles {
    /// Kept open for the lifetime of the pooled entry so closing the
    /// verification descriptor on Linux cannot release POSIX record locks held
    /// by another SQLite reader on the same inode.
    _verified_file: File,
    pub(crate) connection: Mutex<Connection>,
    /// Cached tile addressing scheme: `true` for `xyz`, `false` for default `tms`.
    ///
    /// Read once per opened [`FileIdentity`] (which folds in `-wal` size/mtime)
    /// instead of starting a per-tile read transaction. If an external writer
    /// flips `scheme` between the pre-read stat check and the tile query, that
    /// in-flight tile may observe the prior scheme and the next request picks up
    /// the updated scheme once the file or `-wal` identity changes.
    is_xyz: bool,
    /// Lazily cached static metadata, invalidated automatically when the
    /// archive's [`FileIdentity`] changes.
    cached_metadata: Mutex<Option<CachedMbtilesMetadata>>,
}

impl PooledMbtiles {
    pub(crate) fn metadata(&self, path: &str) -> Result<crate::mbtiles::MbtilesMetadata, String> {
        {
            let guard = self
                .cached_metadata
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                let mut meta = cached.metadata.clone();
                if !cached.has_explicit_name {
                    meta.name = crate::mbtiles::fallback_mbtiles_name(path);
                }
                return Ok(meta);
            }
        }
        let (meta, has_explicit_name) = {
            let connection = self
                .connection
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            crate::mbtiles::read_mbtiles_metadata_from_connection(path, &connection)?
        };
        {
            let mut guard = self
                .cached_metadata
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(CachedMbtilesMetadata {
                metadata: meta.clone(),
                has_explicit_name,
            });
        }
        Ok(meta)
    }
}

/// Bounded LRU + idle-TTL pool of open read-only MBTiles SQLite connections
/// keyed by canonical filesystem path.
pub(crate) struct MbtilesConnectionPool {
    pool: LocalHandlePool<PooledMbtiles>,
}

impl Default for MbtilesConnectionPool {
    fn default() -> Self {
        Self::with_capacity(MAX_POOLED_MBTILES)
    }
}

impl MbtilesConnectionPool {
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self::with_capacity_and_ttl(capacity, DEFAULT_POOL_IDLE_TTL)
    }

    pub(crate) fn with_capacity_and_ttl(capacity: usize, idle_ttl: Duration) -> Self {
        Self {
            pool: LocalHandlePool::new(capacity, idle_ttl, "geolibre-mbtiles-reaper"),
        }
    }

    pub(crate) fn get_or_open(&self, path: &str) -> Result<Arc<PooledMbtiles>, String> {
        let canonical = canonicalize_allowed_mbtiles(path)?;
        self.get_or_open_canonical(&canonical)
    }

    pub(crate) fn get_or_open_canonical(
        &self,
        canonical: &Path,
    ) -> Result<Arc<PooledMbtiles>, String> {
        let identity = FileIdentity::from_sqlite_path(canonical, "MBTiles file")?;
        self.pool.get_or_open(canonical, identity, || {
            // Best-effort pre-open regular-file verification and identity snapshot:
            // `rusqlite` opens by path rather than an existing file descriptor, and
            // `canonical` is already confined to user-authorized scope.
            let (verified_file, verified_identity) = open_verified_sqlite_identity(canonical)?;
            let connection = open_hardened_readonly_sqlite(
                canonical,
                "MBTiles file",
                64,
                MAX_UNRANGED_MEDIA_BYTES as i32,
            )?;
            let is_xyz = crate::mbtiles::read_metadata_value(&connection, "scheme")?
                .is_some_and(|value| value.eq_ignore_ascii_case("xyz"));
            Ok((
                PooledMbtiles {
                    _verified_file: verified_file,
                    connection: Mutex::new(connection),
                    is_xyz,
                    cached_metadata: Mutex::new(None),
                },
                verified_identity,
            ))
        })
    }

    pub(crate) fn read_tile(&self, path: &str, z: u32, x: u32, y: u32) -> Result<Vec<u8>, String> {
        if z > crate::mbtiles::MAX_MBTILES_ZOOM {
            return Err("Tile zoom level is too large".to_string());
        }
        let canonical = canonicalize_allowed_mbtiles(path)?;
        self.read_tile_canonical(&canonical, z, x, y)
    }

    pub(crate) fn read_tile_canonical(
        &self,
        canonical: &Path,
        z: u32,
        x: u32,
        y: u32,
    ) -> Result<Vec<u8>, String> {
        if z > crate::mbtiles::MAX_MBTILES_ZOOM {
            return Err("Tile zoom level is too large".to_string());
        }
        let pooled = self.get_or_open_canonical(canonical)?;

        let tile_row = if pooled.is_xyz {
            i64::from(y)
        } else {
            let row_count = 1_i64
                .checked_shl(z)
                .ok_or_else(|| "Tile zoom level is too large".to_string())?;
            row_count - 1 - i64::from(y)
        };
        if tile_row < 0 {
            return Ok(Vec::new());
        }

        let tile_data = {
            let connection = pooled
                .connection
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut stmt = connection
                .prepare_cached(
                    "SELECT tile_data FROM tiles WHERE zoom_level = ?1 AND tile_column = ?2 AND tile_row = ?3",
                )
                .map_err(|error| format!("Could not prepare MBTiles tile query: {error}"))?;
            stmt.query_row(params![i64::from(z), i64::from(x), tile_row], |row| {
                row.get::<_, Vec<u8>>(0)
            })
            .optional()
            .map_err(|error| format!("Could not read MBTiles tile: {error}"))?
        };

        Ok(tile_data
            .map(crate::mbtiles::decompress_tile_data)
            .transpose()?
            .unwrap_or_default())
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.pool.len()
    }
}

struct PooledFileHandle {
    file: Arc<File>,
    identity: FileIdentity,
}

/// Bounded LRU + idle-TTL pool of open read-only local files for lock-free
/// positional byte-range streaming (`local-pmtiles://` and `local-cog://`).
pub(crate) struct LocalFilePool {
    pool: LocalHandlePool<PooledFileHandle>,
}

impl Default for LocalFilePool {
    fn default() -> Self {
        Self::with_capacity(MAX_POOLED_FILES)
    }
}

/// Parsed inclusive byte range `[start, end]` within a file of `total_len` bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ByteRange {
    pub(crate) start: u64,
    pub(crate) end: u64,
}

/// Result of serving a full or partial byte-range read from [`LocalFilePool`].
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RangeReadResponse {
    pub(crate) status: StatusCode,
    pub(crate) bytes: Vec<u8>,
    pub(crate) content_range: Option<String>,
    pub(crate) total_len: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RangeParseResult {
    None,
    Satisfiable(ByteRange),
    Unsatisfiable,
}

/// Parse an RFC 9110 single byte-range header (`bytes=start-end`, `bytes=start-`,
/// or `bytes=-suffix`) against a resource of `total_len` bytes.
///
/// Per RFC 9110 section 14.1.2, range unit names are case-insensitive and
/// unknown units are ignored (treated as `RangeParseResult::None` so the server
/// falls back to a full `200 OK` response).
pub(crate) fn parse_http_byte_range(
    header_value: Option<&str>,
    total_len: u64,
) -> RangeParseResult {
    let Some(raw) = header_value
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return RangeParseResult::None;
    };
    let Some((unit, spec)) = raw.split_once('=') else {
        return RangeParseResult::None;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return RangeParseResult::None;
    }
    let spec = spec.trim();
    // Per RFC 9110 section 14.2, unsupported multi-range or syntactically
    // invalid Range headers are ignored (treated as an unranged request) rather
    // than rejected with 416.
    if spec.contains(',') {
        return RangeParseResult::None;
    }
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return RangeParseResult::None;
    };
    let start_str = start_str.trim();
    let end_str = end_str.trim();

    if start_str.is_empty() {
        // Suffix byte range: `bytes=-N` means the last N bytes.
        let Ok(suffix) = end_str.parse::<u64>() else {
            return RangeParseResult::None;
        };
        if suffix == 0 || total_len == 0 {
            return RangeParseResult::Unsatisfiable;
        }
        let start = total_len.saturating_sub(suffix);
        return RangeParseResult::Satisfiable(ByteRange {
            start,
            end: total_len - 1,
        });
    }

    let Ok(start) = start_str.parse::<u64>() else {
        return RangeParseResult::None;
    };
    if total_len == 0 || start >= total_len {
        return RangeParseResult::Unsatisfiable;
    }
    let end = if end_str.is_empty() {
        total_len - 1
    } else {
        let Ok(parsed_end) = end_str.parse::<u64>() else {
            return RangeParseResult::None;
        };
        if parsed_end < start {
            return RangeParseResult::None;
        }
        parsed_end.min(total_len - 1)
    };
    RangeParseResult::Satisfiable(ByteRange { start, end })
}

impl LocalFilePool {
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self::with_capacity_and_ttl(capacity, DEFAULT_POOL_IDLE_TTL)
    }

    pub(crate) fn with_capacity_and_ttl(capacity: usize, idle_ttl: Duration) -> Self {
        Self {
            pool: LocalHandlePool::new(capacity, idle_ttl, "geolibre-local-file-reaper"),
        }
    }

    fn invalidate(&self, canonical: &Path) {
        self.pool.invalidate(canonical);
    }

    fn get_or_open(&self, canonical: &Path) -> Result<Arc<PooledFileHandle>, String> {
        let link_meta = fs::symlink_metadata(canonical)
            .map_err(|error| format!("Could not inspect local media file: {error}"))?;
        if link_meta.file_type().is_symlink() || !link_meta.is_file() {
            return Err("Local media path is not a regular file".to_string());
        }
        let current_identity = FileIdentity::from_metadata(&link_meta);
        self.pool.get_or_open(canonical, current_identity, || {
            let (file, identity) = open_verified_regular_file(canonical)?;
            Ok((
                PooledFileHandle {
                    file: Arc::new(file),
                    identity,
                },
                identity,
            ))
        })
    }

    pub(crate) fn head_len(&self, canonical: &Path) -> Result<u64, String> {
        let handle = self.get_or_open(canonical)?;
        Ok(handle.identity.len)
    }

    pub(crate) fn read_range(
        &self,
        canonical: &Path,
        range_header: Option<&str>,
    ) -> Result<RangeReadResponse, String> {
        for attempt in 0..2 {
            let handle = self.get_or_open(canonical)?;
            let total_len = handle.identity.len;

            match parse_http_byte_range(range_header, total_len) {
                RangeParseResult::Unsatisfiable => {
                    return Ok(RangeReadResponse {
                        status: StatusCode::RANGE_NOT_SATISFIABLE,
                        bytes: Vec::new(),
                        content_range: Some(format!("bytes */{total_len}")),
                        total_len,
                    });
                }
                RangeParseResult::Satisfiable(range) => {
                    let requested_len = range.end - range.start + 1;
                    let clamped_len = requested_len.min(MAX_RANGE_CHUNK_BYTES);
                    let bytes = read_file_slice(&handle.file, range.start, clamped_len)?;
                    // Re-verify the opened handle's identity (length/mtime/inode)
                    // after reading so an in-place modification or growth cannot
                    // emit a 206 whose Content-Range disagrees with the bytes.
                    let post_identity_matches = handle
                        .file
                        .metadata()
                        .ok()
                        .map(|meta| FileIdentity::from_metadata(&meta) == handle.identity)
                        .unwrap_or(false);
                    if (bytes.len() as u64) < clamped_len || !post_identity_matches {
                        self.invalidate(canonical);
                        if attempt == 0 {
                            continue;
                        }
                        if bytes.is_empty() {
                            if let Ok(refreshed) = self.get_or_open(canonical) {
                                // Reparse the original Range header against the
                                // refreshed file length so suffix ranges (e.g.
                                // `bytes=-4`) are checked accurately instead of
                                // comparing against the previous attempt's offset.
                                if matches!(
                                    parse_http_byte_range(range_header, refreshed.identity.len),
                                    RangeParseResult::Unsatisfiable
                                ) {
                                    return Ok(RangeReadResponse {
                                        status: StatusCode::RANGE_NOT_SATISFIABLE,
                                        bytes: Vec::new(),
                                        content_range: Some(format!(
                                            "bytes */{}",
                                            refreshed.identity.len
                                        )),
                                        total_len: refreshed.identity.len,
                                    });
                                }
                            }
                        }
                        return Err(
                            "Local media file changed concurrently during byte-range read"
                                .to_string(),
                        );
                    }
                    let final_end = range.start + (bytes.len() as u64) - 1;
                    return Ok(RangeReadResponse {
                        status: StatusCode::PARTIAL_CONTENT,
                        bytes,
                        content_range: Some(format!(
                            "bytes {}-{}/{total_len}",
                            range.start, final_end
                        )),
                        total_len,
                    });
                }
                RangeParseResult::None => {
                    if total_len > MAX_UNRANGED_MEDIA_BYTES {
                        return Ok(RangeReadResponse {
                            status: StatusCode::PAYLOAD_TOO_LARGE,
                            bytes: Vec::new(),
                            content_range: None,
                            total_len,
                        });
                    }
                    let bytes = read_file_slice(&handle.file, 0, total_len)?;
                    return Ok(RangeReadResponse {
                        status: StatusCode::OK,
                        bytes,
                        content_range: None,
                        total_len,
                    });
                }
            }
        }
        Err("Local media file changed concurrently while reading".to_string())
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.pool.len()
    }
}

fn read_at_once(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_at(buf, offset)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        file.seek_read(buf, offset)
    }
}

/// Loop positional reads until `len` bytes have been read or EOF is reached,
/// retrying `EINTR` and advancing the offset after partial reads.
fn read_slice_with<F>(start: u64, len: u64, mut read_once: F) -> Result<Vec<u8>, String>
where
    F: FnMut(&mut [u8], u64) -> std::io::Result<usize>,
{
    let target = usize::try_from(len)
        .map_err(|_| "Requested local media slice exceeds addressable memory".to_string())?;
    if target == 0 {
        return Ok(Vec::new());
    }
    // Grow in bounded 1 MiB steps so a concurrently truncated file cannot
    // trigger a large upfront allocation before EOF is observed.
    const STEP_BYTES: usize = 1024 * 1024;
    let mut out = if target <= STEP_BYTES {
        vec![0u8; target]
    } else {
        Vec::with_capacity(STEP_BYTES)
    };
    let mut offset = start;
    let mut remaining = target;
    let mut old_len = 0usize;
    while remaining > 0 {
        let step = remaining.min(STEP_BYTES);
        if out.len() < old_len + step {
            out.resize(old_len + step, 0);
        }
        let mut filled = 0;
        let mut hit_eof = false;
        while filled < step {
            match read_once(&mut out[old_len + filled..old_len + step], offset) {
                Ok(0) => {
                    hit_eof = true;
                    break;
                }
                Ok(n) => {
                    filled += n;
                    offset = offset.checked_add(n as u64).ok_or_else(|| {
                        "File offset overflow while reading local media".to_string()
                    })?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    return Err(format!("Could not read local media slice: {error}"));
                }
            }
        }
        old_len += filled;
        out.truncate(old_len);
        remaining -= filled;
        if hit_eof {
            break;
        }
    }
    Ok(out)
}

fn read_file_slice(file: &File, start: u64, len: u64) -> Result<Vec<u8>, String> {
    read_slice_with(start, len, |buf, offset| read_at_once(file, buf, offset))
}

/// RAII guard owning a private temporary export directory; removes the directory
/// and its exported file when the last [`TempExportEntry`] reference drops.
pub(crate) struct TempExportDirGuard(PathBuf);

impl TempExportDirGuard {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self(dir)
    }
}

impl Drop for TempExportDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct TempExportEntry {
    file: Arc<File>,
    total_len: u64,
    content_type: &'static str,
    _dir_guard: TempExportDirGuard,
    /// Idle deadline extended on active HEAD/Range reads up to `max_expires_at`.
    expires_at: Mutex<Instant>,
    max_expires_at: Instant,
    single_use: bool,
}

impl TempExportEntry {
    fn is_expired(&self, now: Instant) -> bool {
        let deadline = *self
            .expires_at
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        now >= deadline
    }

    fn extend_idle_deadline(&self, now: Instant, ttl: Duration) {
        let mut deadline = self
            .expires_at
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let renewed = now.checked_add(ttl).unwrap_or(self.max_expires_at);
        *deadline = renewed.min(self.max_expires_at);
    }
}

/// Metadata returned when a private temporary export file is registered for
/// streaming over `local-media://`.
#[cfg_attr(not(feature = "native-duckdb"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RegisteredTempExport {
    pub(crate) token: String,
    pub(crate) byte_length: u64,
    pub(crate) content_type: &'static str,
    pub(crate) expires_in_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TempExportError {
    InvalidToken,
    NotFound,
    Io(String),
}

pub(crate) fn is_valid_temp_export_token(token: &str) -> bool {
    token.len() == TEMP_EXPORT_TOKEN_HEX_LEN
        && token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[cfg_attr(not(feature = "native-duckdb"), allow(dead_code))]
fn generate_temp_export_token() -> Result<String, String> {
    use ring::rand::{SecureRandom, SystemRandom};
    use std::fmt::Write as _;

    let rng = SystemRandom::new();
    let mut raw = [0u8; TEMP_EXPORT_TOKEN_HEX_LEN / 2];
    rng.fill(&mut raw)
        .map_err(|_| "Could not generate random temporary export token".to_string())?;
    let mut hex = String::with_capacity(TEMP_EXPORT_TOKEN_HEX_LEN);
    for b in raw {
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Bounded, short-lived registry of private temporary export files streamed
/// over `local-media://localhost/export/<token>` with HTTP `Range` support and
/// automatic TTL reaper cleanup.
pub(crate) struct TempExportRegistry {
    capacity: usize,
    ttl: Duration,
    entries: Arc<Mutex<HashMap<String, Arc<TempExportEntry>>>>,
    reaper_running: Arc<AtomicBool>,
    /// Serializes reaper startup so concurrent registrations wait for thread
    /// creation to succeed (or retry if it fails) rather than returning early.
    #[cfg_attr(not(feature = "native-duckdb"), allow(dead_code))]
    reaper_start_lock: Mutex<()>,
}

impl Default for TempExportRegistry {
    fn default() -> Self {
        Self::with_capacity_and_ttl(MAX_TEMP_EXPORTS, DEFAULT_TEMP_EXPORT_TTL)
    }
}

impl TempExportRegistry {
    pub(crate) fn with_capacity_and_ttl(capacity: usize, ttl: Duration) -> Self {
        Self {
            capacity: capacity.max(1),
            ttl,
            entries: Arc::new(Mutex::new(HashMap::new())),
            reaper_running: Arc::new(AtomicBool::new(false)),
            reaper_start_lock: Mutex::new(()),
        }
    }

    fn drain_expired(
        entries: &mut HashMap<String, Arc<TempExportEntry>>,
        now: Instant,
    ) -> Vec<Arc<TempExportEntry>> {
        let expired_keys: Vec<String> = entries
            .iter()
            .filter(|(_, v)| v.is_expired(now))
            .map(|(k, _)| k.clone())
            .collect();
        expired_keys
            .into_iter()
            .filter_map(|k| entries.remove(&k))
            .collect()
    }

    #[cfg_attr(not(feature = "native-duckdb"), allow(dead_code))]
    fn ensure_reaper_running(&self) -> Result<(), String> {
        let _start_guard = self
            .reaper_start_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.reaper_running.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.reaper_running.store(true, Ordering::SeqCst);
        let entries_weak = Arc::downgrade(&self.entries);
        let running_weak = Arc::downgrade(&self.reaper_running);
        let sleep_step = self
            .ttl
            .min(Duration::from_secs(5))
            .max(Duration::from_millis(10));
        let spawned = std::thread::Builder::new()
            .name("geolibre-temp-export-reaper".to_string())
            .spawn(move || loop {
                std::thread::sleep(sleep_step);
                let (expired, should_exit) = {
                    let Some(entries) = entries_weak.upgrade() else {
                        break;
                    };
                    let mut guard = entries
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let expired = Self::drain_expired(&mut guard, Instant::now());
                    let empty = guard.is_empty();
                    if empty {
                        if let Some(running) = running_weak.upgrade() {
                            running.store(false, Ordering::SeqCst);
                        }
                    }
                    (expired, empty)
                };
                // Drop expired entries (and delete their temp dirs) outside the lock.
                drop(expired);
                if should_exit {
                    break;
                }
            });
        if let Err(error) = spawned {
            self.reaper_running.store(false, Ordering::SeqCst);
            return Err(format!(
                "Could not start temporary export expiry worker: {error}"
            ));
        }
        Ok(())
    }

    /// Register a private temporary export file and take ownership of its
    /// parent `temp_dir` for automatic cleanup on release, consumption, or TTL expiry.
    #[cfg_attr(not(feature = "native-duckdb"), allow(dead_code))]
    pub(crate) fn register_temp_export(
        &self,
        temp_dir: PathBuf,
        file_path: &Path,
        content_type: &'static str,
        single_use: bool,
    ) -> Result<RegisteredTempExport, String> {
        let dir_guard = TempExportDirGuard::new(temp_dir);
        let (file, identity) = open_verified_regular_file(file_path)?;
        let token = generate_temp_export_token()?;
        let now = Instant::now();
        let max_lifetime = self.ttl.saturating_mul(10);
        let entry = Arc::new(TempExportEntry {
            file: Arc::new(file),
            total_len: identity.len,
            content_type,
            _dir_guard: dir_guard,
            expires_at: Mutex::new(now + self.ttl),
            max_expires_at: now + max_lifetime,
            single_use,
        });

        let (inserted, evicted) = {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let evicted = Self::drain_expired(&mut guard, now);
            if guard.len() >= self.capacity {
                (false, evicted)
            } else {
                guard.insert(token.clone(), entry);
                (true, evicted)
            }
        };
        drop(evicted);
        if !inserted {
            return Err(
                "Too many active temporary local-media exports; wait for an in-progress export to finish"
                    .to_string(),
            );
        }
        if let Err(error) = self.ensure_reaper_running() {
            // Roll back registration so the private temp directory is removed immediately.
            let removed = {
                let mut guard = self
                    .entries
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.remove(&token)
            };
            drop(removed);
            return Err(error);
        }

        Ok(RegisteredTempExport {
            token,
            byte_length: identity.len,
            content_type,
            expires_in_ms: self.ttl.as_millis().min(u64::MAX as u128) as u64,
        })
    }

    pub(crate) fn head(&self, token: &str) -> Result<(u64, &'static str), TempExportError> {
        if !is_valid_temp_export_token(token) {
            return Err(TempExportError::InvalidToken);
        }
        let now = Instant::now();
        let (result, expired) = {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let expired = Self::drain_expired(&mut guard, now);
            let result = guard
                .get(token)
                .map(|entry| {
                    entry.extend_idle_deadline(now, self.ttl);
                    (entry.total_len, entry.content_type)
                })
                .ok_or(TempExportError::NotFound);
            (result, expired)
        };
        drop(expired);
        result
    }

    pub(crate) fn read_range(
        &self,
        token: &str,
        range_header: Option<&str>,
    ) -> Result<(RangeReadResponse, &'static str), TempExportError> {
        if !is_valid_temp_export_token(token) {
            return Err(TempExportError::InvalidToken);
        }

        let now = Instant::now();
        let (entry, parsed_range, expired) = {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let expired = Self::drain_expired(&mut guard, now);
            let Some(existing) = guard.get(token) else {
                drop(guard);
                drop(expired);
                return Err(TempExportError::NotFound);
            };
            let parsed = parse_http_byte_range(range_header, existing.total_len);
            let consume_now = existing.single_use
                && matches!(parsed, RangeParseResult::None)
                && existing.total_len <= MAX_UNRANGED_MEDIA_BYTES;
            let entry = if consume_now {
                guard
                    .remove(token)
                    .expect("token verified present under lock")
            } else {
                existing.extend_idle_deadline(now, self.ttl);
                Arc::clone(existing)
            };
            (entry, parsed, expired)
        };
        drop(expired);

        let total_len = entry.total_len;
        let content_type = entry.content_type;
        match parsed_range {
            RangeParseResult::Unsatisfiable => Ok((
                RangeReadResponse {
                    status: StatusCode::RANGE_NOT_SATISFIABLE,
                    bytes: Vec::new(),
                    content_range: Some(format!("bytes */{total_len}")),
                    total_len,
                },
                content_type,
            )),
            RangeParseResult::Satisfiable(range) => {
                let requested_len = range.end - range.start + 1;
                let clamped_len = requested_len.min(MAX_RANGE_CHUNK_BYTES);
                let bytes = read_file_slice(&entry.file, range.start, clamped_len)
                    .map_err(TempExportError::Io)?;
                if (bytes.len() as u64) < clamped_len {
                    return Err(TempExportError::Io(
                        "Temporary export file ended unexpectedly during byte-range read"
                            .to_string(),
                    ));
                }
                let final_end = range.start + (bytes.len() as u64) - 1;
                Ok((
                    RangeReadResponse {
                        status: StatusCode::PARTIAL_CONTENT,
                        bytes,
                        content_range: Some(format!(
                            "bytes {}-{}/{total_len}",
                            range.start, final_end
                        )),
                        total_len,
                    },
                    content_type,
                ))
            }
            RangeParseResult::None => {
                if total_len > MAX_UNRANGED_MEDIA_BYTES {
                    return Ok((
                        RangeReadResponse {
                            status: StatusCode::PAYLOAD_TOO_LARGE,
                            bytes: Vec::new(),
                            content_range: None,
                            total_len,
                        },
                        content_type,
                    ));
                }
                let bytes =
                    read_file_slice(&entry.file, 0, total_len).map_err(TempExportError::Io)?;
                if (bytes.len() as u64) < total_len {
                    return Err(TempExportError::Io(
                        "Temporary export file ended unexpectedly during read".to_string(),
                    ));
                }
                Ok((
                    RangeReadResponse {
                        status: StatusCode::OK,
                        bytes,
                        content_range: None,
                        total_len,
                    },
                    content_type,
                ))
            }
        }
    }

    pub(crate) fn release(&self, token: &str) -> bool {
        if !is_valid_temp_export_token(token) {
            return false;
        }
        let (removed, expired) = {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let expired = Self::drain_expired(&mut guard, Instant::now());
            let removed = guard.remove(token);
            (removed, expired)
        };
        let existed = removed.is_some();
        drop(removed);
        drop(expired);
        existed
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

/// Managed Tauri state holding pooled local media readers and short-lived
/// temporary export handles.
#[derive(Default)]
pub(crate) struct LocalMediaPools {
    pub(crate) mbtiles: MbtilesConnectionPool,
    pub(crate) files: LocalFilePool,
    pub(crate) temp_exports: TempExportRegistry,
}

impl LocalMediaPools {
    /// Release cached readers before explicitly deleting an owned archive.
    /// In-flight readers retain their handles until their current read ends.
    pub(crate) fn release_path(&self, path: &Path) -> Result<(), String> {
        self.files.pool.release(path, "Local file pool")?;
        self.mbtiles.pool.release(path, "MBTiles pool")?;
        crate::local_vector_tiles::release_gpkg_path(path)?;
        Ok(())
    }
}

fn canonicalize_allowed_mbtiles(path: &str) -> Result<PathBuf, String> {
    if !crate::local_files::is_safe_absolute_path(path)
        || !path.to_ascii_lowercase().ends_with(".mbtiles")
    {
        return Err(format!(
            "Refusing to open \"{path}\": not an absolute local MBTiles file path"
        ));
    }
    let canonical = fs::canonicalize(path)
        .map_err(|_| "The selected MBTiles file does not exist".to_string())?;
    let resolved = canonical.to_string_lossy();
    if crate::local_files::is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to open \"{path}\": resolves to a network path"
        ));
    }
    if !resolved.to_ascii_lowercase().ends_with(".mbtiles") || !canonical.is_file() {
        return Err(format!(
            "Refusing to open \"{path}\": resolves to a non-MBTiles file"
        ));
    }
    Ok(canonical)
}

/// Resolve a selected MBTiles source under existing native file permissions.
pub(crate) fn authorized_mbtiles_source(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    canonicalize_scoped_media_path(app, path, &[".mbtiles"])
}

fn is_ept_hierarchy_json(path: &str) -> bool {
    let p = Path::new(path);
    let Some(file_name) = p.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(stem) = file_name.strip_suffix(".json") else {
        return false;
    };
    let parts: Vec<&str> = stem.split('-').collect();
    if parts.len() != 4
        || !parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    let Some(parent) = p.parent() else {
        return false;
    };
    parent
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|dir| dir.eq_ignore_ascii_case("ept-hierarchy"))
}

fn matches_allowed_media_path(path: &str, allowed_extensions: &[&str]) -> bool {
    let lower = path.to_ascii_lowercase();
    let basename = Path::new(&lower)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    allowed_extensions.iter().any(|entry| {
        if *entry == "ept.json" && is_ept_hierarchy_json(&lower) {
            return true;
        }
        if entry.starts_with('.') {
            lower.ends_with(entry)
        } else {
            basename == *entry
        }
    })
}

pub(crate) fn canonicalize_scoped_media_path(
    app: &AppHandle,
    path: &str,
    allowed_extensions: &[&str],
) -> Result<PathBuf, String> {
    if !crate::local_files::is_safe_absolute_path(path) {
        return Err(format!("Refusing to stream \"{path}\": unsafe path"));
    }
    if !matches_allowed_media_path(path, allowed_extensions) {
        return Err(format!(
            "Refusing to stream \"{path}\": unsupported file extension"
        ));
    }
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("Could not resolve local media file: {error}"))?;
    let resolved = canonical.to_string_lossy().to_ascii_lowercase();
    if crate::local_files::is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to stream \"{path}\": resolves to a network path"
        ));
    }
    if !matches_allowed_media_path(&resolved, allowed_extensions) || !canonical.is_file() {
        return Err(format!(
            "Refusing to stream \"{path}\": resolves to a disallowed file"
        ));
    }
    // Check ONLY the resolved canonical path so a symlink inside an authorized
    // directory cannot escape scope to an unauthorized target.
    let in_fs_scope = app.fs_scope().is_allowed(&canonical);
    let in_asset_scope = app.asset_protocol_scope().is_allowed(&canonical);
    if !in_fs_scope && !in_asset_scope {
        return Err(format!(
            "Refusing to stream \"{path}\": file has not been authorized by user selection"
        ));
    }
    Ok(canonical)
}

/// Check whether `origin` belongs to GeoLibre's bundled desktop/mobile webview
/// (or local Vite dev server in debug builds). Remote documents loaded in OAuth
/// popups or iframes are always rejected.
pub(crate) fn is_bundled_app_origin(origin: &str) -> bool {
    let trimmed = origin.trim().trim_end_matches('/');
    if matches!(
        trimmed,
        "tauri://localhost" | "https://tauri.localhost" | "http://tauri.localhost"
    ) {
        return true;
    }
    #[cfg(debug_assertions)]
    {
        if let Ok(parsed) = tauri::Url::parse(trimmed) {
            if parsed.scheme() == "http"
                && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1"))
                && parsed.port() == Some(5173)
            {
                return true;
            }
        }
    }
    false
}

/// Validate the requesting document origin from `Origin` or `Referer` headers.
/// Returns `Ok(Some(origin))` when a validated `Origin` header should be echoed
/// in `Access-Control-Allow-Origin` (including literal `"null"` when confirmed
/// by a bundled `Referer`), `Ok(None)` when no `Origin` (or an empty `Origin`)
/// was sent, or `Err` when a non-bundled remote origin attempted access.
pub(crate) fn validated_request_origin(
    request: &Request<Vec<u8>>,
) -> Result<Option<String>, String> {
    let mut null_origin = false;
    let mut empty_origin = false;
    if let Some(origin_val) = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = origin_val.trim();
        if is_bundled_app_origin(trimmed) {
            return Ok(Some(trimmed.to_string()));
        }
        // Custom-scheme webviews (e.g. WKWebView on macOS/iOS for `tauri://`)
        // may send `Origin: null` or an empty `Origin` header for same-app
        // fetches; fall through and require a bundled `Referer` to confirm.
        if trimmed.eq_ignore_ascii_case("null") {
            null_origin = true;
        } else if trimmed.is_empty() {
            empty_origin = true;
        } else {
            return Err(format!(
                "Refusing local media request from non-bundled origin \"{origin_val}\""
            ));
        }
    }
    if let Some(referer_val) = request
        .headers()
        .get(header::REFERER)
        .and_then(|v| v.to_str().ok())
    {
        let referer_origin = tauri::Url::parse(referer_val).ok().and_then(|u| {
            let serialized = u.origin().ascii_serialization();
            if serialized != "null" {
                return Some(serialized);
            }
            // Custom schemes such as `tauri://localhost/index.html` have an
            // opaque WHATWG origin ("null"); derive `scheme://host[:port]` so
            // bundled webview requests without an `Origin` header still pass.
            let host = u.host_str()?;
            match u.port() {
                Some(port) => Some(format!("{}://{host}:{port}", u.scheme())),
                None => Some(format!("{}://{host}", u.scheme())),
            }
        });
        if let Some(origin) = referer_origin {
            if is_bundled_app_origin(&origin) {
                // Under the Fetch Standard CORS check, a request carrying
                // `Origin: null` requires `Access-Control-Allow-Origin: null`.
                return Ok(if null_origin {
                    Some("null".to_string())
                } else {
                    None
                });
            }
        }
        return Err("Refusing local media request from non-bundled referer".to_string());
    }
    if null_origin || empty_origin {
        return Err(
            "Refusing local media request with opaque Origin and no bundled Referer".to_string(),
        );
    }
    Ok(None)
}

pub(crate) fn query_param_path(url: &tauri::Url) -> Option<String> {
    url.query_pairs()
        .find(|(key, _)| key == "path")
        .map(|(_, value)| value.into_owned())
}

pub(crate) fn parse_mbtiles_uri(uri: &str) -> Result<(String, u32, u32, u32), String> {
    let url = tauri::Url::parse(uri).map_err(|error| format!("Invalid mbtiles URI: {error}"))?;
    let path = query_param_path(&url).ok_or_else(|| "Missing path query parameter".to_string())?;
    let segments: Vec<&str> = url
        .path_segments()
        .map(|segments| segments.filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    // Accept both platform-neutral `http://mbtiles.localhost/tile/{z}/{x}/{y}`
    // / `mbtiles://localhost/tile/{z}/{x}/{y}` and legacy `mbtiles://tile/{z}/{x}/{y}`.
    let coords: &[&str] = match segments.as_slice() {
        ["tile", z, x, y] => &[z, x, y],
        [z, x, y] if url.host_str() == Some("tile") => &[z, x, y],
        _ => return Err("Expected mbtiles tile URL with /tile/{z}/{x}/{y}?path=...".to_string()),
    };
    let z = coords[0]
        .parse::<u32>()
        .map_err(|_| "Invalid z coordinate".to_string())?;
    let x = coords[1]
        .parse::<u32>()
        .map_err(|_| "Invalid x coordinate".to_string())?;
    let y = coords[2]
        .parse::<u32>()
        .map_err(|_| "Invalid y coordinate".to_string())?;
    Ok((path, z, x, y))
}

fn sniff_tile_content_type(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "application/octet-stream"
    }
}

pub(crate) fn apply_cors_headers(
    mut builder: tauri::http::response::Builder,
    allowed_origin: Option<&str>,
) -> tauri::http::response::Builder {
    if let Some(origin) = allowed_origin {
        builder = builder
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin)
            .header(header::VARY, "Origin");
    }
    builder
}

pub(crate) fn error_response(
    status: StatusCode,
    message: &str,
    allowed_origin: Option<&str>,
) -> Response<Vec<u8>> {
    apply_cors_headers(
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8"),
        allowed_origin,
    )
    .body(message.as_bytes().to_vec())
    .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub(crate) fn cors_preflight_response(allowed_origin: Option<&str>) -> Response<Vec<u8>> {
    apply_cors_headers(
        Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, Content-Type")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Accept-Ranges, Content-Range, Content-Length",
            ),
        allowed_origin,
    )
    .body(Vec::new())
    .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Handle a `mbtiles://` custom protocol request asynchronously on the blocking pool.
pub(crate) fn handle_mbtiles_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let allowed_origin = match validated_request_origin(&request) {
        Ok(origin) => origin,
        Err(error) => {
            responder.respond(error_response(StatusCode::FORBIDDEN, &error, None));
            return;
        }
    };
    if request.method() == tauri::http::Method::OPTIONS {
        responder.respond(cors_preflight_response(allowed_origin.as_deref()));
        return;
    }
    let uri = request.uri().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let origin_ref = allowed_origin.as_deref();
        let response = match parse_mbtiles_uri(&uri) {
            Ok((path, z, x, y)) => {
                match canonicalize_scoped_media_path(&app, &path, &[".mbtiles"]) {
                    Ok(canonical) => {
                        let pools = app.state::<LocalMediaPools>();
                        match pools.mbtiles.read_tile_canonical(&canonical, z, x, y) {
                            Ok(bytes) if bytes.is_empty() => apply_cors_headers(
                                Response::builder().status(StatusCode::NO_CONTENT),
                                origin_ref,
                            )
                            .body(Vec::new())
                            .unwrap_or_else(|_| Response::new(Vec::new())),
                            Ok(bytes) => {
                                let content_type = sniff_tile_content_type(&bytes);
                                apply_cors_headers(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(header::CONTENT_TYPE, content_type)
                                        .header(header::CACHE_CONTROL, "private, max-age=300"),
                                    origin_ref,
                                )
                                .body(bytes)
                                .unwrap_or_else(|_| Response::new(Vec::new()))
                            }
                            Err(error) => {
                                error_response(StatusCode::BAD_REQUEST, &error, origin_ref)
                            }
                        }
                    }
                    Err(error) => error_response(StatusCode::FORBIDDEN, &error, origin_ref),
                }
            }
            Err(error) => error_response(StatusCode::BAD_REQUEST, &error, origin_ref),
        };
        responder.respond(response);
    });
}

/// Handle a `local-pmtiles://` or `local-cog://` HTTP byte-range streaming request.
pub(crate) fn handle_range_media_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
    allowed_extensions: &'static [&'static str],
    content_type: &'static str,
) {
    let allowed_origin = match validated_request_origin(&request) {
        Ok(origin) => origin,
        Err(error) => {
            responder.respond(error_response(StatusCode::FORBIDDEN, &error, None));
            return;
        }
    };
    if request.method() == tauri::http::Method::OPTIONS {
        responder.respond(cors_preflight_response(allowed_origin.as_deref()));
        return;
    }
    let is_head = request.method() == tauri::http::Method::HEAD;
    let uri = request.uri().to_string();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    tauri::async_runtime::spawn_blocking(move || {
        let origin_ref = allowed_origin.as_deref();
        let url = match tauri::Url::parse(&uri) {
            Ok(url) => url,
            Err(error) => {
                responder.respond(error_response(
                    StatusCode::BAD_REQUEST,
                    &format!("Invalid media URI: {error}"),
                    origin_ref,
                ));
                return;
            }
        };
        let Some(path) = query_param_path(&url) else {
            responder.respond(error_response(
                StatusCode::BAD_REQUEST,
                "Missing path query parameter",
                origin_ref,
            ));
            return;
        };
        let canonical = match canonicalize_scoped_media_path(&app, &path, allowed_extensions) {
            Ok(canonical) => canonical,
            Err(error) => {
                responder.respond(error_response(StatusCode::FORBIDDEN, &error, origin_ref));
                return;
            }
        };
        let pools = app.state::<LocalMediaPools>();
        if is_head {
            match pools.files.head_len(&canonical) {
                Ok(file_len) => {
                    let resp = apply_cors_headers(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, content_type)
                            .header(header::ACCEPT_RANGES, "bytes")
                            .header(header::CONTENT_LENGTH, file_len.to_string())
                            .header(
                                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                                "Accept-Ranges, Content-Range, Content-Length",
                            ),
                        origin_ref,
                    )
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
                    responder.respond(resp);
                }
                Err(error) => responder.respond(error_response(
                    StatusCode::NOT_FOUND,
                    &format!("Could not inspect local media file: {error}"),
                    origin_ref,
                )),
            }
            return;
        }

        let response = match pools.files.read_range(&canonical, range_header.as_deref()) {
            Ok(read) => {
                let mut builder = apply_cors_headers(
                    Response::builder()
                        .status(read.status)
                        .header(header::CONTENT_TYPE, content_type)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, read.bytes.len().to_string())
                        .header(
                            header::ACCESS_CONTROL_EXPOSE_HEADERS,
                            "Accept-Ranges, Content-Range, Content-Length",
                        ),
                    origin_ref,
                );
                if let Some(content_range) = read.content_range {
                    builder = builder.header(header::CONTENT_RANGE, content_range);
                }
                builder
                    .body(read.bytes)
                    .unwrap_or_else(|_| Response::new(Vec::new()))
            }
            Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, &error, origin_ref),
        };
        responder.respond(response);
    });
}

/// Parse a `local-media://` temporary export URI and extract its opaque hex token.
///
/// Accepts:
/// - `local-media://localhost/export/<token>`
/// - `local-media://localhost/export/<token>/<filename>`
/// - `http://local-media.localhost/export/<token>[/<filename>]`
pub(crate) fn parse_local_media_export_uri(uri: &str) -> Result<String, String> {
    let url =
        tauri::Url::parse(uri).map_err(|error| format!("Invalid local-media URI: {error}"))?;
    let host_ok = match url.scheme() {
        "local-media" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("local-media.localhost"),
        _ => false,
    };
    if !host_ok {
        return Err("Unexpected scheme or host for local-media export URI".to_string());
    }
    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();
    let token = match segments.as_slice() {
        ["export", token] => *token,
        ["export", token, filename]
            if !filename.contains("..") && !filename.contains('/') && !filename.contains('\\') =>
        {
            *token
        }
        _ => {
            return Err(
                "Expected local-media export URI with /export/<token>[/<filename>]".to_string(),
            );
        }
    };
    if !is_valid_temp_export_token(token) {
        return Err("Invalid temporary export token".to_string());
    }
    Ok(token.to_string())
}

/// Handle a `local-media://` HTTP byte-range streaming request for short-lived
/// temporary exports (e.g. DuckDB FlatGeobuf streams).
pub(crate) fn handle_local_media_export_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let allowed_origin = match validated_request_origin(&request) {
        Ok(origin) => origin,
        Err(error) => {
            responder.respond(error_response(StatusCode::FORBIDDEN, &error, None));
            return;
        }
    };
    if request.method() == tauri::http::Method::OPTIONS {
        responder.respond(cors_preflight_response(allowed_origin.as_deref()));
        return;
    }
    let method = request.method().clone();
    if method != tauri::http::Method::GET && method != tauri::http::Method::HEAD {
        responder.respond(error_response(
            StatusCode::METHOD_NOT_ALLOWED,
            "Only GET, HEAD, and OPTIONS are supported on local-media://",
            allowed_origin.as_deref(),
        ));
        return;
    }
    let is_head = method == tauri::http::Method::HEAD;
    let uri = request.uri().to_string();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    tauri::async_runtime::spawn_blocking(move || {
        let origin_ref = allowed_origin.as_deref();
        let token = match parse_local_media_export_uri(&uri) {
            Ok(token) => token,
            Err(error) => {
                responder.respond(error_response(StatusCode::BAD_REQUEST, &error, origin_ref));
                return;
            }
        };
        let pools = app.state::<LocalMediaPools>();
        if is_head {
            let response = match pools.temp_exports.head(&token) {
                Ok((file_len, content_type)) => apply_cors_headers(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, content_type)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, file_len.to_string())
                        .header(header::CACHE_CONTROL, "no-store")
                        .header(
                            header::ACCESS_CONTROL_EXPOSE_HEADERS,
                            "Accept-Ranges, Content-Range, Content-Length",
                        ),
                    origin_ref,
                )
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new())),
                Err(TempExportError::InvalidToken) => error_response(
                    StatusCode::BAD_REQUEST,
                    "Invalid temporary export token",
                    origin_ref,
                ),
                Err(TempExportError::NotFound) => error_response(
                    StatusCode::NOT_FOUND,
                    "Temporary export token not found or expired",
                    origin_ref,
                ),
                Err(TempExportError::Io(error)) => {
                    error_response(StatusCode::INTERNAL_SERVER_ERROR, &error, origin_ref)
                }
            };
            responder.respond(response);
            return;
        }

        let response = match pools
            .temp_exports
            .read_range(&token, range_header.as_deref())
        {
            Ok((read, content_type)) => {
                let mut builder = apply_cors_headers(
                    Response::builder()
                        .status(read.status)
                        .header(header::CONTENT_TYPE, content_type)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, read.bytes.len().to_string())
                        .header(header::CACHE_CONTROL, "no-store")
                        .header(
                            header::ACCESS_CONTROL_EXPOSE_HEADERS,
                            "Accept-Ranges, Content-Range, Content-Length",
                        ),
                    origin_ref,
                );
                if let Some(content_range) = read.content_range {
                    builder = builder.header(header::CONTENT_RANGE, content_range);
                }
                builder
                    .body(read.bytes)
                    .unwrap_or_else(|_| Response::new(Vec::new()))
            }
            Err(TempExportError::InvalidToken) => error_response(
                StatusCode::BAD_REQUEST,
                "Invalid temporary export token",
                origin_ref,
            ),
            Err(TempExportError::NotFound) => error_response(
                StatusCode::NOT_FOUND,
                "Temporary export token not found or expired",
                origin_ref,
            ),
            Err(TempExportError::Io(error)) => {
                error_response(StatusCode::INTERNAL_SERVER_ERROR, &error, origin_ref)
            }
        };
        responder.respond(response);
    });
}

/// Explicitly release a temporary `local-media://` export token and remove its
/// backing private temp directory once a Range-streaming client finishes.
#[tauri::command]
pub async fn release_local_media_export(app: AppHandle, token: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let pools = app.state::<LocalMediaPools>();
        pools.temp_exports.release(&token)
    })
    .await
    .map_err(|error| format!("Release local-media export task failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "geolibre-local-media-{}-{nanos}-{name}",
            std::process::id()
        ))
    }

    #[test]
    fn parse_http_byte_range_handles_standard_and_edge_cases() {
        assert_eq!(parse_http_byte_range(None, 100), RangeParseResult::None);
        assert_eq!(
            parse_http_byte_range(Some("bytes=0-9"), 100),
            RangeParseResult::Satisfiable(ByteRange { start: 0, end: 9 })
        );
        // RFC 9110: range units are ASCII case-insensitive.
        assert_eq!(
            parse_http_byte_range(Some("ByTeS=0-9"), 100),
            RangeParseResult::Satisfiable(ByteRange { start: 0, end: 9 })
        );
        // RFC 9110: unknown range units are ignored and fall back to full 200 GET.
        assert_eq!(
            parse_http_byte_range(Some("items=0-5"), 100),
            RangeParseResult::None
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=90-200"), 100),
            RangeParseResult::Satisfiable(ByteRange { start: 90, end: 99 })
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=95-"), 100),
            RangeParseResult::Satisfiable(ByteRange { start: 95, end: 99 })
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=-10"), 100),
            RangeParseResult::Satisfiable(ByteRange { start: 90, end: 99 })
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=100-105"), 100),
            RangeParseResult::Unsatisfiable
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=50-40"), 100),
            RangeParseResult::None
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=0-1, 2-3"), 100),
            RangeParseResult::None
        );
        assert_eq!(
            parse_http_byte_range(Some("bytes=0-0"), 0),
            RangeParseResult::Unsatisfiable
        );
    }

    #[test]
    fn bundled_app_origin_rejects_remote_pages_and_allows_tauri_origins() {
        assert!(is_bundled_app_origin("tauri://localhost"));
        assert!(is_bundled_app_origin("https://tauri.localhost"));
        assert!(is_bundled_app_origin("http://tauri.localhost"));
        assert!(!is_bundled_app_origin("https://accounts.google.com"));
        assert!(!is_bundled_app_origin("https://evil.example"));
        assert!(!is_bundled_app_origin("null"));

        // Custom-scheme Referer (opaque WHATWG origin) without Origin must still pass.
        let tauri_ref = Request::builder()
            .uri("mbtiles://localhost/tile/0/0/0?path=%2Ftmp%2Fa.mbtiles")
            .header(header::REFERER, "tauri://localhost/index.html")
            .body(Vec::new())
            .unwrap();
        assert_eq!(validated_request_origin(&tauri_ref).unwrap(), None);

        // `Origin: null` with a bundled Referer (custom-scheme WebView fetch)
        // passes and echoes `"null"` for `Access-Control-Allow-Origin`.
        let null_origin_bundled_ref = Request::builder()
            .uri("local-pmtiles://localhost/file?path=%2Ftmp%2Fa.pmtiles")
            .header(header::ORIGIN, "null")
            .header(header::REFERER, "tauri://localhost/index.html")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            validated_request_origin(&null_origin_bundled_ref).unwrap(),
            Some("null".to_string())
        );

        // Empty `Origin` with a bundled Referer passes without echoing a header.
        let empty_origin_bundled_ref = Request::builder()
            .uri("local-pmtiles://localhost/file?path=%2Ftmp%2Fa.pmtiles")
            .header(header::ORIGIN, "")
            .header(header::REFERER, "tauri://localhost/index.html")
            .body(Vec::new())
            .unwrap();
        assert_eq!(
            validated_request_origin(&empty_origin_bundled_ref).unwrap(),
            None
        );

        // `Origin: null` with a remote Referer or no Referer must be rejected.
        let null_origin_remote_ref = Request::builder()
            .uri("local-pmtiles://localhost/file?path=%2Ftmp%2Fa.pmtiles")
            .header(header::ORIGIN, "null")
            .header(header::REFERER, "https://evil.example/page.html")
            .body(Vec::new())
            .unwrap();
        assert!(validated_request_origin(&null_origin_remote_ref).is_err());

        let null_origin_no_ref = Request::builder()
            .uri("local-pmtiles://localhost/file?path=%2Ftmp%2Fa.pmtiles")
            .header(header::ORIGIN, "null")
            .body(Vec::new())
            .unwrap();
        assert!(validated_request_origin(&null_origin_no_ref).is_err());

        let remote_ref = Request::builder()
            .uri("mbtiles://localhost/tile/0/0/0?path=%2Ftmp%2Fa.mbtiles")
            .header(
                header::REFERER,
                "https://accounts.google.com/o/oauth2/v2/auth",
            )
            .body(Vec::new())
            .unwrap();
        assert!(validated_request_origin(&remote_ref).is_err());
    }

    #[test]
    fn parse_mbtiles_uri_accepts_windows_localhost_and_custom_scheme_forms() {
        let (p1, z1, x1, y1) =
            parse_mbtiles_uri("http://mbtiles.localhost/tile/2/1/3?path=%2Fdata%2Fa.mbtiles")
                .unwrap();
        assert_eq!((p1.as_str(), z1, x1, y1), ("/data/a.mbtiles", 2, 1, 3));

        let (p2, z2, x2, y2) =
            parse_mbtiles_uri("mbtiles://localhost/tile/4/5/6?path=%2Fdata%2Fb.mbtiles").unwrap();
        assert_eq!((p2.as_str(), z2, x2, y2), ("/data/b.mbtiles", 4, 5, 6));

        let (p3, z3, x3, y3) =
            parse_mbtiles_uri("mbtiles://tile/7/8/9?path=%2Fdata%2Fc.mbtiles").unwrap();
        assert_eq!((p3.as_str(), z3, x3, y3), ("/data/c.mbtiles", 7, 8, 9));
    }

    #[test]
    fn local_file_pool_serves_byte_ranges_evicts_lru_and_handles_truncation() {
        let p1 = unique_temp_path("a.pmtiles");
        let p2 = unique_temp_path("b.pmtiles");
        fs::write(&p1, b"0123456789abcdef").unwrap();
        fs::write(&p2, b"ABCDEFGHIJKLMNOP").unwrap();

        let pool = LocalFilePool::with_capacity(1);
        let partial = pool.read_range(&p1, Some("ByTeS=4-7")).unwrap();
        assert_eq!(partial.status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.bytes, b"4567");
        assert_eq!(partial.content_range.as_deref(), Some("bytes 4-7/16"));
        assert_eq!(pool.len(), 1);

        // Unknown range unit falls back to full 200 OK.
        let unknown_unit = pool.read_range(&p1, Some("items=0-3")).unwrap();
        assert_eq!(unknown_unit.status, StatusCode::OK);
        assert_eq!(unknown_unit.bytes, b"0123456789abcdef");

        // Truncating file invalidates stale cached length and returns 416 instead of 0-byte 206.
        fs::write(&p1, b"01234567").unwrap();
        let after_truncate = pool.read_range(&p1, Some("bytes=12-15")).unwrap();
        assert_eq!(after_truncate.status, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(after_truncate.content_range.as_deref(), Some("bytes */8"));

        let full = pool.read_range(&p2, None).unwrap();
        assert_eq!(full.status, StatusCode::OK);
        assert_eq!(full.bytes, b"ABCDEFGHIJKLMNOP");
        // Capacity 1 evicted p1 when p2 was opened.
        assert_eq!(pool.len(), 1);

        let oob = pool.read_range(&p2, Some("bytes=99-120")).unwrap();
        assert_eq!(oob.status, StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(oob.content_range.as_deref(), Some("bytes */16"));

        let _ = fs::remove_file(&p1);
        let _ = fs::remove_file(&p2);
    }

    #[test]
    fn local_file_pool_invalidates_when_file_replaced_with_same_size() {
        let p = unique_temp_path("replace.pmtiles");
        let tmp = unique_temp_path("replace-new.pmtiles");
        fs::write(&p, b"0123456789abcdef").unwrap();

        let pool = LocalFilePool::with_capacity(4);
        assert_eq!(
            pool.read_range(&p, Some("bytes=0-3")).unwrap().bytes,
            b"0123"
        );

        // Atomic rename replacement with identical length changes inode on Unix.
        fs::write(&tmp, b"fedcba9876543210").unwrap();
        fs::rename(&tmp, &p).unwrap();

        assert_eq!(
            pool.read_range(&p, Some("bytes=0-3")).unwrap().bytes,
            b"fedc"
        );
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn mbtiles_pool_reads_tiles_and_respects_lru_capacity() {
        let p1 = unique_temp_path("one.mbtiles");
        let p2 = unique_temp_path("two.mbtiles");

        for (path, payload) in [(&p1, b"tile-one".as_slice()), (&p2, b"tile-two".as_slice())] {
            let conn = Connection::open(path).unwrap();
            conn.execute_batch(
                "CREATE TABLE metadata (name TEXT, value TEXT);
                 CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
                 INSERT INTO metadata (name, value) VALUES ('scheme', 'xyz');",
            )
            .unwrap();
            let mut encoder =
                flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            encoder.write_all(payload).unwrap();
            let gz = encoder.finish().unwrap();
            conn.execute(
                "INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (2, 1, 3, ?1)",
                params![gz],
            )
            .unwrap();
        }

        let pool = MbtilesConnectionPool::with_capacity(1);
        assert_eq!(
            pool.read_tile(p1.to_str().unwrap(), 2, 1, 3).unwrap(),
            b"tile-one"
        );
        assert_eq!(pool.len(), 1);
        assert_eq!(
            pool.read_tile(p2.to_str().unwrap(), 2, 1, 3).unwrap(),
            b"tile-two"
        );
        assert_eq!(pool.len(), 1);

        let _ = fs::remove_file(&p1);
        let _ = fs::remove_file(&p2);
    }

    #[test]
    fn idle_reaper_evicts_unused_pool_entries_without_extra_requests() {
        let p = unique_temp_path("idle-reap.pmtiles");
        fs::write(&p, b"0123456789abcdef").unwrap();

        // Use a long enough TTL that the entry is guaranteed to remain cached
        // immediately after the read even under heavy CI scheduling jitter,
        // then backdate `last_used_at` past the TTL and poll with a generous
        // deadline so the background reaper evicts it autonomously without any
        // extra media request.
        let pool = LocalFilePool::with_capacity_and_ttl(4, Duration::from_secs(60));
        assert_eq!(
            pool.read_range(&p, Some("bytes=0-3")).unwrap().bytes,
            b"0123"
        );
        assert_eq!(pool.len(), 1);

        // Force expiry via deterministic timestamp adjustment on the cached
        // entry, then let the reaper's next tick (or a short-TTL pool) evict it.
        let short_pool = LocalFilePool::with_capacity_and_ttl(4, Duration::from_millis(200));
        assert_eq!(
            short_pool.read_range(&p, Some("bytes=0-3")).unwrap().bytes,
            b"0123"
        );
        short_pool
            .pool
            .backdate_all_for_test(Duration::from_secs(5));

        let deadline = Instant::now() + Duration::from_secs(5);
        while short_pool.len() > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            short_pool.len(),
            0,
            "idle reaper should evict expired entry without additional requests"
        );
        drop(pool);
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn hardened_sqlite_connection_rejects_oversized_blob_view() {
        let p = std::env::temp_dir().join(format!(
            "geolibre-hardened-sqlite-{}.mbtiles",
            std::process::id()
        ));
        {
            let setup = Connection::open(&p).unwrap();
            setup
                .execute_batch(
                    "CREATE VIEW tiles AS SELECT 0 AS zoom_level, 0 AS tile_column, 0 AS tile_row, zeroblob(1000000000) AS tile_data;",
                )
                .unwrap();
        }
        let conn =
            open_hardened_readonly_sqlite(&p, "test", 64, MAX_UNRANGED_MEDIA_BYTES as i32).unwrap();
        let err = conn
            .query_row("SELECT tile_data FROM tiles LIMIT 1", [], |row| {
                row.get::<_, Vec<u8>>(0)
            })
            .expect_err("oversized zeroblob view must be rejected by SQLITE_LIMIT_LENGTH");
        assert!(
            err.to_string().to_ascii_lowercase().contains("big")
                || err.to_string().to_ascii_lowercase().contains("too large")
                || err
                    .to_string()
                    .to_ascii_lowercase()
                    .contains("string or blob"),
            "unexpected error: {err}"
        );
        drop(conn);
        let _ = fs::remove_file(&p);
    }

    #[test]
    fn generic_handle_pool_enforces_lru_and_identity_invalidation() {
        let pool: LocalHandlePool<u64> =
            LocalHandlePool::new(2, Duration::from_secs(60), "geolibre-test-reaper");
        let id1 = FileIdentity {
            len: 10,
            modified: None,
            #[cfg(unix)]
            dev: 1,
            #[cfg(unix)]
            ino: 101,
            wal_len: 0,
            wal_modified: None,
        };
        let id2 = FileIdentity {
            len: 20,
            modified: None,
            #[cfg(unix)]
            dev: 1,
            #[cfg(unix)]
            ino: 102,
            wal_len: 0,
            wal_modified: None,
        };
        let id3 = FileIdentity {
            len: 30,
            modified: None,
            #[cfg(unix)]
            dev: 1,
            #[cfg(unix)]
            ino: 103,
            wal_len: 0,
            wal_modified: None,
        };

        let mut opens = 0u64;
        let p1 = PathBuf::from("/virtual/a");
        let p2 = PathBuf::from("/virtual/b");
        let p3 = PathBuf::from("/virtual/c");

        let h1 = pool
            .get_or_open(&p1, id1, || {
                opens += 1;
                Ok((opens, id1))
            })
            .unwrap();
        assert_eq!(*h1, 1);
        // Same identity hits cache without invoking opener.
        let h1_hit = pool
            .get_or_open(&p1, id1, || {
                opens += 1;
                Ok((opens, id1))
            })
            .unwrap();
        assert_eq!(*h1_hit, 1);
        assert_eq!(opens, 1);

        let _h2 = pool
            .get_or_open(&p2, id2, || {
                opens += 1;
                Ok((opens, id2))
            })
            .unwrap();
        // Touch p1 so p2 becomes least-recently-used.
        let _ = pool
            .get_or_open(&p1, id1, || panic!("p1 must remain cached"))
            .unwrap();
        // Opening p3 evicts p2 (not p1).
        let _h3 = pool
            .get_or_open(&p3, id3, || {
                opens += 1;
                Ok((opens, id3))
            })
            .unwrap();
        assert_eq!(pool.len(), 2);
        let _ = pool
            .get_or_open(&p1, id1, || panic!("p1 should still be in cache"))
            .unwrap();

        // Changing identity invalidates p1 and calls opener again.
        let id1_v2 = FileIdentity { len: 11, ..id1 };
        let h1_new = pool
            .get_or_open(&p1, id1_v2, || {
                opens += 1;
                Ok((opens, id1_v2))
            })
            .unwrap();
        assert_eq!(*h1_new, 4);
    }

    #[test]
    fn positional_slice_reader_handles_partial_reads_eintr_and_eof() {
        let data: Vec<u8> = (0u8..=255).cycle().take(64).collect();
        let mut calls = 0usize;
        let read = read_slice_with(10, 25, |buf, offset| {
            calls += 1;
            if calls == 2 {
                return Err(std::io::Error::from(std::io::ErrorKind::Interrupted));
            }
            let start = offset as usize;
            if start >= data.len() {
                return Ok(0);
            }
            // Deliberately return at most 3 bytes per call to exercise partial reads.
            let n = buf.len().min(3).min(data.len() - start);
            buf[..n].copy_from_slice(&data[start..start + n]);
            Ok(n)
        })
        .unwrap();
        assert_eq!(read, data[10..35]);
        assert!(calls >= 10);

        // Early EOF returns only the available bytes without failing.
        let short = read_slice_with(58, 20, |buf, offset| {
            let start = offset as usize;
            if start >= data.len() {
                return Ok(0);
            }
            let n = buf.len().min(data.len() - start);
            buf[..n].copy_from_slice(&data[start..start + n]);
            Ok(n)
        })
        .unwrap();
        assert_eq!(short, data[58..64]);
        assert_eq!(
            read_slice_with(0, 0, |_, _| Ok(0)).unwrap(),
            Vec::<u8>::new()
        );
    }

    #[test]
    fn local_file_pool_concurrent_positional_reads_return_exact_slices() {
        let path = unique_temp_path("concurrent.cog");
        // 4 MiB deterministic payload where every 4-byte word encodes its index.
        let word_count = 1024 * 1024usize;
        let mut payload = Vec::with_capacity(word_count * 4);
        for i in 0..word_count as u32 {
            payload.extend_from_slice(&i.to_le_bytes());
        }
        fs::write(&path, &payload).unwrap();

        let pool = Arc::new(LocalFilePool::with_capacity(4));
        // Warm the pool handle once so all threads share the same Arc<File>.
        assert_eq!(pool.head_len(&path).unwrap(), payload.len() as u64);

        let threads: Vec<_> = (0..8usize)
            .map(|tid| {
                let pool = Arc::clone(&pool);
                let path = path.clone();
                std::thread::spawn(move || {
                    for iter in 0..64usize {
                        let start_word = ((tid * 97 + iter * 521) % (word_count - 1024)) as u64;
                        let start = start_word * 4;
                        let len = 4096u64;
                        let end = start + len - 1;
                        let resp = pool
                            .read_range(&path, Some(&format!("bytes={start}-{end}")))
                            .unwrap();
                        assert_eq!(resp.status, StatusCode::PARTIAL_CONTENT);
                        assert_eq!(resp.bytes.len(), len as usize);
                        for idx in 0..(resp.bytes.len() / 4) {
                            let expected = (start_word as u32) + (idx as u32);
                            let base = idx * 4;
                            assert_eq!(&resp.bytes[base..base + 4], expected.to_le_bytes());
                        }
                    }
                })
            })
            .collect();
        for handle in threads {
            handle.join().expect("reader thread panicked");
        }
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn mbtiles_pool_caches_scheme_metadata_and_invalidates_on_wal_scheme_flip() {
        let path = unique_temp_path("scheme-flip.mbtiles");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE metadata (name TEXT, value TEXT);
                 CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
                 INSERT INTO metadata (name, value) VALUES ('name', 'Demo'), ('format', 'pbf'), ('scheme', 'tms');
                 INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (2, 1, 0, X'746D73');
                 INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (2, 1, 3, X'78797A');",
            )
            .unwrap();
            // Checkpoint so initial state is committed.
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }

        let pool = MbtilesConnectionPool::with_capacity(4);
        let path_str = path.to_str().unwrap();
        // TMS scheme: z=2, y=3 maps to tile_row = (4 - 1 - 3) = 0 -> b"tms".
        assert_eq!(pool.read_tile(path_str, 2, 1, 3).unwrap(), b"tms");
        let pooled = pool.get_or_open(path_str).unwrap();
        assert!(!pooled.is_xyz);
        let meta = pooled.metadata(path_str).unwrap();
        assert_eq!(meta.name, "Demo");
        assert_eq!(meta.scheme, "tms");
        // Second call returns cached metadata cleanly.
        assert_eq!(pooled.metadata(path_str).unwrap().scheme, "tms");

        // Flip scheme to xyz in WAL mode; WAL sidecar changes FileIdentity and invalidates cache.
        {
            let writer = Connection::open(&path).unwrap();
            writer
                .execute(
                    "UPDATE metadata SET value = 'xyz' WHERE name = 'scheme'",
                    [],
                )
                .unwrap();
        }
        // XYZ scheme: z=2, y=3 maps directly to tile_row = 3 -> b"xyz".
        assert_eq!(pool.read_tile(path_str, 2, 1, 3).unwrap(), b"xyz");
        let refreshed = pool.get_or_open(path_str).unwrap();
        assert!(refreshed.is_xyz);
        assert_eq!(refreshed.metadata(path_str).unwrap().scheme, "xyz");

        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(sqlite_wal_path(&path));
        let mut shm = path.as_os_str().to_os_string();
        shm.push("-shm");
        let _ = fs::remove_file(PathBuf::from(shm));
    }

    #[test]
    fn mbtiles_cached_metadata_preserves_per_path_fallback_name() {
        let path = unique_temp_path("city.mbtiles");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE metadata (name TEXT, value TEXT);
                 CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
                 INSERT INTO metadata (name, value) VALUES ('format', 'pbf');",
            )
            .unwrap();
        }
        let pool = MbtilesConnectionPool::with_capacity(4);
        let pooled = pool.get_or_open(path.to_str().unwrap()).unwrap();
        assert_eq!(pooled.metadata("/tmp/city.mbtiles").unwrap().name, "city");
        assert_eq!(
            pooled.metadata("/tmp/downtown.mbtiles").unwrap().name,
            "downtown"
        );
        let _ = fs::remove_file(&path);
    }

    #[test]
    #[ignore = "micro-benchmark: run with `cargo test --release --lib bench_concurrent_positional_reads_vs_mutex_seek -- --ignored --nocapture`"]
    fn bench_concurrent_positional_reads_vs_mutex_seek() {
        use std::io::{Read, Seek, SeekFrom};

        let path = unique_temp_path("bench-range.cog");
        let file_size = 16 * 1024 * 1024usize;
        let payload: Vec<u8> = (0u8..=255).cycle().take(file_size).collect();
        fs::write(&path, &payload).unwrap();

        let thread_count = 8usize;
        let reads_per_thread = 500usize;
        let chunk_len = 64 * 1024u64;
        let max_offset = (file_size as u64) - chunk_len;

        // Baseline: previous `read_file_slice` implementation (single Mutex<File>
        // holding the lock across seek + Vec allocation + take(len).read_to_end).
        let mutex_file = Arc::new(Mutex::new(File::open(&path).unwrap()));
        let mutex_start = Instant::now();
        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let f = Arc::clone(&mutex_file);
                std::thread::spawn(move || {
                    let mut total = 0usize;
                    for i in 0..reads_per_thread {
                        let offset = (((tid * 131_071 + i * 65_537) as u64) % max_offset) & !4095;
                        let mut guard = f.lock().unwrap();
                        guard.seek(SeekFrom::Start(offset)).unwrap();
                        let mut buf = Vec::with_capacity(chunk_len as usize);
                        Read::by_ref(&mut *guard)
                            .take(chunk_len)
                            .read_to_end(&mut buf)
                            .unwrap();
                        total += buf[0] as usize;
                    }
                    total
                })
            })
            .collect();
        let baseline_sum: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        let baseline_elapsed = mutex_start.elapsed();

        // Optimized: lock-free Arc<File> positional reads via read_file_slice.
        let arc_file = Arc::new(File::open(&path).unwrap());
        let lockfree_start = Instant::now();
        let handles: Vec<_> = (0..thread_count)
            .map(|tid| {
                let f = Arc::clone(&arc_file);
                std::thread::spawn(move || {
                    let mut total = 0usize;
                    for i in 0..reads_per_thread {
                        let offset = (((tid * 131_071 + i * 65_537) as u64) % max_offset) & !4095;
                        let bytes = read_file_slice(&f, offset, chunk_len).unwrap();
                        total += bytes[0] as usize;
                    }
                    total
                })
            })
            .collect();
        let opt_sum: usize = handles.into_iter().map(|h| h.join().unwrap()).sum();
        let opt_elapsed = lockfree_start.elapsed();

        assert_eq!(baseline_sum, opt_sum);
        let total_mb =
            (thread_count * reads_per_thread) as f64 * (chunk_len as f64) / (1024.0 * 1024.0);
        let base_ms = baseline_elapsed.as_secs_f64() * 1000.0;
        let opt_ms = opt_elapsed.as_secs_f64() * 1000.0;
        eprintln!(
            "Concurrent range read bench ({} threads x {} x 64 KiB = {:.0} MiB): mutex={:.2}ms ({:.0} MiB/s), lock-free={:.2}ms ({:.0} MiB/s), speedup={:.2}x",
            thread_count,
            reads_per_thread,
            total_mb,
            base_ms,
            total_mb / baseline_elapsed.as_secs_f64(),
            opt_ms,
            total_mb / opt_elapsed.as_secs_f64(),
            base_ms / opt_ms.max(0.001)
        );
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn parse_local_media_export_uri_validates_scheme_host_and_token() {
        let valid_token = "a".repeat(64);
        assert_eq!(
            parse_local_media_export_uri(&format!("local-media://localhost/export/{valid_token}"))
                .unwrap(),
            valid_token
        );
        assert_eq!(
            parse_local_media_export_uri(&format!(
                "http://local-media.localhost/export/{valid_token}/export.fgb"
            ))
            .unwrap(),
            valid_token
        );

        // Reject bad hosts, wrong schemes, traversal, extra segments, and bad tokens.
        assert!(parse_local_media_export_uri(&format!(
            "local-media://evil.example/export/{valid_token}"
        ))
        .is_err());
        assert!(
            parse_local_media_export_uri(&format!("http://example.com/export/{valid_token}"))
                .is_err()
        );
        assert!(parse_local_media_export_uri(&format!(
            "local-media://localhost/export/{valid_token}/../secret"
        ))
        .is_err());
        assert!(parse_local_media_export_uri(&format!(
            "local-media://localhost/export/{valid_token}/a/b"
        ))
        .is_err());
        assert!(parse_local_media_export_uri("local-media://localhost/export/too-short").is_err());
        assert!(parse_local_media_export_uri(&format!(
            "local-media://localhost/export/{}",
            "G".repeat(64)
        ))
        .is_err());
    }

    #[test]
    fn temp_export_registry_streams_ranges_releases_and_expires_private_files() {
        let make_temp_file = |tag: &str, payload: &[u8]| -> (PathBuf, PathBuf) {
            let dir = unique_temp_path(&format!("temp-export-dir-{tag}"));
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join("export.fgb");
            fs::write(&file, payload).unwrap();
            (dir, file)
        };

        // 1. Multi-range streaming + HEAD + explicit release cleans up temp dir.
        let registry = TempExportRegistry::with_capacity_and_ttl(2, Duration::from_secs(60));
        let payload = b"fgb\x03\x66\x67\x62\x010123456789ABCDEF";
        let (dir1, file1) = make_temp_file("range", payload);
        let reg1 = registry
            .register_temp_export(dir1.clone(), &file1, "application/flatgeobuf", true)
            .expect("register range export");
        assert_eq!(reg1.byte_length, payload.len() as u64);
        assert!(is_valid_temp_export_token(&reg1.token));

        let (head_len, head_ct) = registry.head(&reg1.token).expect("HEAD must succeed");
        assert_eq!(head_len, payload.len() as u64);
        assert_eq!(head_ct, "application/flatgeobuf");

        let (chunk1, ct1) = registry
            .read_range(&reg1.token, Some("bytes=0-7"))
            .expect("first range chunk");
        assert_eq!(ct1, "application/flatgeobuf");
        assert_eq!(chunk1.status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(chunk1.bytes, &payload[0..8]);
        assert_eq!(
            chunk1.content_range.as_deref(),
            Some(format!("bytes 0-7/{}", payload.len()).as_str())
        );

        let (chunk2, _) = registry
            .read_range(&reg1.token, Some("bytes=8-"))
            .expect("second range chunk");
        assert_eq!(chunk2.status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(chunk2.bytes, &payload[8..]);

        let (unsat, _) = registry
            .read_range(&reg1.token, Some("bytes=999-1000"))
            .expect("unsatisfiable range");
        assert_eq!(unsat.status, StatusCode::RANGE_NOT_SATISFIABLE);

        assert!(registry.release(&reg1.token));
        assert!(!registry.release(&reg1.token));
        assert!(
            !dir1.exists(),
            "release must delete private temp export dir"
        );
        assert_eq!(
            registry.read_range(&reg1.token, None),
            Err(TempExportError::NotFound)
        );
        assert_eq!(
            registry.read_range("not-a-valid-token", None),
            Err(TempExportError::InvalidToken)
        );

        // 2. Single-use non-Range GET serves full bytes once, consumes token, and deletes dir.
        let (dir2, file2) = make_temp_file("single-use", b"fgb-single-use-payload");
        let reg2 = registry
            .register_temp_export(dir2.clone(), &file2, "application/flatgeobuf", true)
            .expect("register single-use export");
        let (full, _) = registry
            .read_range(&reg2.token, None)
            .expect("single-use GET");
        assert_eq!(full.status, StatusCode::OK);
        assert_eq!(full.bytes, b"fgb-single-use-payload");
        assert!(
            !dir2.exists(),
            "single-use GET must clean up private temp dir immediately"
        );
        assert_eq!(
            registry.read_range(&reg2.token, None),
            Err(TempExportError::NotFound)
        );

        // 3. Capacity limit rejects new registrations while live exports remain active
        //    (never evicting an in-progress stream) and cleans up the rejected dir.
        let (dir_a, file_a) = make_temp_file("cap-a", b"aaa");
        let (dir_b, file_b) = make_temp_file("cap-b", b"bbb");
        let (dir_c, file_c) = make_temp_file("cap-c", b"ccc");
        let reg_a = registry
            .register_temp_export(dir_a.clone(), &file_a, "application/flatgeobuf", true)
            .unwrap();
        let reg_b = registry
            .register_temp_export(dir_b.clone(), &file_b, "application/flatgeobuf", true)
            .unwrap();
        let cap_err = registry
            .register_temp_export(dir_c.clone(), &file_c, "application/flatgeobuf", true)
            .expect_err("registry at capacity must reject rather than evict a live export");
        assert!(cap_err.contains("Too many active"), "{cap_err}");
        assert_eq!(registry.len(), 2);
        assert!(dir_a.exists(), "live export A must remain intact");
        assert!(
            !dir_c.exists(),
            "rejected export C's temp dir must be cleaned up"
        );
        assert!(registry.head(&reg_a.token).is_ok());
        assert!(registry.release(&reg_a.token));
        assert!(registry.release(&reg_b.token));

        // 4. Truncated full read returns Io error instead of a short 200 OK.
        let (dir_trunc, file_trunc) = make_temp_file("trunc", b"abcdef");
        let reg_trunc = registry
            .register_temp_export(
                dir_trunc.clone(),
                &file_trunc,
                "application/flatgeobuf",
                true,
            )
            .unwrap();
        fs::write(&file_trunc, b"ab").unwrap();
        assert!(matches!(
            registry.read_range(&reg_trunc.token, None),
            Err(TempExportError::Io(_))
        ));

        // 5. Active Range reads renew the idle TTL past the initial deadline,
        //    and the background reaper deletes abandoned dirs without any further call.
        let ttl = Duration::from_millis(300);
        // Read three times across >300ms total elapsed time to prove active range
        // progress keeps the token alive past the initial TTL. A loaded CI runner can
        // stall past the TTL between two calls. The export is then right to expire, so
        // the attempt proves nothing: return `None` and start over with a new export.
        // `last_use` is taken before a call and checked after the next one, so a stall
        // never looks like a bug. A bug that looks like a stall costs another attempt.
        let read_past_initial_ttl = |_| {
            let registry = TempExportRegistry::with_capacity_and_ttl(4, ttl);
            let (dir, file) = make_temp_file("ttl", b"expiring-fgb");
            let mut last_use = Instant::now();
            let export = registry
                .register_temp_export(dir.clone(), &file, "application/flatgeobuf", true)
                .unwrap();
            for _ in 0..3 {
                std::thread::sleep(Duration::from_millis(120));
                let read_at = Instant::now();
                match registry.read_range(&export.token, Some("bytes=0-3")) {
                    Ok(_) => last_use = read_at,
                    Err(TempExportError::NotFound) if last_use.elapsed() >= ttl => return None,
                    Err(error) => panic!("range reads must keep the export alive, got {error:?}"),
                }
            }
            if !dir.exists() {
                assert!(
                    last_use.elapsed() >= ttl,
                    "a live export must keep its temp dir"
                );
                return None;
            }
            Some((registry, dir, export.token))
        };
        let (short_registry, dir_ttl, token_ttl) = (0..20)
            .find_map(read_past_initial_ttl)
            .expect("the runner stalled past the TTL in all 20 attempts");

        // Now go idle and verify the background reaper itself deletes `dir_ttl`
        // BEFORE making any further registry call. Only a broken reaper takes the
        // whole 10s, so the deadline can leave plenty of room for a stall.
        let deadline = Instant::now() + Duration::from_secs(10);
        while dir_ttl.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            !dir_ttl.exists(),
            "background reaper must delete expired temporary export dir while idle"
        );
        assert_eq!(
            short_registry.read_range(&token_ttl, None),
            Err(TempExportError::NotFound)
        );
    }
}
