//! Thread-local DuckDB vector-tile query cache, metadata lookup, and streaming
//! spatial MVT v2 tile queries with active interrupt cancellation.

use super::connection::open_native_duckdb;
use super::crs::read_geoparquet_metadata_json;
use super::export::prepare_vector_query;
use super::json::duckdb_value_to_json;
use super::native_options_with_bbox;
use super::schema::{is_parquet_extension, quote_identifier, quote_sql_string};
use crate::local_vector_tiles::{
    MvtLayerEncoder, MvtTagWriter, TileCancelContext, TileQueryError, MVT_EXTENT,
};
use duckdb::{types::ValueRef, Connection};
use std::path::Path;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct FileStamp {
    pub(super) len: u64,
    pub(super) modified_ns: u128,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct TileQueryCacheKey {
    pub(super) path: String,
    pub(super) layer: Option<String>,
    pub(super) override_source_crs: Option<String>,
    pub(super) stamps: Vec<(String, FileStamp)>,
}

#[derive(Clone, Debug)]
pub(super) struct GeoParquetCoveringPaths {
    pub(super) xmin: Vec<String>,
    pub(super) ymin: Vec<String>,
    pub(super) xmax: Vec<String>,
    pub(super) ymax: Vec<String>,
}

#[derive(Clone, Debug)]
pub(super) struct CachedTileQuery {
    pub(super) sql: String,
    pub(super) geometry_wgs84_sql: String,
    pub(super) property_columns: Vec<String>,
    pub(super) resolved_layer_name: String,
    pub(super) parquet_covering: Option<GeoParquetCoveringPaths>,
    pub(super) source_is_wgs84: bool,
}

thread_local! {
    static THREAD_TILE_DUCKDB_CONN: std::cell::RefCell<Option<Connection>> = const { std::cell::RefCell::new(None) };
}
pub(super) static TILE_QUERY_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<TileQueryCacheKey, CachedTileQuery>>,
> = std::sync::OnceLock::new();

pub(super) fn with_thread_tile_duckdb<T, E, F>(f: F) -> Result<T, E>
where
    E: From<String>,
    F: FnOnce(&Connection) -> Result<T, E>,
{
    THREAD_TILE_DUCKDB_CONN.with(|cell| {
        let mut guard = cell.borrow_mut();
        if guard.is_none() {
            *guard = Some(open_native_duckdb().map_err(E::from)?);
        }
        let conn = guard.as_ref().expect("initialized above");
        f(conn)
    })
}

pub(super) fn is_duckdb_interrupted_error(error: &duckdb::Error) -> bool {
    let lower = error.to_string().to_ascii_lowercase();
    lower.contains("interrupt error:") || lower.contains("interrupted!")
}

pub(super) fn collect_source_file_stamps(path: &str) -> Vec<(String, FileStamp)> {
    let mut stamps = Vec::new();
    let base = Path::new(path);
    let mut candidates = vec![base.to_path_buf()];
    if base
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("shp"))
    {
        for ext in ["dbf", "shx", "prj", "cpg", "DBF", "SHX", "PRJ"] {
            candidates.push(base.with_extension(ext));
        }
    }
    for candidate in candidates {
        if let Ok(meta) = std::fs::metadata(&candidate) {
            let modified_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            stamps.push((
                candidate.to_string_lossy().into_owned(),
                FileStamp {
                    len: meta.len(),
                    modified_ns,
                },
            ));
        }
    }
    stamps
}

pub(super) fn extract_declared_geoparquet_covering(
    conn: &Connection,
    path: &str,
    geometry_column: &str,
) -> Option<GeoParquetCoveringPaths> {
    let raw_json = read_geoparquet_metadata_json(conn, path)?;
    let parsed: serde_json::Value = serde_json::from_str(&raw_json).ok()?;
    let columns = parsed.get("columns")?.as_object()?;
    let col_meta = columns.get(geometry_column).or_else(|| {
        columns
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(geometry_column))
            .map(|(_, v)| v)
    })?;
    let bbox = col_meta.get("covering")?.get("bbox")?;
    let parse_path = |key: &str| -> Option<Vec<String>> {
        let arr = bbox.get(key)?.as_array()?;
        if arr.is_empty() {
            return None;
        }
        arr.iter().map(|v| v.as_str().map(str::to_string)).collect()
    };
    Some(GeoParquetCoveringPaths {
        xmin: parse_path("xmin")?,
        ymin: parse_path("ymin")?,
        xmax: parse_path("xmax")?,
        ymax: parse_path("ymax")?,
    })
}

pub(super) fn quote_struct_path(path: &[String]) -> String {
    path.iter()
        .map(|part| quote_identifier(part))
        .collect::<Vec<_>>()
        .join(".")
}

pub(super) fn resolve_duckdb_selected_layer_name(
    conn: &Connection,
    path: &str,
    extension: &str,
    requested_layer: &Option<String>,
) -> String {
    if let Some(explicit) = requested_layer.as_deref().filter(|s| !s.trim().is_empty()) {
        return explicit.to_string();
    }
    if !is_parquet_extension(extension) {
        let sql = format!(
            "SELECT layers[1].name FROM ST_Read_Meta({}) LIMIT 1",
            quote_sql_string(path)
        );
        if let Ok(name) = conn.query_row(&sql, [], |row| row.get::<_, String>(0)) {
            if !name.trim().is_empty() {
                return name;
            }
        }
    }
    Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| "layer".to_string())
}

pub(super) fn get_or_prepare_tile_query(
    conn: &Connection,
    path: &str,
    layer: &Option<String>,
    override_source_crs: &Option<String>,
) -> Result<CachedTileQuery, String> {
    let key = TileQueryCacheKey {
        path: path.to_string(),
        layer: layer.clone(),
        override_source_crs: override_source_crs.clone(),
        stamps: collect_source_file_stamps(path),
    };
    let cache_lock =
        TILE_QUERY_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    {
        let cache = cache_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(hit) = cache.get(&key) {
            return Ok(hit.clone());
        }
    }

    let options = native_options_with_bbox(
        path.to_string(),
        layer.clone(),
        override_source_crs.clone(),
        None,
    )?;
    let prepared = prepare_vector_query(conn, &options)?;
    let source_is_wgs84 = prepared.source_is_wgs84;
    let parquet_covering = if is_parquet_extension(&options.extension) && source_is_wgs84 {
        extract_declared_geoparquet_covering(conn, &options.path, &prepared.geometry_column)
    } else {
        None
    };
    let resolved_layer_name =
        resolve_duckdb_selected_layer_name(conn, &options.path, &options.extension, layer);

    let entry = CachedTileQuery {
        sql: prepared.sql,
        geometry_wgs84_sql: prepared.geometry_wgs84_sql,
        property_columns: prepared.property_columns,
        resolved_layer_name,
        parquet_covering,
        source_is_wgs84,
    };

    {
        let mut cache = cache_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if cache.len() >= 64 {
            cache.clear();
        }
        cache.insert(key, entry.clone());
    }
    Ok(entry)
}

/// Build the spatial tile SQL query for DuckDB Spatial without a full-table
/// `ORDER BY` before `LIMIT` so low-zoom queries short-circuit immediately
/// once `max_features` intersecting rows have been produced.
pub(super) fn build_duckdb_tile_query_sql(
    prepared: &CachedTileQuery,
    bbox: [f64; 4],
    max_features: usize,
) -> String {
    let geom_alias = quote_identifier("__geolibre_tile_geom");
    let wkb_col = quote_identifier("__geolibre_tile_wkb");
    let prop_idents: Vec<String> = prepared
        .property_columns
        .iter()
        .map(|column| quote_identifier(column))
        .collect();
    let mut inner_cols = prop_idents.clone();
    inner_cols.push(format!("{} AS {geom_alias}", prepared.geometry_wgs84_sql));

    let [west, south, east, north] = bbox;
    let covering_where = if let Some(ref cov) = prepared.parquet_covering {
        if prepared.source_is_wgs84 {
            let xmin = quote_struct_path(&cov.xmin);
            let ymin = quote_struct_path(&cov.ymin);
            let xmax = quote_struct_path(&cov.xmax);
            let ymax = quote_struct_path(&cov.ymax);
            format!(
                " WHERE {xmax} >= {west} AND {xmin} <= {east} \
                 AND {ymax} >= {south} AND {ymin} <= {north}"
            )
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let mut outer_cols = prop_idents;
    outer_cols.push(format!("ST_AsWKB({geom_alias}) AS {wkb_col}"));

    // Compute `geometry_wgs84_sql` once per candidate row in the inner
    // projection after GeoParquet covering-bbox row-group pruning so
    // `ST_Transform` never evaluates multiple times per row, and omit
    // `ORDER BY` before `LIMIT` so DuckDB streams and halts at the cap.
    // Trade-off: when a tile exceeds `max_features`, the returned subset
    // follows scan order rather than coordinate-sorted order.
    format!(
        "SELECT {} FROM (SELECT {} FROM ({}) AS data{}) AS projected \
         WHERE ST_Intersects({geom_alias}, ST_MakeEnvelope({}, {}, {}, {})) \
         LIMIT {}",
        outer_cols.join(", "),
        inner_cols.join(", "),
        prepared.sql,
        covering_where,
        west,
        south,
        east,
        north,
        max_features.max(1)
    )
}

fn write_duckdb_row_tags(row: &duckdb::Row<'_>, key_ids: &[u32], writer: &mut MvtTagWriter<'_>) {
    for (idx, &key_idx) in key_ids.iter().enumerate() {
        if let Ok(val) = row.get_ref(idx) {
            match val {
                ValueRef::Null => {}
                ValueRef::Boolean(b) => writer.push_bool(key_idx, b),
                ValueRef::TinyInt(i) => writer.push_int(key_idx, i64::from(i)),
                ValueRef::SmallInt(i) => writer.push_int(key_idx, i64::from(i)),
                ValueRef::Int(i) => writer.push_int(key_idx, i64::from(i)),
                ValueRef::BigInt(i) => writer.push_int(key_idx, i),
                ValueRef::Float(f) if f.is_finite() => writer.push_double(key_idx, f64::from(f)),
                ValueRef::Double(f) if f.is_finite() => writer.push_double(key_idx, f),
                ValueRef::Float(_) | ValueRef::Double(_) => {}
                ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
                    Ok(text) => writer.push_str(key_idx, text),
                    Err(_) => {
                        let lossy = String::from_utf8_lossy(bytes);
                        writer.push_str(key_idx, &lossy);
                    }
                },
                other => {
                    let json_val = duckdb_value_to_json(&other.to_owned());
                    if let Some(s) = json_val.as_str() {
                        writer.push_str(key_idx, s);
                    } else if let Some(n) = json_val.as_i64() {
                        writer.push_int(key_idx, n);
                    } else if let Some(f) = json_val.as_f64() {
                        writer.push_double(key_idx, f);
                    } else if let Some(b) = json_val.as_bool() {
                        writer.push_bool(key_idx, b);
                    }
                }
            }
        }
    }
}

/// Query TileJSON metadata (bounds, count, geometry type, fields) for a local
/// GeoParquet/GeoPackage/vector file directly via native DuckDB Spatial.
pub(crate) fn read_native_vector_tile_metadata(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
) -> Result<crate::local_vector_tiles::NativeVectorTileMetadata, String> {
    with_thread_tile_duckdb(|conn| {
        let prepared = get_or_prepare_tile_query(conn, &path, &layer, &override_source_crs)?;
        let meta_sql = format!(
            "SELECT count(*), \
             MIN(ST_XMin({geom})), MIN(ST_YMin({geom})), \
             MAX(ST_XMax({geom})), MAX(ST_YMax({geom})), \
             ANY_VALUE(ST_GeometryType({geom})) \
             FROM ({sql}) AS data",
            geom = prepared.geometry_wgs84_sql,
            sql = prepared.sql,
        );
        let (feature_count, bounds, geometry_type) = conn
            .query_row(&meta_sql, [], |row| {
                let count: i64 = row.get(0)?;
                let min_x: Option<f64> = row.get(1)?;
                let min_y: Option<f64> = row.get(2)?;
                let max_x: Option<f64> = row.get(3)?;
                let max_y: Option<f64> = row.get(4)?;
                let gtype: Option<String> = row.get(5)?;
                let bounds = match (min_x, min_y, max_x, max_y) {
                    (Some(w), Some(s), Some(e), Some(n))
                        if w.is_finite() && s.is_finite() && e.is_finite() && n.is_finite() =>
                    {
                        Some([w, s, e, n])
                    }
                    _ => None,
                };
                Ok((count.max(0) as usize, bounds, gtype))
            })
            .map_err(|error| format!("Could not read native DuckDB tile metadata: {error}"))?;

        Ok(crate::local_vector_tiles::NativeVectorTileMetadata {
            layer_name: prepared.resolved_layer_name,
            bounds,
            feature_count,
            geometry_type,
            fields: prepared.property_columns,
            minzoom: crate::local_vector_tiles::recommended_minzoom_for_feature_count(
                feature_count,
            ),
            maxzoom: 16,
            backend: "rust-native-duckdb".to_string(),
        })
    })
}

/// Stream WKB geometries and typed attributes within a tile bounding box from
/// native DuckDB Spatial directly into [`MvtLayerEncoder`] with pre-interned
/// column keys, zero intermediate feature buffering, and active DuckDB query
/// cancellation via `Connection::interrupt_handle`.
pub(crate) fn render_native_vector_tile_pbf(
    path: String,
    layer: Option<String>,
    override_source_crs: Option<String>,
    bbox: [f64; 4],
    tile: (u32, u32, u32),
    max_features: usize,
    cancel_ctx: Option<TileCancelContext<'_>>,
) -> Result<Option<Vec<u8>>, TileQueryError> {
    if cancel_ctx.is_some_and(|ctx| ctx.is_stale()) {
        return Err(TileQueryError::Cancelled);
    }
    let (z, x, y) = tile;
    with_thread_tile_duckdb(|conn| {
        let prepared = get_or_prepare_tile_query(conn, &path, &layer, &override_source_crs)
            .map_err(TileQueryError::Failed)?;
        let query_sql = build_duckdb_tile_query_sql(&prepared, bbox, max_features);

        let cancel_guard = match cancel_ctx {
            Some(ctx) => {
                let interrupt_handle = conn.interrupt_handle();
                Some(ctx.register_interrupt_with_state(move |finished| {
                    interrupt_handle.interrupt();
                    // DuckDB resets a one-shot interrupt flag when `stmt.query()`
                    // enters execution. Spawn a short bounded pulse synchronized
                    // on `finished` so a startup race still aborts the scan,
                    // while `ActiveTileQueryGuard::drop` seals `finished = true`
                    // before the thread-local connection can be reused.
                    let finished_bg = std::sync::Arc::clone(finished);
                    let handle_bg = std::sync::Arc::clone(&interrupt_handle);
                    let _ = std::thread::Builder::new()
                        .name("geolibre-duckdb-cancel-pulse".to_string())
                        .spawn(move || {
                            for _ in 0..5 {
                                std::thread::sleep(std::time::Duration::from_millis(10));
                                let guard = finished_bg
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                if *guard {
                                    break;
                                }
                                handle_bg.interrupt();
                            }
                        });
                })?)
            }
            None => None,
        };

        let is_cancelled_err = |error: &duckdb::Error| -> bool {
            let guard_cancelled = cancel_guard.as_ref().is_some_and(|g| g.is_cancelled());
            guard_cancelled || (cancel_guard.is_some() && is_duckdb_interrupted_error(error))
        };

        let mut stmt = conn.prepare(&query_sql).map_err(|error| {
            if is_cancelled_err(&error) {
                TileQueryError::Cancelled
            } else {
                TileQueryError::Failed(format!(
                    "Could not prepare native DuckDB tile query: {error}"
                ))
            }
        })?;
        // DuckDB clears any pre-execution interrupt flag when `query()` begins,
        // so check the cancellation guard right after `prepare()` too.
        if cancel_guard.as_ref().is_some_and(|g| g.is_cancelled()) {
            return Err(TileQueryError::Cancelled);
        }
        let mut rows = stmt.query([]).map_err(|error| {
            if is_cancelled_err(&error) {
                TileQueryError::Cancelled
            } else {
                TileQueryError::Failed(format!(
                    "Could not execute native DuckDB tile query: {error}"
                ))
            }
        })?;

        let mut encoder = MvtLayerEncoder::new(z, x, y, MVT_EXTENT);
        let key_ids = encoder.pre_intern_keys(&prepared.property_columns);
        let wkb_idx = prepared.property_columns.len();

        while let Some(row) = rows.next().map_err(|error| {
            if is_cancelled_err(&error) {
                TileQueryError::Cancelled
            } else {
                TileQueryError::Failed(format!(
                    "Could not iterate native DuckDB tile rows: {error}"
                ))
            }
        })? {
            if cancel_guard.as_ref().is_some_and(|g| g.is_cancelled()) {
                return Err(TileQueryError::Cancelled);
            }
            let wkb: &[u8] = match row.get_ref(wkb_idx) {
                Ok(ValueRef::Blob(bytes)) => bytes,
                _ => continue,
            };
            encoder.push_wkb_with_tag_writer(None, wkb, |writer| {
                write_duckdb_row_tags(row, &key_ids, writer);
            });
            if encoder.accepted_source_features() >= max_features {
                break;
            }
        }

        drop(rows);
        drop(stmt);
        drop(cancel_guard);
        Ok(encoder.finish(&prepared.resolved_layer_name))
    })
}
