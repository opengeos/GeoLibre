//! Project files handed to the app by the operating system (argv, a second
//! launch, or a macOS open event), the queue the webview drains, and the
//! guarded `read_project_file` command.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

const OPEN_PROJECT_FILES_EVENT: &str = "open-project-files";
/// Maximum bytes `read_project_file` will read into memory over the IPC bridge;
/// shared with `write_project_file` so what saves can be reopened.
use crate::local_files::MAX_PROJECT_FILE_BYTES;
/// Label prefix for secondary project workspace windows (matched by
/// `capabilities/default.json` as `"workspace-*"`, keeping `"oauthPopup*"` out).
const WORKSPACE_WINDOW_PREFIX: &str = "workspace-";

#[cfg(desktop)]
static WORKSPACE_WINDOW_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(crate) struct PendingProjectPaths(pub(crate) Mutex<VecDeque<String>>);

/// Startup intent attached to a newly spawned workspace window and consumed
/// once by its webview before React chooses the initial workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowLaunchIntent {
    /// `"new"` for a blank workspace window or `"file"` for a specific project file.
    pub(crate) mode: String,
    /// Project path to open when `mode == "file"`.
    pub(crate) path: Option<String>,
}

/// Result returned by `open_project_window`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenProjectWindowResult {
    pub(crate) label: String,
    pub(crate) focused_existing: bool,
}

#[derive(Default)]
pub(crate) struct WindowLaunchIntents(pub(crate) Mutex<HashMap<String, WindowLaunchIntent>>);

/// Tracks which project file path each open workspace window currently holds,
/// storing `(normalized_lookup_key, display_path)` so duplicate checks match
/// canonical paths while reloads preserve the caller's original path string.
#[derive(Default)]
pub(crate) struct OpenProjectWindows(pub(crate) Mutex<HashMap<String, (String, String)>>);

pub(crate) fn is_workspace_window_label(label: &str) -> bool {
    label == "main" || label.starts_with(WORKSPACE_WINDOW_PREFIX)
}

pub(crate) fn is_allowed_http_project_url(value: &str) -> bool {
    let trimmed = value.trim();
    tauri::Url::parse(trimmed)
        .ok()
        .is_some_and(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
}

fn is_allowed_window_project_target(app: &tauri::AppHandle, value: &str) -> bool {
    let trimmed = value.trim();
    if is_allowed_project_path(trimmed) || is_allowed_http_project_url(trimmed) {
        return true;
    }
    // Allow a bare `.json` file only when the user explicitly authorized it via
    // a native file picker (so Tauri's fs scope already grants access).
    if crate::local_files::is_safe_absolute_path(trimmed)
        && trimmed.to_ascii_lowercase().ends_with(".json")
    {
        if let Ok(canonical) = fs::canonicalize(trimmed) {
            let resolved_raw = canonical.to_string_lossy();
            if !crate::local_files::is_unc_resolved_path(&resolved_raw)
                && resolved_raw.to_ascii_lowercase().ends_with(".json")
                && app.fs_scope().is_allowed(&canonical)
            {
                return true;
            }
        }
    }
    false
}

fn normalize_project_key(path: &str) -> String {
    let trimmed = path.trim();
    if is_allowed_http_project_url(trimmed) {
        return trimmed.to_string();
    }
    let resolved = fs::canonicalize(trimmed)
        .map(|canonical| project_path_string(&canonical))
        .unwrap_or_else(|_| trimmed.to_string());
    #[cfg(target_os = "windows")]
    {
        resolved.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        resolved
    }
}

impl WindowLaunchIntents {
    pub(crate) fn insert(&self, label: String, intent: WindowLaunchIntent) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(label, intent);
    }

    pub(crate) fn take(&self, label: &str) -> Option<WindowLaunchIntent> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(label)
    }

    pub(crate) fn contains(&self, label: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(label)
    }
}

impl OpenProjectWindows {
    pub(crate) fn set_path(&self, label: &str, path: Option<&str>) {
        // Normalize before taking the lock so `fs::canonicalize` does not stall
        // lookups from other windows while holding the mutex.
        let entry = path
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|trimmed| (normalize_project_key(trimmed), trimmed.to_string()));
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match entry {
            Some(pair) => {
                guard.insert(label.to_string(), pair);
            }
            None => {
                guard.remove(label);
            }
        }
    }

    pub(crate) fn remove(&self, label: &str) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(label);
    }

    pub(crate) fn get(&self, label: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(label)
            .map(|(_, display_path)| display_path.clone())
    }

    pub(crate) fn find_labels_for_path(&self, path: &str) -> Vec<String> {
        let key = normalize_project_key(path);
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter_map(|(label, (open_key, _))| (open_key == &key).then(|| label.clone()))
            .collect()
    }

    /// Atomically check whether any active window already owns `path` and, if
    /// none does, reserve `label -> (normalized(path), trimmed(path))` under the
    /// same mutex so concurrent open requests cannot spawn duplicate windows for
    /// the same file.
    #[cfg(desktop)]
    pub(crate) fn try_reserve_path(
        &self,
        label: &str,
        path: &str,
        mut is_active: impl FnMut(&str) -> bool,
    ) -> Result<(), String> {
        let trimmed = path.trim().to_string();
        let key = normalize_project_key(&trimmed);
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut stale = Vec::new();
        let mut existing: Option<String> = None;
        for (other_label, (open_key, _)) in guard.iter() {
            if open_key == &key {
                if is_active(other_label) {
                    existing = Some(other_label.clone());
                    break;
                }
                stale.push(other_label.clone());
            }
        }
        for stale_label in stale {
            guard.remove(&stale_label);
        }
        if let Some(owner) = existing {
            return Err(owner);
        }
        guard.insert(label.to_string(), (key, trimmed));
        Ok(())
    }
}

pub(crate) fn current_working_directory() -> PathBuf {
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn has_geolibre_project_extension(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    lower.ends_with(".geolibre") || lower.ends_with(".geolibre.json")
}

fn project_path_string(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(target_os = "windows")]
    if let Some(unprefixed) = value.strip_prefix(r"\\?\") {
        return unprefixed.to_string();
    }
    value.into_owned()
}

/// A launch argument as a local path.
///
/// The Linux desktop entry uses the `%u` field code, which is the only one that
/// serves both the project file association and the OAuth callback scheme, and
/// it hands over a URI. GIO localizes `file://` to a plain path before exec, but
/// KIO and others do not, so both spellings arrive in practice (#2671).
///
/// Anything that is not a resolvable local `file://` URI is passed through
/// untouched, so a non-UTF-8 path keeps its original bytes and a URI that names
/// a remote host falls through to the caller's extension and canonicalize
/// checks, which reject it.
fn launch_argument_path(argument: std::ffi::OsString) -> PathBuf {
    if let Some(text) = argument.to_str() {
        // Scheme comparison is case-insensitive per RFC 3986. Every real
        // launcher emits lowercase, but matching exactly would silently drop
        // the launch rather than fall back to anything useful.
        if text
            .get(..7)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file://"))
        {
            if let Some(path) = tauri::Url::parse(text)
                .ok()
                .and_then(|url| url.to_file_path().ok())
            {
                return path;
            }
        }
    }
    PathBuf::from(argument)
}

/// Resolve existing GeoLibre project files supplied by the operating system.
///
/// Other CLI flags are deliberately ignored. Resolving the path before it
/// reaches the webview both handles a relative command-line path correctly and
/// prevents a symlink with a project-looking name from bypassing the existing
/// `read_project_file` extension check.
pub(crate) fn project_paths_from_args<I>(args: I, cwd: &Path) -> Vec<String>
where
    I: IntoIterator<Item = std::ffi::OsString>,
{
    args.into_iter()
        .filter_map(|argument| {
            let candidate = launch_argument_path(argument);
            if !has_geolibre_project_extension(&candidate) {
                return None;
            }
            let absolute = if candidate.is_absolute() {
                candidate
            } else {
                cwd.join(candidate)
            };
            let canonical = fs::canonicalize(absolute).ok()?;
            if !canonical.is_file() || !has_geolibre_project_extension(&canonical) {
                return None;
            }
            let path = project_path_string(&canonical);
            is_allowed_project_path(&path).then_some(path)
        })
        .collect()
}

fn first_live_workspace_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window("main") {
        return Some(window);
    }
    let mut labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| is_workspace_window_label(label))
        .cloned()
        .collect();
    labels.sort();
    labels
        .first()
        .and_then(|label| app.get_webview_window(label))
}

pub(crate) fn enqueue_project_paths(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    app.state::<PendingProjectPaths>()
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .extend(paths);
    if let Some(target_window) = first_live_workspace_window(app) {
        let _ = app.emit_to(
            tauri::EventTarget::webview_window(target_window.label()),
            OPEN_PROJECT_FILES_EVENT,
            (),
        );
    } else {
        let _ = app.emit(OPEN_PROJECT_FILES_EVENT, ());
    }
}

pub(crate) fn focus_window(window: &tauri::WebviewWindow) {
    // `unminimize` is desktop-only in Tauri v2: there is no minimized state
    // on mobile, and referencing it fails to compile for both
    // aarch64-linux-android and aarch64-apple-ios.
    #[cfg(desktop)]
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

#[cfg(mobile)]
pub(crate) fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        focus_window(&window);
    }
}

pub(crate) fn focus_any_workspace_window(app: &tauri::AppHandle) {
    if let Some(window) = first_live_workspace_window(app) {
        focus_window(&window);
    }
}

fn find_and_focus_open_project(app: &tauri::AppHandle, path: &str) -> Option<String> {
    let open_windows = app.state::<OpenProjectWindows>();
    let intents = app.state::<WindowLaunchIntents>();
    for label in open_windows.find_labels_for_path(path) {
        // Check `intents` before `get_webview_window` so a window handing off
        // from startup intent to live webview is never pruned as stale.
        let has_intent = intents.contains(&label);
        if let Some(window) = app.get_webview_window(&label) {
            focus_window(&window);
            return Some(label);
        }
        if has_intent {
            return Some(label);
        }
        // Prune stale entry if a window was destroyed before cleanup ran.
        open_windows.remove(&label);
    }
    None
}

#[cfg(desktop)]
fn spawn_workspace_window(
    app: &tauri::AppHandle,
    intent: WindowLaunchIntent,
) -> Result<OpenProjectWindowResult, String> {
    let mut window_config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| "GeoLibre Desktop requires a main window config".to_string())?;
    let id = WORKSPACE_WINDOW_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let label = format!("{WORKSPACE_WINDOW_PREFIX}{epoch_ms}-{id}");
    window_config.label = label.clone();

    let intents = app.state::<WindowLaunchIntents>();
    // Insert the launch intent before publishing the path reservation so a
    // concurrent `find_and_focus_open_project` never sees an unbacked reservation
    // and prunes it as stale.
    intents.insert(label.clone(), intent.clone());
    if let Some(path) = intent.path.as_deref() {
        let open_windows = app.state::<OpenProjectWindows>();
        if let Err(existing_label) = open_windows.try_reserve_path(&label, path, |owner| {
            // Check `intents` before `get_webview_window` to preserve liveness
            // across the intent-to-webview handoff.
            intents.contains(owner) || app.get_webview_window(owner).is_some()
        }) {
            intents.take(&label);
            if let Some(existing_window) = app.get_webview_window(&existing_label) {
                focus_window(&existing_window);
            }
            return Ok(OpenProjectWindowResult {
                label: existing_label,
                focused_existing: true,
            });
        }
    }

    let app_handle = app.clone();
    let build_result =
        tauri::WebviewWindowBuilder::from_config(app, &window_config).and_then(|builder| {
            builder
                .on_new_window(move |url, features| {
                    crate::create_oauth_popup_window(app_handle.clone(), url, features)
                })
                .build()
        });

    match build_result {
        Ok(window) => {
            focus_window(&window);
            Ok(OpenProjectWindowResult {
                label,
                focused_existing: false,
            })
        }
        Err(error) => {
            intents.take(&label);
            app.state::<OpenProjectWindows>().remove(&label);
            Err(format!("Could not open a new project window: {error}"))
        }
    }
}

#[cfg(mobile)]
fn spawn_workspace_window(
    _app: &tauri::AppHandle,
    _intent: WindowLaunchIntent,
) -> Result<OpenProjectWindowResult, String> {
    Err("Multiple project windows are only available on desktop.".to_string())
}

/// Handle project paths delivered by the operating system to an already-running
/// instance (second launch on Windows/Linux or macOS Open event).
///
/// Each file opens in its own workspace window (or focuses the window that
/// already holds it) so opening a second project does not replace the user's
/// active workspace (GeoLibre#3983). New-window creation (`spawn_workspace_window`)
/// is dispatched onto Tauri's async runtime so synchronous single-instance
/// callbacks on Windows do not deadlock WebView2's event loop during creation.
pub(crate) fn handle_external_project_paths(app: &tauri::AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        focus_any_workspace_window(app);
        return;
    }
    let mut to_spawn = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    for path in paths {
        let key = normalize_project_key(&path);
        if !seen_keys.insert(key) {
            continue;
        }
        if find_and_focus_open_project(app, &path).is_some() {
            continue;
        }
        to_spawn.push(path);
    }
    if to_spawn.is_empty() {
        return;
    }
    #[cfg(desktop)]
    {
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut fallback = Vec::new();
            for path in to_spawn {
                // Recheck immediately before spawning so concurrent OS-open
                // deliveries for the same project focus the existing window.
                if find_and_focus_open_project(&app_handle, &path).is_some() {
                    continue;
                }
                let intent = WindowLaunchIntent {
                    mode: "file".to_string(),
                    path: Some(path.clone()),
                };
                if spawn_workspace_window(&app_handle, intent).is_err() {
                    fallback.push(path);
                }
            }
            if !fallback.is_empty() {
                enqueue_project_paths(&app_handle, fallback);
                focus_any_workspace_window(&app_handle);
            }
        });
    }
    #[cfg(mobile)]
    {
        enqueue_project_paths(app, to_spawn);
        focus_main_window(app);
    }
}

/// Clean up per-window tracking when a workspace window is destroyed.
pub(crate) fn cleanup_window_state(app: &tauri::AppHandle, label: &str) {
    if let Some(intents) = app.try_state::<WindowLaunchIntents>() {
        intents.take(label);
    }
    if let Some(open_windows) = app.try_state::<OpenProjectWindows>() {
        open_windows.remove(label);
    }
}

/// Open a new workspace window, either blank (`path: None`) or pointing at an
/// existing project file / URL (`path: Some(...)`). If that project is already
/// open in another window, focus that window instead.
///
/// Declared `async` so Tauri executes it off the main thread and
/// `WebviewWindowBuilder::build()` cannot deadlock on Windows WebView2.
#[tauri::command]
pub(crate) async fn open_project_window(
    app: tauri::AppHandle,
    webview: tauri::WebviewWindow,
    path: Option<String>,
    mode: Option<String>,
) -> Result<OpenProjectWindowResult, String> {
    if !is_workspace_window_label(webview.label()) {
        return Err("Only GeoLibre workspace windows can open project windows.".to_string());
    }
    if let Some(raw_path) = path {
        let trimmed = raw_path.trim().to_string();
        if !is_allowed_window_project_target(&app, &trimmed) {
            return Err(format!(
                "Refusing to open \"{trimmed}\": a project must be a valid local project file or HTTP(S) URL"
            ));
        }
        if let Some(existing_label) = find_and_focus_open_project(&app, &trimmed) {
            return Ok(OpenProjectWindowResult {
                label: existing_label,
                focused_existing: true,
            });
        }
        return spawn_workspace_window(
            &app,
            WindowLaunchIntent {
                mode: "file".to_string(),
                path: Some(trimmed),
            },
        );
    }

    let resolved_mode = match mode.as_deref() {
        Some("new") | None => "new".to_string(),
        Some(other) => {
            return Err(format!("Unsupported window launch mode \"{other}\"."));
        }
    };
    spawn_workspace_window(
        &app,
        WindowLaunchIntent {
            mode: resolved_mode,
            path: None,
        },
    )
}

/// Consume the launch intent for the calling window, if it was spawned via
/// `open_project_window` or an OS open-file event. On a webview reload of a
/// secondary workspace window that already had a project open, falls back to
/// its registered open project path so recovery reloads reopen the same project.
#[tauri::command]
pub(crate) fn take_window_launch_intent(
    webview: tauri::WebviewWindow,
    intents: tauri::State<'_, WindowLaunchIntents>,
    open_windows: tauri::State<'_, OpenProjectWindows>,
) -> Option<WindowLaunchIntent> {
    if !is_workspace_window_label(webview.label()) {
        return None;
    }
    if let Some(intent) = intents.take(webview.label()) {
        return Some(intent);
    }
    if webview.label() != "main" {
        if let Some(path) = open_windows.get(webview.label()) {
            return Some(WindowLaunchIntent {
                mode: "file".to_string(),
                path: Some(path),
            });
        }
    }
    None
}

/// Record (or clear) the project path or URL currently open in the calling window.
#[tauri::command]
pub(crate) async fn register_window_project_path(
    app: tauri::AppHandle,
    webview: tauri::WebviewWindow,
    path: Option<String>,
    state: tauri::State<'_, OpenProjectWindows>,
) -> Result<(), String> {
    if !is_workspace_window_label(webview.label()) {
        return Ok(());
    }
    let valid_path = path.filter(|value| is_allowed_window_project_target(&app, value));
    state.set_path(webview.label(), valid_path.as_deref());
    Ok(())
}

/// Drain project paths that arrived through argv or an OS file-open event.
#[tauri::command]
pub(crate) fn take_pending_project_paths(
    state: tauri::State<'_, PendingProjectPaths>,
) -> Vec<String> {
    state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .drain(..)
        .collect()
}

/// Whether `read_project_file` may read `path`: an absolute local path (POSIX
/// `/...` or a Windows drive-letter `C:\...`, never a UNC `\\host\share`), free
/// of `..` traversal, ending in a GeoLibre project extension — `.geolibre` or
/// `.geolibre.json`. These are the canonical formats `saveProject` writes and
/// `isGeoLibreProjectFileName` recognizes in `file-io/paths.ts`.
///
/// Without this, the command was an arbitrary local-file reader: any webview JS
/// or loaded plugin could `invoke("read_project_file", { path: "~/.ssh/id_rsa" })`
/// and receive the contents. A bare `.json` extension is deliberately NOT
/// accepted: plenty of real secrets are JSON (GCP service-account keys,
/// `application_default_credentials.json`, editor/CLI configs with tokens), so
/// requiring the `.geolibre` marker keeps those out while still reading every
/// real project. Byte-oriented like `is_allowed_local_vector_path` so Windows
/// paths behave the same on any host.
pub(crate) fn is_allowed_project_path(path: &str) -> bool {
    if !crate::local_files::is_safe_absolute_path(path) {
        return false;
    }

    let lower = path.to_ascii_lowercase();
    lower.ends_with(".geolibre") || lower.ends_with(".geolibre.json")
}

fn read_project_file_bounded(path: &str, max_bytes: u64) -> Result<String, String> {
    if !is_allowed_project_path(path) {
        return Err(format!(
            "Refusing to read \"{path}\": a project file must be an absolute local path whose name ends in .geolibre or .geolibre.json"
        ));
    }
    // Resolve symlinks and re-check the extension, so a symlink named
    // `*.geolibre`/`*.geolibre.json` can't redirect the read to an arbitrary
    // target (e.g. `~/notes.geolibre.json -> ~/.ssh/id_rsa`). Only the resolved
    // extension is re-checked (not the full guard): `canonicalize` yields a
    // `\\?\C:\…` verbatim path on Windows, which the UNC check would reject.
    let canonical =
        fs::canonicalize(path).map_err(|error| format!("Could not read project file: {error}"))?;
    let resolved_raw = canonical.to_string_lossy();
    if crate::local_files::is_unc_resolved_path(&resolved_raw) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a network path"
        ));
    }
    let resolved = resolved_raw.to_ascii_lowercase();
    if !(resolved.ends_with(".geolibre") || resolved.ends_with(".geolibre.json")) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a non-project file"
        ));
    }
    let meta = fs::metadata(&canonical)
        .map_err(|error| format!("Could not read project file: {error}"))?;
    if !meta.is_file() {
        return Err(format!("Refusing to read \"{path}\": not a regular file"));
    }
    crate::fs_util::read_to_string_bounded(&canonical, max_bytes)
        .map_err(|error| format!("Could not read project file: {error}"))
}

#[tauri::command]
pub(crate) async fn read_project_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_project_file_bounded(&path, MAX_PROJECT_FILE_BYTES)
    })
    .await
    .map_err(|error| format!("Could not read project file: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::is_allowed_project_path;
    #[cfg(not(feature = "mas"))]
    use super::{project_path_string, project_paths_from_args};
    #[cfg(not(feature = "mas"))]
    use crate::test_support::ScratchDir;
    #[cfg(not(feature = "mas"))]
    use std::ffi::OsString;

    #[cfg(not(feature = "mas"))]
    #[test]
    fn resolves_only_existing_project_arguments() {
        let root = ScratchDir::new("project-arguments");
        let short = root.path().join("short.geolibre");
        let legacy = root.path().join("legacy.geolibre.json");
        let ordinary_json = root.path().join("ordinary.json");
        std::fs::write(&short, "{}").unwrap();
        std::fs::write(&legacy, "{}").unwrap();
        std::fs::write(&ordinary_json, "{}").unwrap();

        let paths = project_paths_from_args(
            [
                OsString::from("--verbose"),
                OsString::from("short.geolibre"),
                legacy.clone().into_os_string(),
                ordinary_json.into_os_string(),
                OsString::from("missing.geolibre"),
            ],
            root.path(),
        );

        assert_eq!(
            paths,
            [
                project_path_string(&short.canonicalize().unwrap()),
                project_path_string(&legacy.canonicalize().unwrap()),
            ]
        );
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn accepts_file_uri_arguments_from_linux_launchers() {
        let root = ScratchDir::new("project-argument-file-uri");
        let spaced = root.path().join("my project.geolibre");
        std::fs::write(&spaced, "{}").unwrap();
        let canonical = spaced.canonicalize().unwrap();
        // Percent-encoded, exactly as a launcher that does not localize `%u`
        // spells it. The bare path spelling is covered above.
        let uri = format!(
            "file://{}",
            canonical
                .to_str()
                .unwrap()
                .replace('%', "%25")
                .replace(' ', "%20")
        );

        assert_eq!(
            project_paths_from_args([OsString::from(uri)], root.path()),
            [project_path_string(&canonical)]
        );
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn accepts_file_uris_whatever_the_scheme_casing() {
        let root = ScratchDir::new("project-argument-uri-casing");
        let project = root.path().join("cased.geolibre");
        std::fs::write(&project, "{}").unwrap();
        let canonical = project.canonicalize().unwrap();

        for scheme in ["file", "FILE", "File"] {
            assert_eq!(
                project_paths_from_args(
                    [OsString::from(format!(
                        "{scheme}://{}",
                        canonical.to_str().unwrap()
                    ))],
                    root.path()
                ),
                [project_path_string(&canonical)],
                "{scheme}:// was not accepted"
            );
        }
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn rejects_file_uris_that_name_a_remote_host() {
        let root = ScratchDir::new("project-argument-remote-uri");
        assert!(project_paths_from_args(
            [OsString::from("file://example.com/shared/project.geolibre")],
            root.path()
        )
        .is_empty());
    }

    #[cfg(all(unix, not(feature = "mas")))]
    #[test]
    fn rejects_project_named_symlinks_to_other_file_types() {
        let root = ScratchDir::new("project-argument-symlink");
        let target = root.path().join("private.json");
        let link = root.path().join("looks-safe.geolibre");
        std::fs::write(&target, "{}").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(project_paths_from_args([link.into_os_string()], root.path()).is_empty());
    }

    #[test]
    fn project_path_guard_allows_projects_and_blocks_secrets() {
        assert!(is_allowed_project_path("/home/u/map.geolibre.json"));
        assert!(is_allowed_project_path("/home/u/map.geolibre"));
        assert!(is_allowed_project_path("C:\\Users\\u\\map.geolibre.json"));
        // Secrets and traversal are refused.
        assert!(!is_allowed_project_path("/home/u/.ssh/id_rsa"));
        assert!(!is_allowed_project_path("/home/u/.aws/credentials"));
        assert!(!is_allowed_project_path(
            "/home/u/../../etc/hosts.geolibre.json"
        ));
        assert!(!is_allowed_project_path("relative/map.geolibre.json"));
        assert!(!is_allowed_project_path(
            "\\\\server\\share\\map.geolibre.json"
        ));
        // A bare .json file (e.g. a JSON credential store) is NOT a project.
        assert!(!is_allowed_project_path(
            "/home/u/.config/gcloud/application_default_credentials.json"
        ));
        assert!(!is_allowed_project_path("C:\\Users\\u\\map.json"));
    }

    #[tokio::test]
    async fn read_project_file_reads_async_and_enforces_size_cap() {
        let root = crate::test_support::ScratchDir::new("project-file-cap");
        let project = root.path().join("map.geolibre.json");
        let payload = r#"{"version":1,"layers":[]}"#;
        std::fs::write(&project, payload).unwrap();
        let path = project.to_string_lossy().into_owned();

        assert_eq!(
            super::read_project_file(path.clone()).await.unwrap(),
            payload
        );
        assert_eq!(
            super::read_project_file_bounded(&path, payload.len() as u64).unwrap(),
            payload
        );
        let err = super::read_project_file_bounded(&path, (payload.len() - 1) as u64).unwrap_err();
        assert!(err.contains("size limit"), "{err}");
    }

    #[test]
    fn workspace_window_labels_include_main_and_workspace_and_exclude_popups() {
        assert!(super::is_workspace_window_label("main"));
        assert!(super::is_workspace_window_label("workspace-1"));
        assert!(super::is_workspace_window_label("workspace-42"));
        assert!(!super::is_workspace_window_label("oauthPopup0"));
        assert!(!super::is_workspace_window_label("other"));
    }

    #[test]
    fn window_launch_intents_are_consumed_once_per_label() {
        let intents = super::WindowLaunchIntents::default();
        let intent = super::WindowLaunchIntent {
            mode: "file".to_string(),
            path: Some("/tmp/alpha.geolibre".to_string()),
        };
        intents.insert("workspace-1".to_string(), intent.clone());
        assert_eq!(intents.take("workspace-2"), None);
        assert_eq!(intents.take("workspace-1"), Some(intent));
        assert_eq!(intents.take("workspace-1"), None);
    }

    #[test]
    fn open_project_windows_tracks_normalizes_and_cleans_up_paths() {
        let root = crate::test_support::ScratchDir::new("open-project-windows");
        let alpha = root.path().join("alpha.geolibre");
        let beta = root.path().join("beta.geolibre");
        std::fs::write(&alpha, "{}").unwrap();
        std::fs::write(&beta, "{}").unwrap();
        let alpha_path = alpha.to_string_lossy().into_owned();
        let beta_path = beta.to_string_lossy().into_owned();

        let registry = super::OpenProjectWindows::default();
        registry.set_path("main", Some(&alpha_path));
        registry.set_path("workspace-1", Some(&beta_path));

        assert_eq!(registry.find_labels_for_path(&alpha_path), vec!["main"]);
        assert_eq!(
            registry.find_labels_for_path(&beta_path),
            vec!["workspace-1"]
        );

        // Clearing a window's path removes it from duplicate lookup.
        registry.set_path("main", None);
        assert!(registry.find_labels_for_path(&alpha_path).is_empty());

        // Removing a destroyed window cleans up its mapping.
        registry.remove("workspace-1");
        assert!(registry.find_labels_for_path(&beta_path).is_empty());
    }
}
