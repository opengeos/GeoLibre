//! Unified `local-vector://` query dispatch (native DuckDB or GeoPackage SQLite)
//! and Tauri custom URI scheme handler.

#[cfg(not(feature = "native-duckdb"))]
use super::gpkg::{global_gpkg_pool, read_gpkg_metadata};
#[cfg(feature = "native-duckdb")]
use super::mvt::encode_mvt_v2_tile;
use super::uri::{parse_local_vector_uri, tile_bounds_wgs84, LocalVectorRoute};
use super::{
    NativeVectorTileMetadata, LOCAL_VECTOR_EXTENSIONS, MAX_FEATURES_PER_TILE, MVT_BUFFER,
    MVT_EXTENT,
};
use crate::local_media_protocol::{
    apply_cors_headers, canonicalize_scoped_media_path, cors_preflight_response, error_response,
    validated_request_origin,
};
use std::path::Path;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::AppHandle;

// ---------------------------------------------------------------------------
// Unified query dispatch (native-duckdb -> GeoPackage SQLite fallback)
// ---------------------------------------------------------------------------

pub(super) fn read_tile_metadata_for_path(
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

pub(super) fn read_tile_pbf_for_path(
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
