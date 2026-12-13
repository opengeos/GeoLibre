//! Local file access outside the webview's fs scope: the path guards shared
//! across the crate (absolute, non-UNC, no traversal, vector extensions), the
//! `read_local_file`, `write_local_geojson_file` and `read_shapefile_siblings`
//! commands, GeoTIFF asset-scope grants, and Flatpak drop-path checks.

use crate::fs_util;
use serde::Serialize;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, Weak};
use tauri::Manager;
use tauri_plugin_fs::FsExt;

/// Maximum bytes `read_local_file` will transfer across the IPC bridge.
/// Larger vector files should stream through DuckDB or the local-vector tile protocol.
pub(crate) const MAX_LOCAL_VECTOR_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// Maximum bytes `write_local_geojson_file` will read or write when replacing a
/// local GeoJSON layer source.
const MAX_LOCAL_GEOJSON_WRITE_BYTES: u64 = 256 * 1024 * 1024;
/// Maximum bytes read for any single shapefile sidecar in `read_shapefile_siblings`.
const MAX_SHAPEFILE_SIBLING_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// Maximum combined bytes read across all shapefile sidecars in one call.
const MAX_SHAPEFILE_SIBLINGS_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

/// Local vector file extensions the restore path may re-read (lowercased, no
/// dot). Mirrors `VECTOR_FILE_DIALOG_EXTENSIONS` in `file-io/paths.ts`; keep the two
/// in step.
// SYNC: VECTOR_FILE_DIALOG_EXTENSIONS in src/lib/file-io/paths.ts — grep "SYNC:" to
// find the partner list and update both together.
const RESTORABLE_VECTOR_EXTENSIONS: [&str; 17] = [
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

fn current_user_home_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
    } else {
        env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
    };
    home.filter(|value| !value.is_empty()).map(PathBuf::from)
}

fn path_has_component_sequence(path: &Path, sequence: &[&str]) -> bool {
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
fn is_in_sensitive_runtime_dir(canonical: &Path, home_dir: Option<&Path>) -> bool {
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

struct GeoOrTopoJsonEnvelope {
    kind: String,
}

impl<'de> serde::Deserialize<'de> for GeoOrTopoJsonEnvelope {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVisitor;

        impl<'de> serde::de::Visitor<'de> for MapVisitor {
            type Value = GeoOrTopoJsonEnvelope;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a GeoJSON or TopoJSON object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut kind: Option<String> = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == "type" {
                        if kind.is_some() {
                            return Err(serde::de::Error::duplicate_field("type"));
                        }
                        kind = Some(map.next_value()?);
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                let kind = kind.ok_or_else(|| serde::de::Error::missing_field("type"))?;
                Ok(GeoOrTopoJsonEnvelope { kind })
            }
        }

        deserializer.deserialize_map(MapVisitor)
    }
}

/// Whether `bytes` parse as a JSON object whose top-level `"type"` is a valid
/// GeoJSON or TopoJSON object type (a leading UTF-8 BOM is allowed).
fn is_geojson_or_topojson(bytes: &[u8]) -> bool {
    let bytes = bytes
        .strip_prefix(b"\xEF\xBB\xBF".as_slice())
        .unwrap_or(bytes);
    serde_json::from_slice::<GeoOrTopoJsonEnvelope>(bytes)
        .ok()
        .is_some_and(|envelope| {
            matches!(
                envelope.kind.as_str(),
                "FeatureCollection"
                    | "Feature"
                    | "Topology"
                    | "Point"
                    | "MultiPoint"
                    | "LineString"
                    | "MultiLineString"
                    | "Polygon"
                    | "MultiPolygon"
                    | "GeometryCollection"
            )
        })
}

/// Read a local file's raw bytes so a project's file-referenced vector layers
/// can be re-read when the project is reopened.
///
/// On reopen, a layer saved as a file reference carries only its absolute
/// `sourcePath` (stored in the `.geolibre.json`); that path was never picked or
/// dropped this session, so it sits outside the `fs` plugin's runtime scope and
/// the JS `readFile`/`readTextFile` reject it. This reads the file directly,
/// mirroring `read_project_file` (which bypasses the same scope to read the
/// project file itself). The path is validated here by
/// `is_allowed_local_vector_path` (absolute, no `..` traversal, known vector
/// extension) and canonicalized so symlinks cannot redirect the read to
/// arbitrary files or network shares. Bytes are returned as a raw IPC response
/// (an `ArrayBuffer` on the JS side) so a large GeoJSON does not pay the cost
/// of a JSON number array.
fn read_local_file_bounded(path: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    let home_dir = current_user_home_dir();
    read_local_file_bounded_with_home(path, max_bytes, home_dir.as_deref())
}

fn read_local_file_bounded_with_home(
    path: &str,
    max_bytes: u64,
    home_dir: Option<&Path>,
) -> Result<Vec<u8>, String> {
    if !is_allowed_local_vector_path(path) {
        return Err(format!(
            "Refusing to read \"{path}\": not an absolute local vector file path"
        ));
    }
    let canonical =
        fs::canonicalize(path).map_err(|error| format!("Could not read local file: {error}"))?;
    let resolved = canonical.to_string_lossy();
    if is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a network path"
        ));
    }
    if !has_allowed_local_vector_extension(&resolved) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a non-vector file"
        ));
    }
    if !canonical.is_file() {
        return Err(format!("Refusing to read \"{path}\": not a file"));
    }
    let is_bare_json = resolved.to_ascii_lowercase().ends_with(".json");
    if is_bare_json && is_in_sensitive_runtime_dir(&canonical, home_dir) {
        return Err(format!(
            "Refusing to read \"{path}\": path is inside a restricted runtime directory"
        ));
    }
    let bytes = fs_util::read_file_bounded(&canonical, max_bytes)
        .map_err(|error| format!("Could not read local file: {error}"))?;
    if is_bare_json && !is_geojson_or_topojson(&bytes) {
        return Err(format!(
            "Refusing to read \"{path}\": .json file is not valid GeoJSON or TopoJSON"
        ));
    }
    Ok(bytes)
}

#[tauri::command]
pub(crate) async fn read_local_file(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        read_local_file_bounded(&path, MAX_LOCAL_VECTOR_FILE_BYTES)
    })
    .await
    .map_err(|error| format!("Could not read local file: {error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Whether `path` names a GeoJSON file the attribute write-back may overwrite:
/// an absolute local path (see `is_safe_absolute_path`) ending in `.geojson` or
/// `.json`, excluding `.geolibre.json` project files.
fn is_allowed_geojson_write_path(path: &str) -> bool {
    if !is_safe_absolute_path(path) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    (lower.ends_with(".geojson") || lower.ends_with(".json")) && !lower.ends_with(".geolibre.json")
}

/// Whether `bytes` parse as a JSON object whose `type` is `FeatureCollection`
/// and whose `features` is an array of `Feature` objects (a leading UTF-8
/// byte-order mark is allowed).
fn is_geojson_feature_collection(bytes: &[u8]) -> bool {
    let bytes = bytes
        .strip_prefix(b"\xEF\xBB\xBF".as_slice())
        .unwrap_or(bytes);
    serde_json::from_slice::<serde_json::Value>(bytes)
        .ok()
        .is_some_and(|value| {
            value.get("type").and_then(|t| t.as_str()) == Some("FeatureCollection")
                && value
                    .get("features")
                    .and_then(|f| f.as_array())
                    .is_some_and(|features| {
                        features.iter().all(|feature| {
                            feature.get("type").and_then(|t| t.as_str()) == Some("Feature")
                        })
                    })
        })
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

/// Overwrite an existing local GeoJSON file with edited contents, for Layer
/// actions > Save edits to source file (GeoLibre#2439).
///
/// A GeoJSON rewrite needs no GeoPandas, so it no longer goes through the
/// optional Python sidecar, which is not running unless something started it:
/// the save used to fail with a connection error and leave the file unchanged.
/// Like `read_local_file`, this bypasses the `fs` plugin's runtime scope, which
/// does not cover a path dropped onto the map or restored with a project. The
/// guard is narrower than a read's: the file must already exist (write-back
/// replaces a layer's own source, never creates a file), and the canonical
/// path is re-checked so a symlink cannot redirect the write. Because `.json` is
/// a common GeoJSON extension but also a common config format, both the file
/// being replaced and the new contents must be GeoJSON FeatureCollections, so
/// the command cannot clobber arbitrary JSON. The contents go to a temporary
/// file beside the target, which takes the target's permissions and is renamed
/// over it, so a failed write never leaves the source half-written.
#[cfg(test)]
fn write_local_geojson_file_bounded(
    path: &str,
    contents: &str,
    max_bytes: u64,
) -> Result<(), String> {
    write_local_geojson_file_bounded_resolved(path, None, contents, max_bytes)
}

fn write_local_geojson_file_bounded_resolved(
    path: &str,
    pre_resolved: Option<&Path>,
    contents: &str,
    max_bytes: u64,
) -> Result<(), String> {
    if !is_allowed_geojson_write_path(path) {
        return Err(format!(
            "Refusing to write \"{path}\": not an absolute local GeoJSON file path"
        ));
    }
    if contents.len() as u64 > max_bytes {
        return Err(format!(
            "Refusing to write \"{path}\": edited GeoJSON exceeds the {max_bytes}-byte size limit"
        ));
    }
    let canonical = match pre_resolved {
        Some(resolved) => resolved.to_path_buf(),
        None => fs::canonicalize(path)
            .map_err(|error| format!("Could not save to source file: {error}"))?,
    };
    // The full `is_safe_absolute_path` guard can't be re-run on the resolved
    // path, because `canonicalize` yields a `\\?\C:\…` verbatim path on
    // Windows that it would reject. Re-check the parts a symlink or junction
    // could change: the extension, and that it stays off network shares.
    let resolved = canonical.to_string_lossy().to_ascii_lowercase();
    if is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to write \"{path}\": resolves to a network path"
        ));
    }
    if !((resolved.ends_with(".geojson") || resolved.ends_with(".json"))
        && !resolved.ends_with(".geolibre.json"))
    {
        return Err(format!(
            "Refusing to write \"{path}\": resolves to a non-GeoJSON file"
        ));
    }
    if !canonical.is_file() {
        return Err(format!("Refusing to write \"{path}\": not a file"));
    }
    if !is_geojson_feature_collection(contents.as_bytes()) {
        return Err(
            "Refusing to write: the edited layer is not a GeoJSON FeatureCollection".into(),
        );
    }
    let existing = fs_util::read_file_bounded(&canonical, max_bytes)
        .map_err(|error| format!("Could not save to source file: {error}"))?;
    if !is_geojson_feature_collection(&existing) {
        return Err(format!(
            "Refusing to write \"{path}\": the file is not a GeoJSON FeatureCollection"
        ));
    }
    let permissions = fs::metadata(&canonical)
        .map_err(|error| format!("Could not save to source file: {error}"))?
        .permissions();
    fs_util::write_file_atomic(
        &canonical,
        contents.as_bytes(),
        fs_util::AtomicWriteOptions {
            create_parents: false,
            owner_only_unix: true,
            sync: true,
            preserve_permissions: Some(permissions),
        },
    )
    .map_err(|error| format!("Could not save to source file: {error}"))?;
    Ok(())
}

struct GeoJsonWriteQueueGuard {
    key: String,
    permit: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for GeoJsonWriteQueueGuard {
    fn drop(&mut self) {
        // Drop the owned mutex guard first so its Arc refcount drops before
        // checking whether any waiter still holds the per-path mutex.
        drop(self.permit.take());
        if let Some(map) = geojson_write_locks().lock().ok().as_deref_mut() {
            if map
                .get(&self.key)
                .is_some_and(|weak| weak.strong_count() == 0)
            {
                map.remove(&self.key);
            }
        }
    }
}

fn geojson_write_locks() -> &'static StdMutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>> {
    static LOCKS: OnceLock<StdMutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> =
        OnceLock::new();
    LOCKS.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn resolve_geojson_write_target(path: &str) -> (String, Option<PathBuf>) {
    // Only invoke fs::canonicalize on safe local absolute paths so a direct UNC
    // input path does not trigger SMB network I/O before
    // write_local_geojson_file_bounded_resolved rejects it.
    let safe_local = is_safe_absolute_path(path) && !is_unc_resolved_path(path);
    let pre_resolved = if safe_local {
        fs::canonicalize(path).ok()
    } else {
        None
    };
    let resolved = pre_resolved
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .or_else(|| {
            if safe_local {
                let p = Path::new(path);
                let parent = p.parent().and_then(|dir| fs::canonicalize(dir).ok())?;
                let name = p.file_name()?;
                Some(parent.join(name).to_string_lossy().into_owned())
            } else {
                None
            }
        })
        .unwrap_or_else(|| path.to_string());
    let normalized = resolved.replace('\\', "/");
    #[cfg(windows)]
    let key = normalized.to_ascii_lowercase();
    #[cfg(not(windows))]
    let key = normalized;
    (key, pre_resolved)
}

#[cfg(test)]
fn geojson_write_lock_key(path: &str) -> String {
    resolve_geojson_write_target(path).0
}

/// Acquire a per-path FIFO lock in invocation order before dispatching the
/// blocking GeoJSON write, so an earlier save can never overwrite a later save.
async fn lock_geojson_write_path(path: &str) -> (GeoJsonWriteQueueGuard, Option<PathBuf>) {
    let (key, pre_resolved) = resolve_geojson_write_target(path);
    let mutex = {
        let mut map = geojson_write_locks()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
            existing
        } else {
            let fresh = Arc::new(tokio::sync::Mutex::new(()));
            map.insert(key.clone(), Arc::downgrade(&fresh));
            fresh
        }
    };
    let permit = mutex.lock_owned().await;
    (
        GeoJsonWriteQueueGuard {
            key,
            permit: Some(permit),
        },
        pre_resolved,
    )
}

#[tauri::command]
pub(crate) async fn write_local_geojson_file(path: String, contents: String) -> Result<(), String> {
    let (_write_guard, pre_resolved) = lock_geojson_write_path(&path).await;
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

/// Maximum combined bytes inspected when verifying a GeoTIFF reference inside
/// an imported `.qgs`/`.qgz`/`.aprx`/`.mapx` project file.
const MAX_IMPORT_PROJECT_INSPECT_BYTES: u64 = 32 * 1024 * 1024;
/// Match `DEFAULT_MAX_ZIP_ENTRIES` in `bounded-unzip.ts` so every `.aprx`/`.qgz`
/// archive accepted by the TypeScript importer is inspected in full without
/// silent truncation.
const MAX_IMPORT_PROJECT_ZIP_ENTRIES: usize = 16_384;
/// Bounded cache size for extracted import-project datasource candidates so
/// verifying N GeoTIFFs from one large `.qgs`/`.qgz`/`.aprx` parses it once.
const MAX_IMPORT_PROJECT_CACHE_ENTRIES: usize = 8;

#[derive(Clone, PartialEq, Eq)]
struct ImportProjectCacheKey {
    canonical_project: PathBuf,
    modified: Option<std::time::SystemTime>,
    len: u64,
}

type ImportProjectCacheEntry = (ImportProjectCacheKey, Vec<String>);

static IMPORT_PROJECT_CANDIDATE_CACHE: std::sync::LazyLock<
    std::sync::Mutex<Vec<ImportProjectCacheEntry>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(Vec::new()));

fn is_import_project_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("qgs")
                || ext.eq_ignore_ascii_case("qgz")
                || ext.eq_ignore_ascii_case("aprx")
                || ext.eq_ignore_ascii_case("mapx")
        })
}

/// Maximum raw bytes inside a single `<datasource>...</datasource>` tag before
/// XML entity unescaping so adversarial tags cannot cause excessive work.
const MAX_DATASOURCE_RAW_BYTES: usize = 16 * 1024;
/// Maximum byte span of a single XML character/entity reference (`&#x10FFFF;` is 10 bytes).
const MAX_XML_ENTITY_LEN: usize = 16;

/// Unescape XML character references (named and numeric `&#...;` / `&#x...;`)
/// in strictly linear time by bounding each semicolon lookup to
/// [`MAX_XML_ENTITY_LEN`] bytes.
fn unescape_xml_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let search_limit = after.floor_char_boundary(after.len().min(MAX_XML_ENTITY_LEN));
        let Some(semi) = after[..search_limit].find(';') else {
            out.push('&');
            rest = after;
            continue;
        };
        let entity = &after[..semi];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => {
                entity[1..].parse::<u32>().ok().and_then(char::from_u32)
            }
            _ => None,
        };
        if let Some(ch) = decoded {
            out.push(ch);
            rest = &after[semi + 1..];
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

/// Extract `<datasource>...</datasource>` element bodies from a QGIS `.qgs` XML
/// document, ignoring comments, titles, abstracts, and other non-datasource text.
fn extract_qgis_datasource_values(xml: &str) -> Vec<String> {
    let mut results = Vec::new();
    let lower = xml.to_ascii_lowercase();
    let mut cursor = 0usize;
    // Cache BOTH the next XML comment position and the next `<datasource` tag
    // position and refresh each only when `cursor` advances past it, so
    // scanning a `.qgs` with many comments or many `<datasource>` tags stays
    // strictly O(n) instead of rescanning the remainder on every iteration.
    let mut next_comment = lower.find("<!--");
    let mut next_datasource = lower.find("<datasource");
    while cursor < lower.len() {
        if next_comment.is_some_and(|pos| pos < cursor) {
            next_comment = lower[cursor..].find("<!--").map(|rel| cursor + rel);
        }
        if next_datasource.is_some_and(|pos| pos < cursor) {
            next_datasource = lower[cursor..].find("<datasource").map(|rel| cursor + rel);
        }
        let Some(tag_start) = next_datasource else {
            break;
        };
        // Skip XML comments so commented-out `<datasource>` tags cannot grant access.
        if let Some(comment_pos) = next_comment {
            if comment_pos < tag_start {
                let comment_start = comment_pos + 4;
                if let Some(end_rel) = lower[comment_start..].find("-->") {
                    cursor = comment_start + end_rel + 3;
                    continue;
                }
                break;
            }
        }
        let after_name = tag_start + "<datasource".len();
        let next_byte = lower.as_bytes().get(after_name).copied();
        if !matches!(next_byte, Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')) {
            cursor = after_name;
            continue;
        }
        let Some(gt_rel) = lower[after_name..].find('>') else {
            break;
        };
        let content_start = after_name + gt_rel + 1;
        // Self-closing `<datasource .../>` carries no path.
        if xml[after_name..content_start - 1].trim_end().ends_with('/') {
            cursor = content_start;
            continue;
        }
        let Some(close_rel) = lower[content_start..].find("</datasource>") else {
            break;
        };
        let raw_inner = xml[content_start..content_start + close_rel].trim();
        if raw_inner.is_empty() || raw_inner.len() > MAX_DATASOURCE_RAW_BYTES {
            cursor = content_start + close_rel + "</datasource>".len();
            continue;
        }
        let inner = if let Some(cdata) = raw_inner
            .strip_prefix("<![CDATA[")
            .and_then(|s| s.strip_suffix("]]>"))
        {
            cdata.trim().to_string()
        } else {
            unescape_xml_text(raw_inner)
        };
        if !inner.is_empty() && inner.len() <= 4096 {
            // Strip QGIS provider sub-layer options (`path.tif|option=...`).
            let before_pipe = inner.split('|').next().unwrap_or(&inner).trim();
            if !before_pipe.is_empty() {
                results.push(before_pipe.to_string());
            }
        }
        cursor = content_start + close_rel + "</datasource>".len();
    }
    results
}

fn parse_arcgis_workspace_path(connection_string: &str) -> Option<String> {
    let trimmed = connection_string.trim();
    if trimmed.is_empty() {
        return None;
    }
    for part in trimmed.split(';') {
        let part = part.trim();
        if let Some((key, value)) = part.split_once('=') {
            if key.trim().eq_ignore_ascii_case("DATABASE") {
                let unquoted = value.trim().trim_matches('"');
                if !unquoted.is_empty() {
                    return Some(unquoted.to_string());
                }
            }
        }
    }
    if !trimmed.contains('=') {
        return Some(trimmed.trim_matches('"').to_string());
    }
    None
}

fn extract_single_arcgis_data_connection(
    conn: &serde_json::Map<String, serde_json::Value>,
    out: &mut Vec<String>,
) {
    let workspace = conn
        .get("workspaceConnectionString")
        .and_then(serde_json::Value::as_str)
        .and_then(parse_arcgis_workspace_path);
    let dataset = conn
        .get("dataset")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let (Some(ws), Some(ds)) = (workspace.as_deref(), dataset) {
        let joined = Path::new(ws).join(ds);
        out.push(joined.to_string_lossy().into_owned());
    } else if let Some(ds) = dataset {
        out.push(ds.to_string());
    }
    for key in ["path", "url", "uri"] {
        if let Some(s) = conn.get(key).and_then(serde_json::Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() && trimmed.len() <= 4096 {
                out.push(trimmed.to_string());
            }
        }
    }
}

/// Extract raster path candidates exclusively from `CIMRasterLayer` direct
/// `dataConnection` objects in a standalone `.mapx` CIM JSON document.
fn collect_arcgis_datasource_values(value: &serde_json::Value, out: &mut Vec<String>) {
    let empty_files = std::collections::HashMap::new();
    let mut visited = std::collections::HashMap::new();
    if let Some(map) = unwrap_arcgis_2d_map(value) {
        collect_reachable_aprx_layer_datasources(map, &empty_files, &mut visited, out, 0);
        return;
    }
    if let Some(layer) = unwrap_arcgis_layer(value) {
        collect_arcgis_layer_node(layer, &empty_files, &mut visited, out, 0);
    }
}

fn candidate_resolves_to_raster(
    candidate: &str,
    project_dir: &Path,
    canonical_raster: &Path,
) -> bool {
    let trimmed = candidate.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return false;
    }
    // Percent-decode ONLY `file://` URLs; plain datasource paths preserve
    // literal percent sequences (e.g. `layers/a%20b.tif`) verbatim.
    let resolved_str = if let Some(rest) = trimmed
        .strip_prefix("file:///")
        .or_else(|| trimmed.strip_prefix("FILE:///"))
    {
        #[cfg(windows)]
        let raw_path = rest.to_string();
        #[cfg(not(windows))]
        let raw_path = format!("/{rest}");
        crate::http_client::percent_decode_lossy(&raw_path)
    } else if let Some(rest) = trimmed
        .strip_prefix("file://")
        .or_else(|| trimmed.strip_prefix("FILE://"))
    {
        crate::http_client::percent_decode_lossy(rest)
    } else {
        trimmed.to_string()
    };
    let lower = resolved_str.to_ascii_lowercase();
    if !(lower.ends_with(".tif") || lower.ends_with(".tiff")) {
        return false;
    }
    let candidate_path = if Path::new(&resolved_str).is_absolute() {
        PathBuf::from(&resolved_str)
    } else {
        project_dir.join(&resolved_str)
    };
    fs::canonicalize(&candidate_path).is_ok_and(|resolved| resolved == canonical_raster)
}

/// Strip a single leading UTF-8 BOM (`\u{feff}`) and parse CIM JSON, matching
/// `arcgis-project-import.ts:parseCimJson`. Non-JSON XML returns `None`.
fn parse_cim_json_object(text: &str) -> Option<serde_json::Value> {
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value = serde_json::from_str::<serde_json::Value>(stripped).ok()?;
    if value.is_object() {
        Some(value)
    } else {
        None
    }
}

fn normalize_aprx_entry_name(name: &str) -> String {
    let replaced = name.trim().replace('\\', "/");
    let stripped = replaced
        .strip_prefix("./")
        .or_else(|| replaced.strip_prefix('/'))
        .unwrap_or(&replaced);
    // Match `arcgis-project-import.ts:normalizeEntryName` Unicode lowercasing
    // so names like `Maps/Äpfel.mapx` and `Maps/äpfel.mapx` resolve identically.
    stripped.to_lowercase()
}

fn normalize_cim_path(value: &serde_json::Value) -> Option<String> {
    let raw = value.as_str()?.trim();
    // Use checked `get(..8)` so a multi-byte UTF-8 character straddling byte 8
    // (such as `Layers/é.json`) never panics.
    let without_prefix = raw
        .get(..8)
        .filter(|prefix| prefix.eq_ignore_ascii_case("CIMPATH="))
        .map_or(raw, |_| &raw[8..]);
    let normalized = normalize_aprx_entry_name(without_prefix);
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn unwrap_arcgis_2d_map(value: &serde_json::Value) -> Option<&serde_json::Value> {
    let map_obj = value.as_object()?;
    let candidate = if map_obj.get("type").and_then(serde_json::Value::as_str) == Some("CIMMap") {
        value
    } else if let Some(def) = map_obj.get("mapDefinition").filter(|v| v.is_object()) {
        def
    } else {
        map_obj.get("map").filter(|v| v.is_object())?
    };
    let map_type = candidate
        .get("mapType")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if map_type.is_empty() || map_type == "map" {
        Some(candidate)
    } else {
        None
    }
}

fn unwrap_arcgis_layer(value: &serde_json::Value) -> Option<&serde_json::Value> {
    let obj = value.as_object()?;
    if let Some(first) = obj
        .get("layerDefinitions")
        .and_then(serde_json::Value::as_array)
        .and_then(|defs| defs.iter().find(|v| v.is_object()))
    {
        return Some(first);
    }
    if obj
        .get("type")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|t| t.contains("Layer"))
    {
        return Some(value);
    }
    None
}

/// Match `arcgis-project-import.ts:MAX_GROUP_DEPTH` (64 nested `CIMGroupLayer`
/// ancestors). Each group increments `group_depth` once; a raster leaf directly
/// inside 64 nested groups arrives at `group_depth == 64` and is accepted, while
/// a 65th nested group is skipped.
const MAX_ARCGIS_GROUP_DEPTH: usize = 64;

/// Mirror `arcgis-project-import.ts:importLayer`: recurse ONLY into
/// `CIMGroupLayer` children and read ONLY the direct `dataConnection` on
/// `CIMRasterLayer` leaves (ignoring connections nested under non-raster layers).
fn collect_arcgis_layer_node(
    layer: &serde_json::Value,
    files: &std::collections::HashMap<String, serde_json::Value>,
    visited_depths: &mut std::collections::HashMap<String, usize>,
    out: &mut Vec<String>,
    group_depth: usize,
) {
    let Some(obj) = layer.as_object() else {
        return;
    };
    let layer_type = obj
        .get("type")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    if layer_type.contains("CIMGroupLayer") {
        if group_depth >= MAX_ARCGIS_GROUP_DEPTH {
            return;
        }
        collect_reachable_aprx_layer_datasources(
            layer,
            files,
            visited_depths,
            out,
            group_depth + 1,
        );
        return;
    }
    if layer_type.contains("CIMRasterLayer") {
        if let Some(serde_json::Value::Object(conn)) = obj.get("dataConnection") {
            extract_single_arcgis_data_connection(conn, out);
        }
    }
}

fn collect_reachable_aprx_layer_datasources(
    container: &serde_json::Value,
    files: &std::collections::HashMap<String, serde_json::Value>,
    visited_depths: &mut std::collections::HashMap<String, usize>,
    out: &mut Vec<String>,
    group_depth: usize,
) {
    let Some(obj) = container.as_object() else {
        return;
    };
    let inline_defs: Vec<&serde_json::Value> = obj
        .get("layerDefinitions")
        .and_then(serde_json::Value::as_array)
        .map(|arr| arr.iter().filter(|v| v.is_object()).collect())
        .unwrap_or_default();
    if !inline_defs.is_empty() {
        for layer in inline_defs {
            collect_arcgis_layer_node(layer, files, visited_depths, out, group_depth);
        }
        return;
    }
    if let Some(refs) = obj.get("layers").and_then(serde_json::Value::as_array) {
        for reference in refs {
            if reference.is_object() {
                collect_arcgis_layer_node(reference, files, visited_depths, out, group_depth);
            } else if let Some(path) = normalize_cim_path(reference) {
                // Record the shallowest depth processed for each referenced
                // member: revisit if a shallower reference arrives later, and
                // skip equal or deeper revisits so cycles terminate.
                if visited_depths
                    .get(&path)
                    .is_some_and(|&prev_depth| prev_depth <= group_depth)
                {
                    continue;
                }
                visited_depths.insert(path.clone(), group_depth);
                if let Some(target) = files.get(&path).and_then(unwrap_arcgis_layer) {
                    collect_arcgis_layer_node(target, files, visited_depths, out, group_depth);
                }
            }
        }
    }
}

/// Resolve datasource candidates ONLY from 2D maps and their reachable layer
/// references inside an `.aprx` archive (mirroring `arcgis-project-import.ts`),
/// so unreferenced orphan JSON/XML members cannot authorize arbitrary rasters.
fn collect_aprx_reachable_datasources(
    files: &std::collections::HashMap<String, serde_json::Value>,
) -> Vec<String> {
    let mut maps: Vec<&serde_json::Value> = Vec::new();
    let mut seen_map_paths = std::collections::HashSet::new();
    if let Some(project_items) = files
        .get("gisproject.json")
        .and_then(|proj| proj.get("projectItems"))
        .and_then(serde_json::Value::as_array)
    {
        for item in project_items {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let item_type = obj
                .get("itemType")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let cim_type = obj
                .get("type")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if item_type != "map" && !cim_type.contains("cimmapdocument") {
                continue;
            }
            let path = obj
                .get("catalogPath")
                .or_else(|| obj.get("uRI"))
                .or_else(|| obj.get("uri"))
                .and_then(normalize_cim_path);
            let Some(path) = path else {
                continue;
            };
            if !seen_map_paths.insert(path.clone()) {
                continue;
            }
            if let Some(map) = files.get(&path).and_then(unwrap_arcgis_2d_map) {
                maps.push(map);
            }
        }
    }
    if maps.is_empty() {
        for value in files.values() {
            if let Some(map) = unwrap_arcgis_2d_map(value) {
                maps.push(map);
            }
        }
    }
    let mut out = Vec::new();
    for map in maps {
        let mut visited_depths = std::collections::HashMap::new();
        collect_reachable_aprx_layer_datasources(map, files, &mut visited_depths, &mut out, 0);
    }
    out
}

fn extract_project_file_candidates_uncached(
    canonical_project: &Path,
) -> Result<Vec<String>, String> {
    let ext = canonical_project
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if matches!(ext.as_str(), "qgs" | "mapx") {
        // Propagate read errors instead of collapsing them to an empty list so
        // transient read failures are never cached as "no datasource candidates".
        let bytes = fs_util::read_file_bounded(canonical_project, MAX_IMPORT_PROJECT_INSPECT_BYTES)
            .map_err(|error| format!("Could not read project file: {error}"))?;
        let text = String::from_utf8_lossy(&bytes);
        return Ok(if ext == "qgs" {
            extract_qgis_datasource_values(&text)
        } else if let Some(value) = parse_cim_json_object(&text) {
            let mut vals = Vec::new();
            collect_arcgis_datasource_values(&value, &mut vals);
            vals
        } else {
            Vec::new()
        });
    }
    if matches!(ext.as_str(), "qgz" | "aprx") {
        use std::io::Read;
        let file = fs::File::open(canonical_project)
            .map_err(|error| format!("Could not open project archive: {error}"))?;
        let mut archive = match zip::ZipArchive::new(file) {
            Ok(archive) => archive,
            Err(zip::result::ZipError::Io(error)) => {
                return Err(format!("Could not read project archive: {error}"));
            }
            Err(_) => return Ok(Vec::new()),
        };
        if archive.len() > MAX_IMPORT_PROJECT_ZIP_ENTRIES {
            return Err(format!(
                "Project archive exceeds the maximum inspectable entry count ({MAX_IMPORT_PROJECT_ZIP_ENTRIES})."
            ));
        }
        let count = archive.len();
        if ext == "qgz" {
            // `.qgz` (QGIS): inspect ONLY the first `.qgs` member (ignoring
            // extra `.qgs` or auxiliary XML/JSON metadata).
            for index in 0..count {
                let entry = match archive.by_index(index) {
                    Ok(entry) => entry,
                    Err(zip::result::ZipError::Io(error)) => {
                        return Err(format!("Could not read project archive entry: {error}"));
                    }
                    Err(_) => continue,
                };
                if entry.is_dir() {
                    continue;
                }
                let Ok(entry_name) = entry.name() else {
                    continue;
                };
                if !entry_name.to_ascii_lowercase().ends_with(".qgs") {
                    continue;
                }
                let mut buf = Vec::new();
                entry
                    .take(MAX_IMPORT_PROJECT_INSPECT_BYTES)
                    .read_to_end(&mut buf)
                    .map_err(|error| format!("Could not read .qgs member from archive: {error}"))?;
                let text = String::from_utf8_lossy(&buf);
                return Ok(extract_qgis_datasource_values(&text));
            }
            return Ok(Vec::new());
        }
        let mut remaining = MAX_IMPORT_PROJECT_INSPECT_BYTES;
        // `.aprx` (ArcGIS Pro): parse importer-supported CIM JSON members
        // (`gisproject.json`, `.json`, `.mapx`, `.lyrx`, and `.xml` members
        // containing CIM JSON with optional UTF-8 BOM) into a lookup map, then
        // authorize ONLY rasters reachable from the imported 2D maps.
        let mut cim_files = std::collections::HashMap::new();
        for index in 0..count {
            if remaining == 0 {
                return Err(format!(
                    "Project archive exceeds the maximum inspectable decompressed size ({} MiB).",
                    MAX_IMPORT_PROJECT_INSPECT_BYTES / (1024 * 1024)
                ));
            }
            let entry = match archive.by_index(index) {
                Ok(entry) => entry,
                Err(zip::result::ZipError::Io(error)) => {
                    return Err(format!("Could not read project archive entry: {error}"));
                }
                Err(_) => continue,
            };
            if entry.is_dir() {
                continue;
            }
            let Ok(entry_name) = entry.name() else {
                continue;
            };
            let name_lower = normalize_aprx_entry_name(&entry_name);
            let supported = name_lower == "gisproject.json"
                || name_lower.ends_with(".json")
                || name_lower.ends_with(".mapx")
                || name_lower.ends_with(".lyrx")
                || name_lower.ends_with(".xml");
            if !supported {
                continue;
            }
            let mut buf = Vec::new();
            let read_result = entry.take(remaining).read_to_end(&mut buf);
            remaining = remaining.saturating_sub(buf.len() as u64);
            read_result.map_err(|error| {
                format!("Could not read member \"{name_lower}\" from project archive: {error}")
            })?;
            let text = String::from_utf8_lossy(&buf);
            if let Some(parsed) = parse_cim_json_object(&text) {
                cim_files.insert(name_lower, parsed);
            }
        }
        return Ok(collect_aprx_reachable_datasources(&cim_files));
    }
    Ok(Vec::new())
}

fn project_file_candidates_cached(canonical_project: &Path) -> Result<Vec<String>, String> {
    let key = fs::metadata(canonical_project)
        .ok()
        .map(|meta| ImportProjectCacheKey {
            canonical_project: canonical_project.to_path_buf(),
            modified: meta.modified().ok(),
            len: meta.len(),
        });
    if let Some(cache_key) = key.as_ref() {
        let guard = IMPORT_PROJECT_CANDIDATE_CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((_, cached)) = guard.iter().find(|(k, _)| k == cache_key) {
            return Ok(cached.clone());
        }
    }
    // Only cache successful parses (including empty candidate lists); never
    // cache transient read/I/O failures under `(path, mtime, len)`.
    let extracted = extract_project_file_candidates_uncached(canonical_project)?;
    if let Some(cache_key) = key {
        let mut guard = IMPORT_PROJECT_CANDIDATE_CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.retain(|(k, _)| k.canonical_project != cache_key.canonical_project);
        if guard.len() >= MAX_IMPORT_PROJECT_CACHE_ENTRIES {
            let _ = guard.remove(0);
        }
        guard.push((cache_key, extracted.clone()));
    }
    Ok(extracted)
}

fn project_file_references_raster(
    canonical_project: &Path,
    project_dir: &Path,
    canonical_raster: &Path,
) -> Result<bool, String> {
    let candidates = project_file_candidates_cached(canonical_project)?;
    Ok(candidates
        .iter()
        .any(|candidate| candidate_resolves_to_raster(candidate, project_dir, canonical_raster)))
}

/// Verify that `canonical_raster` is authorized via an imported QGIS or ArcGIS
/// Pro project file.
///
/// Trust model: a project file that the user explicitly opened (so it is
/// canonicalized and present in `fs_scope`) is treated as a trusted import
/// manifest for the GeoTIFFs (`.tif`/`.tiff`) it directly references. Direct
/// sibling GeoTIFFs in the project's parent folder are also accepted, whereas
/// files in nested subdirectories or external paths (such as `../rasters/dem.tif`,
/// common in GIS layouts) require an explicit datasource entry in the project's
/// structured XML `<datasource>` or ArcGIS CIM JSON `CIMRasterLayer`
/// `dataConnection` fields (never prose/comments), canonicalization, UNC
/// rejection, and `.tif`/`.tiff` extension validation, and only grant read
/// access to that single file on the asset protocol.
fn raster_authorized_by_import_project_checked(
    canonical_raster: &Path,
    project_path: &str,
    is_allowed: impl Fn(&Path) -> bool,
) -> Result<bool, String> {
    if !is_safe_absolute_path(project_path) {
        return Ok(false);
    }
    let raw_project = Path::new(project_path);
    if !is_import_project_path(raw_project) {
        return Ok(false);
    }
    let Ok(canonical_project) = fs::canonicalize(raw_project) else {
        return Ok(false);
    };
    let resolved_project = canonical_project.to_string_lossy().to_ascii_lowercase();
    if is_unc_resolved_path(&resolved_project)
        || !canonical_project.is_file()
        || !is_import_project_path(&canonical_project)
        || !is_allowed(&canonical_project)
    {
        return Ok(false);
    }
    let Some(project_dir) = canonical_project.parent() else {
        return Ok(false);
    };
    if canonical_raster.parent() == Some(project_dir) {
        return Ok(true);
    }
    project_file_references_raster(&canonical_project, project_dir, canonical_raster)
}

#[cfg(test)]
fn raster_authorized_by_import_project(
    canonical_raster: &Path,
    project_path: &str,
    is_allowed: impl Fn(&Path) -> bool,
) -> bool {
    raster_authorized_by_import_project_checked(canonical_raster, project_path, is_allowed)
        .unwrap_or(false)
}

/// Determine whether `canonical_raster` may be exposed on the asset protocol:
/// either directly allowed by `fs_scope`, or authorized through an imported
/// QGIS/ArcGIS project file, provided `canonical_raster` is neither explicitly
/// forbidden in the live scope nor actively revoked.
fn raster_authorized_for_asset_protocol(
    canonical_raster: &Path,
    import_project_path: Option<&str>,
    is_allowed: impl Fn(&Path) -> bool,
    is_forbidden: impl Fn(&Path) -> bool,
    is_revoked: impl Fn(&Path) -> bool,
) -> Result<bool, String> {
    if is_forbidden(canonical_raster) || is_revoked(canonical_raster) {
        return Ok(false);
    }
    if is_allowed(canonical_raster) {
        return Ok(true);
    }
    let Some(project_path) = import_project_path else {
        return Ok(false);
    };
    raster_authorized_by_import_project_checked(canonical_raster, project_path, |p| {
        is_allowed(p) && !is_forbidden(p) && !is_revoked(p)
    })
}

/// Add one GeoTIFF to the asset-protocol scope. The filesystem and asset scopes
/// are separate in Tauri; dialogs and native drops grant the former, but
/// maplibre-gl-raster fetches through the latter for range reads. A GeoTIFF
/// referenced by an imported project (QGIS `.qgs`/`.qgz` or ArcGIS Pro
/// `.aprx`/`.mapx`) is also accepted when that project file itself is in the
/// authorized filesystem scope and the GeoTIFF either is a direct sibling in
/// the project's parent directory or is explicitly referenced by the project.
#[tauri::command]
pub(crate) fn allow_raster_asset(
    app: tauri::AppHandle,
    path: String,
    import_project_path: Option<String>,
) -> Result<(), String> {
    let lower = path.to_ascii_lowercase();
    if !is_safe_absolute_path(&path) || !(lower.ends_with(".tif") || lower.ends_with(".tiff")) {
        return Err(format!(
            "Refusing to expose \"{path}\": not an absolute GeoTIFF path"
        ));
    }
    let scope = app.fs_scope();
    // Zero-I/O check of whether the raw path is already inside an authorized
    // folder. Arbitrary out-of-scope paths MUST receive one uniform denial
    // message (no existence oracle); when the raw path IS already under an
    // authorized folder, distinguish a deleted/missing file from a symlink
    // whose canonical target escapes the authorized scope.
    let lexically_authorized = scope_allows_lexical(&scope, Path::new(&path));
    let denied = || {
        format!("Refusing to expose \"{path}\": path is not authorized or could not be resolved")
    };
    let canonical = match fs::canonicalize(&path) {
        Ok(resolved) => resolved,
        Err(error) if lexically_authorized && error.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!(
                "Local raster file could not be found: \"{path}\" (it may have been moved or deleted)."
            ));
        }
        Err(_) => return Err(denied()),
    };
    let resolved = canonical.to_str().ok_or_else(denied)?.to_ascii_lowercase();
    if is_unc_resolved_path(&resolved)
        || !(resolved.ends_with(".tif") || resolved.ends_with(".tiff"))
        || !canonical.is_file()
    {
        return Err(denied());
    }
    let authorized = raster_authorized_for_asset_protocol(
        &canonical,
        import_project_path.as_deref(),
        |p| scope.is_allowed(p),
        |p| scope.is_forbidden(p),
        |p| crate::image_scope::is_path_revoked_in_app(&app, p),
    )?;
    if !authorized {
        // Distinguish a real GeoTIFF whose canonical target IS inside an
        // authorized folder, has NO active revocation on disk, and is blocked
        // solely by a live session exclusion (until restart) from a missing
        // file, an actively revoked path, or an out-of-scope symlink.
        // Prefix errors with a structured code so JS callers never infer
        // denial reasons from arbitrary filename text.
        if scope.is_forbidden(&canonical)
            && scope_matches_allowed_pattern(&scope, &canonical)
            && !crate::image_scope::is_path_revoked_in_app(&app, &canonical)
        {
            return Err(format!(
                "[SCOPE_RESTART_REQUIRED] Access to \"{path}\" was restored for future launches, but requires restarting GeoLibre to take effect."
            ));
        }
        if lexically_authorized {
            return Err(format!(
                "[SCOPE_DENIED] Refusing to expose \"{path}\": target path is outside the authorized filesystem scope."
            ));
        }
        return Err(denied());
    }
    let allowed_path = PathBuf::from(
        canonical_local_path_string(&canonical)
            .map_err(|error| format!("Refusing to expose \"{path}\": {error}"))?,
    );
    app.asset_protocol_scope()
        .allow_file(&allowed_path)
        .map_err(|error| format!("Could not authorize local raster: {error}"))
}

/// Whether the app runs inside a Flatpak sandbox.
fn running_in_flatpak() -> bool {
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
fn hidden_drop_paths(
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
fn normalize_lexical_scope_path(path: &str) -> String {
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
fn lexical_scope_pattern_matches(pattern_raw: &str, target_norm: &str) -> bool {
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

fn scope_matches_allowed_pattern(scope: &tauri::fs::Scope, path: &Path) -> bool {
    let target_norm = normalize_lexical_scope_path(&path.to_string_lossy());
    if target_norm.is_empty() {
        return false;
    }
    scope
        .allowed_patterns()
        .iter()
        .any(|pat| lexical_scope_pattern_matches(pat.as_str(), &target_norm))
}

fn scope_allows_lexical(scope: &tauri::fs::Scope, path: &Path) -> bool {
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
fn path_accepts_asset_scope_fallback(path: &str) -> bool {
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
fn path_reloads_without_fs_scope(path: &str) -> bool {
    is_allowed_local_vector_path(path) && !path_accepts_asset_scope_fallback(path)
}

/// Return the subset of `paths` not currently authorized in Tauri's scopes.
/// GeoTIFFs require `fs_scope` (for `allow_raster_asset`), local-media archives
/// accept either `fs_scope` or `asset_protocol_scope`, and plain local vector
/// files handled by `read_local_file` are not flagged as needing folder re-auth.
fn unauthorized_local_paths(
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
pub(crate) fn sandbox_hidden_drop_paths(app: tauri::AppHandle, paths: Vec<String>) -> Vec<String> {
    let scope = app.fs_scope();
    hidden_drop_paths(paths, running_in_flatpak(), |path| scope.is_allowed(path))
}

/// Shapefile sidecar extensions read alongside a `.shp` (lowercased, no dot).
const SHAPEFILE_SIDECAR_EXTENSIONS: [&str; 16] = [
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
fn read_shapefile_siblings_bounded(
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
            Err(crate::app_error::AppError::InvalidInput(message)) => {
                return Err(format!(
                    "Could not read shapefile sibling \"{requested_stem}.{extension}\": {message}"
                ));
            }
            Err(_) => {}
        }
    }
    Ok(siblings)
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

#[cfg(test)]
mod tests {
    use super::{
        hidden_drop_paths, is_allowed_geojson_write_path, is_allowed_local_vector_path,
        is_safe_absolute_path, is_unc_resolved_path, read_local_file_bounded,
        read_shapefile_siblings_bounded, write_local_geojson_file,
        write_local_geojson_file_bounded,
    };
    use std::env;
    use std::fs;

    #[test]
    fn allows_absolute_vector_paths() {
        assert!(is_allowed_local_vector_path("/home/u/cities.geojson"));
        assert!(is_allowed_local_vector_path(
            "C:\\Users\\smith\\Mile_Markers.geojson"
        ));
        assert!(is_allowed_local_vector_path("C:/data/roads.gpkg"));
        // Case-insensitive extension; a ".." inside the filename is fine.
        assert!(is_allowed_local_vector_path("/data/v1..2.SHP"));
    }

    #[test]
    fn geojson_write_path_accepts_only_absolute_geojson_files() {
        assert!(is_allowed_geojson_write_path("/data/parks.geojson"));
        assert!(is_allowed_geojson_write_path("/data/parks.JSON"));
        assert!(is_allowed_geojson_write_path("C:\\gis\\parks.GeoJSON"));
        // Other vector formats go through the sidecar, never this command.
        assert!(!is_allowed_geojson_write_path("/data/parks.gpkg"));
        assert!(!is_allowed_geojson_write_path("/data/parks.shp"));
        // Project files are not layer sources.
        assert!(!is_allowed_geojson_write_path("/data/map.geolibre.json"));
        assert!(!is_allowed_geojson_write_path("/data/map.GEOLIBRE.JSON"));
        // Relative, traversal, and UNC paths.
        assert!(!is_allowed_geojson_write_path("parks.geojson"));
        assert!(!is_allowed_geojson_write_path("/data/../etc/parks.geojson"));
        assert!(!is_allowed_geojson_write_path(
            "//server/share/parks.geojson"
        ));
        assert!(!is_allowed_geojson_write_path(""));
    }

    #[test]
    fn unc_resolved_paths_are_detected() {
        assert!(is_unc_resolved_path(r"\\?\unc\host\share\parks.geojson"));
        assert!(is_unc_resolved_path(r"\\?\UNC\host\share\parks.geojson"));
        assert!(is_unc_resolved_path(r"\\host\share\parks.geojson"));
        assert!(is_unc_resolved_path("//host/share/parks.geojson"));
        assert!(!is_unc_resolved_path(r"\\?\c:\gis\parks.geojson"));
        assert!(!is_unc_resolved_path("/home/user/parks.geojson"));
    }

    #[tokio::test]
    async fn write_local_geojson_file_replaces_an_existing_file_only() {
        let dir = std::env::temp_dir().join(format!("geolibre-write-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let old = r#"{"type":"FeatureCollection","features":[]}"#;
        let new = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"area":99},"geometry":null}]}"#;
        let target = dir.join("parks.geojson");
        fs::write(&target, old).unwrap();
        let path = target.to_string_lossy().into_owned();

        write_local_geojson_file(path.clone(), new.into())
            .await
            .unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), new);
        // Only the target remains: the temporary file was renamed over it.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        // Contents that are not a FeatureCollection are refused, including a
        // FeatureCollection without a `features` array.
        assert!(write_local_geojson_file(path.clone(), r#"{"a":1}"#.into())
            .await
            .is_err());
        assert!(write_local_geojson_file(
            path.clone(),
            r#"{"type":"FeatureCollection","features":"x"}"#.into()
        )
        .await
        .is_err());
        assert!(
            write_local_geojson_file(path.clone(), r#"{"type":"FeatureCollection"}"#.into())
                .await
                .is_err()
        );
        // ...or one whose features are not all Feature objects.
        assert!(write_local_geojson_file(
            path.clone(),
            r#"{"type":"FeatureCollection","features":[null]}"#.into()
        )
        .await
        .is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), new);
        assert_eq!(fs::read_to_string(&target).unwrap(), new);

        // A missing file is not created.
        let missing = dir.join("missing.geojson").to_string_lossy().into_owned();
        assert!(write_local_geojson_file(missing, new.into()).await.is_err());
        assert!(!dir.join("missing.geojson").exists());

        // An existing `.json` file that is not GeoJSON (a config file, say) is
        // never overwritten.
        let config = dir.join("settings.json");
        fs::write(&config, r#"{"theme":"dark"}"#).unwrap();
        let config_path = config.to_string_lossy().into_owned();
        assert!(write_local_geojson_file(config_path, new.into())
            .await
            .is_err());
        assert_eq!(fs::read_to_string(&config).unwrap(), r#"{"theme":"dark"}"#);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_local_geojson_file_keeps_the_target_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("geolibre-perm-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("private.geojson");
        fs::write(&target, r#"{"type":"FeatureCollection","features":[]}"#).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();

        write_local_geojson_file(
            target.to_string_lossy().into_owned(),
            r#"{"type":"FeatureCollection","features":[]}"#.into(),
        )
        .await
        .unwrap();
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rejects_non_vector_relative_or_traversal_paths() {
        // Non-vector extension.
        assert!(!is_allowed_local_vector_path("/etc/passwd"));
        // Relative path.
        assert!(!is_allowed_local_vector_path("cities.geojson"));
        // Directory traversal segments.
        assert!(!is_allowed_local_vector_path("/data/../etc/secret.geojson"));
        assert!(!is_allowed_local_vector_path(
            "C:\\data\\..\\secret.geojson"
        ));
        // UNC network paths, both the backslash and forward-slash forms.
        assert!(!is_allowed_local_vector_path(
            "\\\\server\\share\\x.geojson"
        ));
        assert!(!is_allowed_local_vector_path("//server/share/x.geojson"));
        // Empty string is not an absolute path.
        assert!(!is_allowed_local_vector_path(""));
        // No extension, and a trailing dot (empty extension).
        assert!(!is_allowed_local_vector_path("/home/user/noextension"));
        assert!(!is_allowed_local_vector_path("/home/user/file."));
    }

    #[test]
    fn hidden_drop_paths_reports_missing_scoped_paths_only_in_flatpak() {
        let existing = env::temp_dir().to_string_lossy().into_owned();
        let missing = "/geolibre-issue-3393-missing/dem.tif".to_string();
        let unscoped = "/geolibre-issue-3393-unscoped/dem.tif".to_string();
        let paths = vec![existing.clone(), missing.clone(), unscoped.clone()];
        let allowed = |path: &str| path != unscoped;
        assert_eq!(
            hidden_drop_paths(paths.clone(), true, allowed),
            vec![missing]
        );
        assert!(hidden_drop_paths(paths, false, allowed).is_empty());
    }

    #[test]
    fn is_safe_absolute_path_accepts_absolute_local_dirs() {
        assert!(is_safe_absolute_path("/home/user/data"));
        assert!(is_safe_absolute_path("/data"));
        assert!(is_safe_absolute_path("C:\\Users\\me\\gis"));
        assert!(is_safe_absolute_path("C:/Users/me/gis"));
        // A ".." inside a name (not a traversal segment) is fine.
        assert!(is_safe_absolute_path("/home/user/v1..2"));
    }

    #[test]
    fn is_safe_absolute_path_rejects_unc_traversal_and_relative() {
        // UNC shares (both forms) can auto-authenticate against a remote host.
        assert!(!is_safe_absolute_path("\\\\server\\share"));
        assert!(!is_safe_absolute_path("//server/share"));
        // `..` traversal segments.
        assert!(!is_safe_absolute_path("/home/user/../etc"));
        assert!(!is_safe_absolute_path("C:\\a\\..\\b"));
        // Relative / non-absolute and empty input.
        assert!(!is_safe_absolute_path("home/user"));
        assert!(!is_safe_absolute_path("./data"));
        assert!(!is_safe_absolute_path(""));
        assert!(!is_safe_absolute_path("C:")); // drive letter without a separator
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn read_local_file_and_siblings_reject_symlink_escapes() {
        let dir = std::env::temp_dir().join(format!(
            "geolibre-symlink-guard-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let secret = dir.join("secret.txt");
        std::fs::write(&secret, b"secret").unwrap();
        let link = dir.join("evil.geojson");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let err = match super::read_local_file(link.to_string_lossy().into_owned()).await {
            Ok(_) => panic!("symlink to non-vector file must fail"),
            Err(err) => err,
        };
        assert!(err.contains("non-vector file"));

        let shp = dir.join("roads.shp");
        std::fs::write(&shp, b"shp").unwrap();
        let dbf_link = dir.join("roads.dbf");
        std::os::unix::fs::symlink(&secret, &dbf_link).unwrap();
        let siblings = super::read_shapefile_siblings(shp.to_string_lossy().into_owned())
            .await
            .unwrap();
        assert!(
            siblings.is_empty(),
            "symlinked non-sidecar sibling must be skipped"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_file_and_sibling_reads_enforce_size_caps() {
        let dir = crate::test_support::ScratchDir::new("local-file-caps");
        let geojson = dir.path().join("layer.geojson");
        let fc = r#"{"type":"FeatureCollection","features":[]}"#;
        fs::write(&geojson, fc).unwrap();
        let geojson_path = geojson.to_string_lossy().into_owned();

        assert_eq!(
            read_local_file_bounded(&geojson_path, fc.len() as u64).unwrap(),
            fc.as_bytes()
        );
        let err = read_local_file_bounded(&geojson_path, (fc.len() - 1) as u64).unwrap_err();
        assert!(err.contains("size limit"), "{err}");

        let write_err =
            write_local_geojson_file_bounded(&geojson_path, fc, (fc.len() - 1) as u64).unwrap_err();
        assert!(write_err.contains("size limit"), "{write_err}");

        let shp = dir.path().join("roads.shp");
        let dbf = dir.path().join("roads.dbf");
        let prj = dir.path().join("roads.prj");
        fs::write(&shp, b"shp").unwrap();
        fs::write(&dbf, b"123456").unwrap();
        fs::write(&prj, b"123456").unwrap();
        let shp_path = shp.to_string_lossy().into_owned();

        let siblings = read_shapefile_siblings_bounded(&shp_path, 6, 12).unwrap();
        assert_eq!(siblings.len(), 2);

        let per_file_err = read_shapefile_siblings_bounded(&shp_path, 5, 100)
            .err()
            .expect("oversized sibling must fail");
        assert!(per_file_err.contains("size limit"), "{per_file_err}");

        let total_err = read_shapefile_siblings_bounded(&shp_path, 10, 10)
            .err()
            .expect("combined sibling bytes over total limit must fail");
        assert!(total_err.contains("size limit"), "{total_err}");
    }

    #[tokio::test]
    async fn write_local_geojson_file_preserves_invocation_order_and_releases_on_error() {
        let dir = crate::test_support::ScratchDir::new("geojson-write-order");
        let target = dir.path().join("ordered.geojson");
        let initial = r#"{"type":"FeatureCollection","features":[]}"#;
        fs::write(&target, initial).unwrap();
        let path = target.to_string_lossy().into_owned();

        // Hold the per-path lock as if write A is currently executing, queue
        // write B (invalid, must release lock on failure) and write C (valid)
        // in order, then release A.
        let (guard_a, _) = super::lock_geojson_write_path(&path).await;
        let path_b = path.clone();
        let path_c = path.clone();
        let valid_c = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"seq":3},"geometry":null}]}"#;

        let task_b = tokio::spawn(async move {
            write_local_geojson_file(path_b, r#"{"not":"geojson"}"#.to_string()).await
        });
        tokio::task::yield_now().await;
        let task_c =
            tokio::spawn(
                async move { write_local_geojson_file(path_c, valid_c.to_string()).await },
            );
        tokio::task::yield_now().await;

        // Release write A so queued B runs (and fails), followed by C (succeeds).
        drop(guard_a);

        assert!(task_b.await.unwrap().is_err());
        task_c.await.unwrap().unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), valid_c);
        assert!(
            !super::geojson_write_locks()
                .lock()
                .unwrap()
                .contains_key(&super::geojson_write_lock_key(&path)),
            "per-path write lock entry should be released after all saves finish"
        );
    }

    #[test]
    fn geojson_write_lock_key_canonicalizes_aliases() {
        let dir =
            std::env::temp_dir().join(format!("geolibre-lock-key-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("layer.geojson");
        fs::write(&target, "{}").unwrap();
        let aliased = dir.join(".").join("layer.geojson");
        assert_eq!(
            super::geojson_write_lock_key(target.to_str().unwrap()),
            super::geojson_write_lock_key(aliased.to_str().unwrap())
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_project_authorizes_only_sibling_or_referenced_rasters() {
        use std::io::Write;
        let root = crate::test_support::ScratchDir::new("raster-import-scope");
        let project_dir = root.path().join("project");
        let external_dir = root.path().join("external");
        let unrelated_dir = root.path().join("unrelated");
        fs::create_dir_all(project_dir.join("layers")).unwrap();
        fs::create_dir_all(&external_dir).unwrap();
        fs::create_dir_all(&unrelated_dir).unwrap();

        let sibling_tif = project_dir.join("sibling.tif");
        let referenced_sub_tif = project_dir.join("layers").join("referenced_sub.tif");
        let ampersand_sub_tif = project_dir.join("layers").join("A&B.tif");
        let unreferenced_sub_tif = project_dir.join("layers").join("unreferenced_sub.tif");
        let referenced_tif = external_dir.join("referenced.tif");
        let unrelated_tif = unrelated_dir.join("secret.tif");
        fs::write(&sibling_tif, b"II*\0").unwrap();
        fs::write(&referenced_sub_tif, b"II*\0").unwrap();
        fs::write(&ampersand_sub_tif, b"II*\0").unwrap();
        fs::write(&unreferenced_sub_tif, b"II*\0").unwrap();
        fs::write(&referenced_tif, b"II*\0").unwrap();
        fs::write(&unrelated_tif, b"II*\0").unwrap();

        let qgs = project_dir.join("map.qgs");
        fs::write(
            &qgs,
            "<qgis><abstract>../unrelated/secret.tif</abstract><!-- <datasource>../unrelated/secret.tif</datasource> --><maplayer><datasource>../external/referenced.tif</datasource></maplayer><maplayer><datasource>layers/referenced_sub.tif</datasource></maplayer><maplayer><datasource>layers/A&amp;B.tif</datasource></maplayer></qgis>",
        )
        .unwrap();

        let canonical_sibling = fs::canonicalize(&sibling_tif).unwrap();
        let canonical_ref_sub = fs::canonicalize(&referenced_sub_tif).unwrap();
        let canonical_amp_sub = fs::canonicalize(&ampersand_sub_tif).unwrap();
        let canonical_unref_sub = fs::canonicalize(&unreferenced_sub_tif).unwrap();
        let canonical_ref = fs::canonicalize(&referenced_tif).unwrap();
        let canonical_unrelated = fs::canonicalize(&unrelated_tif).unwrap();
        let qgs_str = qgs.to_string_lossy().into_owned();

        // Authorized project grants direct sibling and explicitly referenced rasters
        // (including XML-escaped filenames such as `A&amp;B.tif`).
        assert!(super::raster_authorized_by_import_project(
            &canonical_sibling,
            &qgs_str,
            |_| true
        ));
        assert!(super::raster_authorized_by_import_project(
            &canonical_ref_sub,
            &qgs_str,
            |_| true
        ));
        assert!(super::raster_authorized_by_import_project(
            &canonical_amp_sub,
            &qgs_str,
            |_| true
        ));
        assert!(super::raster_authorized_by_import_project(
            &canonical_ref,
            &qgs_str,
            |_| true
        ));
        // Unreferenced raster in a nested subfolder is refused (no subtree wildcard).
        assert!(!super::raster_authorized_by_import_project(
            &canonical_unref_sub,
            &qgs_str,
            |_| true
        ));
        // A path mentioned only in <abstract> or XML comments is NOT authorized.
        assert!(!super::raster_authorized_by_import_project(
            &canonical_unrelated,
            &qgs_str,
            |_| true
        ));
        // ArcGIS `.mapx` JSON checks `CIMRasterLayer` `dataConnection` fields only, ignoring prose.
        let mapx = project_dir.join("scene.mapx");
        fs::write(
            &mapx,
            r#"{"type":"CIMMap","description":"../unrelated/secret.tif","layerDefinitions":[{"type":"CIMRasterLayer","dataConnection":{"workspaceConnectionString":"DATABASE=../external","dataset":"referenced.tif"}}]}"#,
        )
        .unwrap();
        let mapx_str = mapx.to_string_lossy().into_owned();
        assert!(super::raster_authorized_by_import_project(
            &canonical_ref,
            &mapx_str,
            |_| true
        ));
        assert!(!super::raster_authorized_by_import_project(
            &canonical_unrelated,
            &mapx_str,
            |_| true
        ));
        // Unauthorized project grants nothing.
        assert!(!super::raster_authorized_by_import_project(
            &canonical_sibling,
            &qgs_str,
            |_| false
        ));

        // `.qgz` zip archive inspects ONLY the first `.qgs` member (ignoring
        // extra `.qgs` members and auxiliary `.xml` metadata).
        let qgz = project_dir.join("bundle.qgz");
        {
            let file = fs::File::create(&qgz).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            zip.start_file("project.qgs", options).unwrap();
            write!(
                zip,
                "<qgis><datasource>{}</datasource></qgis>",
                canonical_ref.display()
            )
            .unwrap();
            zip.start_file("ignored.qgs", options).unwrap();
            write!(
                zip,
                "<qgis><datasource>{}</datasource></qgis>",
                canonical_unrelated.display()
            )
            .unwrap();
            zip.start_file("meta.xml", options).unwrap();
            write!(
                zip,
                "<meta><datasource>{}</datasource></meta>",
                canonical_unrelated.display()
            )
            .unwrap();
            zip.finish().unwrap();
        }
        let qgz_str = qgz.to_string_lossy().into_owned();
        assert!(super::raster_authorized_by_import_project(
            &canonical_ref,
            &qgz_str,
            |_| true
        ));
        assert!(!super::raster_authorized_by_import_project(
            &canonical_unrelated,
            &qgz_str,
            |_| true
        ));

        // Plain datasource path with literal `%20` is NOT percent-decoded,
        // while `file://` URLs are decoded once.
        let literal_pct_tif = project_dir.join("layers").join("a%20b.tif");
        fs::write(&literal_pct_tif, b"II*\0").unwrap();
        let canonical_pct = fs::canonicalize(&literal_pct_tif).unwrap();
        let pct_qgs = project_dir.join("pct.qgs");
        fs::write(
            &pct_qgs,
            "<qgis><maplayer><datasource>layers/a%20b.tif</datasource></maplayer></qgis>",
        )
        .unwrap();
        assert!(super::raster_authorized_by_import_project(
            &canonical_pct,
            &pct_qgs.to_string_lossy(),
            |_| true
        ));
    }

    #[test]
    fn check_local_paths_authorized_deduplicates_and_enforces_fs_scope_for_rasters() {
        let paths = vec![
            "/allowed/fs/tiles.mbtiles".to_string(),
            "/allowed/asset/archive.pmtiles".to_string(),
            "/allowed/asset/ortho.tif".to_string(),
            "/ungranted/vector/roads.geojson".to_string(),
            "/ungranted/nonexistent/archive.pmtiles".to_string(),
            "/ungranted/nonexistent/archive.pmtiles".to_string(),
            "relative/path.geojson".to_string(),
            "   ".to_string(),
        ];
        let missing = super::unauthorized_local_paths(
            paths,
            |p| p == std::path::Path::new("/allowed/fs/tiles.mbtiles"),
            |p| {
                p == std::path::Path::new("/allowed/asset/archive.pmtiles")
                    || p == std::path::Path::new("/allowed/asset/ortho.tif")
            },
        );
        // GeoTIFFs require fs_scope (so asset-only `/allowed/asset/ortho.tif` is
        // still reported unauthorized), `.pmtiles` accepts asset_scope, and
        // plain vector files (`.geojson`) reload via `read_local_file` without
        // requiring `fs_scope`.
        assert_eq!(
            missing,
            vec![
                "/allowed/asset/ortho.tif".to_string(),
                "/ungranted/nonexistent/archive.pmtiles".to_string(),
                "relative/path.geojson".to_string(),
            ]
        );

        // Lexical matcher respects literal separator (`/*` vs `/**`) without I/O,
        // and distinguishes non-recursive (`/*`) from recursive (`/**`) dir grants.
        assert!(super::lexical_scope_pattern_matches(
            "/data/*",
            "/data/dem.tif"
        ));
        assert!(!super::lexical_scope_pattern_matches(
            "/data/*",
            "/data/sub/dem.tif"
        ));
        assert!(super::lexical_scope_pattern_matches(
            "/data/**",
            "/data/sub/dem.tif"
        ));
        assert!(super::lexical_scope_pattern_matches(
            "/data/[[]v1[]]/**",
            "/data/[v1]/sub/dem.tif"
        ));
        assert!(!super::lexical_scope_pattern_allows_dir_recursively(
            "/data/*", "/data"
        ));
        assert!(super::lexical_scope_pattern_allows_dir_recursively(
            "/data/**", "/data"
        ));
        assert!(super::lexical_scope_pattern_allows_dir_recursively(
            "/data/**",
            "/data/plugins"
        ));
        #[cfg(unix)]
        assert!(!super::lexical_scope_pattern_matches(
            "/data/a/b.tif",
            r"/data/a\b.tif"
        ));
    }

    #[test]
    fn aprx_xml_member_accepts_cim_json_only_and_qgis_scan_handles_many_comments() {
        let dir = crate::test_support::ScratchDir::new("aprx-xml-cim-json");
        let sub = dir.path().join("rasters");
        std::fs::create_dir_all(&sub).unwrap();
        let cim_tif = sub.join("cim.tif");
        let orphan_tif = sub.join("orphan.tif");
        let raw_xml_tif = sub.join("raw.tif");
        std::fs::write(&cim_tif, b"II*\0").unwrap();
        std::fs::write(&orphan_tif, b"II*\0").unwrap();
        std::fs::write(&raw_xml_tif, b"II*\0").unwrap();
        let canonical_cim = std::fs::canonicalize(&cim_tif).unwrap();
        let canonical_orphan = std::fs::canonicalize(&orphan_tif).unwrap();
        let canonical_raw = std::fs::canonicalize(&raw_xml_tif).unwrap();

        let aprx_path = dir.path().join("project.aprx");
        {
            use std::io::Write;
            let file = std::fs::File::create(&aprx_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();
            // Project catalog points to 2D map `Map/Main.mapx`, which references
            // `Map/Layer.xml` (with a leading UTF-8 BOM). `Orphan/Layer.xml` is
            // valid CIM JSON but NOT referenced by any imported 2D map.
            zip.start_file("GISProject.json", opts).unwrap();
            let project_json = serde_json::json!({
                "projectItems": [
                    {
                        "itemType": "Map",
                        "catalogPath": "CIMPATH=Map/Main.mapx"
                    }
                ]
            })
            .to_string();
            zip.write_all(project_json.as_bytes()).unwrap();

            zip.start_file("Map/Main.mapx", opts).unwrap();
            let map_json = serde_json::json!({
                "type": "CIMMap",
                "mapType": "Map",
                "layers": ["CIMPATH=Map/Layer.xml"]
            })
            .to_string();
            zip.write_all(map_json.as_bytes()).unwrap();

            zip.start_file("Map/Layer.xml", opts).unwrap();
            let cim_json = format!(
                "\u{feff}{}",
                serde_json::json!({
                    "type": "CIMRasterLayer",
                    "dataConnection": {
                        "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                        "dataset": "cim.tif"
                    }
                })
            );
            zip.write_all(cim_json.as_bytes()).unwrap();

            zip.start_file("Orphan/Layer.xml", opts).unwrap();
            let orphan_json = serde_json::json!({
                "type": "CIMRasterLayer",
                "dataConnection": {
                    "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                    "dataset": "orphan.tif"
                }
            })
            .to_string();
            zip.write_all(orphan_json.as_bytes()).unwrap();

            zip.start_file("Metadata/info.xml", opts).unwrap();
            zip.write_all(
                format!(
                    "<metadata><datasource>{}</datasource></metadata>",
                    raw_xml_tif.display()
                )
                .as_bytes(),
            )
            .unwrap();
            zip.finish().unwrap();
        }
        let canonical_aprx = std::fs::canonicalize(&aprx_path).unwrap();
        assert!(super::raster_authorized_by_import_project(
            &canonical_cim,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
        assert!(!super::raster_authorized_by_import_project(
            &canonical_orphan,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
        assert!(!super::raster_authorized_by_import_project(
            &canonical_raw,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));

        // Linear scan across thousands of preceding XML comments before `<datasource>`.
        let mut xml = String::with_capacity(64 * 1024);
        for _ in 0..5_000 {
            xml.push_str("<!-- x -->");
        }
        xml.push_str("<datasource>rasters/cim.tif</datasource>");
        assert_eq!(
            super::extract_qgis_datasource_values(&xml),
            vec!["rasters/cim.tif".to_string()]
        );
    }

    #[test]
    fn aprx_unicode_paths_group_traversal_non_raster_exclusion_and_over_256_entries() {
        let dir = crate::test_support::ScratchDir::new("aprx-unicode-and-groups");
        let sub = dir.path().join("rasters");
        std::fs::create_dir_all(&sub).unwrap();
        let grouped_tif = sub.join("grouped.tif");
        let feature_nested_tif = sub.join("feature_nested.tif");
        std::fs::write(&grouped_tif, b"II*\0").unwrap();
        std::fs::write(&feature_nested_tif, b"II*\0").unwrap();
        let canonical_grouped = std::fs::canonicalize(&grouped_tif).unwrap();
        let canonical_feature_nested = std::fs::canonicalize(&feature_nested_tif).unwrap();

        // Must NOT panic when a multi-byte UTF-8 character straddles byte 8.
        assert_eq!(
            super::normalize_cim_path(&serde_json::json!("Layers/é.json")),
            Some("layers/é.json".to_string())
        );

        let aprx_path = dir.path().join("unicode_many.aprx");
        {
            use std::io::Write;
            let file = std::fs::File::create(&aprx_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();

            // Place >256 auxiliary members before the map so the archive tests
            // inspection beyond the old 256-entry cap.
            for idx in 0..270 {
                zip.start_file(format!("Aux/item_{idx}.txt"), opts).unwrap();
                zip.write_all(b"noop").unwrap();
            }

            zip.start_file("GISProject.json", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "projectItems": [
                        { "itemType": "Map", "catalogPath": "CIMPATH=Maps/äpfel.mapx" }
                    ]
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            // Differently cased Unicode ZIP member name (`Äpfel` vs `äpfel`),
            // referencing a CIMGroupLayer + a CIMFeatureLayer with nested dataConnection.
            zip.start_file("Maps/Äpfel.mapx", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMMap",
                    "mapType": "Map",
                    "layers": ["Layers/Group.lyrx", "Layers/é.json"]
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            zip.start_file("Layers/Group.lyrx", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMGroupLayer",
                    "layerDefinitions": [
                        {
                            "type": "CIMRasterLayer",
                            "dataConnection": {
                                "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                                "dataset": "grouped.tif"
                            }
                        }
                    ]
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            // Non-raster layer carrying a nested dataConnection must NOT authorize a GeoTIFF.
            zip.start_file("Layers/é.json", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMFeatureLayer",
                    "dataConnection": {
                        "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                        "dataset": "feature_nested.tif"
                    }
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            zip.finish().unwrap();
        }
        let canonical_aprx = std::fs::canonicalize(&aprx_path).unwrap();
        assert!(super::raster_authorized_by_import_project(
            &canonical_grouped,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
        assert!(!super::raster_authorized_by_import_project(
            &canonical_feature_nested,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
    }

    #[test]
    fn aprx_nested_group_depth_boundary_matches_64_group_limit_and_breaks_cycles() {
        use std::io::Write;
        let dir = crate::test_support::ScratchDir::new("aprx-nested-group-depth");
        let sub = dir.path().join("rasters");
        std::fs::create_dir_all(&sub).unwrap();
        let at_limit_tif = sub.join("at_64.tif");
        let over_limit_tif = sub.join("at_65.tif");
        let shared_shallow_tif = sub.join("shared_shallow.tif");
        std::fs::write(&at_limit_tif, b"II*\0").unwrap();
        std::fs::write(&over_limit_tif, b"II*\0").unwrap();
        std::fs::write(&shared_shallow_tif, b"II*\0").unwrap();
        let canonical_at_limit = std::fs::canonicalize(&at_limit_tif).unwrap();
        let canonical_over_limit = std::fs::canonicalize(&over_limit_tif).unwrap();
        let canonical_shared_shallow = std::fs::canonicalize(&shared_shallow_tif).unwrap();

        let aprx_path = dir.path().join("nested_groups.aprx");
        {
            let file = std::fs::File::create(&aprx_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default();

            zip.start_file("GISProject.json", opts).unwrap();
            zip.write_all(
                br#"{"projectItems":[{"itemType":"Map","catalogPath":"Maps/Main.mapx"}]}"#,
            )
            .unwrap();

            zip.start_file("Maps/Main.mapx", opts).unwrap();
            zip.write_all(
                br#"{
                    "type": "CIMMap",
                    "mapType": "Map",
                    "layers": [
                        "CIMPATH=Layers/group_0.json",
                        "CIMPATH=Layers/shared_group.json",
                        "CIMPATH=Layers/cycle_a.json"
                    ]
                }"#,
            )
            .unwrap();

            // Chain of 65 nested CIMGroupLayer files referencing each other via
            // `layers` (not inline `layerDefinitions`) so every group enters
            // `collect_arcgis_layer_node` with `group_depth` incrementing once.
            // Group 63 (the 64th ancestor, depth 63 -> children at depth 64)
            // contains `at_64.tif` (allowed), links to `shared_group.json`
            // (first visited at depth 64 and skipped, then revisited at depth 0
            // from the map root -> allowed!), and links to group 64 (the 65th
            // group, depth 64 >= MAX_ARCGIS_GROUP_DEPTH, skipped) which holds
            // `at_65.tif` (denied).
            for i in 0..65usize {
                let mut children = Vec::new();
                if i < 64 {
                    children.push(format!("CIMPATH=Layers/group_{}.json", i + 1));
                }
                if i == 63 {
                    children.push("CIMPATH=Layers/leaf_64.json".to_string());
                    children.push("CIMPATH=Layers/shared_group.json".to_string());
                }
                if i == 64 {
                    children.push("CIMPATH=Layers/leaf_65.json".to_string());
                }
                zip.start_file(format!("Layers/group_{i}.json"), opts)
                    .unwrap();
                zip.write_all(
                    serde_json::json!({
                        "type": "CIMGroupLayer",
                        "layers": children
                    })
                    .to_string()
                    .as_bytes(),
                )
                .unwrap();
            }

            zip.start_file("Layers/shared_group.json", opts).unwrap();
            zip.write_all(
                br#"{"type":"CIMGroupLayer","layers":["CIMPATH=Layers/leaf_shared.json"]}"#,
            )
            .unwrap();

            zip.start_file("Layers/leaf_shared.json", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMRasterLayer",
                    "dataConnection": {
                        "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                        "dataset": "shared_shallow.tif"
                    }
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            zip.start_file("Layers/leaf_64.json", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMRasterLayer",
                    "dataConnection": {
                        "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                        "dataset": "at_64.tif"
                    }
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            zip.start_file("Layers/leaf_65.json", opts).unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMRasterLayer",
                    "dataConnection": {
                        "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                        "dataset": "at_65.tif"
                    }
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

            // Cycle between two groups must terminate without infinite recursion.
            zip.start_file("Layers/cycle_a.json", opts).unwrap();
            zip.write_all(br#"{"type":"CIMGroupLayer","layers":["CIMPATH=Layers/cycle_b.json"]}"#)
                .unwrap();
            zip.start_file("Layers/cycle_b.json", opts).unwrap();
            zip.write_all(br#"{"type":"CIMGroupLayer","layers":["CIMPATH=Layers/cycle_a.json"]}"#)
                .unwrap();

            zip.finish().unwrap();
        }

        let canonical_aprx = std::fs::canonicalize(&aprx_path).unwrap();
        assert!(super::raster_authorized_by_import_project(
            &canonical_at_limit,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
        assert!(super::raster_authorized_by_import_project(
            &canonical_shared_shallow,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
        assert!(!super::raster_authorized_by_import_project(
            &canonical_over_limit,
            &aprx_path.to_string_lossy(),
            |p| p == canonical_aprx
        ));
    }

    #[cfg(unix)]
    #[test]
    fn transient_qgs_read_failure_is_not_cached_as_empty_candidates() {
        use std::os::unix::fs::PermissionsExt;
        let dir = crate::test_support::ScratchDir::new("qgs-transient-read-cache");
        let sub = dir.path().join("nested");
        std::fs::create_dir_all(&sub).unwrap();
        let raster_path = sub.join("dem.tif");
        std::fs::write(&raster_path, b"II*\0").unwrap();
        let canonical_raster = std::fs::canonicalize(&raster_path).unwrap();

        let qgs_path = dir.path().join("project.qgs");
        std::fs::write(
            &qgs_path,
            "<qgis><projectlayers><maplayer><datasource>./nested/dem.tif</datasource></maplayer></projectlayers></qgis>",
        )
        .unwrap();
        let canonical_qgs = std::fs::canonicalize(&qgs_path).unwrap();

        // Remove read permissions so metadata succeeds while `read_file_bounded`
        // fails; `chmod` back restores readability without changing mtime/len.
        std::fs::set_permissions(&qgs_path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let failed = super::raster_authorized_by_import_project_checked(
            &canonical_raster,
            &qgs_path.to_string_lossy(),
            |p| p == canonical_qgs,
        );
        std::fs::set_permissions(&qgs_path, std::fs::Permissions::from_mode(0o644)).unwrap();

        assert!(
            failed.is_err(),
            "unreadable .qgs should propagate read error"
        );
        let recovered = super::raster_authorized_by_import_project_checked(
            &canonical_raster,
            &qgs_path.to_string_lossy(),
            |p| p == canonical_qgs,
        );
        assert_eq!(recovered, Ok(true));
    }

    #[test]
    fn read_local_file_bounded_validates_bare_json_shape_and_blocks_runtime_dirs() {
        let root = crate::test_support::ScratchDir::new("local-json-guard");

        // Legitimate GeoJSON and TopoJSON `.json` files (including UTF-8 BOM)
        // and `.geojson` files remain readable.
        for (name, body) in [
            (
                "fc.json",
                r#"{"type":"FeatureCollection","features":[]}"#.as_bytes(),
            ),
            (
                "feature.json",
                "\u{feff}{\"type\":\"Feature\",\"geometry\":null,\"properties\":{}}".as_bytes(),
            ),
            (
                "topo.json",
                r#"{"type":"Topology","objects":{},"arcs":[]}"#.as_bytes(),
            ),
            (
                "point.JSON",
                r#"{"type":"Point","coordinates":[0,0]}"#.as_bytes(),
            ),
            (
                "geom_coll.json",
                r#"{"type":"GeometryCollection","geometries":[]}"#.as_bytes(),
            ),
            (
                "layer.geojson",
                r#"{"type":"FeatureCollection","features":[]}"#.as_bytes(),
            ),
        ] {
            let file = root.path().join(name);
            fs::write(&file, body).unwrap();
            let got = read_local_file_bounded(&file.to_string_lossy(), 1024 * 1024)
                .unwrap_or_else(|err| panic!("expected {name} to be readable: {err}"));
            assert_eq!(got, body);
        }

        // Arbitrary non-GeoJSON `.json` payloads are rejected.
        for (name, body) in [
            ("secret.json", r#"{"accessToken":"tok-123"}"#),
            ("service.json", r#"{"type":"service_account","key":"abc"}"#),
            ("array.json", r#"["FeatureCollection"]"#),
            ("number_type.json", r#"{"type":123}"#),
            ("invalid.json", r#"not valid json"#),
            ("project.geolibre.json", r#"{"version":1,"layers":[]}"#),
        ] {
            let file = root.path().join(name);
            fs::write(&file, body).unwrap();
            let err = read_local_file_bounded(&file.to_string_lossy(), 1024 * 1024)
                .expect_err(&format!("expected {name} to be rejected"));
            assert!(
                err.contains("GeoJSON or TopoJSON"),
                "unexpected error for {name}: {err}"
            );
        }

        // Files inside sensitive AWS SSO cache or GeoLibre runtime directories
        // are rejected even if their contents look like GeoJSON.
        let fake_home = root.path().join("home");
        let aws_cache = fake_home.join(".aws").join("sso").join("cache");
        let geolibre_runtime = fake_home.join(".geolibre").join("runtime");
        fs::create_dir_all(&aws_cache).unwrap();
        fs::create_dir_all(&geolibre_runtime).unwrap();

        let fc = r#"{"type":"FeatureCollection","features":[]}"#;
        let aws_file = aws_cache.join("abc123.json");
        let relay_file = geolibre_runtime.join("live-relay.json");
        fs::write(&aws_file, fc).unwrap();
        fs::write(&relay_file, fc).unwrap();

        for sensitive in [&aws_file, &relay_file] {
            let err = super::read_local_file_bounded_with_home(
                &sensitive.to_string_lossy(),
                1024 * 1024,
                Some(&fake_home),
            )
            .expect_err(&format!(
                "expected sensitive runtime path {} to be rejected",
                sensitive.display()
            ));
            assert!(
                err.contains("restricted runtime directory"),
                "unexpected error for {}: {err}",
                sensitive.display()
            );
        }

        // Also verify symlinked runtime directories under the user's home dir
        // are caught via canonical prefix comparison.
        #[cfg(unix)]
        {
            let real_cache = root.path().join("redirected-cache");
            fs::create_dir_all(&real_cache).unwrap();
            let sym_home = root.path().join("sym-home");
            fs::create_dir_all(sym_home.join(".aws").join("sso")).unwrap();
            std::os::unix::fs::symlink(
                &real_cache,
                sym_home.join(".aws").join("sso").join("cache"),
            )
            .unwrap();
            let target_file = real_cache.join("token.json");
            fs::write(&target_file, fc).unwrap();
            let err = super::read_local_file_bounded_with_home(
                &target_file.to_string_lossy(),
                1024 * 1024,
                Some(&sym_home),
            )
            .expect_err("file in symlinked ~/.aws/sso/cache target must be rejected");
            assert!(err.contains("restricted runtime directory"), "{err}");
        }
    }

    #[test]
    fn allow_raster_asset_fallback_rejects_forbidden_or_revoked_rasters() {
        let root = crate::test_support::ScratchDir::new("raster-forbidden-revoked");
        let project_dir = root.path().join("project");
        fs::create_dir_all(&project_dir).unwrap();

        let raster = project_dir.join("dem.tif");
        fs::write(&raster, b"II*\0").unwrap();
        let canonical_raster = fs::canonicalize(&raster).unwrap();

        let qgs = project_dir.join("map.qgs");
        fs::write(
            &qgs,
            "<qgis><maplayer><datasource>dem.tif</datasource></maplayer></qgis>",
        )
        .unwrap();
        let canonical_qgs = fs::canonicalize(&qgs).unwrap();
        let qgs_str = qgs.to_string_lossy().into_owned();

        // Allowed project + non-forbidden, non-revoked raster -> authorized.
        assert_eq!(
            super::raster_authorized_for_asset_protocol(
                &canonical_raster,
                Some(&qgs_str),
                |p| p == canonical_qgs,
                |_| false,
                |_| false,
            ),
            Ok(true)
        );

        // Forbidden raster must be denied even when the import project is allowed
        // and explicitly references it.
        assert_eq!(
            super::raster_authorized_for_asset_protocol(
                &canonical_raster,
                Some(&qgs_str),
                |p| p == canonical_qgs,
                |p| p == canonical_raster,
                |_| false,
            ),
            Ok(false)
        );

        // Actively revoked raster must also be denied even when the import
        // project is allowed and explicitly references it.
        assert_eq!(
            super::raster_authorized_for_asset_protocol(
                &canonical_raster,
                Some(&qgs_str),
                |p| p == canonical_qgs,
                |_| false,
                |p| p == canonical_raster,
            ),
            Ok(false)
        );

        // Actively revoked project must not authorize a raster either.
        assert_eq!(
            super::raster_authorized_for_asset_protocol(
                &canonical_raster,
                Some(&qgs_str),
                |p| p == canonical_qgs,
                |_| false,
                |p| p == canonical_qgs,
            ),
            Ok(false)
        );

        // Directly allowed raster that is actively revoked or forbidden must
        // still be denied (guards against live scope lagging persisted revocations).
        assert_eq!(
            super::raster_authorized_for_asset_protocol(
                &canonical_raster,
                None,
                |p| p == canonical_raster,
                |_| false,
                |p| p == canonical_raster,
            ),
            Ok(false)
        );
        assert_eq!(
            super::raster_authorized_for_asset_protocol(
                &canonical_raster,
                None,
                |p| p == canonical_raster,
                |p| p == canonical_raster,
                |_| false,
            ),
            Ok(false)
        );
    }
}
