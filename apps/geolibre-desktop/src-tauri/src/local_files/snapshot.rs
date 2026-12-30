//! Portable snapshot folders (`lib/file-io/portable-snapshot.ts`): the folder
//! operations and file copies behind Project ▸ Export portable snapshot.
//!
//! The webview cannot do this itself. A project's data files are deliberately
//! outside the `fs` plugin's runtime scope (plain vector files reload through
//! the scope-free `read_local_file`, tile archives through the asset
//! protocol), and a copy over IPC would hold every file in webview memory
//! twice. So the renderer only plans the bundle; these commands create a
//! staging folder `<name>.geolibre-snapshot.partial`, stream each source file
//! into it while hashing, write the project and manifest, and rename the
//! staging folder to its final name once everything is in place. A failure
//! anywhere leaves the final name untouched, and `snapshot_discard` removes
//! the staging folder, so a bundle either exists completely or not at all.
//!
//! Guards: every path is absolute, local (never UNC) and free of `..`; the
//! destination carries the `.geolibre-snapshot` suffix and its parent exists; a
//! source is a regular file with a geodata extension the app opens from a path
//! or a known sidecar, so the command cannot copy keys or configs into a
//! folder the webview can then read back; copies land only under `data/<name>`
//! with a plain file name, and never over an existing file.

use super::paths::{
    canonical_local_path_string, has_allowed_local_vector_extension, is_safe_absolute_path,
    is_unc_resolved_path,
};
use super::shapefile::SHAPEFILE_SIDECAR_EXTENSIONS;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

/// Folder name suffix of a finished bundle (`SYNC: PORTABLE_SNAPSHOT_FOLDER_SUFFIX`).
pub(super) const SNAPSHOT_FOLDER_SUFFIX: &str = ".geolibre-snapshot";
/// Folder name suffix while the bundle is being written.
pub(super) const SNAPSHOT_STAGING_SUFFIX: &str = ".geolibre-snapshot.partial";
const SNAPSHOT_DATA_DIR: &str = "data";
/// The only files written from text: the project and the manifest.
const SNAPSHOT_TEXT_FILES: [&str; 2] = ["project.geolibre.json", "manifest.json"];
/// Geodata the app opens from a path that `RESTORABLE_VECTOR_EXTENSIONS` does
/// not list (rasters, tile archives, point clouds, zipped vectors) plus the
/// raster sidecars a bundle carries along; `.aux.xml` is matched separately.
const SNAPSHOT_EXTRA_EXTENSIONS: [&str; 11] = [
    "tif", "tiff", "geotiff", "mbtiles", "pmtiles", "las", "laz", "zip", "ovr", "tfw", "wld",
];
/// Folder-backed sources a project can reference; reported by the stat command
/// so the renderer can leave them out, never copied.
const SNAPSHOT_DIRECTORY_EXTENSIONS: [&str; 1] = ["gdb"];

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotSourceStat {
    /// `file`, `directory` or `missing`.
    pub(crate) kind: &'static str,
    /// Byte size of a file; 0 otherwise.
    pub(crate) bytes: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotWritten {
    pub(crate) bytes: u64,
    pub(crate) sha256: String,
}

fn extension_of(lower: &str) -> Option<&str> {
    lower.rsplit_once('.').map(|(_, extension)| extension)
}

/// Whether `path` names a file type a snapshot may copy.
pub(super) fn has_snapshot_source_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".aux.xml") {
        return true;
    }
    has_allowed_local_vector_extension(&lower)
        || extension_of(&lower).is_some_and(|extension| {
            SNAPSHOT_EXTRA_EXTENSIONS.contains(&extension)
                || SHAPEFILE_SIDECAR_EXTENSIONS.contains(&extension)
        })
}

fn has_snapshot_directory_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    extension_of(&lower).is_some_and(|extension| SNAPSHOT_DIRECTORY_EXTENSIONS.contains(&extension))
}

/// Whether `path` may be inspected as a snapshot source: an absolute local
/// path to a copyable file type or to a folder-backed source.
pub(super) fn is_allowed_snapshot_source_path(path: &str) -> bool {
    is_safe_absolute_path(path)
        && (has_snapshot_source_extension(path) || has_snapshot_directory_extension(path))
}

/// Whether `path` is an absolute local `<name>.geolibre-snapshot` folder path.
pub(super) fn is_allowed_snapshot_destination(path: &str) -> bool {
    if !is_safe_absolute_path(path) {
        return false;
    }
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let lower = name.to_ascii_lowercase();
            lower.ends_with(SNAPSHOT_FOLDER_SUFFIX) && lower.len() > SNAPSHOT_FOLDER_SUFFIX.len()
        })
}

fn is_allowed_snapshot_staging(path: &str) -> bool {
    is_safe_absolute_path(path)
        && path
            .to_ascii_lowercase()
            .ends_with(SNAPSHOT_STAGING_SUFFIX)
}

/// A single plain file name: no separators, no traversal, not hidden, no
/// control characters.
fn is_plain_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control)
}

fn canonical_existing_dir(path: &Path, what: &str) -> Result<PathBuf, String> {
    let shown = path.display();
    let canonical = fs::canonicalize(path)
        .map_err(|error| format!("Could not open the {what} \"{shown}\": {error}"))?;
    if is_unc_resolved_path(&canonical.to_string_lossy()) {
        return Err(format!(
            "Refusing to use the {what} \"{shown}\": resolves to a network path"
        ));
    }
    if !canonical.is_dir() {
        return Err(format!("Refusing to use the {what} \"{shown}\": not a folder"));
    }
    Ok(canonical)
}

/// The canonical staging folder, which must still carry the staging suffix
/// after symlinks are resolved so a planted link cannot redirect the writes.
fn resolve_staging_dir(staging_dir: &str) -> Result<PathBuf, String> {
    if !is_allowed_snapshot_staging(staging_dir) {
        return Err(format!(
            "Refusing to use \"{staging_dir}\": not a snapshot staging folder"
        ));
    }
    let canonical = canonical_existing_dir(Path::new(staging_dir), "snapshot staging folder")?;
    if !canonical
        .to_string_lossy()
        .to_ascii_lowercase()
        .ends_with(SNAPSHOT_STAGING_SUFFIX)
    {
        return Err(format!(
            "Refusing to use \"{staging_dir}\": resolves outside a snapshot staging folder"
        ));
    }
    Ok(canonical)
}

/// Create `<destination_dir>.partial` with its `data/` folder; returns the
/// staging folder's canonical path. Refuses when the destination or a
/// leftover staging folder exists.
pub(super) fn snapshot_begin_blocking(destination_dir: &str) -> Result<String, String> {
    if !is_allowed_snapshot_destination(destination_dir) {
        return Err(format!(
            "Refusing to create \"{destination_dir}\": not an absolute local {SNAPSHOT_FOLDER_SUFFIX} folder path"
        ));
    }
    let requested = Path::new(destination_dir);
    let name = requested
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("Refusing to create \"{destination_dir}\": no folder name"))?;
    let parent = requested
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .ok_or_else(|| format!("Refusing to create \"{destination_dir}\": no parent folder"))?;
    let parent = canonical_existing_dir(parent, "destination folder")?;
    let final_dir = parent.join(name);
    if final_dir.symlink_metadata().is_ok() {
        return Err(format!(
            "Destination already exists: {}",
            final_dir.display()
        ));
    }
    let staging = parent.join(format!("{name}.partial"));
    if staging.symlink_metadata().is_ok() {
        return Err(format!(
            "A leftover folder from an earlier attempt is in the way: {}",
            staging.display()
        ));
    }
    fs::create_dir(&staging)
        .map_err(|error| format!("Could not create the snapshot folder: {error}"))?;
    if let Err(error) = fs::create_dir(staging.join(SNAPSHOT_DATA_DIR)) {
        let _ = fs::remove_dir(&staging);
        return Err(format!("Could not create the snapshot folder: {error}"));
    }
    canonical_local_path_string(&staging)
}

/// Kind and size of a source the project references, without reading it.
pub(super) fn snapshot_stat_source_blocking(path: &str) -> Result<SnapshotSourceStat, String> {
    if !is_allowed_snapshot_source_path(path) {
        return Err(format!(
            "Refusing to inspect \"{path}\": not a local geodata path"
        ));
    }
    match fs::metadata(path) {
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(SnapshotSourceStat {
                kind: "missing",
                bytes: 0,
            })
        }
        Err(error) => Err(format!("Could not inspect \"{path}\": {error}")),
        Ok(metadata) if metadata.is_dir() => Ok(SnapshotSourceStat {
            kind: "directory",
            bytes: 0,
        }),
        Ok(metadata) if metadata.is_file() => Ok(SnapshotSourceStat {
            kind: "file",
            bytes: metadata.len(),
        }),
        Ok(_) => Err(format!("Refusing to inspect \"{path}\": not a regular file")),
    }
}

fn resolve_data_target(staging: &Path, relative_file: &str) -> Result<PathBuf, String> {
    let name = relative_file
        .strip_prefix("data/")
        .filter(|name| is_plain_file_name(name))
        .ok_or_else(|| {
            format!(
                "Refusing to write \"{relative_file}\": a snapshot data file is {SNAPSHOT_DATA_DIR}/<name>"
            )
        })?;
    Ok(staging.join(SNAPSHOT_DATA_DIR).join(name))
}

pub(super) fn hex(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn stream_copy_hashing(source: &mut File, out: &mut File) -> io::Result<SnapshotWritten> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut bytes = 0u64;
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        out.write_all(&buffer[..read])?;
        bytes += read as u64;
    }
    out.sync_all()?;
    Ok(SnapshotWritten {
        bytes,
        sha256: hex(&hasher.finalize()),
    })
}

fn create_new_file(target: &Path) -> Result<File, String> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(|error| format!("Could not create \"{}\": {error}", target.display()))
}

/// Stream one source file into `<staging>/data/<name>`, hashing on the way.
/// The target is created new (never replaced) and removed again on failure.
pub(super) fn snapshot_copy_file_blocking(
    staging_dir: &str,
    source_path: &str,
    relative_file: &str,
) -> Result<SnapshotWritten, String> {
    let staging = resolve_staging_dir(staging_dir)?;
    let target = resolve_data_target(&staging, relative_file)?;
    if !is_safe_absolute_path(source_path) || !has_snapshot_source_extension(source_path) {
        return Err(format!(
            "Refusing to copy \"{source_path}\": not a local geodata file path"
        ));
    }
    let canonical = fs::canonicalize(source_path)
        .map_err(|error| format!("Could not read \"{source_path}\": {error}"))?;
    let resolved = canonical.to_string_lossy();
    if is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to copy \"{source_path}\": resolves to a network path"
        ));
    }
    if !has_snapshot_source_extension(&resolved) {
        return Err(format!(
            "Refusing to copy \"{source_path}\": resolves to a file of another type"
        ));
    }
    if canonical.starts_with(&staging) {
        return Err(format!(
            "Refusing to copy \"{source_path}\": it is inside the snapshot folder"
        ));
    }
    let mut source =
        File::open(&canonical).map_err(|error| format!("Could not read \"{source_path}\": {error}"))?;
    let metadata = source
        .metadata()
        .map_err(|error| format!("Could not read \"{source_path}\": {error}"))?;
    if !metadata.is_file() {
        return Err(format!("Refusing to copy \"{source_path}\": not a file"));
    }
    let mut out = create_new_file(&target)?;
    let result = stream_copy_hashing(&mut source, &mut out);
    // Close the handle before a removal (required on Windows).
    drop(out);
    result.map_err(|error| {
        let _ = fs::remove_file(&target);
        format!("Could not copy \"{source_path}\": {error}")
    })
}

/// Write the project or the manifest into the staging folder (created new).
pub(super) fn snapshot_write_text_blocking(
    staging_dir: &str,
    relative_file: &str,
    contents: &str,
) -> Result<SnapshotWritten, String> {
    let staging = resolve_staging_dir(staging_dir)?;
    if !SNAPSHOT_TEXT_FILES.contains(&relative_file) {
        return Err(format!(
            "Refusing to write \"{relative_file}\": only the project and manifest are written as text"
        ));
    }
    let target = staging.join(relative_file);
    let mut out = create_new_file(&target)?;
    let result = out.write_all(contents.as_bytes()).and_then(|()| out.sync_all());
    drop(out);
    if let Err(error) = result {
        let _ = fs::remove_file(&target);
        return Err(format!("Could not write \"{relative_file}\": {error}"));
    }
    Ok(SnapshotWritten {
        bytes: contents.len() as u64,
        sha256: hex(&Sha256::digest(contents.as_bytes())),
    })
}

/// Rename the staging folder to its final `.geolibre-snapshot` name.
pub(super) fn snapshot_finish_blocking(staging_dir: &str) -> Result<String, String> {
    let staging = resolve_staging_dir(staging_dir)?;
    let name = staging
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_suffix(".partial"))
        .ok_or_else(|| format!("Refusing to finish \"{staging_dir}\": not a staging folder"))?;
    let final_dir = staging.with_file_name(name);
    if final_dir.symlink_metadata().is_ok() {
        return Err(format!(
            "Destination already exists: {}",
            final_dir.display()
        ));
    }
    fs::rename(&staging, &final_dir)
        .map_err(|error| format!("Could not finish the snapshot folder: {error}"))?;
    canonical_local_path_string(&final_dir)
}

/// Remove a staging folder and everything in it after a failed export.
pub(super) fn snapshot_discard_blocking(staging_dir: &str) -> Result<(), String> {
    let staging = resolve_staging_dir(staging_dir)?;
    fs::remove_dir_all(&staging)
        .map_err(|error| format!("Could not remove the incomplete snapshot folder: {error}"))
}
