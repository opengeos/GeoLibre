//! QGIS (`.qgs`/`.qgz`) and ArcGIS Pro (`.aprx`/`.mapx`) project inspection
//! for authorizing sibling or referenced GeoTIFF rasters in the asset scope.

use super::paths::{canonical_local_path_string, is_safe_absolute_path, is_unc_resolved_path};
use super::scope::{scope_allows_lexical, scope_matches_allowed_pattern};
use crate::fs_util;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;
use tauri_plugin_fs::FsExt;

/// Maximum combined bytes inspected when verifying a GeoTIFF reference inside
/// an imported `.qgs`/`.qgz`/`.aprx`/`.mapx` project file.
pub(super) const MAX_IMPORT_PROJECT_INSPECT_BYTES: u64 = 32 * 1024 * 1024;
/// Match `DEFAULT_MAX_ZIP_ENTRIES` in `bounded-unzip.ts` so every `.aprx`/`.qgz`
/// archive accepted by the TypeScript importer is inspected in full without
/// silent truncation.
pub(super) const MAX_IMPORT_PROJECT_ZIP_ENTRIES: usize = 16_384;
/// Bounded cache size for extracted import-project datasource candidates so
/// verifying N GeoTIFFs from one large `.qgs`/`.qgz`/`.aprx` parses it once.
pub(super) const MAX_IMPORT_PROJECT_CACHE_ENTRIES: usize = 8;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct ImportProjectCacheKey {
    canonical_project: PathBuf,
    modified: Option<std::time::SystemTime>,
    len: u64,
}

pub(super) type ImportProjectCacheEntry = (ImportProjectCacheKey, Vec<String>);

pub(super) static IMPORT_PROJECT_CANDIDATE_CACHE: std::sync::LazyLock<
    std::sync::Mutex<Vec<ImportProjectCacheEntry>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(Vec::new()));

pub(super) fn is_import_project_path(path: &Path) -> bool {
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
pub(super) const MAX_DATASOURCE_RAW_BYTES: usize = 16 * 1024;
/// Maximum byte span of a single XML character/entity reference (`&#x10FFFF;` is 10 bytes).
pub(super) const MAX_XML_ENTITY_LEN: usize = 16;

/// Unescape XML character references (named and numeric `&#...;` / `&#x...;`)
/// in strictly linear time by bounding each semicolon lookup to
/// [`MAX_XML_ENTITY_LEN`] bytes.
pub(super) fn unescape_xml_text(raw: &str) -> String {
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
pub(super) fn extract_qgis_datasource_values(xml: &str) -> Vec<String> {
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

pub(super) fn parse_arcgis_workspace_path(connection_string: &str) -> Option<String> {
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

pub(super) fn extract_single_arcgis_data_connection(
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
pub(super) fn collect_arcgis_datasource_values(value: &serde_json::Value, out: &mut Vec<String>) {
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

pub(super) fn candidate_resolves_to_raster(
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
pub(super) fn parse_cim_json_object(text: &str) -> Option<serde_json::Value> {
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value = serde_json::from_str::<serde_json::Value>(stripped).ok()?;
    if value.is_object() {
        Some(value)
    } else {
        None
    }
}

pub(super) fn normalize_aprx_entry_name(name: &str) -> String {
    let replaced = name.trim().replace('\\', "/");
    let stripped = replaced
        .strip_prefix("./")
        .or_else(|| replaced.strip_prefix('/'))
        .unwrap_or(&replaced);
    // Match `arcgis-project-import.ts:normalizeEntryName` Unicode lowercasing
    // so names like `Maps/Äpfel.mapx` and `Maps/äpfel.mapx` resolve identically.
    stripped.to_lowercase()
}

pub(super) fn normalize_cim_path(value: &serde_json::Value) -> Option<String> {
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

pub(super) fn unwrap_arcgis_2d_map(value: &serde_json::Value) -> Option<&serde_json::Value> {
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

pub(super) fn unwrap_arcgis_layer(value: &serde_json::Value) -> Option<&serde_json::Value> {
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
pub(super) const MAX_ARCGIS_GROUP_DEPTH: usize = 64;

/// Mirror `arcgis-project-import.ts:importLayer`: recurse ONLY into
/// `CIMGroupLayer` children and read ONLY the direct `dataConnection` on
/// `CIMRasterLayer` leaves (ignoring connections nested under non-raster layers).
pub(super) fn collect_arcgis_layer_node(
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

pub(super) fn collect_reachable_aprx_layer_datasources(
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
pub(super) fn collect_aprx_reachable_datasources(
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

pub(super) fn extract_project_file_candidates_uncached(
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

pub(super) fn project_file_candidates_cached(
    canonical_project: &Path,
) -> Result<Vec<String>, String> {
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

pub(super) fn project_file_references_raster(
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
pub(super) fn raster_authorized_by_import_project_checked(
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
pub(super) fn raster_authorized_by_import_project(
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
pub(super) fn raster_authorized_for_asset_protocol(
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

pub(super) fn allow_raster_asset_blocking(
    app: &tauri::AppHandle,
    path: &str,
    import_project_path: Option<&str>,
) -> Result<(), String> {
    let lower = path.to_ascii_lowercase();
    if !is_safe_absolute_path(path) || !(lower.ends_with(".tif") || lower.ends_with(".tiff")) {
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
    let lexically_authorized = scope_allows_lexical(&scope, Path::new(path));
    let denied = || {
        format!("Refusing to expose \"{path}\": path is not authorized or could not be resolved")
    };
    let canonical = match fs::canonicalize(path) {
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
        import_project_path,
        |p| scope.is_allowed(p),
        |p| scope.is_forbidden(p),
        |p| crate::image_scope::is_path_revoked_in_app(app, p),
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
            && !crate::image_scope::is_path_revoked_in_app(app, &canonical)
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
