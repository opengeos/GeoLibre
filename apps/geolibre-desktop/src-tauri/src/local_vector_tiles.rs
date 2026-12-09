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

use crate::local_media_protocol::{
    apply_cors_headers, canonicalize_scoped_media_path, cors_preflight_response, error_response,
    open_hardened_readonly_sqlite, open_verified_sqlite_identity, query_param_path,
    validated_request_origin, FileIdentity, LocalHandlePool, DEFAULT_POOL_IDLE_TTL,
};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::HashMap;
use std::f64::consts::PI;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::AppHandle;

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

/// Parsed route of a `local-vector://` request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalVectorRoute {
    Tile {
        path: String,
        layer: Option<String>,
        override_crs: Option<String>,
        z: u32,
        x: u32,
        y: u32,
    },
    Metadata {
        path: String,
        layer: Option<String>,
        override_crs: Option<String>,
    },
}

/// Parse a `local-vector://` URI into either a tile or metadata request.
pub(crate) fn parse_local_vector_uri(uri: &str) -> Result<LocalVectorRoute, String> {
    let url =
        tauri::Url::parse(uri).map_err(|error| format!("Invalid local-vector URI: {error}"))?;
    let path = query_param_path(&url).ok_or_else(|| "Missing path query parameter".to_string())?;
    let layer = url
        .query_pairs()
        .find(|(k, _)| k == "layer")
        .map(|(_, v)| v.into_owned())
        .filter(|v| !v.trim().is_empty());
    let override_crs = url
        .query_pairs()
        .find(|(k, _)| k == "crs")
        .map(|(_, v)| v.into_owned())
        .filter(|v| !v.trim().is_empty());

    let segments: Vec<&str> = url
        .path_segments()
        .map(|s| s.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();

    match segments.as_slice() {
        ["metadata"] => Ok(LocalVectorRoute::Metadata {
            path,
            layer,
            override_crs,
        }),
        ["tile", z_raw, x_raw, y_raw] => {
            let y_clean = y_raw
                .strip_suffix(".pbf")
                .or_else(|| y_raw.strip_suffix(".mvt"))
                .unwrap_or(y_raw);
            let z = z_raw
                .parse::<u32>()
                .map_err(|_| "Invalid z tile coordinate".to_string())?;
            let x = x_raw
                .parse::<u32>()
                .map_err(|_| "Invalid x tile coordinate".to_string())?;
            let y = y_clean
                .parse::<u32>()
                .map_err(|_| "Invalid y tile coordinate".to_string())?;
            if z > 24 {
                return Err("Tile zoom exceeds maximum supported zoom (24)".to_string());
            }
            let max_coord = 1u32.checked_shl(z).unwrap_or(u32::MAX);
            if x >= max_coord || y >= max_coord {
                return Err(format!(
                    "Tile coordinates ({z}/{x}/{y}) out of range for zoom {z}"
                ));
            }
            Ok(LocalVectorRoute::Tile {
                path,
                layer,
                override_crs,
                z,
                x,
                y,
            })
        }
        _ => Err(
            "Expected /tile/{z}/{x}/{y}.pbf?path=... or /metadata?path=... on local-vector://"
                .to_string(),
        ),
    }
}

/// Convert XYZ Web Mercator tile coordinates to buffered WGS84 `[west, south, east, north]`.
pub(crate) fn tile_bounds_wgs84(z: u32, x: u32, y: u32, buffer_fraction: f64) -> [f64; 4] {
    let n = (1u64 << z) as f64;
    let buf = buffer_fraction.clamp(0.0, 0.5);
    let x0 = (x as f64 - buf).max(0.0);
    let x1 = (x as f64 + 1.0 + buf).min(n);
    let y0 = (y as f64 - buf).max(0.0);
    let y1 = (y as f64 + 1.0 + buf).min(n);

    let west = (x0 / n) * 360.0 - 180.0;
    let east = (x1 / n) * 360.0 - 180.0;
    let north = (PI * (1.0 - 2.0 * y0 / n)).sinh().atan().to_degrees();
    let south = (PI * (1.0 - 2.0 * y1 / n)).sinh().atan().to_degrees();
    [west, south, east, north]
}

// ---------------------------------------------------------------------------
// WKB + GeoPackage Binary WKB decoder
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum DecodedGeometry {
    Point(f64, f64),
    MultiPoint(Vec<(f64, f64)>),
    LineString(Vec<(f64, f64)>),
    MultiLineString(Vec<Vec<(f64, f64)>>),
    Polygon(Vec<Vec<(f64, f64)>>),
    MultiPolygon(Vec<Vec<Vec<(f64, f64)>>>),
    GeometryCollection(Vec<DecodedGeometry>),
}

struct ByteReader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.pos)
    }

    fn read_u8(&mut self) -> Result<u8, String> {
        if self.pos >= self.bytes.len() {
            return Err("Unexpected EOF reading WKB byte".to_string());
        }
        let b = self.bytes[self.pos];
        self.pos += 1;
        Ok(b)
    }

    fn read_u32(&mut self, le: bool) -> Result<u32, String> {
        if self.remaining() < 4 {
            return Err("Unexpected EOF reading WKB u32".to_string());
        }
        let arr: [u8; 4] = self.bytes[self.pos..self.pos + 4]
            .try_into()
            .map_err(|_| "Invalid WKB u32 slice".to_string())?;
        self.pos += 4;
        Ok(if le {
            u32::from_le_bytes(arr)
        } else {
            u32::from_be_bytes(arr)
        })
    }

    fn read_f64(&mut self, le: bool) -> Result<f64, String> {
        if self.remaining() < 8 {
            return Err("Unexpected EOF reading WKB f64".to_string());
        }
        let arr: [u8; 8] = self.bytes[self.pos..self.pos + 8]
            .try_into()
            .map_err(|_| "Invalid WKB f64 slice".to_string())?;
        self.pos += 8;
        Ok(if le {
            f64::from_le_bytes(arr)
        } else {
            f64::from_be_bytes(arr)
        })
    }

    fn skip(&mut self, count: usize) -> Result<(), String> {
        if self.remaining() < count {
            return Err("Unexpected EOF skipping WKB bytes".to_string());
        }
        self.pos += count;
        Ok(())
    }
}

/// Strip an optional GeoPackage Binary (`GP`) header from a WKB geometry blob.
pub(crate) fn strip_gpkg_wkb_header(bytes: &[u8]) -> Result<&[u8], String> {
    if bytes.len() >= 8 && bytes[0] == b'G' && bytes[1] == b'P' {
        let flags = bytes[3];
        // Bit 4 (0x10) indicates an empty geometry.
        if (flags & 0x10) != 0 {
            return Ok(&[]);
        }
        let envelope_indicator = (flags >> 1) & 0x07;
        let envelope_bytes = match envelope_indicator {
            0 => 0usize,
            1 => 32usize,
            2 | 3 => 48usize,
            4 => 64usize,
            _ => return Err("Unsupported GeoPackage binary envelope indicator".to_string()),
        };
        let header_len = 8 + envelope_bytes;
        if bytes.len() < header_len {
            return Err("Truncated GeoPackage binary geometry header".to_string());
        }
        Ok(&bytes[header_len..])
    } else {
        Ok(bytes)
    }
}

/// Extract the 2D bounding box `[minx, miny, maxx, maxy]` from a GeoPackage
/// Binary (`GP`) header envelope if present, without decoding the full WKB body.
fn gpkg_header_envelope(bytes: &[u8]) -> Option<[f64; 4]> {
    if bytes.len() < 8 || bytes[0] != b'G' || bytes[1] != b'P' {
        return None;
    }
    let flags = bytes[3];
    if (flags & 0x10) != 0 {
        return None;
    }
    let le = (flags & 0x01) != 0;
    let envelope_indicator = (flags >> 1) & 0x07;
    if envelope_indicator == 0 || envelope_indicator > 4 || bytes.len() < 40 {
        return None;
    }
    let read_f64 = |offset: usize| -> f64 {
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&bytes[offset..offset + 8]);
        if le {
            f64::from_le_bytes(arr)
        } else {
            f64::from_be_bytes(arr)
        }
    };
    let minx = read_f64(8);
    let maxx = read_f64(16);
    let miny = read_f64(24);
    let maxy = read_f64(32);
    if minx.is_finite() && miny.is_finite() && maxx.is_finite() && maxy.is_finite() {
        Some([minx, miny, maxx, maxy])
    } else {
        None
    }
}

fn geometry_bbox(geom: &DecodedGeometry) -> Option<[f64; 4]> {
    let mut minx = f64::INFINITY;
    let mut miny = f64::INFINITY;
    let mut maxx = f64::NEG_INFINITY;
    let mut maxy = f64::NEG_INFINITY;
    fn visit(
        geom: &DecodedGeometry,
        minx: &mut f64,
        miny: &mut f64,
        maxx: &mut f64,
        maxy: &mut f64,
    ) {
        let mut push = |x: f64, y: f64| {
            if x.is_finite() && y.is_finite() {
                *minx = minx.min(x);
                *miny = miny.min(y);
                *maxx = maxx.max(x);
                *maxy = maxy.max(y);
            }
        };
        match geom {
            DecodedGeometry::Point(x, y) => push(*x, *y),
            DecodedGeometry::MultiPoint(pts) | DecodedGeometry::LineString(pts) => {
                for &(x, y) in pts {
                    push(x, y);
                }
            }
            DecodedGeometry::MultiLineString(lines) | DecodedGeometry::Polygon(lines) => {
                for line in lines {
                    for &(x, y) in line {
                        push(x, y);
                    }
                }
            }
            DecodedGeometry::MultiPolygon(polys) => {
                for poly in polys {
                    for ring in poly {
                        for &(x, y) in ring {
                            push(x, y);
                        }
                    }
                }
            }
            DecodedGeometry::GeometryCollection(items) => {
                for item in items {
                    visit(item, minx, miny, maxx, maxy);
                }
            }
        }
    }
    visit(geom, &mut minx, &mut miny, &mut maxx, &mut maxy);
    if minx.is_finite() && miny.is_finite() && maxx.is_finite() && maxy.is_finite() {
        Some([minx, miny, maxx, maxy])
    } else {
        None
    }
}

fn bboxes_intersect(a: [f64; 4], b: [f64; 4]) -> bool {
    a[2] >= b[0] && a[0] <= b[2] && a[3] >= b[1] && a[1] <= b[3]
}

const MAX_WKB_NESTING_DEPTH: usize = 8;

/// Decode standard ISO WKB, EWKB, or GeoPackage Binary WKB into a 2D geometry.
pub(crate) fn decode_wkb_geometry(raw: &[u8]) -> Result<Option<DecodedGeometry>, String> {
    let wkb = strip_gpkg_wkb_header(raw)?;
    if wkb.is_empty() {
        return Ok(None);
    }
    let mut reader = ByteReader::new(wkb);
    decode_wkb_inner(&mut reader, 0)
}

fn read_point_xy(
    reader: &mut ByteReader<'_>,
    le: bool,
    has_z: bool,
    has_m: bool,
) -> Result<(f64, f64), String> {
    let x = reader.read_f64(le)?;
    let y = reader.read_f64(le)?;
    if has_z {
        reader.skip(8)?;
    }
    if has_m {
        reader.skip(8)?;
    }
    Ok((x, y))
}

fn read_coord_seq(
    reader: &mut ByteReader<'_>,
    le: bool,
    has_z: bool,
    has_m: bool,
) -> Result<Vec<(f64, f64)>, String> {
    let count = reader.read_u32(le)? as usize;
    let point_bytes = 16 + if has_z { 8 } else { 0 } + if has_m { 8 } else { 0 };
    if count.saturating_mul(point_bytes) > reader.remaining() {
        return Err("WKB coordinate sequence exceeds buffer length".to_string());
    }
    let mut coords = Vec::with_capacity(count);
    for _ in 0..count {
        coords.push(read_point_xy(reader, le, has_z, has_m)?);
    }
    Ok(coords)
}

fn decode_wkb_inner(
    reader: &mut ByteReader<'_>,
    depth: usize,
) -> Result<Option<DecodedGeometry>, String> {
    if depth > MAX_WKB_NESTING_DEPTH {
        return Err("WKB geometry nesting exceeds maximum depth".to_string());
    }
    let byte_order = reader.read_u8()?;
    let le = match byte_order {
        0 => false,
        1 => true,
        _ => return Err(format!("Invalid WKB byte order: {byte_order}")),
    };
    let raw_type = reader.read_u32(le)?;
    let ewkb_z = (raw_type & 0x8000_0000) != 0;
    let ewkb_m = (raw_type & 0x4000_0000) != 0;
    let ewkb_srid = (raw_type & 0x2000_0000) != 0;
    if ewkb_srid {
        reader.skip(4)?;
    }
    let iso_type = raw_type & 0x1FFF_FFFF;
    let geom_type = iso_type % 1000;
    let iso_dim = iso_type / 1000;
    let has_z = ewkb_z || iso_dim == 1 || iso_dim == 3;
    let has_m = ewkb_m || iso_dim == 2 || iso_dim == 3;

    match geom_type {
        1 => {
            let (x, y) = read_point_xy(reader, le, has_z, has_m)?;
            if !x.is_finite() || !y.is_finite() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::Point(x, y)))
        }
        2 => {
            let coords = read_coord_seq(reader, le, has_z, has_m)?;
            if coords.len() < 2 {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::LineString(coords)))
        }
        3 => {
            let num_rings = reader.read_u32(le)? as usize;
            if num_rings > reader.remaining() / 4 {
                return Err("WKB polygon ring count exceeds buffer".to_string());
            }
            let mut rings = Vec::with_capacity(num_rings);
            let mut exterior_valid = false;
            for ring_idx in 0..num_rings {
                let ring = read_coord_seq(reader, le, has_z, has_m)?;
                if ring_idx == 0 {
                    if ring.len() < 3 {
                        // Consume remaining rings so nested readers stay aligned,
                        // but never promote an interior hole to exterior.
                        exterior_valid = false;
                    } else {
                        exterior_valid = true;
                        rings.push(ring);
                    }
                } else if exterior_valid && ring.len() >= 3 {
                    rings.push(ring);
                }
            }
            if !exterior_valid || rings.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::Polygon(rings)))
        }
        4 => {
            let num_pts = reader.read_u32(le)? as usize;
            if num_pts > reader.remaining() / 5 {
                return Err("WKB MultiPoint count exceeds buffer".to_string());
            }
            let mut pts = Vec::with_capacity(num_pts);
            for _ in 0..num_pts {
                if let Some(DecodedGeometry::Point(x, y)) = decode_wkb_inner(reader, depth + 1)? {
                    pts.push((x, y));
                }
            }
            if pts.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::MultiPoint(pts)))
        }
        5 => {
            let num_lines = reader.read_u32(le)? as usize;
            if num_lines > reader.remaining() / 5 {
                return Err("WKB MultiLineString count exceeds buffer".to_string());
            }
            let mut lines = Vec::with_capacity(num_lines);
            for _ in 0..num_lines {
                if let Some(DecodedGeometry::LineString(line)) =
                    decode_wkb_inner(reader, depth + 1)?
                {
                    lines.push(line);
                }
            }
            if lines.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::MultiLineString(lines)))
        }
        6 => {
            let num_polys = reader.read_u32(le)? as usize;
            if num_polys > reader.remaining() / 5 {
                return Err("WKB MultiPolygon count exceeds buffer".to_string());
            }
            let mut polys = Vec::with_capacity(num_polys);
            for _ in 0..num_polys {
                if let Some(DecodedGeometry::Polygon(rings)) = decode_wkb_inner(reader, depth + 1)?
                {
                    polys.push(rings);
                }
            }
            if polys.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::MultiPolygon(polys)))
        }
        7 => {
            let num_geoms = reader.read_u32(le)? as usize;
            if num_geoms > reader.remaining() / 5 {
                return Err("WKB GeometryCollection count exceeds buffer".to_string());
            }
            let mut members = Vec::with_capacity(num_geoms);
            for _ in 0..num_geoms {
                if let Some(member) = decode_wkb_inner(reader, depth + 1)? {
                    members.push(member);
                }
            }
            if members.is_empty() {
                return Ok(None);
            }
            Ok(Some(DecodedGeometry::GeometryCollection(members)))
        }
        _ => Err(format!("Unsupported WKB geometry type: {geom_type}")),
    }
}

// ---------------------------------------------------------------------------
// Pure-Rust MVT v2 PBF encoder (Mapbox Vector Tile Spec 2.1)
// ---------------------------------------------------------------------------

fn write_varint(buf: &mut Vec<u8>, mut value: u64) {
    loop {
        if value < 0x80 {
            buf.push(value as u8);
            break;
        }
        buf.push(((value & 0x7F) as u8) | 0x80);
        value >>= 7;
    }
}

fn write_tag(buf: &mut Vec<u8>, field_number: u32, wire_type: u32) {
    write_varint(buf, ((field_number << 3) | wire_type) as u64);
}

fn write_bytes_field(buf: &mut Vec<u8>, field_number: u32, data: &[u8]) {
    write_tag(buf, field_number, 2);
    write_varint(buf, data.len() as u64);
    buf.extend_from_slice(data);
}

fn write_packed_u32_field(buf: &mut Vec<u8>, field_number: u32, values: &[u32]) {
    if values.is_empty() {
        return;
    }
    let mut inner = Vec::with_capacity(values.len() * 2);
    for &v in values {
        write_varint(&mut inner, v as u64);
    }
    write_bytes_field(buf, field_number, &inner);
}

fn zigzag_i32(n: i32) -> u32 {
    ((n << 1) ^ (n >> 31)) as u32
}

fn zigzag_i64(n: i64) -> u64 {
    ((n << 1) ^ (n >> 63)) as u64
}

fn cmd_integer(id: u32, count: u32) -> u32 {
    (id & 0x7) | (count << 3)
}

/// Project a WGS84 `(lon, lat)` coordinate to integer MVT tile space `[0..extent]`.
fn project_to_tile(lon: f64, lat: f64, z: u32, x: u32, y: u32, extent: i32) -> (i32, i32) {
    let n = (1u64 << z) as f64;
    let ext = extent as f64;
    let clamped_lat = lat.clamp(-85.051_128_78, 85.051_128_78);
    let lat_rad = clamped_lat.to_radians();
    let world_x = (lon + 180.0) / 360.0 * n;
    let world_y = (1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / PI) * 0.5 * n;
    let tx = ((world_x - x as f64) * ext).round();
    let ty = ((world_y - y as f64) * ext).round();
    (
        tx.clamp(i32::MIN as f64 / 2.0, i32::MAX as f64 / 2.0) as i32,
        ty.clamp(i32::MIN as f64 / 2.0, i32::MAX as f64 / 2.0) as i32,
    )
}

fn signed_ring_area(ring: &[(i32, i32)]) -> i128 {
    if ring.len() < 3 {
        return 0;
    }
    let mut area: i128 = 0;
    for i in 0..ring.len() {
        let (x1, y1) = ring[i];
        let (x2, y2) = ring[(i + 1) % ring.len()];
        area += (x1 as i128) * (y2 as i128) - (x2 as i128) * (y1 as i128);
    }
    area
}

/// Clip a single segment `(x0, y0) -> (x1, y1)` against the axis-aligned
/// rectangle `[min_x, max_x] x [min_y, max_y]` via Liang-Barsky.
fn clip_segment_to_rect(
    p0: (f64, f64),
    p1: (f64, f64),
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
) -> Option<((f64, f64), (f64, f64))> {
    let dx = p1.0 - p0.0;
    let dy = p1.1 - p0.1;
    let mut t0 = 0.0f64;
    let mut t1 = 1.0f64;

    let checks = [
        (-dx, p0.0 - min_x),
        (dx, max_x - p0.0),
        (-dy, p0.1 - min_y),
        (dy, max_y - p0.1),
    ];
    for (p, q) in checks {
        if p == 0.0 {
            if q < 0.0 {
                return None;
            }
        } else {
            let r = q / p;
            if p < 0.0 {
                if r > t1 {
                    return None;
                }
                if r > t0 {
                    t0 = r;
                }
            } else {
                if r < t0 {
                    return None;
                }
                if r < t1 {
                    t1 = r;
                }
            }
        }
    }
    Some((
        (p0.0 + t0 * dx, p0.1 + t0 * dy),
        (p0.0 + t1 * dx, p0.1 + t1 * dy),
    ))
}

/// Clip a projected polyline to `[min_v, max_v] x [min_v, max_v]`, preserving
/// geometry already inside the box untouched and splitting lines that leave and
/// re-enter the buffered tile.
fn clip_polyline_to_rect(coords: &[(i32, i32)], min_v: i32, max_v: i32) -> Vec<Vec<(i32, i32)>> {
    if coords.len() < 2 {
        return Vec::new();
    }
    if coords
        .iter()
        .all(|&(x, y)| x >= min_v && x <= max_v && y >= min_v && y <= max_v)
    {
        return vec![coords.to_vec()];
    }
    let min_f = min_v as f64;
    let max_f = max_v as f64;
    let mut out: Vec<Vec<(i32, i32)>> = Vec::new();
    let mut current: Vec<(i32, i32)> = Vec::new();

    for window in coords.windows(2) {
        let a = (window[0].0 as f64, window[0].1 as f64);
        let b = (window[1].0 as f64, window[1].1 as f64);
        if let Some((ca, cb)) = clip_segment_to_rect(a, b, min_f, min_f, max_f, max_f) {
            let ia = (
                ca.0.round().clamp(min_f, max_f) as i32,
                ca.1.round().clamp(min_f, max_f) as i32,
            );
            let ib = (
                cb.0.round().clamp(min_f, max_f) as i32,
                cb.1.round().clamp(min_f, max_f) as i32,
            );
            if current.last() != Some(&ia) {
                if !current.is_empty() {
                    if current.len() >= 2 {
                        out.push(std::mem::take(&mut current));
                    } else {
                        current.clear();
                    }
                }
                current.push(ia);
            }
            if current.last() != Some(&ib) {
                current.push(ib);
            }
            // If the segment exited before reaching `window[1]`, flush this part.
            if (cb.0 - b.0).abs() > 0.5 || (cb.1 - b.1).abs() > 0.5 {
                if current.len() >= 2 {
                    out.push(std::mem::take(&mut current));
                } else {
                    current.clear();
                }
            }
        } else if !current.is_empty() {
            if current.len() >= 2 {
                out.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
        }
    }
    if current.len() >= 2 {
        out.push(current);
    }
    out
}

/// Sutherland-Hodgman clip of a closed polygon ring against `[min_v, max_v]^2`.
fn clip_ring_to_rect(ring: &[(i32, i32)], min_v: i32, max_v: i32) -> Vec<(i32, i32)> {
    if ring.len() < 3 {
        return Vec::new();
    }
    if ring
        .iter()
        .all(|&(x, y)| x >= min_v && x <= max_v && y >= min_v && y <= max_v)
    {
        return ring.to_vec();
    }
    let min_f = min_v as f64;
    let max_f = max_v as f64;
    let mut poly: Vec<(f64, f64)> = ring.iter().map(|&(x, y)| (x as f64, y as f64)).collect();
    if poly.len() >= 2 && poly.first() == poly.last() {
        poly.pop();
    }
    if poly.len() < 3 {
        return Vec::new();
    }

    let clip_edge = |input: &[(f64, f64)], edge: u8| -> Vec<(f64, f64)> {
        if input.is_empty() {
            return Vec::new();
        }
        let inside = |p: (f64, f64)| -> bool {
            match edge {
                0 => p.0 >= min_f,
                1 => p.0 <= max_f,
                2 => p.1 >= min_f,
                _ => p.1 <= max_f,
            }
        };
        let intersect = |a: (f64, f64), b: (f64, f64)| -> (f64, f64) {
            let dx = b.0 - a.0;
            let dy = b.1 - a.1;
            match edge {
                0 => {
                    let t = if dx.abs() > 1e-12 {
                        (min_f - a.0) / dx
                    } else {
                        0.0
                    };
                    (min_f, a.1 + t * dy)
                }
                1 => {
                    let t = if dx.abs() > 1e-12 {
                        (max_f - a.0) / dx
                    } else {
                        0.0
                    };
                    (max_f, a.1 + t * dy)
                }
                2 => {
                    let t = if dy.abs() > 1e-12 {
                        (min_f - a.1) / dy
                    } else {
                        0.0
                    };
                    (a.0 + t * dx, min_f)
                }
                _ => {
                    let t = if dy.abs() > 1e-12 {
                        (max_f - a.1) / dy
                    } else {
                        0.0
                    };
                    (a.0 + t * dx, max_f)
                }
            }
        };
        let mut output = Vec::with_capacity(input.len() + 4);
        let mut prev = *input.last().expect("non-empty");
        let mut prev_in = inside(prev);
        for &curr in input {
            let curr_in = inside(curr);
            if curr_in {
                if !prev_in {
                    output.push(intersect(prev, curr));
                }
                output.push(curr);
            } else if prev_in {
                output.push(intersect(prev, curr));
            }
            prev = curr;
            prev_in = curr_in;
        }
        output
    };

    for edge in 0..4u8 {
        poly = clip_edge(&poly, edge);
        if poly.len() < 3 {
            return Vec::new();
        }
    }

    let clipped: Vec<(i32, i32)> = poly
        .into_iter()
        .map(|(x, y)| {
            (
                x.round().clamp(min_f, max_f) as i32,
                y.round().clamp(min_f, max_f) as i32,
            )
        })
        .collect();
    // Collapse degenerate boundary spikes (e.g. A -> B -> A along a clip edge)
    // so clipped rings remain clean simple loops.
    let mut cleaned: Vec<(i32, i32)> = Vec::with_capacity(clipped.len());
    for pt in clipped {
        if cleaned.last() == Some(&pt) {
            continue;
        }
        if cleaned.len() >= 2 && cleaned[cleaned.len() - 2] == pt {
            cleaned.pop();
            continue;
        }
        cleaned.push(pt);
    }
    if cleaned.len() >= 2 && cleaned.first() == cleaned.last() {
        cleaned.pop();
    }
    cleaned
}

/// Split a clipped polygon ring that touches itself along the clip boundary
/// (e.g. a U-shaped polygon whose connector sits outside the tile) into
/// separate simple non-self-touching rings for MVT 2.1 compliance.
fn split_self_touching_ring(ring: &[(i32, i32)]) -> Vec<Vec<(i32, i32)>> {
    if ring.len() < 3 {
        return Vec::new();
    }
    let mut stack: Vec<(i32, i32)> = Vec::with_capacity(ring.len());
    let mut seen: HashMap<(i32, i32), usize> = HashMap::with_capacity(ring.len());
    let mut rings: Vec<Vec<(i32, i32)>> = Vec::new();

    for &pt in ring {
        if let Some(&prev_idx) = seen.get(&pt) {
            let sub: Vec<(i32, i32)> = stack.drain(prev_idx..).collect();
            for v in &sub {
                seen.remove(v);
            }
            if sub.len() >= 3 && signed_ring_area(&sub) != 0 {
                rings.push(sub);
            }
            stack.push(pt);
            seen.insert(pt, stack.len() - 1);
        } else {
            seen.insert(pt, stack.len());
            stack.push(pt);
        }
    }
    if stack.len() >= 3 && signed_ring_area(&stack) != 0 {
        rings.push(stack);
    }
    rings
}

fn encode_point_commands(points: &[(i32, i32)]) -> Vec<u32> {
    if points.is_empty() {
        return Vec::new();
    }
    let mut cmds = Vec::with_capacity(1 + points.len() * 2);
    cmds.push(cmd_integer(1, points.len() as u32)); // MoveTo
    let mut cx = 0i32;
    let mut cy = 0i32;
    for &(px, py) in points {
        cmds.push(zigzag_i32(px - cx));
        cmds.push(zigzag_i32(py - cy));
        cx = px;
        cy = py;
    }
    cmds
}

fn encode_line_commands(lines: &[Vec<(i32, i32)>]) -> Vec<u32> {
    let mut cmds = Vec::new();
    let mut cx = 0i32;
    let mut cy = 0i32;
    for line in lines {
        // Deduplicate consecutive identical integer tile vertices.
        let mut dedup: Vec<(i32, i32)> = Vec::with_capacity(line.len());
        for &pt in line {
            if dedup.last() != Some(&pt) {
                dedup.push(pt);
            }
        }
        if dedup.len() < 2 {
            continue;
        }
        cmds.push(cmd_integer(1, 1)); // MoveTo
        cmds.push(zigzag_i32(dedup[0].0 - cx));
        cmds.push(zigzag_i32(dedup[0].1 - cy));
        cx = dedup[0].0;
        cy = dedup[0].1;

        let line_count = (dedup.len() - 1) as u32;
        cmds.push(cmd_integer(2, line_count)); // LineTo
        for &(px, py) in &dedup[1..] {
            cmds.push(zigzag_i32(px - cx));
            cmds.push(zigzag_i32(py - cy));
            cx = px;
            cy = py;
        }
    }
    cmds
}

fn encode_polygon_commands(polygons: &[Vec<Vec<(i32, i32)>>]) -> Vec<u32> {
    let mut cmds = Vec::new();
    let mut cx = 0i32;
    let mut cy = 0i32;

    for rings in polygons {
        let mut exterior_emitted = false;
        for (ring_idx, raw_ring) in rings.iter().enumerate() {
            let is_exterior = ring_idx == 0;
            if !is_exterior && !exterior_emitted {
                break;
            }
            let mut ring: Vec<(i32, i32)> = Vec::with_capacity(raw_ring.len());
            for &pt in raw_ring {
                if ring.last() != Some(&pt) {
                    ring.push(pt);
                }
            }
            if ring.len() >= 2 && ring.first() == ring.last() {
                ring.pop();
            }
            if ring.len() < 3 {
                if is_exterior {
                    break;
                }
                continue;
            }
            let area = signed_ring_area(&ring);
            if area == 0 {
                if is_exterior {
                    break;
                }
                continue;
            }
            // MVT spec 2.1: in Y-down tile space, exterior rings have positive
            // signed area (clockwise visually) and interior holes have negative area.
            if (is_exterior && area < 0) || (!is_exterior && area > 0) {
                ring.reverse();
            }
            if is_exterior {
                exterior_emitted = true;
            }

            cmds.push(cmd_integer(1, 1)); // MoveTo
            cmds.push(zigzag_i32(ring[0].0 - cx));
            cmds.push(zigzag_i32(ring[0].1 - cy));
            cx = ring[0].0;
            cy = ring[0].1;

            let line_count = (ring.len() - 1) as u32;
            cmds.push(cmd_integer(2, line_count)); // LineTo
            for &(px, py) in &ring[1..] {
                cmds.push(zigzag_i32(px - cx));
                cmds.push(zigzag_i32(py - cy));
                cx = px;
                cy = py;
            }
            cmds.push(cmd_integer(7, 1)); // ClosePath
        }
    }
    cmds
}

fn encode_mvt_value(val: &NativeTileValue) -> Vec<u8> {
    let mut buf = Vec::new();
    match val {
        NativeTileValue::String(s) => write_bytes_field(&mut buf, 1, s.as_bytes()),
        NativeTileValue::Double(d) => {
            write_tag(&mut buf, 3, 1); // 64-bit fixed
            buf.extend_from_slice(&d.to_le_bytes());
        }
        NativeTileValue::Int(i) => {
            if *i >= 0 {
                write_tag(&mut buf, 5, 0); // uint_value
                write_varint(&mut buf, *i as u64);
            } else {
                write_tag(&mut buf, 6, 0); // sint_value
                write_varint(&mut buf, zigzag_i64(*i));
            }
        }
        NativeTileValue::Bool(b) => {
            write_tag(&mut buf, 7, 0);
            write_varint(&mut buf, if *b { 1 } else { 0 });
        }
    }
    buf
}

fn point_in_buffered_tile(px: i32, py: i32, extent: i32, buffer: i32) -> bool {
    px >= -buffer && px <= extent + buffer && py >= -buffer && py <= extent + buffer
}

fn coords_intersect_tile(coords: &[(i32, i32)], extent: i32, buffer: i32) -> bool {
    if coords.is_empty() {
        return false;
    }
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for &(px, py) in coords {
        min_x = min_x.min(px);
        min_y = min_y.min(py);
        max_x = max_x.max(px);
        max_y = max_y.max(py);
    }
    max_x >= -buffer && min_x <= extent + buffer && max_y >= -buffer && min_y <= extent + buffer
}

fn point_in_ring_i32(px: i32, py: i32, ring: &[(i32, i32)]) -> bool {
    if ring.len() < 3 {
        return false;
    }
    let x = px as f64;
    let y = py as f64;
    let mut inside = false;
    let mut j = ring.len() - 1;
    for i in 0..ring.len() {
        let (xi, yi) = (ring[i].0 as f64, ring[i].1 as f64);
        let (xj, yj) = (ring[j].0 as f64, ring[j].1 as f64);
        if (yi > y) != (yj > y) {
            let x_int = (xj - xi) * (y - yi) / (yj - yi) + xi;
            if x < x_int {
                inside = !inside;
            }
        }
        j = i;
    }
    inside
}

fn clip_polygon_to_tile_polygons(
    projected: &[Vec<(i32, i32)>],
    clip_min: i32,
    clip_max: i32,
) -> Vec<Vec<Vec<(i32, i32)>>> {
    let Some(outer) = projected.first() else {
        return Vec::new();
    };
    let clipped_outer = clip_ring_to_rect(outer, clip_min, clip_max);
    let simple_outers = split_self_touching_ring(&clipped_outer);
    if simple_outers.is_empty() {
        return Vec::new();
    }
    let clipped_holes: Vec<Vec<(i32, i32)>> = projected
        .iter()
        .skip(1)
        .flat_map(|hole| split_self_touching_ring(&clip_ring_to_rect(hole, clip_min, clip_max)))
        .collect();
    if simple_outers.len() == 1 {
        let mut rings = vec![simple_outers.into_iter().next().expect("len == 1")];
        rings.extend(clipped_holes);
        return vec![rings];
    }
    // When clipping splits a U-shaped polygon into multiple exterior rings,
    // assign each hole to the exterior ring that actually encloses it via
    // point-in-ring testing (falling back to bbox containment if on an edge).
    let mut polys: Vec<Vec<Vec<(i32, i32)>>> =
        simple_outers.into_iter().map(|ext| vec![ext]).collect();
    for hole in clipped_holes {
        if hole.is_empty() {
            continue;
        }
        let target_idx = polys
            .iter()
            .position(|poly| {
                hole.iter()
                    .any(|&(hx, hy)| point_in_ring_i32(hx, hy, &poly[0]))
            })
            .or_else(|| {
                let (hx, hy) = hole[0];
                polys.iter().position(|poly| {
                    let ext = &poly[0];
                    let min_x = ext.iter().map(|p| p.0).min().unwrap_or(i32::MAX);
                    let max_x = ext.iter().map(|p| p.0).max().unwrap_or(i32::MIN);
                    let min_y = ext.iter().map(|p| p.1).min().unwrap_or(i32::MAX);
                    let max_y = ext.iter().map(|p| p.1).max().unwrap_or(i32::MIN);
                    (min_x..=max_x).contains(&hx) && (min_y..=max_y).contains(&hy)
                })
            })
            .unwrap_or(0);
        polys[target_idx].push(hole);
    }
    polys
}

fn flatten_geometry(geom: DecodedGeometry, out: &mut Vec<DecodedGeometry>) {
    match geom {
        DecodedGeometry::GeometryCollection(items) => {
            for item in items {
                flatten_geometry(item, out);
            }
        }
        other => out.push(other),
    }
}

/// Project, clip, and encode a single atomic geometry into MVT v2 geometry
/// commands in one pass. Returns `None` when the geometry falls outside the
/// buffered tile or simplifies to empty commands.
fn project_and_encode_atomic_geometry(
    geom: DecodedGeometry,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
    clip_min: i32,
    clip_max: i32,
) -> Option<(u32, Vec<u32>)> {
    let (mvt_geom_type, geom_cmds) = match geom {
        DecodedGeometry::Point(lon, lat) => {
            let pt = project_to_tile(lon, lat, z, x, y, extent);
            if !point_in_buffered_tile(pt.0, pt.1, extent, MVT_BUFFER) {
                return None;
            }
            (1u32, encode_point_commands(&[pt]))
        }
        DecodedGeometry::MultiPoint(pts) => {
            let projected: Vec<(i32, i32)> = pts
                .into_iter()
                .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                .filter(|&(px, py)| point_in_buffered_tile(px, py, extent, MVT_BUFFER))
                .collect();
            if projected.is_empty() {
                return None;
            }
            (1u32, encode_point_commands(&projected))
        }
        DecodedGeometry::LineString(coords) => {
            let projected: Vec<(i32, i32)> = coords
                .into_iter()
                .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                .collect();
            if !coords_intersect_tile(&projected, extent, MVT_BUFFER) {
                return None;
            }
            let clipped = clip_polyline_to_rect(&projected, clip_min, clip_max);
            if clipped.is_empty() {
                return None;
            }
            (2u32, encode_line_commands(&clipped))
        }
        DecodedGeometry::MultiLineString(lines) => {
            let mut clipped_lines: Vec<Vec<(i32, i32)>> = Vec::new();
            for line in lines {
                let projected: Vec<(i32, i32)> = line
                    .into_iter()
                    .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                    .collect();
                if coords_intersect_tile(&projected, extent, MVT_BUFFER) {
                    clipped_lines.extend(clip_polyline_to_rect(&projected, clip_min, clip_max));
                }
            }
            if clipped_lines.is_empty() {
                return None;
            }
            (2u32, encode_line_commands(&clipped_lines))
        }
        DecodedGeometry::Polygon(rings) => {
            let projected: Vec<Vec<(i32, i32)>> = rings
                .into_iter()
                .map(|ring| {
                    ring.into_iter()
                        .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                        .collect::<Vec<_>>()
                })
                .collect();
            if projected
                .first()
                .map(|outer| !coords_intersect_tile(outer, extent, MVT_BUFFER))
                .unwrap_or(true)
            {
                return None;
            }
            let clipped_polys = clip_polygon_to_tile_polygons(&projected, clip_min, clip_max);
            if clipped_polys.is_empty() {
                return None;
            }
            (3u32, encode_polygon_commands(&clipped_polys))
        }
        DecodedGeometry::MultiPolygon(polys) => {
            let mut clipped_polys: Vec<Vec<Vec<(i32, i32)>>> = Vec::new();
            for rings in polys {
                let projected: Vec<Vec<(i32, i32)>> = rings
                    .into_iter()
                    .map(|ring| {
                        ring.into_iter()
                            .map(|(lon, lat)| project_to_tile(lon, lat, z, x, y, extent))
                            .collect::<Vec<_>>()
                    })
                    .collect();
                if projected
                    .first()
                    .map(|outer| !coords_intersect_tile(outer, extent, MVT_BUFFER))
                    .unwrap_or(true)
                {
                    continue;
                }
                clipped_polys.extend(clip_polygon_to_tile_polygons(
                    &projected, clip_min, clip_max,
                ));
            }
            if clipped_polys.is_empty() {
                return None;
            }
            (3u32, encode_polygon_commands(&clipped_polys))
        }
        DecodedGeometry::GeometryCollection(_) => return None,
    };

    if geom_cmds.is_empty() {
        None
    } else {
        Some((mvt_geom_type, geom_cmds))
    }
}

#[cfg(test)]
fn decoded_geometry_is_renderable(
    decoded: DecodedGeometry,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
) -> bool {
    let clip_min = -MVT_BUFFER;
    let clip_max = extent + MVT_BUFFER;
    let mut atomic = Vec::new();
    flatten_geometry(decoded, &mut atomic);
    atomic.into_iter().any(|geom| {
        project_and_encode_atomic_geometry(geom, z, x, y, extent, clip_min, clip_max).is_some()
    })
}

/// Single-pass MVT v2 layer encoder.
///
/// Decodes, projects, clips, and encodes each feature's geometry commands once
/// while interning attribute keys and values into shared layer tables, then
/// writes the MVT Tile/Layer protobuf once in [`Self::finish`].
struct MvtLayerEncoder {
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
    clip_min: i32,
    clip_max: i32,
    keys: Vec<String>,
    key_map: HashMap<String, u32>,
    values: Vec<NativeTileValue>,
    string_values: HashMap<String, u32>,
    int_values: HashMap<i64, u32>,
    double_values: HashMap<u64, u32>,
    bool_values: [Option<u32>; 2],
    encoded_features: Vec<Vec<u8>>,
    accepted_source_features: usize,
}

impl MvtLayerEncoder {
    fn new(z: u32, x: u32, y: u32, extent: i32) -> Self {
        Self {
            z,
            x,
            y,
            extent,
            clip_min: -MVT_BUFFER,
            clip_max: extent + MVT_BUFFER,
            keys: Vec::new(),
            key_map: HashMap::new(),
            values: Vec::new(),
            string_values: HashMap::new(),
            int_values: HashMap::new(),
            double_values: HashMap::new(),
            bool_values: [None, None],
            encoded_features: Vec::new(),
            accepted_source_features: 0,
        }
    }

    #[cfg_attr(feature = "native-duckdb", allow(dead_code))]
    fn accepted_source_features(&self) -> usize {
        self.accepted_source_features
    }

    fn intern_key(&mut self, key: &str) -> u32 {
        if let Some(&idx) = self.key_map.get(key) {
            return idx;
        }
        let idx = self.keys.len() as u32;
        let owned = key.to_string();
        self.keys.push(owned.clone());
        self.key_map.insert(owned, idx);
        idx
    }

    fn intern_value(&mut self, value: &NativeTileValue) -> u32 {
        match value {
            NativeTileValue::String(s) => {
                if let Some(&idx) = self.string_values.get(s.as_str()) {
                    return idx;
                }
                let idx = self.values.len() as u32;
                self.values.push(NativeTileValue::String(s.clone()));
                self.string_values.insert(s.clone(), idx);
                idx
            }
            NativeTileValue::Int(i) => {
                if let Some(&idx) = self.int_values.get(i) {
                    return idx;
                }
                let idx = self.values.len() as u32;
                self.values.push(NativeTileValue::Int(*i));
                self.int_values.insert(*i, idx);
                idx
            }
            NativeTileValue::Double(d) => {
                let bits = d.to_bits();
                if let Some(&idx) = self.double_values.get(&bits) {
                    return idx;
                }
                let idx = self.values.len() as u32;
                self.values.push(NativeTileValue::Double(*d));
                self.double_values.insert(bits, idx);
                idx
            }
            NativeTileValue::Bool(b) => {
                let slot = usize::from(*b);
                if let Some(idx) = self.bool_values[slot] {
                    return idx;
                }
                let idx = self.values.len() as u32;
                self.values.push(NativeTileValue::Bool(*b));
                self.bool_values[slot] = Some(idx);
                idx
            }
        }
    }

    fn encode_tags(&mut self, properties: &[(String, NativeTileValue)]) -> Vec<u32> {
        let mut tags = Vec::with_capacity(properties.len() * 2);
        for (k, v) in properties {
            tags.push(self.intern_key(k));
            tags.push(self.intern_value(v));
        }
        tags
    }

    fn push_decoded_with_props<'a, F>(
        &mut self,
        id: Option<u64>,
        decoded: DecodedGeometry,
        read_properties: F,
    ) -> bool
    where
        F: FnOnce() -> std::borrow::Cow<'a, [(String, NativeTileValue)]>,
    {
        let mut atomic_geoms = Vec::new();
        flatten_geometry(decoded, &mut atomic_geoms);
        let keep_feature_id = atomic_geoms.len() == 1;

        let mut encoded_geoms: Vec<(u32, Vec<u32>)> = Vec::with_capacity(atomic_geoms.len());
        for geom in atomic_geoms {
            if let Some(encoded) = project_and_encode_atomic_geometry(
                geom,
                self.z,
                self.x,
                self.y,
                self.extent,
                self.clip_min,
                self.clip_max,
            ) {
                encoded_geoms.push(encoded);
            }
        }
        if encoded_geoms.is_empty() {
            return false;
        }

        let props = read_properties();
        let tags = self.encode_tags(props.as_ref());
        for (mvt_geom_type, geom_cmds) in encoded_geoms {
            let mut f_buf = Vec::new();
            if keep_feature_id {
                if let Some(feature_id) = id {
                    write_tag(&mut f_buf, 1, 0);
                    write_varint(&mut f_buf, feature_id);
                }
            }
            write_packed_u32_field(&mut f_buf, 2, &tags);
            write_tag(&mut f_buf, 3, 0);
            write_varint(&mut f_buf, mvt_geom_type as u64);
            write_packed_u32_field(&mut f_buf, 4, &geom_cmds);
            self.encoded_features.push(f_buf);
        }
        self.accepted_source_features += 1;
        true
    }

    #[cfg(any(feature = "native-duckdb", test))]
    fn push_feature_ref(&mut self, feat: &NativeTileFeature) -> bool {
        let decoded = match decode_wkb_geometry(&feat.wkb) {
            Ok(Some(geom)) => geom,
            Ok(None) | Err(_) => return false,
        };
        self.push_decoded_with_props(feat.id, decoded, || {
            std::borrow::Cow::Borrowed(feat.properties.as_slice())
        })
    }

    fn finish(self, layer_name: &str) -> Option<Vec<u8>> {
        if self.encoded_features.is_empty() {
            return None;
        }

        let mut layer_buf = Vec::new();
        // version = 2 (field 15, varint)
        write_tag(&mut layer_buf, 15, 0);
        write_varint(&mut layer_buf, 2);
        // name (field 1, string)
        write_bytes_field(&mut layer_buf, 1, layer_name.as_bytes());
        // features (field 2, repeated message)
        for f_buf in &self.encoded_features {
            write_bytes_field(&mut layer_buf, 2, f_buf);
        }
        // keys (field 3, repeated string)
        for k in &self.keys {
            write_bytes_field(&mut layer_buf, 3, k.as_bytes());
        }
        // values (field 4, repeated Value message)
        for v in &self.values {
            let v_buf = encode_mvt_value(v);
            write_bytes_field(&mut layer_buf, 4, &v_buf);
        }
        // extent (field 5, uint32)
        write_tag(&mut layer_buf, 5, 0);
        write_varint(&mut layer_buf, self.extent as u64);

        // Tile { repeated Layer layers = 3; }
        let mut tile_buf = Vec::with_capacity(layer_buf.len() + 8);
        write_bytes_field(&mut tile_buf, 3, &layer_buf);
        Some(tile_buf)
    }
}

/// Encode decoded native features into a binary MVT v2 PBF tile.
/// Returns `Ok(None)` when no features intersect or project into the tile.
#[cfg(any(feature = "native-duckdb", test))]
pub(crate) fn encode_mvt_v2_tile(
    layer_name: &str,
    z: u32,
    x: u32,
    y: u32,
    extent: i32,
    features: &[NativeTileFeature],
) -> Result<Option<Vec<u8>>, String> {
    if features.is_empty() {
        return Ok(None);
    }

    let mut encoder = MvtLayerEncoder::new(z, x, y, extent);
    for feat in features {
        encoder.push_feature_ref(feat);
    }
    Ok(encoder.finish(layer_name))
}

// ---------------------------------------------------------------------------
// Native SQLite GeoPackage (.gpkg) R-tree tile reader (always available)
// ---------------------------------------------------------------------------

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
const MAX_POOLED_GPKG: usize = 16;
/// Maximum idle read-only SQLite connections retained per pooled GeoPackage so
/// concurrent tile requests for the same file execute queries and single-pass
/// MVT encoding in parallel without serializing behind one mutex.
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
const MAX_CONNS_PER_GPKG: usize = 4;

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
fn quote_sqlite_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

#[derive(Clone)]
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
struct GpkgLayerInfo {
    table_name: String,
    geom_column: String,
    geometry_type: Option<String>,
    bounds: Option<[f64; 4]>,
    srs_id: i64,
}

#[derive(Clone)]
#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
struct CachedGpkgLayer {
    info: GpkgLayerInfo,
    prop_cols: Vec<String>,
    rtree_table: Option<String>,
    tile_query_sql: String,
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
struct PooledGpkg {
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
struct GpkgConnLease<'a> {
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
    fn len(&self) -> usize {
        self.pool.len()
    }
}

static GPKG_POOL: OnceLock<GpkgConnectionPool> = OnceLock::new();

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
fn global_gpkg_pool() -> &'static GpkgConnectionPool {
    GPKG_POOL.get_or_init(GpkgConnectionPool::default)
}

pub(crate) fn release_gpkg_path(path: &Path) -> Result<(), String> {
    if let Some(pool) = GPKG_POOL.get() {
        pool.release(path)?;
    }
    Ok(())
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
const MAX_GPKG_VALUE_BYTES: i32 = 256 * 1024 * 1024;

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
fn open_gpkg_readonly(path: &Path) -> Result<Connection, String> {
    open_hardened_readonly_sqlite(
        path,
        &format!("GeoPackage \"{}\"", path.display()),
        2000,
        MAX_GPKG_VALUE_BYTES,
    )
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
fn resolve_gpkg_layer(conn: &Connection, requested: Option<&str>) -> Result<GpkgLayerInfo, String> {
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
fn list_gpkg_schema(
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
fn is_wgs84_crs_label(crs: &str) -> bool {
    let norm = crs.trim().to_ascii_uppercase();
    matches!(
        norm.as_str(),
        "EPSG:4326" | "OGC:CRS84" | "CRS:84" | "WGS84" | "4326"
    )
}

#[cfg_attr(feature = "native-duckdb", allow(dead_code))]
fn validate_gpkg_sqlite_crs(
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
fn gpkg_rtree_table(conn: &Connection, table_name: &str, geom_column: &str) -> Option<String> {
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
fn build_gpkg_tile_sql(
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
fn extract_gpkg_row_properties(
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

// ---------------------------------------------------------------------------
// Unified query dispatch (native-duckdb -> GeoPackage SQLite fallback)
// ---------------------------------------------------------------------------

fn read_tile_metadata_for_path(
    canonical: &Path,
    layer: Option<&str>,
    override_crs: Option<&str>,
) -> Result<NativeVectorTileMetadata, String> {
    #[cfg(feature = "native-duckdb")]
    {
        let path_str = crate::local_files::canonical_local_path_string(canonical)?;
        return crate::native_duckdb::read_native_vector_tile_metadata(
            path_str,
            layer.map(str::to_string),
            override_crs.map(str::to_string),
        );
    }
    #[cfg(not(feature = "native-duckdb"))]
    {
        let is_gpkg = canonical
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("gpkg"))
            .unwrap_or(false);
        if is_gpkg {
            return read_gpkg_metadata(canonical, layer, override_crs);
        }
        Err(
            "Streaming non-GeoPackage local vector files over local-vector:// requires a build with the native-duckdb feature."
                .to_string(),
        )
    }
}

fn read_tile_pbf_for_path(
    canonical: &Path,
    layer: Option<&str>,
    override_crs: Option<&str>,
    z: u32,
    x: u32,
    y: u32,
) -> Result<Option<Vec<u8>>, String> {
    let buffer_fraction = MVT_BUFFER as f64 / MVT_EXTENT as f64;
    let bbox = tile_bounds_wgs84(z, x, y, buffer_fraction);

    #[cfg(feature = "native-duckdb")]
    {
        let path_str = crate::local_files::canonical_local_path_string(canonical)?;
        let (layer_name, features) = crate::native_duckdb::query_native_vector_tile_features(
            path_str,
            layer.map(str::to_string),
            override_crs.map(str::to_string),
            bbox,
            MAX_FEATURES_PER_TILE,
        )?;
        return encode_mvt_v2_tile(&layer_name, z, x, y, MVT_EXTENT, &features);
    }
    #[cfg(not(feature = "native-duckdb"))]
    {
        let is_gpkg = canonical
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("gpkg"))
            .unwrap_or(false);
        if is_gpkg {
            return global_gpkg_pool().render_tile_pbf(
                canonical,
                layer,
                override_crs,
                bbox,
                (z, x, y),
                MAX_FEATURES_PER_TILE,
            );
        }
        Err(
            "Streaming non-GeoPackage local vector files over local-vector:// requires a build with the native-duckdb feature."
                .to_string(),
        )
    }
}

/// Handle a `local-vector://` asynchronous Tauri custom URI scheme request.
pub(crate) fn handle_local_vector_protocol(
    app: AppHandle,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let allowed_origin = match validated_request_origin(&request) {
        Ok(origin) => origin,
        Err(error) => {
            responder.respond(error_response(StatusCode::FORBIDDEN, &error, None));
            return;
        }
    };
    if request.method() == tauri::http::Method::OPTIONS {
        responder.respond(cors_preflight_response(allowed_origin.as_deref()));
        return;
    }
    let uri = request.uri().to_string();

    tauri::async_runtime::spawn_blocking(move || {
        let origin_ref = allowed_origin.as_deref();
        let route = match parse_local_vector_uri(&uri) {
            Ok(route) => route,
            Err(error) => {
                responder.respond(error_response(StatusCode::BAD_REQUEST, &error, origin_ref));
                return;
            }
        };

        let raw_path = match &route {
            LocalVectorRoute::Tile { path, .. } | LocalVectorRoute::Metadata { path, .. } => {
                path.as_str()
            }
        };
        let canonical =
            match canonicalize_scoped_media_path(&app, raw_path, LOCAL_VECTOR_EXTENSIONS) {
                Ok(canonical) => canonical,
                Err(error) => {
                    responder.respond(error_response(StatusCode::FORBIDDEN, &error, origin_ref));
                    return;
                }
            };

        match route {
            LocalVectorRoute::Metadata {
                layer,
                override_crs,
                ..
            } => match read_tile_metadata_for_path(
                &canonical,
                layer.as_deref(),
                override_crs.as_deref(),
            ) {
                Ok(meta) => match serde_json::to_vec(&meta) {
                    Ok(body) => {
                        let resp = apply_cors_headers(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header(header::CONTENT_TYPE, "application/json")
                                .header(header::CONTENT_LENGTH, body.len().to_string()),
                            origin_ref,
                        )
                        .body(body)
                        .unwrap_or_else(|_| Response::new(Vec::new()));
                        responder.respond(resp);
                    }
                    Err(error) => responder.respond(error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &format!("Could not serialize vector metadata: {error}"),
                        origin_ref,
                    )),
                },
                Err(error) => responder.respond(error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &error,
                    origin_ref,
                )),
            },
            LocalVectorRoute::Tile {
                layer,
                override_crs,
                z,
                x,
                y,
                ..
            } => match read_tile_pbf_for_path(
                &canonical,
                layer.as_deref(),
                override_crs.as_deref(),
                z,
                x,
                y,
            ) {
                Ok(Some(pbf)) => {
                    let resp = apply_cors_headers(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, "application/vnd.mapbox-vector-tile")
                            .header(header::CONTENT_LENGTH, pbf.len().to_string()),
                        origin_ref,
                    )
                    .body(pbf)
                    .unwrap_or_else(|_| Response::new(Vec::new()));
                    responder.respond(resp);
                }
                Ok(None) => {
                    let resp = apply_cors_headers(
                        Response::builder().status(StatusCode::NO_CONTENT),
                        origin_ref,
                    )
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
                    responder.respond(resp);
                }
                Err(error) => responder.respond(error_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &error,
                    origin_ref,
                )),
            },
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wkb_point_le(x: f64, y: f64) -> Vec<u8> {
        let mut buf = Vec::with_capacity(21);
        buf.push(1); // little-endian
        buf.extend_from_slice(&1u32.to_le_bytes()); // Point
        buf.extend_from_slice(&x.to_le_bytes());
        buf.extend_from_slice(&y.to_le_bytes());
        buf
    }

    fn wkb_polygon_le(rings: &[Vec<(f64, f64)>]) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.push(1);
        buf.extend_from_slice(&3u32.to_le_bytes()); // Polygon
        buf.extend_from_slice(&(rings.len() as u32).to_le_bytes());
        for ring in rings {
            buf.extend_from_slice(&(ring.len() as u32).to_le_bytes());
            for &(x, y) in ring {
                buf.extend_from_slice(&x.to_le_bytes());
                buf.extend_from_slice(&y.to_le_bytes());
            }
        }
        buf
    }

    fn wrap_gpkg_wkb(wkb: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + wkb.len());
        out.extend_from_slice(b"GP");
        out.push(0); // version
        out.push(1); // little-endian, no envelope
        out.extend_from_slice(&4326i32.to_le_bytes());
        out.extend_from_slice(wkb);
        out
    }

    #[test]
    fn parses_tile_and_metadata_uris() {
        let tile = parse_local_vector_uri(
            "local-vector://localhost/tile/4/3/5.pbf?path=%2Fdata%2Fbuildings.parquet&layer=main",
        )
        .expect("tile URI should parse");
        assert_eq!(
            tile,
            LocalVectorRoute::Tile {
                path: "/data/buildings.parquet".to_string(),
                layer: Some("main".to_string()),
                override_crs: None,
                z: 4,
                x: 3,
                y: 5,
            }
        );

        let meta = parse_local_vector_uri(
            "http://local-vector.localhost/metadata?path=C%3A%5Cdata%5Croads.gpkg&crs=EPSG%3A3857",
        )
        .expect("metadata URI should parse");
        assert_eq!(
            meta,
            LocalVectorRoute::Metadata {
                path: "C:\\data\\roads.gpkg".to_string(),
                layer: None,
                override_crs: Some("EPSG:3857".to_string()),
            }
        );

        assert!(
            parse_local_vector_uri("local-vector://localhost/tile/2/4/0.pbf?path=/a.gpkg").is_err()
        );
        assert!(parse_local_vector_uri("local-vector://localhost/unknown?path=/a.gpkg").is_err());
    }

    #[test]
    fn decodes_gpkg_wkb_and_encodes_mvt_v2_tile() {
        let gpkg_pt = wrap_gpkg_wkb(&wkb_point_le(-122.4, 37.8));
        assert_eq!(
            decode_wkb_geometry(&gpkg_pt).unwrap(),
            Some(DecodedGeometry::Point(-122.4, 37.8))
        );

        let poly_wkb = wkb_polygon_le(&[vec![
            (-122.5, 37.7),
            (-122.3, 37.7),
            (-122.3, 37.9),
            (-122.5, 37.9),
            (-122.5, 37.7),
        ]]);

        let features = vec![
            NativeTileFeature {
                id: Some(1),
                wkb: gpkg_pt,
                properties: vec![
                    (
                        "name".to_string(),
                        NativeTileValue::String("SF".to_string()),
                    ),
                    ("pop".to_string(), NativeTileValue::Int(800_000)),
                    ("active".to_string(), NativeTileValue::Bool(true)),
                ],
            },
            NativeTileFeature {
                id: Some(2),
                wkb: poly_wkb,
                properties: vec![("area".to_string(), NativeTileValue::Double(121.4))],
            },
        ];

        let pbf = encode_mvt_v2_tile("cities", 0, 0, 0, MVT_EXTENT, &features)
            .expect("MVT encoding should succeed")
            .expect("tile should be non-empty");
        // Verify MVT Tile field 3 (wire type 2 => 0x1a) and layer name bytes are present.
        assert_eq!(pbf[0], 0x1a);
        assert!(pbf.windows(6).any(|w| w == b"cities"));
        assert!(pbf.windows(2).any(|w| w == b"SF"));
    }

    #[test]
    fn reads_sqlite_geopackage_with_rtree_spatial_index_and_streams_mvt() {
        let tmp = std::env::temp_dir().join(format!(
            "geolibre-local-vector-test-{}.gpkg",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        {
            let conn = Connection::open(&tmp).expect("create gpkg");
            conn.execute_batch(
                "CREATE TABLE gpkg_contents (
                    table_name TEXT NOT NULL PRIMARY KEY,
                    data_type TEXT NOT NULL,
                    min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                    srs_id INTEGER
                 );
                 CREATE TABLE gpkg_geometry_columns (
                    table_name TEXT NOT NULL,
                    column_name TEXT NOT NULL,
                    geometry_type_name TEXT NOT NULL,
                    srs_id INTEGER NOT NULL
                 );
                 CREATE TABLE airports (
                    fid INTEGER PRIMARY KEY,
                    geom BLOB,
                    code TEXT,
                    elev_ft INTEGER
                 );
                 CREATE TABLE rtree_airports_geom (
                    id INTEGER PRIMARY KEY,
                    minx REAL, maxx REAL, miny REAL, maxy REAL
                 );
                 INSERT INTO gpkg_contents VALUES ('airports', 'features', -122.4, 33.9, -73.8, 40.7, 4326);
                 INSERT INTO gpkg_geometry_columns VALUES ('airports', 'geom', 'POINT', 4326);",
            )
            .expect("init gpkg schema");

            let sfo = wrap_gpkg_wkb(&wkb_point_le(-122.375, 37.619));
            let jfk = wrap_gpkg_wkb(&wkb_point_le(-73.779, 40.641));
            conn.execute(
                "INSERT INTO airports (fid, geom, code, elev_ft) VALUES (1, ?1, 'SFO', 13), (2, ?2, 'JFK', 13)",
                params![sfo, jfk],
            )
            .expect("insert airports");
            conn.execute(
                "INSERT INTO rtree_airports_geom (id, minx, maxx, miny, maxy) VALUES \
                 (1, -122.375, -122.375, 37.619, 37.619), \
                 (2, -73.779, -73.779, 40.641, 40.641)",
                [],
            )
            .expect("insert rtree");
        }

        let meta = read_gpkg_metadata(&tmp, None, None).expect("metadata read");
        assert_eq!(meta.layer_name, "airports");
        assert_eq!(meta.feature_count, 2);
        assert_eq!(meta.geometry_type.as_deref(), Some("POINT"));
        assert_eq!(meta.fields, vec!["fid", "code", "elev_ft"]);

        // Reject unsupported CRS override consistently on metadata and tile paths.
        assert!(read_gpkg_metadata(&tmp, None, Some("EPSG:3857")).is_err());

        // Query a z=4 tile over California (x=2, y=6): should match ONLY SFO via R-tree!
        let ca_bbox = tile_bounds_wgs84(4, 2, 6, 64.0 / 4096.0);
        let (layer_name, feats) =
            query_gpkg_tile_features(&tmp, None, None, ca_bbox, Some((4, 2, 6)), 1000)
                .expect("tile query");
        assert_eq!(layer_name, "airports");
        assert_eq!(feats.len(), 1);
        assert_eq!(feats[0].id, Some(1));
        assert!(feats[0]
            .properties
            .iter()
            .any(|(k, v)| k == "code" && v == &NativeTileValue::String("SFO".to_string())));

        let direct_pbf = encode_mvt_v2_tile(&layer_name, 4, 2, 6, MVT_EXTENT, &feats)
            .expect("direct sqlite pbf render")
            .expect("non-empty CA tile");
        assert!(direct_pbf.windows(3).any(|w| w == b"SFO"));
        assert!(!direct_pbf.windows(3).any(|w| w == b"JFK"));

        #[cfg(not(feature = "native-duckdb"))]
        {
            let pbf = read_tile_pbf_for_path(&tmp, None, None, 4, 2, 6)
                .expect("pbf render")
                .expect("non-empty CA tile");
            assert!(pbf.windows(3).any(|w| w == b"SFO"));
            assert!(!pbf.windows(3).any(|w| w == b"JFK"));
        }

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn filters_unindexed_geopackage_beyond_feature_cap_and_rejects_projected_srid() {
        let tmp = std::env::temp_dir().join(format!(
            "geolibre-local-vector-unindexed-{}.gpkg",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        {
            let conn = Connection::open(&tmp).expect("create gpkg");
            conn.execute_batch(
                "CREATE TABLE gpkg_contents (
                    table_name TEXT NOT NULL PRIMARY KEY,
                    data_type TEXT NOT NULL,
                    min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                    srs_id INTEGER
                 );
                 CREATE TABLE gpkg_geometry_columns (
                    table_name TEXT NOT NULL,
                    column_name TEXT NOT NULL,
                    geometry_type_name TEXT NOT NULL,
                    srs_id INTEGER NOT NULL
                 );
                 CREATE TABLE sites (
                    fid INTEGER PRIMARY KEY,
                    rowid INTEGER,
                    geom BLOB,
                    label TEXT
                 );
                 CREATE TABLE projected_sites (
                    fid INTEGER PRIMARY KEY,
                    geom BLOB
                 );
                 INSERT INTO gpkg_contents VALUES ('sites', 'features', -123.0, 35.0, -70.0, 42.0, 4326);
                 INSERT INTO gpkg_geometry_columns VALUES ('sites', 'geom', 'POINT', 4326);
                 INSERT INTO gpkg_contents VALUES ('projected_sites', 'features', 0, 0, 1000, 1000, 3857);
                 INSERT INTO gpkg_geometry_columns VALUES ('projected_sites', 'geom', 'POINT', 3857);",
            )
            .expect("init schema");

            // Insert 5 East Coast points first, then 1 California point at fid=6.
            for fid in 1..=5 {
                let ny = wrap_gpkg_wkb(&wkb_point_le(-73.9, 40.7));
                conn.execute(
                    "INSERT INTO sites (fid, rowid, geom, label) VALUES (?1, 999, ?2, 'NYC')",
                    params![fid, ny],
                )
                .expect("insert NYC");
            }
            let sfo = wrap_gpkg_wkb(&wkb_point_le(-122.375, 37.619));
            conn.execute(
                "INSERT INTO sites (fid, rowid, geom, label) VALUES (6, 888, ?1, 'SFO')",
                params![sfo],
            )
            .expect("insert SFO");
        }

        // Projected SRID 3857 must be rejected consistently at metadata time.
        assert!(read_gpkg_metadata(&tmp, Some("projected_sites"), None).is_err());

        // Even with max_features = 2 (< 5), scanning unindexed rows must find fid=6 in California.
        let ca_bbox = tile_bounds_wgs84(4, 2, 6, 64.0 / 4096.0);
        let (_, feats) =
            query_gpkg_tile_features(&tmp, Some("sites"), None, ca_bbox, Some((4, 2, 6)), 2)
                .expect("unindexed");
        assert_eq!(feats.len(), 1);
        assert_eq!(feats[0].id, Some(6));
        assert!(feats[0]
            .properties
            .iter()
            .any(|(k, v)| k == "label" && v == &NativeTileValue::String("SFO".to_string())));

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn clips_lines_and_polygons_handles_geometry_collection_and_skips_malformed_wkb() {
        // Long line at z=16 crossing tile (32768, 32768) from (0, 0) to (1, 0):
        // clipped vertices must stay strictly within [-MVT_BUFFER, MVT_EXTENT + MVT_BUFFER].
        let p0 = project_to_tile(0.0, 0.0, 16, 32768, 32768, MVT_EXTENT);
        let p1 = project_to_tile(1.0, 0.0, 16, 32768, 32768, MVT_EXTENT);
        assert!(p1.0 > MVT_EXTENT * 10);
        let clipped_lines = clip_polyline_to_rect(&[p0, p1], -MVT_BUFFER, MVT_EXTENT + MVT_BUFFER);
        assert_eq!(clipped_lines.len(), 1);
        for &(cx, cy) in &clipped_lines[0] {
            assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cx));
            assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cy));
        }

        // Huge polygon extending well outside tile bounds clips cleanly into the buffered tile.
        let huge_ring = vec![
            (-100_000, -100_000),
            (100_000, -100_000),
            (100_000, 100_000),
            (-100_000, 100_000),
        ];
        let clipped_ring = clip_ring_to_rect(&huge_ring, -MVT_BUFFER, MVT_EXTENT + MVT_BUFFER);
        assert!(clipped_ring.len() >= 4);
        for &(cx, cy) in &clipped_ring {
            assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cx));
            assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cy));
        }

        // Degenerate exterior ring must NOT emit its interior hole.
        let bad_poly = vec![vec![
            vec![(10, 10), (10, 10), (10, 10)], // zero-area exterior
            vec![(100, 100), (200, 100), (200, 200), (100, 200)], // valid hole
        ]];
        assert!(encode_polygon_commands(&bad_poly).is_empty());

        // GeometryCollection containing a point + a malformed feature in the same tile:
        // malformed feature is skipped without failing the tile, and GeometryCollection member encodes.
        let mut gc_wkb = Vec::new();
        gc_wkb.push(1);
        gc_wkb.extend_from_slice(&7u32.to_le_bytes()); // GeometryCollection
        gc_wkb.extend_from_slice(&1u32.to_le_bytes());
        gc_wkb.extend_from_slice(&wkb_point_le(0.0, 0.0));

        let feats = vec![
            NativeTileFeature {
                id: Some(1),
                wkb: vec![0xFF, 0x00, 0x01], // malformed WKB
                properties: vec![(
                    "tag".to_string(),
                    NativeTileValue::String("bad".to_string()),
                )],
            },
            NativeTileFeature {
                id: Some(2),
                wkb: gc_wkb,
                properties: vec![(
                    "tag".to_string(),
                    NativeTileValue::String("okgc".to_string()),
                )],
            },
        ];
        let pbf = encode_mvt_v2_tile("mixed", 0, 0, 0, MVT_EXTENT, &feats)
            .expect("malformed feature must not fail tile")
            .expect("GeometryCollection member must be encoded");
        assert!(pbf.windows(4).any(|w| w == b"okgc"));
        assert!(!pbf.windows(3).any(|w| w == b"bad"));
    }

    #[test]
    fn pooled_gpkg_caches_metadata_evicts_lru_invalidates_on_file_change_and_matches_single_pass_mvt(
    ) {
        let p1 = std::env::temp_dir().join(format!(
            "geolibre-local-vector-pool-1-{}.gpkg",
            std::process::id()
        ));
        let p2 = std::env::temp_dir().join(format!(
            "geolibre-local-vector-pool-2-{}.gpkg",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&p1);
        let _ = std::fs::remove_file(&p2);

        let create_gpkg = |path: &Path, label: &str, count: usize| {
            let conn = Connection::open(path).expect("create gpkg");
            conn.execute_batch(
                "CREATE TABLE gpkg_contents (
                    table_name TEXT NOT NULL PRIMARY KEY,
                    data_type TEXT NOT NULL,
                    min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                    srs_id INTEGER
                 );
                 CREATE TABLE gpkg_geometry_columns (
                    table_name TEXT NOT NULL,
                    column_name TEXT NOT NULL,
                    geometry_type_name TEXT NOT NULL,
                    srs_id INTEGER NOT NULL
                 );
                 CREATE TABLE parcels (
                    fid INTEGER PRIMARY KEY,
                    geom BLOB,
                    kind TEXT,
                    area DOUBLE
                 );
                 CREATE TABLE rtree_parcels_geom (
                    id INTEGER PRIMARY KEY,
                    minx REAL, maxx REAL, miny REAL, maxy REAL
                 );
                 INSERT INTO gpkg_contents VALUES ('parcels', 'features', -122.5, 37.5, -122.0, 38.0, 4326);
                 INSERT INTO gpkg_geometry_columns VALUES ('parcels', 'geom', 'POLYGON', 4326);",
            )
            .expect("init schema");
            for i in 1..=count {
                let lon = -122.45 + (i as f64) * 0.001;
                let lat = 37.65 + ((i % 20) as f64) * 0.001;
                let poly = wrap_gpkg_wkb(&wkb_polygon_le(&[vec![
                    (lon, lat),
                    (lon + 0.0008, lat),
                    (lon + 0.0008, lat + 0.0008),
                    (lon, lat + 0.0008),
                    (lon, lat),
                ]]));
                conn.execute(
                    "INSERT INTO parcels (fid, geom, kind, area) VALUES (?1, ?2, ?3, ?4)",
                    params![i as i64, poly, label, (i as f64) * 1.5],
                )
                .expect("insert parcel");
                conn.execute(
                    "INSERT INTO rtree_parcels_geom (id, minx, maxx, miny, maxy) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![i as i64, lon, lon + 0.0008, lat, lat + 0.0008],
                )
                .expect("insert rtree");
            }
        };

        create_gpkg(&p1, "alpha", 12);
        create_gpkg(&p2, "beta", 5);

        let pool = GpkgConnectionPool::with_capacity(1);
        let meta1 = pool.read_metadata(&p1, None, None).expect("meta1");
        assert_eq!(meta1.feature_count, 12);
        assert_eq!(pool.len(), 1);

        // Single-pass MVT output must match two-step query + encode byte-for-byte.
        let bbox = tile_bounds_wgs84(10, 163, 396, MVT_BUFFER as f64 / MVT_EXTENT as f64);
        let single_pass = pool
            .render_tile_pbf(&p1, None, None, bbox, (10, 163, 396), 1000)
            .expect("single-pass render")
            .expect("non-empty single-pass tile");
        let (layer_name, feats) = pool
            .query_tile_features(&p1, None, None, bbox, Some((10, 163, 396)), 1000)
            .expect("query features");
        let two_pass = encode_mvt_v2_tile(&layer_name, 10, 163, 396, MVT_EXTENT, &feats)
            .expect("two-pass encode")
            .expect("non-empty two-pass tile");
        assert_eq!(
            single_pass, two_pass,
            "single-pass MVT encoder must match two-pass output byte-for-byte"
        );
        assert!(single_pass.windows(5).any(|w| w == b"alpha"));

        // Modifying p1 on disk changes FileIdentity and invalidates cached connection + metadata.
        {
            let conn = Connection::open(&p1).expect("reopen p1 for write");
            let poly = wrap_gpkg_wkb(&wkb_polygon_le(&[vec![
                (-122.4, 37.7),
                (-122.39, 37.7),
                (-122.39, 37.71),
                (-122.4, 37.71),
                (-122.4, 37.7),
            ]]));
            conn.execute(
                "INSERT INTO parcels (fid, geom, kind, area) VALUES (99, ?1, 'updated', 99.0)",
                params![poly],
            )
            .expect("insert updated parcel");
            conn.execute(
                "INSERT INTO rtree_parcels_geom (id, minx, maxx, miny, maxy) VALUES (99, -122.4, -122.39, 37.7, 37.71)",
                [],
            )
            .expect("insert updated rtree");
        }
        let meta1_after = pool
            .read_metadata(&p1, None, None)
            .expect("meta1 after edit");
        assert_eq!(meta1_after.feature_count, 13);
        let tile_after = pool
            .render_tile_pbf(&p1, None, None, bbox, (10, 163, 396), 1000)
            .expect("render after edit")
            .expect("non-empty tile after edit");
        assert!(tile_after.windows(7).any(|w| w == b"updated"));

        // Capacity 1 evicts p1 when p2 is opened.
        let meta2 = pool.read_metadata(&p2, None, None).expect("meta2");
        assert_eq!(meta2.feature_count, 5);
        assert_eq!(pool.len(), 1);

        // Concurrent tile renders on the same GeoPackage execute in parallel
        // via per-file connection checkout and return identical MVT bytes.
        let shared_pool = Arc::new(GpkgConnectionPool::with_capacity(4));
        let expected_tile = shared_pool
            .render_tile_pbf(&p1, None, None, bbox, (10, 163, 396), 1000)
            .expect("seed render")
            .expect("non-empty tile");
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let pool = Arc::clone(&shared_pool);
                let path = p1.clone();
                let expected = expected_tile.clone();
                std::thread::spawn(move || {
                    for _ in 0..8 {
                        let rendered = pool
                            .render_tile_pbf(&path, None, None, bbox, (10, 163, 396), 1000)
                            .expect("concurrent render")
                            .expect("non-empty tile");
                        assert_eq!(rendered, expected);
                    }
                })
            })
            .collect();
        for handle in handles {
            handle
                .join()
                .expect("concurrent gpkg render thread panicked");
        }

        let _ = std::fs::remove_file(&p1);
        let _ = std::fs::remove_file(&p2);
    }

    #[test]
    #[ignore = "micro-benchmark: run with `cargo test --release --lib bench_pooled_single_pass_gpkg_vs_unpooled_two_pass -- --ignored --nocapture`"]
    fn bench_pooled_single_pass_gpkg_vs_unpooled_two_pass() {
        use std::time::Instant;

        let path = std::env::temp_dir().join(format!(
            "geolibre-local-vector-bench-{}.gpkg",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).expect("create bench gpkg");
            conn.execute_batch(
                "CREATE TABLE gpkg_contents (
                    table_name TEXT NOT NULL PRIMARY KEY,
                    data_type TEXT NOT NULL,
                    min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                    srs_id INTEGER
                 );
                 CREATE TABLE gpkg_geometry_columns (
                    table_name TEXT NOT NULL,
                    column_name TEXT NOT NULL,
                    geometry_type_name TEXT NOT NULL,
                    srs_id INTEGER NOT NULL
                 );
                 CREATE TABLE buildings (
                    fid INTEGER PRIMARY KEY,
                    geom BLOB,
                    landuse TEXT,
                    height DOUBLE,
                    levels INTEGER
                 );
                 CREATE TABLE rtree_buildings_geom (
                    id INTEGER PRIMARY KEY,
                    minx REAL, maxx REAL, miny REAL, maxy REAL
                 );
                 INSERT INTO gpkg_contents VALUES ('buildings', 'features', -122.5, 37.6, -122.3, 37.8, 4326);
                 INSERT INTO gpkg_geometry_columns VALUES ('buildings', 'geom', 'POLYGON', 4326);",
            )
            .expect("init bench schema");

            let landuses = ["residential", "commercial", "industrial", "park", "mixed"];
            let tx = conn.unchecked_transaction().expect("begin tx");
            {
                let mut ins_b = tx
                    .prepare(
                        "INSERT INTO buildings (fid, geom, landuse, height, levels) VALUES (?1, ?2, ?3, ?4, ?5)",
                    )
                    .unwrap();
                let mut ins_r = tx
                    .prepare(
                        "INSERT INTO rtree_buildings_geom (id, minx, maxx, miny, maxy) VALUES (?1, ?2, ?3, ?4, ?5)",
                    )
                    .unwrap();
                for i in 0..2000usize {
                    let gx = (i % 50) as f64;
                    let gy = (i / 50) as f64;
                    let lon = -122.48 + gx * 0.003;
                    let lat = 37.65 + gy * 0.003;
                    let r = 0.0012;
                    // 12-vertex outer ring + 5-vertex hole to exercise real polygon clipping.
                    let outer: Vec<(f64, f64)> = (0..12)
                        .map(|k| {
                            let angle = (k as f64) * (2.0 * PI / 12.0);
                            (lon + r * angle.cos(), lat + r * angle.sin())
                        })
                        .chain(std::iter::once((lon + r, lat)))
                        .collect();
                    let hole = vec![
                        (lon - r * 0.3, lat - r * 0.3),
                        (lon - r * 0.3, lat + r * 0.3),
                        (lon + r * 0.3, lat + r * 0.3),
                        (lon + r * 0.3, lat - r * 0.3),
                        (lon - r * 0.3, lat - r * 0.3),
                    ];
                    let wkb = wrap_gpkg_wkb(&wkb_polygon_le(&[outer, hole]));
                    let fid = (i + 1) as i64;
                    ins_b
                        .execute(params![
                            fid,
                            wkb,
                            landuses[i % landuses.len()],
                            10.0 + (i % 30) as f64,
                            (1 + i % 10) as i64
                        ])
                        .unwrap();
                    ins_r
                        .execute(params![fid, lon - r, lon + r, lat - r, lat + r])
                        .unwrap();
                }
            }
            tx.commit().expect("commit bench gpkg");
        }

        let tiles = [
            (12u32, 654u32, 1584u32),
            (12, 655, 1584),
            (12, 654, 1585),
            (12, 655, 1585),
            (13, 1309, 3169),
            (13, 1310, 3169),
            (13, 1309, 3170),
            (13, 1310, 3170),
        ];
        let rounds = 8usize;

        // Direct merge-base baseline (no pool or reaper thread): open SQLite,
        // discover layer/schema/R-tree, prepare SQL, filter renderable features
        // (pass 1), then encode MVT (pass 2) on every tile.
        let render_unpooled_two_pass = |p: &Path, z: u32, x: u32, y: u32| -> Option<Vec<u8>> {
            let bbox = tile_bounds_wgs84(z, x, y, MVT_BUFFER as f64 / MVT_EXTENT as f64);
            let conn = open_gpkg_readonly(p).unwrap();
            let info = resolve_gpkg_layer(&conn, None).unwrap();
            validate_gpkg_sqlite_crs(&info.table_name, info.srs_id, None).unwrap();
            let (prop_cols, pk_col) =
                list_gpkg_schema(&conn, &info.table_name, &info.geom_column).unwrap();
            let rtree = gpkg_rtree_table(&conn, &info.table_name, &info.geom_column);
            let sql = build_gpkg_tile_sql(&info, &prop_cols, pk_col.as_deref(), rtree.as_deref());
            let mut stmt = conn.prepare(&sql).unwrap();
            let mut rows = stmt
                .query(params![bbox[0], bbox[2], bbox[1], bbox[3]])
                .unwrap();
            let mut feats = Vec::new();
            while let Some(row) = rows.next().unwrap() {
                let rowid: i64 = row.get(0).unwrap_or(0);
                let wkb: Vec<u8> = match row.get(1) {
                    Ok(bytes) => bytes,
                    Err(_) => continue,
                };
                let Ok(Some(decoded)) = decode_wkb_geometry(&wkb) else {
                    continue;
                };
                if !decoded_geometry_is_renderable(decoded, z, x, y, MVT_EXTENT) {
                    continue;
                }
                let properties = extract_gpkg_row_properties(row, &prop_cols);
                feats.push(NativeTileFeature {
                    id: u64::try_from(rowid).ok(),
                    wkb,
                    properties,
                });
            }
            encode_mvt_v2_tile(&info.table_name, z, x, y, MVT_EXTENT, &feats).unwrap()
        };

        let unpooled_start = Instant::now();
        let mut baseline_outputs = Vec::with_capacity(tiles.len());
        for round in 0..rounds {
            for &(z, x, y) in &tiles {
                let pbf = render_unpooled_two_pass(&path, z, x, y);
                if round == 0 {
                    baseline_outputs.push(pbf);
                }
            }
        }
        let baseline_elapsed = unpooled_start.elapsed();

        // Optimized: pooled connection + cached layer metadata + prepared statement + single-pass MVT.
        let pool = GpkgConnectionPool::with_capacity(4);
        let opt_start = Instant::now();
        for round in 0..rounds {
            for (idx, &(z, x, y)) in tiles.iter().enumerate() {
                let bbox = tile_bounds_wgs84(z, x, y, MVT_BUFFER as f64 / MVT_EXTENT as f64);
                let pbf = pool
                    .render_tile_pbf(&path, None, None, bbox, (z, x, y), 50_000)
                    .unwrap();
                if round == 0 {
                    assert_eq!(pbf, baseline_outputs[idx]);
                }
            }
        }
        let opt_elapsed = opt_start.elapsed();

        let total_tiles = (tiles.len() * rounds) as f64;
        let baseline_ms = baseline_elapsed.as_secs_f64() * 1000.0;
        let opt_ms = opt_elapsed.as_secs_f64() * 1000.0;
        eprintln!(
            "GPKG MVT bench (1T, {} tiles, 2000 polygons w/ holes): before={:.2}ms ({:.3}ms/tile), after={:.2}ms ({:.3}ms/tile), speedup={:.2}x",
            tiles.len() * rounds,
            baseline_ms,
            baseline_ms / total_tiles,
            opt_ms,
            opt_ms / total_tiles,
            baseline_ms / opt_ms.max(0.001)
        );

        // Multi-threaded comparison (4 threads): unpooled two-pass vs pooled parallel checkout.
        let mt_rounds = 4usize;
        let mt_base_start = Instant::now();
        let base_handles: Vec<_> = (0..4usize)
            .map(|_| {
                let p = path.clone();
                std::thread::spawn(move || {
                    for _ in 0..mt_rounds {
                        for &(z, x, y) in &tiles {
                            let _ = render_unpooled_two_pass(&p, z, x, y);
                        }
                    }
                })
            })
            .collect();
        for h in base_handles {
            h.join().unwrap();
        }
        let mt_base_ms = mt_base_start.elapsed().as_secs_f64() * 1000.0;

        let shared_pool = Arc::new(GpkgConnectionPool::with_capacity(4));
        let mt_opt_start = Instant::now();
        let opt_handles: Vec<_> = (0..4usize)
            .map(|_| {
                let p = path.clone();
                let pool = Arc::clone(&shared_pool);
                std::thread::spawn(move || {
                    for _ in 0..mt_rounds {
                        for &(z, x, y) in &tiles {
                            let bbox =
                                tile_bounds_wgs84(z, x, y, MVT_BUFFER as f64 / MVT_EXTENT as f64);
                            let _ = pool
                                .render_tile_pbf(&p, None, None, bbox, (z, x, y), 50_000)
                                .unwrap();
                        }
                    }
                })
            })
            .collect();
        for h in opt_handles {
            h.join().unwrap();
        }
        let mt_opt_ms = mt_opt_start.elapsed().as_secs_f64() * 1000.0;
        let mt_total = (4 * mt_rounds * tiles.len()) as f64;
        eprintln!(
            "GPKG MVT bench (4T parallel, {} tiles): before={:.2}ms ({:.3}ms/tile), after={:.2}ms ({:.3}ms/tile), speedup={:.2}x",
            4 * mt_rounds * tiles.len(),
            mt_base_ms,
            mt_base_ms / mt_total,
            mt_opt_ms,
            mt_opt_ms / mt_total,
            mt_base_ms / mt_opt_ms.max(0.001)
        );
        let _ = std::fs::remove_file(&path);
    }
}
