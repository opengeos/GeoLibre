//! URI route parsing and Web Mercator tile bounds calculation for `local-vector://`.

use super::cache::MAX_GENERATION;
use crate::local_media_protocol::query_param_path;
use std::f64::consts::PI;

/// Parsed route of a `local-vector://` request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalVectorRoute {
    Tile {
        path: String,
        layer: Option<String>,
        override_crs: Option<String>,
        generation: Option<u64>,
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
            let generation = match url
                .query_pairs()
                .find(|(k, _)| k == "gen")
                .map(|(_, v)| v.into_owned())
                .filter(|v| !v.trim().is_empty())
            {
                Some(raw) => {
                    let parsed = raw
                        .trim()
                        .parse::<u64>()
                        .map_err(|_| "Invalid gen query parameter".to_string())?;
                    if parsed > MAX_GENERATION {
                        return Err(
                            "Invalid gen query parameter: exceeds maximum supported generation"
                                .to_string(),
                        );
                    }
                    Some(parsed)
                }
                None => None,
            };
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
                generation,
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
