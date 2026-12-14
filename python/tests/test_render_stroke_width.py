from __future__ import annotations

import re
from typing import Any

import pytest

from geolibre.cli.diff import decode_png
from geolibre.cli.render import _render_geopdf_bytes, _render_png_bytes

BBOX = (-1.0, -1.0, 1.0, 1.0)
SIZE = 100
BACKGROUND = (248, 250, 252, 255)


def _layer(
    geometry: dict[str, Any],
    stroke_width: object = None,
    *,
    opacity: float = 1.0,
    stroke_width_unit: str | None = None,
):
    style: dict[str, Any] = {
        "fillColor": "#ff0000",
        "strokeColor": "#000000",
    }
    if stroke_width is not None:
        style["strokeWidth"] = stroke_width
    if stroke_width_unit is not None:
        style["strokeWidthUnit"] = stroke_width_unit
    return {
        "opacity": opacity,
        "style": style,
        "geojson": {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {}, "geometry": geometry}],
        },
    }


def _line_layer(stroke_width: object = None, *, opacity: float = 1.0):
    return _layer(
        {"type": "LineString", "coordinates": [[-0.75, 0.0], [0.75, 0.0]]},
        stroke_width,
        opacity=opacity,
    )


def _png(layer: dict[str, Any], width: int = SIZE, height: int = SIZE) -> tuple[bytes, bytes]:
    data, _ = _render_png_bytes([layer], BBOX, width, height)
    _, _, rgba = decode_png(data)
    return data, rgba


def _pixel(rgba: bytes, x: int, y: int) -> tuple[int, int, int, int]:
    offset = (y * SIZE + x) * 4
    return tuple(rgba[offset : offset + 4])  # type: ignore[return-value]


def _pdf_stream(layer: dict[str, Any]) -> bytes:
    data, _ = _render_geopdf_bytes([layer], BBOX, SIZE, SIZE)
    return data.split(b"stream\n", 1)[1].split(b"endstream", 1)[0]


def test_png_line_honours_stroke_width() -> None:
    thin_data, thin_rgba = _png(_line_layer(1))
    thick_data, thick_rgba = _png(_line_layer(12))

    assert thin_data != thick_data
    thin_pixels = sum(_pixel(thin_rgba, 50, y) == (0, 0, 0, 255) for y in range(30, 70))
    thick_pixels = sum(_pixel(thick_rgba, 50, y) == (0, 0, 0, 255) for y in range(30, 70))
    assert thin_pixels == 1
    assert thick_pixels == 12


@pytest.mark.parametrize("stroke_width", [2, 3, 4, 12])
@pytest.mark.parametrize("orientation", ["horizontal", "vertical"])
def test_png_integer_width_covers_exact_pixel_count(stroke_width: int, orientation: str) -> None:
    coordinates = (
        [[-0.75, 0.0], [0.75, 0.0]] if orientation == "horizontal" else [[0.0, -0.75], [0.0, 0.75]]
    )
    _, rgba = _png(_layer({"type": "LineString", "coordinates": coordinates}, stroke_width))
    covered = sum(
        _pixel(rgba, 50, offset) == (0, 0, 0, 255)
        if orientation == "horizontal"
        else _pixel(rgba, offset, 50) == (0, 0, 0, 255)
        for offset in range(30, 70)
    )

    assert covered == stroke_width


def test_png_absent_and_subpixel_widths_use_existing_one_pixel_rendering() -> None:
    default_data, _ = _png(_line_layer())
    one_pixel_data, _ = _png(_line_layer(1))
    subpixel_data, _ = _png(_line_layer(0.4))

    assert default_data == one_pixel_data == subpixel_data


def test_png_zero_width_skips_line_and_polygon_strokes_but_keeps_fill() -> None:
    line_data, line_rgba = _png(_line_layer(0))
    empty_data, empty_rgba = _png(
        {
            "style": {},
            "geojson": {"type": "FeatureCollection", "features": []},
        }
    )
    polygon = {
        "type": "Polygon",
        "coordinates": [[[-0.6, -0.6], [0.6, -0.6], [0.6, 0.6], [-0.6, 0.6], [-0.6, -0.6]]],
    }
    _, polygon_rgba = _png(_layer(polygon, 0))

    assert line_data == empty_data
    assert line_rgba == empty_rgba
    assert _pixel(polygon_rgba, 50, 50) != BACKGROUND
    assert all(
        _pixel(polygon_rgba, x, y) != (0, 0, 0, 255) for y in range(30, 70) for x in range(30, 70)
    )


@pytest.mark.parametrize("stroke_width", [float("nan"), float("inf"), -3, "5", True])
def test_png_invalid_width_falls_back_to_default(stroke_width: object) -> None:
    default_data, _ = _png(_line_layer())
    invalid_data, _ = _png(_line_layer(stroke_width))

    assert invalid_data == default_data


def test_png_thick_translucent_segment_blends_each_pixel_once() -> None:
    _, rgba = _png(_line_layer(12, opacity=0.5))
    stroke_pixels = {
        _pixel(rgba, 50, y) for y in range(30, 70) if _pixel(rgba, 50, y) != BACKGROUND
    }

    assert stroke_pixels == {(124, 125, 126, 255)}


def test_png_long_width_two_multisegment_line_blends_each_pixel_once() -> None:
    coordinates = [[-0.8 + 1.6 * index / 50, -0.7 + 1.4 * index / 50] for index in range(51)]
    _, rgba = _png(
        _layer(
            {"type": "LineString", "coordinates": coordinates},
            2,
            opacity=0.5,
        ),
        800,
        600,
    )
    pixels = [tuple(rgba[index : index + 4]) for index in range(0, len(rgba), 4)]
    stroke_pixel = (124, 125, 126, 255)

    assert 500 < pixels.count(stroke_pixel) < 5000
    assert (62, 62, 63, 255) not in pixels


def test_png_wide_linestring_joint_blends_once() -> None:
    line = {
        "type": "LineString",
        "coordinates": [[-0.7, -0.5], [0.0, 0.6], [0.7, -0.5]],
    }
    _, rgba = _png(_layer(line, 8, opacity=0.5))
    interior_colors = {
        _pixel(rgba, x, y)
        for y in range(20, 81)
        for x in range(20, 81)
        if _pixel(rgba, x, y) != BACKGROUND
    }

    assert interior_colors == {(124, 125, 126, 255)}


def test_png_wide_polygon_ring_joint_blends_once() -> None:
    polygon = {
        "type": "Polygon",
        "coordinates": [
            [[-0.7, -0.6], [0.0, 0.7], [0.7, -0.6], [-0.7, -0.6]],
        ],
    }
    layer = _layer(polygon, 8, opacity=0.5)
    layer["style"]["fillColor"] = "#f8fafc"
    _, rgba = _png(layer)
    interior_colors = {
        _pixel(rgba, x, y)
        for y in range(20, 81)
        for x in range(20, 81)
        if _pixel(rgba, x, y) != BACKGROUND
    }

    assert interior_colors == {(124, 125, 126, 255)}


def test_png_nearby_polygon_rings_blend_overlapping_strokes_once() -> None:
    polygon = {
        "type": "Polygon",
        "coordinates": [
            [[-0.8, -0.8], [0.8, -0.8], [0.8, 0.8], [-0.8, 0.8], [-0.8, -0.8]],
            [[-0.6, -0.6], [-0.6, 0.6], [0.6, 0.6], [0.6, -0.6], [-0.6, -0.6]],
        ],
    }
    layer = _layer(polygon, 12, opacity=0.5)
    layer["style"]["fillColor"] = "#f8fafc"
    _, rgba = _png(layer)
    stroke_colors = {
        _pixel(rgba, x, y)
        for y in range(20, 81)
        for x in range(20, 81)
        if _pixel(rgba, x, y) != BACKGROUND
    }

    assert stroke_colors == {(124, 125, 126, 255)}


def test_png_stroke_width_units() -> None:
    default_data, _ = _png(_line_layer())
    metre_data, _ = _png(
        _layer(
            {"type": "LineString", "coordinates": [[-0.75, 0.0], [0.75, 0.0]]},
            12,
            stroke_width_unit="meters",
        )
    )
    pixel_data, _ = _png(
        _layer(
            {"type": "LineString", "coordinates": [[-0.75, 0.0], [0.75, 0.0]]},
            12,
            stroke_width_unit="pixels",
        )
    )
    null_unit_layer = _line_layer(12)
    null_unit_layer["style"]["strokeWidthUnit"] = None
    null_unit_data, _ = _png(null_unit_layer)

    assert metre_data == default_data
    assert pixel_data != default_data
    assert null_unit_data == pixel_data


def test_png_wide_horizontal_line_is_centred_on_legacy_row() -> None:
    _, thin_rgba = _png(_line_layer(1))
    _, wide_rgba = _png(_line_layer(12))
    thin_rows = [y for y in range(SIZE) if _pixel(thin_rgba, 50, y) == (0, 0, 0, 255)]
    wide_rows = [y for y in range(SIZE) if _pixel(wide_rgba, 50, y) == (0, 0, 0, 255)]

    assert thin_rows == [50]
    # Boundary ties resolve toward bottom/right, so width 12 keeps rows 45..56.
    assert wide_rows == list(range(45, 57))
    assert thin_rows[0] in wide_rows


def test_png_width_is_clamped_to_64_pixels() -> None:
    clamped_data, _ = _png(_line_layer(64))
    huge_data, _ = _png(_line_layer(10**100))

    assert huge_data == clamped_data


def test_geopdf_uses_layer_width_and_default() -> None:
    assert b"RG 12.00 w" in _pdf_stream(_line_layer(12))
    assert b"RG 1.2 w" in _pdf_stream(_line_layer())


def test_geopdf_stroke_width_units() -> None:
    geometry = {"type": "LineString", "coordinates": [[-0.75, 0.0], [0.75, 0.0]]}
    null_unit_layer = _layer(geometry, 12)
    null_unit_layer["style"]["strokeWidthUnit"] = None

    assert b"RG 1.2 w" in _pdf_stream(_layer(geometry, 12, stroke_width_unit="meters"))
    assert b"RG 12.00 w" in _pdf_stream(_layer(geometry, 12, stroke_width_unit="pixels"))
    assert b"RG 12.00 w" in _pdf_stream(null_unit_layer)


def test_geopdf_caps_width_and_preserves_small_positive_width() -> None:
    assert b"RG 64.00 w" in _pdf_stream(_line_layer(10**100))
    tiny_stream = _pdf_stream(_line_layer(0.001))

    assert b"RG 0.01 w" in tiny_stream
    assert b" 0.00 w" not in tiny_stream


@pytest.mark.parametrize("stroke_width", [float("nan"), float("inf"), -3, "5", True])
def test_geopdf_invalid_width_falls_back_to_default(stroke_width: object) -> None:
    assert b"RG 1.2 w" in _pdf_stream(_line_layer(stroke_width))


def test_geopdf_zero_width_omits_lines_and_fills_polygons_without_stroking() -> None:
    geometry = {
        "type": "GeometryCollection",
        "geometries": [
            {"type": "LineString", "coordinates": [[-0.75, 0.0], [0.75, 0.0]]},
            {
                "type": "Polygon",
                "coordinates": [
                    [
                        [-0.6, -0.6],
                        [0.6, -0.6],
                        [0.6, 0.6],
                        [-0.6, 0.6],
                        [-0.6, -0.6],
                    ]
                ],
            },
        ],
    }
    stream = _pdf_stream(_layer(geometry, 0))

    assert b" 0.00 w" not in stream
    assert b" B*" not in stream
    assert b" f*" in stream
    assert stream.count(b" S\n") == 1  # The map frame remains; the feature line is omitted.


def test_custom_width_does_not_change_geopdf_point_outline_width() -> None:
    point = {"type": "Point", "coordinates": [0.0, 0.0]}
    stream_before_point = _pdf_stream(_layer(point, 12)).split(b" re B", 1)[0]

    assert re.findall(rb"([0-9.]+) w", stream_before_point)[-1] == b"1.2"


def test_custom_width_changes_geopdf_width_only_once_around_multipoint() -> None:
    points = {
        "type": "MultiPoint",
        "coordinates": [[-0.5, 0.0], [0.0, 0.0], [0.5, 0.0]],
    }
    stream = _pdf_stream(_layer(points, 12))

    assert stream.count(b" w") == 4  # frame, layer, point override, layer restore
    assert stream.count(b"1.2 w") == 1
    assert stream.count(b"12.00 w") == 2


def test_png_wide_line_with_far_off_vertices_renders() -> None:
    horizontal = {"type": "LineString", "coordinates": [[-1e200, 0.0], [1e200, 0.0]]}
    _, rgba = _png(_layer(horizontal, 2))
    rows = [y for y in range(SIZE) if _pixel(rgba, 50, y) == (0, 0, 0, 255)]

    assert rows == [50, 51]


def test_png_far_off_diagonal_spans_match_a_near_segment_on_the_same_line() -> None:
    from geolibre.cli.render import _capsule_row_spans

    far = _capsule_row_spans(SIZE, SIZE, -(10**200), -(10**200), 10**200, 10**200, 3.0)
    near = _capsule_row_spans(SIZE, SIZE, -50, -50, 150, 150, 3.0)

    assert far == near
    assert len(far) == SIZE
