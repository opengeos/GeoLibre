//! Image selection without persistent scope grants: the native image picker,
//! the one-shot allowlist `read_selected_image` consumes, and the startup
//! cleanup of legacy per-image grants in the persisted-scope files.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_fs::FsExt;

const PERSISTED_SCOPE_FILES: [&str; 2] = [".persisted-scope", ".persisted-scope-asset"];
const REVOKED_SCOPES_FILE: &str = "revoked-scopes.json";
const REVOKED_SCOPES_CORRUPT_FILE: &str = "revoked-scopes.json.corrupt";
/// Tracks child-exclusion patterns GeoLibre added to `.persisted-scope*`'s
/// `forbidden_patterns` so startup pruning can strip stale exclusions even if
/// `tauri-plugin-persisted-scope` re-saved live `forbidden_patterns` after a
/// re-pin during a previous session.
const MANAGED_EXCLUSIONS_FILE: &str = "managed-scope-exclusions.json";
const MANAGED_EXCLUSIONS_CORRUPT_FILE: &str = "managed-scope-exclusions.json.corrupt";
static REVOKED_SCOPES_LOCK: Mutex<()> = Mutex::new(());
const PERSISTED_PHOTO_EXTENSIONS: [&str; 6] = [".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif"];
const IMAGE_PICKER_EXTENSIONS: [&str; 8] =
    ["jpg", "jpeg", "png", "webp", "heic", "heif", "tif", "tiff"];
/// Maximum bytes `read_selected_image` will transfer across the IPC bridge.
const MAX_SELECTED_IMAGE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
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
/// as `/data/folder/**`, `/data/folder/*`, `/data/survey[[]1[]]/**`, or
/// `\\?\C:\data\folder\**`) can be matched reliably against literal revoked
/// folder paths. Strips trailing glob operators FIRST, then decodes Tauri's
/// literal glob escapes (`[[]`, `[]]`, `[*]`, `[?]`).
fn normalize_literal_path(path: &str) -> String {
    let mut normalized = path.trim().replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = rest.to_string();
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    #[cfg(windows)]
    {
        normalized.make_ascii_lowercase();
    }
    normalized
}

/// Escape a literal path so Tauri's glob matcher treats it verbatim (inverse of
/// `unescape_tauri_scope_glob`). Single pass so `[`/`]` escapes are not
/// re-escaped.
fn escape_tauri_scope_glob(literal: &str) -> String {
    let mut out = String::with_capacity(literal.len());
    for ch in literal.chars() {
        match ch {
            '[' => out.push_str("[[]"),
            ']' => out.push_str("[]]"),
            '*' => out.push_str("[*]"),
            '?' => out.push_str("[?]"),
            _ => out.push(ch),
        }
    }
    out
}

fn normalize_scope_pattern(pattern: &str) -> String {
    let mut normalized = pattern.trim().replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = rest.to_string();
    }
    loop {
        if let Some(stripped) = normalized.strip_suffix("/**") {
            normalized = if stripped.is_empty() {
                "/".to_string()
            } else {
                stripped.to_string()
            };
        } else if let Some(stripped) = normalized.strip_suffix("/*") {
            normalized = if stripped.is_empty() {
                "/".to_string()
            } else {
                stripped.to_string()
            };
        } else if normalized.len() > 1 && normalized.ends_with('/') {
            normalized.pop();
        } else {
            break;
        }
    }
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut literal = crate::local_files::unescape_tauri_scope_glob(&normalized);
    #[cfg(windows)]
    {
        literal.make_ascii_lowercase();
    }
    literal
}

fn normalized_path_within(candidate_norm: &str, prefix_norm: &str) -> bool {
    if prefix_norm.is_empty() {
        return false;
    }
    if candidate_norm == prefix_norm {
        return true;
    }
    if prefix_norm == "/" {
        return candidate_norm.starts_with('/');
    }
    candidate_norm
        .strip_prefix(prefix_norm)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn scope_pattern_matches_revoked(pattern: &str, revoked_literal_norm: &str) -> bool {
    normalized_path_within(&normalize_scope_pattern(pattern), revoked_literal_norm)
}

fn literal_path_matches_prefix(candidate_literal: &str, prefix_literal_norm: &str) -> bool {
    normalized_path_within(
        &normalize_literal_path(candidate_literal),
        prefix_literal_norm,
    )
}

/// Returns `true` when `allowed` is a recursive directory grant (`/**`) whose
/// root is a strict ancestor of `revoked_literal_norm`.
fn is_recursive_ancestor_grant(allowed: &str, revoked_literal_norm: &str) -> bool {
    let trimmed = allowed.trim().replace('\\', "/");
    if !trimmed.ends_with("/**") {
        return false;
    }
    let allowed_norm = normalize_scope_pattern(allowed);
    if allowed_norm.is_empty() || allowed_norm == revoked_literal_norm {
        return false;
    }
    normalized_path_within(revoked_literal_norm, &allowed_norm)
}

enum RevokedScopesReadError {
    Corrupt(String),
    Io(String),
}

impl RevokedScopesReadError {
    fn into_string(self) -> String {
        match self {
            Self::Corrupt(msg) | Self::Io(msg) => msg,
        }
    }
}

fn read_revoked_scopes_in_dir_typed(
    app_data_dir: &Path,
) -> Result<Vec<String>, RevokedScopesReadError> {
    let path = app_data_dir.join(REVOKED_SCOPES_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(RevokedScopesReadError::Io(format!(
                "Could not read {}: {error}",
                path.display()
            )));
        }
    };
    serde_json::from_slice::<Vec<String>>(&bytes).map_err(|error| {
        RevokedScopesReadError::Corrupt(format!("Could not parse {}: {error}", path.display()))
    })
}

fn read_revoked_scopes_in_dir(app_data_dir: &Path) -> Result<Vec<String>, String> {
    read_revoked_scopes_in_dir_typed(app_data_dir).map_err(RevokedScopesReadError::into_string)
}

fn quarantine_corrupt_file(src: &Path, dst: &Path) -> Result<(), String> {
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    match fs::remove_file(src) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Could not quarantine or remove corrupt {}: {error}",
            src.display()
        )),
    }
}

fn quarantine_corrupt_revoked_scopes(app_data_dir: &Path) -> Result<(), String> {
    quarantine_corrupt_file(
        &app_data_dir.join(REVOKED_SCOPES_FILE),
        &app_data_dir.join(REVOKED_SCOPES_CORRUPT_FILE),
    )
}

fn write_persisted_scope_state_atomic(
    path: &Path,
    state: &PersistedScopeState,
) -> Result<(), String> {
    let compacted = bincode::serialize(state)
        .map_err(|error| format!("Could not serialize {}: {error}", path.display()))?;
    crate::fs_util::write_file_atomic(
        path,
        &compacted,
        crate::fs_util::AtomicWriteOptions {
            create_parents: true,
            owner_only_unix: true,
            sync: true,
            preserve_permissions: None,
        },
    )
    .map_err(|error| format!("Could not update {}: {error}", path.display()))
}

fn persist_scope_snapshots_in_dir_locked(
    app_data_dir: &Path,
    fs_state: &mut PersistedScopeState,
    asset_state: &mut PersistedScopeState,
) -> Result<(), String> {
    let revoked_list = read_revoked_scopes_in_dir(app_data_dir)?;
    let mut managed_exclusions = read_managed_exclusions_in_dir_strict(app_data_dir)?;
    let mut added_managed_exclusions = false;
    sanitize_scope_state_against_revocations(
        fs_state,
        &revoked_list,
        &mut managed_exclusions,
        &mut added_managed_exclusions,
    );
    sanitize_scope_state_against_revocations(
        asset_state,
        &revoked_list,
        &mut managed_exclusions,
        &mut added_managed_exclusions,
    );
    if added_managed_exclusions {
        managed_exclusions.sort();
        write_managed_exclusions_in_dir(app_data_dir, &managed_exclusions)?;
    }
    write_persisted_scope_state_atomic(&app_data_dir.join(PERSISTED_SCOPE_FILES[0]), fs_state)?;
    write_persisted_scope_state_atomic(&app_data_dir.join(PERSISTED_SCOPE_FILES[1]), asset_state)?;
    Ok(())
}

#[cfg(test)]
fn persist_scope_snapshots_in_dir(
    app_data_dir: &Path,
    fs_state: &PersistedScopeState,
    asset_state: &PersistedScopeState,
) -> Result<(), String> {
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut fs_copy = fs_state.clone();
    let mut asset_copy = asset_state.clone();
    persist_scope_snapshots_in_dir_locked(app_data_dir, &mut fs_copy, &mut asset_copy)
}

/// Explicitly persist live `fs_scope` and `asset_protocol_scope` snapshots and
/// return the actual write result (unlike `tauri-plugin-persisted-scope`'s
/// fire-and-forget listener, which discards write errors). Acquires
/// `REVOKED_SCOPES_LOCK` before reading live patterns and holds it through both
/// writes so concurrent checked saves commit in capture order and never write
/// back revoked grants or cleared managed exclusions.
pub(crate) fn persist_live_scopes_checked(app: &tauri::AppHandle) -> Result<(), String> {
    if is_persisted_scope_session_only(app) {
        return Err("Persisted scope replay was suppressed at startup.".to_string());
    }
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let fs_scope = app.fs_scope();
    let asset_scope = app.asset_protocol_scope();
    let mut fs_state = PersistedScopeState {
        allowed_paths: fs_scope
            .allowed_patterns()
            .into_iter()
            .map(|p| p.as_str().to_string())
            .collect(),
        forbidden_patterns: fs_scope
            .forbidden_patterns()
            .into_iter()
            .map(|p| p.as_str().to_string())
            .collect(),
    };
    let mut asset_state = PersistedScopeState {
        allowed_paths: asset_scope
            .allowed_patterns()
            .into_iter()
            .map(|p| p.as_str().to_string())
            .collect(),
        forbidden_patterns: asset_scope
            .forbidden_patterns()
            .into_iter()
            .map(|p| p.as_str().to_string())
            .collect(),
    };
    persist_scope_snapshots_in_dir_locked(&app_data_dir, &mut fs_state, &mut asset_state)
}

fn write_persisted_scope_state_or_unlink(
    path: &Path,
    state: &PersistedScopeState,
) -> Result<(), String> {
    if let Err(error) = write_persisted_scope_state_atomic(path, state) {
        // Prevent persisted-scope from replaying unsanitized grants on restart.
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(())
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

enum ManagedExclusionsReadError {
    Corrupt(String),
    Io(String),
}

impl ManagedExclusionsReadError {
    fn into_string(self) -> String {
        match self {
            Self::Corrupt(msg) | Self::Io(msg) => msg,
        }
    }
}

fn read_managed_exclusions_in_dir_typed(
    app_data_dir: &Path,
) -> Result<Vec<String>, ManagedExclusionsReadError> {
    let path = app_data_dir.join(MANAGED_EXCLUSIONS_FILE);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(ManagedExclusionsReadError::Io(format!(
                "Could not read {}: {error}",
                path.display()
            )));
        }
    };
    serde_json::from_slice::<Vec<String>>(&bytes).map_err(|error| {
        ManagedExclusionsReadError::Corrupt(format!("Could not parse {}: {error}", path.display()))
    })
}

fn read_managed_exclusions_in_dir_strict(app_data_dir: &Path) -> Result<Vec<String>, String> {
    read_managed_exclusions_in_dir_typed(app_data_dir)
        .map_err(ManagedExclusionsReadError::into_string)
}

fn quarantine_corrupt_managed_exclusions(app_data_dir: &Path) -> Result<(), String> {
    quarantine_corrupt_file(
        &app_data_dir.join(MANAGED_EXCLUSIONS_FILE),
        &app_data_dir.join(MANAGED_EXCLUSIONS_CORRUPT_FILE),
    )
}

fn sanitize_scope_state_against_revocations(
    state: &mut PersistedScopeState,
    revoked_list: &[String],
    managed_exclusions: &mut Vec<String>,
    added_managed_exclusions: &mut bool,
) -> bool {
    let mut modified = false;
    let original_allowed = state.allowed_paths.len();
    state.allowed_paths.retain(|allowed| {
        if is_persisted_image_file(allowed) {
            return false;
        }
        !revoked_list
            .iter()
            .any(|rev| scope_pattern_matches_revoked(allowed, rev))
    });
    if state.allowed_paths.len() != original_allowed {
        modified = true;
    }
    // Strip any GeoLibre-managed child exclusions that are no longer present in
    // `revoked-scopes.json`, even if the live `fs::Scope` (which has no
    // `unforbid`) still carried them after a same-session re-pin.
    if !managed_exclusions.is_empty() {
        let before_forbidden = state.forbidden_patterns.len();
        state.forbidden_patterns.retain(|pat| {
            let pat_norm = normalize_scope_pattern(pat);
            let is_managed = managed_exclusions
                .iter()
                .any(|m| normalize_scope_pattern(m) == pat_norm);
            if !is_managed {
                return true;
            }
            revoked_list
                .iter()
                .any(|rev| scope_pattern_matches_revoked(pat, rev))
        });
        if state.forbidden_patterns.len() != before_forbidden {
            modified = true;
        }
    }
    // If a revoked child folder is still covered by a remaining recursive
    // ancestor grant (e.g. `/data/**` remains while `/data/surveys` was
    // unpinned), add explicit exclusions to `forbidden_patterns` so sibling
    // paths under `/data` remain accessible while the revoked child is excluded
    // on replay.
    for rev in revoked_list {
        let covered_by_ancestor = state
            .allowed_paths
            .iter()
            .any(|allowed| is_recursive_ancestor_grant(allowed, rev));
        if !covered_by_ancestor {
            continue;
        }
        let exact = escape_tauri_scope_glob(rev);
        let recursive = if rev == "/" {
            "/**".to_string()
        } else {
            format!("{exact}/**")
        };
        for exclusion in [exact, recursive] {
            if !state.forbidden_patterns.contains(&exclusion) {
                state.forbidden_patterns.push(exclusion.clone());
                modified = true;
            }
            if !managed_exclusions.contains(&exclusion) {
                managed_exclusions.push(exclusion);
                *added_managed_exclusions = true;
            }
        }
    }
    modified
}

fn write_managed_exclusions_in_dir(
    app_data_dir: &Path,
    exclusions: &[String],
) -> Result<(), String> {
    let path = app_data_dir.join(MANAGED_EXCLUSIONS_FILE);
    let json = serde_json::to_vec_pretty(exclusions)
        .map_err(|error| format!("Could not serialize managed scope exclusions: {error}"))?;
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
    .map_err(|error| format!("Could not persist managed scope exclusions: {error}"))
}

enum PersistedScopeReadError {
    Corrupt(String),
    Io(String),
}

impl PersistedScopeReadError {
    fn into_string(self) -> String {
        match self {
            Self::Corrupt(msg) | Self::Io(msg) => msg,
        }
    }
}

fn read_persisted_scope_state_typed(
    path: &Path,
) -> Result<Option<PersistedScopeState>, PersistedScopeReadError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(PersistedScopeReadError::Io(format!(
                "Could not read {}: {error}",
                path.display()
            )));
        }
    };
    bincode::deserialize::<PersistedScopeState>(&bytes)
        .map(Some)
        .map_err(|error| {
            PersistedScopeReadError::Corrupt(format!("Could not parse {}: {error}", path.display()))
        })
}

fn read_persisted_scope_state_strict(path: &Path) -> Result<Option<PersistedScopeState>, String> {
    read_persisted_scope_state_typed(path).map_err(PersistedScopeReadError::into_string)
}

fn collect_normalized_variants(path: &str) -> Vec<String> {
    let mut variants = Vec::new();
    let raw_norm = normalize_literal_path(path);
    if !raw_norm.is_empty() {
        variants.push(raw_norm);
    }
    if let Ok(canonical) = fs::canonicalize(path) {
        let canonical_norm = normalize_literal_path(&canonical.to_string_lossy());
        if !canonical_norm.is_empty() && !variants.contains(&canonical_norm) {
            variants.push(canonical_norm);
        }
    }
    variants
}

/// Result of `revoke_persisted_scope_path`. When `revoked-scopes.json` is
/// written successfully, the revocation is committed and will be enforced on
/// subsequent launches even if updating `.persisted-scope*` snapshots failed;
/// any cleanup error is returned in `snapshot_cleanup_error` so the UI can
/// unpin the folder while surfacing the warning separately.
#[derive(Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RevokeScopeResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot_cleanup_error: Option<String>,
}

fn record_revoked_scope_in_dir(
    app_data_dir: &Path,
    path: &str,
) -> Result<RevokeScopeResult, String> {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return Ok(RevokeScopeResult::default());
    }
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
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
    // Preserve managed-exclusion ownership records during a live session
    // (`gc_stale_managed = false`) because live `fs::Scope` has no `unforbid`:
    // previously re-authorized exclusions remain in live scope until restart
    // and must stay recognized as managed if another save occurs before exit.
    match prune_persisted_image_scopes_in_dir_locked(app_data_dir, false).1 {
        Ok(()) => Ok(RevokeScopeResult::default()),
        Err(cleanup_error) => {
            eprintln!("GeoLibre: revocation saved, but snapshot cleanup failed: {cleanup_error}");
            Ok(RevokeScopeResult {
                snapshot_cleanup_error: Some(cleanup_error),
            })
        }
    }
}

pub(crate) fn clear_revoked_scope_in_dir(app_data_dir: &Path, path: &str) -> Result<(), String> {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return Ok(());
    }
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut revoked = read_revoked_scopes_in_dir(app_data_dir)?;
    let original_len = revoked.len();
    // Only clear revocations at or under the newly pinned path (`entry` within
    // `v`). Re-pinning a child folder must never clear a revocation recorded
    // for an ancestor folder.
    revoked.retain(|entry| {
        !variants
            .iter()
            .any(|v| literal_path_matches_prefix(entry, v))
    });
    if revoked.len() != original_len {
        // Read and prepare scope file updates BEFORE committing removal from
        // `revoked-scopes.json`: only `NotFound` is treated as absent, so a
        // transient read failure retains the registry entry for clean retry.
        let mut pending_updates: Vec<(PathBuf, PersistedScopeState)> = Vec::new();
        for file_name in PERSISTED_SCOPE_FILES {
            let scope_path = app_data_dir.join(file_name);
            let Some(mut state) = read_persisted_scope_state_strict(&scope_path)? else {
                continue;
            };
            let before = state.forbidden_patterns.len();
            state.forbidden_patterns.retain(|pat| {
                !variants
                    .iter()
                    .any(|v| scope_pattern_matches_revoked(pat, v))
            });
            if state.forbidden_patterns.len() != before {
                pending_updates.push((scope_path, state));
            }
        }
        // Keep the existing (more restrictive) snapshot intact on write error
        // instead of unlinking it so unrelated grants remain recoverable.
        for (scope_path, state) in &pending_updates {
            write_persisted_scope_state_atomic(scope_path, state)?;
        }
        write_revoked_scopes_in_dir(app_data_dir, &revoked)?;
    }
    Ok(())
}

/// Whether startup may safely replay persisted scopes via
/// `tauri_plugin_persisted_scope`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScopePruneOutcome {
    AllowReplay,
    SuppressReplay,
}

/// Managed Tauri state recording whether startup suppressed persisted-scope
/// replay and persistence due to a transient revocation-registry read error.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PersistedScopeSessionState {
    pub replay_suppressed: bool,
}

impl PersistedScopeSessionState {
    pub(crate) fn new(outcome: ScopePruneOutcome) -> Self {
        Self {
            replay_suppressed: outcome == ScopePruneOutcome::SuppressReplay,
        }
    }
}

pub(crate) fn is_persisted_scope_session_only(app: &tauri::AppHandle) -> bool {
    app.try_state::<PersistedScopeSessionState>()
        .is_some_and(|state| state.replay_suppressed)
}

/// Remove legacy per-image grants and any user-revoked paths before
/// persisted-scope synchronously replays them at startup. Returns
/// [`ScopePruneOutcome::SuppressReplay`] when the revocation registry hit a
/// transient read error so snapshots stay intact on disk without replaying
/// unverified grants during this launch.
pub(crate) fn prune_persisted_image_scopes(app: &tauri::AppHandle) -> ScopePruneOutcome {
    let Ok(app_data_dir) = app.path().app_data_dir() else {
        return ScopePruneOutcome::SuppressReplay;
    };
    let (outcome, result) = prune_persisted_image_scopes_in_dir_outcome(&app_data_dir);
    if let Err(error) = result {
        eprintln!("GeoLibre: {error}");
    }
    outcome
}

/// Protect persisted-scope state files when persisted-scope replay is
/// suppressed for the current launch.
pub(crate) fn forbid_persisted_scope_state_files(app: &tauri::AppHandle) {
    let Ok(app_data_dir) = app.path().app_data_dir() else {
        return;
    };
    let fs_scope = app.fs_scope();
    let asset_scope = app.asset_protocol_scope();
    for file_name in [
        PERSISTED_SCOPE_FILES[0],
        PERSISTED_SCOPE_FILES[1],
        REVOKED_SCOPES_FILE,
        MANAGED_EXCLUSIONS_FILE,
    ] {
        let path = app_data_dir.join(file_name);
        let _ = fs_scope.forbid_file(&path);
        let _ = asset_scope.forbid_file(&path);
    }
}

#[cfg(test)]
fn prune_persisted_image_scopes_in_dir(app_data_dir: &Path) -> Result<(), String> {
    prune_persisted_image_scopes_in_dir_outcome(app_data_dir).1
}

fn prune_persisted_image_scopes_in_dir_outcome(
    app_data_dir: &Path,
) -> (ScopePruneOutcome, Result<(), String>) {
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    prune_persisted_image_scopes_in_dir_locked(app_data_dir, true)
}

fn prune_persisted_image_scopes_in_dir_locked(
    app_data_dir: &Path,
    gc_stale_managed: bool,
) -> (ScopePruneOutcome, Result<(), String>) {
    enum RevocationReadOutcome {
        Loaded(Vec<String>),
        Corrupt,
        TransientIo(String),
    }
    let outcome = match read_revoked_scopes_in_dir_typed(app_data_dir) {
        Ok(list) => RevocationReadOutcome::Loaded(list),
        Err(RevokedScopesReadError::Corrupt(error)) => {
            eprintln!(
                "GeoLibre: {error}; failing closed by clearing persisted scope grants and quarantining the corrupt revocation file."
            );
            RevocationReadOutcome::Corrupt
        }
        Err(RevokedScopesReadError::Io(error)) => {
            // Do not permanently wipe durable pinned-folder grants on disk for
            // a transient read I/O error; suppress persisted-scope replay for
            // this launch while preserving snapshots on disk.
            eprintln!(
                "GeoLibre: {error}; preserving non-image persisted scopes on disk and suppressing replay for this launch."
            );
            RevocationReadOutcome::TransientIo(error)
        }
    };
    let mut replay_outcome = match &outcome {
        RevocationReadOutcome::TransientIo(_) => ScopePruneOutcome::SuppressReplay,
        RevocationReadOutcome::Loaded(_) | RevocationReadOutcome::Corrupt => {
            ScopePruneOutcome::AllowReplay
        }
    };
    // Use the typed sidecar reader so:
    // - Missing sidecar -> empty list.
    // - Transient I/O error -> preserve sidecar & snapshots, suppress replay.
    // - Confirmed corrupt JSON -> at startup (`gc_stale_managed`), clear
    //   unverified snapshot grants/exclusions, quarantine the corrupt sidecar
    //   for diagnosis, and allow replay/persistence to recover; during live
    //   sessions, preserve the corrupt sidecar and fail closed until startup.
    let mut managed_exclusions_corrupt = false;
    let mut managed_exclusions = match read_managed_exclusions_in_dir_typed(app_data_dir) {
        Ok(list) => list,
        Err(ManagedExclusionsReadError::Io(error)) => {
            if matches!(outcome, RevocationReadOutcome::Loaded(_)) {
                return (ScopePruneOutcome::SuppressReplay, Err(error));
            }
            Vec::new()
        }
        Err(ManagedExclusionsReadError::Corrupt(error)) => {
            if matches!(outcome, RevocationReadOutcome::Loaded(_)) {
                if !gc_stale_managed {
                    return (ScopePruneOutcome::SuppressReplay, Err(error));
                }
                eprintln!(
                    "GeoLibre: {error}; failing closed by clearing persisted scope grants and quarantining the corrupt managed-exclusions file."
                );
                managed_exclusions_corrupt = true;
            }
            Vec::new()
        }
    };
    let mut added_managed_exclusions = false;
    let mut pending_writes: Vec<(PathBuf, PersistedScopeState)> = Vec::new();
    let mut first_error: Option<String> = None;
    let mut all_snapshots_checked = true;
    for file_name in PERSISTED_SCOPE_FILES {
        let path = app_data_dir.join(file_name);
        let mut state = match read_persisted_scope_state_typed(&path) {
            Ok(Some(state)) => state,
            Ok(None) => continue,
            Err(PersistedScopeReadError::Io(error)) => {
                // Suppress replay so `tauri-plugin-persisted-scope` does not
                // default to an empty snapshot and overwrite the unreadable
                // file on disk, while keeping ownership records intact.
                all_snapshots_checked = false;
                replay_outcome = ScopePruneOutcome::SuppressReplay;
                if first_error.is_none() {
                    first_error = Some(error);
                }
                continue;
            }
            Err(PersistedScopeReadError::Corrupt(error)) => {
                // Confirmed corrupt bincode snapshot (e.g. truncated/0-byte):
                // at startup (`gc_stale_managed`), quarantine it to
                // `<file>.corrupt` so persisted-scope can rebuild cleanly on
                // recovery instead of trapping the app in session-only mode.
                if gc_stale_managed {
                    let corrupt_dst = app_data_dir.join(format!("{file_name}.corrupt"));
                    if let Err(quarantine_err) = quarantine_corrupt_file(&path, &corrupt_dst) {
                        all_snapshots_checked = false;
                        replay_outcome = ScopePruneOutcome::SuppressReplay;
                        if first_error.is_none() {
                            first_error = Some(quarantine_err);
                        }
                    } else {
                        eprintln!(
                            "GeoLibre: {error}; quarantined corrupt scope snapshot for diagnosis."
                        );
                    }
                } else {
                    all_snapshots_checked = false;
                    replay_outcome = ScopePruneOutcome::SuppressReplay;
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
                continue;
            }
        };
        let mut modified = false;
        if managed_exclusions_corrupt {
            // Cannot verify which exclusions were managed vs user-set; fail
            // closed by clearing persisted grants and exclusions before
            // quarantining the corrupt sidecar so startup recovers cleanly.
            if !state.allowed_paths.is_empty() || !state.forbidden_patterns.is_empty() {
                state.allowed_paths.clear();
                state.forbidden_patterns.clear();
                modified = true;
            }
        } else {
            match &outcome {
                RevocationReadOutcome::Loaded(revoked_list) => {
                    if sanitize_scope_state_against_revocations(
                        &mut state,
                        revoked_list,
                        &mut managed_exclusions,
                        &mut added_managed_exclusions,
                    ) {
                        modified = true;
                    }
                }
                // Fail closed when the revocation registry is corrupt JSON so
                // previously revoked paths are never silently re-granted.
                RevocationReadOutcome::Corrupt => {
                    if !state.allowed_paths.is_empty() {
                        state.allowed_paths.clear();
                        modified = true;
                    }
                }
                // On a transient I/O error reading `revoked-scopes.json`, keep
                // non-image pinned folders intact on disk while startup suppresses
                // replay for this launch; still prune legacy image files.
                RevocationReadOutcome::TransientIo(_) => {
                    let original_allowed = state.allowed_paths.len();
                    state
                        .allowed_paths
                        .retain(|allowed| !is_persisted_image_file(allowed));
                    if state.allowed_paths.len() != original_allowed {
                        modified = true;
                    }
                }
            }
        }
        if modified {
            pending_writes.push((path, state));
        }
    }
    // Persist newly added managed-exclusion ownership records BEFORE installing
    // those exclusions into `.persisted-scope*` snapshots so an untracked
    // exclusion can never be committed to disk if the sidecar write fails.
    if added_managed_exclusions {
        managed_exclusions.sort();
        if let Err(error) = write_managed_exclusions_in_dir(app_data_dir, &managed_exclusions) {
            return (ScopePruneOutcome::SuppressReplay, Err(error));
        }
    }
    for (path, state) in &pending_writes {
        if let Err(error) = write_persisted_scope_state_or_unlink(path, state) {
            if path.exists() {
                replay_outcome = ScopePruneOutcome::SuppressReplay;
            }
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
    }
    if managed_exclusions_corrupt {
        if all_snapshots_checked && first_error.is_none() {
            if let Err(error) = quarantine_corrupt_managed_exclusions(app_data_dir) {
                replay_outcome = ScopePruneOutcome::SuppressReplay;
                first_error = Some(error);
            }
        } else {
            replay_outcome = ScopePruneOutcome::SuppressReplay;
        }
    }
    if gc_stale_managed
        && !managed_exclusions_corrupt
        && all_snapshots_checked
        && first_error.is_none()
    {
        if let RevocationReadOutcome::Loaded(revoked_list) = &outcome {
            let before_managed = managed_exclusions.len();
            managed_exclusions.retain(|entry| {
                revoked_list
                    .iter()
                    .any(|rev| scope_pattern_matches_revoked(entry, rev))
            });
            if managed_exclusions.len() != before_managed {
                managed_exclusions.sort();
                if let Err(error) =
                    write_managed_exclusions_in_dir(app_data_dir, &managed_exclusions)
                {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
    }
    match outcome {
        RevocationReadOutcome::Corrupt => {
            if first_error.is_none() {
                // Quarantine ONLY after every snapshot was sanitized or
                // removed; if cleanup or quarantine fails, keep the corrupt
                // registry intact and suppress replay so the next launch still
                // fails closed instead of treating a missing registry as empty.
                if let Err(error) = quarantine_corrupt_revoked_scopes(app_data_dir) {
                    replay_outcome = ScopePruneOutcome::SuppressReplay;
                    first_error = Some(error);
                }
            } else {
                replay_outcome = ScopePruneOutcome::SuppressReplay;
            }
        }
        RevocationReadOutcome::TransientIo(io_err) => {
            if first_error.is_none() {
                first_error = Some(io_err);
            }
        }
        RevocationReadOutcome::Loaded(_) => {}
    }
    if let Some(error) = first_error {
        return (replay_outcome, Err(error));
    }
    (replay_outcome, Ok(()))
}

/// Record `path` as revoked in `<app_data_dir>/revoked-scopes.json` and strip
/// matching grants (and record child exclusions where an ancestor recursive
/// grant remains) in `.persisted-scope` and `.persisted-scope-asset`.
///
/// Note: Tauri's live `fs::Scope` has no `unforbid` method (calling
/// `forbid_directory` at runtime permanently blocks re-pinning in the same
/// session), so revocation takes effect on subsequent launches while updating
/// the persisted scope files immediately on disk.
#[tauri::command]
pub(crate) async fn revoke_persisted_scope_path(
    app: tauri::AppHandle,
    path: String,
) -> Result<RevokeScopeResult, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || record_revoked_scope_in_dir(&app_data_dir, &path))
        .await
        .map_err(|error| format!("Could not revoke persisted scope path: {error}"))?
}

/// Result of `unrevoke_persisted_scope_path`, letting the UI distinguish a
/// re-pin usable immediately from one blocked in the live session by an earlier
/// startup `forbidden_patterns` exclusion until the next restart, or one
/// granted for the current session only because persisted-scope was suppressed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnrevokeScopeResult {
    pub restart_required: bool,
    pub session_only: bool,
}

/// Result of `pick_and_authorize_folder`, which picks a folder via native OS
/// dialog WITHOUT granting filesystem or asset scopes until after revocation
/// checks and confirmation succeed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickAuthorizeFolderResult {
    pub path: Option<String>,
    pub cancelled: bool,
    pub restart_required: bool,
    pub session_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_by_revoked_ancestor: Option<String>,
}

/// Returns the first strict ancestor in `revoked-scopes.json` that encloses
/// `path` (e.g. `/data` when `path` is `/data/surveys`). Re-pinning or
/// authorizing a child folder cannot clear an enclosing ancestor revocation
/// without silently undoing the parent revocation.
pub(crate) fn find_enclosing_revoked_ancestor_in_dir(
    app_data_dir: &Path,
    path: &str,
) -> Result<Option<String>, String> {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return Ok(None);
    }
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let revoked = read_revoked_scopes_in_dir(app_data_dir)?;
    for entry in revoked {
        let entry_norm = normalize_literal_path(&entry);
        if entry_norm.is_empty() {
            continue;
        }
        if variants
            .iter()
            .any(|v| v != &entry_norm && normalized_path_within(v, &entry_norm))
        {
            return Ok(Some(entry));
        }
    }
    Ok(None)
}

/// Returns `true` when `path` (or any ancestor of `path`) is currently
/// recorded in `<app_data_dir>/revoked-scopes.json`, or when the revocation
/// registry cannot be read (failing closed).
pub(crate) fn is_path_revoked_in_app(app: &tauri::AppHandle, path: &Path) -> bool {
    let Ok(app_data_dir) = app.path().app_data_dir() else {
        return true;
    };
    is_path_revoked_in_dir(&app_data_dir, &path.to_string_lossy())
}

fn is_path_revoked_in_dir(app_data_dir: &Path, path: &str) -> bool {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return false;
    }
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let Ok(revoked) = read_revoked_scopes_in_dir(app_data_dir) else {
        return true;
    };
    revoked.iter().any(|entry| {
        let entry_norm = normalize_literal_path(entry);
        !entry_norm.is_empty()
            && variants
                .iter()
                .any(|v| v == &entry_norm || normalized_path_within(v, &entry_norm))
    })
}

pub(crate) fn has_matching_revoked_scope_in_dir(
    app_data_dir: &Path,
    path: &str,
) -> Result<bool, String> {
    let variants = collect_normalized_variants(path);
    if variants.is_empty() {
        return Ok(false);
    }
    let _guard = REVOKED_SCOPES_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let revoked = read_revoked_scopes_in_dir(app_data_dir)?;
    Ok(revoked.iter().any(|entry| {
        variants
            .iter()
            .any(|v| literal_path_matches_prefix(entry, v))
    }))
}

fn unrevoke_persisted_scope_with_confirm<F>(
    app_data_dir: &Path,
    path: &str,
    confirm: F,
) -> Result<(), String>
where
    F: FnOnce(&str) -> bool,
{
    if let Some(ancestor) = find_enclosing_revoked_ancestor_in_dir(app_data_dir, path)? {
        return Err(format!(
            "Cannot restore persistent access for this folder because its parent folder \"{ancestor}\" was previously removed. Re-authorize \"{ancestor}\" instead."
        ));
    }
    if !has_matching_revoked_scope_in_dir(app_data_dir, path)? {
        return Ok(());
    }
    if !confirm(path) {
        return Err("Re-authorization of the revoked folder was cancelled.".to_string());
    }
    clear_revoked_scope_in_dir(app_data_dir, path)
}

fn confirm_folder_reauth_dialog(app: &tauri::AppHandle, target_path: &str) -> bool {
    // Security-boundary dialog copy intentionally stays owned by trusted Rust
    // rather than webview IPC arguments so a compromised webview cannot spoof
    // confirmation prompts. See `docs/i18n.md`.
    app.dialog()
        .message(format!(
            "Allow GeoLibre to restore persistent folder access for a folder you previously removed?\n\n{target_path}"
        ))
        .title("Re-authorize folder access")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Re-authorize".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show()
}

/// Clear `path` from `<app_data_dir>/revoked-scopes.json` when the user
/// explicitly re-pins or re-authorizes that folder. If `path` is currently
/// recorded as revoked, requires native OS confirmation so webview JavaScript
/// cannot silently undo a prior user revocation.
#[tauri::command]
pub(crate) async fn unrevoke_persisted_scope_path(
    app: tauri::AppHandle,
    path: String,
) -> Result<UnrevokeScopeResult, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    let path_for_check = path.clone();
    let app_for_check = app.clone();
    let app_for_dialog = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        unrevoke_persisted_scope_with_confirm(&app_data_dir, &path, |target_path| {
            confirm_folder_reauth_dialog(&app_for_dialog, target_path)
        })?;
        let restart_required = app_for_check.fs_scope().is_forbidden(&path_for_check);
        let session_only = is_persisted_scope_session_only(&app_for_check);
        Ok(UnrevokeScopeResult {
            restart_required,
            session_only,
        })
    })
    .await
    .map_err(|error| format!("Could not clear revoked scope path: {error}"))?
}

/// Pick a local folder using the native OS dialog WITHOUT automatically
/// widening Tauri's filesystem or asset scopes, verify enclosing/matching
/// revocations (prompting native confirmation first if previously revoked),
/// and ONLY THEN grant recursive filesystem and asset scope access.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn pick_and_authorize_folder(
    app: tauri::AppHandle,
    default_path: Option<String>,
    title: Option<String>,
) -> Result<PickAuthorizeFolderResult, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve app data directory: {error}"))?;
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut picker = app_for_task.dialog().file();
        if let Some(t) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            picker = picker.set_title(t);
        }
        if let Some(dir) = default_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let dir_path = Path::new(dir);
            if dir_path.is_dir() {
                picker = picker.set_directory(dir_path);
            }
        }
        let Some(selected) = picker.blocking_pick_folder() else {
            return Ok(PickAuthorizeFolderResult {
                path: None,
                cancelled: true,
                restart_required: false,
                session_only: false,
                blocked_by_revoked_ancestor: None,
            });
        };
        let selected_path = selected
            .into_path()
            .map_err(|error| format!("Could not resolve selected folder path: {error}"))?;
        let canonical = fs::canonicalize(&selected_path).unwrap_or(selected_path);
        let path_str = crate::local_files::canonical_local_path_string(&canonical)
            .unwrap_or_else(|_| canonical.to_string_lossy().into_owned());

        if let Some(ancestor) = find_enclosing_revoked_ancestor_in_dir(&app_data_dir, &path_str)? {
            return Ok(PickAuthorizeFolderResult {
                path: None,
                cancelled: false,
                restart_required: false,
                session_only: false,
                blocked_by_revoked_ancestor: Some(ancestor),
            });
        }

        if has_matching_revoked_scope_in_dir(&app_data_dir, &path_str)? {
            if !confirm_folder_reauth_dialog(&app_for_task, &path_str) {
                return Ok(PickAuthorizeFolderResult {
                    path: None,
                    cancelled: true,
                    restart_required: false,
                    session_only: false,
                    blocked_by_revoked_ancestor: None,
                });
            }
            clear_revoked_scope_in_dir(&app_data_dir, &path_str)?;
        }

        app_for_task
            .fs_scope()
            .allow_directory(&canonical, true)
            .map_err(|error| format!("Could not grant folder access: {error}"))?;
        let _ = app_for_task
            .asset_protocol_scope()
            .allow_directory(&canonical, true);

        let restart_required = app_for_task.fs_scope().is_forbidden(&canonical);
        // Verify that the updated scope snapshots actually wrote to disk;
        // if persistence fails (or was suppressed at startup), preserve the
        // live grant but report `session_only = true`.
        let session_only = match persist_live_scopes_checked(&app_for_task) {
            Ok(()) => false,
            Err(error) => {
                eprintln!("GeoLibre: folder grant is session-only ({error})");
                true
            }
        };
        Ok(PickAuthorizeFolderResult {
            path: Some(path_str),
            cancelled: false,
            restart_required,
            session_only,
            blocked_by_revoked_ancestor: None,
        })
    })
    .await
    .map_err(|error| format!("Could not pick and authorize folder: {error}"))?
}

/// Mobile stand-in for [`pick_and_authorize_folder`]: the dialog plugin has no
/// folder picker on iOS or Android, so there is no folder to authorize.
#[cfg(mobile)]
#[tauri::command]
pub(crate) async fn pick_and_authorize_folder(
    _app: tauri::AppHandle,
    _default_path: Option<String>,
    _title: Option<String>,
) -> Result<PickAuthorizeFolderResult, String> {
    Err("Picking a folder is not supported on mobile.".to_string())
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

        super::prune_persisted_image_scopes_in_dir(dir.path()).unwrap();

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
        super::prune_persisted_image_scopes_in_dir(dir.path()).unwrap();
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

        super::prune_persisted_image_scopes_in_dir(dir.path()).unwrap();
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

        super::prune_persisted_image_scopes_in_dir(dir.path()).unwrap();
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(
            updated.allowed_paths.is_empty(),
            "corrupt revocation registry must fail closed and clear persisted grants"
        );
        // Corrupt file was quarantined so subsequent revoke/unrevoke calls self-heal.
        assert!(!dir.path().join(super::REVOKED_SCOPES_FILE).exists());
        assert!(dir.path().join(super::REVOKED_SCOPES_CORRUPT_FILE).exists());
        super::record_revoked_scope_in_dir(dir.path(), "/data/new").unwrap();
        assert_eq!(
            super::read_revoked_scopes_in_dir(dir.path()).unwrap(),
            vec!["/data/new".to_string()]
        );
    }

    #[test]
    fn root_glob_normalizes_to_slash_and_child_revocation_excludes_under_recursive_parent() {
        assert_eq!(super::normalize_scope_pattern("/**"), "/");
        assert_eq!(super::normalize_scope_pattern("/*"), "/");
        assert!(super::scope_pattern_matches_revoked("/**", "/"));

        let dir = crate::test_support::ScratchDir::new("persisted-scope-child-exclude");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec![
                "/data".to_string(),
                "/data/**".to_string(),
                "/data/surveys".to_string(),
                "/data/surveys/**".to_string(),
            ],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        super::record_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        // Parent recursive grant stays for siblings, while child is explicitly excluded.
        assert!(updated.allowed_paths.contains(&"/data/**".to_string()));
        assert!(!updated
            .allowed_paths
            .contains(&"/data/surveys/**".to_string()));
        assert!(updated
            .forbidden_patterns
            .contains(&"/data/surveys".to_string()));
        assert!(updated
            .forbidden_patterns
            .contains(&"/data/surveys/**".to_string()));

        // Re-pinning `/data/surveys` clears both the revocation record and its
        // forbidden_patterns exclusions.
        super::clear_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();
        let restored: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(!restored
            .forbidden_patterns
            .contains(&"/data/surveys".to_string()));
        assert!(!restored
            .forbidden_patterns
            .contains(&"/data/surveys/**".to_string()));

        // Even if a subsequent `persisted-scope` save during the same session
        // re-writes the live `forbidden_patterns` back to disk, the next
        // startup prune strips the stale GeoLibre-managed exclusion while
        // preserving unrelated static exclusions.
        let resaved = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string()],
            forbidden_patterns: vec![
                "/data/surveys".to_string(),
                "/data/surveys/**".to_string(),
                "/static/secret/**".to_string(),
            ],
        };
        std::fs::write(&scope_path, bincode::serialize(&resaved).unwrap()).unwrap();
        super::prune_persisted_image_scopes_in_dir(dir.path()).unwrap();
        let next_launch: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert_eq!(
            next_launch.forbidden_patterns,
            vec!["/static/secret/**".to_string()]
        );
    }

    #[test]
    fn revokes_glob_escaped_folder_names_such_as_brackets() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-brackets");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec![
                "/data/survey[[]1[]]".to_string(),
                "/data/survey[[]1[]]/**".to_string(),
                "/projects/map.geolibre".to_string(),
            ],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        super::record_revoked_scope_in_dir(dir.path(), "/data/survey[1]").unwrap();
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert_eq!(
            updated.allowed_paths,
            vec!["/projects/map.geolibre".to_string()]
        );
    }

    #[test]
    fn unrevoke_requires_confirmation_only_when_path_is_revoked() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-unrevoke-confirm");

        // Non-revoked path succeeds without prompting.
        let mut prompted = false;
        super::unrevoke_persisted_scope_with_confirm(dir.path(), "/data/fresh", |_| {
            prompted = true;
            false
        })
        .unwrap();
        assert!(!prompted);

        // Revoked path requires confirmation; declining preserves the revocation.
        super::record_revoked_scope_in_dir(dir.path(), "/data/revoked").unwrap();
        let declined =
            super::unrevoke_persisted_scope_with_confirm(dir.path(), "/data/revoked", |_| {
                prompted = true;
                false
            });
        assert!(prompted);
        assert!(declined.is_err());
        assert!(super::has_matching_revoked_scope_in_dir(dir.path(), "/data/revoked").unwrap());

        // Confirming clears the revocation.
        super::unrevoke_persisted_scope_with_confirm(dir.path(), "/data/revoked", |_| true)
            .unwrap();
        assert!(!super::has_matching_revoked_scope_in_dir(dir.path(), "/data/revoked").unwrap());
    }

    #[test]
    fn literal_glob_named_folder_revocation_matches_escaped_scope_pattern() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-literal-glob");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec![
                "/data/survey[[][*][]]".to_string(),
                "/data/survey[[][*][]]/**".to_string(),
                "/projects/map.geolibre".to_string(),
            ],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        super::record_revoked_scope_in_dir(dir.path(), "/data/survey[*]").unwrap();
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert_eq!(
            updated.allowed_paths,
            vec!["/projects/map.geolibre".to_string()]
        );
    }

    #[test]
    fn transient_io_error_suppresses_replay_while_preserving_snapshots_on_disk() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-transient-io");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/pinned/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();
        // Create a directory at `revoked-scopes.json` so `fs::read` fails with an I/O error.
        std::fs::create_dir(dir.path().join(super::REVOKED_SCOPES_FILE)).unwrap();

        let (outcome, result) = super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
        assert_eq!(outcome, super::ScopePruneOutcome::SuppressReplay);
        assert!(result.is_err());
        let preserved: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert_eq!(preserved.allowed_paths, vec!["/data/pinned/**".to_string()]);
    }

    #[test]
    fn managed_exclusions_failure_aborts_before_writing_untracked_exclusion() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-managed-err");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();
        // Block writing `managed-scope-exclusions.json` by placing a directory at that path.
        std::fs::create_dir(dir.path().join(super::MANAGED_EXCLUSIONS_FILE)).unwrap();

        // The revocation itself committed to `revoked-scopes.json`, while the
        // follow-on snapshot cleanup error is surfaced in `snapshot_cleanup_error`
        // and the untracked exclusion was NOT written into `.persisted-scope`.
        let result = super::record_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();
        assert!(
            result.snapshot_cleanup_error.as_deref().is_some_and(|e| {
                e.contains("managed-scope-exclusions.json")
                    || e.contains("managed scope exclusions")
            }),
            "{result:?}"
        );
        let unchanged: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(unchanged.forbidden_patterns.is_empty());
        assert!(super::has_matching_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap());
    }

    #[test]
    fn re_pinning_child_under_revoked_ancestor_is_rejected_and_preserves_ancestor() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-enclosing-ancestor");
        super::record_revoked_scope_in_dir(dir.path(), "/data").unwrap();
        assert_eq!(
            super::find_enclosing_revoked_ancestor_in_dir(dir.path(), "/data/surveys").unwrap(),
            Some("/data".to_string())
        );
        assert_eq!(
            super::find_enclosing_revoked_ancestor_in_dir(dir.path(), "/data").unwrap(),
            None
        );
        let err = super::unrevoke_persisted_scope_with_confirm(dir.path(), "/data/surveys", |_| {
            panic!("should reject child under revoked ancestor without prompting")
        })
        .unwrap_err();
        assert!(err.contains("parent folder \"/data\""), "{err}");
        assert!(super::has_matching_revoked_scope_in_dir(dir.path(), "/data").unwrap());
    }

    #[test]
    fn corrupt_revoked_scopes_kept_and_replay_suppressed_when_snapshot_cleanup_fails() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-corrupt-keep");
        let scope_path = dir.path().join(".persisted-scope");
        let revoked_path = dir.path().join(super::REVOKED_SCOPES_FILE);
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/pinned/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();
        std::fs::write(&revoked_path, b"{not valid json").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Make app_data_dir read-only so both atomic rewrite and unlink fail.
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
            let (outcome, result) = super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();

            assert_eq!(outcome, super::ScopePruneOutcome::SuppressReplay);
            assert!(result.is_err());
            // Corrupt registry must remain in place so the next launch still fails closed.
            assert!(revoked_path.exists());
            assert!(!dir.path().join(super::REVOKED_SCOPES_CORRUPT_FILE).exists());
        }
    }

    #[test]
    fn persist_scope_snapshots_reports_actual_write_result() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-write-check");
        let state = super::PersistedScopeState {
            allowed_paths: vec!["/data/gis/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        super::persist_scope_snapshots_in_dir(dir.path(), &state, &state).unwrap();
        assert!(dir.path().join(".persisted-scope").is_file());
        assert!(dir.path().join(".persisted-scope-asset").is_file());

        // Block `.persisted-scope` with a directory so writing fails cleanly.
        let blocked = crate::test_support::ScratchDir::new("persisted-scope-write-blocked");
        std::fs::create_dir(blocked.path().join(".persisted-scope")).unwrap();
        assert!(super::persist_scope_snapshots_in_dir(blocked.path(), &state, &state).is_err());
    }

    #[test]
    fn escapes_glob_metacharacters_in_revoked_child_forbidden_patterns() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-escape-child");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        super::record_revoked_scope_in_dir(dir.path(), "/data/survey[1]*?").unwrap();
        let updated: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(updated
            .forbidden_patterns
            .contains(&"/data/survey[[]1[]][*][?]".to_string()));
        assert!(updated
            .forbidden_patterns
            .contains(&"/data/survey[[]1[]][*][?]/**".to_string()));
        assert!(!updated
            .forbidden_patterns
            .contains(&"/data/survey[1]*?".to_string()));
    }

    #[test]
    fn stale_live_managed_exclusion_is_not_repersisted_after_unrelated_revocation() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-stale-managed-excl");
        let scope_path = dir.path().join(".persisted-scope");
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string(), "/other/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        // Session 1: revoke child `/data/sub` under `/data/**`, installing
        // managed exclusions in `.persisted-scope` and `managed-scope-exclusions.json`.
        super::record_revoked_scope_in_dir(dir.path(), "/data/sub").unwrap();
        // Session 2: user re-authorizes `/data/sub`, then revokes unrelated `/other`.
        super::clear_revoked_scope_in_dir(dir.path(), "/data/sub").unwrap();
        super::record_revoked_scope_in_dir(dir.path(), "/other").unwrap();

        // Simulate `persist_live_scopes_checked` from a live `fs::Scope` that
        // still carries the startup-replayed `/data/sub` exclusions (since
        // Tauri has no `unforbid`) plus an unrelated folder authorization.
        let stale_live = super::PersistedScopeState {
            allowed_paths: vec![
                "/data/**".to_string(),
                "/other/**".to_string(),
                "/extra/**".to_string(),
            ],
            forbidden_patterns: vec![
                "/data/sub".to_string(),
                "/data/sub/**".to_string(),
                "/system/protected".to_string(),
            ],
        };
        super::persist_scope_snapshots_in_dir(dir.path(), &stale_live, &stale_live).unwrap();

        let saved: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        // Cleared managed exclusions for `/data/sub` must be stripped, while
        // non-managed forbidden patterns stay intact and revoked `/other/**`
        // is also stripped from `allowed_paths`.
        assert!(!saved.forbidden_patterns.contains(&"/data/sub".to_string()));
        assert!(!saved
            .forbidden_patterns
            .contains(&"/data/sub/**".to_string()));
        assert!(saved
            .forbidden_patterns
            .contains(&"/system/protected".to_string()));
        assert!(!saved.allowed_paths.contains(&"/other/**".to_string()));
        assert!(saved.allowed_paths.contains(&"/extra/**".to_string()));

        // Even if `tauri-plugin-persisted-scope`'s background listener later
        // writes the stale live forbidden_patterns back to disk before exit,
        // `managed-scope-exclusions.json` still owns `/data/sub` so startup
        // strips it cleanly on the next launch.
        std::fs::write(&scope_path, bincode::serialize(&stale_live).unwrap()).unwrap();
        super::prune_persisted_image_scopes_in_dir(dir.path()).unwrap();
        let after_restart: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(!after_restart
            .forbidden_patterns
            .contains(&"/data/sub".to_string()));
        assert!(!after_restart
            .forbidden_patterns
            .contains(&"/data/sub/**".to_string()));
        assert!(after_restart
            .forbidden_patterns
            .contains(&"/system/protected".to_string()));
    }

    #[test]
    fn corrupt_managed_exclusions_recovers_fail_closed_while_io_error_suppresses_replay() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-corrupt-managed");
        let scope_path = dir.path().join(".persisted-scope");
        let managed_path = dir.path().join(super::MANAGED_EXCLUSIONS_FILE);
        let corrupt_backup = dir.path().join(super::MANAGED_EXCLUSIONS_CORRUPT_FILE);
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string()],
            forbidden_patterns: vec!["/data/sub".to_string()],
        };
        std::fs::write(&scope_path, bincode::serialize(&initial).unwrap()).unwrap();
        std::fs::write(&managed_path, b"{corrupt managed exclusions").unwrap();

        // Live-session revocation must NOT replace the corrupt sidecar with a partial list.
        let result = super::record_revoked_scope_in_dir(dir.path(), "/data/surveys").unwrap();
        assert!(result.snapshot_cleanup_error.is_some(), "{result:?}");
        assert_eq!(
            std::fs::read(&managed_path).unwrap(),
            b"{corrupt managed exclusions"
        );

        // Startup clears unverified grants/exclusions, quarantines the corrupt
        // sidecar for diagnosis, and allows replay + future checked saves to recover.
        let (outcome, startup_res) = super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
        assert_eq!(outcome, super::ScopePruneOutcome::AllowReplay);
        assert!(startup_res.is_ok(), "{startup_res:?}");
        assert!(!managed_path.exists());
        assert_eq!(
            std::fs::read(&corrupt_backup).unwrap(),
            b"{corrupt managed exclusions"
        );
        let cleared: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&scope_path).unwrap()).unwrap();
        assert!(cleared.allowed_paths.is_empty());
        assert!(cleared.forbidden_patterns.is_empty());

        // Checked folder saves now succeed cleanly on the recovered directory.
        let next_grant = super::PersistedScopeState {
            allowed_paths: vec!["/fresh/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        super::persist_scope_snapshots_in_dir(dir.path(), &next_grant, &next_grant).unwrap();

        // Transient I/O error reading sidecar keeps snapshots & sidecar intact
        // and suppresses replay.
        let io_dir = crate::test_support::ScratchDir::new("persisted-scope-io-managed");
        let io_scope = io_dir.path().join(".persisted-scope");
        std::fs::write(&io_scope, bincode::serialize(&initial).unwrap()).unwrap();
        std::fs::create_dir(io_dir.path().join(super::MANAGED_EXCLUSIONS_FILE)).unwrap();
        let (io_outcome, io_res) =
            super::prune_persisted_image_scopes_in_dir_outcome(io_dir.path());
        assert_eq!(io_outcome, super::ScopePruneOutcome::SuppressReplay);
        assert!(io_res.is_err());
        let preserved: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&io_scope).unwrap()).unwrap();
        assert_eq!(preserved.allowed_paths, vec!["/data/**".to_string()]);
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_snapshot_suppresses_replay_and_preserves_managed_exclusion_ownership() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::test_support::ScratchDir::new("persisted-scope-unreadable-snap");
        let fs_scope_path = dir.path().join(".persisted-scope");
        let asset_scope_path = dir.path().join(".persisted-scope-asset");
        let initial = super::PersistedScopeState {
            allowed_paths: vec!["/data/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        std::fs::write(&fs_scope_path, bincode::serialize(&initial).unwrap()).unwrap();
        std::fs::write(&asset_scope_path, bincode::serialize(&initial).unwrap()).unwrap();

        // Revoke child under `/data/**`, then re-authorize it via
        // `revoked-scopes.json` alone while `.persisted-scope-asset` still
        // holds the exclusion and is temporarily write-only (`0200`) at startup.
        super::record_revoked_scope_in_dir(dir.path(), "/data/sub").unwrap();
        super::write_revoked_scopes_in_dir(dir.path(), &[]).unwrap();

        std::fs::set_permissions(&asset_scope_path, std::fs::Permissions::from_mode(0o200))
            .unwrap();
        let (first_outcome, first_prune) =
            super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
        std::fs::set_permissions(&asset_scope_path, std::fs::Permissions::from_mode(0o644))
            .unwrap();
        assert_eq!(first_outcome, super::ScopePruneOutcome::SuppressReplay);
        assert!(first_prune.is_err());

        // Ownership record must still exist in `managed-scope-exclusions.json`
        // so the next launch strips `/data/sub` from `.persisted-scope-asset`.
        let still_owned = super::read_managed_exclusions_in_dir_strict(dir.path()).unwrap();
        assert!(
            still_owned.contains(&"/data/sub".to_string()),
            "{still_owned:?}"
        );

        let (second_outcome, second_prune) =
            super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
        assert_eq!(second_outcome, super::ScopePruneOutcome::AllowReplay);
        assert!(second_prune.is_ok(), "{second_prune:?}");
        let asset_after: super::PersistedScopeState =
            bincode::deserialize(&std::fs::read(&asset_scope_path).unwrap()).unwrap();
        assert!(!asset_after
            .forbidden_patterns
            .contains(&"/data/sub".to_string()));
        assert!(!asset_after
            .forbidden_patterns
            .contains(&"/data/sub/**".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn failed_quarantine_of_corrupt_managed_exclusions_suppresses_replay() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::test_support::ScratchDir::new("persisted-scope-quarantine-fail");
        let managed_path = dir.path().join(super::MANAGED_EXCLUSIONS_FILE);
        std::fs::write(&managed_path, b"{corrupt managed exclusions").unwrap();

        // Make app_data_dir read-only with NO snapshots present so the only
        // failing step is quarantining the corrupt sidecar.
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let (outcome, result) = super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(outcome, super::ScopePruneOutcome::SuppressReplay);
        assert!(result.is_err());
        assert!(managed_path.exists());
    }

    #[test]
    fn corrupt_zero_byte_scope_snapshot_is_quarantined_and_recovers() {
        let dir = crate::test_support::ScratchDir::new("persisted-scope-zero-byte-snap");
        let asset_scope_path = dir.path().join(".persisted-scope-asset");
        let asset_corrupt_path = dir.path().join(".persisted-scope-asset.corrupt");
        std::fs::write(&asset_scope_path, b"").unwrap();

        let (outcome, result) = super::prune_persisted_image_scopes_in_dir_outcome(dir.path());
        assert_eq!(outcome, super::ScopePruneOutcome::AllowReplay);
        assert!(result.is_ok(), "{result:?}");
        assert!(!asset_scope_path.exists());
        assert!(asset_corrupt_path.exists());

        // Subsequent checked folder saves succeed cleanly after recovery.
        let grant = super::PersistedScopeState {
            allowed_paths: vec!["/recovered/**".to_string()],
            forbidden_patterns: Vec::new(),
        };
        super::persist_scope_snapshots_in_dir(dir.path(), &grant, &grant).unwrap();
    }
}
