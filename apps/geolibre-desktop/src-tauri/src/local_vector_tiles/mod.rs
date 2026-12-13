//! Native Rust local vector tile engine (`local-vector://`) for GeoLibre Desktop.
//!
//! Streams binary Mapbox Vector Tile (MVT v2 PBF) tiles and TileJSON metadata
//! directly from local GeoParquet, GeoPackage, FlatGeobuf, and Shapefile
//! datasets over a Tauri custom URI scheme with zero WebView JSON serialization
//! and no Python sidecar.
//!
//! Backends:
//! - When compiled with the `native-duckdb` feature, queries any DuckDB Spatial
//!   dataset (GeoParquet, GeoPackage, FlatGeobuf, Shapefile) using `ST_AsWKB`
//!   and spatial BBOX pushdown in [`crate::native_duckdb`].
//! - In all builds (including default builds without `native-duckdb`), reads
//!   local GeoPackage (`.gpkg`) tables directly via `rusqlite`, automatically
//!   accelerating spatial queries with GeoPackage R-tree (`rtree_*`) indexes.

mod gpkg;
mod mvt;
mod protocol;
#[cfg(test)]
mod tests;
mod uri;
mod wkb;

use serde::Serialize;

#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use gpkg::query_gpkg_tile_features;
#[allow(unused_imports)]
pub(crate) use gpkg::{read_gpkg_metadata, release_gpkg_path, GpkgConnectionPool};
#[cfg(any(feature = "native-duckdb", test))]
#[allow(unused_imports)]
pub(crate) use mvt::encode_mvt_v2_tile;
pub(crate) use protocol::handle_local_vector_protocol;
#[allow(unused_imports)]
pub(crate) use uri::{parse_local_vector_uri, tile_bounds_wgs84, LocalVectorRoute};
#[allow(unused_imports)]
pub(crate) use wkb::{decode_wkb_geometry, strip_gpkg_wkb_header, DecodedGeometry};

/// Default MVT v2 tile coordinate extent (standard 4096x4096 grid).
pub(crate) const MVT_EXTENT: i32 = 4096;
/// Tile-edge buffer in extent units to keep stroked lines and polygon edges clean.
const MVT_BUFFER: i32 = 64;
/// Maximum features encoded into a single tile to bound memory and frame latency.
pub(crate) const MAX_FEATURES_PER_TILE: usize = 50_000;
/// Recommended minimum zoom for a dataset so low-zoom overview tiles do not
/// silently truncate dense layers exceeding [`MAX_FEATURES_PER_TILE`].
pub(crate) fn recommended_minzoom_for_feature_count(feature_count: usize) -> u8 {
    if feature_count <= MAX_FEATURES_PER_TILE {
        return 0;
    }
    let ratio = (feature_count as f64) / (MAX_FEATURES_PER_TILE as f64);
    let z = (ratio.log2() / 2.0).ceil();
    (z as u32).min(10) as u8
}

/// Allowed local vector file extensions for the `local-vector://` custom protocol.
pub(crate) const LOCAL_VECTOR_EXTENSIONS: &[&str] =
    &[".parquet", ".geoparquet", ".gpkg", ".fgb", ".shp"];

/// Typed attribute value read from DuckDB or GeoPackage for MVT v2 encoding.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum NativeTileValue {
    String(String),
    Int(i64),
    Double(f64),
    #[allow(dead_code)]
    // Constructed by native_duckdb when the `native-duckdb` feature is enabled.
    Bool(bool),
}

/// One decoded vector feature ready for MVT v2 tile projection and encoding.
#[cfg(any(feature = "native-duckdb", test))]
#[derive(Clone, Debug)]
pub(crate) struct NativeTileFeature {
    pub(crate) id: Option<u64>,
    pub(crate) wkb: Vec<u8>,
    pub(crate) properties: Vec<(String, NativeTileValue)>,
}

/// TileJSON-compatible metadata returned by `local-vector://localhost/metadata`.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeVectorTileMetadata {
    pub(crate) layer_name: String,
    pub(crate) bounds: Option<[f64; 4]>,
    pub(crate) feature_count: usize,
    pub(crate) geometry_type: Option<String>,
    pub(crate) fields: Vec<String>,
    pub(crate) minzoom: u8,
    pub(crate) maxzoom: u8,
    pub(crate) backend: String,
}
