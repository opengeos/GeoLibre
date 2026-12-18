"""Format conversion helpers for the headless GeoLibre CLI."""

from __future__ import annotations

import csv
import io
import json
import math
import re
import stat
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from .. import authoring as _authoring

_LON_CANDIDATES = ("lon", "lng", "longitude", "x")
_LAT_CANDIDATES = ("lat", "latitude", "y")
_WKT_CANDIDATES = ("wkt", "geometry", "geom")

_INT_RE = re.compile(r"^-?(?:0|[1-9]\d*)$")
_FLOAT_RE = re.compile(r"^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$")
_POINT_WKT_RE = re.compile(
    r"^\s*POINT(?:\s+Z|\s+M|\s+ZM)?\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)(?:\s+([-+0-9.eE]+))?(?:\s+([-+0-9.eE]+))?\s*\)\s*$",
    re.IGNORECASE,
)
_NON_POINT_WKT_RE = re.compile(
    r"^\s*(MULTIPOINT|MULTILINESTRING|LINESTRING|MULTIPOLYGON|POLYGON)"
    r"\s*(?:(?:ZM|Z|M)\s*)?(\(.*\))\s*$",
    re.IGNORECASE | re.DOTALL,
)


def _coerce_csv_value(raw: str | None) -> Any:
    if raw is None:
        return None
    if _INT_RE.match(raw):
        return int(raw)
    if _FLOAT_RE.match(raw):
        parsed = float(raw)
        if math.isfinite(parsed):
            return parsed
    return raw


@dataclass
class ConvertReport:
    """Structured result from converting a geospatial dataset."""

    input_path: str
    output_path: str
    input_format: str
    output_format: str
    feature_count: int

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def _detect_format(path: Path) -> str:
    name = path.name.lower()
    if name.endswith(".geojson") or name.endswith(".json"):
        return "geojson"
    if name.endswith(".ndjson") or name.endswith(".geojsonl"):
        return "ndjson"
    if name.endswith(".csv"):
        return "csv"
    if name.endswith(".tsv"):
        return "tsv"
    if name.endswith(".parquet") or name.endswith(".geoparquet"):
        return "geoparquet"
    if name.endswith(".fgb"):
        return "flatgeobuf"
    if name.endswith(".gpkg"):
        return "gpkg"
    if name.endswith(".shp"):
        return "shapefile"
    if name.endswith(".kml"):
        return "kml"
    raise ValueError(f"Unsupported geospatial file format: '{path.suffix}'")


def _parse_coord_seq(body: str) -> list[list[float]]:
    coords: list[list[float]] = []
    for seg in body.split(","):
        stripped = seg.strip()
        if not stripped:
            raise ValueError(f"Empty coordinate segment in WKT: '{body}'")
        toks = stripped.split()
        if len(toks) < 2:
            raise ValueError(f"Invalid coordinate in WKT (expected at least X Y): '{seg}'")
        vals = [float(t) for t in toks[:3]]
        if not all(math.isfinite(v) for v in vals):
            raise ValueError(f"Non-finite coordinate in WKT: '{seg}'")
        coords.append(vals)
    return coords


def _parse_group_list(body: str) -> list[str] | None:
    """Split a comma-separated list of parenthesized WKT groups.

    Args:
        body: Text between a geometry's outer parentheses, such as
            ``"(0 0, 1 1), (2 2, 3 3)"``.

    Returns:
        The inner text of each top-level group, an empty list when ``body``
        is empty or whitespace (a valid empty geometry), or ``None`` when the
        text is malformed (unbalanced parentheses, stray text, a missing or
        trailing comma).
    """
    groups: list[str] = []
    index = 0
    length = len(body)

    while index < length and body[index].isspace():
        index += 1
    if index == length:
        return []

    while index < length:
        if body[index] != "(":
            return None
        start = index + 1
        depth = 1
        index += 1
        while index < length and depth:
            if body[index] == "(":
                depth += 1
            elif body[index] == ")":
                depth -= 1
            index += 1
        if depth:
            return None
        groups.append(body[start : index - 1])

        while index < length and body[index].isspace():
            index += 1
        if index == length:
            return groups
        if body[index] != ",":
            return None
        index += 1
        while index < length and body[index].isspace():
            index += 1
        if index == length:
            return None

    return None


def _has_parens(text: str) -> bool:
    return "(" in text or ")" in text


def _parse_wkt_geometry(wkt: str) -> dict[str, Any] | None:
    m = _POINT_WKT_RE.match(wkt)
    if m:
        try:
            ordinates = [float(group) for group in m.groups() if group is not None]
        except ValueError:
            return None
        coordinates = ordinates[:3]
        if not all(math.isfinite(coordinate) for coordinate in coordinates):
            return None
        return {"type": "Point", "coordinates": coordinates}
    m = _NON_POINT_WKT_RE.match(wkt)
    if not m:
        return None
    geometry_type, group = m.groups()
    outer_group = _parse_group_list(group)
    if outer_group is None or len(outer_group) != 1:
        return None
    inner = outer_group[0]
    geometry_type = geometry_type.upper()
    if geometry_type == "MULTIPOINT":
        if not inner.strip():
            coords = []
        elif "(" not in inner:
            coords = _parse_coord_seq(inner)
        else:
            points = _parse_group_list(inner)
            if points is None or any(_has_parens(point) for point in points):
                return None
            parsed_points = [_parse_coord_seq(point) for point in points]
            if any(len(point) != 1 for point in parsed_points):
                return None
            coords = [point[0] for point in parsed_points]
        return {"type": "MultiPoint", "coordinates": coords}
    if geometry_type == "MULTILINESTRING":
        lines = _parse_group_list(inner)
        if lines is None or any(_has_parens(line) for line in lines):
            return None
        return {
            "type": "MultiLineString",
            "coordinates": [_parse_coord_seq(line) for line in lines],
        }
    if geometry_type == "LINESTRING":
        if _has_parens(inner):
            return None
        if not inner.strip():
            return {"type": "LineString", "coordinates": []}
        return {"type": "LineString", "coordinates": _parse_coord_seq(inner)}
    if geometry_type == "MULTIPOLYGON":
        polygon_groups = _parse_group_list(inner)
        if polygon_groups is None:
            return None
        polys = []
        for polygon_group in polygon_groups:
            rings = _parse_group_list(polygon_group)
            if rings is None or any(_has_parens(ring) for ring in rings):
                return None
            polys.append([_parse_coord_seq(ring) for ring in rings])
        return {"type": "MultiPolygon", "coordinates": polys}
    if geometry_type == "POLYGON":
        ring_groups = _parse_group_list(inner)
        if ring_groups is None or any(_has_parens(ring) for ring in ring_groups):
            return None
        rings = [_parse_coord_seq(ring) for ring in ring_groups]
        return {"type": "Polygon", "coordinates": rings}
    return None


def _format_coord(c: list[float]) -> str:
    return " ".join(str(v) for v in c[:3])


def _geometry_to_wkt(geom: dict[str, Any] | None) -> str:
    if not isinstance(geom, dict):
        return ""
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Point" and isinstance(coords, list) and len(coords) >= 2:
        return f"POINT ({_format_coord(coords)})"
    if gtype == "MultiPoint" and isinstance(coords, list):
        return "MULTIPOINT (" + ", ".join(f"({_format_coord(c)})" for c in coords) + ")"
    if gtype == "LineString" and isinstance(coords, list):
        return "LINESTRING (" + ", ".join(_format_coord(c) for c in coords) + ")"
    if gtype == "MultiLineString" and isinstance(coords, list):
        parts = ["(" + ", ".join(_format_coord(c) for c in line) + ")" for line in coords]
        return "MULTILINESTRING (" + ", ".join(parts) + ")"
    if gtype == "Polygon" and isinstance(coords, list) and coords:
        rings = ["(" + ", ".join(_format_coord(c) for c in ring) + ")" for ring in coords]
        return "POLYGON (" + ", ".join(rings) + ")"
    if gtype == "MultiPolygon" and isinstance(coords, list):
        polys = [
            "("
            + ", ".join("(" + ", ".join(_format_coord(c) for c in ring) + ")" for ring in poly)
            + ")"
            for poly in coords
        ]
        return "MULTIPOLYGON (" + ", ".join(polys) + ")"
    raise ValueError(f"Unsupported GeoJSON geometry type for WKT export: {gtype!r}")


def _read_tabular_geojson(
    path: Path,
    *,
    delimiter: str,
    lon_field: str | None = None,
    lat_field: str | None = None,
) -> dict[str, Any]:
    features: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle, delimiter=delimiter)
        fieldnames = reader.fieldnames or []
        lower_map = {name.lower(): name for name in fieldnames}

        if lon_field and lon_field not in fieldnames:
            raise ValueError(
                f"Specified --lon-field '{lon_field}' not found in {path.name} "
                f"headers: {fieldnames}"
            )
        if lat_field and lat_field not in fieldnames:
            raise ValueError(
                f"Specified --lat-field '{lat_field}' not found in {path.name} "
                f"headers: {fieldnames}"
            )

        lon_col = lon_field or next((lower_map[c] for c in _LON_CANDIDATES if c in lower_map), None)
        lat_col = lat_field or next((lower_map[c] for c in _LAT_CANDIDATES if c in lower_map), None)
        wkt_col = next((lower_map[c] for c in _WKT_CANDIDATES if c in lower_map), None)

        if not wkt_col and (not lon_col or not lat_col):
            raise ValueError(
                f"Could not detect geometry columns in {path.name}; "
                "specify --lon-field and --lat-field."
            )

        for row_idx, row in enumerate(reader, start=2):
            geom: dict[str, Any] | None = None
            raw_wkt = (row.get(wkt_col) or "").strip() if wkt_col else ""
            if wkt_col and raw_wkt:
                try:
                    geom = _parse_wkt_geometry(raw_wkt)
                except ValueError as exc:
                    raise ValueError(
                        f"Unsupported or invalid WKT geometry at row {row_idx} "
                        f"in {path.name}: {row[wkt_col]!r} ({exc})"
                    ) from exc
                if geom is None:
                    raise ValueError(
                        f"Unsupported or invalid WKT geometry at row {row_idx} "
                        f"in {path.name}: {row[wkt_col]!r}"
                    )
            elif (
                wkt_col
                and not raw_wkt
                and (not lon_col or not (row.get(lon_col) or "").strip())
                and (not lat_col or not (row.get(lat_col) or "").strip())
            ):
                geom = None
            elif lon_col and lat_col:
                try:
                    lon_val = float(row[lon_col])
                    lat_val = float(row[lat_col])
                except (TypeError, ValueError) as exc:
                    raise ValueError(
                        f"Invalid numeric coordinates at row {row_idx} in {path.name}."
                    ) from exc
                if not (math.isfinite(lon_val) and math.isfinite(lat_val)):
                    raise ValueError(f"Non-finite coordinates at row {row_idx} in {path.name}.")
                geom = {"type": "Point", "coordinates": [lon_val, lat_val]}
            else:
                raise ValueError(f"Missing geometry value at row {row_idx} in {path.name}.")
            props: dict[str, Any] = {}
            for k, v in row.items():
                if k is None:
                    raise ValueError(
                        f"Row {row_idx} in {path.name} has more fields than the header."
                    )
                if k in (wkt_col,):
                    continue
                props[k] = _coerce_csv_value(v)
            features.append({"type": "Feature", "geometry": geom, "properties": props})
    return {"type": "FeatureCollection", "features": features}


def _write_tabular_geojson(fc: dict[str, Any], path: Path, *, delimiter: str) -> None:
    features = fc.get("features") or []
    prop_keys: list[str] = []
    seen: set[str] = set()
    for feat in features:
        for k in (feat.get("properties") or {}).keys():
            if k not in seen:
                seen.add(k)
                prop_keys.append(k)
    seen_lower = {k.lower() for k in seen}
    if "wkt" in seen_lower:
        raise ValueError(
            "Cannot write tabular output: feature properties already contain a 'wkt' "
            "column, which is reserved for the geometry. Rename the 'wkt' property and retry."
        )
    headers = list(prop_keys)
    if "lon" not in seen_lower and "lat" not in seen_lower:
        headers.extend(["lon", "lat"])
    headers.append("wkt")

    with io.StringIO(newline="") as buffer:
        writer = csv.DictWriter(buffer, fieldnames=headers, delimiter=delimiter)
        writer.writeheader()
        for feat in features:
            row = dict(feat.get("properties") or {})
            geom = feat.get("geometry")
            if isinstance(geom, dict) and geom.get("type") == "Point":
                coords = geom.get("coordinates") or []
                if len(coords) >= 2 and "lon" not in seen_lower and "lat" not in seen_lower:
                    row["lon"] = coords[0]
                    row["lat"] = coords[1]
            row["wkt"] = _geometry_to_wkt(geom) if geom is not None else ""
            writer.writerow(row)
        # Absolute but not expanded or resolved: the in-place guard compared the
        # literal path, and a "~" here must not reach the input under $HOME.
        absolute_path = path.absolute()
        try:
            # Create the temp file with the existing output's mode from the start.
            mode = stat.S_IMODE(absolute_path.stat().st_mode)
        except FileNotFoundError:
            mode = 0o666
        _authoring.write_bytes_atomic(absolute_path, buffer.getvalue().encode("utf-8"), mode=mode)


def _read_feature_collection(
    input_path: Path,
    fmt: str,
    *,
    lon_field: str | None,
    lat_field: str | None,
    layer_name: str | None,
) -> dict[str, Any]:
    if fmt == "geojson":
        loaded = json.loads(input_path.read_text(encoding="utf-8-sig"))
        if not isinstance(loaded, dict):
            raise ValueError(f"Expected a GeoJSON object, got {type(loaded).__name__}.")
        if loaded.get("type") == "FeatureCollection":
            raw_features = loaded.get("features")
            if not isinstance(raw_features, list) or not all(
                isinstance(feat, dict) and feat.get("type") == "Feature" for feat in raw_features
            ):
                raise ValueError(
                    "GeoJSON FeatureCollection 'features' must be a list of "
                    "GeoJSON Feature objects."
                )
            return loaded
        if loaded.get("type") == "Feature":
            return {"type": "FeatureCollection", "features": [loaded]}
        raise ValueError(f"Unsupported GeoJSON root type: {loaded.get('type')!r}")
    if fmt == "ndjson":
        feats = [
            json.loads(line)
            for line in input_path.read_text(encoding="utf-8-sig").split("\n")
            if line.strip()
        ]
        if not all(isinstance(feat, dict) and feat.get("type") == "Feature" for feat in feats):
            raise ValueError("NDJSON lines must each decode to a GeoJSON Feature object.")
        return {"type": "FeatureCollection", "features": feats}
    if fmt in ("csv", "tsv"):
        return _read_tabular_geojson(
            input_path,
            delimiter="\t" if fmt == "tsv" else ",",
            lon_field=lon_field,
            lat_field=lat_field,
        )

    try:
        import geopandas as gpd  # type: ignore[import-untyped]
    except ImportError as exc:
        raise RuntimeError(
            f"Reading {fmt} files requires the optional vector extra: "
            "pip install 'geolibre[vector]'"
        ) from exc

    if fmt == "geoparquet":
        gdf = gpd.read_parquet(input_path)
    else:
        from .._datasets import safe_gdal_env

        with safe_gdal_env():
            pyogrio = _require_pyogrio_for_kml() if fmt == "kml" else None
            if pyogrio is not None and not layer_name:
                layers = [str(row[0]) for row in pyogrio.list_layers(input_path)]
                if len(layers) > 1:
                    raise ValueError(
                        f"KML contains multiple layers: {', '.join(layers)}. "
                        "Select one with --layer."
                    )
            if layer_name:
                gdf = gpd.read_file(
                    input_path,
                    layer=layer_name,
                    **({"engine": "pyogrio"} if fmt == "kml" else {}),
                )
            else:
                gdf = gpd.read_file(
                    input_path,
                    **({"engine": "pyogrio"} if fmt == "kml" else {}),
                )
    if gdf.crs is not None and gdf.crs.to_epsg() != 4326:
        gdf = gdf.to_crs(epsg=4326)
    return json.loads(gdf.to_json())


def _require_pyogrio_for_kml() -> Any:
    """Import pyogrio, which the KML read and write paths need.

    Returns:
        The imported ``pyogrio`` module.

    Raises:
        RuntimeError: If pyogrio is not installed.
    """
    try:
        import pyogrio  # type: ignore[import-untyped]
    except ImportError as exc:
        raise RuntimeError(
            "Reading or writing KML files requires pyogrio from the optional vector extra: "
            "pip install 'geolibre[vector]'"
        ) from exc
    return pyogrio


def convert_dataset(
    input_path: Path,
    output_path: Path,
    *,
    lon_field: str | None = None,
    lat_field: str | None = None,
    layer_name: str | None = None,
) -> ConvertReport:
    """Convert a geospatial vector dataset between supported formats.

    Raises:
        ValueError: If the output path is the input file itself, whether the
            same path, a symlink to it, or a hardlink to it.
        FileNotFoundError: If the input file does not exist.
    """
    in_fmt = _detect_format(input_path)
    out_fmt = _detect_format(output_path)
    if input_path.exists() and (
        input_path.resolve() == output_path.resolve()
        or (output_path.exists() and input_path.samefile(output_path))
    ):
        raise ValueError(f"Refusing to overwrite input dataset in place: {input_path}")

    fc = _read_feature_collection(
        input_path,
        in_fmt,
        lon_field=lon_field,
        lat_field=lat_field,
        layer_name=layer_name,
    )
    features = fc.get("features") or []
    output_path.parent.mkdir(parents=True, exist_ok=True)

    if out_fmt == "geojson":
        output_path.write_text(json.dumps(fc, indent=2, allow_nan=False), encoding="utf-8")
    elif out_fmt == "ndjson":
        output_path.write_text(
            "\n".join(json.dumps(f, allow_nan=False) for f in features) + "\n", encoding="utf-8"
        )
    elif out_fmt in ("csv", "tsv"):
        _write_tabular_geojson(fc, output_path, delimiter="\t" if out_fmt == "tsv" else ",")
    else:
        try:
            import geopandas as gpd  # type: ignore[import-untyped]
        except ImportError as exc:
            raise RuntimeError(
                f"Writing {out_fmt} files requires the optional vector extra: "
                "pip install 'geolibre[vector]'"
            ) from exc
        gdf = gpd.GeoDataFrame.from_features(features, crs="EPSG:4326")
        if out_fmt == "geoparquet":
            gdf.to_parquet(output_path)
        elif out_fmt == "flatgeobuf":
            gdf.to_file(output_path, driver="FlatGeobuf")
        elif out_fmt == "gpkg":
            gdf.to_file(output_path, driver="GPKG", layer=layer_name or output_path.stem)
        elif out_fmt == "shapefile":
            gdf.to_file(output_path)
        elif out_fmt == "kml":
            from pandas.api.types import is_bool_dtype, is_integer_dtype

            for column in gdf.columns:
                values = gdf[column]
                if is_integer_dtype(values.dtype) and not is_bool_dtype(values.dtype):
                    in_int32_range = values.dropna().between(-(2**31), 2**31 - 1).all()
                    if not values.isna().any() and in_int32_range:
                        gdf[column] = values.astype("int32")
            _require_pyogrio_for_kml()
            # GDAL's KML driver will not replace an existing file, so write a
            # sibling temp file and swap it in only once the write succeeds.
            tmp_output = output_path.with_name(f".{output_path.stem}.{uuid.uuid4().hex}.kml")
            try:
                gdf.to_file(
                    tmp_output,
                    driver="KML",
                    layer=layer_name or output_path.stem,
                    engine="pyogrio",
                )
                tmp_output.replace(output_path)
            finally:
                tmp_output.unlink(missing_ok=True)

    return ConvertReport(
        input_path=str(input_path),
        output_path=str(output_path),
        input_format=in_fmt,
        output_format=out_fmt,
        feature_count=len(features),
    )
