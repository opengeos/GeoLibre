//! Path safety, extension allowlists, UNC detection, and sensitive runtime directory guards.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// Local vector file extensions the restore path may re-read (lowercased, no
/// dot). Mirrors `VECTOR_FILE_DIALOG_EXTENSIONS` in `file-io/paths.ts`; keep the two
/// in step.
// SYNC: VECTOR_FILE_DIALOG_EXTENSIONS in src/lib/file-io/paths.ts — grep "SYNC:" to
// find the partner list and update both together.
pub(super) const RESTORABLE_VECTOR_EXTENSIONS: [&str; 17] = [
    "geojson",
    "json",
    "gpkg",
    "geoparquet",
    "parquet",
    "fgb",
    "flatgeobuf",
    "csv",
    "tsv",
    "kml",
    "kmz",
    "gml",
    "gpx",
    "dxf",
    "tab",
    "shp",
    "zip",
];

/// Whether `path` ends in one of the known restorable local vector extensions.
pub(crate) fn has_allowed_local_vector_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower
        .rsplit_once('.')
        .is_some_and(|(_, extension)| RESTORABLE_VECTOR_EXTENSIONS.contains(&extension))
}

/// Whether the renderer is permitted to re-read `path` through `read_local_file`:
/// an absolute local path (POSIX `/...` or a Windows drive-letter `C:\...`, never
/// a UNC `\\host\share`), free of `..` traversal segments, ending in a known
/// vector extension.
///
/// This is a Rust-side backstop mirroring the frontend guard
/// (`isAbsoluteLocalPath` + `hasPathTraversal` + `isRestorableVectorPath` in
/// `file-io/paths.ts`). It narrows the attack surface of a compromised webview or
/// rogue plugin: arbitrary system files (`/etc/passwd`, SSH keys, most shell and
/// app configs) are blocked. It does not make the command harmless — the
/// allowlist still includes broad extensions like `json`, so a script that knows
/// the path of a JSON-shaped secret could still read it — but it bounds reads to
/// the vector formats the restore path actually needs. The checks are
/// byte-oriented rather than `std::path` based so they behave identically for the
/// Windows-style paths a project may carry regardless of the host the binary
/// runs on.
pub(crate) fn is_allowed_local_vector_path(path: &str) -> bool {
    // Absolute, non-UNC, no `..` traversal — split into `is_safe_absolute_path`
    // so the security-relevant byte-parsing lives in one place rather than being
    // duplicated.
    if !is_safe_absolute_path(path) {
        return false;
    }

    // Known vector extension, case-insensitive, matching the JS
    // `RESTORABLE_VECTOR_PATH` regex (built from `VECTOR_FILE_DIALOG_EXTENSIONS`).
    has_allowed_local_vector_extension(path)
}

/// Convert a canonicalized local path to a UTF-8 string usable by native libraries
/// and asset-protocol scopes (stripping Windows' `\\?\` verbatim drive prefix
/// while preserving POSIX paths). Rejects non-UTF-8 canonical paths rather than
/// substituting replacement characters that could alias a different file.
/// Callers must check `is_unc_resolved_path` first.
pub(crate) fn canonical_local_path_string(canonical: &Path) -> Result<String, String> {
    let raw = canonical
        .to_str()
        .ok_or_else(|| "resolved path is not valid UTF-8".to_string())?;
    #[cfg(windows)]
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        return Ok(stripped.to_string());
    }
    Ok(raw.to_string())
}

pub(super) fn current_user_home_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
    } else {
        env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
    };
    home.filter(|value| !value.is_empty()).map(PathBuf::from)
}

pub(super) fn path_has_component_sequence(path: &Path, sequence: &[&str]) -> bool {
    let names: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(os) => os.to_str().map(|s| s.to_ascii_lowercase()),
            _ => None,
        })
        .collect();
    names.windows(sequence.len()).any(|window| {
        window
            .iter()
            .zip(sequence.iter())
            .all(|(actual, expected)| actual == expected)
    })
}

/// Whether `canonical` sits inside a sensitive AWS or GeoLibre runtime
/// directory (`~/.aws/sso/cache` or `~/.geolibre/runtime`).
pub(super) fn is_in_sensitive_runtime_dir(canonical: &Path, home_dir: Option<&Path>) -> bool {
    if let Some(home) = home_dir {
        let sensitive_dirs = [
            home.join(".aws").join("sso").join("cache"),
            home.join(".geolibre").join("runtime"),
        ];
        for dir in sensitive_dirs {
            if let Ok(canonical_dir) = fs::canonicalize(&dir) {
                if canonical.starts_with(&canonical_dir) {
                    return true;
                }
            }
            if canonical.starts_with(&dir) {
                return true;
            }
        }
    }
    path_has_component_sequence(canonical, &[".aws", "sso", "cache"])
        || path_has_component_sequence(canonical, &[".geolibre", "runtime"])
}

/// Whether a canonicalized path points at a network share. `canonicalize` on
/// Windows returns a verbatim path, `\\?\C:\…` for a local drive but
/// `\\?\UNC\host\share\…` for a share; a symlink or junction can resolve to
/// one even when the path the caller passed was local.
pub(crate) fn is_unc_resolved_path(resolved: &str) -> bool {
    let rest = resolved
        .strip_prefix(r"\\?\")
        .or_else(|| resolved.strip_prefix(r"\\.\"));
    match rest {
        Some(rest) => rest.to_ascii_lowercase().starts_with(r"unc\"),
        None => resolved.starts_with(r"\\") || resolved.starts_with("//"),
    }
}

/// Whether `path` is a safe absolute local path: an absolute POSIX (`/...`) or
/// Windows drive-letter (`C:\...`) path, never a UNC (`\\host\share`) share, and
/// free of `..` traversal segments. The shared absolute/non-UNC/no-traversal
/// guard behind [`is_allowed_local_vector_path`], kept separate so that
/// byte-parsing lives in one place rather than being duplicated per caller.
pub(crate) fn is_safe_absolute_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    let is_separator = |byte: u8| byte == b'/' || byte == b'\\';
    if bytes.len() >= 2 && is_separator(bytes[0]) && is_separator(bytes[1]) {
        return false;
    }
    let is_posix_absolute = bytes.first() == Some(&b'/');
    let is_windows_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && is_separator(bytes[2]);
    if !is_posix_absolute && !is_windows_drive {
        return false;
    }
    !path.split(['/', '\\']).any(|segment| segment == "..")
}
