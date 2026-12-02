"""Format conversion helpers for the headless GeoLibre CLI."""

from __future__ import annotations

import csv
import json
import re
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

_LON_CANDIDATES = ("lon", "lng", "longitude", "x")
_LAT_CANDIDATES = ("lat", "latitude", "y")
_WKT_CANDIDATES = ("wkt", "geometry", "geom")

_POINT_WKT_RE = re.compile(
    r"^\s*POINT\s*\(\s*([-+0-9.eE]+)\s+([-+0-9.eE]+)\s*\)\s*$", re.IGNORECASE
)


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


def _parse_wkt_geometry(wkt: str) -> dict[str, Any] | None:
    m = _POINT_WKT_RE.match(wkt)
    if m:
        return {"type": "Point", "coordinates": [float(m.group(1)), float(m.group(2))]}
    upper = wkt.strip().upper()
    if upper.startswith("LINESTRING") and "(" in wkt and ")" in wkt:
        body = wkt[wkt.index("(") + 1 : wkt.rindex(")")]
        coords = [
            [float(tok) for tok in seg.strip().split()[:2]]
            for seg in body.split(",")
            if seg.strip()
        ]
        return {"type": "LineString", "coordinates": coords}
    if upper.startswith("POLYGON") and "((" in wkt and "))" in wkt:
        body = wkt[wkt.index("((") + 2 : wkt.rindex("))")]
        ring = [
            [float(tok) for tok in seg.strip().split()[:2]]
            for seg in body.split(",")
            if seg.strip()
        ]
        return {"type": "Polygon", "coordinates": [ring]}
    return None


def _geometry_to_wkt(geom: dict[str, Any] | None) -> str:
    if not isinstance(geom, dict):
        return ""
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Point" and isinstance(coords, list) and len(coords) >= 2:
        return f"POINT ({coords[0]} {coords[1]})"
    if gtype == "LineString" and isinstance(coords, list):
        return "LINESTRING (" + ", ".join(f"{c[0]} {c[1]}" for c in coords) + ")"
    if gtype == "Polygon" and isinstance(coords, list) and coords:
        ring = ", ".join(f"{c[0]} {c[1]}" for c in coords[0])
        return f"POLYGON (({ring}))"
    return ""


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

        lon_col = lon_field or next((lower_map[c] for c in _LON_CANDIDATES if c in lower_map), None)
        lat_col = lat_field or next((lower_map[c] for c in _LAT_CANDIDATES if c in lower_map), None)
        wkt_col = next((lower_map[c] for c in _WKT_CANDIDATES if c in lower_map), None)

        if not wkt_col and (not lon_col or not lat_col):
            raise ValueError(
                f"Could not detect geometry columns in {path.name}; specify --lon-field and --lat-field."
            )

        for row in reader:
            geom: dict[str, Any] | None = None
            if wkt_col and row.get(wkt_col):
                geom = _parse_wkt_geometry(row[wkt_col])
            elif lon_col and lat_col:
                try:
                    geom = {
                        "type": "Point",
                        "coordinates": [float(row[lon_col]), float(row[lat_col])],
                    }
                except (TypeError, ValueError):
                    geom = None
            if geom is None:
                continue
            props: dict[str, Any] = {}
            for k, v in row.items():
                if k in (wkt_col,):
                    continue
                if v is None:
                    props[k] = None
                    continue
                try:
                    props[k] = int(v)
                except ValueError:
                    try:
                        props[k] = float(v)
                    except ValueError:
                        props[k] = v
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
    headers = list(prop_keys)
    if "lon" not in seen and "lat" not in seen:
        headers.extend(["lon", "lat"])
    if "wkt" not in seen:
        headers.append("wkt")

    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=headers, delimiter=delimiter)
        writer.writeheader()
        for feat in features:
            row = dict(feat.get("properties") or {})
            geom = feat.get("geometry")
            if isinstance(geom, dict) and geom.get("type") == "Point":
                coords = geom.get("coordinates") or []
                if len(coords) >= 2 and "lon" not in seen and "lat" not in seen:
                    row["lon"] = coords[0]
                    row["lat"] = coords[1]
            if "wkt" not in seen:
                row["wkt"] = _geometry_to_wkt(geom)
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
        if loaded.get("type") == "FeatureCollection":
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
            f"Reading {fmt} files requires the optional vector extra: pip install 'geolibre[vector]'"
        ) from exc

    if fmt == "geoparquet":
        gdf = gpd.read_parquet(input_path)
    elif layer_name:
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
        output_path.write_text(json.dumps(fc, indent=2), encoding="utf-8")
    elif out_fmt == "ndjson":
        output_path.write_text("\n".join(json.dumps(f) for f in features) + "\n", encoding="utf-8")
    elif out_fmt in ("csv", "tsv"):
        _write_tabular_geojson(fc, output_path, delimiter="\t" if out_fmt == "tsv" else ",")
    else:
        try:
            import geopandas as gpd  # type: ignore[import-untyped]
        except ImportError as exc:
            raise RuntimeError(
                f"Writing {out_fmt} files requires the optional vector extra: pip install 'geolibre[vector]'"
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
