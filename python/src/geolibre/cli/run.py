"""Headless model and project workflow runner for the GeoLibre CLI."""

from __future__ import annotations

import copy
import json
import math
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class StepRunSummary:
    """Summary of one executed processing step."""

    step_id: str
    tool_id: str
    input_count: int
    output_count: int


@dataclass
class RunReport:
    """Structured result from running a project or model headlessly."""

    input_path: str
    output_path: str | None
    steps_executed: list[StepRunSummary] = field(default_factory=list)
    applied_parameters: dict[str, Any] = field(default_factory=dict)
    output_feature_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def parse_param_overrides(pairs: list[str] | None) -> dict[str, Any]:
    """Parse ``KEY=VALUE`` CLI flags with automatic JSON scalar coercion."""
    result: dict[str, Any] = {}
    for pair in pairs or ():
        if "=" not in pair:
            raise ValueError(f"Invalid --param value '{pair}'; expected KEY=VALUE.")
        key, raw = pair.split("=", 1)
        key = key.strip()
        if not key:
            raise ValueError(f"Empty parameter key in '{pair}'.")
        try:
            result[key] = json.loads(raw)
        except json.JSONDecodeError:
            result[key] = raw
    return result


def _flatten_positions(coords: Any, out: list[tuple[float, float]]) -> None:
    if not isinstance(coords, list) or not coords:
        return
    if isinstance(coords[0], (int, float)):
        if len(coords) >= 2 and math.isfinite(coords[0]) and math.isfinite(coords[1]):
            out.append((float(coords[0]), float(coords[1])))
        return
    for item in coords:
        _flatten_positions(item, out)


def _feature_bbox(feature: dict[str, Any]) -> tuple[float, float, float, float] | None:
    geom = feature.get("geometry")
    if not isinstance(geom, dict):
        return None
    pts: list[tuple[float, float]] = []
    if geom.get("type") == "GeometryCollection":
        for child in geom.get("geometries") or ():
            if isinstance(child, dict):
                _flatten_positions(child.get("coordinates"), pts)
    else:
        _flatten_positions(geom.get("coordinates"), pts)
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def _ring_area_centroid(
    ring: list[Any],
) -> tuple[float, float, float] | None:
    """Compute signed area and centroid of a polygon ring via the shoelace formula."""
    pts = [
        (float(c[0]), float(c[1]))
        for c in ring
        if isinstance(c, list) and len(c) >= 2 and math.isfinite(c[0]) and math.isfinite(c[1])
    ]
    if len(pts) < 3:
        return None
    if pts[0] != pts[-1]:
        pts.append(pts[0])
    ox, oy = pts[0]
    area2 = 0.0
    cx = 0.0
    cy = 0.0
    for i in range(len(pts) - 1):
        x0, y0 = pts[i][0] - ox, pts[i][1] - oy
        x1, y1 = pts[i + 1][0] - ox, pts[i + 1][1] - oy
        cross = x0 * y1 - x1 * y0
        area2 += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if area2 == 0.0:
        unique = pts[:-1]
        return (
            0.0,
            sum(p[0] for p in unique) / len(unique),
            sum(p[1] for p in unique) / len(unique),
        )
    area = abs(area2) * 0.5
    return (area, ox + cx / (3.0 * area2), oy + cy / (3.0 * area2))


def _line_centroid(coords: list[Any]) -> tuple[float, float, float] | None:
    """Compute length-weighted centroid of a LineString."""
    pts = [
        (float(c[0]), float(c[1]))
        for c in coords
        if isinstance(c, list) and len(c) >= 2 and math.isfinite(c[0]) and math.isfinite(c[1])
    ]
    if not pts:
        return None
    if len(pts) == 1:
        return (0.0, pts[0][0], pts[0][1])
    total_len = 0.0
    sx = 0.0
    sy = 0.0
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        seg_len = math.hypot(x1 - x0, y1 - y0)
        total_len += seg_len
        sx += ((x0 + x1) * 0.5) * seg_len
        sy += ((y0 + y1) * 0.5) * seg_len
    if total_len <= 0.0:
        return (0.0, pts[0][0], pts[0][1])
    return (total_len, sx / total_len, sy / total_len)


def _polygon_area_centroid(rings: list[Any]) -> tuple[float, float, float] | None:
    """Compute net area and centroid of a polygon with optional interior holes."""
    if not rings or not isinstance(rings[0], list):
        return None
    ext = _ring_area_centroid(rings[0])
    if ext is None:
        return None
    net_area, cx, cy = ext
    mx = net_area * cx
    my = net_area * cy
    for hole in rings[1:]:
        if not isinstance(hole, list):
            continue
        h = _ring_area_centroid(hole)
        if h is not None and h[0] > 0.0:
            net_area -= h[0]
            mx -= h[0] * h[1]
            my -= h[0] * h[2]
    if net_area > 0.0:
        return (net_area, mx / net_area, my / net_area)
    return (0.0, cx, cy)


def _feature_centroid(feature: dict[str, Any]) -> tuple[float, float] | None:
    geom = feature.get("geometry")
    if not isinstance(geom, dict):
        return None
    try:
        from shapely.geometry import shape  # type: ignore[import-untyped]

        c = shape(geom).centroid
        if not c.is_empty and math.isfinite(c.x) and math.isfinite(c.y):
            return (float(c.x), float(c.y))
    except ImportError:
        pass
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if gtype == "Point" and isinstance(coords, list) and len(coords) >= 2:
        return (float(coords[0]), float(coords[1]))
    if gtype == "Polygon" and isinstance(coords, list) and coords:
        res = _polygon_area_centroid(coords)
        return (res[1], res[2]) if res else None
    if gtype == "MultiPolygon" and isinstance(coords, list):
        weighted = [
            _polygon_area_centroid(poly) for poly in coords if isinstance(poly, list) and poly
        ]
        valid = [w for w in weighted if w is not None]
        if not valid:
            return None
        total_w = sum(w[0] for w in valid)
        if total_w > 0:
            return (
                sum(w[0] * w[1] for w in valid) / total_w,
                sum(w[0] * w[2] for w in valid) / total_w,
            )
        return (sum(w[1] for w in valid) / len(valid), sum(w[2] for w in valid) / len(valid))
    if gtype == "LineString" and isinstance(coords, list):
        res = _line_centroid(coords)
        return (res[1], res[2]) if res else None
    if gtype == "MultiLineString" and isinstance(coords, list):
        weighted = [_line_centroid(line) for line in coords if isinstance(line, list)]
        valid = [w for w in weighted if w is not None]
        if not valid:
            return None
        total_w = sum(w[0] for w in valid)
        if total_w > 0:
            return (
                sum(w[0] * w[1] for w in valid) / total_w,
                sum(w[0] * w[2] for w in valid) / total_w,
            )
        return (sum(w[1] for w in valid) / len(valid), sum(w[2] for w in valid) / len(valid))
    pts: list[tuple[float, float]] = []
    _flatten_positions(coords, pts)
    if not pts:
        return None
    return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))


def _buffer_point_polygon(
    lon: float, lat: float, radius_deg: float, segments: int = 16
) -> dict[str, Any]:
    ring: list[list[float]] = []
    cos_lat = max(0.15, math.cos(math.radians(lat)))
    for i in range(segments):
        angle = (2.0 * math.pi * i) / segments
        ring.append(
            [lon + (radius_deg / cos_lat) * math.cos(angle), lat + radius_deg * math.sin(angle)]
        )
    ring.append(ring[0])
    return {"type": "Polygon", "coordinates": [ring]}


_FILTER_OPERATORS = frozenset(
    {"==", "eq", "=", "!=", "ne", ">", "gt", ">=", "gte", "<", "lt", "<=", "lte", "contains"}
)
_ORDERED_OPERATORS = frozenset({">", "gt", ">=", "gte", "<", "lt", "<=", "lte"})
_BUFFER_UNIT_TO_KM: dict[str, float] = {
    "m": 0.001,
    "meter": 0.001,
    "meters": 0.001,
    "km": 1.0,
    "kilometer": 1.0,
    "kilometers": 1.0,
    "mi": 1.609344,
    "mile": 1.609344,
    "miles": 1.609344,
    "ft": 0.0003048,
    "foot": 0.0003048,
    "feet": 0.0003048,
}


def _execute_step(
    tool_id: str,
    features: list[dict[str, Any]],
    params: dict[str, Any],
) -> list[dict[str, Any]]:
    normalized = tool_id.strip().lower().replace("-", "_")

    if normalized in ("filter", "select_by_value"):
        field_name = str(params.get("field") or params.get("property") or "")
        if not field_name:
            raise ValueError("filter requires a 'field' parameter.")
        op = str(params.get("operator") or "==").lower()
        if op not in _FILTER_OPERATORS:
            raise ValueError(f"Unsupported filter operator: '{op}'")
        target = params.get("value")
        if op in _ORDERED_OPERATORS and (
            isinstance(target, bool) or not isinstance(target, (int, float))
        ):
            raise ValueError(
                f"Filter operator '{op}' requires a numeric target value, got {target!r}."
            )
        out: list[dict[str, Any]] = []
        for feat in features:
            props = feat.get("properties") or {}
            val = props.get(field_name)
            keep = False
            if op in ("==", "eq", "="):
                keep = val == target
            elif op in ("!=", "ne"):
                keep = val != target
            elif op in (">", "gt") and not isinstance(val, bool) and isinstance(val, (int, float)):
                keep = val > target
            elif (
                op in (">=", "gte") and not isinstance(val, bool) and isinstance(val, (int, float))
            ):
                keep = val >= target
            elif op in ("<", "lt") and not isinstance(val, bool) and isinstance(val, (int, float)):
                keep = val < target
            elif (
                op in ("<=", "lte") and not isinstance(val, bool) and isinstance(val, (int, float))
            ):
                keep = val <= target
            elif op == "contains" and val is not None and target is not None:
                keep = str(target) in str(val)
            if keep:
                out.append(copy.deepcopy(feat))
        return out

    if normalized in ("centroids", "centroid"):
        out = []
        for feat in features:
            c = _feature_centroid(feat)
            if c is None:
                continue
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": {"type": "Point", "coordinates": [c[0], c[1]]},
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if normalized in ("bounding_box", "bbox", "envelope"):
        out = []
        for feat in features:
            b = _feature_bbox(feat)
            if b is None:
                continue
            minx, miny, maxx, maxy = b
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy], [minx, miny]]
                        ],
                    },
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if normalized == "buffer":
        distance = float(params.get("distance", 1.0))
        if not math.isfinite(distance) or distance <= 0:
            raise ValueError(f"buffer requires a positive finite distance, got {distance!r}.")
        units = str(params.get("units", "kilometers")).strip().lower()
        if units not in _BUFFER_UNIT_TO_KM:
            raise ValueError(
                f"Unsupported buffer units: '{units}' "
                "(expected meters, kilometers, miles, or feet)."
            )
        km = distance * _BUFFER_UNIT_TO_KM[units]
        radius_deg = km / 111.32
        shapely_helpers = None
        try:
            from shapely import affinity  # type: ignore[import-untyped]
            from shapely.geometry import mapping, shape  # type: ignore[import-untyped]

            shapely_helpers = (shape, mapping, affinity)
        except ImportError:
            shapely_helpers = None
        out = []
        for feat in features:
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                continue
            if shapely_helpers is not None:
                shape_fn, mapping_fn, affinity_mod = shapely_helpers
                shp = shape_fn(geom)
                if shp.is_empty:
                    continue
                cy = shp.centroid.y
                cos_lat = max(0.05, math.cos(math.radians(cy)))
                scaled = affinity_mod.scale(shp, xfact=cos_lat, yfact=1.0, origin="centroid")
                buffered_scaled = scaled.buffer(radius_deg)
                buffered = affinity_mod.scale(
                    buffered_scaled, xfact=1.0 / cos_lat, yfact=1.0, origin=(shp.centroid.x, cy)
                )
                out_geom = mapping_fn(buffered)
            elif geom.get("type") == "Point":
                coords = geom.get("coordinates")
                if not isinstance(coords, list) or len(coords) < 2:
                    continue
                out_geom = _buffer_point_polygon(float(coords[0]), float(coords[1]), radius_deg)
            else:
                raise RuntimeError(
                    f"Buffering '{geom.get('type')}' geometries requires shapely: "
                    "pip install 'geolibre[vector]'"
                )
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": out_geom,
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if normalized in ("dissolve", "aggregate"):
        group_field = params.get("field") or params.get("groupBy")
        buckets: dict[Any, tuple[Any, list[dict[str, Any]]]] = {}
        for feat in features:
            raw_key = (feat.get("properties") or {}).get(group_field) if group_field else "__all__"
            bucket_key: Any = (
                ("json", json.dumps(raw_key, sort_keys=True))
                if isinstance(raw_key, (list, dict))
                else ("val", raw_key)
            )
            if bucket_key not in buckets:
                buckets[bucket_key] = (raw_key, [])
            buckets[bucket_key][1].append(feat)
        shapely_union = None
        try:
            from shapely.geometry import mapping, shape  # type: ignore[import-untyped]
            from shapely.ops import unary_union  # type: ignore[import-untyped]

            shapely_union = (shape, mapping, unary_union)
        except ImportError:
            shapely_union = None
        out = []
        for key, group in buckets.values():
            props: dict[str, Any] = {"feature_count": len(group)}
            if group_field:
                props[str(group_field)] = key
            if shapely_union is not None:
                shape_fn, mapping_fn, union_fn = shapely_union
                shapes = [
                    shape_fn(feat["geometry"])
                    for feat in group
                    if isinstance(feat.get("geometry"), dict)
                ]
                if not shapes:
                    continue
                dissolved = union_fn(shapes)
                out.append(
                    {
                        "type": "Feature",
                        "geometry": mapping_fn(dissolved),
                        "properties": props,
                    }
                )
                continue
            geoms = [feat["geometry"] for feat in group if isinstance(feat.get("geometry"), dict)]
            if not geoms:
                continue
            if len(geoms) == 1:
                out.append(
                    {
                        "type": "Feature",
                        "geometry": copy.deepcopy(geoms[0]),
                        "properties": props,
                    }
                )
                continue
            if all(g.get("type") == "Point" for g in geoms):
                unique_pts = list(
                    dict.fromkeys(
                        (float(g["coordinates"][0]), float(g["coordinates"][1]))
                        for g in geoms
                        if isinstance(g.get("coordinates"), list) and len(g["coordinates"]) >= 2
                    )
                )
                pts = [[x, y] for x, y in unique_pts]
                if not pts:
                    continue
                out_geom = (
                    {"type": "Point", "coordinates": pts[0]}
                    if len(pts) == 1
                    else {"type": "MultiPoint", "coordinates": pts}
                )
                out.append({"type": "Feature", "geometry": out_geom, "properties": props})
                continue
            raise RuntimeError(
                "Dissolving non-point geometries requires shapely: pip install 'geolibre[vector]'"
            )
        return out

    raise ValueError(f"Unsupported headless CLI tool: '{tool_id}'")


def _resolve_param_refs(
    step_params: dict[str, Any],
    overrides: dict[str, Any],
) -> dict[str, Any]:
    resolved: dict[str, Any] = {}
    for k, v in step_params.items():
        if isinstance(v, str) and v.startswith("$param:"):
            param_name = v[len("$param:") :]
            if param_name not in overrides:
                raise ValueError(f"Unbound parameter reference: '$param:{param_name}'")
            resolved[k] = overrides[param_name]
        else:
            resolved[k] = v
    return resolved


def run_workflow(
    target_path: Path,
    *,
    output_path: Path | None = None,
    params: dict[str, Any] | None = None,
) -> RunReport:
    """Execute a GeoLibre project or processing model headlessly.

    Applies optional parameter overrides (``$param:name`` bindings and top-level
    ``appParameters`` defaults), runs every model step in sequence, and writes
    the resulting GeoJSON or updated project JSON when ``output_path`` is set.
    """
    payload = json.loads(target_path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("Target file must be a JSON object (project or model).")

    overrides = dict(params or {})

    # Merge project appParameters defaults before CLI overrides
    effective_params: dict[str, Any] = {}
    for param_def in payload.get("appParameters") or ():
        if isinstance(param_def, dict) and isinstance(param_def.get("id"), str):
            effective_params[param_def["id"]] = param_def.get(
                "value", param_def.get("defaultValue")
            )
    effective_params.update(overrides)

    # Determine whether this is a project (with layers + processingModels) or standalone model
    is_project = "layers" in payload and isinstance(payload["layers"], list)
    steps: list[dict[str, Any]] = []
    model_start_indexes: set[int] = set()
    current_features: list[dict[str, Any]] = []
    initial_features: list[dict[str, Any]] = []

    if is_project:
        layers_by_id: dict[str, dict[str, Any]] = {}
        for layer in payload["layers"]:
            if isinstance(layer, dict) and isinstance(layer.get("id"), str):
                layers_by_id[layer["id"]] = layer
                if not current_features and isinstance(layer.get("geojson"), dict):
                    feats = layer["geojson"].get("features")
                    if isinstance(feats, list):
                        current_features = copy.deepcopy(feats)
        initial_features = copy.deepcopy(current_features)
        models = payload.get("processingModels") or payload.get("models") or []
        for model in models:
            if isinstance(model, dict) and isinstance(model.get("steps"), list):
                model_steps = [s for s in model["steps"] if isinstance(s, dict)]
                if model_steps:
                    model_start_indexes.add(len(steps))
                    steps.extend(model_steps)
        # Update appParameters values in project snapshot
        for param_def in payload.get("appParameters") or ():
            if isinstance(param_def, dict) and param_def.get("id") in effective_params:
                param_def["value"] = effective_params[param_def["id"]]
    else:
        raw_input = payload.get("input") if "input" in payload else payload.get("geojson")
        if isinstance(raw_input, dict):
            if raw_input.get("type") != "FeatureCollection" or not isinstance(
                raw_input.get("features"), list
            ):
                raise ValueError("Model inline input must be a GeoJSON FeatureCollection.")
            current_features = copy.deepcopy(raw_input["features"])
        elif isinstance(raw_input, str):
            in_path = Path(raw_input)
            if in_path.is_absolute():
                raise ValueError(
                    f"Model input path '{raw_input}' must be relative to the model directory."
                )
            base_dir = target_path.parent.resolve()
            resolved_input = (base_dir / in_path).resolve()
            if not resolved_input.is_relative_to(base_dir):
                raise ValueError(f"Model input path '{raw_input}' resolves outside '{base_dir}'.")
            if not resolved_input.exists():
                raise ValueError(f"Model input file not found: {resolved_input}")
            loaded = json.loads(resolved_input.read_text(encoding="utf-8"))
            if (
                not isinstance(loaded, dict)
                or loaded.get("type") != "FeatureCollection"
                or not isinstance(loaded.get("features"), list)
            ):
                raise ValueError(
                    f"Model input file '{resolved_input}' must be a GeoJSON FeatureCollection."
                )
            current_features = loaded["features"]
        elif raw_input is not None:
            raise ValueError("Model 'input' must be a GeoJSON FeatureCollection or file path.")
        raw_steps = payload.get("steps") or []
        steps = [s for s in raw_steps if isinstance(s, dict)]

    summaries: list[StepRunSummary] = []
    for idx, step in enumerate(steps):
        step_id = str(step.get("id") or f"step-{idx + 1}")
        tool_id = str(step.get("toolId") or step.get("algorithm") or "")
        if not tool_id:
            raise ValueError(f"Step '{step_id}' is missing toolId.")
        step_params = _resolve_param_refs(
            step.get("parameters") if isinstance(step.get("parameters"), dict) else {},
            effective_params,
        )
        # Each model's first step selects its own named input layer (or falls back
        # to the project's default features); subsequent steps within a model chain output.
        if is_project and idx in model_start_indexes:
            if isinstance(step_params.get("layer"), str):
                target_layer = layers_by_id.get(step_params["layer"])
                if target_layer is None:
                    raise ValueError(
                        f"Step '{step_id}' references unknown layer '{step_params['layer']}'."
                    )
                if isinstance(target_layer.get("geojson"), dict):
                    feats = target_layer["geojson"].get("features")
                    current_features = copy.deepcopy(feats) if isinstance(feats, list) else []
                else:
                    current_features = []
            elif idx > 0:
                current_features = copy.deepcopy(initial_features)
        in_count = len(current_features)
        current_features = _execute_step(tool_id, current_features, step_params)
        summaries.append(
            StepRunSummary(
                step_id=step_id,
                tool_id=tool_id,
                input_count=in_count,
                output_count=len(current_features),
            )
        )

    result_fc = {"type": "FeatureCollection", "features": current_features}
    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        if output_path.name.endswith(".geolibre.json") and is_project:
            from ..project.credentials import redact_credentials

            out_project = redact_credentials(payload)
            if summaries:
                existing_ids = {
                    layer.get("id") for layer in out_project["layers"] if isinstance(layer, dict)
                }
                output_layer_id = "cli-run-output"
                suffix = 2
                while output_layer_id in existing_ids:
                    output_layer_id = f"cli-run-output-{suffix}"
                    suffix += 1
                from ..project.layers import geojson_layer

                output_layer = geojson_layer("CLI Output", result_fc)
                output_layer["id"] = output_layer_id
                out_project["layers"].append(output_layer)
            output_path.write_text(json.dumps(out_project, indent=2), encoding="utf-8")
        else:
            output_path.write_text(json.dumps(result_fc, indent=2), encoding="utf-8")

    return RunReport(
        input_path=str(target_path),
        output_path=str(output_path) if output_path is not None else None,
        steps_executed=summaries,
        applied_parameters=effective_params,
        output_feature_count=len(current_features),
    )
