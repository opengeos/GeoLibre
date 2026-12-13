//! Zero-I/O lexical Tauri scope glob matching, persisted-scope reload checks,
//! and Flatpak drop-path visibility diagnostics.

use super::paths::{is_allowed_local_vector_path, is_safe_absolute_path};
use std::env;
use std::path::Path;

/// Whether the app runs inside a Flatpak sandbox.
pub(super) fn running_in_flatpak() -> bool {
    env::var_os("FLATPAK_ID").is_some() || Path::new("/.flatpak-info").exists()
}

/// Pick out the dropped paths a Flatpak sandbox cannot see.
///
/// A host file manager that does not route drags through the document portal
/// hands the sandboxed app the file's host path (issue #3393). Without a
/// `--filesystem` grant that path does not exist inside the sandbox, so every
/// later read fails with an opaque error. Only paths already in the fs scope
/// (which the fs plugin grants for every native drop) are checked, so this is
/// not a general existence oracle.
///
/// # Arguments
///
/// * `paths` - The paths reported by the native drop event.
/// * `in_flatpak` - Whether the app runs inside a Flatpak sandbox.
/// * `is_allowed` - Whether a path is in the fs scope.
pub(super) fn hidden_drop_paths(
    paths: Vec<String>,
    in_flatpak: bool,
    is_allowed: impl Fn(&str) -> bool,
) -> Vec<String> {
    if !in_flatpak {
        return Vec::new();
    }
    paths
        .into_iter()
        // Only a confirmed miss counts: a permission or other metadata error
        // is a different problem than the sandbox hiding the path.
        .filter(|path| is_allowed(path) && matches!(Path::new(path).try_exists(), Ok(false)))
        .collect()
}

/// Lexically normalize a path string for zero-I/O scope matching according to
/// the host platform: on Windows converts `\` to `/`, strips verbatim `//?/`,
/// and lowercases; on Unix preserves literal `\` characters distinct from `/`.
/// Collapses duplicate `/` and `.` segments.
pub(super) fn normalize_lexical_scope_path(path: &str) -> String {
    #[cfg(windows)]
    let normalized = {
        let mut s = path.trim().replace('\\', "/");
        if let Some(rest) = s.strip_prefix("//?/") {
            s = rest.to_string();
        }
        s
    };
    #[cfg(not(windows))]
    let normalized = path.trim().to_string();
    let leading_slash = normalized.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for segment in normalized.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        parts.push(segment);
    }
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut joined = if leading_slash {
        format!("/{}", parts.join("/"))
    } else {
        parts.join("/")
    };
    #[cfg(windows)]
    {
        joined.make_ascii_lowercase();
    }
    joined
}

/// Unescape Tauri's glob-escaped literal pattern tokens (`[*]`, `[?]`, `[[]`, `[]]`).
pub(crate) fn unescape_tauri_scope_glob(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    let mut chars = pattern.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '[' {
            let mut look = chars.clone();
            if let (Some(inner), Some(']')) = (look.next(), look.next()) {
                if matches!(inner, '*' | '?' | '[' | ']') {
                    out.push(inner);
                    chars.next();
                    chars.next();
                    continue;
                }
            }
        }
        out.push(ch);
    }
    out
}

/// Match a lexically normalized target path against one Tauri `Scope` pattern
/// string without touching the filesystem. Enforces `require_literal_separator`
/// (`/*` matches only direct children, `/**` matches nested descendants) and
/// Unix hidden-dotfile semantics (`require_literal_leading_dot` on Unix).
pub(super) fn lexical_scope_pattern_matches(pattern_raw: &str, target_norm: &str) -> bool {
    let pattern_norm = normalize_lexical_scope_path(pattern_raw);
    if pattern_norm.is_empty() || target_norm.is_empty() {
        return false;
    }
    if let Some(base) = pattern_norm.strip_suffix("/**") {
        let base_literal = unescape_tauri_scope_glob(if base.is_empty() { "/" } else { base });
        let rel = if base_literal == "/" {
            target_norm.strip_prefix('/')
        } else {
            target_norm
                .strip_prefix(&base_literal)
                .and_then(|rest| rest.strip_prefix('/'))
        };
        let Some(rel) = rel else {
            return false;
        };
        if rel.is_empty() {
            return false;
        }
        #[cfg(unix)]
        if rel.split('/').any(|seg| seg.starts_with('.')) {
            return false;
        }
        return true;
    }
    if let Some(base) = pattern_norm.strip_suffix("/*") {
        let base_literal = unescape_tauri_scope_glob(if base.is_empty() { "/" } else { base });
        let rel = if base_literal == "/" {
            target_norm.strip_prefix('/')
        } else {
            target_norm
                .strip_prefix(&base_literal)
                .and_then(|rest| rest.strip_prefix('/'))
        };
        let Some(rel) = rel else {
            return false;
        };
        if rel.is_empty() || rel.contains('/') {
            return false;
        }
        #[cfg(unix)]
        if rel.starts_with('.') {
            return false;
        }
        return true;
    }
    unescape_tauri_scope_glob(&pattern_norm) == target_norm
}

pub(super) fn scope_matches_allowed_pattern(scope: &tauri::fs::Scope, path: &Path) -> bool {
    let target_norm = normalize_lexical_scope_path(&path.to_string_lossy());
    if target_norm.is_empty() {
        return false;
    }
    scope
        .allowed_patterns()
        .iter()
        .any(|pat| lexical_scope_pattern_matches(pat.as_str(), &target_norm))
}

pub(super) fn scope_allows_lexical(scope: &tauri::fs::Scope, path: &Path) -> bool {
    let target_norm = normalize_lexical_scope_path(&path.to_string_lossy());
    if target_norm.is_empty() {
        return false;
    }
    let forbidden = scope.forbidden_patterns();
    if forbidden
        .iter()
        .any(|pat| lexical_scope_pattern_matches(pat.as_str(), &target_norm))
    {
        return false;
    }
    let allowed = scope.allowed_patterns();
    allowed
        .iter()
        .any(|pat| lexical_scope_pattern_matches(pat.as_str(), &target_norm))
}

/// Returns `true` when `pattern_raw` is a recursive (`/**`) scope grant whose
/// root equals or is an ancestor of `dir_norm`.
pub(crate) fn lexical_scope_pattern_allows_dir_recursively(
    pattern_raw: &str,
    dir_norm: &str,
) -> bool {
    let pattern_norm = normalize_lexical_scope_path(pattern_raw);
    let Some(base) = pattern_norm.strip_suffix("/**") else {
        return false;
    };
    let base_literal = unescape_tauri_scope_glob(if base.is_empty() { "/" } else { base });
    if base_literal == dir_norm {
        return true;
    }
    if base_literal == "/" {
        return dir_norm.starts_with('/');
    }
    dir_norm
        .strip_prefix(&base_literal)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Returns `true` when `scope` grants recursive (`/**`) access to `dir` and
/// does not explicitly forbid `dir`. A non-recursive directory picker grant
/// (`/*` + exact dir) returns `false`.
#[cfg(not(feature = "mas"))]
pub(crate) fn scope_allows_directory_recursively(scope: &tauri::fs::Scope, dir: &Path) -> bool {
    if scope.is_forbidden(dir) {
        return false;
    }
    let dir_norm = normalize_lexical_scope_path(&dir.to_string_lossy());
    if dir_norm.is_empty() {
        return false;
    }
    scope
        .allowed_patterns()
        .iter()
        .any(|pat| lexical_scope_pattern_allows_dir_recursively(pat.as_str(), &dir_norm))
}

/// Local archive extensions served via `local_media_protocol` (which accepts
/// either `fs_scope` or `asset_protocol_scope`).
pub(super) fn path_accepts_asset_scope_fallback(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".mbtiles")
        || lower.ends_with(".pmtiles")
        || lower.ends_with(".las")
        || lower.ends_with(".laz")
        || lower.ends_with(".parquet")
        || lower.ends_with(".geoparquet")
}

/// Plain local vector formats that `readLocalFileBytes` reloads via the
/// scope-free `read_local_file` command fallback (excluding `.parquet` and
/// `.geoparquet`, which `local-vector://` serves through `local_media_protocol`
/// with scope checks).
pub(super) fn path_reloads_without_fs_scope(path: &str) -> bool {
    is_allowed_local_vector_path(path) && !path_accepts_asset_scope_fallback(path)
}

/// Return the subset of `paths` not currently authorized in Tauri's scopes.
/// GeoTIFFs require `fs_scope` (for `allow_raster_asset`), local-media archives
/// accept either `fs_scope` or `asset_protocol_scope`, and plain local vector
/// files handled by `read_local_file` are not flagged as needing folder re-auth.
pub(super) fn unauthorized_local_paths(
    paths: Vec<String>,
    is_fs_allowed: impl Fn(&Path) -> bool,
    is_asset_allowed: impl Fn(&Path) -> bool,
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut unauthorized = Vec::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        if !is_safe_absolute_path(trimmed) {
            unauthorized.push(trimmed.to_string());
            continue;
        }
        if path_reloads_without_fs_scope(trimmed) {
            continue;
        }
        let path = Path::new(trimmed);
        let allowed = if path_accepts_asset_scope_fallback(trimmed) {
            is_fs_allowed(path) || is_asset_allowed(path)
        } else {
            is_fs_allowed(path)
        };
        if !allowed {
            unauthorized.push(trimmed.to_string());
        }
    }
    unauthorized
}
