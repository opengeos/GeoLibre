//! Native SQLite GeoPackage (`.gpkg`) connection pool and R-tree spatial tile reader.

#[cfg(test)]
use super::mvt::decoded_geometry_is_renderable;
use super::mvt::MvtLayerEncoder;
#[cfg(test)]
use super::wkb::DecodedGeometry;
use super::wkb::{bboxes_intersect, decode_wkb_geometry, geometry_bbox, gpkg_header_envelope};
#[cfg(test)]
use super::NativeTileFeature;
use super::{
    recommended_minzoom_for_feature_count, NativeTileValue, NativeVectorTileMetadata, MVT_EXTENT,
};
use crate::local_media_protocol::{
    open_hardened_readonly_sqlite, open_verified_sqlite_identity, FileIdentity, LocalHandlePool,
    DEFAULT_POOL_IDLE_TTL,
};
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

// ---------------------------------------------------------------------------
// Native SQLite GeoPackage (.gpkg) R-tree tile reader (always available)
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) const MAX_POOLED_GPKG: usize = 16;
/// Maximum idle read-only SQLite connections retained per pooled GeoPackage so
/// concurrent tile requests for the same file execute queries and single-pass
/// MVT encoding in parallel without serializing behind one mutex.
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) const MAX_CONNS_PER_GPKG: usize = 4;

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn quote_sqlite_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[derive(Clone)]
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) struct GpkgLayerInfo {
    pub(super) table_name: String,
    pub(super) geom_column: String,
    pub(super) geometry_type: Option<String>,
    pub(super) bounds: Option<[f64; 4]>,
    pub(super) srs_id: i64,
}

#[derive(Clone)]
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) struct CachedGpkgLayer {
    info: GpkgLayerInfo,
    prop_cols: Vec<String>,
    rtree_table: Option<String>,
    tile_query_sql: String,
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) struct PooledGpkg {
    path: PathBuf,
    /// Kept open for the lifetime of the pooled entry so closing the
    /// verification descriptor on Linux cannot release POSIX record locks held
    /// by another SQLite reader on the same inode.
    _verified_file: std::fs::File,
    /// Bounded idle checkout pool of hardened read-only SQLite connections so
    /// concurrent tile renders on the same `.gpkg` run in parallel while still
    /// reusing warm connections and prepared statement caches.
    idle_connections: Mutex<Vec<Connection>>,
    /// Cached per-layer metadata, schema, R-tree index name, and tile SQL
    /// keyed by requested layer name (`None` = default first feature layer).
    layers: Mutex<HashMap<Option<String>, CachedGpkgLayer>>,
    /// Cached row counts per resolved table name.
    feature_counts: Mutex<HashMap<String, usize>>,
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) struct GpkgConnLease<'a> {
    owner: &'a PooledGpkg,
    connection: Option<Connection>,
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
impl GpkgConnLease<'_> {
    fn conn(&self) -> &Connection {
        self.connection.as_ref().expect("lease holds connection")
    }
}

impl Drop for GpkgConnLease<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.connection.take() {
            let mut idle = self
                .owner
                .idle_connections
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if idle.len() < MAX_CONNS_PER_GPKG {
                idle.push(conn);
            }
        }
    }
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
impl PooledGpkg {
    fn new(path: PathBuf, verified_file: std::fs::File, connection: Connection) -> Self {
        Self {
            path,
            _verified_file: verified_file,
            idle_connections: Mutex::new(vec![connection]),
            layers: Mutex::new(HashMap::new()),
            feature_counts: Mutex::new(HashMap::new()),
        }
    }

    fn checkout_connection(&self) -> Result<GpkgConnLease<'_>, String> {
        let existing = {
            let mut idle = self
                .idle_connections
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            idle.pop()
        };
        let connection = match existing {
            Some(conn) => conn,
            None => open_gpkg_readonly(&self.path)?,
        };
        Ok(GpkgConnLease {
            owner: self,
            connection: Some(connection),
        })
    }

    fn resolve_cached_layer(
        &self,
        conn: &Connection,
        requested: Option<&str>,
    ) -> Result<CachedGpkgLayer, String> {
        let key = requested.map(str::to_string);
        {
            let guard = self
                .layers
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.get(&key) {
                return Ok(cached.clone());
            }
        }

        let info = resolve_gpkg_layer(conn, requested)?;
        let (prop_cols, pk_col) = list_gpkg_schema(conn, &info.table_name, &info.geom_column)?;
        let rtree_table = gpkg_rtree_table(conn, &info.table_name, &info.geom_column);
        let tile_query_sql =
            build_gpkg_tile_sql(&info, &prop_cols, pk_col.as_deref(), rtree_table.as_deref());
        let cached = CachedGpkgLayer {
            info,
            prop_cols,
            rtree_table,
            tile_query_sql,
        };

        {
            let mut guard = self
                .layers
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.insert(key, cached.clone());
        }
        Ok(cached)
    }

    fn cached_feature_count(&self, conn: &Connection, table_name: &str) -> Result<usize, String> {
        {
            let guard = self
                .feature_counts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(&count) = guard.get(table_name) {
                return Ok(count);
            }
        }
        let count_sql = format!("SELECT COUNT(*) FROM {}", quote_sqlite_ident(table_name));
        let feature_count = conn
            .query_row(&count_sql, [], |row| row.get::<_, i64>(0))
            .map_err(|error| format!("Could not count GeoPackage features: {error}"))?
            .max(0) as usize;
        {
            let mut guard = self
                .feature_counts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.insert(table_name.to_string(), feature_count);
        }
        Ok(feature_count)
    }
}

/// Bounded LRU + idle-TTL pool of read-only GeoPackage SQLite connections and
/// per-layer metadata, invalidated automatically when [`FileIdentity`] changes.
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(crate) struct GpkgConnectionPool {
    pool: LocalHandlePool<PooledGpkg>,
}

impl Default for GpkgConnectionPool {
    fn default() -> Self {
        Self::with_capacity(MAX_POOLED_GPKG)
    }
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
impl GpkgConnectionPool {
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self {
            pool: LocalHandlePool::new(capacity, DEFAULT_POOL_IDLE_TTL, "geolibre-gpkg-reaper"),
        }
    }

    fn get_or_open(&self, path: &Path) -> Result<Arc<PooledGpkg>, String> {
        let identity = FileIdentity::from_sqlite_path(path, "GeoPackage")?;
        self.pool.get_or_open(path, identity, || {
            let (verified_file, verified_identity) = open_verified_sqlite_identity(path)?;
            let conn = open_gpkg_readonly(path)?;
            Ok((
                PooledGpkg::new(path.to_path_buf(), verified_file, conn),
                verified_identity,
            ))
        })
    }

    pub(crate) fn release(&self, path: &Path) -> Result<(), String> {
        self.pool.release(path, "GeoPackage pool")
    }

    pub(crate) fn read_metadata(
        &self,
        path: &Path,
        requested_layer: Option<&str>,
        override_crs: Option<&str>,
    ) -> Result<NativeVectorTileMetadata, String> {
        let pooled = self.get_or_open(path)?;
        let lease = pooled.checkout_connection()?;
        let conn = lease.conn();
        let layer = pooled.resolve_cached_layer(conn, requested_layer)?;
        validate_gpkg_sqlite_crs(&layer.info.table_name, layer.info.srs_id, override_crs)?;
        let feature_count = pooled.cached_feature_count(conn, &layer.info.table_name)?;
        Ok(NativeVectorTileMetadata {
            layer_name: layer.info.table_name,
            bounds: layer.info.bounds,
            feature_count,
            geometry_type: layer.info.geometry_type,
            fields: layer.prop_cols,
            minzoom: recommended_minzoom_for_feature_count(feature_count),
            maxzoom: 16,
            backend: "rust-gpkg-sqlite".to_string(),
        })
    }

    #[cfg(test)]
    pub(crate) fn query_tile_features(
        &self,
        path: &Path,
        requested_layer: Option<&str>,
        override_crs: Option<&str>,
        bbox: [f64; 4],
        tile_coords: Option<(u32, u32, u32)>,
        max_features: usize,
    ) -> Result<(String, Vec<NativeTileFeature>), String> {
        let pooled = self.get_or_open(path)?;
        let lease = pooled.checkout_connection()?;
        let conn = lease.conn();
        let layer = pooled.resolve_cached_layer(conn, requested_layer)?;
        validate_gpkg_sqlite_crs(&layer.info.table_name, layer.info.srs_id, override_crs)?;

        let has_rtree = layer.rtree_table.is_some();
        let mut stmt = conn
            .prepare_cached(&layer.tile_query_sql)
            .map_err(|error| format!("Could not prepare GeoPackage tile query: {error}"))?;
        let mut rows = if has_rtree {
            stmt.query(params![bbox[0], bbox[2], bbox[1], bbox[3]])
        } else {
            stmt.query([])
        }
        .map_err(|error| format!("Could not execute GeoPackage tile query: {error}"))?;

        let mut features = Vec::new();
        while let Some(row) = rows
            .next()
            .map_err(|error| format!("Could not read GeoPackage feature row: {error}"))?
        {
            let rowid: i64 = row.get(0).unwrap_or(0);
            let wkb: Vec<u8> = match row.get(1) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            let mut decoded_once: Option<DecodedGeometry> = None;
            if !has_rtree {
                let feature_bbox = if let Some(env) = gpkg_header_envelope(&wkb) {
                    Some(env)
                } else {
                    decoded_once = decode_wkb_geometry(&wkb).ok().flatten();
                    decoded_once.as_ref().and_then(geometry_bbox)
                };
                match feature_bbox {
                    Some(fb) if bboxes_intersect(fb, bbox) => {}
                    _ => continue,
                }
            }
            if let Some((z, x, y)) = tile_coords {
                let decoded = match decoded_once.take() {
                    Some(geom) => geom,
                    None => match decode_wkb_geometry(&wkb) {
                        Ok(Some(geom)) => geom,
                        Ok(None) | Err(_) => continue,
                    },
                };
                if !decoded_geometry_is_renderable(decoded, z, x, y, MVT_EXTENT) {
                    continue;
                }
            }
            let properties = extract_gpkg_row_properties(row, &layer.prop_cols);
            features.push(NativeTileFeature {
                id: u64::try_from(rowid).ok(),
                wkb,
                properties,
            });
            if features.len() >= max_features {
                break;
            }
        }

        Ok((layer.info.table_name, features))
    }

    /// Stream GeoPackage rows directly into [`MvtLayerEncoder`] in a single
    /// pass (decoding, projecting, and clipping each feature once).
    pub(crate) fn render_tile_pbf(
        &self,
        path: &Path,
        requested_layer: Option<&str>,
        override_crs: Option<&str>,
        bbox: [f64; 4],
        tile: (u32, u32, u32),
        max_features: usize,
    ) -> Result<Option<Vec<u8>>, String> {
        let (z, x, y) = tile;
        let pooled = self.get_or_open(path)?;
        let mut encoder = MvtLayerEncoder::new(z, x, y, MVT_EXTENT);
        let layer_name = {
            let lease = pooled.checkout_connection()?;
            let conn = lease.conn();
            let layer = pooled.resolve_cached_layer(conn, requested_layer)?;
            validate_gpkg_sqlite_crs(&layer.info.table_name, layer.info.srs_id, override_crs)?;

            let has_rtree = layer.rtree_table.is_some();
            let mut stmt = conn
                .prepare_cached(&layer.tile_query_sql)
                .map_err(|error| format!("Could not prepare GeoPackage tile query: {error}"))?;
            let mut rows = if has_rtree {
                stmt.query(params![bbox[0], bbox[2], bbox[1], bbox[3]])
            } else {
                stmt.query([])
            }
            .map_err(|error| format!("Could not execute GeoPackage tile query: {error}"))?;

            while let Some(row) = rows
                .next()
                .map_err(|error| format!("Could not read GeoPackage feature row: {error}"))?
            {
                let rowid: i64 = row.get(0).unwrap_or(0);
                let wkb: &[u8] = match row.get_ref(1) {
                    Ok(rusqlite::types::ValueRef::Blob(bytes)) => bytes,
                    _ => continue,
                };
                let header_env = if !has_rtree {
                    let env = gpkg_header_envelope(wkb);
                    if let Some(fb) = env {
                        if !bboxes_intersect(fb, bbox) {
                            continue;
                        }
                    }
                    env
                } else {
                    None
                };
                let decoded = match decode_wkb_geometry(wkb) {
                    Ok(Some(geom)) => geom,
                    Ok(None) | Err(_) => continue,
                };
                if !has_rtree && header_env.is_none() {
                    match geometry_bbox(&decoded) {
                        Some(fb) if bboxes_intersect(fb, bbox) => {}
                        _ => continue,
                    }
                }
                let feature_id = u64::try_from(rowid).ok();
                let prop_cols = &layer.prop_cols;
                encoder.push_decoded_with_props(feature_id, decoded, || {
                    std::borrow::Cow::Owned(extract_gpkg_row_properties(row, prop_cols))
                });
                if encoder.accepted_source_features() >= max_features {
                    break;
                }
            }
            layer.info.table_name
        };

        Ok(encoder.finish(&layer_name))
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.pool.len()
    }
}

pub(super) static GPKG_POOL: OnceLock<GpkgConnectionPool> = OnceLock::new();

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn global_gpkg_pool() -> &'static GpkgConnectionPool {
    GPKG_POOL.get_or_init(GpkgConnectionPool::default)
}

pub(crate) fn release_gpkg_path(path: &Path) -> Result<(), String> {
    if let Some(pool) = GPKG_POOL.get() {
        pool.release(path)?;
    }
    Ok(())
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) const MAX_GPKG_VALUE_BYTES: i32 = 256 * 1024 * 1024;

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn open_gpkg_readonly(path: &Path) -> Result<Connection, String> {
    open_hardened_readonly_sqlite(
        path,
        &format!("GeoPackage \"{}\"", path.display()),
        2000,
        MAX_GPKG_VALUE_BYTES,
    )
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn resolve_gpkg_layer(
    conn: &Connection,
    requested: Option<&str>,
) -> Result<GpkgLayerInfo, String> {
    let sql = if requested.is_some() {
        "SELECT c.table_name, g.column_name, g.geometry_type_name, c.min_x, c.min_y, c.max_x, c.max_y, COALESCE(g.srs_id, c.srs_id, 4326) \
         FROM gpkg_contents c \
         JOIN gpkg_geometry_columns g ON c.table_name = g.table_name \
         WHERE c.data_type = 'features' AND c.table_name = ?1 \
         LIMIT 1"
    } else {
        "SELECT c.table_name, g.column_name, g.geometry_type_name, c.min_x, c.min_y, c.max_x, c.max_y, COALESCE(g.srs_id, c.srs_id, 4326) \
         FROM gpkg_contents c \
         JOIN gpkg_geometry_columns g ON c.table_name = g.table_name \
         WHERE c.data_type = 'features' \
         ORDER BY c.table_name ASC \
         LIMIT 1"
    };

    let row_mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<GpkgLayerInfo> {
        let table_name: String = row.get(0)?;
        let geom_column: String = row.get(1)?;
        let geometry_type: Option<String> = row.get(2)?;
        let min_x: Option<f64> = row.get(3)?;
        let min_y: Option<f64> = row.get(4)?;
        let max_x: Option<f64> = row.get(5)?;
        let max_y: Option<f64> = row.get(6)?;
        let srs_id: i64 = row.get(7)?;
        let bounds = match (min_x, min_y, max_x, max_y) {
            (Some(w), Some(s), Some(e), Some(n))
                if w.is_finite() && s.is_finite() && e.is_finite() && n.is_finite() =>
            {
                Some([w, s, e, n])
            }
            _ => None,
        };
        Ok(GpkgLayerInfo {
            table_name,
            geom_column,
            geometry_type,
            bounds,
            srs_id,
        })
    };

    let result = if let Some(layer_name) = requested {
        conn.query_row(sql, params![layer_name], row_mapper)
    } else {
        conn.query_row(sql, [], row_mapper)
    };
    result.map_err(|error| format!("Could not resolve GeoPackage feature layer: {error}"))
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn list_gpkg_schema(
    conn: &Connection,
    table_name: &str,
    geom_column: &str,
) -> Result<(Vec<String>, Option<String>), String> {
    let pragma = format!("PRAGMA table_info({})", quote_sqlite_ident(table_name));
    let mut stmt = conn
        .prepare(&pragma)
        .map_err(|error| format!("Could not inspect GeoPackage table schema: {error}"))?;
    let mut rows = stmt
        .query([])
        .map_err(|error| format!("Could not read GeoPackage schema rows: {error}"))?;
    let mut cols = Vec::new();
    let mut int_pk_col: Option<String> = None;
    let mut pk_count = 0usize;
    while let Some(row) = rows
        .next()
        .map_err(|error| format!("Could not iterate GeoPackage schema: {error}"))?
    {
        let name: String = row
            .get(1)
            .map_err(|error| format!("Invalid GeoPackage column name: {error}"))?;
        let col_type: String = row.get(2).unwrap_or_default();
        let pk: i64 = row.get(5).unwrap_or(0);
        if pk > 0 {
            pk_count += 1;
            if pk == 1 && col_type.eq_ignore_ascii_case("INTEGER") {
                int_pk_col = Some(name.clone());
            } else {
                int_pk_col = None;
            }
        }
        if !name.eq_ignore_ascii_case(geom_column) {
            cols.push(name);
        }
    }
    if pk_count != 1 {
        int_pk_col = None;
    }
    Ok((cols, int_pk_col))
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn is_wgs84_crs_label(crs: &str) -> bool {
    let norm = crs.trim().to_ascii_uppercase();
    matches!(
        norm.as_str(),
        "EPSG:4326" | "OGC:CRS84" | "CRS:84" | "WGS84" | "4326"
    )
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn validate_gpkg_sqlite_crs(
    table_name: &str,
    srs_id: i64,
    override_crs: Option<&str>,
) -> Result<(), String> {
    if let Some(crs) = override_crs.map(str::trim).filter(|s| !s.is_empty()) {
        if !is_wgs84_crs_label(crs) {
            return Err(format!(
                "GeoPackage layer \"{table_name}\" requested CRS override \"{crs}\" (enable native-duckdb for on-the-fly CRS reprojection)."
            ));
        }
        return Ok(());
    }
    if srs_id != 4326 && srs_id != 0 {
        return Err(format!(
            "GeoPackage layer \"{table_name}\" uses SRID {srs_id} (enable native-duckdb for on-the-fly CRS reprojection)."
        ));
    }
    Ok(())
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn gpkg_rtree_table(
    conn: &Connection,
    table_name: &str,
    geom_column: &str,
) -> Option<String> {
    let rtree_name = format!("rtree_{table_name}_{geom_column}");
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE name = ?1 LIMIT 1",
        params![&rtree_name],
        |_| Ok(1i64),
    )
    .ok()
    .map(|_| rtree_name)
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn build_gpkg_tile_sql(
    info: &GpkgLayerInfo,
    prop_cols: &[String],
    pk_col: Option<&str>,
    rtree_table: Option<&str>,
) -> String {
    let table_q = quote_sqlite_ident(&info.table_name);
    let geom_q = quote_sqlite_ident(&info.geom_column);
    // Prefer the declared single integer primary key (e.g. `fid`) so a user
    // attribute literally named `rowid` never shadows the R-tree join key;
    // fall back to SQLite's `_rowid_` alias otherwise.
    let pk_expr = match pk_col {
        Some(col) => format!("t.{}", quote_sqlite_ident(col)),
        None => "t._rowid_".to_string(),
    };
    let mut select_list = vec![pk_expr.clone(), format!("t.{geom_q}")];
    for col in prop_cols {
        select_list.push(format!("t.{}", quote_sqlite_ident(col)));
    }

    if let Some(rtree_name) = rtree_table {
        let rtree_q = quote_sqlite_ident(rtree_name);
        // Stream R-tree bbox matches in deterministic PK order and apply
        // `max_features` AFTER tile renderability filtering so bbox-only hits
        // that miss the clipped tile cannot exhaust the cap prematurely.
        format!(
            "SELECT {} FROM {table_q} t \
             JOIN {rtree_q} r ON {pk_expr} = r.id \
             WHERE r.maxx >= ?1 AND r.minx <= ?2 AND r.maxy >= ?3 AND r.miny <= ?4 \
             AND t.{geom_q} IS NOT NULL \
             ORDER BY {pk_expr}",
            select_list.join(", ")
        )
    } else {
        // Without an R-tree, stream in deterministic PK order and apply the
        // spatial bbox filter in Rust BEFORE enforcing `max_features` so late
        // rows intersecting the tile are never silently truncated.
        format!(
            "SELECT {} FROM {table_q} t WHERE t.{geom_q} IS NOT NULL ORDER BY {pk_expr}",
            select_list.join(", ")
        )
    }
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(super) fn extract_gpkg_row_properties(
    row: &rusqlite::Row<'_>,
    prop_cols: &[String],
) -> Vec<(String, NativeTileValue)> {
    let mut properties = Vec::with_capacity(prop_cols.len());
    for (idx, col_name) in prop_cols.iter().enumerate() {
        if let Ok(val) = row.get_ref(idx + 2) {
            match val {
                rusqlite::types::ValueRef::Null => {}
                rusqlite::types::ValueRef::Integer(i) => {
                    properties.push((col_name.clone(), NativeTileValue::Int(i)));
                }
                rusqlite::types::ValueRef::Real(f) if f.is_finite() => {
                    properties.push((col_name.clone(), NativeTileValue::Double(f)));
                }
                rusqlite::types::ValueRef::Real(_) => {}
                rusqlite::types::ValueRef::Text(bytes) => {
                    let text = String::from_utf8_lossy(bytes).into_owned();
                    properties.push((col_name.clone(), NativeTileValue::String(text)));
                }
                rusqlite::types::ValueRef::Blob(_) => {}
            }
        }
    }
    properties
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
pub(crate) fn read_gpkg_metadata(
    path: &Path,
    requested_layer: Option<&str>,
    override_crs: Option<&str>,
) -> Result<NativeVectorTileMetadata, String> {
    global_gpkg_pool().read_metadata(path, requested_layer, override_crs)
}

#[cfg(test)]
pub(crate) fn query_gpkg_tile_features(
    path: &Path,
    requested_layer: Option<&str>,
    override_crs: Option<&str>,
    bbox: [f64; 4],
    tile_coords: Option<(u32, u32, u32)>,
    max_features: usize,
) -> Result<(String, Vec<NativeTileFeature>), String> {
    global_gpkg_pool().query_tile_features(
        path,
        requested_layer,
        override_crs,
        bbox,
        tile_coords,
        max_features,
    )
}
