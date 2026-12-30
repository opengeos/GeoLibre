//! Bounded shapefile sidecar (`.shx`, `.dbf`, `.prj`, `.cpg`, ...) reader.

use super::paths::{is_safe_absolute_path, is_unc_resolved_path};
use crate::fs_util;
use serde::Serialize;
use std::fs;
use std::path::Path;

/// Shapefile sidecar extensions read alongside a `.shp` (lowercased, no dot).
pub(super) const SHAPEFILE_SIDECAR_EXTENSIONS: [&str; 16] = [
    "shx", "dbf", "prj", "cpg", "sbn", "sbx", "qix", "qpj", "cst", "aih", "ain", "atx", "ixs",
    "mxs", "fbn", "fbx",
];

#[derive(Serialize)]
pub(crate) struct ShapefileSibling {
    /// `<shp base>.<lowercased sidecar extension>`, matching the `.shp` base name
    /// so GDAL resolves the sidecar when reading the `.shp` directly.
    name: String,
    data: Vec<u8>,
}

/// Read a shapefile's sidecar files (`.shx`, `.dbf`, `.prj`, `.cpg`, ...) sitting
/// next to the given `.shp`, so a loose `.shp` can be loaded without the user
/// selecting every component.
///
/// The JS `fs` plugin can only read paths the user explicitly picked or dropped,
/// so it cannot reach a sidecar that was not selected; this reads them directly.
/// It is scoped to shapefile sidecar extensions, so it cannot read arbitrary
/// files. The directory is matched case-insensitively (handling `.SHX`/`.DBF` and
/// mixed-case base names), and each sidecar is returned under the `.shp`'s base
/// name with a lowercased extension so the registered names line up. Missing
/// siblings are skipped; an unreadable directory yields an empty list.
pub(super) fn read_shapefile_siblings_bounded(
    path: &str,
    max_file_bytes: u64,
    max_total_bytes: u64,
) -> Result<Vec<ShapefileSibling>, String> {
    if !is_safe_absolute_path(path) || !path.to_ascii_lowercase().ends_with(".shp") {
        return Err(format!(
            "Refusing to read siblings for \"{path}\": not an absolute local shapefile path"
        ));
    }
    let canonical_shp = match fs::canonicalize(path) {
        Ok(canonical) => canonical,
        Err(_) => return Ok(Vec::new()),
    };
    let resolved_shp = canonical_shp.to_string_lossy();
    if is_unc_resolved_path(&resolved_shp)
        || !resolved_shp.to_ascii_lowercase().ends_with(".shp")
        || !canonical_shp.is_file()
    {
        return Ok(Vec::new());
    }
    let Some(canonical_parent) = canonical_shp.parent() else {
        return Ok(Vec::new());
    };
    let Some(canonical_stem) = canonical_shp.file_stem().and_then(|stem| stem.to_str()) else {
        return Ok(Vec::new());
    };
    let Some(requested_stem) = Path::new(path).file_stem().and_then(|stem| stem.to_str()) else {
        return Ok(Vec::new());
    };
    let entries = match fs::read_dir(canonical_parent) {
        Ok(entries) => entries,
        Err(_) => return Ok(Vec::new()),
    };
    let mut siblings = Vec::new();
    let mut total_bytes: u64 = 0;
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let (Some(entry_stem), Some(extension)) = (
            entry_path.file_stem().and_then(|stem| stem.to_str()),
            entry_path
                .extension()
                .and_then(|extension| extension.to_str()),
        ) else {
            continue;
        };
        if !entry_stem.eq_ignore_ascii_case(canonical_stem) {
            continue;
        }
        let extension = extension.to_ascii_lowercase();
        if !SHAPEFILE_SIDECAR_EXTENSIONS.contains(&extension.as_str()) {
            continue;
        }
        // Canonicalize each sibling and verify it remains a regular sidecar
        // file inside the shapefile's directory so symlinks cannot escape.
        let Ok(canonical_entry) = fs::canonicalize(&entry_path) else {
            continue;
        };
        let resolved_entry = canonical_entry.to_string_lossy();
        if is_unc_resolved_path(&resolved_entry)
            || !canonical_entry.starts_with(canonical_parent)
            || !canonical_entry.is_file()
        {
            continue;
        }
        let canonical_ext = canonical_entry
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase());
        if !canonical_ext
            .as_deref()
            .is_some_and(|ext| SHAPEFILE_SIDECAR_EXTENSIONS.contains(&ext))
        {
            continue;
        }
        let remaining_total = max_total_bytes.saturating_sub(total_bytes);
        let read_limit = max_file_bytes.min(remaining_total);
        match fs_util::read_file_bounded(&canonical_entry, read_limit) {
            Ok(data) => {
                total_bytes = total_bytes.saturating_add(data.len() as u64);
                siblings.push(ShapefileSibling {
                    name: format!("{requested_stem}.{extension}"),
                    data,
                });
            }
            Err(
                error @ (crate::app_error::AppError::InvalidInput(_)
                | crate::app_error::AppError::FileTooLarge { .. }),
            ) => {
                return Err(format!(
                    "Could not read shapefile sibling \"{requested_stem}.{extension}\": {error}"
                ));
            }
            Err(_) => {}
        }
    }
    Ok(siblings)
}
