"""Shared local dataset validation, loading, and inspection helpers.

Used by :mod:`geolibre.authoring` and thin MCP tool wrappers so format
detection, VRT rejection, CRS handling, size limits, and bounded metadata
extraction stay out of ``mcp/server.py``.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import math
import re
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from . import project as _project
from .cli import convert as _cli_convert

_logger = logging.getLogger(__name__)

_WGS84_CRS_ALIASES = frozenset(
    {
        "epsg:4326",
        "4326",
        "wgs84",
        "crs84",
        "ogc:crs84",
        "urn:ogc:def:crs:ogc:1.3:crs84",
        "urn:ogc:def:crs:epsg::4326",
        "urn:ogc:def:crs:epsg:6.6:4326",
    }
)

_VRT_ROOT_RE = re.compile(
    r"^<\s*(?:[a-z0-9_.-]+:)?(vrtdataset|ogrvrtdatasource)(?:[\s/>]|$)",
    re.IGNORECASE,
)

_MAX_CRS_LABEL_LEN = 256
_MAX_GEOMETRY_TYPE_LEN = 64
_MAX_GEOMETRY_TYPES = 32
_VRT_HEAD_BYTES = 65536

_STANDARD_GEOJSON_GEOMETRY_TYPES = frozenset(
    {
        "Point",
        "MultiPoint",
        "LineString",
        "MultiLineString",
        "Polygon",
        "MultiPolygon",
        "GeometryCollection",
    }
)

_GDAL_SAFE_OPTIONS: dict[str, str] = {
    "GDAL_SKIP": "VRT OGR_VRT",
    "OGR_SKIP": "OGR_VRT VRT",
    "GDAL_VRT_ENABLE_PYTHON": "NO",
    "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
    "GDAL_HTTP_MAX_RETRY": "0",
    "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".none",
}
_GDAL_ENV_LOCK = threading.RLock()


@contextlib.contextmanager
def safe_gdal_env() -> Iterator[None]:
    """Restrict GDAL driver/network options around vector and raster opens.

    Applies defense-in-depth config options through ``pyogrio`` (when
    installed) and ``rasterio.Env`` (when installed), restoring previous
    ``pyogrio`` values on exit and logging a warning if either hardening layer
    cannot be applied.
    """
    with _GDAL_ENV_LOCK, contextlib.ExitStack() as stack:
        try:
            import pyogrio  # type: ignore[import-untyped]

            previous = {k: pyogrio.get_gdal_config_option(k) for k in _GDAL_SAFE_OPTIONS}
            pyogrio.set_gdal_config_options(_GDAL_SAFE_OPTIONS)
            stack.callback(pyogrio.set_gdal_config_options, previous)
        except Exception as exc:
            _logger.warning("Could not apply pyogrio GDAL safety options: %s", exc)
        try:
            import rasterio  # type: ignore[import-untyped]

            stack.enter_context(rasterio.Env(**_GDAL_SAFE_OPTIONS))
        except Exception as exc:
            _logger.warning("Could not apply rasterio GDAL safety environment: %s", exc)
        yield


def _decode_xml_head(raw: bytes) -> str:
    """Decode leading bytes of a candidate XML file, handling UTF-8/UTF-16 BOMs."""
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="ignore")
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="ignore")
    if raw.startswith(b"\xef\xbb\xbf"):
        raw = raw[3:]
    return raw.decode("utf-8", errors="ignore")


def _skip_xml_prologue(text: str) -> str:
    """Skip XML whitespace, declarations, comments, processing instructions, and DOCTYPE."""
    pos = 0
    length = len(text)
    while pos < length:
        while pos < length and text[pos].isspace():
            pos += 1
        if pos >= length or text[pos] != "<":
            break
        if text.startswith("<!--", pos):
            end = text.find("-->", pos + 4)
            if end == -1:
                return ""
            pos = end + 3
            continue
        if text.startswith("<?", pos):
            end = text.find("?>", pos + 2)
            if end == -1:
                return ""
            pos = end + 2
            continue
        if text[pos : pos + 9].upper() == "<!DOCTYPE":
            pos += 9
            bracket_depth = 0
            in_quote: str | None = None
            while pos < length:
                ch = text[pos]
                if in_quote is not None:
                    if ch == in_quote:
                        in_quote = None
                elif ch in ('"', "'"):
                    in_quote = ch
                elif ch == "[":
                    bracket_depth += 1
                elif ch == "]" and bracket_depth > 0:
                    bracket_depth -= 1
                elif ch == ">" and bracket_depth == 0:
                    pos += 1
                    break
                pos += 1
            else:
                return ""
            continue
        break
    return text[pos:]


def reject_vrt_file(file: Path) -> None:
    """Reject GDAL/OGR VRT files by suffix or XML root element before GDAL opens them."""
    if file.suffix.lower() == ".vrt":
        raise ValueError(
            "VRT files are not allowed because they can reference external paths or remote URLs."
        )
    try:
        with file.open("rb") as head_fh:
            head_bytes = head_fh.read(_VRT_HEAD_BYTES)
    except OSError:
        return
    text = _decode_xml_head(head_bytes).lstrip()
    if not text and len(head_bytes) == _VRT_HEAD_BYTES:
        raise ValueError(
            "Leading whitespace exceeds the VRT probe window; the file type cannot be determined."
        )
    if not text.startswith("<"):
        return
    root = _skip_xml_prologue(text)
    if not root:
        raise ValueError(
            "XML prologue exceeds the VRT probe window or is incomplete; "
            "the file type cannot be determined."
        )
    if _VRT_ROOT_RE.match(root):
        raise ValueError(
            "VRT datasets are not allowed because they can reference external paths or remote URLs."
        )


def _geojson_declared_crs(fc: dict[str, Any]) -> str | None:
    """Extract an optional legacy GeoJSON ``crs`` name string if declared."""
    raw = fc.get("crs")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    if isinstance(raw, dict):
        props = raw.get("properties")
        if isinstance(props, dict):
            name = props.get("name") or props.get("code")
            if isinstance(name, str) and name.strip():
                return name.strip()
    return None


def _is_wgs84_crs(crs: str) -> bool:
    return crs.strip().lower() in _WGS84_CRS_ALIASES


def _bound_field_name(raw_name: Any, *, max_len: int = 128) -> tuple[str, bool]:
    """Return a bounded field name preserving uniqueness via a short hash suffix."""
    text = str(raw_name)
    if len(text) <= max_len:
        return text, False
    digest = hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:8]
    prefix_len = max(1, max_len - len(digest) - 4)
    return f"{text[:prefix_len]}...#{digest}", True


def _bound_crs_label(
    raw_crs: str | None, *, max_len: int = _MAX_CRS_LABEL_LEN
) -> tuple[str | None, bool]:
    """Return a bounded CRS label string and whether truncation occurred."""
    if raw_crs is None:
        return None, False
    if len(raw_crs) <= max_len:
        return raw_crs, False
    return f"{raw_crs[: max(1, max_len - 3)]}...", True


def _bound_geometry_types(raw_types: Any) -> tuple[list[str], bool]:
    """Return bounded, sorted geometry-type labels and whether truncation occurred."""
    bounded: set[str] = set()
    truncated = False
    for raw in raw_types:
        text = str(raw)
        if text in _STANDARD_GEOJSON_GEOMETRY_TYPES or len(text) <= _MAX_GEOMETRY_TYPE_LEN:
            bounded.add(text)
        else:
            bounded.add(f"{text[: _MAX_GEOMETRY_TYPE_LEN - 3]}...")
            truncated = True
    sorted_types = sorted(bounded)
    if len(sorted_types) > _MAX_GEOMETRY_TYPES:
        sorted_types = sorted_types[:_MAX_GEOMETRY_TYPES]
        truncated = True
    return sorted_types, truncated


def load_vector_file_collection(
    src: Path,
    *,
    data_format: str | None = None,
    source_layer: str | None = None,
    lon_field: str | None = None,
    lat_field: str | None = None,
    max_file_bytes: int = 256 * 1024 * 1024,
) -> dict[str, Any]:
    """Load a local vector dataset into an EPSG:4326 GeoJSON FeatureCollection.

    Rejects VRT files, enforces input and serialized GeoJSON size caps, rejects
    non-finite values, and reprojects legacy non-WGS84 GeoJSON declarations.
    """
    from . import authoring

    reject_vrt_file(src)
    if src.stat().st_size > max_file_bytes:
        raise ValueError(f"Vector file exceeds the 256 MB read limit: {src.name}")

    fmt_hint = (data_format or "").strip().lower()
    suffix = src.suffix.lower()
    pure_python_fmts = {
        "geojson": "geojson",
        "json": "geojson",
        "ndjson": "ndjson",
        "geojsonl": "ndjson",
        "csv": "csv",
        "tsv": "tsv",
    }
    if fmt_hint in pure_python_fmts or (
        not fmt_hint and suffix in (".geojson", ".json", ".ndjson", ".geojsonl", ".csv", ".tsv")
    ):
        detected = pure_python_fmts.get(fmt_hint) or _cli_convert._detect_format(src)
        if detected == "geojson" and src.stat().st_size > _project._MAX_GEOJSON_BYTES:
            raise ValueError(f"Vector file exceeds the 50 MB GeoJSON size limit: {src.name}")
        collection = _cli_convert._read_feature_collection(
            src,
            detected,
            lon_field=lon_field,
            lat_field=lat_field,
            layer_name=source_layer,
        )
        declared_crs = _geojson_declared_crs(collection) if detected == "geojson" else None
        if declared_crs is not None and not _is_wgs84_crs(declared_crs):
            try:
                collection = authoring.read_local_vector(
                    src, data_format="geojson", source_layer=source_layer
                )
            except (ImportError, RuntimeError) as exc:
                raise ValueError(
                    f"GeoJSON file {src.name} declares non-WGS84 CRS {declared_crs!r}, "
                    f"which requires GeoPandas for reprojection: {exc}"
                ) from exc
        try:
            encoded_size = len(
                json.dumps(collection, allow_nan=False, separators=(",", ":")).encode("utf-8")
            )
        except ValueError as exc:
            raise ValueError(
                f"Vector dataset {src.name} contains non-finite coordinates or property values."
            ) from exc
        if encoded_size > _project._MAX_GEOJSON_BYTES:
            raise ValueError(
                f"Vector file exceeds the 50 MB GeoJSON size limit after conversion: {src.name}"
            )
        return collection

    try:
        return authoring.read_local_vector(src, data_format=data_format, source_layer=source_layer)
    except (ImportError, RuntimeError) as exc:
        raise ValueError(str(exc)) from exc


def inspect_dataset_file(
    file: Path,
    *,
    layer_name: str | None = None,
    lon_field: str | None = None,
    lat_field: str | None = None,
    sample_rows: int = 5,
    max_file_bytes: int = 256 * 1024 * 1024,
) -> dict[str, Any]:
    """Inspect a local vector or raster geospatial file and return bounded metadata."""
    from . import authoring

    if isinstance(sample_rows, bool) or not isinstance(sample_rows, int):
        raise ValueError("sample_rows must be an integer between 0 and 20.")
    sample_limit = max(0, min(sample_rows, 20))
    reject_vrt_file(file)
    size_bytes = file.stat().st_size
    suffix = file.suffix.lower()

    raster_suffixes = {".tif", ".tiff", ".cog", ".img", ".jp2", ".nc"}
    if suffix in raster_suffixes:
        try:
            import rasterio
            from rasterio.warp import transform_bounds
        except ImportError as exc:
            raise ValueError(
                "Inspecting raster files requires rasterio: pip install 'geolibre[raster]'"
            ) from exc
        try:
            with rasterio.Env(
                GDAL_SKIP="VRT",
                GDAL_VRT_ENABLE_PYTHON="NO",
                GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
                GDAL_HTTP_MAX_RETRY="0",
                CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".none",
            ):
                with rasterio.open(file) as ds:
                    if str(ds.driver).upper() == "VRT":
                        raise ValueError("Inspecting VRT datasets is not allowed.")
                    bounds = [float(v) for v in ds.bounds]
                    bounds_wgs84 = None
                    if ds.crs is not None:
                        try:
                            bounds_wgs84 = [
                                float(v) for v in transform_bounds(ds.crs, "EPSG:4326", *ds.bounds)
                            ]
                        except Exception:
                            bounds_wgs84 = None
                    nodata = ds.nodata
                    if isinstance(nodata, float) and not math.isfinite(nodata):
                        nodata = None
                    overviews = [list(ds.overviews(i)) for i in ds.indexes]
                    img_tags = ds.tags(ns="IMAGE_STRUCTURE")
                    is_tiled = bool(ds.profile.get("tiled", False))
                    is_cog = bool(
                        str(img_tags.get("LAYOUT", "")).upper() == "COG"
                        or (is_tiled and any(overviews))
                    )
                    safe_tags = {
                        k: img_tags[k]
                        for k in ("COMPRESSION", "INTERLEAVE", "LAYOUT", "PREDICTOR")
                        if k in img_tags
                    }
                    raw_raster_crs = str(ds.crs) if ds.crs is not None else None
                    crs_label, truncated_crs = _bound_crs_label(raw_raster_crs)
                    raster_payload: dict[str, Any] = {
                        "path": str(file),
                        "kind": "raster",
                        "format": ds.driver,
                        "sizeBytes": size_bytes,
                        "width": ds.width,
                        "height": ds.height,
                        "bandCount": ds.count,
                        "dtypes": list(ds.dtypes),
                        "crs": crs_label,
                        "bounds": bounds,
                        "boundsWgs84": bounds_wgs84,
                        "nodata": nodata,
                        "isTiled": is_tiled,
                        "overviews": overviews,
                        "isCog": is_cog,
                        "imageStructure": safe_tags,
                    }
                    if truncated_crs:
                        raster_payload["truncatedCrs"] = True
                    return raster_payload
        except Exception as exc:
            raise ValueError(f"Could not inspect raster file {file.name}: {exc}") from exc

    if size_bytes > max_file_bytes:
        raise ValueError(f"Dataset exceeds the 256 MB inspection limit: {file.name}")

    truncated_field_names = False

    def _truncate_sample(props: Any) -> dict[str, Any]:
        nonlocal truncated_field_names
        if not isinstance(props, dict):
            return {}
        out: dict[str, Any] = {}
        for idx_k, (k, v) in enumerate(props.items()):
            if idx_k >= 50:
                break
            key, was_trunc = _bound_field_name(k)
            if was_trunc:
                truncated_field_names = True
            if isinstance(v, float) and not math.isfinite(v):
                out[key] = None
            elif isinstance(v, str) and len(v) > 200:
                out[key] = v[:200] + "..."
            elif isinstance(v, (dict, list)):
                out[key] = f"<{type(v).__name__} len={len(v)}>"
            else:
                out[key] = v
        return out

    def _infer_field_types(features: list[dict[str, Any]]) -> list[dict[str, str]]:
        nonlocal truncated_field_names
        types: dict[str, str] = {}
        for feat in features[:500]:
            props = feat.get("properties")
            if not isinstance(props, dict):
                continue
            for k, v in props.items():
                key, was_trunc = _bound_field_name(k)
                if was_trunc:
                    truncated_field_names = True
                if len(types) >= 200 and key not in types:
                    continue
                if v is None:
                    types.setdefault(key, "null")
                elif isinstance(v, bool):
                    types[key] = "boolean"
                elif isinstance(v, int):
                    if types.get(key) != "number":
                        types[key] = "integer"
                elif isinstance(v, float):
                    types[key] = "number"
                elif isinstance(v, str):
                    types[key] = "string"
                else:
                    types[key] = type(v).__name__
        return [{"name": k, "type": t} for k, t in types.items()]

    def _features_bounds(features: list[dict[str, Any]]) -> list[float] | None:
        minx = miny = float("inf")
        maxx = maxy = float("-inf")
        found = False
        for feat in features:
            b = authoring.feature_bbox(feat)
            if b is None:
                continue
            found = True
            minx = min(minx, b[0])
            miny = min(miny, b[1])
            maxx = max(maxx, b[2])
            maxy = max(maxy, b[3])
        return [minx, miny, maxx, maxy] if found else None

    if suffix in (".geojson", ".json", ".ndjson", ".geojsonl", ".csv", ".tsv"):
        fmt = _cli_convert._detect_format(file)
        fc = _cli_convert._read_feature_collection(
            file, fmt, lon_field=lon_field, lat_field=lat_field, layer_name=layer_name
        )
        features = fc.get("features") or []
        declared_crs = _geojson_declared_crs(fc) if fmt == "geojson" else None
        raw_crs_label = (
            "EPSG:4326" if declared_crs is None or _is_wgs84_crs(declared_crs) else declared_crs
        )
        crs_label, truncated_crs = _bound_crs_label(raw_crs_label)
        geom_types, truncated_geom_types = _bound_geometry_types(
            f["geometry"]["type"]
            for f in features
            if isinstance(f.get("geometry"), dict) and f["geometry"].get("type")
        )
        fields_list = _infer_field_types(features)
        samples = [_truncate_sample(f.get("properties")) for f in features[:sample_limit]]
        payload: dict[str, Any] = {
            "path": str(file),
            "kind": "vector",
            "format": fmt,
            "sizeBytes": size_bytes,
            "featureCount": len(features),
            "crs": crs_label,
            "bounds": _features_bounds(features),
            "geometryTypes": geom_types,
            "fields": fields_list,
            "sampleProperties": samples,
        }
        if truncated_field_names:
            payload["truncatedFieldNames"] = True
        if truncated_crs:
            payload["truncatedCrs"] = True
        if truncated_geom_types:
            payload["truncatedGeometryTypes"] = True
        return payload

    # GeoPandas-backed vector formats (Shapefile, GeoPackage, GeoParquet, FlatGeobuf, KML)
    vector_suffix_map = {
        ".parquet": "geoparquet",
        ".geoparquet": "geoparquet",
        ".pq": "geoparquet",
        ".fgb": "flatgeobuf",
        ".gpkg": "gpkg",
        ".shp": "shapefile",
        ".kml": "kml",
    }
    if suffix not in vector_suffix_map:
        raise ValueError(f"Unsupported dataset file extension: '{suffix}'")
    fmt = vector_suffix_map[suffix]
    try:
        import geopandas as gpd
    except ImportError as exc:
        raise ValueError(
            f"Inspecting {fmt} files requires GeoPandas: pip install 'geolibre[vector]'"
        ) from exc

    layers_list: list[str] | None = None
    if fmt in ("gpkg", "kml"):
        try:
            import pyogrio

            with safe_gdal_env():
                layers_list = [str(row[0]) for row in pyogrio.list_layers(file)]
        except Exception:
            layers_list = None

    try:
        if fmt == "geoparquet":
            gdf = gpd.read_parquet(file)
        else:
            with safe_gdal_env():
                if layer_name:
                    gdf = gpd.read_file(file, layer=layer_name)
                else:
                    gdf = gpd.read_file(file)
    except Exception as exc:
        raise ValueError(f"Could not inspect vector file {file.name}: {exc}") from exc

    geom_series = None
    geom_col: str | None = None
    try:
        candidate_geom = gdf.geometry
        if hasattr(candidate_geom, "geom_type"):
            geom_series = candidate_geom
            geom_col = getattr(candidate_geom, "name", "geometry")
    except AttributeError:
        geom_series = None
        geom_col = None

    raw_crs = getattr(gdf, "crs", None)
    crs_str, truncated_crs = _bound_crs_label(str(raw_crs) if raw_crs is not None else None)
    geom_types, truncated_geom_types = (
        _bound_geometry_types(geom_series.geom_type.dropna().unique().tolist())
        if geom_series is not None and len(gdf) > 0
        else ([], False)
    )
    raw_bounds = (
        gdf.total_bounds.tolist()
        if geom_series is not None and len(gdf) > 0 and hasattr(gdf, "total_bounds")
        else None
    )
    bounds = (
        [float(v) for v in raw_bounds]
        if raw_bounds is not None and all(math.isfinite(float(v)) for v in raw_bounds)
        else None
    )
    fields = []
    for col, dtype in list(gdf.dtypes.items())[:200]:
        if col == geom_col:
            continue
        bounded_col, was_trunc = _bound_field_name(col)
        if was_trunc:
            truncated_field_names = True
        fields.append({"name": bounded_col, "type": str(dtype)})
    sample_props: list[dict[str, Any]] = []
    if sample_limit > 0 and len(gdf) > 0:
        sample_df = (
            gdf.drop(columns=[geom_col], errors="ignore").head(sample_limit)
            if geom_col is not None
            else gdf.head(sample_limit)
        )
        records = json.loads(sample_df.to_json(orient="records", date_format="iso"))
        sample_props = [_truncate_sample(rec) for rec in records]

    result: dict[str, Any] = {
        "path": str(file),
        "kind": "vector",
        "format": fmt,
        "sizeBytes": size_bytes,
        "featureCount": int(len(gdf)),
        "crs": crs_str,
        "bounds": bounds,
        "geometryTypes": geom_types,
        "fields": fields,
        "sampleProperties": sample_props,
    }
    if truncated_field_names:
        result["truncatedFieldNames"] = True
    if truncated_crs:
        result["truncatedCrs"] = True
    if truncated_geom_types:
        result["truncatedGeometryTypes"] = True
    if layers_list is not None:
        result["layers"] = layers_list
    return result
