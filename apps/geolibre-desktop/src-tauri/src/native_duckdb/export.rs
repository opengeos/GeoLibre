//! Prepared vector query execution, feature counting, bounded GeoJSON loading,
//! and FlatGeobuf / GeoJSON binary IPC exports.

use super::connection::{open_native_duckdb, sql_source_path};
use super::crs::{parse_geoparquet_metadata, read_geoparquet_metadata_json, read_source_crs};
use super::json::row_to_feature;
use super::schema::{
    bbox_filter_sql, describe_source_columns, detect_geometry_column, geometry_expr,
    geometry_wgs84_sql, is_parquet_extension, quote_identifier, quote_sql_string, source_sql,
};
use super::{NativeBinaryFormat, NativeVectorOptions, FEATURE_COUNT_COLUMN, GEOMETRY_JSON_COLUMN};
use duckdb::Connection;
use serde_json::json;
use std::path::Path;

pub(super) struct PreparedVectorQuery {
    pub(super) sql: String,
    pub(super) geometry_column: String,
    pub(super) property_columns: Vec<String>,
    pub(super) geometry_wgs84_sql: String,
    pub(super) source_is_wgs84: bool,
    pub(super) bbox_where_clause: String,
}

pub(super) fn prepare_vector_query(
    conn: &Connection,
    options: &NativeVectorOptions,
) -> Result<PreparedVectorQuery, String> {
    let sql = source_sql(options);
    let columns = describe_source_columns(conn, &sql)?;
    let is_parquet = is_parquet_extension(&options.extension);
    let geo_metadata = if is_parquet {
        read_geoparquet_metadata_json(conn, &options.path)
            .as_deref()
            .and_then(parse_geoparquet_metadata)
    } else {
        None
    };
    let detected = detect_geometry_column(
        conn,
        &sql,
        &columns,
        geo_metadata
            .as_ref()
            .and_then(|metadata| metadata.primary_column.as_deref()),
        is_parquet,
    )?;
    let property_columns: Vec<String> = columns
        .iter()
        .filter(|column| column.name != detected.column)
        .filter(|column| {
            !column
                .column_type
                .to_ascii_uppercase()
                .starts_with("GEOMETRY")
        })
        .map(|column| column.name.clone())
        .collect();
    let source_crs = match options.override_source_crs.clone() {
        Some(crs) => Some(crs),
        None => read_source_crs(conn, options, geo_metadata.as_ref(), &detected.column)?,
    };
    if options.override_source_crs.is_none() {
        if let Some(expected) = options.expected_source_crs.as_deref() {
            let actual = source_crs.as_deref().unwrap_or("").trim();
            if !actual.eq_ignore_ascii_case(expected.trim()) {
                return Err(format!(
                    "NATIVE_CRS_CHANGED: source CRS changed from \"{}\" to \"{}\" since inspection.",
                    expected.trim(),
                    actual
                ));
            }
        }
    }
    let geom_expr = geometry_expr(&detected);
    let geom_wgs84 = geometry_wgs84_sql(&geom_expr, source_crs.as_deref());
    let source_is_wgs84 = geom_wgs84 == geom_expr;
    let bbox_where_clause = match options.bbox {
        Some(bbox) => format!(" WHERE {}", bbox_filter_sql(&geom_wgs84, bbox)),
        None => String::new(),
    };
    Ok(PreparedVectorQuery {
        sql,
        geometry_column: detected.column,
        property_columns,
        geometry_wgs84_sql: geom_wgs84,
        source_is_wgs84,
        bbox_where_clause,
    })
}

pub(super) fn inspect_native_vector_file_crs_blocking(
    options: NativeVectorOptions,
) -> Result<Option<String>, String> {
    if let Some(crs) = options.override_source_crs {
        let trimmed = crs.trim();
        return Ok((!trimmed.is_empty()).then(|| trimmed.to_string()));
    }
    let conn = open_native_duckdb()?;
    let sql = source_sql(&options);
    let columns = describe_source_columns(&conn, &sql)?;
    let is_parquet = is_parquet_extension(&options.extension);
    let geo_metadata = if is_parquet {
        read_geoparquet_metadata_json(&conn, &options.path)
            .as_deref()
            .and_then(parse_geoparquet_metadata)
    } else {
        None
    };
    let detected = detect_geometry_column(
        &conn,
        &sql,
        &columns,
        geo_metadata
            .as_ref()
            .and_then(|metadata| metadata.primary_column.as_deref()),
        is_parquet,
    )?;
    read_source_crs(&conn, &options, geo_metadata.as_ref(), &detected.column)
}

pub(super) fn count_native_vector_file_features_blocking(
    options: NativeVectorOptions,
) -> Result<usize, String> {
    let conn = open_native_duckdb()?;
    let count_sql = if options.bbox.is_some() {
        let prepared = prepare_vector_query(&conn, &options)?;
        format!(
            "SELECT count(*) AS {} FROM ({}) AS data{}",
            quote_identifier(FEATURE_COUNT_COLUMN),
            prepared.sql,
            prepared.bbox_where_clause
        )
    } else {
        let sql = source_sql(&options);
        format!(
            "SELECT count(*) AS {} FROM ({sql}) AS data",
            quote_identifier(FEATURE_COUNT_COLUMN)
        )
    };
    conn.query_row(&count_sql, [], |row| row.get::<_, i64>(0))
        .map(|count| count.max(0) as usize)
        .map_err(|error| format!("Could not count vector features with native DuckDB: {error}"))
}

pub(super) fn estimate_json_value_bytes(value: &serde_json::Value) -> u64 {
    match value {
        serde_json::Value::Null | serde_json::Value::Bool(_) => 5,
        serde_json::Value::Number(_) => 12,
        serde_json::Value::String(s) => (s.len() as u64).saturating_add(2),
        serde_json::Value::Array(items) => items.iter().fold(2u64, |acc, item| {
            acc.saturating_add(estimate_json_value_bytes(item))
                .saturating_add(1)
        }),
        serde_json::Value::Object(map) => map.iter().fold(2u64, |acc, (k, v)| {
            acc.saturating_add(k.len() as u64)
                .saturating_add(4)
                .saturating_add(estimate_json_value_bytes(v))
        }),
    }
}

pub(super) fn load_native_vector_file_blocking(
    options: NativeVectorOptions,
) -> Result<serde_json::Value, String> {
    load_native_vector_file_blocking_bounded(
        options,
        crate::local_files::MAX_LOCAL_VECTOR_FILE_BYTES,
    )
}

pub(super) fn load_native_vector_file_blocking_bounded(
    options: NativeVectorOptions,
    max_bytes: u64,
) -> Result<serde_json::Value, String> {
    let conn = open_native_duckdb()?;
    let prepared = prepare_vector_query(&conn, &options)?;
    let geometry_json_sql = format!("ST_AsGeoJSON({})", prepared.geometry_wgs84_sql);
    let mut select_columns: Vec<String> = prepared
        .property_columns
        .iter()
        .map(|column| quote_identifier(column))
        .collect();
    select_columns.push(format!(
        "{geometry_json_sql} AS {}",
        quote_identifier(GEOMETRY_JSON_COLUMN)
    ));
    let load_sql = format!(
        "SELECT {} FROM ({}) AS data{}",
        select_columns.join(", "),
        prepared.sql,
        prepared.bbox_where_clause
    );

    let mut stmt = conn
        .prepare(&load_sql)
        .map_err(|error| format!("Could not prepare native DuckDB vector query: {error}"))?;
    let mut column_names = prepared.property_columns;
    column_names.push(GEOMETRY_JSON_COLUMN.to_string());
    let mut rows = stmt
        .query([])
        .map_err(|error| format!("Could not read vector rows with native DuckDB: {error}"))?;
    let mut features = Vec::new();
    let mut accumulated_bytes: u64 = 0;
    while let Some(row) = rows
        .next()
        .map_err(|error| format!("Could not read vector row with native DuckDB: {error}"))?
    {
        let feature = row_to_feature(row, &column_names)?;
        let feature_bytes = estimate_json_value_bytes(&feature);
        accumulated_bytes = accumulated_bytes.saturating_add(feature_bytes);
        if accumulated_bytes > max_bytes {
            return Err(format!(
                "Native DuckDB vector output exceeds the {max_bytes}-byte size limit"
            ));
        }
        features.push(feature);
    }
    Ok(json!({
        "type": "FeatureCollection",
        "features": features,
    }))
}

pub(super) fn read_exported_flatgeobuf_bounded(
    path: &Path,
    max_bytes: u64,
    allow_missing: bool,
    label: &str,
) -> Result<Vec<u8>, String> {
    match crate::fs_util::read_file_bounded(path, max_bytes) {
        Ok(bytes) => Ok(bytes),
        Err(crate::app_error::AppError::Io { source, .. })
            if allow_missing && source.kind() == std::io::ErrorKind::NotFound =>
        {
            Ok(Vec::new())
        }
        Err(error) => Err(format!("Could not read {label} bytes: {error}")),
    }
}

pub(super) struct TempDirGuard(pub(super) std::path::PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct DisarmableTempDir(Option<std::path::PathBuf>);

impl DisarmableTempDir {
    fn disarm(&mut self) -> std::path::PathBuf {
        self.0
            .take()
            .expect("temporary export directory already disarmed")
    }
}

impl Drop for DisarmableTempDir {
    fn drop(&mut self) {
        if let Some(dir) = self.0.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// Private temporary FlatGeobuf file exported directly by DuckDB `COPY TO`
/// without buffering the exported bytes in Rust memory.
pub(super) struct ExportedTempFlatGeobuf {
    pub(super) temp_dir: std::path::PathBuf,
    pub(super) file_path: std::path::PathBuf,
}

/// Create a private per-export temporary directory with owner-only (`0700`)
/// permissions on Unix and a cryptographically random suffix so other local
/// users cannot pre-create symlinks or read exported FlatGeobuf data.
pub(super) fn create_private_export_dir() -> Result<std::path::PathBuf, String> {
    use ring::rand::{SecureRandom, SystemRandom};

    let rng = SystemRandom::new();
    let base = std::env::temp_dir();
    for _ in 0..8 {
        let mut bytes = [0u8; 16];
        rng.fill(&mut bytes)
            .map_err(|_| "Could not generate random temporary export directory name".to_string())?;
        let mut hex = String::with_capacity(32);
        for b in bytes {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{b:02x}");
        }
        let dir = base.join(format!("geolibre-native-duckdb-{hex}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&dir) {
            Ok(()) => return Ok(dir),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "Could not create private temporary export directory: {error}"
                ));
            }
        }
    }
    Err("Could not allocate a unique temporary export directory".to_string())
}

/// Export a native DuckDB vector query directly to a private (`0700`) temporary
/// FlatGeobuf file on disk without buffering the file contents in Rust memory.
///
/// Ownership of `temp_dir` is transferred to the caller on success; any error
/// path removes `temp_dir` automatically.
pub(super) fn export_native_flatgeobuf_to_private_temp_file(
    options: NativeVectorOptions,
) -> Result<ExportedTempFlatGeobuf, String> {
    let conn = open_native_duckdb()?;
    let prepared = prepare_vector_query(&conn, &options)?;
    let mut select_columns: Vec<String> = prepared
        .property_columns
        .iter()
        .map(|column| quote_identifier(column))
        .collect();
    let geom_alias = export_geometry_alias(&prepared.property_columns);
    select_columns.push(format!(
        "{} AS {}",
        prepared.geometry_wgs84_sql,
        quote_identifier(&geom_alias)
    ));
    let select_sql = format!(
        "SELECT {} FROM ({}) AS data{}",
        select_columns.join(", "),
        prepared.sql,
        prepared.bbox_where_clause
    );

    let temp_dir = create_private_export_dir()?;
    let mut dir_guard = DisarmableTempDir(Some(temp_dir.clone()));
    let temp_path = temp_dir.join("export.fgb");
    let temp_path_str = temp_path
        .to_str()
        .ok_or_else(|| "Temporary FlatGeobuf path is not valid UTF-8".to_string())?;
    // Disable FlatGeobuf's spatial index so features with NULL geometry
    // export cleanly (GDAL rejects NULL geometries when SPATIAL_INDEX=YES),
    // and opt into [lon, lat] axis order as required by DuckDB >= 2.0.
    let copy_sql = format!(
        "SET geometry_always_xy = true; COPY ({select_sql}) TO {} WITH (FORMAT GDAL, DRIVER 'FlatGeobuf', SRS 'EPSG:4326', LAYER_CREATION_OPTIONS 'SPATIAL_INDEX=NO')",
        quote_sql_string(&sql_source_path(temp_path_str))
    );
    conn.execute_batch(&copy_sql).map_err(|error| {
        format!("Could not export FlatGeobuf stream from native DuckDB: {error}")
    })?;

    let export_len = match std::fs::metadata(&temp_path) {
        Ok(meta) => meta.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => {
            return Err(format!(
                "Could not inspect exported FlatGeobuf file: {error}"
            ));
        }
    };

    let final_path = if export_len == 0 {
        // GDAL's FlatGeobuf driver writes a 0-byte file for 0-feature exports
        // when SPATIAL_INDEX=NO. Re-export the 0-row schema without that LCO
        // so callers always receive a valid FlatGeobuf header with 0 features.
        let empty_path = temp_dir.join("empty.fgb");
        let empty_path_str = empty_path
            .to_str()
            .ok_or_else(|| "Temporary FlatGeobuf path is not valid UTF-8".to_string())?;
        let empty_copy_sql = format!(
            "SET geometry_always_xy = true; COPY (SELECT * FROM ({select_sql}) AS _empty LIMIT 0) TO {} WITH (FORMAT GDAL, DRIVER 'FlatGeobuf', SRS 'EPSG:4326')",
            quote_sql_string(&sql_source_path(empty_path_str))
        );
        conn.execute_batch(&empty_copy_sql).map_err(|error| {
            format!("Could not export empty FlatGeobuf stream from native DuckDB: {error}")
        })?;
        empty_path
    } else {
        temp_path
    };

    let final_meta = std::fs::metadata(&final_path)
        .map_err(|error| format!("Could not inspect exported FlatGeobuf file: {error}"))?;
    if !final_meta.is_file() || final_meta.len() == 0 {
        return Err("Exported FlatGeobuf file is missing or empty".to_string());
    }
    if final_meta.len() > crate::local_files::MAX_LOCAL_VECTOR_FILE_BYTES {
        return Err(format!(
            "Exported FlatGeobuf output exceeds the {}-byte size limit",
            crate::local_files::MAX_LOCAL_VECTOR_FILE_BYTES
        ));
    }

    let owned_dir = dir_guard.disarm();
    Ok(ExportedTempFlatGeobuf {
        temp_dir: owned_dir,
        file_path: final_path,
    })
}

pub(super) fn load_native_vector_file_binary_blocking(
    options: NativeVectorOptions,
    format: NativeBinaryFormat,
) -> Result<Vec<u8>, String> {
    match format {
        NativeBinaryFormat::GeoJson => {
            let fc = load_native_vector_file_blocking(options)?;
            serde_json::to_vec(&fc)
                .map_err(|error| format!("Could not serialize GeoJSON bytes: {error}"))
        }
        NativeBinaryFormat::FlatGeobuf => {
            let exported = export_native_flatgeobuf_to_private_temp_file(options)?;
            let _guard = TempDirGuard(exported.temp_dir);
            read_exported_flatgeobuf_bounded(
                &exported.file_path,
                crate::local_files::MAX_LOCAL_VECTOR_FILE_BYTES,
                false,
                "exported FlatGeobuf",
            )
        }
    }
}

pub(super) fn export_geometry_alias(property_columns: &[String]) -> String {
    if !property_columns
        .iter()
        .any(|col| col.eq_ignore_ascii_case("geom"))
    {
        return "geom".to_string();
    }
    let mut candidate = "__geolibre_export_geom".to_string();
    let mut index = 2usize;
    while property_columns
        .iter()
        .any(|col| col.eq_ignore_ascii_case(&candidate))
    {
        candidate = format!("__geolibre_export_geom_{index}");
        index += 1;
    }
    candidate
}
