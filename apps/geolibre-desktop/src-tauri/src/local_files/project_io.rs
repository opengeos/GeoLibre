//! Atomic project-file writes for Save / Save As.
//!
//! The `fs` plugin's `write_text_file` truncates the target before writing, so
//! a crash, power loss or full disk during a save could leave a `.geolibre`
//! file half-written. `write_project_file` instead writes the serialized
//! project to a sibling temporary file (fsync'd) and renames it over the
//! target, through the same [`crate::fs_util::write_file_atomic`] helper the
//! credential stores and `write_local_geojson_file` use. The old file stays
//! intact until the rename, so "save → kill → reopen" always yields either the
//! previous or the new project, never a torn one.
//!
//! The path guard is deliberately narrow: an absolute local path with a
//! project extension, off network shares, whose parent directory exists. An
//! existing `.json` target is only replaced when it already holds a GeoLibre
//! project document, so the command cannot clobber an unrelated JSON file the
//! user mistyped in a dialog. New files are allowed (Save As creates them)
//! when they carry a `.geolibre` or `.geolibre.json` name: a plain `.json`
//! that does not exist yet has no contents to vouch for it, and nothing in
//! the app creates one.

use super::paths::{is_safe_absolute_path, is_unc_resolved_path};
use crate::fs_util;
use std::fs;
use std::path::{Path, PathBuf};

/// Whether `path` is an absolute local path with a GeoLibre project extension.
pub(super) fn is_allowed_project_write_path(path: &str) -> bool {
    if !is_safe_absolute_path(path) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".geolibre") || lower.ends_with(".geolibre.json") || lower.ends_with(".json")
}

/// Whether `bytes` parse as a GeoLibre project document: a JSON object with a
/// string `version` and a `layers` array (a leading UTF-8 BOM is allowed).
pub(super) fn is_geolibre_project_document(bytes: &[u8]) -> bool {
    let bytes = bytes
        .strip_prefix(b"\xEF\xBB\xBF".as_slice())
        .unwrap_or(bytes);
    serde_json::from_slice::<serde_json::Value>(bytes)
        .ok()
        .is_some_and(|value| {
            value.get("version").and_then(|v| v.as_str()).is_some()
                && value.get("layers").and_then(|l| l.as_array()).is_some()
        })
}

/// Resolve the write target: the canonical existing file, or the canonical
/// parent joined with the requested file name when the file does not exist yet.
fn resolve_project_write_target(path: &str) -> Result<PathBuf, String> {
    let requested = Path::new(path);
    if let Ok(canonical) = fs::canonicalize(requested) {
        return Ok(canonical);
    }
    let parent = requested
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .ok_or_else(|| format!("Refusing to write \"{path}\": no parent directory"))?;
    let name = requested
        .file_name()
        .ok_or_else(|| format!("Refusing to write \"{path}\": no file name"))?;
    let parent = fs::canonicalize(parent).map_err(|error| {
        format!("Refusing to write \"{path}\": its folder does not exist ({error})")
    })?;
    Ok(parent.join(name))
}

/// Atomically write a serialized project to `path`; see the module docs.
pub(super) fn write_project_file_bounded(
    path: &str,
    contents: &str,
    max_bytes: u64,
) -> Result<(), String> {
    if !is_allowed_project_write_path(path) {
        return Err(format!(
            "Refusing to write \"{path}\": not an absolute local project file path"
        ));
    }
    if contents.len() as u64 > max_bytes {
        return Err(format!(
            "Refusing to write \"{path}\": project exceeds the {max_bytes}-byte size limit"
        ));
    }
    if !is_geolibre_project_document(contents.as_bytes()) {
        return Err("Refusing to write: the contents are not a GeoLibre project document".into());
    }
    let target = resolve_project_write_target(path)?;
    let resolved = target.to_string_lossy().to_ascii_lowercase();
    if is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to write \"{path}\": resolves to a network path"
        ));
    }
    if !(resolved.ends_with(".geolibre")
        || resolved.ends_with(".geolibre.json")
        || resolved.ends_with(".json"))
    {
        return Err(format!(
            "Refusing to write \"{path}\": resolves to a non-project file"
        ));
    }
    let mut preserve_permissions = None;
    if target.exists() {
        let metadata = fs::metadata(&target)
            .map_err(|error| format!("Could not save project: {error}"))?;
        if !metadata.is_file() {
            return Err(format!("Refusing to write \"{path}\": not a file"));
        }
        // `.geolibre` names are unambiguous; a plain `.json` must already be a
        // project so a mistyped path never replaces a config file.
        if !(resolved.ends_with(".geolibre") || resolved.ends_with(".geolibre.json")) {
            let existing = fs_util::read_file_bounded(&target, max_bytes)
                .map_err(|error| format!("Could not save project: {error}"))?;
            if !is_geolibre_project_document(&existing) {
                return Err(format!(
                    "Refusing to write \"{path}\": the existing file is not a GeoLibre project"
                ));
            }
        }
        preserve_permissions = Some(metadata.permissions());
    } else if !(resolved.ends_with(".geolibre") || resolved.ends_with(".geolibre.json")) {
        return Err(format!(
            "Refusing to write \"{path}\": a new project file needs a .geolibre or .geolibre.json name"
        ));
    }
    fs_util::write_file_atomic(
        &target,
        contents.as_bytes(),
        fs_util::AtomicWriteOptions {
            create_parents: false,
            owner_only_unix: false,
            sync: true,
            preserve_permissions,
        },
    )
    .map_err(|error| format!("Could not save project: {error}"))?;
    Ok(())
}
