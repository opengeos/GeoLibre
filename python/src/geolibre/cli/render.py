"""Headless PNG, SVG, GeoPDF, and multi-page atlas renderer for the GeoLibre CLI."""

from __future__ import annotations

import json
import math
import struct
import xml.sax.saxutils as saxutils
import zlib
from dataclasses import asdict, dataclass, field
from fractions import Fraction
from functools import lru_cache
from pathlib import Path
from typing import Any

from ..authoring import write_bytes_atomic

_WEB_MERCATOR_MAX_LAT = 85.0511287798
_GEOPDF_GPTS_PRECISION = 10


@dataclass
class RenderReport:
    """Structured result from rendering a project to image/vector/GeoPDF/atlas."""

    project_path: str
    format: str
    outputs: list[str] = field(default_factory=list)
    width: int = 800
    height: int = 600
    bbox: list[float] = field(default_factory=list)
    feature_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        """Serialize the report to a JSON-compatible dictionary."""
        return asdict(self)


def _hex_to_rgb(color: str | None, default: tuple[int, int, int]) -> tuple[int, int, int]:
    if not isinstance(color, str):
        return default
    raw = color.strip().lstrip("#")
    if len(raw) == 3:
        raw = "".join(ch * 2 for ch in raw)
    if len(raw) != 6:
        return default
    try:
        return (int(raw[0:2], 16), int(raw[2:4], 16), int(raw[4:6], 16))
    except ValueError:
        return default


def _collect_feature_coords(geom: dict[str, Any], pts: list[tuple[float, float]]) -> None:
    def walk(c: Any) -> None:
        if not isinstance(c, list) or not c:
            return
        xy = _finite_xy(c)
        if xy is not None:
            pts.append(xy)
            return
        for item in c:
            if isinstance(item, list):
                walk(item)

    if geom.get("type") == "GeometryCollection":
        for child in geom.get("geometries") or ():
            if isinstance(child, dict):
                _collect_feature_coords(child, pts)
    else:
        walk(geom.get("coordinates"))


def _clamp_web_mercator_lat(lat: float) -> float:
    return max(-_WEB_MERCATOR_MAX_LAT, min(_WEB_MERCATOR_MAX_LAT, lat))


def _format_geopdf_gpts_coordinate(value: float) -> str:
    value = 0.0 if round(value, _GEOPDF_GPTS_PRECISION) == 0 else value
    return f"{value:.{_GEOPDF_GPTS_PRECISION}f}"


def _serialized_geopdf_bounds(
    bbox: tuple[float, float, float, float],
) -> tuple[str, str, str, str]:
    west, south, east, north = bbox
    return (
        _format_geopdf_gpts_coordinate(west),
        _format_geopdf_gpts_coordinate(_clamp_web_mercator_lat(south)),
        _format_geopdf_gpts_coordinate(east),
        _format_geopdf_gpts_coordinate(_clamp_web_mercator_lat(north)),
    )


def _bounded_web_mercator_lat_span(
    south: float, north: float, min_span: float
) -> tuple[float, float]:
    """Clamp a generated extent and keep a non-zero span inside the Mercator domain."""
    south = _clamp_web_mercator_lat(south)
    north = _clamp_web_mercator_lat(north)
    min_span = min(max(min_span, 1e-9), 2 * _WEB_MERCATOR_MAX_LAT)
    if north - south >= min_span:
        return south, north

    half_span = min_span / 2.0
    center = (south + north) / 2.0
    center = max(
        -_WEB_MERCATOR_MAX_LAT + half_span,
        min(_WEB_MERCATOR_MAX_LAT - half_span, center),
    )
    return (
        _clamp_web_mercator_lat(center - half_span),
        _clamp_web_mercator_lat(center + half_span),
    )


def _compute_layers_bbox(layers: list[dict[str, Any]]) -> tuple[float, float, float, float]:
    pts: list[tuple[float, float]] = []
    for layer in layers:
        if layer.get("visible") is False:
            continue
        fc = layer.get("geojson")
        if not isinstance(fc, dict):
            continue
        for feat in fc.get("features") or ():
            if isinstance(feat, dict) and isinstance(feat.get("geometry"), dict):
                _collect_feature_coords(feat["geometry"], pts)
    if not pts:
        return (-180.0, -85.0, 180.0, 85.0)
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    minx, maxx = min(xs), max(xs)
    miny, maxy = min(ys), max(ys)
    dx = max(maxx - minx, 0.01)
    dy = max(maxy - miny, 0.01)
    pad_x = dx * 0.08
    pad_y = dy * 0.08
    south, north = _bounded_web_mercator_lat_span(miny - pad_y, maxy + pad_y, 2 * pad_y)
    return (
        max(-180.0, minx - pad_x),
        south,
        min(180.0, maxx + pad_x),
        north,
    )


def _web_mercator(lon: float, lat: float) -> tuple[float, float]:
    """Project WGS84 degrees to spherical Web Mercator (scale factor omitted)."""
    clamped_lat = _clamp_web_mercator_lat(lat)
    lat_rad = math.radians(clamped_lat)
    return (math.radians(lon), math.log(math.tan(math.pi / 4.0 + lat_rad / 2.0)))


@lru_cache(maxsize=128)
def _projection_frame(
    bbox: tuple[float, float, float, float],
    width: int,
    height: int,
    margin: int,
) -> tuple[float, float, float, float, float]:
    west, south, east, north = bbox
    west_x, south_y = _web_mercator(west, south)
    east_x, north_y = _web_mercator(east, north)
    span_x = max(east_x - west_x, 1e-9)
    span_y = max(north_y - south_y, 1e-9)
    inner_w = max(1, width - 2 * margin)
    inner_h = max(1, height - 2 * margin)
    scale = min(inner_w / span_x, inner_h / span_y)
    offset_x = margin + (inner_w - span_x * scale) / 2.0
    offset_y = margin + (inner_h - span_y * scale) / 2.0
    return west_x, north_y, scale, offset_x, offset_y


def _project(
    lon: float,
    lat: float,
    bbox: tuple[float, float, float, float],
    width: int,
    height: int,
    margin: int = 32,
) -> tuple[float, float]:
    west_x, north_y, scale, offset_x, offset_y = _projection_frame(bbox, width, height, margin)
    point_x, point_y = _web_mercator(lon, lat)
    px = offset_x + (point_x - west_x) * scale
    py = offset_y + (north_y - point_y) * scale
    return (px, py)


def _finite_xy(coord: Any) -> tuple[float, float] | None:
    if not isinstance(coord, list) or len(coord) < 2:
        return None
    if isinstance(coord[0], bool) or isinstance(coord[1], bool):
        return None
    try:
        lon, lat = float(coord[0]), float(coord[1])
    except (TypeError, ValueError, OverflowError):
        return None
    if not (math.isfinite(lon) and math.isfinite(lat)):
        return None
    return (lon, lat)


def _numeric_style(style: dict[str, Any], key: str, default: float) -> float:
    raw = style.get(key, default)
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return default
    try:
        val = float(raw)
    except OverflowError:
        return default
    return val if math.isfinite(val) else default


def _stroke_width(style: dict[str, Any], default: float, *, maximum: float | None = None) -> float:
    if style.get("strokeWidthUnit") == "meters":
        return default
    value = _numeric_style(style, "strokeWidth", default)
    if value < 0.0:
        return default
    return min(value, maximum) if maximum is not None else value


def _color_style(style: dict[str, Any], key: str, default: str) -> str:
    raw = style.get(key)
    return raw if isinstance(raw, str) and raw.strip() else default


def _iter_primitives(
    geom: dict[str, Any],
) -> tuple[
    list[tuple[float, float]],
    list[list[tuple[float, float]]],
    list[list[list[tuple[float, float]]]],
]:
    points: list[tuple[float, float]] = []
    lines: list[list[tuple[float, float]]] = []
    polygons: list[list[list[tuple[float, float]]]] = []
    gtype = geom.get("type")
    coords = geom.get("coordinates")

    if gtype == "Point":
        pt = _finite_xy(coords)
        if pt is not None:
            points.append(pt)
    elif gtype == "MultiPoint" and isinstance(coords, list):
        for raw_pt in coords:
            pt = _finite_xy(raw_pt)
            if pt is not None:
                points.append(pt)
    elif gtype == "LineString" and isinstance(coords, list):
        pts = [pt for c in coords if (pt := _finite_xy(c)) is not None]
        if len(pts) >= 2:
            lines.append(pts)
    elif gtype == "MultiLineString" and isinstance(coords, list):
        for line in coords:
            if isinstance(line, list):
                pts = [pt for c in line if (pt := _finite_xy(c)) is not None]
                if len(pts) >= 2:
                    lines.append(pts)
    elif gtype == "Polygon" and isinstance(coords, list) and coords:
        rings = [
            [pt for c in ring if (pt := _finite_xy(c)) is not None]
            for ring in coords
            if isinstance(ring, list)
        ]
        rings = [r for r in rings if len(r) >= 3]
        if rings:
            polygons.append(rings)
    elif gtype == "MultiPolygon" and isinstance(coords, list):
        for poly in coords:
            if isinstance(poly, list) and poly:
                rings = [
                    [pt for c in ring if (pt := _finite_xy(c)) is not None]
                    for ring in poly
                    if isinstance(ring, list)
                ]
                rings = [r for r in rings if len(r) >= 3]
                if rings:
                    polygons.append(rings)
    elif gtype == "GeometryCollection":
        for child in geom.get("geometries") or ():
            if isinstance(child, dict):
                cp, cl, cpoly = _iter_primitives(child)
                points.extend(cp)
                lines.extend(cl)
                polygons.extend(cpoly)
    return points, lines, polygons


def encode_png(width: int, height: int, rgba: bytes) -> bytes:
    """Encode an RGBA byte buffer into a valid PNG binary stream."""

    def chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    raw_rows = bytearray()
    row_stride = width * 4
    for y in range(height):
        raw_rows.append(0)  # Filter type 0 (None)
        start = y * row_stride
        raw_rows.extend(rgba[start : start + row_stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=6)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _blend_pixel(
    buf: bytearray,
    width: int,
    height: int,
    x: int,
    y: int,
    rgb: tuple[int, int, int],
    alpha: float,
) -> None:
    if x < 0 or y < 0 or x >= width or y >= height:
        return
    idx = (y * width + x) * 4
    a = max(0.0, min(1.0, alpha))
    inv = 1.0 - a
    buf[idx] = int(rgb[0] * a + buf[idx] * inv)
    buf[idx + 1] = int(rgb[1] * a + buf[idx + 1] * inv)
    buf[idx + 2] = int(rgb[2] * a + buf[idx + 2] * inv)
    buf[idx + 3] = 255


def _escape_attr(value: str) -> str:
    return saxutils.escape(value, {'"': "&quot;", "'": "&#39;"})


# Beyond this many pixels, segment clipping switches to exact arithmetic.
_EXACT_CLIP_THRESHOLD = 1e12


def _clip_line_to_rect(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    max_x: float,
    max_y: float,
) -> tuple[int, int, int, int] | None:
    """Clip a line segment to ``[0, max_x] x [0, max_y]`` using Liang-Barsky."""
    dx = x1 - x0
    dy = y1 - y0
    t0, t1 = 0.0, 1.0
    for p, q in ((-dx, x0), (dx, max_x - x0), (-dy, y0), (dy, max_y - y0)):
        if p == 0.0:
            if q < 0.0:
                return None
        else:
            r = q / p
            if p < 0.0:
                if r > t1:
                    return None
                if r > t0:
                    t0 = r
            else:
                if r < t0:
                    return None
                if r < t1:
                    t1 = r
    return (
        int(round(x0 + t0 * dx)),
        int(round(y0 + t0 * dy)),
        int(round(x0 + t1 * dx)),
        int(round(y0 + t1 * dy)),
    )


def _clip_segment_to_box(
    x0: float,
    y0: float,
    x1: float,
    y1: float,
    box: tuple[float, float, float, float],
) -> tuple[float, float, float, float] | None:
    """Clip a segment to ``box`` (min x, min y, max x, max y) using Liang-Barsky.

    Far-off ends are clipped with exact fractions, since in floats the segment's
    length can overflow and its clipped ends lose their precision.
    """
    coords: tuple[Any, ...] = (x0, y0, x1, y1, *box)
    if max(abs(value) for value in coords) > _EXACT_CLIP_THRESHOLD:
        coords = tuple(Fraction(value) for value in coords)
    x0, y0, x1, y1, min_x, min_y, max_x, max_y = coords
    dx = x1 - x0
    dy = y1 - y0
    t0, t1 = 0, 1
    for p, q in ((-dx, x0 - min_x), (dx, max_x - x0), (-dy, y0 - min_y), (dy, max_y - y0)):
        if p == 0:
            if q < 0:
                return None
        else:
            r = q / p
            if p < 0:
                if r > t1:
                    return None
                if r > t0:
                    t0 = r
            else:
                if r < t0:
                    return None
                if r < t1:
                    t1 = r
    ends = (x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy)
    lows = (min_x, min_y, min_x, min_y)
    highs = (max_x, max_y, max_x, max_y)
    return tuple(  # type: ignore[return-value]
        float(min(max(value, low), high)) for value, low, high in zip(ends, lows, highs)
    )


def _draw_line(
    buf: bytearray,
    width: int,
    height: int,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    rgb: tuple[int, int, int],
    alpha: float,
) -> None:
    clipped = _clip_line_to_rect(
        float(x0), float(y0), float(x1), float(y1), float(width - 1), float(height - 1)
    )
    if clipped is None:
        return
    x0, y0, x1, y1 = clipped
    dx = abs(x1 - x0)
    dy = -abs(y1 - y0)
    sx = 1 if x0 < x1 else -1
    sy = 1 if y0 < y1 else -1
    err = dx + dy
    while True:
        _blend_pixel(buf, width, height, x0, y0, rgb, alpha)
        if x0 == x1 and y0 == y1:
            break
        e2 = 2 * err
        if e2 >= dy:
            err += dy
            x0 += sx
        if e2 <= dx:
            err += dx
            y0 += sy


def _capsule_row_spans(
    width: int,
    height: int,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    radius: float,
) -> list[tuple[int, int, int]]:
    """Return inclusive pixel spans for a round-capped segment.

    Integer coordinates identify pixel centres, so pixel ``(x, y)`` is sampled at
    ``(x + 0.5, y + 0.5)``. The tiny positive centreline offset is a tie-breaker:
    inclusive boundary comparisons keep the bottom/right pixel and exclude the
    top/left pixel. Thus an integer stroke width covers exactly that many rows or
    columns without affecting non-boundary samples.
    """
    boundary_tie_break = 1e-6
    cx0, cy0 = x0 + 0.5 + boundary_tie_break, y0 + 0.5 + boundary_tie_break
    cx1, cy1 = x1 + 0.5 + boundary_tie_break, y1 + 0.5 + boundary_tie_break
    # Clip to the canvas widened by more than the radius. A cap at a clipped end
    # then lies off the canvas, and far-off vertices can't overflow the math below.
    pad = radius + 1.0
    box = (0.5 - pad, 0.5 - pad, width - 0.5 + pad, height - 0.5 + pad)
    clipped = _clip_segment_to_box(cx0, cy0, cx1, cy1, box)
    if clipped is None:
        return []
    cx0, cy0, cx1, cy1 = clipped

    min_y = max(0, math.ceil(min(cy0, cy1) - radius - 0.5))
    max_y = min(height - 1, math.floor(max(cy0, cy1) + radius - 0.5))
    if min_y > max_y:
        return []

    dx, dy = cx1 - cx0, cy1 - cy0
    length_squared = dx * dx + dy * dy
    length = math.sqrt(length_squared)
    radius_squared = radius * radius
    spans: list[tuple[int, int, int]] = []
    for y in range(min_y, max_y + 1):
        py = y + 0.5
        intervals: list[tuple[float, float]] = []

        # The two discs are the end caps.
        for cx, cy in ((cx0, cy0), (cx1, cy1)):
            disc_dx_squared = radius_squared - (py - cy) ** 2
            if disc_dx_squared >= 0.0:
                disc_dx = math.sqrt(max(0.0, disc_dx_squared))
                intervals.append((cx - disc_dx, cx + disc_dx))

        # Intersect this row with the swept rectangle. The capsule is convex, so
        # the union of the rectangle and cap intervals is one contiguous span.
        if length_squared > 0.0:
            row_dy = py - cy0
            left, right = -math.inf, math.inf
            if dx == 0.0:
                projection = dy * row_dy
                if projection < 0.0 or projection > length_squared:
                    left, right = 1.0, 0.0
            else:
                projection_bounds = sorted(
                    (cx0 - dy * row_dy / dx, cx0 + (length_squared - dy * row_dy) / dx)
                )
                left, right = max(left, projection_bounds[0]), min(right, projection_bounds[1])

            if dy == 0.0:
                if abs(dx * row_dy) > radius * length:
                    left, right = 1.0, 0.0
            else:
                strip_bounds = sorted(
                    (
                        cx0 + (dx * row_dy - radius * length) / dy,
                        cx0 + (dx * row_dy + radius * length) / dy,
                    )
                )
                left, right = max(left, strip_bounds[0]), min(right, strip_bounds[1])
            if left <= right:
                intervals.append((left, right))

        if not intervals:
            continue
        left = min(interval[0] for interval in intervals)
        right = max(interval[1] for interval in intervals)
        start_x = max(0, math.ceil(left - 0.5))
        end_x = min(width - 1, math.floor(right - 0.5))
        if start_x <= end_x:
            spans.append((y, start_x, end_x))
    return spans


def _draw_wide_paths(
    buf: bytearray,
    width: int,
    height: int,
    paths: list[list[tuple[int, int]]],
    rgb: tuple[int, int, int],
    alpha: float,
    stroke_width: float,
) -> None:
    """Rasterize paths as merged capsule spans and blend each covered pixel once."""
    radius = stroke_width / 2.0
    row_spans: dict[int, list[tuple[int, int]]] = {}
    for points in paths:
        for (x0, y0), (x1, y1) in zip(points, points[1:]):
            for y, start_x, end_x in _capsule_row_spans(width, height, x0, y0, x1, y1, radius):
                row_spans.setdefault(y, []).append((start_x, end_x))

    for y, spans in row_spans.items():
        spans.sort()
        start_x, end_x = spans[0]
        for next_start, next_end in spans[1:]:
            if next_start <= end_x + 1:
                end_x = max(end_x, next_end)
                continue
            for x in range(start_x, end_x + 1):
                _blend_pixel(buf, width, height, x, y, rgb, alpha)
            start_x, end_x = next_start, next_end
        for x in range(start_x, end_x + 1):
            _blend_pixel(buf, width, height, x, y, rgb, alpha)


def _fill_polygon(
    buf: bytearray,
    width: int,
    height: int,
    rings: list[list[tuple[float, float]]],
    rgb: tuple[int, int, int],
    alpha: float,
) -> None:
    valid_rings = [r for r in rings if len(r) >= 3]
    if not valid_rings:
        return
    ys = [p[1] for ring in valid_rings for p in ring]
    min_y = max(0, int(math.floor(min(ys))))
    max_y = min(height - 1, int(math.ceil(max(ys))))
    for y in range(min_y, max_y + 1):
        scan_y = y + 0.5
        intersections: list[float] = []
        for ring in valid_rings:
            n = len(ring)
            for i in range(n):
                x1, y1 = ring[i]
                x2, y2 = ring[(i + 1) % n]
                if (y1 <= scan_y < y2) or (y2 <= scan_y < y1):
                    t = (scan_y - y1) / (y2 - y1)
                    intersections.append(x1 + t * (x2 - x1))
        intersections.sort()
        for i in range(0, len(intersections) - 1, 2):
            start_x = max(0, int(math.floor(intersections[i])))
            end_x = min(width - 1, int(math.ceil(intersections[i + 1])))
            for x in range(start_x, end_x + 1):
                _blend_pixel(buf, width, height, x, y, rgb, alpha)


def _draw_circle(
    buf: bytearray,
    width: int,
    height: int,
    cx: int,
    cy: int,
    radius: int,
    fill_rgb: tuple[int, int, int],
    stroke_rgb: tuple[int, int, int],
    alpha: float,
) -> None:
    r2 = radius * radius
    inner_r2 = max(0, (radius - 1) * (radius - 1))
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            d2 = dx * dx + dy * dy
            if d2 <= r2:
                rgb = stroke_rgb if d2 >= inner_r2 and radius >= 3 else fill_rgb
                _blend_pixel(buf, width, height, cx + dx, cy + dy, rgb, alpha)


def _render_png_bytes(
    layers: list[dict[str, Any]],
    bbox: tuple[float, float, float, float],
    width: int,
    height: int,
) -> tuple[bytes, int]:
    buf = bytearray(width * height * 4)
    # Light cartographic canvas background (#f8fafc)
    buf[:] = b"\xf8\xfa\xfc\xff" * (width * height)

    # Subtle map frame
    frame_rgb = (203, 213, 225)
    _draw_line(buf, width, height, 16, 16, width - 17, 16, frame_rgb, 1.0)
    _draw_line(buf, width, height, width - 17, 16, width - 17, height - 17, frame_rgb, 1.0)
    _draw_line(buf, width, height, width - 17, height - 17, 16, height - 17, frame_rgb, 1.0)
    _draw_line(buf, width, height, 16, height - 17, 16, 16, frame_rgb, 1.0)

    feature_count = 0
    for layer in layers:
        if layer.get("visible") is False:
            continue
        fc = layer.get("geojson")
        if not isinstance(fc, dict):
            continue
        style = layer.get("style") if isinstance(layer.get("style"), dict) else {}
        opacity = float(layer.get("opacity", 1.0))
        fill_rgb = _hex_to_rgb(style.get("fillColor"), (37, 99, 235))
        stroke_rgb = _hex_to_rgb(style.get("strokeColor"), (15, 23, 42))
        # Bound raster work for pathological project styles while preserving useful widths.
        stroke_width = _stroke_width(style, 1.0, maximum=64.0)
        radius = max(2, min(16, int(round(_numeric_style(style, "circleRadius", 5.0)))))

        for feat in fc.get("features") or ():
            if not isinstance(feat, dict) or not isinstance(feat.get("geometry"), dict):
                continue
            feature_count += 1
            pts, lines, polys = _iter_primitives(feat["geometry"])
            for poly_rings in polys:
                proj_rings = [
                    [_project(lon, lat, bbox, width, height) for lon, lat in ring]
                    for ring in poly_rings
                ]
                _fill_polygon(buf, width, height, proj_rings, fill_rgb, opacity * 0.65)
                pixel_paths = [
                    [(int(round(px)), int(round(py))) for px, py in proj] for proj in proj_rings
                ]
                if stroke_width > 1.0:
                    _draw_wide_paths(
                        buf,
                        width,
                        height,
                        pixel_paths,
                        stroke_rgb,
                        opacity,
                        stroke_width,
                    )
                elif stroke_width > 0.0:
                    for pixel_path in pixel_paths:
                        for (x0, y0), (x1, y1) in zip(pixel_path, pixel_path[1:]):
                            _draw_line(
                                buf,
                                width,
                                height,
                                x0,
                                y0,
                                x1,
                                y1,
                                stroke_rgb,
                                opacity,
                            )
            pixel_paths = []
            for line in lines:
                proj = [_project(lon, lat, bbox, width, height) for lon, lat in line]
                pixel_paths.append([(int(round(px)), int(round(py))) for px, py in proj])
            if stroke_width > 1.0:
                _draw_wide_paths(
                    buf,
                    width,
                    height,
                    pixel_paths,
                    stroke_rgb,
                    opacity,
                    stroke_width,
                )
            elif stroke_width > 0.0:
                for pixel_path in pixel_paths:
                    for (x0, y0), (x1, y1) in zip(pixel_path, pixel_path[1:]):
                        _draw_line(
                            buf,
                            width,
                            height,
                            x0,
                            y0,
                            x1,
                            y1,
                            stroke_rgb,
                            opacity,
                        )
            for lon, lat in pts:
                px, py = _project(lon, lat, bbox, width, height)
                _draw_circle(
                    buf,
                    width,
                    height,
                    int(round(px)),
                    int(round(py)),
                    radius,
                    fill_rgb,
                    stroke_rgb,
                    opacity,
                )

    return encode_png(width, height, bytes(buf)), feature_count


def _render_svg_text(
    title: str,
    layers: list[dict[str, Any]],
    bbox: tuple[float, float, float, float],
    width: int,
    height: int,
) -> tuple[str, int]:
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}">',
        f'  <rect x="0" y="0" width="{width}" height="{height}" fill="#f8fafc" />',
        f'  <rect x="16" y="16" width="{width - 32}" height="{height - 32}" '
        f'fill="none" stroke="#cbd5e1" stroke-width="1" />',
        f'  <text x="24" y="34" font-family="sans-serif" font-size="14" '
        f'font-weight="600" fill="#0f172a">{saxutils.escape(title)}</text>',
    ]
    feature_count = 0
    for layer in layers:
        if layer.get("visible") is False:
            continue
        fc = layer.get("geojson")
        if not isinstance(fc, dict):
            continue
        style = layer.get("style") if isinstance(layer.get("style"), dict) else {}
        opacity = max(0.0, min(1.0, float(layer.get("opacity", 1.0))))
        fill = _color_style(style, "fillColor", "#2563eb")
        stroke = _color_style(style, "strokeColor", "#0f172a")
        stroke_w = _numeric_style(style, "strokeWidth", 1.5)
        radius = _numeric_style(style, "circleRadius", 5.0)

        for feat in fc.get("features") or ():
            if not isinstance(feat, dict) or not isinstance(feat.get("geometry"), dict):
                continue
            feature_count += 1
            pts, lines, polys = _iter_primitives(feat["geometry"])
            for poly_rings in polys:
                subpaths: list[str] = []
                for ring in poly_rings:
                    if len(ring) < 3:
                        continue
                    pts_ring = [_project(lon, lat, bbox, width, height) for lon, lat in ring]
                    segs = [f"M {pts_ring[0][0]:.2f},{pts_ring[0][1]:.2f}"]
                    segs.extend(f"L {px:.2f},{py:.2f}" for px, py in pts_ring[1:])
                    segs.append("Z")
                    subpaths.append(" ".join(segs))
                if subpaths:
                    d_attr = " ".join(subpaths)
                    parts.append(
                        f'  <path d="{d_attr}" fill="{_escape_attr(fill)}" '
                        f'fill-rule="evenodd" fill-opacity="{opacity * 0.65:.2f}" '
                        f'stroke="{_escape_attr(stroke)}" '
                        f'stroke-width="{stroke_w:.2f}" stroke-opacity="{opacity:.2f}" />'
                    )
            for line in lines:
                pts_line = [_project(lon, lat, bbox, width, height) for lon, lat in line]
                coords_str = " ".join(f"{px:.2f},{py:.2f}" for px, py in pts_line)
                esc_stroke = _escape_attr(stroke)
                parts.append(
                    f'  <polyline points="{coords_str}" fill="none" stroke="{esc_stroke}" '
                    f'stroke-width="{stroke_w:.2f}" stroke-opacity="{opacity:.2f}" />'
                )
            for lon, lat in pts:
                px, py = _project(lon, lat, bbox, width, height)
                parts.append(
                    f'  <circle cx="{px:.2f}" cy="{py:.2f}" r="{radius:.2f}" '
                    f'fill="{_escape_attr(fill)}" fill-opacity="{opacity:.2f}" '
                    f'stroke="{_escape_attr(stroke)}" stroke-width="1" />'
                )
    parts.append("</svg>\n")
    return "\n".join(parts), feature_count


def _render_geopdf_bytes(
    layers: list[dict[str, Any]],
    bbox: tuple[float, float, float, float],
    width: int,
    height: int,
) -> tuple[bytes, int]:
    """Emit a PDF 1.7 document with vector map graphics and ISO 32000-1 GeoPDF /VP metadata."""
    west, south, east, north = bbox
    margin = 32
    stream_lines = [
        "0.973 0.980 0.988 rg",
        f"0 0 {width} {height} re f",
        "0.796 0.835 0.882 RG 1 w",
        f"16 16 {width - 32} {height - 32} re S",
    ]
    feature_count = 0
    gstates: dict[tuple[float, float], str] = {}
    for layer in layers:
        if layer.get("visible") is False:
            continue
        fc = layer.get("geojson")
        if not isinstance(fc, dict):
            continue
        opacity = max(0.0, min(1.0, float(layer.get("opacity", 1.0))))
        if opacity <= 0.0:
            continue
        style = layer.get("style") if isinstance(layer.get("style"), dict) else {}
        stroke_width = _stroke_width(style, 1.2, maximum=64.0)
        fr, fg, fb = _hex_to_rgb(style.get("fillColor"), (37, 99, 235))
        sr, sg, sb = _hex_to_rgb(style.get("strokeColor"), (15, 23, 42))
        gs_key = (round(opacity * 0.65, 3), round(opacity, 3))
        gs_name = gstates.get(gs_key)
        if gs_name is None:
            gs_name = f"GS{len(gstates) + 1}"
            gstates[gs_key] = gs_name
        stream_lines.append("q")
        stream_lines.append(f"/{gs_name} gs")
        stream_lines.append(f"{fr / 255:.3f} {fg / 255:.3f} {fb / 255:.3f} rg")
        stroke_color = f"{sr / 255:.3f} {sg / 255:.3f} {sb / 255:.3f} RG"
        if stroke_width == 1.2:
            stream_lines.append(f"{stroke_color} 1.2 w")
        elif stroke_width > 0.0:
            stream_lines.append(f"{stroke_color} {max(stroke_width, 0.01):.2f} w")
        else:
            stream_lines.append(stroke_color)
        for feat in fc.get("features") or ():
            if not isinstance(feat, dict) or not isinstance(feat.get("geometry"), dict):
                continue
            feature_count += 1
            pts, lines, polys = _iter_primitives(feat["geometry"])
            for poly_rings in polys:
                cmds: list[str] = []
                for ring in poly_rings:
                    if len(ring) < 3:
                        continue
                    proj = [_project(lon, lat, bbox, width, height, margin) for lon, lat in ring]
                    # PDF coordinate origin is bottom-left
                    cmds.append(f"{proj[0][0]:.2f} {height - proj[0][1]:.2f} m")
                    cmds.extend(f"{px:.2f} {height - py:.2f} l" for px, py in proj[1:])
                    cmds.append("h")
                if cmds:
                    cmds.append("B*" if stroke_width > 0.0 else "f*")
                    stream_lines.append(" ".join(cmds))
            for line in lines:
                if len(line) < 2 or stroke_width <= 0.0:
                    continue
                proj = [_project(lon, lat, bbox, width, height, margin) for lon, lat in line]
                cmds = [f"{proj[0][0]:.2f} {height - proj[0][1]:.2f} m"]
                cmds.extend(f"{px:.2f} {height - py:.2f} l" for px, py in proj[1:])
                cmds.append("S")
                stream_lines.append(" ".join(cmds))
            if pts and stroke_width != 1.2:
                stream_lines.append("1.2 w")
            for lon, lat in pts:
                px, py = _project(lon, lat, bbox, width, height, margin)
                pdf_y = height - py
                r = 4.0
                stream_lines.append(f"{px - r:.2f} {pdf_y - r:.2f} {2 * r:.2f} {2 * r:.2f} re B")
            if pts and stroke_width > 0.0 and stroke_width != 1.2:
                stream_lines.append(f"{max(stroke_width, 0.01):.2f} w")
        stream_lines.append("Q")

    content_bytes = ("\n".join(stream_lines) + "\n").encode("ascii")
    # Compute the exact letterboxed pixel/point rectangle where the bbox is drawn
    # so ISO 32000-1 GeoPDF /Viewport /BBox matches the drawn geometry 1:1.
    vp_x0, vp_y_top = _project(west, north, bbox, width, height, margin)
    vp_x1, vp_y_bot = _project(east, south, bbox, width, height, margin)
    pdf_vp_y0 = height - vp_y_bot
    pdf_vp_y1 = height - vp_y_top
    gpts_west, gpts_south, gpts_east, gpts_north = _serialized_geopdf_bounds(bbox)
    web_mercator_wkt = (
        'PROJCS["WGS 84 / Pseudo-Mercator",'
        'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,'
        'AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],'
        'PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],'
        'UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],'
        'AUTHORITY["EPSG","4326"]],'
        'PROJECTION["Mercator_1SP"],PARAMETER["central_meridian",0],'
        'PARAMETER["scale_factor",1],PARAMETER["false_easting",0],'
        'PARAMETER["false_northing",0],UNIT["metre",1,AUTHORITY["EPSG","9001"]],'
        'AXIS["X",EAST],AXIS["Y",NORTH],'
        'EXTENSION["PROJ4","+proj=merc +a=6378137 +b=6378137 +lat_ts=0.0 +lon_0=0.0 '
        '+x_0=0.0 +y_0=0 +k=1.0 +units=m +nadgrids=@null +wktext +no_defs"],'
        'AUTHORITY["EPSG","3857"]]'
    )
    ext_gstate_entries = " ".join(
        f"/{name} << /Type /ExtGState /ca {fill_a:.3f} /CA {stroke_a:.3f} >>"
        for (fill_a, stroke_a), name in gstates.items()
    )
    resources_entry = (
        f" /Resources << /ExtGState << {ext_gstate_entries} >> >>" if ext_gstate_entries else ""
    )
    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] "
            f"/Contents 4 0 R /VP [5 0 R]{resources_entry} >>"
        ).encode("ascii"),
        (
            f"<< /Length {len(content_bytes)} >>\nstream\n".encode("ascii")
            + content_bytes
            + b"endstream"
        ),
        (
            f"<< /Type /Viewport /Name (GeoLibre Map Frame) "
            f"/BBox [{vp_x0:.4f} {pdf_vp_y0:.4f} {vp_x1:.4f} {pdf_vp_y1:.4f}] "
            f"/Measure 6 0 R >>"
        ).encode("ascii"),
        (
            f"<< /Type /Measure /Subtype /GEO /Bounds [0 0 0 1 1 1 1 0] "
            f"/LPTS [0 0 0 1 1 1 1 0] "
            f"/GPTS [{gpts_south} {gpts_west} {gpts_north} {gpts_west} "
            f"{gpts_north} {gpts_east} {gpts_south} {gpts_east}] "
            f"/GCS 7 0 R >>"
        ).encode("ascii"),
        f"<< /Type /PROJCS /WKT ({web_mercator_wkt}) /EPSG 3857 >>".encode("ascii"),
    ]

    pdf = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets: list[int] = [0]
    for idx, obj in enumerate(objects, start=1):
        offsets.append(len(pdf))
        pdf.extend(f"{idx} 0 obj\n".encode("ascii"))
        pdf.extend(obj)
        pdf.extend(b"\nendobj\n")

    xref_pos = len(pdf)
    pdf.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    pdf.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        pdf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    pdf.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(pdf), feature_count


def render_project(
    project_path: Path,
    output_path: Path,
    *,
    fmt: str | None = None,
    width: int = 800,
    height: int = 600,
    bbox: tuple[float, float, float, float] | None = None,
    atlas_field: str | None = None,
) -> RenderReport:
    """Render a `.geolibre.json` project headlessly to PNG, SVG, GeoPDF, or Atlas."""
    data = json.loads(project_path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict) or not isinstance(data.get("layers"), list):
        raise ValueError("Project file must contain a JSON object with a layers list.")

    layers = [layer for layer in data["layers"] if isinstance(layer, dict)]
    title = str(data.get("name") or project_path.stem)

    if fmt is None:
        ext = output_path.suffix.lower()
        if ext == ".svg":
            resolved_fmt = "svg"
        elif ext == ".pdf":
            resolved_fmt = "geopdf"
        elif ext == ".png":
            resolved_fmt = "png"
        elif ext == "" or output_path.is_dir():
            resolved_fmt = "atlas"
        else:
            raise ValueError(
                f"Unsupported output extension '{ext}'; "
                "expected .png, .svg, .pdf, or an atlas directory."
            )
    else:
        resolved_fmt = fmt.lower()

    if width < 32 or height < 32:
        raise ValueError("Render width and height must be at least 32 pixels.")

    if bbox is None:
        resolved_bbox = _compute_layers_bbox(layers)
    else:
        west, south, east, north = bbox
        if not all(math.isfinite(value) for value in bbox):
            raise ValueError("Invalid --bbox: values must be finite numbers.")
        if west >= east or south >= north:
            raise ValueError("Invalid --bbox: require west < east and south < north.")
        south = _clamp_web_mercator_lat(south)
        north = _clamp_web_mercator_lat(north)
        gpts_west, gpts_south, gpts_east, gpts_north = _serialized_geopdf_bounds(
            (west, south, east, north)
        )
        if south >= north:
            raise ValueError(
                "Invalid --bbox: no latitude span left after clamping south and north "
                f"to ±{_format_geopdf_gpts_coordinate(_WEB_MERCATOR_MAX_LAT)}° "
                "(the Web Mercator limit)."
            )
        if float(gpts_south) == float(gpts_north):
            raise ValueError(
                "Invalid --bbox: no latitude span left after serializing south and north "
                f"to {_GEOPDF_GPTS_PRECISION} decimal places."
            )
        if float(gpts_west) == float(gpts_east):
            raise ValueError(
                "Invalid --bbox: no longitude span left after serializing west and east "
                f"to {_GEOPDF_GPTS_PRECISION} decimal places."
            )
        resolved_bbox = (west, south, east, north)

    if resolved_fmt == "atlas":
        output_path.mkdir(parents=True, exist_ok=True)
        coverage_features: list[dict[str, Any]] = []
        for layer in layers:
            if layer.get("visible") is False:
                continue
            fc = layer.get("geojson")
            if isinstance(fc, dict) and isinstance(fc.get("features"), list) and fc["features"]:
                coverage_features = [f for f in fc["features"] if isinstance(f, dict)]
                break
        if not coverage_features:
            raise ValueError("No visible vector features found to generate atlas pages.")
        outputs: list[str] = []
        pages_meta: list[dict[str, Any]] = []
        for idx, feat in enumerate(coverage_features, start=1):
            props = feat.get("properties") if isinstance(feat.get("properties"), dict) else {}
            raw_label = props.get(atlas_field) if atlas_field else feat.get("id")
            label = str(raw_label if raw_label not in (None, "") else f"page-{idx}")
            safe_label = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in label)
            pts: list[tuple[float, float]] = []
            if isinstance(feat.get("geometry"), dict):
                _collect_feature_coords(feat["geometry"], pts)
            if pts:
                xs = [p[0] for p in pts]
                ys = [p[1] for p in pts]
                dx = max(max(xs) - min(xs), 0.05)
                dy = max(max(ys) - min(ys), 0.05)
                south, north = _bounded_web_mercator_lat_span(
                    min(ys) - dy * 0.25, max(ys) + dy * 0.25, dy * 0.5
                )
                page_bbox = (
                    max(-180.0, min(xs) - dx * 0.25),
                    south,
                    min(180.0, max(xs) + dx * 0.25),
                    north,
                )
            else:
                page_bbox = resolved_bbox
            png_bytes, _ = _render_png_bytes(layers, page_bbox, width, height)
            page_file = output_path / f"{idx:03d}_{safe_label}.png"
            write_bytes_atomic(page_file, png_bytes)
            outputs.append(str(page_file))
            pages_meta.append(
                {"page": idx, "label": label, "file": page_file.name, "bbox": list(page_bbox)}
            )
        manifest = output_path / "atlas-manifest.json"
        write_bytes_atomic(
            manifest,
            json.dumps(
                {"project": title, "pageCount": len(pages_meta), "pages": pages_meta}, indent=2
            ).encode("utf-8"),
        )
        outputs.append(str(manifest))
        return RenderReport(
            project_path=str(project_path),
            format="atlas",
            outputs=outputs,
            width=width,
            height=height,
            bbox=list(resolved_bbox),
            feature_count=len(coverage_features),
        )

    if resolved_fmt == "png":
        png_bytes, count = _render_png_bytes(layers, resolved_bbox, width, height)
        write_bytes_atomic(output_path, png_bytes)
    elif resolved_fmt == "svg":
        svg_text, count = _render_svg_text(title, layers, resolved_bbox, width, height)
        write_bytes_atomic(output_path, svg_text.encode("utf-8"))
    elif resolved_fmt in ("geopdf", "pdf"):
        pdf_bytes, count = _render_geopdf_bytes(layers, resolved_bbox, width, height)
        write_bytes_atomic(output_path, pdf_bytes)
        resolved_fmt = "geopdf"
    else:
        raise ValueError(
            f"Unsupported render format: '{resolved_fmt}' (expected png, svg, geopdf, atlas)."
        )

    return RenderReport(
        project_path=str(project_path),
        format=resolved_fmt,
        outputs=[str(output_path)],
        width=width,
        height=height,
        bbox=list(resolved_bbox),
        feature_count=count,
    )
