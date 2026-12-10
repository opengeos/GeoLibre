//! Image selection without persistent scope grants: the native image picker,
//! the one-shot allowlist `read_selected_image` consumes, and the startup
//! cleanup of legacy per-image grants in the persisted-scope files.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const PERSISTED_SCOPE_FILES: [&str; 2] = [".persisted-scope", ".persisted-scope-asset"];
const REVOKED_SCOPES_FILE: &str = "revoked-scopes.json";
const PERSISTED_PHOTO_EXTENSIONS: [&str; 6] = [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif"];
const IMAGE_PICKER_EXTENSIONS: [&str; 8] =
    ["jpg", "jpeg", "png", "webp", "heic", "heif", "tif", "tiff"];
/// Maximum bytes `read_selected_image` will transfer across the IPC bridge.
const MAX_SELECTED_IMAGE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
struct PersistedScopeState {
    allowed_paths: Vec<String>,
    forbidden_patterns: Vec<String>,
}

#[derive(Default)]
pub(crate) struct SelectedImagePaths(Mutex<HashSet<PathBuf>>);

fn is_persisted_image_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    PERSISTED_PHOTO_EXTENSIONS
        .iter()
        .any(|extension| lower.ends_with(extension))
}

fn is_image_picker_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            IMAGE_PICKER_EXTENSIONS
                .iter()
                .any(|allowed| extension.eq_ignore_ascii_case(allowed))
        })
}

/// Normalize a path or persisted-scope glob pattern so directory grants (such
/// as `/data/folder/**`, `/data/folder/*`, or `\\?\C:\data\folder\**`) can be
/// matched reliably against revoked folder paths.
fn normalize_scope_entry(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = rest.to_string();
    }
    loop {
        if let Some(stripped) = normalized.strip_suffix("/**") {
            normalized = stripped.to_string();
        } else if let Some(stripped) = normalized.strip_suffix("/*") {
            normalized = stripped.to_string();
        } else if normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        } else {
            break;
        }
    }
    #[cfg(windows)]
    {
        normalized.make_ascii_lowercase();
    }
    normalized
}

fn scope_entry_matches_revoked(allowed: &str, revoked_normalized: &str) -> bool {
    if revoked_normalized.is_empty() {
        return false;
    }
    let allowed_norm = normalize_scope_entry(allowed);
    if allowed_norm == revoked_normalized {
        return true;
    }
    if revoked_normalized == "/" {
        return allowed_norm.starts_with('/');
    }
    allowed_norm
        .strip_prefix(revoked_normalized)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn read_revoked_scopes_in_dir(app_data_dir: &Path) -> Result<Vec<String>, String> {
    let path = app_data_dir.join(REVOKED_SCOPES_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Could not read {}: {error}", path.display())),
    };
    serde_json::from_slice::<Vec<String>>(&bytes)
        .map_err(|error| format!("Could not parse {}: {error}", path.display()))
}

fn write_revoked_scopes_in_dir(app_data_dir: &Path, paths: &[String]) -> Result<(), String> {
    let path = app_data_dir.join(REVOKED_SCOPES_FILE);
    let json = serde_json::to_vec_pretty(paths)
        .map_err(|error| format!("Could not serialize revoked scopes: {error}"))?;
    crate::fs_util::write_file_atomic(
        &path,
        &json,
        crate::fs_util::AtomicWriteOptions {
            create_parents: true,
            owner_only_unix: true,
            sync: true,
            preserve_permissions: None,
        },
    )
    .map_err(|error| format!("Could not persist revoked scopes: {error}"))
}

fn collect_normalized_variants(path: &str) -> Vec<String> {
    let mut variants = Vec::new();
    let raw_norm = normalize_scope_entry(path);
    if !raw_norm.is_empty() {
        variants.push(raw_norm);
    }
    if let Ok(canonical) = fs::canonicalize(path) {
        let canonical_norm = normalize_scope_entry(&canonical.to_string_lossy());
        if !canonical_norm.is_empty() && !variants.contains(&canonical_norm) {
            variants.push(canonical_norm);
        }
    }
    variants
}

fn record_revoked_scope_in_dir(app_data_dir: &Path, path: &str) -> Result<(), String> {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return Ok(());
    }
    let mut revoked = read_revoked_scopes_in_dir(app_data_dir)?;
    let mut changed = false;
    for variant in variants {
        if !revoked.contains(&variant) {
            revoked.push(variant);
            changed = true;
        }
    }
    if changed {
        revoked.sort();
        write_revoked_scopes_in_dir(app_data_dir, &revoked)?;
    }
    prune_persisted_image_scopes_in_dir(app_data_dir);
    Ok(())
}

pub(crate) fn clear_revoked_scope_in_dir(app_data_dir: &Path, path: &str) -> Result<(), String> {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return Ok(());
    }
    let mut revoked = read_revoked_scopes_in_dir(app_data_dir)?;
    let original_len = revoked.len();
    // Only clear revocations at or under the newly pinned path (`entry` within
    // `v`). Re-pinning a child folder must never clear a revocation recorded
    // for an ancestor folder.
    revoked.retain(|entry| {
        !variants
            .iter()
            .any(|v| scope_entry_matches_revoked(entry, v))
    });
    if revoked.len() != original_len {
        write_revoked_scopes_in_dir(app_data_dir, &revoked)?;
    }
    Ok(())
}

/// Remove legacy per-image grants and any user-revoked paths before
/// persisted-scope synchronously replays them at startup.
pub(crate) fn prune_persisted_image_scopes(app: &tauri::AppHandle) {
    let Ok(app_data_dir) = app.path().app_data_dir() else {
        return;
    };
    prune_persisted_image_scopes_in_dir(&app_data_dir);
}

fn prune_persisted_image_scopes_in_dir(app_data_dir: &Path) {
    let revoked = match read_revoked_scopes_in_dir(app_data_dir) {
        Ok(list) => Some(list),
        Err(error) => {
            eprintln!(
                "GeoLibre: {error}; failing closed by clearing persisted scope grants for this launch."
            );
            None
        }
    };
    for file_name in PERSISTED_SCOPE_FILES {
        let path = app_data_dir.join(file_name);
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(mut state) = bincode::deserialize::<PersistedScopeState>(&bytes) else {
            continue;
        };
        let original_len = state.allowed_paths.len();
        match revoked.as_deref() {
            Some(revoked_list) => {
                state.allowed_paths.retain(|allowed| {
                    if is_persisted_image_file(allowed) {
                        return false;
                    }
                    !revoked_list
                        .iter()
                        .any(|rev| scope_entry_matches_revoked(allowed, rev))
                });
            }
            // Fail closed when the revocation registry is corrupt or unreadable
            // so previously revoked paths are never silently re-granted.
            None => {
                state.allowed_paths.clear();
            }
        }
        if state.allowed_paths.len() == original_len {
            continue;
        }
        if let Ok(compacted) = bincode::serialize(&state) {
            let _ = crate::fs_util::write_file_atomic(
                &path,
                &compacted,
                crate::fs_util::AtomicWriteOptions {
                    create_parents: false,
                    owner_only_unix: true,
                    sync: true,
                    preserve_permissions: None,
                },
            );
        }
    }
}

/// Record `path` as revoked in `<app_data_dir>/revoked-scopes.json` and strip
/// matching grants from `.persisted-scope` and `.persisted-scope-asset` so an
/// unpinned folder is not re-granted on the next launch.
#[tauri::command]
pub(crate) async fn revoke_persisted_scope_path(
    app: tauri::AppHandle,
    path: String,
) -> Result<(), String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || record_revoked_scope_in_dir(&app_data_dir, &path))
        .await
        .map_err(|error| format!("Could not revoke persisted scope path: {error}"))?
}

/// Clear `path` from `<app_data_dir>/revoked-scopes.json` when the user
/// explicitly re-pins or re-authorizes that folder.
#[tauri::command]
pub(crate) async fn unrevoke_persisted_scope_path(
    app: tauri::AppHandle,
    path: String,
) -> Result<(), String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || clear_revoked_scope_in_dir(&app_data_dir, &path))
        .await
        .map_err(|error| format!("Could not clear revoked scope path: {error}"))?
}

/// Pick images without adding them to Tauri's filesystem or asset scopes. The
/// returned paths enter a short-lived native allowlist and can only be consumed
/// by `read_selected_image`.
#[tauri::command]
pub(crate) async fn pick_image_paths(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dialog_app = app.clone();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .add_filter("Images", &IMAGE_PICKER_EXTENSIONS)
            .blocking_pick_files()
    })
    .await
    .map_err(|error| format!("Could not open the image picker: {error}"))?
    .unwrap_or_default();

    let mut paths = Vec::with_capacity(selected.len());
    for file in selected {
        let path = file
            .into_path()
            .map_err(|error| format!("Could not resolve a selected image path: {error}"))?;
        if is_image_picker_path(&path) {
            paths.push(path);
        }
    }
    app.state::<SelectedImagePaths>()
        .0
        .lock()
        .map_err(|_| "Could not lock the selected-image allowlist".to_string())?
        .extend(paths.iter().cloned());
    Ok(paths
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect())
}

fn read_selected_image_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    crate::fs_util::read_file_bounded(path, max_bytes)
        .map_err(|error| format!("Could not read selected image: {error}"))
}

/// Read one image explicitly selected by `pick_image_paths`, then remove its
/// path from the allowlist. This avoids both persistent grants and access to
/// unselected sibling files.
#[tauri::command]
pub(crate) async fn read_selected_image(
    app: tauri::AppHandle,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let path = PathBuf::from(path);
    let selected = app.state::<SelectedImagePaths>();
    {
        let mut allowed = selected
            .0
            .lock()
            .map_err(|_| "Could not lock the selected-image allowlist".to_string())?;
        if !allowed.remove(&path) {
            return Err("Refusing to read an image that was not selected".to_string());
        }
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_selected_image_bounded(&path, MAX_SELECTED_IMAGE_BYTES)
    })
    .await
    .map_err(|error| format!("Could not read selected image: {error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::{is_image_picker_path, is_persisted_image_file};

    #[test]
    fn recognizes_only_persisted_image_file_grants() {
        assert!(is_persisted_image_file(
            r"\\?\UNC\server\drone photos\IMG_0042.JPEG"
        ));
        // TIFF grants may belong to persistent GeoTIFF raster layers, so the
        // startup migration must leave them intact even though the photo
        // importer also accepts TIFF images.
        assert!(!is_persisted_image_file(r"X:\survey\ortho.tif"));
        // Directory patterns must survive even when their names contain an
        // image-looking segment, as must unrelated project and vector grants.
        assert!(!is_persisted_image_file(r"X:\survey\photos\**"));
        assert!(!is_persisted_image_file(r"X:\survey\map.geolibre"));
        assert!(!is_persisted_image_file(r"X:\survey\points.geojson"));
    }

    #[test]
    fn native_image_picker_rejects_paths_outside_its_filter() {
        assert!(is_image_picker_path(std::path::Path::new(
            r"X:\survey\PHOTO.JPEG"
        )));
        assert!(is_image_picker_path(std::path::Path::new(
            r"X:\survey\ortho.tiff"
        )));
        assert!(!is_image_picker_path(std::path::Path::new(
            r"X:\survey\notes.txt"
        )));
    }

    #[test]
    fn prunes_persisted_scope_atomically_without_leaving_temp_files() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-atomic");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec![
                "/photos/IMG_0001.jpg".to_string(),
                "/projects/map.geolibre".to_string(),
                "/rasters/dem.tif".to_string(),
            ],
            forbidden_patterns: vec!["/secret/**".to_string()],
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        super::prune_persisted_image_scopes_in_dir(dir.path());

        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert_eq!(
            updated.allowed_paths,
            vec![
                "/projects/map.geolibre".to_string(),
                "/rasters/dem.tif".to_string(),
            ]
        );
        assert_eq!(updated.forbidden_patterns, vec!["/secret/**".to_string()]);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn selected_image_read_enforces_size_cap() {
        let dir = crate::test_support::ScratchDir::new("selected-image-cap");
        let photo = dir.path().join("photo.jpg");
        std::fs::write(&photo, b"0123456789").unwrap();

        assert_eq!(
            super::read_selected_image_bounded(&photo, 10).unwrap(),
            b"0123456789"
        );
        let err = super::read_selected_image_bounded(&photo, 9).unwrap_err();
        assert!(err.contains("size limit"), "{err}");
    }

    #[test]
    fn revokes_and_unrevokes_persisted_scope_paths_without_affecting_siblings() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-revoke");
        let scope_path = dir.path().join(".persisted-scope");
        let asset_scope_path = dir.path().join(".persisted-scope-asset");

        let initial = super::PersistedScopeState {
            allowed_paths: vec![
                "/data/surveys/**".to_string(),
                "/data/surveys/sub/ortho.tif".to_string(),
                "/data/surveys-2026/**".to_string(),
                "/projects/map.geolibre".to_string(),
            ],
            forbidden_patterns: Vec::new(),
        };
        let encoded = bincode::serialize(&initial).unwrap();
        std::fs::write(&scope_path, &encoded).unwrap();
        std::fs::write(&asset_scope_path, &encoded).unwrap();

        super::record_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();

        for file in [&scope_path, &asset_scope_path] {
            let updated: super::PersistedScopeState =
                bincode::deserialize(&std::fs::read(file).unwrap()).unwrap();
            assert_eq!(
                updated.allowed_paths,
                vec![
                    "/data/surveys-2026/**".to_string(),
                    "/projects/map.geolibre".to_string(),
                ]
            );
        }

        // Re-pinning clears the revocation entry so a newly persisted grant survives startup.
        super::clear_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();
        std::fs::write(&scope_path, &encoded).unwrap();
        super::prune_persisted_image_scopes_in_dir(dir.path());
        let restored: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(restored
            .allowed_paths
            .contains(&"/data/surveys/**".to_string()));
    }

    #[test]
    fn repinning_child_folder_does_not_clear_ancestor_revocation() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-child-repin");
        let scope_path = dir.path().join(".persisted-scope");

        super::record_revoked_scope_in_dir(dir.path(), "/data").unwrap();
        // Re-pinning a child folder must NOT remove the revocation of `/data`.
        super::clear_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();

        let state = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string(), "/projects/map.geolibre".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&state).unwrap()).unwrap();

        super::prune_persisted_image_scopes_in_dir(dir.path());
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert_eq!(
            updated.allowed_paths,
            vec!["/projects/map.geolibre".to_string()]
        );

        // Re-pinning the ancestor `/data` itself DOES clear child revocations.
        super::record_revoked_scope_in_dir(dir.path(), "/data/sub").unwrap();
        super::clear_revoked_scope_in_dir(dir.path(), "/data").unwrap();
        assert!(super::read_revoked_scopes_in_dir(dir.path())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn corrupt_revoked_scopes_file_fails_closed() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-corrupt");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec![
                "/data/surveys/**".to_string(),
                "/projects/map.geolibre".to_string(),
            ],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();
        std::fs::write(dir.path().join(super::REVOKED_SCOPES_FILE), b"{not-json").unwrap();

        assert!(super::read_revoked_scopes_in_dir(dir.path()).is_err());

        super::prune_persisted_image_scopes_in_dir(dir.path());
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(
            updated.allowed_paths.is_empty(),
            "corrupt revocation registry must fail closed and clear persisted grants"
        );
    }
}
