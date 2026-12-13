//! Native Rust local vector tile engine (`local-vector://`) for GeoLibre Desktop.
//!
//! Streams binary Mapbox Vector Tile (MVT v2 PBF) tiles and TileJSON metadata
//! directly from local GeoParquet, GeoPackage, FlatGeobuf, and Shapefile
//! datasets over a Tauri custom URI scheme with zero WebView JSON serialization
//! and no Python sidecar.
//!
//! Backends:
//! - In all builds (including builds with `native-duckdb`), local WGS84
//!   GeoPackage (`.gpkg`) datasets use the pooled `rusqlite` R-tree fast path
//!   first, streaming rows directly into [`MvtLayerEncoder`] with pre-interned
//!   column keys.
//! - When compiled with the `native-duckdb` feature, GeoParquet, FlatGeobuf,
//!   Shapefile, and projected/non-standard GeoPackage datasets stream through
//!   DuckDB Spatial (`ST_AsWKB` + spatial BBOX pushdown) in [`crate::native_duckdb`].
//! - Both backends share a bounded LRU gzip tile cache with single-flight
//!   coalescing and generation-based query interruption.

mod cache;
mod gpkg;
mod mvt;
mod protocol;
#[cfg(test)]
mod tests;
mod uri;
mod wkb;

use serde::Serialize;

#[cfg(all(feature = "native-duckdb", test))]
pub(crate) use cache::VectorTileCancelRegistry;
#[cfg(feature = "native-duckdb")]
pub(crate) use cache::{TileCancelContext, TileQueryError};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use gpkg::query_gpkg_tile_features;
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use gpkg::read_gpkg_metadata;
#[allow(unused_imports)]
pub(crate) use gpkg::{release_gpkg_path, GpkgConnectionPool};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use mvt::encode_mvt_v2_tile;
#[cfg(feature = "native-duckdb")]
pub(crate) use mvt::{MvtLayerEncoder, MvtTagWriter};
pub(crate) use protocol::handle_local_vector_protocol;
#[allow(unused_imports)]
pub(crate) use uri::{parse_local_vector_uri, tile_bounds_wgs84, LocalVectorRoute};
#[allow(unused_imports)]
pub(crate) use wkb::{decode_wkb_geometry, strip_gpkg_wkb_header, DecodedGeometry};

/// Tauri command to cancel stale in-flight `local-vector://` tile queries when
/// the map viewport advances.
#[tauri::command]
pub fn cancel_local_vector_tiles(generation: Option<u64>) -> Result<u64, String> {
    if let Some(gen) = generation {
        if gen > cache::MAX_GENERATION {
            return Err(format!(
                "Invalid generation {gen}: exceeds maximum supported generation ({})",
                cache::MAX_GENERATION
            ));
        }
    }
    Ok(cache::global_cancel_registry().advance_generation(generation))
}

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
#[cfg(test)]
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
