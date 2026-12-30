//! Local file access outside the webview's fs scope: the path guards shared
//! across the crate (absolute, non-UNC, no traversal, vector extensions), the
//! `read_local_file`, `write_local_geojson_file`, `read_shapefile_siblings` and
//! portable-snapshot commands, GeoTIFF asset-scope grants, and Flatpak
//! drop-path checks.

mod geojson_io;
mod import_project;
mod paths;
mod project_io;
mod scope;
mod shapefile;
mod snapshot;
#[cfg(test)]
mod tests;

use tauri::Manager;
use tauri_plugin_fs::FsExt;

#[allow(unused_imports)]
pub(crate) use paths::{
    canonical_local_path_string, has_allowed_local_vector_extension, is_allowed_local_vector_path,
    is_safe_absolute_path, is_unc_resolved_path,
};
#[cfg(not(feature = "mas"))]
pub(crate) use scope::scope_allows_directory_recursively;
#[allow(unused_imports)]
pub(crate) use scope::{lexical_scope_pattern_allows_dir_recursively, unescape_tauri_scope_glob};
pub(crate) use shapefile::ShapefileSibling;

use geojson_io::{
    lock_geojson_write_path, read_local_file_bounded, write_local_geojson_file_bounded_resolved,
};
use import_project::allow_raster_asset_blocking;
use project_io::write_project_file_bounded;
use scope::{
    hidden_drop_paths, running_in_flatpak, scope_allows_lexical, unauthorized_local_paths,
};
use shapefile::read_shapefile_siblings_bounded;
use snapshot::{
    snapshot_begin_blocking, snapshot_copy_file_blocking, snapshot_discard_blocking,
    snapshot_finish_blocking, snapshot_stat_source_blocking, snapshot_write_text_blocking,
    SnapshotSourceStat, SnapshotWritten,
};

/// Maximum bytes `read_local_file` will transfer across the IPC bridge.
/// Larger vector files should stream through DuckDB or the local-vector tile protocol.
pub(crate) const MAX_LOCAL_VECTOR_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// Maximum bytes `write_local_geojson_file` will read or write when replacing a
/// local GeoJSON layer source.
const MAX_LOCAL_GEOJSON_WRITE_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum bytes of one project file, shared by `write_project_file` and
/// `read_project_file` (`project_launch.rs`) so a project that saves can
/// always be reopened from Recents or by double-click.
pub(crate) const MAX_PROJECT_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// Maximum bytes read for any single shapefile sidecar in `read_shapefile_siblings`.
const MAX_SHAPEFILE_SIBLING_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// Maximum combined bytes read across all shapefile sidecars in one call.
const MAX_SHAPEFILE_SIBLINGS_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

#[tauri::command]
pub(crate) async fn read_local_file(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_local_file_bounded(&path, MAX_LOCAL_VECTOR_FILE_BYTES)
    })
    .await
    .map_err(|error| format!("Could not read local file: {error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub(crate) async fn write_local_geojson_file(path: String, contents: String) -> Result<(), String> {
    let (_write_guard, pre_resolved) = lock_geojson_write_path(&path).await?;
    tauri::async_runtime::spawn_blocking(move || {
        write_local_geojson_file_bounded_resolved(
            &path,
            pre_resolved.as_deref(),
            &contents,
            MAX_LOCAL_GEOJSON_WRITE_BYTES,
        )
    })
    .await
    .map_err(|error| format!("Could not save to source file: {error}"))?
}

/// Atomically write a serialized `.geolibre` project for Save / Save As:
/// temporary sibling file, fsync, rename over the target.
/// Bypasses the `fs` plugin's runtime scope like `write_local_geojson_file`,
/// behind a guard that only admits absolute local project paths and never
/// replaces a `.json` file that is not already a project. See `project_io.rs`.
#[tauri::command]
pub(crate) async fn write_project_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_project_file_bounded(&path, &contents, MAX_PROJECT_FILE_BYTES)
    })
    .await
    .map_err(|error| format!("Could not save project: {error}"))?
}

/// Add one GeoTIFF to the asset-protocol scope. The filesystem and asset scopes
/// are separate in Tauri; dialogs and native drops grant the former, but
/// maplibre-gl-raster fetches through the latter for range reads. A GeoTIFF
/// referenced by an imported project (QGIS `.qgs`/`.qgz` or ArcGIS Pro
/// `.aprx`/`.mapx`) is also accepted when that project file itself is in the
/// authorized filesystem scope and the GeoTIFF either is a direct sibling in
/// the project's parent directory or is explicitly referenced by the project.
#[tauri::command]
pub(crate) async fn allow_raster_asset(
    app: tauri::AppHandle,
    path: String,
    import_project_path: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        allow_raster_asset_blocking(&app, &path, import_project_path.as_deref())
    })
    .await
    .map_err(|error| format!("Could not authorize local raster: {error}"))?
}

/// Return any local paths referenced by a saved project that are not currently
/// granted in the persisted Tauri scopes, using lexical pattern matching with
/// zero filesystem probing so out-of-scope calls never act as a file-existence
/// oracle.
#[tauri::command]
pub(crate) fn check_local_paths_authorized(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Vec<String> {
    let fs_scope = app.fs_scope();
    let asset_scope = app.asset_protocol_scope();
    unauthorized_local_paths(
        paths,
        |path| scope_allows_lexical(&fs_scope, path),
        |path| scope_allows_lexical(&asset_scope, path),
    )
}

/// Return the dropped paths the Flatpak sandbox cannot read, so the drop
/// handler can explain the sandbox instead of failing on each file. Always
/// empty outside Flatpak.
#[tauri::command]
pub(crate) async fn sandbox_hidden_drop_paths(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = app.fs_scope();
        hidden_drop_paths(paths, running_in_flatpak(), |path| scope.is_allowed(path))
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub(crate) async fn read_shapefile_siblings(path: String) -> Result<Vec<ShapefileSibling>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_shapefile_siblings_bounded(
            &path,
            MAX_SHAPEFILE_SIBLING_FILE_BYTES,
            MAX_SHAPEFILE_SIBLINGS_TOTAL_BYTES,
        )
    })
    .await
    .map_err(|error| format!("Could not read shapefile siblings: {error}"))?
}

/// Create the staging folder of a portable snapshot; see `snapshot.rs`.
#[tauri::command]
pub(crate) async fn snapshot_begin(destination_dir: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot_begin_blocking(&destination_dir))
        .await
        .map_err(|error| format!("Could not create the snapshot folder: {error}"))?
}

/// Kind and size of a file a project references, for the snapshot's plan.
#[tauri::command]
pub(crate) async fn snapshot_stat_source(path: String) -> Result<SnapshotSourceStat, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot_stat_source_blocking(&path))
        .await
        .map_err(|error| format!("Could not inspect the source file: {error}"))?
}

/// Stream one data file into the staging folder, returning its size and SHA-256.
#[tauri::command]
pub(crate) async fn snapshot_copy_file(
    staging_dir: String,
    source_path: String,
    relative_file: String,
) -> Result<SnapshotWritten, String> {
    tauri::async_runtime::spawn_blocking(move || {
        snapshot_copy_file_blocking(&staging_dir, &source_path, &relative_file)
    })
    .await
    .map_err(|error| format!("Could not copy the source file: {error}"))?
}

/// Write the snapshot's project or manifest text into the staging folder.
#[tauri::command]
pub(crate) async fn snapshot_write_text(
    staging_dir: String,
    relative_file: String,
    contents: String,
) -> Result<SnapshotWritten, String> {
    tauri::async_runtime::spawn_blocking(move || {
        snapshot_write_text_blocking(&staging_dir, &relative_file, &contents)
    })
    .await
    .map_err(|error| format!("Could not write the snapshot file: {error}"))?
}

/// Rename the staging folder to its final name; returns that path.
#[tauri::command]
pub(crate) async fn snapshot_finish(staging_dir: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot_finish_blocking(&staging_dir))
        .await
        .map_err(|error| format!("Could not finish the snapshot folder: {error}"))?
}

/// Remove an incomplete staging folder after a failed export.
#[tauri::command]
pub(crate) async fn snapshot_discard(staging_dir: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || snapshot_discard_blocking(&staging_dir))
        .await
        .map_err(|error| format!("Could not remove the incomplete snapshot folder: {error}"))?
}
