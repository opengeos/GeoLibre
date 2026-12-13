//! Shared DuckDB instance lifecycle, thread/memory sizing, and spatial extension loading.

use super::blank_to_none;
use super::schema::quote_sql_string;
use duckdb::Connection;
use std::path::Path;

pub(super) const DUCKDB_THREADS_ENV: &str = "GEOLIBRE_DUCKDB_THREADS";
pub(super) const DUCKDB_MEMORY_LIMIT_ENV: &str = "GEOLIBRE_DUCKDB_MEMORY_LIMIT";
pub(super) const DEFAULT_MAX_DUCKDB_THREADS: usize = 4;
pub(super) const MAX_CONFIGURABLE_DUCKDB_THREADS: usize = 64;
/// Process-wide memory cap for the shared native DuckDB instance (overridable
/// via `GEOLIBRE_DUCKDB_MEMORY_LIMIT`). Keeps concurrent desktop queries and
/// tile workers from over-subscribing RAM while leaving headroom for large
/// GeoParquet reads.
pub(super) const DEFAULT_DUCKDB_MEMORY_LIMIT: &str = "2GB";

pub(super) static SHARED_DUCKDB_ROOT: std::sync::OnceLock<std::sync::Mutex<Option<Connection>>> =
    std::sync::OnceLock::new();

pub(super) fn resolve_duckdb_threads(raw: Option<&str>, available_parallelism: usize) -> i64 {
    if let Some(parsed) = raw
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|&count| count > 0)
    {
        return parsed.clamp(1, MAX_CONFIGURABLE_DUCKDB_THREADS) as i64;
    }
    available_parallelism.clamp(1, DEFAULT_MAX_DUCKDB_THREADS) as i64
}

pub(super) fn is_valid_duckdb_memory_limit(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.is_ascii() {
        return false;
    }
    let split_idx = trimmed
        .find(|ch: char| !ch.is_ascii_digit() && ch != '.')
        .unwrap_or(trimmed.len());
    let (number_part, unit_part) = trimmed.split_at(split_idx);
    if number_part.is_empty() || number_part.starts_with('.') || number_part.ends_with('.') {
        return false;
    }
    let Ok(amount) = number_part.parse::<f64>() else {
        return false;
    };
    if !amount.is_finite() || amount <= 0.0 {
        return false;
    }
    let unit = unit_part.trim().to_ascii_uppercase();
    matches!(
        unit.as_str(),
        "B" | "KB" | "MB" | "GB" | "TB" | "KIB" | "MIB" | "GIB" | "TIB"
    )
}

pub(super) fn resolve_duckdb_memory_limit(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|value| is_valid_duckdb_memory_limit(value))
        .map(str::to_string)
        .unwrap_or_else(|| DEFAULT_DUCKDB_MEMORY_LIMIT.to_string())
}

pub(super) fn open_configured_duckdb_instance(
    threads: i64,
    memory_limit: &str,
    load_spatial: bool,
) -> Result<Connection, String> {
    let config = duckdb::Config::default()
        .threads(threads)
        .and_then(|cfg| cfg.max_memory(memory_limit))
        .map_err(|error| format!("Could not configure native DuckDB: {error}"))?;
    let conn = Connection::open_in_memory_with_flags(config)
        .map_err(|error| format!("Could not open native DuckDB: {error}"))?;
    if load_spatial {
        ensure_spatial_extension(&conn)?;
    }
    Ok(conn)
}

pub(super) fn open_shared_duckdb_root() -> Result<Connection, String> {
    let threads = resolve_duckdb_threads(
        std::env::var(DUCKDB_THREADS_ENV).ok().as_deref(),
        std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(DEFAULT_MAX_DUCKDB_THREADS),
    );
    let memory_limit =
        resolve_duckdb_memory_limit(std::env::var(DUCKDB_MEMORY_LIMIT_ENV).ok().as_deref());
    open_configured_duckdb_instance(threads, &memory_limit, true)
}

/// Clone a lightweight connection attached to the process-wide shared DuckDB
/// `DatabaseInstance` so concurrent queries and per-thread tile workers share
/// one bounded worker pool, one buffer manager, and a single loaded spatial
/// extension instead of spawning independent in-memory databases.
pub(super) fn open_native_duckdb() -> Result<Connection, String> {
    let root_lock = SHARED_DUCKDB_ROOT.get_or_init(|| std::sync::Mutex::new(None));
    let mut guard = root_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        *guard = Some(open_shared_duckdb_root()?);
    }
    guard
        .as_ref()
        .expect("initialized above")
        .try_clone()
        .map_err(|error| format!("Could not clone shared native DuckDB connection: {error}"))
}

pub(super) fn ensure_spatial_extension(conn: &Connection) -> Result<(), String> {
    if let Some(path) = trusted_spatial_extension_path()? {
        conn.execute_batch(&format!(
            "LOAD {}",
            quote_sql_string(&sql_source_path(&path))
        ))
        .map_err(|error| {
            format!("Could not load DuckDB spatial extension from \"{path}\": {error}")
        })?;
        return Ok(());
    }

    conn.execute_batch("LOAD spatial;")
        .map_err(|error| format!("Could not load DuckDB spatial extension: {error}"))
}

pub(super) fn sql_source_path(path: &str) -> String {
    #[cfg(windows)]
    {
        path.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        path.to_string()
    }
}

pub(super) fn trusted_spatial_extension_path() -> Result<Option<String>, String> {
    let Some(path) = blank_to_none(std::env::var("GEOLIBRE_DUCKDB_SPATIAL_EXTENSION_PATH").ok())
    else {
        return Ok(None);
    };
    let canonical = Path::new(&path)
        .canonicalize()
        .map_err(|error| format!("Could not resolve DuckDB spatial extension path: {error}"))?;
    if !canonical.is_file() {
        return Err(format!(
            "DuckDB spatial extension path is not a file: {}",
            canonical.display()
        ));
    }
    canonical
        .to_str()
        .map(|path| Some(path.to_string()))
        .ok_or_else(|| "DuckDB spatial extension path was not valid UTF-8".to_string())
}
