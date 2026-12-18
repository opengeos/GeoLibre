"""Headless model and project workflow runner for the GeoLibre CLI."""

from __future__ import annotations

import copy
import json
import math
import warnings
from collections import deque
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from ..authoring import feature_bbox as _feature_bbox
from ..authoring import flatten_positions
from ._reactive import (
    _get_layer_features as _layer_features,
)
from ._reactive import (
    _tuples_to_lists,
    collect_derived_model_ids,
    execute_reactive_derivations,
)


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
    model_parameters: dict[str, dict[str, Any]] = field(default_factory=dict)
    output_feature_count: int = 0
    derived_layers_executed: list[dict[str, Any]] = field(default_factory=list)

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


def _is_position(value: Any) -> bool:
    """Return whether ``value`` is a flat GeoJSON position with numeric x and y.

    Args:
        value: A candidate GeoJSON position.

    Returns:
        True when ``value`` is a list whose first two items are real numbers
        (booleans excluded), otherwise False.
    """
    return (
        isinstance(value, list)
        and len(value) >= 2
        and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in value[:2])
    )


def _collection_centroid(geom: dict[str, Any]) -> tuple[float, float] | None:
    """Compute a GeometryCollection centroid using GEOS accumulation order.

    Members of the highest dimension present win, as in GEOS. Malformed
    members (nested Point positions, boolean or non-numeric ordinates) are
    skipped. Collections nested more than 32 levels deep are not followed
    past that depth, and a contribution that would overflow the running sums
    is skipped.

    Args:
        geom: A GeoJSON GeometryCollection mapping.

    Returns:
        The ``(x, y)`` centroid, or None when no member is usable.
    """
    sums = [[0.0, 0.0, 0.0] for _ in range(3)]

    def accumulate(dimension: int, result: tuple[float, float, float] | None) -> None:
        if result is None or result[0] < 0.0 or not all(math.isfinite(v) for v in result):
            return
        weight, x, y = result
        if weight > 0.0:
            updated = [
                sums[dimension][0] + weight,
                sums[dimension][1] + weight * x,
                sums[dimension][2] + weight * y,
            ]
            if all(math.isfinite(v) for v in updated):
                sums[dimension] = updated
        elif dimension == 1:
            accumulate(0, (1.0, x, y))

    def add(member: Any, depth: int = 0) -> None:
        if not isinstance(member, dict) or depth >= 32:
            return
        try:
            gtype = member.get("type")
            coords = member.get("coordinates")
            if gtype == "Point":
                if _is_position(coords):
                    pts: list[tuple[float, float]] = []
                    flatten_positions(coords, pts)
                    if len(pts) == 1:
                        accumulate(0, (1.0, pts[0][0], pts[0][1]))
            elif gtype in {"MultiPoint", "MultiLineString", "MultiPolygon"} and isinstance(
                coords, list
            ):
                child_type = gtype.removeprefix("Multi")
                for child in coords:
                    add({"type": child_type, "coordinates": child}, depth)
            elif (
                gtype == "LineString"
                and isinstance(coords, list)
                and all(_is_position(c) for c in coords)
            ):
                accumulate(1, _line_centroid(coords))
            elif (
                gtype == "Polygon"
                and isinstance(coords, list)
                and coords
                and all(
                    isinstance(ring, list) and all(_is_position(c) for c in ring) for ring in coords
                )
            ):
                area = _polygon_area_centroid(coords)
                rings = [_line_centroid(ring) for ring in coords if isinstance(ring, list)]
                if area is not None and area[0] > 0.0:
                    accumulate(2, area)
                for ring in rings:
                    accumulate(1, ring)
            elif gtype == "GeometryCollection" and isinstance(member.get("geometries"), list):
                for child in member["geometries"]:
                    add(child, depth + 1)
        except (ArithmeticError, TypeError, ValueError):
            # Skip malformed collection members and continue with valid siblings.
            pass

    add(geom)
    for weight, sx, sy in reversed(sums):
        if weight > 0.0:
            result = (sx / weight, sy / weight)
            return result if all(math.isfinite(v) for v in result) else None
    return None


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
    if gtype == "GeometryCollection":
        return _collection_centroid(geom)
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
    flatten_positions(coords, pts)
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
_TRUE_STRINGS = frozenset({"true", "1", "yes", "on"})
_FALSE_STRINGS = frozenset({"", "false", "0", "no", "off"})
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


def _boolean_param(raw: Any) -> bool | None:
    """Read a checkbox parameter like the sibling backend and browser engines.

    This intentionally mirrors ``vector_ops._boolean_param`` instead of importing
    across packages. Missing or ``None`` values are false; booleans pass through;
    finite numbers use zero/non-zero truthiness; and strings must be one of the
    recognized true/false spellings. Other values are invalid.

    Args:
        raw: The raw parameter value as read from the workflow step.

    Returns:
        The parsed boolean, or ``None`` when the value is not a recognized
        checkbox value (a list, a dict, NaN, an unknown string), so the caller
        can reject it.
    """
    if raw is None:
        return False
    # `bool` first: it is an `int` subclass, so the numeric branch would swallow it.
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        try:
            finite = math.isfinite(raw)
        except OverflowError:
            # Match the browser's rejection of an integer that becomes Infinity.
            return None
        return raw != 0 if finite else None
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text in _TRUE_STRINGS:
            return True
        if text in _FALSE_STRINGS:
            return False
        return None
    return None


def _execute_step(
    tool_id: str,
    features: list[dict[str, Any]],
    params: dict[str, Any],
    *,
    allow_merge: bool = False,
) -> list[dict[str, Any]]:
    """Execute one vector processing step on *features*.

    Non-mutation invariant: callers may pass shallow list views of a project
    layer's feature list (such as ``list(_layer_features(layer))``). Every tool
    branch constructs new feature dicts or deep-copies inputs rather than
    mutating elements of *features* in place.
    """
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
        per_feature = _boolean_param(params.get("per_feature", params.get("perFeature")))
        if per_feature is None:
            raise ValueError("bounding box per_feature must be true or false")
        if per_feature:
            out: list[dict[str, Any]] = []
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
                                [
                                    [minx, miny],
                                    [maxx, miny],
                                    [maxx, maxy],
                                    [minx, maxy],
                                    [minx, miny],
                                ]
                            ],
                        },
                        "properties": copy.deepcopy(feat.get("properties") or {}),
                    }
                )
            return out
        minx = miny = float("inf")
        maxx = maxy = float("-inf")
        found = False
        for feat in features:
            b = _feature_bbox(feat)
            if b is None:
                continue
            found = True
            minx = min(minx, b[0])
            miny = min(miny, b[1])
            maxx = max(maxx, b[2])
            maxy = max(maxy, b[3])
        if not found:
            return []
        return [
            {
                "type": "Feature",
                "id": None,
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy], [minx, miny]]
                    ],
                },
                "properties": {},
            }
        ]

    if normalized == "buffer":
        raw_units = params.get("units")
        units = "kilometers" if raw_units is None else str(raw_units).strip().lower()
        if units not in _BUFFER_UNIT_TO_KM:
            raise ValueError(
                f"Unsupported buffer units: '{units}' "
                "(expected meters, kilometers, miles, or feet)."
            )
        raw_side = params.get("side")
        side = "outside" if raw_side is None else str(raw_side).strip().lower()
        if side not in ("outside", "inside"):
            raise ValueError(f"Unsupported buffer side: '{side}' (expected 'outside' or 'inside').")
        dissolve_result = _boolean_param(params.get("dissolve"))
        if dissolve_result is None:
            raise ValueError("buffer dissolve must be true or false")
        raw_distance = params.get("distance")
        distance = float(1.0 if raw_distance is None else raw_distance)
        if not math.isfinite(distance) or distance <= 0:
            raise ValueError(f"buffer requires a positive finite distance, got {distance!r}.")
        km = distance * _BUFFER_UNIT_TO_KM[units]
        radius_deg = km / 111.32
        signed_radius = -radius_deg if side == "inside" else radius_deg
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
                buffered_scaled = scaled.buffer(signed_radius)
                if buffered_scaled.is_empty:
                    continue
                buffered = affinity_mod.scale(
                    buffered_scaled, xfact=1.0 / cos_lat, yfact=1.0, origin=(shp.centroid.x, cy)
                )
                out_geom = _tuples_to_lists(mapping_fn(buffered))
            elif side == "inside":
                raise RuntimeError(
                    "Inward buffering (side='inside') requires shapely: "
                    "pip install 'geolibre[vector]'"
                )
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
        if dissolve_result and out:
            return _execute_step("dissolve", out, {})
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
                        "geometry": _tuples_to_lists(mapping_fn(dissolved)),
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

    if normalized == "simplify":
        raw_tol = params.get("tolerance")
        if isinstance(raw_tol, bool):
            raise ValueError(
                f"simplify requires a non-negative finite numeric tolerance, got {raw_tol!r}."
            )
        tolerance = 0.01 if raw_tol is None else float(raw_tol)
        if not math.isfinite(tolerance) or tolerance < 0:
            raise ValueError(
                f"simplify requires a non-negative finite tolerance, got {tolerance!r}."
            )
        raw_pt = params.get("preserve_topology", params.get("preserveTopology", True))
        if isinstance(raw_pt, str):
            preserve_topology = raw_pt.strip().lower() not in ("false", "0", "no", "off", "")
        else:
            preserve_topology = raw_pt is None or bool(raw_pt)
        shapely_helpers = None
        try:
            from shapely.geometry import mapping, shape  # type: ignore[import-untyped]

            shapely_helpers = (shape, mapping)
        except ImportError:
            shapely_helpers = None

        def _dp_simplify(pts: list[Any], tol: float) -> list[Any]:
            n = len(pts)
            if n <= 2 or tol <= 0:
                return pts
            keep = [False] * n
            keep[0] = True
            keep[n - 1] = True
            stack: list[tuple[int, int]] = [(0, n - 1)]
            while stack:
                start, end = stack.pop()
                if end - start <= 1:
                    continue
                x1, y1 = float(pts[start][0]), float(pts[start][1])
                x2, y2 = float(pts[end][0]), float(pts[end][1])
                dx, dy = x2 - x1, y2 - y1
                seg_len_sq = dx * dx + dy * dy
                max_dist = -1.0
                max_idx = start
                for idx in range(start + 1, end):
                    px, py = float(pts[idx][0]), float(pts[idx][1])
                    if seg_len_sq == 0.0:
                        dist = math.hypot(px - x1, py - y1)
                    else:
                        # Distance to the clamped replacement segment (matching Shapely/GEOS)
                        t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / seg_len_sq))
                        proj_x = x1 + t * dx
                        proj_y = y1 + t * dy
                        dist = math.hypot(px - proj_x, py - proj_y)
                    if dist > max_dist:
                        max_dist = dist
                        max_idx = idx
                if max_dist > tol:
                    keep[max_idx] = True
                    stack.append((start, max_idx))
                    stack.append((max_idx, end))
            return [pts[i] for i in range(n) if keep[i]]

        def _simplify_geom_fallback(geom: dict[str, Any], tol: float) -> dict[str, Any]:
            gtype = geom.get("type")
            coords = geom.get("coordinates")
            if (
                gtype in ("LineString", "MultiLineString", "Polygon", "MultiPolygon")
                and isinstance(coords, list)
                and preserve_topology
                and tol > 0
            ):
                raise RuntimeError(
                    f"Simplifying '{gtype}' geometries with preserve_topology=True requires "
                    "shapely: pip install 'geolibre[vector]' (or pass preserveTopology=false)."
                )
            if gtype == "LineString" and isinstance(coords, list):
                return {"type": "LineString", "coordinates": _dp_simplify(coords, tol)}
            if gtype == "MultiLineString" and isinstance(coords, list):
                return {
                    "type": "MultiLineString",
                    "coordinates": [_dp_simplify(line, tol) for line in coords],
                }
            if gtype in ("Polygon", "MultiPolygon") and isinstance(coords, list):
                if gtype == "Polygon":
                    rings = []
                    for ring in coords:
                        simplified = _dp_simplify(ring, tol)
                        if len(simplified) < 4:
                            simplified = ring
                        rings.append(simplified)
                    return {"type": "Polygon", "coordinates": rings}
                polys = []
                for poly in coords:
                    rings = []
                    for ring in poly:
                        simplified = _dp_simplify(ring, tol)
                        if len(simplified) < 4:
                            simplified = ring
                        rings.append(simplified)
                    polys.append(rings)
                return {"type": "MultiPolygon", "coordinates": polys}
            return copy.deepcopy(geom)

        out = []
        for feat in features:
            geom = feat.get("geometry")
            if not isinstance(geom, dict):
                out.append(copy.deepcopy(feat))
                continue
            if shapely_helpers is not None:
                shape_fn, mapping_fn = shapely_helpers
                simplified = shape_fn(geom).simplify(tolerance, preserve_topology=preserve_topology)
                out_geom = _tuples_to_lists(mapping_fn(simplified))
            else:
                out_geom = _simplify_geom_fallback(geom, tolerance)
            out.append(
                {
                    "type": "Feature",
                    "id": feat.get("id"),
                    "geometry": out_geom,
                    "properties": copy.deepcopy(feat.get("properties") or {}),
                }
            )
        return out

    if allow_merge and normalized in ("merge", "concat", "combine"):
        return [copy.deepcopy(feat) for feat in features]

    raise ValueError(f"Unsupported headless CLI tool: '{tool_id}'")


def _resolve_param_value(value: Any, overrides: dict[str, Any]) -> Any:
    if isinstance(value, str) and value.startswith("$param:"):
        param_name = value[len("$param:") :]
        if param_name not in overrides:
            raise ValueError(f"Unbound parameter reference: '$param:{param_name}'")
        return copy.deepcopy(overrides[param_name])
    if isinstance(value, dict):
        return {k: _resolve_param_value(v, overrides) for k, v in value.items()}
    if isinstance(value, list):
        return [_resolve_param_value(item, overrides) for item in value]
    return value


def _resolve_param_refs(
    step_params: dict[str, Any],
    overrides: dict[str, Any],
) -> dict[str, Any]:
    resolved: dict[str, Any] = {}
    for k, v in step_params.items():
        resolved[k] = _resolve_param_value(v, overrides)
    return resolved


def _collect_param_refs(value: Any, target: set[str]) -> None:
    """Collect parameter names referenced via ``$param:<name>`` inside ``value``."""
    if isinstance(value, str) and value.startswith("$param:"):
        param_name = value[len("$param:") :]
        if param_name:
            target.add(param_name)
    elif isinstance(value, dict):
        for v in value.values():
            _collect_param_refs(v, target)
    elif isinstance(value, list):
        for item in value:
            _collect_param_refs(item, target)


def _collect_param_defaults(container: Any, target: dict[str, Any]) -> None:
    """Populate ``target`` with default parameter values from a dict or list."""
    if isinstance(container, dict):
        for k, v in container.items():
            if isinstance(k, str) and k:
                target[k] = v
    elif isinstance(container, list):
        for param_def in container:
            if not isinstance(param_def, dict):
                continue
            pid = param_def.get("id") or param_def.get("name")
            if isinstance(pid, str) and pid:
                if "value" in param_def:
                    target[pid] = param_def["value"]
                elif "defaultValue" in param_def:
                    target[pid] = param_def["defaultValue"]
                elif "default" in param_def:
                    target[pid] = param_def["default"]


def _load_geojson_input(
    raw_input: Any, *, base_dir: Path, allow_external_paths: bool = False
) -> list[dict[str, Any]]:
    """Load a GeoJSON FeatureCollection from an inline dict or file path."""
    if isinstance(raw_input, dict):
        if raw_input.get("type") != "FeatureCollection" or not isinstance(
            raw_input.get("features"), list
        ):
            raise ValueError("Model inline input must be a GeoJSON FeatureCollection.")
        return copy.deepcopy(raw_input["features"])
    if isinstance(raw_input, str):
        in_path = Path(raw_input).expanduser() if allow_external_paths else Path(raw_input)
        if allow_external_paths:
            resolved_input = (
                in_path.resolve() if in_path.is_absolute() else (Path.cwd() / in_path).resolve()
            )
        else:
            if in_path.is_absolute():
                raise ValueError(
                    f"Model input path '{raw_input}' must be relative to the model directory."
                )
            resolved_base = base_dir.resolve()
            resolved_input = (resolved_base / in_path).resolve()
            if not resolved_input.is_relative_to(resolved_base):
                raise ValueError(
                    f"Model input path '{raw_input}' resolves outside '{resolved_base}'."
                )
        if not resolved_input.exists():
            raise ValueError(f"Model input file not found: {resolved_input}")
        loaded = json.loads(resolved_input.read_text(encoding="utf-8-sig"))
        if (
            not isinstance(loaded, dict)
            or loaded.get("type") != "FeatureCollection"
            or not isinstance(loaded.get("features"), list)
        ):
            raise ValueError(
                f"Model input file '{resolved_input}' must be a GeoJSON FeatureCollection."
            )
        return loaded["features"]
    raise ValueError("Model 'input' must be a GeoJSON FeatureCollection or file path.")


def _topological_sort_graph(
    graph: dict[str, Any],
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]], dict[str, list[dict[str, Any]]]]:
    """Validate a ``ProcessingModelGraph`` and return nodes in Kahn topological order.

    Returns:
        ``(ordered_nodes, incoming_edges_by_node, outgoing_edges_by_node)``

    Raises:
        ValueError: On missing/duplicate node IDs, invalid edge endpoints,
            self-edges, or cycles.
    """
    if not isinstance(graph, dict):
        raise ValueError("ProcessingModelGraph must be a JSON object.")
    raw_nodes = graph.get("nodes")
    if not isinstance(raw_nodes, list) or not raw_nodes:
        raise ValueError("ProcessingModelGraph 'nodes' must be a non-empty list.")
    raw_edges = graph.get("edges")
    if raw_edges is None:
        raw_edges = []
    if not isinstance(raw_edges, list):
        raise ValueError("ProcessingModelGraph 'edges' must be a list.")

    nodes_by_id: dict[str, dict[str, Any]] = {}
    node_order: list[str] = []
    for idx, node in enumerate(raw_nodes):
        if not isinstance(node, dict):
            raise ValueError(f"Graph node at index {idx} must be a JSON object.")
        node_id = node.get("id")
        if not isinstance(node_id, str) or not node_id.strip():
            raise ValueError(f"Graph node at index {idx} is missing a valid string 'id'.")
        if node_id in nodes_by_id:
            raise ValueError(f"Duplicate graph node id: '{node_id}'.")
        nodes_by_id[node_id] = node
        node_order.append(node_id)

    incoming: dict[str, list[dict[str, Any]]] = {nid: [] for nid in node_order}
    outgoing: dict[str, list[dict[str, Any]]] = {nid: [] for nid in node_order}
    indegree: dict[str, int] = {nid: 0 for nid in node_order}

    for idx, edge in enumerate(raw_edges):
        if not isinstance(edge, dict):
            raise ValueError(f"Graph edge at index {idx} must be a JSON object.")
        src = edge.get("from") if "from" in edge else edge.get("from_node")
        dst = edge.get("to") if "to" in edge else edge.get("to_node")
        edge_label = str(edge.get("id") or f"edge-{idx + 1}")
        if not isinstance(src, str) or not src.strip():
            raise ValueError(f"Graph edge '{edge_label}' is missing a valid 'from' node id.")
        if not isinstance(dst, str) or not dst.strip():
            raise ValueError(f"Graph edge '{edge_label}' is missing a valid 'to' node id.")
        if src not in nodes_by_id:
            raise ValueError(f"Graph edge '{edge_label}' references unknown source node '{src}'.")
        if dst not in nodes_by_id:
            raise ValueError(f"Graph edge '{edge_label}' references unknown target node '{dst}'.")
        if src == dst:
            raise ValueError(f"Graph edge '{edge_label}' forms a self-cycle on node '{src}'.")
        outgoing[src].append(edge)
        incoming[dst].append(edge)
        indegree[dst] += 1

    queue: deque[str] = deque(nid for nid in node_order if indegree[nid] == 0)
    ordered: list[dict[str, Any]] = []
    while queue:
        nid = queue.popleft()
        ordered.append(nodes_by_id[nid])
        for edge in outgoing[nid]:
            dst = edge.get("to") if "to" in edge else edge.get("to_node")
            indegree[dst] -= 1
            if indegree[dst] == 0:
                queue.append(dst)

    if len(ordered) != len(node_order):
        cycle_nodes = [nid for nid in node_order if indegree[nid] > 0]
        raise ValueError(
            "ProcessingModelGraph contains a cycle involving node(s): " + ", ".join(cycle_nodes)
        )

    return ordered, incoming, outgoing


def _resolve_layer_ref(
    ref: str,
    layers_by_id: dict[str, dict[str, Any]],
    layers_by_name: dict[str, list[dict[str, Any]]],
    context: str,
) -> dict[str, Any] | None:
    """Resolve a layer reference by exact ID first, then unique name.

    Raises:
        ValueError: If ``ref`` matches multiple layers by name.
    """
    if ref in layers_by_id:
        return layers_by_id[ref]
    matches = layers_by_name.get(ref, [])
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ValueError(
            f"{context} references ambiguous layer name '{ref}' ({len(matches)} matches)."
        )
    return None


def _should_run_graph(graph: Any, model_steps: list[dict[str, Any]]) -> bool:
    """Return True when a model should execute via its ``graph`` rather than ``steps``.

    An absent ``graph`` (``None``) or an empty placeholder (``{}`` or
    ``{"nodes": []}`` with no non-empty ``edges``) falls back to linear
    ``steps`` (or skips cleanly when there are no steps). Explicit malformed
    graphs (such as non-dict values, objects missing ``nodes`` with non-empty
    keys, or non-list ``nodes``) route to the graph validator so they raise
    instead of silently succeeding.
    """
    if graph is None:
        return False
    if not isinstance(graph, dict):
        return True
    if len(graph) == 0:
        return False
    if "nodes" not in graph:
        return True
    raw_nodes = graph.get("nodes")
    if isinstance(raw_nodes, list) and len(raw_nodes) == 0:
        raw_edges = graph.get("edges")
        if raw_edges is None or (isinstance(raw_edges, list) and len(raw_edges) == 0):
            return False
    return True


def _resolve_input_override(
    node_id: str,
    override_val: Any,
    *,
    layers_by_id: dict[str, dict[str, Any]],
    layers_by_name: dict[str, list[dict[str, Any]]],
    base_dir: Path,
) -> list[dict[str, Any]]:
    if isinstance(override_val, dict):
        return _load_geojson_input(override_val, base_dir=base_dir, allow_external_paths=True)
    if isinstance(override_val, str):
        ref = override_val.strip()
        target_layer = _resolve_layer_ref(
            ref, layers_by_id, layers_by_name, f"Input node '{node_id}'"
        )
        if target_layer is not None:
            return copy.deepcopy(_layer_features(target_layer))
        return _load_geojson_input(override_val, base_dir=base_dir, allow_external_paths=True)
    raise ValueError(
        f"Input node '{node_id}' override must be a layer reference, path, or FeatureCollection."
    )


def _resolve_input_node_features(
    node: dict[str, Any],
    *,
    layers_by_id: dict[str, dict[str, Any]],
    layers_by_name: dict[str, list[dict[str, Any]]],
    effective_params: dict[str, Any],
    cli_overrides: dict[str, Any],
    node_inputs: dict[str, Any],
    consumed_inputs: set[str],
    known_param_names: set[str],
    is_project: bool,
    default_features: list[dict[str, Any]],
    base_dir: Path,
) -> list[dict[str, Any]]:
    """Resolve features for a graph ``input`` node."""
    node_id = str(node["id"])

    # Dedicated --input / inputs namespace never collides with --param values.
    if node_id in node_inputs:
        consumed_inputs.add(node_id)
        return _resolve_input_override(
            node_id,
            node_inputs[node_id],
            layers_by_id=layers_by_id,
            layers_by_name=layers_by_name,
            base_dir=base_dir,
        )

    # Legacy --param <nodeId>=... override is rejected if <nodeId> collides with
    # a declared or referenced parameter name so values are never silently hijacked.
    if node_id in cli_overrides:
        if node_id in known_param_names:
            raise ValueError(
                f"Ambiguous parameter override '{node_id}': matches both an input node id "
                f"and a model parameter. Pass '--input {node_id}=...' (or inputs={{...}}) "
                "to override the input node."
            )
        return _resolve_input_override(
            node_id,
            cli_overrides[node_id],
            layers_by_id=layers_by_id,
            layers_by_name=layers_by_name,
            base_dir=base_dir,
        )

    raw_params = node.get("parameters") if isinstance(node.get("parameters"), dict) else {}
    if "layerId" in node:
        raw_layer_ref = node.get("layerId")
    elif "layer_id" in node:
        raw_layer_ref = node.get("layer_id")
    else:
        raw_layer_ref = raw_params.get("layer")

    if raw_layer_ref is not None:
        # Resolve parameter references exactly once on the selected raw binding.
        layer_ref = _resolve_param_value(raw_layer_ref, effective_params)
        if isinstance(layer_ref, dict):
            return _load_geojson_input(layer_ref, base_dir=base_dir)
        if isinstance(layer_ref, str) and layer_ref.strip():
            ref = layer_ref.strip()
            target_layer = _resolve_layer_ref(
                ref, layers_by_id, layers_by_name, f"Input node '{node_id}'"
            )
            if target_layer is not None:
                return copy.deepcopy(_layer_features(target_layer))
            # If not in project layers, allow a relative GeoJSON path for standalone models.
            if not is_project:
                return _load_geojson_input(ref, base_dir=base_dir)
            raise ValueError(f"Input node '{node_id}' references unknown layer '{ref}'.")

    if "geojson" in node or "input" in node:
        raw_inline = node.get("input") if "input" in node else node.get("geojson")
        return _load_geojson_input(raw_inline, base_dir=base_dir)

    if is_project:
        raise ValueError(
            f"Input node '{node_id}' is missing a 'layerId' binding (or explicit CLI override)."
        )
    return copy.deepcopy(default_features)


def _execute_model_graph(
    graph: dict[str, Any],
    *,
    layers_by_id: dict[str, dict[str, Any]],
    layers_by_name: dict[str, list[dict[str, Any]]],
    effective_params: dict[str, Any],
    cli_overrides: dict[str, Any],
    node_inputs: dict[str, Any],
    consumed_inputs: set[str],
    declared_param_names: set[str],
    is_project: bool,
    default_features: list[dict[str, Any]],
    base_dir: Path,
    outputs_by_node_id: dict[str, list[dict[str, Any]]] | None = None,
) -> tuple[list[StepRunSummary], list[tuple[str, list[dict[str, Any]]]]]:
    """Execute a ``ProcessingModelGraph`` DAG headlessly in topological order."""
    ordered, incoming, outgoing = _topological_sort_graph(graph)
    known_param_names = set(declared_param_names)
    _collect_param_refs(graph, known_param_names)
    node_outputs: dict[str, dict[str, list[dict[str, Any]]]] = {}
    summaries: list[StepRunSummary] = []
    named_outputs: list[tuple[str, list[dict[str, Any]]]] = []
    tool_node_ids: list[str] = []

    def _collect_incoming_by_port(nid: str) -> dict[str, list[dict[str, Any]]]:
        by_port: dict[str, list[dict[str, Any]]] = {}
        for idx, edge in enumerate(incoming[nid]):
            src = edge.get("from") if "from" in edge else edge.get("from_node")
            edge_label = str(edge.get("id") or f"edge-{idx + 1}")
            raw_from_port = edge.get("fromPort")
            if raw_from_port is None:
                raw_from_port = edge.get("from_port")
            from_port = (
                "out"
                if raw_from_port is None or (isinstance(raw_from_port, str) and not raw_from_port)
                else str(raw_from_port)
            )
            raw_to_port = edge.get("toPort")
            if raw_to_port is None:
                raw_to_port = edge.get("to_port")
            to_port = (
                "input"
                if raw_to_port is None or (isinstance(raw_to_port, str) and not raw_to_port)
                else str(raw_to_port)
            )
            src_ports = node_outputs.get(src, {})
            if from_port not in src_ports:
                raise ValueError(
                    f"Graph edge '{edge_label}' references unknown source port "
                    f"'{from_port}' on node '{src}'."
                )
            feats = src_ports[from_port]
            by_port.setdefault(to_port, []).extend(copy.deepcopy(feats))
        return by_port

    def _valid_tool_input_ports(tool_id: str) -> frozenset[str]:
        normalized = tool_id.strip().lower().replace("-", "_")
        if normalized in ("merge", "concat", "combine"):
            return frozenset({"input", "layer", "in", "layers"})
        return frozenset({"input", "layer", "in"})

    for node in ordered:
        node_id = str(node["id"])
        kind = str(node.get("kind") or "").strip().lower()
        if kind == "input":
            if incoming[node_id]:
                raise ValueError(f"Input node '{node_id}' cannot receive incoming edges.")
            feats = _resolve_input_node_features(
                node,
                layers_by_id=layers_by_id,
                layers_by_name=layers_by_name,
                effective_params=effective_params,
                cli_overrides=cli_overrides,
                node_inputs=node_inputs,
                consumed_inputs=consumed_inputs,
                known_param_names=known_param_names,
                is_project=is_project,
                default_features=default_features,
                base_dir=base_dir,
            )
            node_outputs[node_id] = {"out": feats}
            continue

        if kind == "tool":
            tool_id = str(
                node.get("toolId") or node.get("tool_id") or node.get("algorithm") or ""
            ).strip()
            if not tool_id:
                raise ValueError(f"Tool node '{node_id}' is missing 'toolId'.")
            step_params = _resolve_param_refs(
                node.get("parameters") if isinstance(node.get("parameters"), dict) else {},
                effective_params,
            )
            if incoming[node_id]:
                incoming_by_port = _collect_incoming_by_port(node_id)
                if len(incoming_by_port) > 1:
                    ports_list = ", ".join(sorted(incoming_by_port))
                    raise ValueError(
                        f"Tool node '{node_id}' ('{tool_id}') received edges targeting multiple "
                        f"distinct input ports ({ports_list}), which is unsupported by unary "
                        "headless tools."
                    )
                target_port, in_features = next(iter(incoming_by_port.items()))
                valid_ports = _valid_tool_input_ports(tool_id)
                if target_port not in valid_ports:
                    raise ValueError(
                        f"Tool node '{node_id}' ('{tool_id}') received edge targeting unknown "
                        f"destination port '{target_port}'."
                    )
            elif isinstance(step_params.get("layer"), str):
                ref = step_params["layer"]
                target_layer = _resolve_layer_ref(
                    ref, layers_by_id, layers_by_name, f"Tool node '{node_id}'"
                )
                if target_layer is None:
                    raise ValueError(f"Tool node '{node_id}' references unknown layer '{ref}'.")
                in_features = list(_layer_features(target_layer))
            else:
                if is_project:
                    raise ValueError(
                        f"Tool node '{node_id}' has no incoming edge or 'layer' parameter."
                    )
                in_features = copy.deepcopy(default_features)

            out_features = _execute_step(tool_id, in_features, step_params, allow_merge=True)
            node_outputs[node_id] = {
                "out": out_features,
                "output": out_features,
                "result": out_features,
            }
            tool_node_ids.append(node_id)
            summaries.append(
                StepRunSummary(
                    step_id=node_id,
                    tool_id=tool_id,
                    input_count=len(in_features),
                    output_count=len(out_features),
                )
            )
            continue

        if kind == "output":
            if not incoming[node_id]:
                raise ValueError(f"Output node '{node_id}' has no incoming edge.")
            incoming_by_port = _collect_incoming_by_port(node_id)
            unknown_out_ports = sorted(p for p in incoming_by_port if p not in ("in", "input"))
            if unknown_out_ports:
                raise ValueError(
                    f"Output node '{node_id}' received edge targeting unknown destination port "
                    f"'{unknown_out_ports[0]}'."
                )
            out_features = [feat for feats in incoming_by_port.values() for feat in feats]
            raw_name = node.get("name") or node_id
            resolved_name = str(_resolve_param_value(raw_name, effective_params))
            node_outputs[node_id] = {"in": out_features, "out": out_features}
            named_outputs.append((resolved_name, out_features))
            if outputs_by_node_id is not None:
                outputs_by_node_id[node_id] = out_features
            continue

        raise ValueError(f"Unsupported headless DAG node kind: '{kind}' on node '{node_id}'.")

    if not named_outputs and tool_node_ids:
        sink_tools = [nid for nid in tool_node_ids if not outgoing[nid]]
        for nid in sink_tools or [tool_node_ids[-1]]:
            sink_feats = node_outputs[nid]["out"]
            named_outputs.append((nid, sink_feats))
            if outputs_by_node_id is not None:
                outputs_by_node_id[nid] = sink_feats

    return summaries, named_outputs


def run_workflow(
    target_path: Path,
    *,
    output_path: Path | None = None,
    params: dict[str, Any] | None = None,
    inputs: dict[str, Any] | None = None,
) -> RunReport:
    """Execute a GeoLibre project or processing model headlessly.

    Supports both linear ``steps`` models and directed ``ProcessingModelGraph``
    DAGs (``nodes`` and ``edges``). Applies optional parameter overrides
    (``$param:name`` bindings, top-level ``parameters``, and ``appParameters``
    defaults with precedence project defaults < model defaults < CLI overrides),
    optional per-node input overrides (``inputs``, validated against actual
    ``input`` node IDs), executes each model, and writes the resulting GeoJSON
    or updated project JSON when ``output_path`` is set.

    Tool parity notes: ``bounding-box`` (``bounding_box``, ``bbox``, ``envelope``)
    emits a single collection-wide envelope polygon by default to match the
    desktop processing toolbox; pass ``perFeature: true`` (or ``per_feature: true``)
    to emit per-feature envelopes instead. Checkbox values follow the browser
    engine: booleans and finite numbers are accepted, recognized strings such as
    ``"true"`` and ``"off"`` are parsed, and ambiguous values are rejected. A
    buffer ``side`` defaults to ``"outside"`` only when missing or null; an
    explicitly empty side is invalid.
    """
    payload = json.loads(target_path.read_text(encoding="utf-8-sig"))
    if not isinstance(payload, dict):
        raise ValueError("Target file must be a JSON object (project or model).")

    overrides = dict(params or {})
    node_inputs = dict(inputs or {})

    # Merge project-level defaults before CLI overrides (precedence:
    # project defaults < model defaults < CLI overrides).
    project_defaults: dict[str, Any] = {}
    _collect_param_defaults(payload.get("parameters"), project_defaults)
    _collect_param_defaults(payload.get("appParameters"), project_defaults)
    base_declared_params = set(project_defaults)
    effective_params: dict[str, Any] = {**project_defaults, **overrides}

    # Determine whether this is a project (with layers + processingModels) or standalone model
    is_project = "layers" in payload and isinstance(payload["layers"], list)
    base_dir = target_path.parent
    layers_by_id: dict[str, dict[str, Any]] = {}
    layers_by_name: dict[str, list[dict[str, Any]]] = {}
    current_features: list[dict[str, Any]] = []
    initial_features: list[dict[str, Any]] = []
    summaries: list[StepRunSummary] = []
    graph_named_outputs: list[tuple[str, list[dict[str, Any]]]] = []
    per_model_parameters: dict[str, dict[str, Any]] = {}
    derived_layers_executed: list[dict[str, Any]] = []
    consumed_inputs: set[str] = set()
    ran_linear = False

    if is_project:
        # Update appParameters values in project snapshot before executing models/derivations
        app_params_by_id: dict[str, dict[str, Any]] = {}
        for param_def in payload.get("appParameters") or ():
            if isinstance(param_def, dict) and isinstance(param_def.get("id"), str):
                pid = param_def["id"]
                if pid in effective_params:
                    param_def["value"] = effective_params[pid]
                app_params_by_id[pid] = param_def

        default_input_layer_id: str | None = None
        for layer in payload["layers"]:
            if isinstance(layer, dict) and isinstance(layer.get("id"), str):
                layers_by_id[layer["id"]] = layer
                lname = layer.get("name")
                if isinstance(lname, str) and lname:
                    layers_by_name.setdefault(lname, []).append(layer)
                if default_input_layer_id is None:
                    feats = _layer_features(layer)
                    if feats:
                        default_input_layer_id = layer["id"]
                        current_features = copy.deepcopy(feats)

        def _get_default_input_features() -> list[dict[str, Any]]:
            if default_input_layer_id is not None:
                layer_obj = layers_by_id.get(default_input_layer_id)
                if isinstance(layer_obj, dict):
                    return copy.deepcopy(_layer_features(layer_obj))
            return []

        derived_model_ids = collect_derived_model_ids(payload["layers"])
        models = payload.get("processingModels") or payload.get("models") or []
        ordinary_models: list[dict[str, Any]] = []
        used_model_keys: set[str] = set()
        for model_idx, model in enumerate(models):
            if not isinstance(model, dict):
                continue
            if isinstance(model.get("id"), str) and model["id"] in derived_model_ids:
                continue
            model_defaults: dict[str, Any] = {}
            _collect_param_defaults(model.get("parameters"), model_defaults)
            model_declared_params = base_declared_params | set(model_defaults)
            # Precedence: project defaults < model defaults < CLI overrides.
            model_params = {**project_defaults, **model_defaults, **overrides}
            base_model_key = str(model.get("id") or model.get("name") or f"model-{model_idx + 1}")
            model_key = base_model_key
            key_suffix = 2
            while model_key in used_model_keys:
                model_key = f"{base_model_key}-{key_suffix}"
                key_suffix += 1
            used_model_keys.add(model_key)
            graph = model.get("graph")
            raw_steps = model.get("steps")
            model_steps = (
                [s for s in raw_steps if isinstance(s, dict)] if isinstance(raw_steps, list) else []
            )
            is_graph = _should_run_graph(graph, model_steps)
            if not is_graph and not model_steps:
                continue
            ordinary_models.append(
                {
                    "index": model_idx,
                    "model": model,
                    "model_key": model_key,
                    "model_params": model_params,
                    "declared_params": model_declared_params,
                    "is_graph": is_graph,
                    "graph": graph,
                    "steps": model_steps,
                }
            )

        ran_any_model = False
        linear_step_counter = 0

        def _run_ordinary_model(item: dict[str, Any]) -> list[StepRunSummary]:
            nonlocal current_features, ran_linear, ran_any_model, linear_step_counter
            model = item["model"]
            model_key = item["model_key"]
            model_params = item["model_params"]
            model_declared_params = item["declared_params"]
            graph = item["graph"]
            model_steps = item["steps"]
            local_summaries: list[StepRunSummary] = []

            if item["is_graph"]:
                if isinstance(graph, dict) and graph.get("nodes") and model_steps:
                    warnings.warn(
                        f"Model '{model.get('name') or model.get('id') or 'unnamed'}' defines "
                        "both 'graph' and 'steps'; executing 'graph' and ignoring 'steps'.",
                        UserWarning,
                        stacklevel=2,
                    )
                g_summaries, g_outputs = _execute_model_graph(
                    graph,
                    layers_by_id=layers_by_id,
                    layers_by_name=layers_by_name,
                    effective_params=model_params,
                    cli_overrides=overrides,
                    node_inputs=node_inputs,
                    consumed_inputs=consumed_inputs,
                    declared_param_names=model_declared_params,
                    is_project=True,
                    default_features=_get_default_input_features(),
                    base_dir=base_dir,
                )
                per_model_parameters[model_key] = dict(model_params)
                local_summaries.extend(g_summaries)
                graph_named_outputs.extend(g_outputs)
                if g_outputs:
                    current_features = [feat for _name, feats in g_outputs for feat in feats]
                    for out_name, out_feats in g_outputs:
                        synthetic_layer = {
                            "id": f"graph-output:{len(graph_named_outputs)}:{out_name}",
                            "name": out_name,
                            "type": "geojson",
                            "geojson": {
                                "type": "FeatureCollection",
                                "features": copy.deepcopy(out_feats),
                            },
                        }
                        # Register by name only so duplicate output names trigger ambiguity checks.
                        layers_by_name.setdefault(out_name, []).append(synthetic_layer)
                ran_any_model = True
            elif model_steps:
                per_model_parameters[model_key] = dict(model_params)
                for local_idx, step in enumerate(model_steps):
                    linear_step_counter += 1
                    step_id = str(step.get("id") or f"step-{linear_step_counter}")
                    tool_id = str(step.get("toolId") or step.get("algorithm") or "")
                    if not tool_id:
                        raise ValueError(f"Step '{step_id}' is missing toolId.")
                    step_params = _resolve_param_refs(
                        step.get("parameters") if isinstance(step.get("parameters"), dict) else {},
                        model_params,
                    )
                    # Each model's first step selects its own named input layer (or falls back
                    # to the project's refreshed default layer); subsequent steps chain.
                    if local_idx == 0:
                        if isinstance(step_params.get("layer"), str):
                            layer_ref = step_params["layer"]
                            target_layer = _resolve_layer_ref(
                                layer_ref, layers_by_id, layers_by_name, f"Step '{step_id}'"
                            )
                            if target_layer is None:
                                raise ValueError(
                                    f"Step '{step_id}' references unknown layer '{layer_ref}'."
                                )
                            current_features = list(_layer_features(target_layer))
                        else:
                            current_features = _get_default_input_features()
                    in_count = len(current_features)
                    current_features = _execute_step(tool_id, current_features, step_params)
                    local_summaries.append(
                        StepRunSummary(
                            step_id=step_id,
                            tool_id=tool_id,
                            input_count=in_count,
                            output_count=len(current_features),
                        )
                    )
                ran_linear = True
                ran_any_model = True
            return local_summaries

        # Schedule reactive layer derivations and unclaimed ordinary models
        # together in dependency order.
        d_summaries, d_records, d_last_features = execute_reactive_derivations(
            payload,
            layers_by_id=layers_by_id,
            layers_by_name=layers_by_name,
            effective_params=effective_params,
            project_defaults=project_defaults,
            app_params_by_id=app_params_by_id,
            cli_overrides=overrides,
            node_inputs=node_inputs,
            consumed_inputs=consumed_inputs,
            declared_param_names=base_declared_params,
            base_dir=base_dir,
            resolve_layer_ref=_resolve_layer_ref,
            resolve_param_refs=_resolve_param_refs,
            resolve_param_value=_resolve_param_value,
            collect_param_defaults=_collect_param_defaults,
            execute_step=_execute_step,
            execute_model_graph=_execute_model_graph,
            step_summary_cls=StepRunSummary,
            ordinary_models=ordinary_models,
            default_input_layer_id=default_input_layer_id,
            run_ordinary_model=_run_ordinary_model,
            per_model_parameters=per_model_parameters,
        )
        summaries.extend(d_summaries)
        derived_layers_executed.extend(d_records)

        if d_last_features is not None and not ran_any_model:
            current_features = copy.deepcopy(d_last_features)
    else:
        raw_input = payload.get("input") if "input" in payload else payload.get("geojson")
        if raw_input is not None:
            current_features = _load_geojson_input(raw_input, base_dir=base_dir)
        initial_features = copy.deepcopy(current_features)

        graph = payload.get("graph")
        if graph is None and "nodes" in payload:
            graph = payload
        raw_steps = payload.get("steps")
        standalone_steps = (
            [s for s in raw_steps if isinstance(s, dict)] if isinstance(raw_steps, list) else []
        )
        if _should_run_graph(graph, standalone_steps):
            if isinstance(graph, dict) and graph.get("nodes") and standalone_steps:
                warnings.warn(
                    "Model defines both 'graph' and 'steps'; "
                    "executing 'graph' and ignoring 'steps'.",
                    UserWarning,
                    stacklevel=2,
                )
            g_summaries, g_outputs = _execute_model_graph(
                graph,
                layers_by_id=layers_by_id,
                layers_by_name=layers_by_name,
                effective_params=effective_params,
                cli_overrides=overrides,
                node_inputs=node_inputs,
                consumed_inputs=consumed_inputs,
                declared_param_names=base_declared_params,
                is_project=False,
                default_features=initial_features,
                base_dir=base_dir,
            )
            summaries.extend(g_summaries)
            graph_named_outputs.extend(g_outputs)
            current_features = [feat for _name, feats in g_outputs for feat in feats]
        else:
            for idx, step in enumerate(standalone_steps):
                step_id = str(step.get("id") or f"step-{idx + 1}")
                tool_id = str(step.get("toolId") or step.get("algorithm") or "")
                if not tool_id:
                    raise ValueError(f"Step '{step_id}' is missing toolId.")
                step_params = _resolve_param_refs(
                    step.get("parameters") if isinstance(step.get("parameters"), dict) else {},
                    effective_params,
                )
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

    unused_inputs = sorted(set(node_inputs) - consumed_inputs)
    if unused_inputs:
        raise ValueError(
            "Unknown graph input override(s) did not match any 'input' node: "
            + ", ".join(unused_inputs)
            + "."
        )

    result_fc = {"type": "FeatureCollection", "features": current_features}
    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        if output_path.name.endswith((".geolibre.json", ".geolibre")) and is_project:
            from ..authoring import MAX_PROJECT_BYTES
            from ..project.credentials import redact_credentials
            from ..project.layers import geojson_layer

            out_project = redact_credentials(payload)
            existing_ids = {
                layer.get("id") for layer in out_project["layers"] if isinstance(layer, dict)
            }
            if graph_named_outputs:
                for out_name, out_feats in graph_named_outputs:
                    base_id = (
                        "cli-run-output"
                        if len(graph_named_outputs) == 1 and not ran_linear
                        else f"cli-run-output-{out_name.lower().replace(' ', '-')}"
                    )
                    output_layer_id = base_id
                    suffix = 2
                    while output_layer_id in existing_ids:
                        output_layer_id = f"{base_id}-{suffix}"
                        suffix += 1
                    existing_ids.add(output_layer_id)
                    output_layer = geojson_layer(
                        out_name, {"type": "FeatureCollection", "features": out_feats}
                    )
                    output_layer["id"] = output_layer_id
                    out_project["layers"].append(output_layer)
            if ran_linear:
                output_layer_id = "cli-run-output"
                suffix = 2
                while output_layer_id in existing_ids:
                    output_layer_id = f"cli-run-output-{suffix}"
                    suffix += 1
                existing_ids.add(output_layer_id)
                output_layer = geojson_layer("CLI Output", result_fc)
                output_layer["id"] = output_layer_id
                out_project["layers"].append(output_layer)
            encoded = json.dumps(out_project, indent=2).encode("utf-8")
            if len(encoded) > MAX_PROJECT_BYTES:
                raise ValueError(
                    f"Output project exceeds the {MAX_PROJECT_BYTES // (1024 * 1024)} MB limit."
                )
            output_path.write_bytes(encoded)
        else:
            output_path.write_text(json.dumps(result_fc, indent=2), encoding="utf-8")

    reported_parameters = (
        dict(next(iter(per_model_parameters.values())))
        if len(per_model_parameters) == 1
        else effective_params
    )
    return RunReport(
        input_path=str(target_path),
        output_path=str(output_path) if output_path is not None else None,
        steps_executed=summaries,
        applied_parameters=reported_parameters,
        model_parameters=per_model_parameters,
        output_feature_count=len(current_features),
        derived_layers_executed=derived_layers_executed,
    )
