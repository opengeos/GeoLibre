//! Native DuckDB spatial reader, binary exporter, and vector-tile backend
//! (enabled under the `native-duckdb` Cargo feature).

mod connection;
mod crs;
mod export;
mod json;
mod schema;
#[cfg(test)]
mod tests;
mod tiles;

use std::path::Path;

use export::{
    count_native_vector_file_features_blocking, create_private_export_dir,
    export_native_flatgeobuf_to_private_temp_file, load_native_vector_file_binary_blocking,
    load_native_vector_file_blocking,
};
use schema::is_parquet_extension;
use tauri::Manager;
pub(crate) use tiles::{read_native_vector_tile_metadata, render_native_vector_tile_pbf};

const GEOMETRY_JSON_COLUMN: &str = "__geolibre_geometry_geojson";
const FEATURE_COUNT_COLUMN: &str = "__geolibre_feature_count";
const TARGET_CRS: &str = "EPSG:4326";
const WKB_GEOMETRY_COLUMN_NAMES: [&str; 6] = [
    "geometry",
    "geom",
    "wkb_geometry",
    "geometry_wkb",
    "geom_wkb",
    "wkb",
];
// Column names a longitude / latitude pair is recognised under when a Parquet
// file carries no geometry column at all. Mirrors `LONGITUDE_COLUMN_NAMES` /
// `LATITUDE_COLUMN_NAMES` in `duckdb-geometry.ts`.
const LONGITUDE_COLUMN_NAMES: [&str; 5] = ["lon", "longitude", "long", "lng", "x"];
const LATITUDE_COLUMN_NAMES: [&str; 3] = ["lat", "latitude", "y"];
// The column name reported for a geometry no column actually holds, so the
// lon/lat columns stay readable as properties and nothing references it in SQL.
const SYNTHESIZED_GEOMETRY_COLUMN: &str = "__geolibre_synthesized_geometry";
// OGC's geographic CRS identifiers, which name lon/lat axis order on a datum an
// EPSG code also names. PROJ resolves the EPSG spellings far more reliably, so
// they are what `ST_Transform` is handed.
const OGC_CRS_EPSG_CODES: [(&str, u64); 4] = [
    ("CRS84", 4326),
    ("84", 4326),
    ("CRS83", 4269),
    ("CRS27", 4267),
];

#[derive(Clone, Debug)]
struct NativeVectorOptions {
    path: String,
    extension: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: Option<[f64; 4]>,
}

/// Binary IPC export format supported by [`load_native_vector_file_binary`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeBinaryFormat {
    FlatGeobuf,
    GeoJson,
}

impl NativeBinaryFormat {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.map(str::trim).filter(|v| !v.is_empty()) {
            None | Some("flatgeobuf") | Some("fgb") => Ok(Self::FlatGeobuf),
            Some("geojson") | Some("json") => Ok(Self::GeoJson),
            Some(other) => Err(format!(
                "Unsupported native vector binary format \"{other}\". Expected \"flatgeobuf\" or \"geojson\"."
            )),
        }
    }
}

fn validate_bbox(bbox: Option<[f64; 4]>) -> Result<Option<[f64; 4]>, String> {
    let Some([min_x, min_y, max_x, max_y]) = bbox else {
        return Ok(None);
    };
    if ![min_x, min_y, max_x, max_y]
        .iter()
        .all(|coord| coord.is_finite())
    {
        return Err("Spatial bbox filter must contain finite coordinates.".to_string());
    }
    if min_x > max_x || min_y > max_y {
        return Err(
            "Spatial bbox filter must satisfy min_x <= max_x and min_y <= max_y.".to_string(),
        );
    }
    Ok(Some([min_x, min_y, max_x, max_y]))
}

#[derive(Debug)]
struct DetectedGeometry {
    column: String,
    is_wkb: bool,
    is_base64_wkb: bool,
    requires_base64_wkb_validation: bool,
    base64_wkb_candidates: Vec<String>,
    /// Set when there is no geometry column and points are synthesized from a
    /// longitude/latitude column pair; `column` is then
    /// [`SYNTHESIZED_GEOMETRY_COLUMN`], which no source column can be named.
    coordinate_columns: Option<CoordinateColumns>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct CoordinateColumns {
    x: String,
    y: String,
}

#[derive(Debug)]
struct DescribedColumn {
    name: String,
    column_type: String,
}

#[tauri::command]
pub async fn count_native_vector_file_features(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: Option<[f64; 4]>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let options = native_options_with_bbox(path, layer, override_source_crs, bbox)?;
        count_native_vector_file_features_blocking(options)
    })
    .await
    .map_err(|error| format!("Native DuckDB count task failed: {error}"))?
}

#[tauri::command]
pub async fn load_native_vector_file(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: Option<[f64; 4]>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let options = native_options_with_bbox(path, layer, override_source_crs, bbox)?;
        load_native_vector_file_blocking(options)
    })
    .await
    .map_err(|error| format!("Native DuckDB load task failed: {error}"))?
}

/// Descriptor returned by [`export_native_vector_file_stream`] for streaming
/// a native DuckDB export over the Range-capable `local-media://` protocol.
#[derive(Clone, Debug, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeVectorStreamDescriptor {
    pub token: String,
    pub url_path: String,
    pub byte_length: u64,
    pub content_type: String,
    pub format: String,
    pub expires_in_ms: u64,
}

/// Export a native DuckDB vector query directly to a private temporary file
/// and return a short-lived Range-capable `local-media://` export token so
/// large FlatGeobuf exports stream without monolithic IPC byte-array buffering.
#[tauri::command]
pub async fn export_native_vector_file_stream(
    app: tauri::AppHandle,
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: Option<[f64; 4]>,
    format: Option<String>,
) -> Result<NativeVectorStreamDescriptor, String> {
    let binary_format = NativeBinaryFormat::parse(format.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let options = native_options_with_bbox(path, layer, override_source_crs, bbox)?;
        let pools = app.state::<crate::local_media_protocol::LocalMediaPools>();
        match binary_format {
            NativeBinaryFormat::FlatGeobuf => {
                let exported = export_native_flatgeobuf_to_private_temp_file(options)?;
                let registered = pools.temp_exports.register_temp_export(
                    exported.temp_dir,
                    &exported.file_path,
                    "application/flatgeobuf",
                    true,
                )?;
                Ok(NativeVectorStreamDescriptor {
                    url_path: format!("/export/{}/export.fgb", registered.token),
                    token: registered.token,
                    byte_length: registered.byte_length,
                    content_type: registered.content_type.to_string(),
                    format: "flatgeobuf".to_string(),
                    expires_in_ms: registered.expires_in_ms,
                })
            }
            NativeBinaryFormat::GeoJson => {
                let fc = load_native_vector_file_blocking(options)?;
                let bytes = serde_json::to_vec(&fc)
                    .map_err(|error| format!("Could not serialize GeoJSON bytes: {error}"))?;
                if bytes.len() as u64 > crate::local_files::MAX_LOCAL_VECTOR_FILE_BYTES {
                    return Err(format!(
                        "Exported GeoJSON output exceeds the {}-byte size limit",
                        crate::local_files::MAX_LOCAL_VECTOR_FILE_BYTES
                    ));
                }
                let temp_dir = create_private_export_dir()?;
                let file_path = temp_dir.join("export.geojson");
                if let Err(error) = std::fs::write(&file_path, &bytes) {
                    let _ = std::fs::remove_dir_all(&temp_dir);
                    return Err(format!("Could not write temporary GeoJSON export: {error}"));
                }
                let registered = pools.temp_exports.register_temp_export(
                    temp_dir,
                    &file_path,
                    "application/geo+json",
                    true,
                )?;
                Ok(NativeVectorStreamDescriptor {
                    url_path: format!("/export/{}/export.geojson", registered.token),
                    token: registered.token,
                    byte_length: registered.byte_length,
                    content_type: registered.content_type.to_string(),
                    format: "geojson".to_string(),
                    expires_in_ms: registered.expires_in_ms,
                })
            }
        }
    })
    .await
    .map_err(|error| format!("Native DuckDB stream export task failed: {error}"))?
}

/// Stream a native DuckDB vector query directly as raw IPC bytes (FlatGeobuf
/// or UTF-8 GeoJSON) with optional WGS84 spatial bounding-box pushdown.
#[tauri::command]
pub async fn load_native_vector_file_binary(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: Option<[f64; 4]>,
    format: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let binary_format = NativeBinaryFormat::parse(format.as_deref())?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let options = native_options_with_bbox(path, layer, override_source_crs, bbox)?;
        load_native_vector_file_binary_blocking(options, binary_format)
    })
    .await
    .map_err(|error| format!("Native DuckDB binary load task failed: {error}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
fn native_options(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
) -> Result<NativeVectorOptions, String> {
    native_options_with_bbox(path, layer, override_source_crs, None)
}

fn native_options_with_bbox(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: Option<[f64; 4]>,
) -> Result<NativeVectorOptions, String> {
    let bbox = validate_bbox(bbox)?;
    if !crate::local_files::is_allowed_local_vector_path(&path) {
        return Err(format!(
            "Refusing to read \"{path}\": not an absolute local vector file path"
        ));
    }
    if path.to_ascii_lowercase().starts_with("/vsi") {
        return Err(format!(
            "Refusing to read \"{path}\": virtual filesystem paths are not allowed"
        ));
    }
    if has_duckdb_glob_metacharacter(&path) {
        return Err(format!(
            "Refusing to read \"{path}\": glob paths are not allowed"
        ));
    }
    let canonical = std::fs::canonicalize(&path)
        .map_err(|error| format!("Could not resolve vector file \"{path}\": {error}"))?;
    let resolved = canonical
        .to_str()
        .ok_or_else(|| format!("Refusing to read \"{path}\": resolved path is not valid UTF-8"))?;
    if crate::local_files::is_unc_resolved_path(resolved) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a network path"
        ));
    }
    if !crate::local_files::has_allowed_local_vector_extension(resolved) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a non-vector file"
        ));
    }
    if !canonical.is_file() {
        return Err(format!("Refusing to read \"{path}\": not a regular file"));
    }
    let canonical_path = crate::local_files::canonical_local_path_string(&canonical)
        .map_err(|error| format!("Refusing to read \"{path}\": {error}"))?;
    if has_duckdb_glob_metacharacter(&canonical_path) {
        return Err(format!(
            "Refusing to read \"{path}\": glob paths are not allowed"
        ));
    }
    Ok(NativeVectorOptions {
        extension: vector_extension(&canonical_path),
        path: canonical_path,
        layer: blank_to_none(layer),
        override_source_crs: blank_to_none(override_source_crs),
        bbox,
    })
}

fn blank_to_none(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn vector_extension(path: &str) -> String {
    let name = Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(path)
        .to_ascii_lowercase();
    if name.ends_with(".geoparquet") {
        "geoparquet".to_string()
    } else {
        Path::new(&name)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("")
            .to_string()
    }
}

fn has_duckdb_glob_metacharacter(path: &str) -> bool {
    // DuckDB's `read_parquet` always expands `[...]` as a glob pattern even
    // when a literal file with that exact name exists on disk, whereas GDAL's
    // `ST_Read` opens literal paths. Reject bracket globs unconditionally for
    // parquet/geoparquet so `read_parquet` can never expand to sibling files.
    path.contains('*')
        || path.contains('?')
        || (has_duckdb_bracket_glob(path)
            && (is_parquet_extension(&vector_extension(path)) || !Path::new(path).is_file()))
}

fn has_duckdb_bracket_glob(path: &str) -> bool {
    let bytes = path.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != b'[' {
            continue;
        }
        if bytes[index + 1..]
            .iter()
            .position(|candidate| *candidate == b']')
            .is_some_and(|closing_index| closing_index > 0)
        {
            return true;
        }
    }
    false
}
