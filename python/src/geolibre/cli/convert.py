"""Format conversion helpers for the headless GeoLibre CLI."""

from __future__ import annotations

import csv
import json
import math
import re
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

_LON_CANDIDATES = ("lon", "lng", "longitude", "x")
_LAT_CANDIDATES = ("lat", "latitude", "y")
_WKT_CANDIDATES = ("wkt", "geometry", "geom")

_INT_RE = re.compile(r"^-?(?:0|[1-9]\d*)$")
_FLOAT_RE = re.compile(r"^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$")
_POINT_WKT_RE = re.compile(
    r"^\s*POINT(?:\s+Z|\s+M|\s+ZM)?\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)(?:\s+([-+0-9.eE]+))?.*\)\s*$",
    re.IGNORECASE,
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


def _split_top_level_groups(body: str) -> list[str]:
    groups: list[str] = []
    depth = 0
    start: int | None = None
    for i, ch in enumerate(body):
        if ch == "(":
            if depth == 0:
                start = i + 1
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0 and start is not None:
                groups.append(body[start:i])
                start = None
    return groups


def _parse_wkt_geometry(wkt: str) -> dict[str, Any] | None:
    m = _POINT_WKT_RE.match(wkt)
    if m:
        coords = [float(m.group(1)), float(m.group(2))]
        if m.group(3) is not None:
            coords.append(float(m.group(3)))
        if not all(math.isfinite(c) for c in coords):
            return None
        return {"type": "Point", "coordinates": coords}
    upper = wkt.strip().upper()
    if "(" not in wkt or ")" not in wkt:
        return None
    inner = wkt[wkt.index("(") + 1 : wkt.rindex(")")]
    if upper.startswith("MULTIPOINT"):
        pts = _split_top_level_groups(inner)
        if pts:
            coords = [c[0] for grp in pts if (c := _parse_coord_seq(grp))]
        else:
            coords = _parse_coord_seq(inner)
        return {"type": "MultiPoint", "coordinates": coords}
    if upper.startswith("MULTILINESTRING"):
        return {
            "type": "MultiLineString",
            "coordinates": [_parse_coord_seq(g) for g in _split_top_level_groups(inner)],
        }
    if upper.startswith("LINESTRING"):
        return {"type": "LineString", "coordinates": _parse_coord_seq(inner)}
    if upper.startswith("MULTIPOLYGON"):
        polys = [
            [_parse_coord_seq(r) for r in _split_top_level_groups(poly_body)]
            for poly_body in _split_top_level_groups(inner)
        ]
        return {"type": "MultiPolygon", "coordinates": polys}
    if upper.startswith("POLYGON"):
        rings = [_parse_coord_seq(r) for r in _split_top_level_groups(inner)]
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
    with path.open("r", encoding="utf-8", newline="") as handle:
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
                geom = _parse_wkt_geometry(raw_wkt)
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
    needs_wkt = any(
        isinstance(feat.get("geometry"), dict) and feat["geometry"].get("type") != "Point"
        for feat in features
    )
    if needs_wkt and "wkt" in seen_lower:
        raise ValueError(
            "Cannot write non-point geometries to tabular WKT: feature properties "
            "already contain a 'wkt' column."
        )
    headers = list(prop_keys)
    if "lon" not in seen_lower and "lat" not in seen_lower:
        headers.extend(["lon", "lat"])
    if "wkt" not in seen_lower:
        headers.append("wkt")

    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=headers, delimiter=delimiter)
        writer.writeheader()
        for feat in features:
            row = dict(feat.get("properties") or {})
            geom = feat.get("geometry")
            if isinstance(geom, dict) and geom.get("type") == "Point":
                coords = geom.get("coordinates") or []
                if len(coords) >= 2 and "lon" not in seen_lower and "lat" not in seen_lower:
                    row["lon"] = coords[0]
                    row["lat"] = coords[1]
            if "wkt" not in seen_lower:
                row["wkt"] = _geometry_to_wkt(geom) if geom is not None else ""
            writer.writerow(row)


def _read_feature_collection(
    input_path: Path,
    fmt: str,
    *,
    lon_field: str | None,
    lat_field: str | None,
    layer_name: str | None,
) -> dict[str, Any]:
    if fmt == "geojson":
        loaded = json.loads(input_path.read_text(encoding="utf-8"))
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
            for line in input_path.read_text(encoding="utf-8").splitlines()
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
            if layer_name:
                gdf = gpd.read_file(input_path, layer=layer_name)
            else:
                gdf = gpd.read_file(input_path)
    if gdf.crs is not None and gdf.crs.to_epsg() != 4326:
        gdf = gdf.to_crs(epsg=4326)
    return json.loads(gdf.to_json())


def convert_dataset(
    input_path: Path,
    output_path: Path,
    *,
    lon_field: str | None = None,
    lat_field: str | None = None,
    layer_name: str | None = None,
) -> ConvertReport:
    """Convert a geospatial vector dataset between supported formats."""
    in_fmt = _detect_format(input_path)
    out_fmt = _detect_format(output_path)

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

    return ConvertReport(
        input_path=str(input_path),
        output_path=str(output_path),
        input_format=in_fmt,
        output_format=out_fmt,
        feature_count=len(features),
    )
