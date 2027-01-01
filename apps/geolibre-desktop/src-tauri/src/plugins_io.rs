//! External plugin I/O: installing, listing and uninstalling packaged plugin
//! archives, scanning plugin directories for bundles, and serving a loaded
//! bundle's assets. The Mac App Store build compiles all of it out and keeps
//! stub commands with the same names and signatures.

#[cfg(not(feature = "mas"))]
use crate::local_files::{is_safe_absolute_path, is_unc_resolved_path};
use serde::{Deserialize, Serialize};
#[cfg(not(feature = "mas"))]
use std::collections::HashSet;
#[cfg(not(feature = "mas"))]
use std::fs;
#[cfg(not(feature = "mas"))]
use std::fs::File;
#[cfg(not(feature = "mas"))]
use std::io::Read;
#[cfg(not(feature = "mas"))]
use std::path::{Path, PathBuf};
#[cfg(not(feature = "mas"))]
use std::sync::Mutex;
#[cfg(not(feature = "mas"))]
use tauri::Manager;
#[cfg(not(feature = "mas"))]
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
#[cfg(not(feature = "mas"))]
use tauri_plugin_fs::FsExt;

/// Canonical paths of the plugin bundles (zip archives or directories) that
/// the most recent `load_external_plugin_bundles` scan loaded. The asset read
/// accepts only these sources, so the webview cannot widen the readable set by
/// naming its own roots: a scan registers only bundles that carry a valid
/// `plugin.json`, never an arbitrary directory such as `$HOME`.
#[cfg(not(feature = "mas"))]
#[derive(Default)]
pub(crate) struct LoadedPluginBundles(Mutex<HashSet<PathBuf>>);

#[cfg(not(feature = "mas"))]
impl LoadedPluginBundles {
    /// Replace the recorded set with the canonical form of `sources`. Sources
    /// that no longer resolve are dropped.
    fn replace<I, S>(&self, sources: I)
    where
        I: IntoIterator<Item = S>,
        S: AsRef<Path>,
    {
        let canonical = sources
            .into_iter()
            .filter_map(|source| source.as_ref().canonicalize().ok())
            .collect::<HashSet<_>>();
        *self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = canonical;
    }

    /// The canonical path of `source` when it is a recorded bundle, else None.
    fn canonical_known_source(&self, source: &Path) -> Option<PathBuf> {
        let canonical = source.canonicalize().ok()?;
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains(&canonical)
            .then_some(canonical)
    }
}

pub(crate) const MAX_PLUGIN_ENTRY_BYTES: u64 = 50 * 1024 * 1024;

fn deserialize_optional_non_null_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    String::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalPluginManifest {
    id: String,
    name: String,
    version: String,
    entry: String,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_non_null_string",
        skip_serializing_if = "Option::is_none"
    )]
    plugin_api_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    permissions: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capabilities: Option<Vec<String>>,
    // Not read here: passed on for the web side, which validates them.
    #[serde(skip_serializing_if = "Option::is_none")]
    engines: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    assistant: Option<serde_json::Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledExternalPluginArchive {
    id: String,
    name: String,
    version: String,
    archive_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    capabilities: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalPluginBundle {
    archive_name: String,
    manifest: ExternalPluginManifest,
    entry_source: String,
    style_source: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalPluginBundleError {
    archive_name: String,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalPluginBundleLoadResult {
    plugins_directories: Vec<String>,
    bundles: Vec<ExternalPluginBundle>,
    errors: Vec<ExternalPluginBundleError>,
}

/// Install a packaged plugin from a local `.zip` archive into GeoLibre's
/// app-data `plugins/` directory so it persists across restarts and is picked up
/// by the regular plugin scan. The archive is validated first (parsing
/// `plugin.json`, enforcing the manifest rules, and confirming the entry and
/// optional style are present and within the size limit), so only a loadable
/// plugin lands in the plugins directory. Returns the installed plugin id.
#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn install_external_plugin_archive(
    app: tauri::AppHandle,
    source_path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        install_external_plugin_archive_blocking(&app, source_path)
    })
    .await
    .map_err(|error| format!("Plugin install task failed: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn install_external_plugin_archive_blocking(
    app: &tauri::AppHandle,
    source_path: String,
) -> Result<String, String> {
    let plugins_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?
        .join("plugins");
    let scope = app.fs_scope();
    let canonical_plugins_dir = fs::canonicalize(&plugins_dir).ok();
    install_external_plugin_archive_to_dir_checked(
        &source_path,
        &plugins_dir,
        |canonical| {
            scope.is_allowed(canonical)
                || canonical_plugins_dir
                    .as_ref()
                    .is_some_and(|dir| canonical.starts_with(dir))
        },
        crate::deployment::check_machine_plugin_policy,
    )
}

#[cfg(all(test, not(feature = "mas")))]
fn install_external_plugin_archive_to_dir(
    source_path: &str,
    plugins_dir: &Path,
) -> Result<String, String> {
    install_external_plugin_archive_to_dir_checked(source_path, plugins_dir, |_| true, |_| Ok(()))
}

/// Read and validate only `plugin.json` from a local `.zip` archive so the
/// host can verify `pluginApiVersion` before overwriting an existing plugin on
/// disk, without reading the entire archive into JS memory.
#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn read_external_plugin_archive_manifest(
    app: tauri::AppHandle,
    source_path: String,
) -> Result<ExternalPluginManifest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_external_plugin_archive_manifest_blocking(&app, source_path)
    })
    .await
    .map_err(|error| format!("Plugin manifest read task failed: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn read_external_plugin_archive_manifest_blocking(
    app: &tauri::AppHandle,
    source_path: String,
) -> Result<ExternalPluginManifest, String> {
    let plugins_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?
        .join("plugins");
    let scope = app.fs_scope();
    let canonical_plugins_dir = fs::canonicalize(&plugins_dir).ok();
    read_external_plugin_archive_manifest_checked(&source_path, |canonical| {
        scope.is_allowed(canonical)
            || canonical_plugins_dir
                .as_ref()
                .is_some_and(|dir| canonical.starts_with(dir))
    })
}

#[cfg(not(feature = "mas"))]
fn resolve_checked_archive_path(
    source_path: &str,
    is_allowed_path: impl Fn(&Path) -> bool,
) -> Result<PathBuf, String> {
    if !is_safe_absolute_path(source_path) {
        return Err(format!(
            "Refusing to install \"{source_path}\": plugin path must be an absolute local path"
        ));
    }
    let source = PathBuf::from(source_path);
    if !is_zip_path(&source) {
        return Err("Plugin file must be a .zip archive".to_string());
    }
    let canonical_source = fs::canonicalize(&source)
        .map_err(|error| format!("Could not resolve plugin archive: {error}"))?;
    let resolved = canonical_source.to_string_lossy();
    if is_unc_resolved_path(&resolved)
        || !is_zip_path(&canonical_source)
        || !canonical_source.is_file()
    {
        return Err("Plugin file must resolve to a local .zip archive".to_string());
    }
    if !is_allowed_path(&canonical_source) {
        return Err(format!(
            "Refusing to install \"{source_path}\": plugin archive is outside the authorized filesystem scope"
        ));
    }
    Ok(canonical_source)
}

#[cfg(not(feature = "mas"))]
fn read_external_plugin_archive_manifest_checked(
    source_path: &str,
    is_allowed_path: impl Fn(&Path) -> bool,
) -> Result<ExternalPluginManifest, String> {
    let canonical_source = resolve_checked_archive_path(source_path, is_allowed_path)?;
    read_plugin_archive_manifest(&canonical_source)
}

#[cfg(not(feature = "mas"))]
fn install_external_plugin_archive_to_dir_checked(
    source_path: &str,
    plugins_dir: &Path,
    is_allowed_path: impl Fn(&Path) -> bool,
    check_policy: impl Fn(Option<&str>) -> Result<(), String>,
) -> Result<String, String> {
    check_policy(None)?;
    let canonical_source = resolve_checked_archive_path(source_path, is_allowed_path)?;

    // Validate the archive up front by loading it the same way the startup scan
    // does; this rejects a malformed manifest, a missing/oversized entry, or an
    // unsafe asset path before any file is written.
    let bundle = load_external_plugin_archive(&canonical_source, source_path)?;
    let plugin_id = bundle.manifest.id;
    check_policy(Some(&plugin_id))?;

    fs::create_dir_all(plugins_dir)
        .map_err(|error| format!("Could not create plugins directory: {error}"))?;

    let archive_name = plugin_archive_file_name(&plugin_id);
    let destination = plugins_dir.join(&archive_name);

    // Reinstalling from a file already inside the plugins directory (e.g. the
    // user re-selects the installed copy) would otherwise truncate the source
    // mid-copy. Treat the no-op copy as a successful install.
    let same_file = destination
        .canonicalize()
        .ok()
        .is_some_and(|to| canonical_source == to);
    if !same_file {
        crate::fs_util::copy_file_atomic(
            &canonical_source,
            &destination,
            crate::fs_util::AtomicWriteOptions {
                create_parents: false,
                owner_only_unix: true,
                sync: true,
                preserve_permissions: None,
            },
        )
        .map_err(|error| format!("Could not install plugin archive: {error}"))?;
    }

    // If an earlier version stored this plugin under the legacy filename
    // mapping (for example `CON.zip` before reserved device-name prefixing or
    // `trailing..zip` before trailing-dot stripping), remove the stale file
    // only after the new install succeeds and its manifest confirms the same ID.
    let legacy_name = legacy_plugin_archive_file_name(&plugin_id);
    if legacy_name != archive_name {
        cleanup_legacy_plugin_archive(plugins_dir, &destination, &legacy_name, &plugin_id);
    }

    Ok(plugin_id)
}

#[cfg(not(feature = "mas"))]
fn cleanup_legacy_plugin_archive(
    plugins_dir: &Path,
    destination: &Path,
    legacy_name: &str,
    expected_plugin_id: &str,
) {
    let legacy_path = plugins_dir.join(legacy_name);
    let Ok(canonical_dir) = fs::canonicalize(plugins_dir) else {
        return;
    };
    let Ok(canonical_legacy) = fs::canonicalize(&legacy_path) else {
        return;
    };
    if !canonical_legacy.starts_with(&canonical_dir)
        || !canonical_legacy.is_file()
        || !is_zip_path(&canonical_legacy)
    {
        return;
    }
    if destination
        .canonicalize()
        .ok()
        .is_some_and(|canonical_dest| canonical_dest == canonical_legacy)
    {
        return;
    }
    if let Ok(manifest) = read_plugin_archive_manifest(&canonical_legacy) {
        if manifest.id == expected_plugin_id {
            let _ = fs::remove_file(&canonical_legacy);
        }
    }
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn list_installed_plugin_archives(
    app: tauri::AppHandle,
) -> Result<Vec<InstalledExternalPluginArchive>, String> {
    tauri::async_runtime::spawn_blocking(move || list_installed_plugin_archives_blocking(&app))
        .await
        .map_err(|error| format!("Plugin archive list task failed: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn list_installed_plugin_archives_blocking(
    app: &tauri::AppHandle,
) -> Result<Vec<InstalledExternalPluginArchive>, String> {
    let plugins_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?
        .join("plugins");
    list_plugin_archives_in_dir(&plugins_dir)
}

/// Describe each plugin archive in `plugins_dir` from its manifest alone. An
/// archive whose entry or style is missing or unreadable is still listed, so
/// the user can uninstall it.
#[cfg(not(feature = "mas"))]
fn list_plugin_archives_in_dir(
    plugins_dir: &Path,
) -> Result<Vec<InstalledExternalPluginArchive>, String> {
    if !plugins_dir.exists() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(plugins_dir)
        .map_err(|error| format!("Could not read plugins directory: {error}"))?;
    let mut installed = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() || !is_zip_path(&path) {
            continue;
        }
        // Use the bare file name as a readable display label for the Manage Plugins UI;
        // `scan_external_plugin_directory` separately records the canonical absolute path
        // as the collision-free source key used for exact-match uninstall and asset reads.
        let archive_name = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| path.to_string_lossy().to_string());
        if let Ok(manifest) = read_plugin_archive_manifest(&path) {
            let capabilities = manifest.capabilities.map(|caps| {
                caps.into_iter()
                    .filter(|cap| {
                        matches!(
                            cap.as_str(),
                            "network" | "filesystem" | "sidecar" | "mapWrite" | "ui"
                        )
                    })
                    .collect()
            });
            installed.push(InstalledExternalPluginArchive {
                id: manifest.id,
                name: manifest.name,
                version: manifest.version,
                archive_name,
                capabilities,
            });
        }
    }
    installed.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.id.cmp(&b.id))
    });
    Ok(installed)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UninstallExternalPluginArchiveResult {
    removed_paths: Vec<String>,
    plugins_dir: String,
    error: Option<String>,
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn uninstall_external_plugin_archive(
    app: tauri::AppHandle,
    plugin_id: String,
) -> Result<UninstallExternalPluginArchiveResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        uninstall_external_plugin_archive_blocking(&app, &plugin_id)
    })
    .await
    .map_err(|error| format!("Plugin uninstall task failed: {error}"))?
}

/// The archives in `plugins_dir` whose manifest declares `plugin_id`.
#[cfg(not(feature = "mas"))]
fn plugin_archives_with_id(plugins_dir: &Path, plugin_id: &str) -> Vec<PathBuf> {
    let mut targets: Vec<PathBuf> = Vec::new();
    let mut seen_canonical: HashSet<PathBuf> = HashSet::new();
    let direct = plugins_dir.join(plugin_archive_file_name(plugin_id));
    if direct.is_file() {
        if let Ok(manifest) = read_plugin_archive_manifest(&direct) {
            if manifest.id == plugin_id {
                if let Ok(canonical) = fs::canonicalize(&direct) {
                    if seen_canonical.insert(canonical) {
                        targets.push(direct);
                    }
                }
            }
        }
    }
    if let Ok(entries) = fs::read_dir(plugins_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || !is_zip_path(&path) {
                continue;
            }
            let Ok(canonical) = fs::canonicalize(&path) else {
                continue;
            };
            if seen_canonical.contains(&canonical) {
                continue;
            }
            if let Ok(manifest) = read_plugin_archive_manifest(&path) {
                if manifest.id == plugin_id && seen_canonical.insert(canonical) {
                    targets.push(path);
                }
            }
        }
    }
    targets
}

#[cfg(not(feature = "mas"))]
fn uninstall_external_plugin_archive_blocking(
    app: &tauri::AppHandle,
    plugin_id: &str,
) -> Result<UninstallExternalPluginArchiveResult, String> {
    validate_required_manifest_string("plugin_id", plugin_id)?;
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    let plugins_dir = app_data_dir.join("plugins");
    if !plugins_dir.exists() {
        let resolved_plugins_dir = fs::canonicalize(&app_data_dir)
            .map(|canonical_app_data| canonical_app_data.join("plugins"))
            .unwrap_or(plugins_dir);
        return Ok(UninstallExternalPluginArchiveResult {
            removed_paths: Vec::new(),
            plugins_dir: resolved_plugins_dir.to_string_lossy().into_owned(),
            error: None,
        });
    }
    let canonical_dir = fs::canonicalize(&plugins_dir)
        .map_err(|error| format!("Could not resolve plugins directory: {error}"))?;
    let plugins_dir_str = canonical_dir.to_string_lossy().into_owned();

    let targets = plugin_archives_with_id(&plugins_dir, plugin_id);

    // Preflight-validate every target before deleting any archive so a symlink
    // or non-zip target cannot leave a partial deletion behind.
    let mut validated_targets: Vec<PathBuf> = Vec::with_capacity(targets.len());
    for candidate in targets {
        let canonical = fs::canonicalize(&candidate)
            .map_err(|error| format!("Could not resolve installed plugin archive: {error}"))?;
        if !canonical.starts_with(&canonical_dir)
            || !canonical.is_file()
            || !is_zip_path(&canonical)
        {
            return Err("Refusing to remove a file outside the plugins directory.".to_string());
        }
        validated_targets.push(canonical);
    }

    let mut removed_paths = Vec::new();
    let mut removal_error: Option<String> = None;
    for canonical in validated_targets {
        match fs::remove_file(&canonical) {
            Ok(()) => removed_paths.push(canonical.to_string_lossy().into_owned()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                removal_error = Some(format!("Could not remove plugin archive: {error}"));
                break;
            }
        }
    }
    if let Some(error) = removal_error {
        if removed_paths.is_empty() {
            return Err(error);
        }
        return Ok(UninstallExternalPluginArchiveResult {
            removed_paths,
            plugins_dir: plugins_dir_str,
            error: Some(error),
        });
    }
    Ok(UninstallExternalPluginArchiveResult {
        removed_paths,
        plugins_dir: plugins_dir_str,
        error: None,
    })
}

/// Previous `<id>.zip` mapping before trailing-dot trimming and Windows
/// reserved device-name prefixing, used to clean up superseded archives on
/// reinstall.
#[cfg(not(feature = "mas"))]
fn legacy_plugin_archive_file_name(id: &str) -> String {
    let sanitized: String = id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric()
                || character == '-'
                || character == '_'
                || character == '.'
            {
                character
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = sanitized.trim_start_matches('.');
    let safe = if trimmed.is_empty() {
        "plugin"
    } else {
        trimmed
    };
    format!("{safe}.zip")
}

/// Build a filesystem-safe `<id>.zip` name for an installed plugin archive.
///
/// The manifest `id` is validated for emptiness and whitespace but not for
/// filesystem safety, so any character outside `[A-Za-z0-9._-]` is replaced with
/// `_` and leading dots are stripped to keep the name from escaping the plugins
/// directory or producing a hidden file. Using the id as the file name gives a
/// reinstall natural overwrite semantics.
#[cfg(not(feature = "mas"))]
fn plugin_archive_file_name(id: &str) -> String {
    let sanitized: String = id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric()
                || character == '-'
                || character == '_'
                || character == '.'
            {
                character
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = sanitized.trim_start_matches('.').trim_end_matches('.');
    if trimmed.is_empty() {
        return "plugin.zip".to_string();
    }
    if crate::fs_util::is_windows_reserved_device_name(trimmed) {
        return format!("_{trimmed}.zip");
    }
    format!("{trimmed}.zip")
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn load_external_plugin_bundles(
    app: tauri::AppHandle,
    additional_plugin_directories: Vec<String>,
) -> Result<ExternalPluginBundleLoadResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_external_plugin_bundles_blocking(&app, additional_plugin_directories)
    })
    .await
    .map_err(|error| format!("External plugin scan task failed: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn load_external_plugin_bundles_blocking(
    app: &tauri::AppHandle,
    additional_plugin_directories: Vec<String>,
) -> Result<ExternalPluginBundleLoadResult, String> {
    let plugins_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?
        .join("plugins");

    fs::create_dir_all(&plugins_dir)
        .map_err(|error| format!("Could not create plugins directory: {error}"))?;

    let mut errors = Vec::new();
    // Enforce machine-wide sideload policy BEFORE scanning any directory so
    // `sideload: false` never reads external plugin directory contents from disk.
    if let Err(message) = crate::deployment::check_machine_plugin_policy(None) {
        app.state::<LoadedPluginBundles>()
            .replace(std::iter::empty::<PathBuf>());
        errors.push(ExternalPluginBundleError {
            archive_name: plugins_dir.to_string_lossy().to_string(),
            message,
        });
        return Ok(ExternalPluginBundleLoadResult {
            plugins_directories: Vec::new(),
            bundles: Vec::new(),
            errors,
        });
    }

    let scope = app.fs_scope();
    let machine_dirs = crate::deployment::machine_policy_plugin_directories();
    let canonical_plugins_dir = fs::canonicalize(&plugins_dir).ok();
    let plugin_dirs = plugin_roots_checked(
        additional_plugin_directories,
        plugins_dir,
        &mut errors,
        |dir| scope.is_allowed(dir) || machine_dirs.contains(dir),
    );

    let mut discovered = Vec::new();
    for plugin_dir in &plugin_dirs {
        let canonical_dir = fs::canonicalize(plugin_dir).ok();
        let is_managed_root = canonical_dir.as_ref().is_some_and(|canon| {
            canonical_plugins_dir
                .as_ref()
                .is_some_and(|app_dir| canon == app_dir)
                || machine_dirs.iter().any(|root| canon.starts_with(root))
        });
        scan_external_plugin_directory_checked(
            plugin_dir,
            &mut discovered,
            &mut errors,
            |candidate| {
                scope.is_allowed(candidate)
                    || machine_dirs.iter().any(|root| candidate.starts_with(root))
            },
            |candidate| {
                if is_managed_root {
                    false
                } else {
                    scope.is_forbidden(candidate)
                }
            },
        );
    }
    let bundles = filter_bundles_by_policy(
        discovered,
        &mut errors,
        crate::deployment::check_machine_plugin_policy,
    );
    // Remember exactly what loaded, so read_external_plugin_asset can refuse
    // any source the scan did not itself find.
    app.state::<LoadedPluginBundles>().replace(
        bundles
            .iter()
            .map(|bundle| PathBuf::from(&bundle.archive_name)),
    );

    Ok(ExternalPluginBundleLoadResult {
        plugins_directories: plugin_dirs
            .iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect(),
        bundles,
        errors,
    })
}

#[cfg(not(feature = "mas"))]
fn filter_bundles_by_policy(
    discovered: Vec<ExternalPluginBundle>,
    errors: &mut Vec<ExternalPluginBundleError>,
    check_policy: impl Fn(Option<&str>) -> Result<(), String>,
) -> Vec<ExternalPluginBundle> {
    let mut allowed = Vec::with_capacity(discovered.len());
    for bundle in discovered {
        match check_policy(Some(&bundle.manifest.id)) {
            Ok(()) => allowed.push(bundle),
            Err(message) => errors.push(ExternalPluginBundleError {
                archive_name: bundle.archive_name,
                message,
            }),
        }
    }
    allowed
}

/// The deduplicated plugin root directories the startup scan walks: the
/// user-configured additional directories first (filtered to directories
/// authorized by `is_allowed_dir`), then the app-data plugins directory.
#[cfg(not(feature = "mas"))]
fn plugin_roots_checked(
    additional_plugin_directories: Vec<String>,
    plugins_dir: PathBuf,
    errors: &mut Vec<ExternalPluginBundleError>,
    is_allowed_dir: impl Fn(&Path) -> bool,
) -> Vec<PathBuf> {
    let mut plugin_dirs = Vec::new();
    let mut seen_dirs = HashSet::new();
    let canonical_plugins_dir = fs::canonicalize(&plugins_dir).ok();
    for directory in additional_plugin_directories {
        let directory = directory.trim();
        if directory.is_empty() {
            continue;
        }
        if !crate::local_files::is_safe_absolute_path(directory) {
            errors.push(ExternalPluginBundleError {
                archive_name: directory.to_string(),
                message: "Plugin directory must be an absolute local path without '..' or network share prefixes."
                    .to_string(),
            });
            continue;
        }
        let path = PathBuf::from(directory);
        let canonical = match fs::canonicalize(&path) {
            Ok(canonical) => canonical,
            // User-configured development directories may not exist yet; skip
            // `NotFound` quietly instead of reporting an error on every load.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                errors.push(ExternalPluginBundleError {
                    archive_name: directory.to_string(),
                    message: "Plugin directory could not be resolved on disk.".to_string(),
                });
                continue;
            }
        };
        if is_unc_resolved_path(&canonical.to_string_lossy()) || !canonical.is_dir() {
            errors.push(ExternalPluginBundleError {
                archive_name: directory.to_string(),
                message: "Plugin directory must resolve to an existing local directory."
                    .to_string(),
            });
            continue;
        }
        let is_app_plugins_dir = canonical_plugins_dir
            .as_ref()
            .is_some_and(|app_dir| canonical == *app_dir);
        if !is_app_plugins_dir && !is_allowed_dir(&canonical) {
            errors.push(ExternalPluginBundleError {
                archive_name: directory.to_string(),
                message: "Plugin directory is outside the authorized filesystem scope. Open Manage Plugins -> Settings to re-authorize this folder.".to_string(),
            });
            continue;
        }
        let key = normalize_path_key(&canonical);
        if seen_dirs.insert(key) {
            plugin_dirs.push(canonical);
        }
    }
    if seen_dirs.insert(normalize_path_key(&plugins_dir)) {
        plugin_dirs.push(plugins_dir);
    }
    plugin_dirs
}

#[cfg(all(test, not(feature = "mas")))]
fn plugin_roots(
    additional_plugin_directories: Vec<String>,
    plugins_dir: PathBuf,
    errors: &mut Vec<ExternalPluginBundleError>,
) -> Vec<PathBuf> {
    plugin_roots_checked(additional_plugin_directories, plugins_dir, errors, |_| true)
}

/// Reject overly broad directories (filesystem roots, drive roots, user home,
/// and top-level OS directories) from being granted recursive plugin scope.
#[cfg(not(feature = "mas"))]
fn is_overly_broad_plugin_root(canonical: &Path, home_dir: Option<&Path>) -> bool {
    if canonical.parent().is_none() {
        return true;
    }
    if let Some(home) = home_dir {
        if canonical == home {
            return true;
        }
        if let Ok(canonical_home) = fs::canonicalize(home) {
            if canonical == canonical_home {
                return true;
            }
        }
    }
    let normalized = canonical
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let stripped = normalized.strip_prefix("//?/").unwrap_or(&normalized);
    matches!(
        stripped,
        "" | "/"
            | "/users"
            | "/home"
            | "/etc"
            | "/usr"
            | "/var"
            | "/opt"
            | "/system"
            | "/library"
            | "/applications"
            | "c:/users"
            | "c:/windows"
            | "c:/program files"
            | "c:/program files (x86)"
    )
}

#[cfg(not(feature = "mas"))]
fn current_user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Result of `authorize_external_plugin_directory`, distinguishing a folder
/// immediately usable from one whose earlier startup `forbidden_patterns`
/// exclusion still applies until the next launch, or one granted for this
/// session only because persisted-scope was suppressed at startup.
#[cfg(not(feature = "mas"))]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AuthorizePluginDirectoryResult {
    pub path: String,
    pub restart_required: bool,
    pub session_only: bool,
}

/// Authorize a user-typed external plugin directory in Tauri's `fs_scope`.
/// If the directory is not yet in `fs_scope` (or has a recorded revocation and
/// is not trusted by the machine deployment policy), Rust presents a native OS
/// confirmation dialog before clearing revocations or calling
/// `fs_scope.allow_directory`, so a compromised webview cannot silently widen
/// filesystem access or undo a prior revocation.
#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn authorize_external_plugin_directory(
    app: tauri::AppHandle,
    path: String,
) -> Result<AuthorizePluginDirectoryResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = app.fs_scope();
        let machine_dirs = crate::deployment::machine_policy_plugin_directories();
        let app_for_dialog = app.clone();
        let app_for_scope = app.clone();
        let app_for_ancestor_check = app.clone();
        let app_for_revoked_check = app.clone();
        let app_for_unrevoke = app.clone();
        let home_dir = current_user_home_dir();
        let canonical = authorize_plugin_directory_checked(
            &path,
            home_dir.as_deref(),
            // Require a RECURSIVE fs_scope grant (or machine-policy trust) before
            // taking the shortcut; a non-recursive Browse picker grant (`/*`) must
            // still show the plugin-specific recursive confirmation dialog.
            |dir| {
                crate::local_files::scope_allows_directory_recursively(&scope, dir)
                    || machine_dirs.contains(dir)
            },
            |dir| {
                if machine_dirs.contains(dir) {
                    return Ok(None);
                }
                let app_data_dir = app_for_ancestor_check
                    .path()
                    .app_data_dir()
                    .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
                crate::image_scope::find_enclosing_revoked_ancestor_in_dir(
                    &app_data_dir,
                    &dir.to_string_lossy(),
                )
            },
            |dir| {
                if machine_dirs.contains(dir) {
                    return Ok(false);
                }
                let app_data_dir = app_for_revoked_check
                    .path()
                    .app_data_dir()
                    .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
                crate::image_scope::has_matching_revoked_scope_in_dir(
                    &app_data_dir,
                    &dir.to_string_lossy(),
                )
            },
            crate::deployment::check_machine_plugin_policy,
            |canonical_dir| {
                // Security-boundary dialog copy intentionally stays owned by
                // trusted Rust rather than webview IPC arguments so a
                // compromised webview cannot spoof the confirmation prompt.
                // See `docs/i18n.md`.
                app_for_dialog
                    .dialog()
                    .message(format!(
                        "Allow GeoLibre to read this folder and its subfolders to load external plugins?\n\n{}",
                        canonical_dir.display()
                    ))
                    .title("Authorize plugin directory")
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Authorize".to_string(),
                        "Cancel".to_string(),
                    ))
                    .blocking_show()
            },
            |canonical_dir| {
                app_for_scope
                    .fs_scope()
                    .allow_directory(canonical_dir, true)
                    .map_err(|error| format!("Could not authorize plugin directory: {error}"))
            },
            |canonical_dir| {
                let app_data_dir = app_for_unrevoke
                    .path()
                    .app_data_dir()
                    .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
                crate::image_scope::clear_revoked_scope_in_dir(
                    &app_data_dir,
                    &canonical_dir.to_string_lossy(),
                )
            },
        )?;
        let restart_required = !machine_dirs.contains(&canonical) && scope.is_forbidden(&canonical);
        let session_only = !machine_dirs.contains(&canonical)
            && crate::image_scope::persist_live_scopes_checked(&app).is_err();
        let path = crate::local_files::canonical_local_path_string(&canonical)?;
        Ok(AuthorizePluginDirectoryResult {
            path,
            restart_required,
            session_only,
        })
    })
    .await
    .map_err(|error| format!("Plugin directory authorization task failed: {error}"))?
}

#[cfg(not(feature = "mas"))]
#[allow(clippy::too_many_arguments)]
fn authorize_plugin_directory_checked(
    raw_path: &str,
    home_dir: Option<&Path>,
    is_already_allowed: impl Fn(&Path) -> bool,
    find_enclosing_revoked_ancestor: impl Fn(&Path) -> Result<Option<String>, String>,
    has_recorded_revocation: impl Fn(&Path) -> Result<bool, String>,
    check_policy: impl Fn(Option<&str>) -> Result<(), String>,
    confirm_grant: impl FnOnce(&Path) -> bool,
    grant_directory: impl FnOnce(&Path) -> Result<(), String>,
    clear_revocation: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    check_policy(None)?;
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || !is_safe_absolute_path(trimmed) {
        return Err(
            "Plugin directory must be an absolute local path without '..' or network share prefixes."
                .to_string(),
        );
    }
    let canonical = fs::canonicalize(trimmed)
        .map_err(|error| format!("Could not resolve plugin directory: {error}"))?;
    if is_unc_resolved_path(&canonical.to_string_lossy()) || !canonical.is_dir() {
        return Err("Plugin directory must resolve to an existing local directory.".to_string());
    }
    if is_overly_broad_plugin_root(&canonical, home_dir) {
        return Err(
            "Refusing to authorize a filesystem root, system folder, or user home directory as a plugin folder. Choose a dedicated plugin subfolder instead."
                .to_string(),
        );
    }
    // Reject a child directory whose enclosing ancestor is still revoked so we
    // never claim the child will persist across restart while startup pruning
    // would strip it under the parent revocation.
    if let Some(ancestor) = find_enclosing_revoked_ancestor(&canonical)? {
        return Err(format!(
            "Cannot authorize this plugin directory because its parent folder \"{ancestor}\" was previously removed. Re-authorize \"{ancestor}\" first."
        ));
    }
    let is_revoked = has_recorded_revocation(&canonical)?;
    if is_already_allowed(&canonical) && !is_revoked {
        return Ok(canonical);
    }
    if !confirm_grant(&canonical) {
        return Err("Plugin directory authorization was cancelled.".to_string());
    }
    // Complete fallible persisted-revocation cleanup BEFORE mutating live
    // `fs_scope` so a registry I/O failure never leaves an uncommitted live grant.
    clear_revocation(&canonical)?;
    grant_directory(&canonical)?;
    Ok(canonical)
}

#[cfg(not(feature = "mas"))]
#[tauri::command]
pub(crate) async fn read_external_plugin_asset(
    app: tauri::AppHandle,
    source_path: String,
    relative_path: String,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_external_plugin_asset_blocking(&app, &source_path, &relative_path)
    })
    .await
    .map_err(|error| format!("External plugin asset read task failed: {error}"))?
}

#[cfg(not(feature = "mas"))]
fn read_external_plugin_asset_blocking(
    app: &tauri::AppHandle,
    source_path: &str,
    relative_path: &str,
) -> Result<tauri::ipc::Response, String> {
    validate_external_plugin_path("relative_path", relative_path)?;
    // The source must be a bundle the last scan loaded. The roots are not
    // taken from the caller: a webview that could name its own root could
    // point this read at any directory on disk.
    let canonical_source = app
        .state::<LoadedPluginBundles>()
        .canonical_known_source(Path::new(source_path))
        .ok_or_else(|| {
            "Refusing to read plugin assets: source is not a loaded plugin bundle".to_string()
        })?;
    // Dispatch on what is actually on disk, not on the recorded name: a
    // directory may legitimately be named `*.zip`, and a symlink may resolve to
    // either shape, so the extension alone would route the read to the wrong
    // reader.
    let is_directory = fs::metadata(&canonical_source)
        .map_err(|error| format!("Plugin source is unavailable: {error}"))?
        .is_dir();
    if is_directory {
        let canonical_app_plugins = app
            .path()
            .app_data_dir()
            .ok()
            .and_then(|dir| fs::canonicalize(dir.join("plugins")).ok());
        let machine_dirs = crate::deployment::machine_policy_plugin_directories();
        let is_managed_root = canonical_app_plugins
            .as_ref()
            .is_some_and(|app_dir| canonical_source.starts_with(app_dir))
            || machine_dirs
                .iter()
                .any(|dir| canonical_source.starts_with(dir));
        let scope = app.fs_scope();
        Ok(tauri::ipc::Response::new(
            read_directory_plugin_asset_bytes_checked(&canonical_source, relative_path, |p| {
                !is_managed_root && scope.is_forbidden(p)
            })?,
        ))
    } else {
        Ok(tauri::ipc::Response::new(read_zip_plugin_asset_bytes(
            &canonical_source,
            relative_path,
        )?))
    }
}

#[cfg(not(feature = "mas"))]
fn read_zip_plugin_asset_bytes(
    archive_path: &Path,
    relative_path: &str,
) -> Result<Vec<u8>, String> {
    let file =
        File::open(archive_path).map_err(|error| format!("Could not open plugin zip: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Could not read plugin zip: {error}"))?;
    // Assets resolve against the manifest's own directory, mirroring how the
    // entry/style paths resolve at load time (a wrapping folder is tolerated).
    let manifest_path = find_zip_manifest_path(&archive)
        .ok_or_else(|| "Plugin archive is missing a plugin.json".to_string())?;
    let prefix = manifest_path.strip_suffix("plugin.json").unwrap_or("");
    let entry_name = format!("{prefix}{relative_path}");
    let entry = archive.by_name(&entry_name).map_err(|_| {
        format!("Plugin asset '{relative_path}' does not exist in the plugin archive")
    })?;
    if entry.is_dir() {
        return Err(format!("Plugin asset '{relative_path}' must be a file"));
    }
    // Cap the actual bytes read instead of trusting the zip header size,
    // which a hand-crafted archive can spoof.
    let mut bytes = Vec::new();
    entry
        .take(MAX_PLUGIN_ENTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read plugin asset '{relative_path}': {error}"))?;
    if bytes.len() as u64 > MAX_PLUGIN_ENTRY_BYTES {
        return Err(format!(
            "Plugin asset '{relative_path}' exceeds the {}-MB size limit",
            MAX_PLUGIN_ENTRY_BYTES / (1024 * 1024)
        ));
    }
    Ok(bytes)
}

#[cfg(all(test, not(feature = "mas")))]
fn read_directory_plugin_asset_bytes(
    plugin_dir: &Path,
    relative_path: &str,
) -> Result<Vec<u8>, String> {
    read_directory_plugin_asset_bytes_checked(plugin_dir, relative_path, |_| false)
}

#[cfg(not(feature = "mas"))]
fn read_directory_plugin_asset_bytes_checked(
    plugin_dir: &Path,
    relative_path: &str,
    is_explicitly_forbidden: impl Fn(&Path) -> bool,
) -> Result<Vec<u8>, String> {
    let canonical_root = plugin_dir
        .canonicalize()
        .unwrap_or_else(|_| plugin_dir.to_path_buf());
    let entry_path = canonical_root.join(relative_path);
    // Resolve through path metadata so a symlink inside the plugin directory
    // cannot redirect the read outside it, then re-check containment and
    // explicit scope denials on the resolved path.
    let canonical_entry = entry_path
        .canonicalize()
        .map_err(|_| format!("Plugin asset '{relative_path}' does not exist"))?;
    if !canonical_entry.starts_with(&canonical_root) {
        return Err(format!(
            "Refusing to read \"{relative_path}\": it resolves outside the plugin directory"
        ));
    }
    if is_explicitly_forbidden(&canonical_entry) {
        return Err(format!(
            "Refusing to read \"{relative_path}\": path is explicitly forbidden by filesystem scope"
        ));
    }
    if !canonical_entry.is_file() {
        return Err(format!("Plugin asset '{relative_path}' must be a file"));
    }
    let file = File::open(&canonical_entry)
        .map_err(|error| format!("Could not read plugin asset '{relative_path}': {error}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_PLUGIN_ENTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read plugin asset '{relative_path}': {error}"))?;
    if bytes.len() as u64 > MAX_PLUGIN_ENTRY_BYTES {
        return Err(format!(
            "Plugin asset '{relative_path}' exceeds the {}-MB size limit",
            MAX_PLUGIN_ENTRY_BYTES / (1024 * 1024)
        ));
    }
    Ok(bytes)
}

#[cfg(not(feature = "mas"))]
fn normalize_path_key(path: &Path) -> String {
    // Canonicalize so symlinks and case differences on case-insensitive file
    // systems (Windows, macOS) dedupe to one key; fall back to the raw path
    // when it does not exist yet.
    let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    canonical.to_string_lossy().replace('\\', "/")
}

#[cfg(all(test, not(feature = "mas")))]
fn scan_external_plugin_directory(
    plugin_dir: &Path,
    bundles: &mut Vec<ExternalPluginBundle>,
    errors: &mut Vec<ExternalPluginBundleError>,
) {
    scan_external_plugin_directory_checked(plugin_dir, bundles, errors, |_| false, |_| false);
}

#[cfg(not(feature = "mas"))]
fn scan_external_plugin_directory_checked(
    plugin_dir: &Path,
    bundles: &mut Vec<ExternalPluginBundle>,
    errors: &mut Vec<ExternalPluginBundleError>,
    is_allowed_source: impl Fn(&Path) -> bool,
    is_explicitly_forbidden: impl Fn(&Path) -> bool,
) {
    if !plugin_dir.exists() {
        // User-configured development directories may not exist yet; the app
        // data plugins directory is always created before scanning. Skip
        // silently instead of warning on every startup.
        return;
    }

    let canonical_root = match fs::canonicalize(plugin_dir) {
        Ok(root) => root,
        Err(error) => {
            errors.push(ExternalPluginBundleError {
                archive_name: plugin_dir.to_string_lossy().to_string(),
                message: format!("Could not resolve plugins directory: {error}"),
            });
            return;
        }
    };

    if is_explicitly_forbidden(&canonical_root) {
        errors.push(ExternalPluginBundleError {
            archive_name: canonical_root.to_string_lossy().to_string(),
            message: "Refusing to load plugin directory: path is explicitly forbidden by filesystem scope."
                .to_string(),
        });
        return;
    }

    if canonical_root.join("plugin.json").is_file() {
        let bundle_name = canonical_root.to_string_lossy().to_string();
        match load_external_plugin_directory_checked(
            &canonical_root,
            &bundle_name,
            &is_explicitly_forbidden,
        ) {
            Ok(bundle) => bundles.push(bundle),
            Err(message) => errors.push(ExternalPluginBundleError {
                archive_name: bundle_name,
                message,
            }),
        }
        return;
    }

    let mut entries = match fs::read_dir(&canonical_root) {
        Ok(entries) => entries.filter_map(Result::ok).collect::<Vec<_>>(),
        Err(error) => {
            errors.push(ExternalPluginBundleError {
                archive_name: canonical_root.to_string_lossy().to_string(),
                message: format!("Could not read plugins directory: {error}"),
            });
            return;
        }
    };
    entries.sort_by_key(|entry| entry.file_name().to_string_lossy().to_string());

    for entry in entries {
        let path = entry.path();
        let metadata = match path.metadata() {
            Ok(metadata) => metadata,
            Err(error) => {
                errors.push(ExternalPluginBundleError {
                    archive_name: path.to_string_lossy().to_string(),
                    message: format!("Could not inspect plugin entry: {error}"),
                });
                continue;
            }
        };

        let is_zip = metadata.is_file() && is_zip_path(&path);
        let is_unpacked = metadata.is_dir() && path.join("plugin.json").is_file();
        if !is_zip && !is_unpacked {
            continue;
        }

        // Resolve symlinks, enforce explicit scope denials FIRST (including
        // denied descendants of an allowed root), then require canonical
        // containment or an independent scope grant.
        let canonical = match fs::canonicalize(&path) {
            Ok(resolved) => resolved,
            Err(error) => {
                errors.push(ExternalPluginBundleError {
                    archive_name: path.to_string_lossy().to_string(),
                    message: format!("Could not resolve plugin entry: {error}"),
                });
                continue;
            }
        };
        if is_explicitly_forbidden(&canonical) {
            errors.push(ExternalPluginBundleError {
                archive_name: path.to_string_lossy().to_string(),
                message: "Refusing to load plugin entry: path is explicitly forbidden by filesystem scope."
                    .to_string(),
            });
            continue;
        }
        if is_unc_resolved_path(&canonical.to_string_lossy())
            || (!canonical.starts_with(&canonical_root) && !is_allowed_source(&canonical))
        {
            errors.push(ExternalPluginBundleError {
                archive_name: path.to_string_lossy().to_string(),
                message: "Refusing to load plugin entry: resolves outside the authorized plugin directory.".to_string(),
            });
            continue;
        }

        let bundle_name = canonical.to_string_lossy().to_string();
        if is_zip {
            match load_external_plugin_archive(&canonical, &bundle_name) {
                Ok(bundle) => bundles.push(bundle),
                Err(message) => errors.push(ExternalPluginBundleError {
                    archive_name: bundle_name,
                    message,
                }),
            }
        } else {
            match load_external_plugin_directory_checked(
                &canonical,
                &bundle_name,
                &is_explicitly_forbidden,
            ) {
                Ok(bundle) => bundles.push(bundle),
                Err(message) => errors.push(ExternalPluginBundleError {
                    archive_name: bundle_name,
                    message,
                }),
            }
        }
    }
}

#[cfg(not(feature = "mas"))]
fn is_zip_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("zip"))
}

/// Open a plugin archive and read its validated manifest, leaving the entry and
/// style compressed. Also returns the folder inside the archive that holds
/// `plugin.json` (empty, or ending in `/`), which asset paths resolve against.
#[cfg(not(feature = "mas"))]
fn open_plugin_archive(
    path: &Path,
) -> Result<(zip::ZipArchive<File>, ExternalPluginManifest, String), String> {
    let file = File::open(path).map_err(|error| format!("Could not open zip: {error}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| format!("Could not read zip: {error}"))?;
    // Tolerate a wrapping folder (`my-plugin/plugin.json`) as produced by zipping
    // a plugin directory, not just a root `plugin.json`. The entry/style paths
    // then resolve against the manifest's own directory.
    let manifest_path = find_zip_manifest_path(&archive)
        .ok_or_else(|| "Plugin archive is missing a plugin.json".to_string())?;
    let prefix = manifest_path
        .strip_suffix("plugin.json")
        .unwrap_or("")
        .to_string();
    let manifest_text = read_zip_text_entry(&mut archive, &manifest_path, "plugin manifest")?;
    let manifest: ExternalPluginManifest = serde_json::from_str(&manifest_text)
        .map_err(|error| format!("Could not parse plugin.json: {error}"))?;
    validate_external_plugin_manifest(&manifest)?;
    Ok((archive, manifest, prefix))
}

/// Read only the manifest, for callers that need to identify an archive rather
/// than load it. The entry and style can be up to 50 MiB each.
#[cfg(not(feature = "mas"))]
fn read_plugin_archive_manifest(path: &Path) -> Result<ExternalPluginManifest, String> {
    open_plugin_archive(path).map(|(_, manifest, _)| manifest)
}

#[cfg(not(feature = "mas"))]
fn load_external_plugin_archive(
    path: &Path,
    archive_name: &str,
) -> Result<ExternalPluginBundle, String> {
    let (mut archive, manifest, prefix) = open_plugin_archive(path)?;

    let entry_source = read_zip_text_entry(
        &mut archive,
        &format!("{prefix}{}", manifest.entry),
        "plugin entry",
    )?;
    let style_source = match manifest.style.as_deref() {
        Some(style) => Some(read_zip_text_entry(
            &mut archive,
            &format!("{prefix}{style}"),
            "plugin style",
        )?),
        None => None,
    };

    Ok(ExternalPluginBundle {
        archive_name: archive_name.to_string(),
        manifest,
        entry_source,
        style_source,
    })
}

/// Find plugin.json inside a zip, tolerating a single wrapping folder. Prefers a
/// root `plugin.json`, otherwise returns the shallowest `*/plugin.json`, ignoring
/// the `__MACOSX/` metadata folder macOS adds to archives. Returns the manifest's
/// full path within the archive, or None when no plugin.json is present.
#[cfg(not(feature = "mas"))]
fn find_zip_manifest_path<R: Read + std::io::Seek>(archive: &zip::ZipArchive<R>) -> Option<String> {
    // Entries whose names can't be decoded can't be the manifest; skip them.
    let owned: Vec<_> = archive.file_names().filter_map(Result::ok).collect();
    let names: Vec<&str> = owned.iter().map(|name| name.as_ref()).collect();
    if names.contains(&"plugin.json") {
        return Some("plugin.json".to_string());
    }
    let mut best: Option<&str> = None;
    let mut best_depth = usize::MAX;
    for name in names {
        if name.starts_with("__MACOSX/") || !name.ends_with("/plugin.json") {
            continue;
        }
        let depth = name.matches('/').count();
        if depth < best_depth || (depth == best_depth && best.is_none_or(|b| name < b)) {
            best = Some(name);
            best_depth = depth;
        }
    }
    best.map(str::to_string)
}

#[cfg(not(feature = "mas"))]
fn load_external_plugin_directory_checked(
    path: &Path,
    archive_name: &str,
    is_explicitly_forbidden: &impl Fn(&Path) -> bool,
) -> Result<ExternalPluginBundle, String> {
    let manifest_text = read_fs_text_entry_checked(
        path,
        "plugin.json",
        "plugin manifest",
        is_explicitly_forbidden,
    )?;
    let manifest: ExternalPluginManifest = serde_json::from_str(&manifest_text)
        .map_err(|error| format!("Could not parse plugin.json: {error}"))?;
    validate_external_plugin_manifest(&manifest)?;

    let entry_source = read_fs_text_entry_checked(
        path,
        &manifest.entry,
        "plugin entry",
        is_explicitly_forbidden,
    )?;
    let style_source = match manifest.style.as_deref() {
        Some(style) => Some(read_fs_text_entry_checked(
            path,
            style,
            "plugin style",
            is_explicitly_forbidden,
        )?),
        None => None,
    };

    Ok(ExternalPluginBundle {
        archive_name: archive_name.to_string(),
        manifest,
        entry_source,
        style_source,
    })
}

#[cfg(not(feature = "mas"))]
fn read_fs_text_entry_checked(
    root: &Path,
    entry_name: &str,
    label: &str,
    is_explicitly_forbidden: &impl Fn(&Path) -> bool,
) -> Result<String, String> {
    let canonical_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let entry_path = canonical_root.join(entry_name);
    let canonical_entry = entry_path
        .canonicalize()
        .map_err(|_| format!("Could not read {label} '{entry_name}': file does not exist"))?;
    if !canonical_entry.starts_with(&canonical_root) {
        return Err(format!(
            "Refusing to read {label} '{entry_name}': resolves outside the plugin directory"
        ));
    }
    if is_explicitly_forbidden(&canonical_entry) {
        return Err(format!(
            "Refusing to read {label} '{entry_name}': path is explicitly forbidden by filesystem scope"
        ));
    }
    if !canonical_entry.is_file() {
        return Err(format!(
            "Could not read {label} '{entry_name}': file does not exist"
        ));
    }

    let file = File::open(&canonical_entry)
        .map_err(|error| format!("Could not read {label} '{entry_name}': {error}"))?;
    let mut text = String::new();
    file.take(MAX_PLUGIN_ENTRY_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|error| format!("Could not read {label} '{entry_name}' as UTF-8: {error}"))?;
    if text.len() as u64 > MAX_PLUGIN_ENTRY_BYTES {
        return Err(format!(
            "{label} '{entry_name}' exceeds the {}-MB size limit",
            MAX_PLUGIN_ENTRY_BYTES / (1024 * 1024)
        ));
    }
    Ok(text)
}

#[cfg(not(feature = "mas"))]
fn read_zip_text_entry<R: Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    entry_name: &str,
    label: &str,
) -> Result<String, String> {
    let entry = archive
        .by_name(entry_name)
        .map_err(|error| format!("Could not read {label} '{entry_name}': {error}"))?;
    if entry.is_dir() {
        return Err(format!("{label} '{entry_name}' must be a file"));
    }

    // Cap the actual bytes read instead of trusting the zip header size,
    // which a hand-crafted archive can spoof.
    let mut text = String::new();
    entry
        .take(MAX_PLUGIN_ENTRY_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|error| format!("Could not read {label} '{entry_name}' as UTF-8: {error}"))?;
    if text.len() as u64 > MAX_PLUGIN_ENTRY_BYTES {
        return Err(format!(
            "{label} '{entry_name}' exceeds the {}-MB size limit",
            MAX_PLUGIN_ENTRY_BYTES / (1024 * 1024)
        ));
    }
    Ok(text)
}

#[cfg(not(feature = "mas"))]
fn validate_external_plugin_manifest(manifest: &ExternalPluginManifest) -> Result<(), String> {
    validate_required_manifest_string("id", &manifest.id)?;
    validate_required_manifest_string("name", &manifest.name)?;
    validate_required_manifest_string("version", &manifest.version)?;
    validate_required_manifest_string("entry", &manifest.entry)?;
    validate_external_plugin_path("entry", &manifest.entry)?;
    if !manifest.entry.ends_with(".js") && !manifest.entry.ends_with(".mjs") {
        return Err("entry must point to a .js or .mjs file".to_string());
    }

    if let Some(description) = manifest.description.as_deref() {
        validate_optional_manifest_string("description", description)?;
    }
    if let Some(style) = manifest.style.as_deref() {
        validate_optional_manifest_string("style", style)?;
        validate_external_plugin_path("style", style)?;
        if !style.ends_with(".css") {
            return Err("style must point to a .css file".to_string());
        }
    }
    if let Some(capabilities) = manifest.capabilities.as_deref() {
        for capability in capabilities {
            validate_required_manifest_string("capabilities", capability)?;
            match capability.as_str() {
                "network" | "filesystem" | "sidecar" | "mapWrite" | "ui" => {}
                other => {
                    // Capabilities are advisory metadata; ignore unknown labels
                    // so manifests declaring future capabilities stay loadable.
                    eprintln!(
                        "[GeoLibre] Ignoring unrecognized advisory plugin capability '{other}' in '{}'",
                        manifest.id
                    );
                }
            }
        }
    }

    Ok(())
}

#[cfg(not(feature = "mas"))]
fn validate_required_manifest_string(field: &str, value: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("{field} must not be empty"));
    }
    if value.trim() != value {
        return Err(format!(
            "{field} must not have leading or trailing whitespace"
        ));
    }
    Ok(())
}

#[cfg(not(feature = "mas"))]
fn validate_optional_manifest_string(field: &str, value: &str) -> Result<(), String> {
    if value.trim() != value {
        return Err(format!(
            "{field} must not have leading or trailing whitespace"
        ));
    }
    Ok(())
}

#[cfg(not(feature = "mas"))]
fn validate_external_plugin_path(field: &str, value: &str) -> Result<(), String> {
    if value.starts_with('/') {
        return Err(format!("{field} must be a relative path"));
    }
    if value.contains('\\') {
        return Err(format!("{field} must use forward slashes"));
    }
    if value.contains(':') {
        return Err(format!(
            "{field} must not contain drive letters or ':' characters"
        ));
    }
    if value
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(format!(
            "{field} must not contain empty, '.', or '..' segments"
        ));
    }
    Ok(())
}

// Mac App Store stubs: see the note above the sidecar stubs in sidecar.rs.
#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn read_external_plugin_archive_manifest(
    _app: tauri::AppHandle,
    _source_path: String,
) -> Result<ExternalPluginManifest, String> {
    Err("External plugin installation is not available in the Mac App Store build.".to_string())
}

#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn install_external_plugin_archive(
    _app: tauri::AppHandle,
    _source_path: String,
) -> Result<String, String> {
    Err("External plugin installation is not available in the Mac App Store build.".to_string())
}

#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn list_installed_plugin_archives(
    _app: tauri::AppHandle,
) -> Result<Vec<InstalledExternalPluginArchive>, String> {
    Ok(Vec::new())
}

#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn uninstall_external_plugin_archive(
    _app: tauri::AppHandle,
    _plugin_id: String,
) -> Result<UninstallExternalPluginArchiveResult, String> {
    Err("External plugin removal is not available in the Mac App Store build.".to_string())
}

// Succeeds with an empty scan rather than erroring, so the startup plugin load
// degrades silently instead of surfacing a failure on every launch.
#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn load_external_plugin_bundles(
    _app: tauri::AppHandle,
    _additional_plugin_directories: Vec<String>,
) -> Result<ExternalPluginBundleLoadResult, String> {
    Ok(ExternalPluginBundleLoadResult {
        plugins_directories: Vec::new(),
        bundles: Vec::new(),
        errors: Vec::new(),
    })
}

#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn authorize_external_plugin_directory(
    _app: tauri::AppHandle,
    _path: String,
) -> Result<String, String> {
    Err("External plugin directories are not available in the Mac App Store build.".to_string())
}

// Mirrors the non-MAS command's refusal: the MAS build ships no external
// plugin support, so there are no bundles to read assets from.
#[cfg(feature = "mas")]
#[tauri::command]
pub(crate) async fn read_external_plugin_asset(
    _app: tauri::AppHandle,
    _source_path: String,
    _relative_path: String,
) -> Result<tauri::ipc::Response, String> {
    Err("External plugin assets are not available in the Mac App Store build.".to_string())
}

#[cfg(all(test, not(feature = "mas")))]
mod tests {
    use super::{
        find_zip_manifest_path, plugin_archive_file_name, read_directory_plugin_asset_bytes,
        read_zip_plugin_asset_bytes, LoadedPluginBundles,
    };
    use std::env;
    use std::fs;
    use std::io::{Cursor, Write};
    use std::path::PathBuf;

    #[cfg(not(feature = "mas"))]
    fn zip_with_contents(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, contents) in files {
            writer.start_file(*name, options).unwrap();
            writer.write_all(contents).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn reads_zip_plugin_asset_relative_to_manifest_directory() {
        let dir = env::temp_dir().join("geolibre-read-asset-zip-test");
        fs::create_dir_all(&dir).unwrap();
        let archive_path = dir.join("wrapped-plugin.zip");
        fs::write(
            &archive_path,
            zip_with_contents(&[
                ("my-plugin/plugin.json", b"{}"),
                ("my-plugin/assets/conn.json", b"{\"host\":\"db\"}"),
            ]),
        )
        .unwrap();
        let bytes = read_zip_plugin_asset_bytes(&archive_path, "assets/conn.json").unwrap();
        assert_eq!(bytes, b"{\"host\":\"db\"}");
        assert!(read_zip_plugin_asset_bytes(&archive_path, "missing.json").is_err());
        fs::remove_file(&archive_path).unwrap();
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn reads_directory_plugin_asset_and_refuses_escapes() {
        // A per-run directory: concurrent or interrupted runs must not share
        // fixtures, and cleanup stays inside this test's own root.
        let dir = env::temp_dir().join(format!(
            "geolibre-read-asset-dir-test-{}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(dir.join("assets/conn.json"), b"{\"host\":\"db\"}").unwrap();
        let bytes = read_directory_plugin_asset_bytes(&dir, "assets/conn.json").unwrap();
        assert_eq!(bytes, b"{\"host\":\"db\"}");
        // Missing entries are refused.
        assert!(read_directory_plugin_asset_bytes(&dir, "missing.json").is_err());
        // A dot-segment escape that resolves to an existing sibling file is
        // refused by the resolved-path containment re-check.
        let escape = dir.parent().unwrap().join("escape.json");
        fs::write(&escape, b"secret").unwrap();
        assert!(read_directory_plugin_asset_bytes(&dir, "../escape.json").is_err());
        // Remove the sibling too: leaving it behind leaks `secret` into the
        // shared temp directory and collides with a later interrupted run.
        fs::remove_file(&escape).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn directory_plugin_asset_read_follows_no_symlink_escape() {
        let dir = env::temp_dir().join("geolibre-read-asset-symlink-test");
        fs::create_dir_all(&dir).unwrap();
        let outside = env::temp_dir().join("geolibre-read-asset-symlink-outside.txt");
        fs::write(&outside, b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("evil")).unwrap();
        // canonicalize resolves the symlink, and the containment re-check
        // refuses the read even though the textual join stayed inside.
        assert!(read_directory_plugin_asset_bytes(&dir, "evil").is_err());
        fs::remove_file(&outside).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn loaded_plugin_bundles_accept_only_scanned_sources() {
        let root = env::temp_dir().join(format!(
            "geolibre-loaded-bundles-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let plugin = root.join("plugins").join("my-plugin");
        fs::create_dir_all(&plugin).unwrap();
        fs::write(plugin.join("plugin.json"), b"{}").unwrap();
        let bundles = LoadedPluginBundles::default();
        bundles.replace([&plugin]);
        // The scanned bundle is accepted, also through a non-canonical spelling.
        assert!(bundles.canonical_known_source(&plugin).is_some());
        assert!(bundles
            .canonical_known_source(&plugin.join("..").join("my-plugin"))
            .is_some());
        // A directory the scan never loaded is refused, even one that contains
        // the bundle (the caller-chosen-root attack: `$HOME` + `.ssh/id_rsa`).
        assert!(bundles.canonical_known_source(&root).is_none());
        assert!(bundles
            .canonical_known_source(&root.join("plugins"))
            .is_none());
        assert!(bundles
            .canonical_known_source(&root.join("missing"))
            .is_none());
        // A rescan replaces the set rather than adding to it.
        bundles.replace(Vec::<PathBuf>::new());
        assert!(bundles.canonical_known_source(&plugin).is_none());
        fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(not(feature = "mas"))]
    fn zip_with_names(names: &[&str]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for name in names {
            writer.start_file(*name, options).unwrap();
            writer.write_all(b"x").unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    #[cfg(not(feature = "mas"))]
    fn manifest_path(names: &[&str]) -> Option<String> {
        let bytes = zip_with_names(names);
        let archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
        find_zip_manifest_path(&archive)
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn finds_root_manifest() {
        assert_eq!(
            manifest_path(&["plugin.json", "dist/plugin.js"]).as_deref(),
            Some("plugin.json")
        );
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn finds_manifest_inside_a_wrapping_folder() {
        assert_eq!(
            manifest_path(&["my-plugin/plugin.json", "my-plugin/dist/plugin.js"]).as_deref(),
            Some("my-plugin/plugin.json")
        );
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn prefers_root_and_ignores_macosx_metadata() {
        // A root manifest wins over a deeper one.
        assert_eq!(
            manifest_path(&["wrap/plugin.json", "plugin.json"]).as_deref(),
            Some("plugin.json")
        );
        // The __MACOSX folder is skipped, so the real wrapped manifest is found.
        assert_eq!(
            manifest_path(&["__MACOSX/wrap/._plugin.json", "wrap/plugin.json"]).as_deref(),
            Some("wrap/plugin.json")
        );
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn returns_none_without_a_manifest() {
        assert_eq!(manifest_path(&["dist/plugin.js"]), None);
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn keeps_safe_plugin_ids() {
        assert_eq!(plugin_archive_file_name("maplibre-foo"), "maplibre-foo.zip");
        assert_eq!(plugin_archive_file_name("foo.bar_2"), "foo.bar_2.zip");
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn sanitizes_unsafe_characters_and_traversal() {
        // Path separators and other characters cannot escape the plugins dir;
        // leading dots are then stripped, so "../evil" collapses to "_evil".
        assert_eq!(plugin_archive_file_name("../evil"), "_evil.zip");
        assert_eq!(plugin_archive_file_name("a/b"), "a_b.zip");
        // Leading dots are stripped so the archive is never hidden.
        assert_eq!(plugin_archive_file_name("..hidden"), "hidden.zip");
        // A name that sanitizes away entirely falls back to a fixed stem.
        assert_eq!(plugin_archive_file_name("..."), "plugin.zip");
        // Windows reserved device names are prefixed so `<id>.zip` stays valid.
        assert_eq!(plugin_archive_file_name("CON"), "_CON.zip");
        assert_eq!(plugin_archive_file_name("nul.v1"), "_nul.v1.zip");
        assert_eq!(plugin_archive_file_name("COM3"), "_COM3.zip");
        assert_eq!(plugin_archive_file_name("lpt9.ext"), "_lpt9.ext.zip");
        assert_eq!(plugin_archive_file_name("trailing."), "trailing.zip");
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn installs_plugin_archive_atomically_and_replaces_existing() {
        let root = crate::test_support::ScratchDir::new("plugin-atomic-install");
        let staging_dir = root.path().join("incoming");
        let plugins_dir = root.path().join("plugins");
        fs::create_dir_all(&staging_dir).unwrap();

        let make_plugin_zip = |version: &str| {
            let manifest = format!(
                r#"{{"id":"demo-plugin","name":"Demo","version":"{version}","entry":"index.js"}}"#
            );
            zip_with_contents(&[
                ("plugin.json", manifest.as_bytes()),
                ("index.js", b"export default {};"),
            ])
        };

        let v1 = staging_dir.join("demo-v1.zip");
        let v1_bytes = make_plugin_zip("1.0.0");
        fs::write(&v1, &v1_bytes).unwrap();
        let id = super::install_external_plugin_archive_to_dir(&v1.to_string_lossy(), &plugins_dir)
            .unwrap();
        assert_eq!(id, "demo-plugin");
        let installed = plugins_dir.join("demo-plugin.zip");
        assert_eq!(fs::read(&installed).unwrap(), v1_bytes);
        assert_eq!(fs::read_dir(&plugins_dir).unwrap().count(), 1);

        let v2 = staging_dir.join("demo-v2.zip");
        let v2_bytes = make_plugin_zip("2.0.0");
        fs::write(&v2, &v2_bytes).unwrap();
        super::install_external_plugin_archive_to_dir(&v2.to_string_lossy(), &plugins_dir).unwrap();
        assert_eq!(fs::read(&installed).unwrap(), v2_bytes);
        assert_eq!(fs::read_dir(&plugins_dir).unwrap().count(), 1);

        // Reinstalling from the already-installed path is a safe no-op.
        super::install_external_plugin_archive_to_dir(&installed.to_string_lossy(), &plugins_dir)
            .unwrap();
        assert_eq!(fs::read(&installed).unwrap(), v2_bytes);
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn lists_and_finds_plugin_archives_from_the_manifest_alone() {
        let root = crate::test_support::ScratchDir::new("plugin-manifest-only");
        let plugins_dir = root.path();
        let manifest = |id: &str, name: &str| {
            format!(
                r#"{{"id":"{id}","name":"{name}","version":"1.0.0","entry":"index.js","capabilities":["network","future"]}}"#
            )
        };
        let beta = manifest("beta", "Beta");
        let alpha = manifest("alpha", "alpha");
        fs::write(
            plugins_dir.join("beta.zip"),
            zip_with_contents(&[
                ("beta/plugin.json", beta.as_bytes()),
                ("beta/index.js", b"export default {};"),
            ]),
        )
        .unwrap();
        // An entry that is not valid UTF-8 fails a full load, so these calls
        // succeed only when they leave the entry unread.
        let unreadable = zip_with_contents(&[
            ("plugin.json", alpha.as_bytes()),
            ("index.js", &[0xff, 0xfe]),
        ]);
        let renamed = plugins_dir.join("renamed.zip");
        fs::write(plugins_dir.join("alpha.zip"), &unreadable).unwrap();
        fs::write(&renamed, &unreadable).unwrap();
        fs::write(plugins_dir.join("broken.zip"), b"not a zip").unwrap();
        fs::write(plugins_dir.join("notes.txt"), b"alpha").unwrap();
        assert!(super::load_external_plugin_archive(&renamed, "renamed.zip").is_err());

        let listed = super::list_plugin_archives_in_dir(plugins_dir).unwrap();
        let ids: Vec<&str> = listed.iter().map(|plugin| plugin.id.as_str()).collect();
        assert_eq!(ids, ["alpha", "alpha", "beta"]);
        assert_eq!(listed[2].archive_name, "beta.zip");
        assert_eq!(
            listed[2].capabilities.as_deref(),
            Some(["network".to_string()].as_slice())
        );

        assert_eq!(
            super::plugin_archives_with_id(plugins_dir, "alpha"),
            [plugins_dir.join("alpha.zip"), renamed]
        );
        assert!(super::plugin_archives_with_id(plugins_dir, "gamma").is_empty());
        let missing = super::list_plugin_archives_in_dir(&plugins_dir.join("none")).unwrap();
        assert!(missing.is_empty());
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn reinstall_removes_matching_legacy_archive_and_preserves_unrelated_or_failed() {
        let root = crate::test_support::ScratchDir::new("plugin-legacy-cleanup");
        let staging_dir = root.path().join("incoming");
        let plugins_dir = root.path().join("plugins");
        fs::create_dir_all(&staging_dir).unwrap();
        fs::create_dir_all(&plugins_dir).unwrap();

        let make_plugin_zip = |id: &str, version: &str| {
            let manifest = format!(
                r#"{{"id":"{id}","name":"Plugin","version":"{version}","entry":"index.js"}}"#
            );
            zip_with_contents(&[
                ("plugin.json", manifest.as_bytes()),
                ("index.js", b"export default {};"),
            ])
        };

        // 1. Legacy archive with matching ID `CON` is removed after v2 installs.
        let legacy_con = plugins_dir.join("CON.zip");
        fs::write(&legacy_con, make_plugin_zip("CON", "1.0.0")).unwrap();

        // A failed install must preserve the legacy archive.
        let broken_zip = staging_dir.join("broken.zip");
        fs::write(&broken_zip, b"not a zip").unwrap();
        assert!(super::install_external_plugin_archive_to_dir(
            &broken_zip.to_string_lossy(),
            &plugins_dir,
        )
        .is_err());
        assert!(legacy_con.exists());

        let con_v2 = staging_dir.join("con-v2.zip");
        let con_v2_bytes = make_plugin_zip("CON", "2.0.0");
        fs::write(&con_v2, &con_v2_bytes).unwrap();
        super::install_external_plugin_archive_to_dir(&con_v2.to_string_lossy(), &plugins_dir)
            .unwrap();
        assert_eq!(
            fs::read(plugins_dir.join("_CON.zip")).unwrap(),
            con_v2_bytes
        );
        assert!(
            !legacy_con.exists(),
            "legacy CON.zip with matching plugin ID must be removed"
        );

        // 2. Legacy filename holding a different plugin ID is preserved.
        let legacy_trailing = plugins_dir.join("trailing..zip");
        let other_bytes = make_plugin_zip("different-id", "1.0.0");
        fs::write(&legacy_trailing, &other_bytes).unwrap();
        let trailing_v2 = staging_dir.join("trailing-v2.zip");
        let trailing_v2_bytes = make_plugin_zip("trailing.", "2.0.0");
        fs::write(&trailing_v2, &trailing_v2_bytes).unwrap();
        super::install_external_plugin_archive_to_dir(&trailing_v2.to_string_lossy(), &plugins_dir)
            .unwrap();
        assert_eq!(
            fs::read(plugins_dir.join("trailing.zip")).unwrap(),
            trailing_v2_bytes
        );
        assert_eq!(
            fs::read(&legacy_trailing).unwrap(),
            other_bytes,
            "legacy archive with a different manifest ID must be preserved"
        );
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn read_fs_text_entry_rejects_symlink_escape() {
        let base = std::env::temp_dir().join(format!(
            "geolibre-plugin-symlink-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let plugin_dir = base.join("plugin");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        let outside = base.join("outside.txt");
        std::fs::write(&outside, "outside").unwrap();
        std::os::unix::fs::symlink(&outside, plugin_dir.join("entry.js")).unwrap();
        let err =
            super::read_fs_text_entry_checked(&plugin_dir, "entry.js", "plugin entry", &|_| false)
                .expect_err("symlink escaping plugin dir must fail");
        assert!(err.contains("resolves outside the plugin directory"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn plugin_roots_filters_unc_and_traversal_directories() {
        let app_dir = std::path::PathBuf::from("/tmp/geolibre-app-plugins");
        let mut errors = Vec::new();
        let roots = super::plugin_roots(
            vec![
                r"\\attacker\share\plugins".to_string(),
                "/tmp/a/../escape".to_string(),
                "relative/path".to_string(),
            ],
            app_dir.clone(),
            &mut errors,
        );
        assert_eq!(roots, vec![app_dir]);
        assert_eq!(errors.len(), 3);
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn install_and_scan_enforce_scope_and_deployment_policy() {
        use std::io::Write;
        let make_zip = |id: &str, version: &str| -> Vec<u8> {
            let mut cursor = std::io::Cursor::new(Vec::new());
            {
                let mut writer = zip::ZipWriter::new(&mut cursor);
                let opts = zip::write::SimpleFileOptions::default();
                writer.start_file("plugin.json", opts).unwrap();
                write!(
                    writer,
                    r#"{{"id":"{id}","name":"{id}","version":"{version}","entry":"index.js"}}"#
                )
                .unwrap();
                writer.start_file("index.js", opts).unwrap();
                writer
                    .write_all(b"export default { activate() {} };")
                    .unwrap();
                writer.finish().unwrap();
            }
            cursor.into_inner()
        };

        let root = crate::test_support::ScratchDir::new("plugin-scope-policy");
        let plugins_dir = root.path().join("plugins");
        let staging_dir = root.path().join("staging");
        let extra_dir = root.path().join("extra");
        fs::create_dir_all(&plugins_dir).unwrap();
        fs::create_dir_all(&staging_dir).unwrap();
        fs::create_dir_all(&extra_dir).unwrap();

        let archive_path = staging_dir.join("demo.zip");
        fs::write(&archive_path, make_zip("demo-plugin", "1.0.0")).unwrap();

        // Out-of-scope archive is rejected before writing.
        let scope_err = super::install_external_plugin_archive_to_dir_checked(
            &archive_path.to_string_lossy(),
            &plugins_dir,
            |_| false,
            |_| Ok(()),
        )
        .unwrap_err();
        assert!(scope_err.contains("outside the authorized filesystem scope"));

        // Machine policy denial blocks installation.
        let policy_err = super::install_external_plugin_archive_to_dir_checked(
            &archive_path.to_string_lossy(),
            &plugins_dir,
            |_| true,
            |id| {
                if id == Some("demo-plugin") {
                    Err("blocked by machine policy".to_string())
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert!(policy_err.contains("blocked by machine policy"));

        // Out-of-scope additional directory is excluded by plugin_roots_checked.
        let mut errors = Vec::new();
        let roots = super::plugin_roots_checked(
            vec![extra_dir.to_string_lossy().into_owned()],
            plugins_dir.clone(),
            &mut errors,
            |_| false,
        );
        assert_eq!(roots, vec![plugins_dir.clone()]);
        assert_eq!(errors.len(), 1);
        assert!(errors[0].message.contains("authorized filesystem scope"));

        // Policy filtering drops denied bundles before LoadedPluginBundles records them.
        fs::write(extra_dir.join("demo.zip"), make_zip("demo-plugin", "1.0.0")).unwrap();
        let mut discovered = Vec::new();
        let mut scan_errors = Vec::new();
        super::scan_external_plugin_directory(&extra_dir, &mut discovered, &mut scan_errors);
        assert_eq!(discovered.len(), 1);
        let kept = super::filter_bundles_by_policy(discovered, &mut scan_errors, |_| {
            Err("sideload disabled".to_string())
        });
        assert!(kept.is_empty());
        assert!(scan_errors
            .iter()
            .any(|e| e.message.contains("sideload disabled")));

        // Typed-in plugin directory flow: cancelled confirmation refuses scope grant,
        // confirmed prompt grants scope, clears persisted revocation (even on
        // live-scope shortcut), and rejects overly broad roots.
        let typed_dir = root.path().join("typed-plugins");
        fs::create_dir_all(&typed_dir).unwrap();
        let typed_str = typed_dir.to_string_lossy().into_owned();
        let granted = std::cell::RefCell::new(std::collections::HashSet::<PathBuf>::new());
        let unrevoked_calls = std::cell::Cell::new(0usize);

        // Broad root (home directory) must be refused before prompting.
        let broad_err = super::authorize_plugin_directory_checked(
            &root.path().to_string_lossy(),
            Some(root.path()),
            |_| false,
            |_| Ok(None),
            |_| Ok(false),
            |_| Ok(()),
            |_| true,
            |_| Ok(()),
            |_| Ok(()),
        )
        .unwrap_err();
        assert!(
            broad_err.contains("dedicated plugin subfolder"),
            "{broad_err}"
        );

        // Child under an enclosing revoked ancestor must be rejected clearly.
        let ancestor_err = super::authorize_plugin_directory_checked(
            &typed_str,
            Some(root.path()),
            |_| false,
            |_| Ok(Some("/data/projects".to_string())),
            |_| Ok(false),
            |_| Ok(()),
            |_| panic!("should not prompt when ancestor is revoked"),
            |_| Ok(()),
            |_| Ok(()),
        )
        .unwrap_err();
        assert!(
            ancestor_err.contains("parent folder \"/data/projects\""),
            "{ancestor_err}"
        );

        let cancelled = super::authorize_plugin_directory_checked(
            &typed_str,
            Some(root.path()),
            |dir| granted.borrow().contains(dir),
            |_| Ok(None),
            |_| Ok(false),
            |_| Ok(()),
            |_| false,
            |dir| {
                granted.borrow_mut().insert(dir.to_path_buf());
                Ok(())
            },
            |_| {
                unrevoked_calls.set(unrevoked_calls.get() + 1);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(cancelled.contains("cancelled"));
        assert!(granted.borrow().is_empty());
        assert_eq!(unrevoked_calls.get(), 0);

        let authorized = super::authorize_plugin_directory_checked(
            &typed_str,
            Some(root.path()),
            |dir| granted.borrow().contains(dir),
            |_| Ok(None),
            |_| Ok(false),
            |_| Ok(()),
            |_| true,
            |dir| {
                granted.borrow_mut().insert(dir.to_path_buf());
                Ok(())
            },
            |_| {
                unrevoked_calls.set(unrevoked_calls.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(authorized, fs::canonicalize(&typed_dir).unwrap());
        assert_eq!(unrevoked_calls.get(), 1);

        // Non-revoked already-allowed directory takes the shortcut without prompting.
        let reauthorized = super::authorize_plugin_directory_checked(
            &typed_str,
            Some(root.path()),
            |dir| granted.borrow().contains(dir),
            |_| Ok(None),
            |_| Ok(false),
            |_| Ok(()),
            |_| panic!("should not re-prompt when already allowed and not revoked"),
            |_| panic!("should not re-grant when already allowed and not revoked"),
            |_| panic!("should not clear revocation when none is recorded"),
        )
        .unwrap();
        assert_eq!(reauthorized, authorized);

        // When a recorded revocation exists, even an already-allowed live scope
        // MUST require native confirmation before clearing the revocation.
        let revoked_declined = super::authorize_plugin_directory_checked(
            &typed_str,
            Some(root.path()),
            |dir| granted.borrow().contains(dir),
            |_| Ok(None),
            |_| Ok(true),
            |_| Ok(()),
            |_| false,
            |_| Ok(()),
            |_| {
                unrevoked_calls.set(unrevoked_calls.get() + 1);
                Ok(())
            },
        )
        .unwrap_err();
        assert!(revoked_declined.contains("cancelled"));
        assert_eq!(unrevoked_calls.get(), 1);

        let revoked_confirmed = super::authorize_plugin_directory_checked(
            &typed_str,
            Some(root.path()),
            |dir| granted.borrow().contains(dir),
            |_| Ok(None),
            |_| Ok(true),
            |_| Ok(()),
            |_| true,
            |_| Ok(()),
            |_| {
                unrevoked_calls.set(unrevoked_calls.get() + 1);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(revoked_confirmed, authorized);
        assert_eq!(unrevoked_calls.get(), 2);

        let mut typed_errors = Vec::new();
        let typed_roots =
            super::plugin_roots_checked(vec![typed_str], plugins_dir, &mut typed_errors, |dir| {
                granted.borrow().contains(dir)
            });
        assert!(typed_errors.is_empty());
        assert!(typed_roots.contains(&authorized));

        // Symlink inside an authorized plugin directory pointing outside is
        // rejected unless the target itself has an independent grant.
        #[cfg(unix)]
        {
            let outside_dir = root.path().join("outside");
            fs::create_dir_all(&outside_dir).unwrap();
            let outside_zip = outside_dir.join("escape.zip");
            fs::write(&outside_zip, make_zip("escape-plugin", "1.0.0")).unwrap();
            let link_zip = typed_dir.join("link.zip");
            std::os::unix::fs::symlink(&outside_zip, &link_zip).unwrap();

            let mut escaped_bundles = Vec::new();
            let mut escaped_errors = Vec::new();
            super::scan_external_plugin_directory_checked(
                &typed_dir,
                &mut escaped_bundles,
                &mut escaped_errors,
                |_| false,
                |_| false,
            );
            assert!(escaped_bundles.is_empty());
            assert!(escaped_errors.iter().any(|e| e
                .message
                .contains("outside the authorized plugin directory")));
        }

        // Explicitly forbidden child inside an allowed root is rejected even
        // though it is contained inside the root directory.
        let denied_root = root.path().join("denied-scan");
        fs::create_dir_all(&denied_root).unwrap();
        let denied_zip = denied_root.join("denied.zip");
        fs::write(&denied_zip, make_zip("denied-plugin", "1.0.0")).unwrap();
        let canonical_denied = fs::canonicalize(&denied_zip).unwrap();
        let mut denied_bundles = Vec::new();
        let mut denied_errors = Vec::new();
        super::scan_external_plugin_directory_checked(
            &denied_root,
            &mut denied_bundles,
            &mut denied_errors,
            |_| true,
            |p| p == canonical_denied,
        );
        assert!(denied_bundles.is_empty());
        assert!(denied_errors
            .iter()
            .any(|e| e.message.contains("explicitly forbidden")));

        // Unpacked bundle whose entry or asset resides in an explicitly forbidden
        // subfolder is rejected during scan and asset read.
        let unpacked_root = root.path().join("unpacked-denied-entry");
        let private_sub = unpacked_root.join("private");
        fs::create_dir_all(&private_sub).unwrap();
        fs::write(
            unpacked_root.join("plugin.json"),
            r#"{"id":"sub-plugin","name":"Sub","version":"1.0.0","entry":"private/index.js"}"#,
        )
        .unwrap();
        let private_entry = private_sub.join("index.js");
        fs::write(&private_entry, "export default {};").unwrap();
        let canonical_private_entry = fs::canonicalize(&private_entry).unwrap();
        let mut sub_bundles = Vec::new();
        let mut sub_errors = Vec::new();
        super::scan_external_plugin_directory_checked(
            &unpacked_root,
            &mut sub_bundles,
            &mut sub_errors,
            |_| true,
            |p| p == canonical_private_entry,
        );
        assert!(sub_bundles.is_empty());
        assert!(sub_errors
            .iter()
            .any(|e| e.message.contains("explicitly forbidden")));

        let asset_err = super::read_directory_plugin_asset_bytes_checked(
            &unpacked_root,
            "private/index.js",
            |p| p == canonical_private_entry,
        )
        .unwrap_err();
        assert!(asset_err.contains("explicitly forbidden"), "{asset_err}");

        // Nonexistent additional plugin directory is skipped silently without error.
        let missing_dir = root.path().join("does-not-exist-yet");
        let mut missing_errors = Vec::new();
        let _ = super::plugin_roots_checked(
            vec![missing_dir.to_string_lossy().into_owned()],
            root.path().join("plugins"),
            &mut missing_errors,
            |_| true,
        );
        assert!(missing_errors.is_empty());
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn keeps_manifest_engines_and_assistant() {
        let manifest_json = r#"{"id":"kept","name":"Kept","version":"1.0.0","entry":"index.js","engines":["maplibre"],"assistant":{"description":"Searches a catalogue"}}"#;
        let root = env::temp_dir().join(format!("geolibre-manifest-fields-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let folder = root.join("kept");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("plugin.json"), manifest_json).unwrap();
        fs::write(folder.join("index.js"), "export default {};").unwrap();
        let zip_path = root.join("kept.zip");
        fs::write(
            &zip_path,
            zip_with_contents(&[
                ("plugin.json", manifest_json.as_bytes()),
                ("index.js", b"export default {};"),
            ]),
        )
        .unwrap();

        let from_folder =
            super::load_external_plugin_directory_checked(&folder, "kept", &|_| false).unwrap();
        let from_zip = super::load_external_plugin_archive(&zip_path, "kept.zip").unwrap();
        let expected: serde_json::Value = serde_json::from_str(manifest_json).unwrap();
        for bundle in [from_folder, from_zip] {
            // What the web side receives.
            assert_eq!(serde_json::to_value(&bundle.manifest).unwrap(), expected);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(not(feature = "mas"))]
    #[test]
    fn reads_external_plugin_archive_manifest_with_plugin_api_version() {
        let root = env::temp_dir().join(format!(
            "geolibre-read-manifest-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let zip_path = root.join("future.zip");
        let manifest_json = r#"{"id":"future-plugin","name":"Future Plugin","version":"2.0.0","entry":"dist/index.js","pluginApiVersion":"^2.0.0"}"#;
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        writer
            .start_file("future-plugin/plugin.json", options)
            .unwrap();
        writer.write_all(manifest_json.as_bytes()).unwrap();
        writer
            .start_file("future-plugin/dist/index.js", options)
            .unwrap();
        writer.write_all(b"export default {};").unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        fs::write(&zip_path, bytes).unwrap();

        let manifest = super::read_external_plugin_archive_manifest_checked(
            &zip_path.to_string_lossy(),
            |_| true,
        )
        .unwrap();
        assert_eq!(manifest.id, "future-plugin");
        assert_eq!(manifest.name, "Future Plugin");
        assert_eq!(manifest.plugin_api_version.as_deref(), Some("^2.0.0"));

        let scope_err = super::read_external_plugin_archive_manifest_checked(
            &zip_path.to_string_lossy(),
            |_| false,
        )
        .err()
        .expect("out-of-scope path must be rejected");
        assert!(scope_err.contains("outside the authorized filesystem scope"));

        // Explicit `"pluginApiVersion": null` must fail deserialization rather
        // than silently becoming `None`.
        let null_zip_path = root.join("null-api.zip");
        let null_manifest = r#"{"id":"null-plugin","name":"Null Plugin","version":"1.0.0","entry":"dist/index.js","pluginApiVersion":null}"#;
        let mut null_writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        null_writer.start_file("plugin.json", options).unwrap();
        null_writer.write_all(null_manifest.as_bytes()).unwrap();
        null_writer.start_file("dist/index.js", options).unwrap();
        null_writer.write_all(b"export default {};").unwrap();
        fs::write(&null_zip_path, null_writer.finish().unwrap().into_inner()).unwrap();
        let null_err = super::read_external_plugin_archive_manifest_checked(
            &null_zip_path.to_string_lossy(),
            |_| true,
        )
        .err()
        .expect("explicit null pluginApiVersion must be rejected");
        assert!(
            null_err.contains("Could not parse plugin.json"),
            "{null_err}"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
