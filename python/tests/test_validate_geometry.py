"""Coordinate-structure coverage for project geometry validation."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from geolibre.cli import validate_project


def _validate_geometry(tmp_path: Path, geometry: dict, *, strict: bool = True) -> tuple[bool, list]:
    project = {
        "version": 1,
        "layers": [
            {
                "id": "geometry",
                "name": "Geometry",
                "type": "geojson",
                "geojson": {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "properties": {},
                            "geometry": geometry,
                        }
                    ],
                },
            }
        ],
    }
    path = tmp_path / "project.geolibre.json"
    path.write_text(json.dumps(project), encoding="utf-8")
    report = validate_project(path, strict=strict)
    return report.passed, report.errors


@pytest.mark.parametrize(
    "geometry",
    [
        {"type": "Point", "coordinates": [[1, 2]]},
        {"type": "Point", "coordinates": [1, 2, [3, 4]]},
        {"type": "LineString", "coordinates": [[1, 2, [3, 4]], [5, 6]]},
        {"type": "MultiPoint", "coordinates": [1, 2]},
        {"type": "LineString", "coordinates": [1, 2]},
        {"type": "LineString", "coordinates": [[1, 2]]},
        {"type": "MultiLineString", "coordinates": [[1, 2], [3, 4]]},
        {"type": "MultiLineString", "coordinates": [[[1, 2]]]},
        {
            "type": "Polygon",
            "coordinates": [[0, 0], [1, 0], [1, 1], [0, 0]],
        },
        {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [0, 0]]]},
        {
            "type": "MultiPolygon",
            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]],
        },
        {
            "type": "GeometryCollection",
            "geometries": [{"type": "LineString", "coordinates": [1, 2]}],
        },
    ],
)
@pytest.mark.parametrize("strict", [False, True])
def test_validate_rejects_wrong_coordinate_structure(
    tmp_path: Path, geometry: dict, strict: bool
) -> None:
    passed, errors = _validate_geometry(tmp_path, geometry, strict=strict)

    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("1 invalid geometries and 0 non-finite coordinates.")


def test_validate_preserves_existing_xy_scalar_checks(tmp_path: Path) -> None:
    passed, errors = _validate_geometry(tmp_path, {"type": "Point", "coordinates": [1, "x"]})
    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("0 invalid geometries and 1 non-finite coordinates.")

    passed, errors = _validate_geometry(tmp_path, {"type": "Point", "coordinates": [1, [2]]})
    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("1 invalid geometries and 1 non-finite coordinates.")


@pytest.mark.parametrize(
    "invalid_ordinate",
    [None, "high", True, float("nan"), float("inf"), 10**400],
)
def test_validate_rejects_invalid_trailing_position_ordinates(
    tmp_path: Path, invalid_ordinate: object
) -> None:
    passed, errors = _validate_geometry(
        tmp_path, {"type": "Point", "coordinates": [1, 2, invalid_ordinate]}
    )

    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("0 invalid geometries and 1 non-finite coordinates.")


def test_validate_rejects_invalid_nested_trailing_position_ordinate(tmp_path: Path) -> None:
    passed, errors = _validate_geometry(
        tmp_path, {"type": "LineString", "coordinates": [[1, 2, None], [3, 4]]}
    )

    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("0 invalid geometries and 1 non-finite coordinates.")


def test_validate_does_not_double_count_nested_trailing_ordinate(tmp_path: Path) -> None:
    passed, errors = _validate_geometry(tmp_path, {"type": "Point", "coordinates": [1, 2, [3]]})

    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("1 invalid geometries and 0 non-finite coordinates.")


def test_validate_accepts_finite_trailing_position_ordinates(tmp_path: Path) -> None:
    passed, errors = _validate_geometry(
        tmp_path, {"type": "Point", "coordinates": [1, 2, -1e308, 0.0]}
    )

    assert passed is True
    assert errors == []


def test_validate_still_scans_coordinates_of_malformed_geometries(tmp_path: Path) -> None:
    _, errors = _validate_geometry(tmp_path, {"type": "LineString", "coordinates": [200, 0]})
    assert [error.code for error in errors] == ["invalid_geometry", "non_wgs84_coords"]

    _, errors = _validate_geometry(tmp_path, {"type": "LineString", "coordinates": [1, "x"]})
    assert len(errors) == 1
    assert errors[0].message.endswith("1 invalid geometries and 1 non-finite coordinates.")


@pytest.mark.parametrize(
    "geometry",
    [
        {"type": "Point", "coordinates": [1, 2, 3]},
        {"type": "MultiPoint", "coordinates": [[1, 2], [3, 4, 5]]},
        {"type": "LineString", "coordinates": [[1, 2], [3, 4]]},
        {
            "type": "MultiLineString",
            "coordinates": [[[1, 2], [3, 4]], [[5, 6], [7, 8]]],
        },
        {
            "type": "Polygon",
            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]],
        },
        {
            "type": "MultiPolygon",
            "coordinates": [[[[0, 0], [1, 0], [1, 1], [0, 0]]]],
        },
        {"type": "GeometryCollection", "geometries": []},
        {
            "type": "GeometryCollection",
            "geometries": [
                {"type": "Point", "coordinates": [1, 2]},
                {"type": "LineString", "coordinates": [[1, 2], [3, 4]]},
            ],
        },
    ],
)
def test_validate_accepts_valid_coordinate_structure(tmp_path: Path, geometry: dict) -> None:
    passed, errors = _validate_geometry(tmp_path, geometry)

    assert passed is True
    assert errors == []


@pytest.mark.parametrize("invalid_child", [None, "not-a-geometry", 7, [], True, False])
def test_validate_rejects_non_object_geometry_collection_children(
    tmp_path: Path, invalid_child: object
) -> None:
    passed, errors = _validate_geometry(
        tmp_path,
        {
            "type": "GeometryCollection",
            "geometries": [
                {"type": "Point", "coordinates": [1, 2]},
                invalid_child,
            ],
        },
    )

    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("1 invalid geometries and 0 non-finite coordinates.")


def test_validate_rejects_nested_non_object_geometry_collection_child(tmp_path: Path) -> None:
    passed, errors = _validate_geometry(
        tmp_path,
        {
            "type": "GeometryCollection",
            "geometries": [
                {"type": "GeometryCollection", "geometries": [None]},
            ],
        },
    )

    assert passed is False
    assert len(errors) == 1
    assert errors[0].code == "invalid_geometry"
    assert errors[0].message.endswith("1 invalid geometries and 0 non-finite coordinates.")


def test_validate_preserves_feature_level_non_object_geometry_warning(tmp_path: Path) -> None:
    project = {
        "version": 1,
        "layers": [
            {
                "id": "geometry",
                "name": "Geometry",
                "type": "geojson",
                "geojson": {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "properties": {},
                            "geometry": "not-a-geometry",
                        }
                    ],
                },
            }
        ],
    }
    path = tmp_path / "project.geolibre.json"
    path.write_text(json.dumps(project), encoding="utf-8")

    report = validate_project(path, strict=False)

    assert report.passed is True
    assert report.errors == []
    assert len(report.warnings) == 1
    assert report.warnings[0].code == "null_geometry"
