//! Unified `local-vector://` query dispatch (GeoPackage SQLite R-tree fast path
//! first, with DuckDB Spatial fallback), bounded LRU gzip tile cache,
//! generation-based cancellation, and Tauri custom URI scheme handler.

use super::cache::{
    global_cancel_registry, global_tile_cache, CachedVectorTile, TileCancelContext,
    TileFileIdentity, TileQueryError, VectorTileCacheKey,
};
use super::gpkg::{global_gpkg_pool, GpkgFastPathError};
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

pub(super) fn is_gpkg_path(canonical: &Path) -> bool {
    canonical
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("gpkg"))
}

// ---------------------------------------------------------------------------
// Unified query dispatch (GeoPackage SQLite R-tree fast path -> DuckDB fallback)
// ---------------------------------------------------------------------------

pub(super) fn read_tile_metadata_for_path(
    canonical: &Path,
    layer: Option<&str>,
    override_crs: Option<&str>,
) -> Result<NativeVectorTileMetadata, String> {
    if is_gpkg_path(canonical) {
        match global_gpkg_pool().read_metadata_fast_path(canonical, layer, override_crs) {
            Ok(meta) => return Ok(meta),
            Err(GpkgFastPathError::FallbackToDuckDb(msg)) => {
                #[cfg(feature = "native-duckdb")]
                {
                    let _ = msg;
                    let path_str = crate::local_files::canonical_local_path_string(canonical)?;
                    return crate::native_duckdb::read_native_vector_tile_metadata(
                        path_str,
                        layer.map(str::to_string),
                        override_crs.map(str::to_string),
                    );
                }
                #[cfg(not(feature = "native-duckdb"))]
                {
                    return Err(msg);
                }
            }
            Err(other) => return Err(other.into_message()),
        }
    }

    #[cfg(feature = "native-duckdb")]
    {
        let path_str = crate::local_files::canonical_local_path_string(canonical)?;
        crate::native_duckdb::read_native_vector_tile_metadata(
            path_str,
            layer.map(str::to_string),
            override_crs.map(str::to_string),
        )
    }
    #[cfg(not(feature = "native-duckdb"))]
    {
        Err(
            "Streaming non-GeoPackage local vector files over local-vector:// requires a build with the native-duckdb feature."
                .to_string(),
        )
    }
}

pub(super) fn render_tile_uncached(
    canonical: &Path,
    layer: Option<&str>,
    override_crs: Option<&str>,
    z: u32,
    x: u32,
    y: u32,
    cancel_ctx: Option<TileCancelContext<'_>>,
) -> Result<Option<Vec<u8>>, TileQueryError> {
    if cancel_ctx.is_some_and(|ctx| ctx.is_stale()) {
        return Err(TileQueryError::Cancelled);
    }

    let buffer_fraction = MVT_BUFFER as f64 / MVT_EXTENT as f64;
    let bbox = tile_bounds_wgs84(z, x, y, buffer_fraction);

    if is_gpkg_path(canonical) {
        match global_gpkg_pool().render_tile_pbf_fast_path(
            canonical,
            layer,
            override_crs,
            bbox,
            (z, x, y),
            MAX_FEATURES_PER_TILE,
            cancel_ctx,
        ) {
            Ok(pbf) => return Ok(pbf),
            Err(GpkgFastPathError::Cancelled) => return Err(TileQueryError::Cancelled),
            Err(GpkgFastPathError::FallbackToDuckDb(msg)) => {
                #[cfg(feature = "native-duckdb")]
                {
                    let _ = msg;
                    let path_str = crate::local_files::canonical_local_path_string(canonical)
                        .map_err(TileQueryError::Failed)?;
                    return crate::native_duckdb::render_native_vector_tile_pbf(
                        path_str,
                        layer.map(str::to_string),
                        override_crs.map(str::to_string),
                        bbox,
                        (z, x, y),
                        MAX_FEATURES_PER_TILE,
                        cancel_ctx,
                    );
                }
                #[cfg(not(feature = "native-duckdb"))]
                {
                    return Err(TileQueryError::Failed(msg));
                }
            }
            Err(other) => return Err(other.into_tile_error()),
        }
    }

    #[cfg(feature = "native-duckdb")]
    {
        let path_str = crate::local_files::canonical_local_path_string(canonical)
            .map_err(TileQueryError::Failed)?;
        crate::native_duckdb::render_native_vector_tile_pbf(
            path_str,
            layer.map(str::to_string),
            override_crs.map(str::to_string),
            bbox,
            (z, x, y),
            MAX_FEATURES_PER_TILE,
            cancel_ctx,
        )
    }
    #[cfg(not(feature = "native-duckdb"))]
    {
        Err(TileQueryError::Failed(
            "Streaming non-GeoPackage local vector files over local-vector:// requires a build with the native-duckdb feature."
                .to_string(),
        ))
    }
}

pub(super) fn read_cached_tile_for_path(
    canonical: &Path,
    layer: Option<&str>,
    override_crs: Option<&str>,
    z: u32,
    x: u32,
    y: u32,
    cancel_ctx: Option<TileCancelContext<'_>>,
) -> Result<CachedVectorTile, TileQueryError> {
    let file_identity = TileFileIdentity::from_path(canonical).map_err(TileQueryError::Failed)?;
    let key = VectorTileCacheKey {
        canonical_path: canonical.to_path_buf(),
        file_identity,
        layer: layer.map(str::to_string),
        override_crs: override_crs.map(str::to_string),
        z,
        x,
        y,
    };
    global_tile_cache().get_or_render(key, cancel_ctx, || {
        render_tile_uncached(canonical, layer, override_crs, z, x, y, cancel_ctx)
    })
}

#[cfg(test)]
pub(super) fn read_tile_pbf_for_path(
    canonical: &Path,
    layer: Option<&str>,
    override_crs: Option<&str>,
    z: u32,
    x: u32,
    y: u32,
) -> Result<Option<Vec<u8>>, String> {
    let cached = read_cached_tile_for_path(canonical, layer, override_crs, z, x, y, None)
        .map_err(TileQueryError::into_message)?;
    cached.decompress()
}

/// Parse an HTTP `Accept-Encoding` header to determine whether `gzip` is accepted
/// with a positive q-value.
pub(super) fn header_accepts_gzip(header_value: Option<&str>) -> bool {
    let Some(raw) = header_value else {
        return false;
    };
    for part in raw.split(',') {
        let mut tokens = part.split(';');
        let Some(encoding) = tokens.next().map(str::trim) else {
            continue;
        };
        if !encoding.eq_ignore_ascii_case("gzip") && !encoding.eq_ignore_ascii_case("x-gzip") {
            continue;
        }
        let mut q = 1.0f32;
        for param in tokens {
            if let Some((k, v)) = param.split_once('=') {
                if k.trim().eq_ignore_ascii_case("q") {
                    if let Ok(parsed) = v.trim().parse::<f32>() {
                        q = parsed;
                    }
                }
            }
        }
        if q > 0.0 {
            return true;
        }
    }
    false
}

/// Determine whether the WebView transport can transparently decode a
/// `Content-Encoding: gzip` response.
///
/// Tauri serves custom schemes over `http://local-vector.localhost` on Windows
/// and Android (where the browser HTTP stack auto-decompresses gzip), whereas
/// macOS/Linux/iOS use custom `local-vector://` URI handlers where WebKit does
/// not reliably auto-decompress `Content-Encoding: gzip`. On those transports
/// we decompress from the gzip cache before responding.
pub(super) fn request_accepts_gzip(request: &Request<Vec<u8>>) -> bool {
    let is_http_transport = matches!(request.uri().scheme_str(), Some("http" | "https"));
    if !is_http_transport {
        return false;
    }
    header_accepts_gzip(
        request
            .headers()
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok()),
    )
}

/// Build the HTTP response for a rendered/cached MVT tile.
///
/// Note on memory/CPU trade-off: Tauri's `UriSchemeResponder::respond` takes an
/// owned `http::Response<Vec<u8>>`, so responses always materialize a `Vec<u8>`.
/// Storing cached tiles gzip-compressed in RAM cuts cache memory ~4-6x across
/// all platforms; HTTP transports (`http://local-vector.localhost`) serve the
/// compressed payload directly with `Content-Encoding: gzip` while custom-scheme
/// WebKit transports decompress on hit.
pub(super) fn build_tile_http_response(
    tile: &CachedVectorTile,
    serve_gzip: bool,
    is_http_transport: bool,
    origin_ref: Option<&str>,
) -> Response<Vec<u8>> {
    let apply_tile_headers = |mut builder: tauri::http::response::Builder,
                              vary_accept_encoding: bool| {
        if let Some(origin) = origin_ref {
            builder = builder.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
            if vary_accept_encoding {
                builder = builder.header(header::VARY, "Origin, Accept-Encoding");
            } else {
                builder = builder.header(header::VARY, "Origin");
            }
        } else if vary_accept_encoding {
            builder = builder.header(header::VARY, "Accept-Encoding");
        }
        builder
    };

    match tile {
        CachedVectorTile::Empty => apply_cors_headers(
            Response::builder().status(StatusCode::NO_CONTENT),
            origin_ref,
        )
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new())),
        CachedVectorTile::Gzipped(_) if serve_gzip => {
            let gz_bytes = tile.gzip_bytes().unwrap_or(&[]).to_vec();
            let builder = apply_tile_headers(
                Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/vnd.mapbox-vector-tile")
                    .header(header::CONTENT_ENCODING, "gzip")
                    .header(header::CONTENT_LENGTH, gz_bytes.len().to_string()),
                true,
            );
            builder
                .body(gz_bytes)
                .unwrap_or_else(|_| Response::new(Vec::new()))
        }
        CachedVectorTile::Gzipped(_) | CachedVectorTile::RawUncached(_) => {
            match tile.decompress() {
                Ok(Some(pbf)) => apply_tile_headers(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/vnd.mapbox-vector-tile")
                        .header(header::CONTENT_LENGTH, pbf.len().to_string()),
                    // Negotiable HTTP 200 responses must emit the same Vary header
                    // whether gzip or identity was chosen (RFC 9110).
                    is_http_transport,
                )
                .body(pbf)
                .unwrap_or_else(|_| Response::new(Vec::new())),
                Ok(None) => apply_cors_headers(
                    Response::builder().status(StatusCode::NO_CONTENT),
                    origin_ref,
                )
                .body(Vec::new())
                .unwrap_or_else(|_| Response::new(Vec::new())),
                Err(error) => error_response(StatusCode::INTERNAL_SERVER_ERROR, &error, origin_ref),
            }
        }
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
    let is_http_transport = matches!(request.uri().scheme_str(), Some("http" | "https"));
    let serve_gzip = request_accepts_gzip(&request);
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
                generation,
                z,
                x,
                y,
                ..
            } => {
                let registry = global_cancel_registry();
                let bound_generation = match registry.bind_request_generation(generation) {
                    Ok(gen) => gen,
                    Err(TileQueryError::Cancelled) => {
                        let resp = apply_cors_headers(
                            Response::builder()
                                .status(StatusCode::REQUEST_TIMEOUT)
                                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                                .header(header::CACHE_CONTROL, "no-store"),
                            origin_ref,
                        )
                        .body(b"Local vector tile request superseded".to_vec())
                        .unwrap_or_else(|_| Response::new(Vec::new()));
                        responder.respond(resp);
                        return;
                    }
                    Err(TileQueryError::Failed(error)) => {
                        responder.respond(error_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            &error,
                            origin_ref,
                        ));
                        return;
                    }
                };
                let cancel_ctx = TileCancelContext {
                    registry,
                    generation: bound_generation,
                };
                match read_cached_tile_for_path(
                    &canonical,
                    layer.as_deref(),
                    override_crs.as_deref(),
                    z,
                    x,
                    y,
                    Some(cancel_ctx),
                ) {
                    Ok(tile) => {
                        // Recheck generation after caching/compression finishes:
                        // keep the rendered tile in cache for newer generations,
                        // while signalling cancellation to the superseded request.
                        if cancel_ctx.is_stale() {
                            let resp = apply_cors_headers(
                                Response::builder()
                                    .status(StatusCode::REQUEST_TIMEOUT)
                                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                                    .header(header::CACHE_CONTROL, "no-store"),
                                origin_ref,
                            )
                            .body(b"Local vector tile request superseded".to_vec())
                            .unwrap_or_else(|_| Response::new(Vec::new()));
                            responder.respond(resp);
                        } else {
                            responder.respond(build_tile_http_response(
                                &tile,
                                serve_gzip,
                                is_http_transport,
                                origin_ref,
                            ));
                        }
                    }
                    Err(TileQueryError::Cancelled) => {
                        let resp = apply_cors_headers(
                            Response::builder()
                                .status(StatusCode::REQUEST_TIMEOUT)
                                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                                .header(header::CACHE_CONTROL, "no-store"),
                            origin_ref,
                        )
                        .body(b"Local vector tile query was cancelled".to_vec())
                        .unwrap_or_else(|_| Response::new(Vec::new()));
                        responder.respond(resp);
                    }
                    Err(TileQueryError::Failed(error)) => responder.respond(error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &error,
                        origin_ref,
                    )),
                }
            }
        }
    });
}
