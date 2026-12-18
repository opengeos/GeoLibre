"""Comprehensive tests for the headless ``geolibre`` CI/CD CLI (Pillar 6.2)."""

from __future__ import annotations

import json
import math
import os
import re
import struct
import sys
import zlib
from pathlib import Path

import pytest

from geolibre._datasets import inspect_dataset_file, load_vector_file_collection
from geolibre.cli import (
    convert_dataset,
    diff_projects,
    main,
    render_project,
    run_workflow,
    validate_project,
)
from geolibre.cli.convert import _detect_format, _parse_wkt_geometry
from geolibre.cli.diff import compare_png_images, decode_png
from geolibre.cli.render import _compute_layers_bbox, _project, encode_png
from geolibre.cli.run import _feature_centroid


def _sample_project(
    *,
    fill_color: str = "#2563eb",
    extra_features: list[dict] | None = None,
) -> dict:
    features = [
        {
            "type": "Feature",
            "id": "sf-zone",
            "geometry": {
                "type": "Polygon",
                "coordinates": [
                    [
                        [-122.46, 37.75],
                        [-122.40, 37.75],
                        [-122.40, 37.80],
                        [-122.46, 37.80],
                        [-122.46, 37.75],
                    ]
                ],
            },
            "properties": {"name": "Downtown", "score": 85, "region": "north"},
        },
        {
            "type": "Feature",
            "id": "route-1",
            "geometry": {
                "type": "LineString",
                "coordinates": [[-122.45, 37.76], [-122.41, 37.79]],
            },
            "properties": {"name": "Corridor", "score": 40, "region": "north"},
        },
        {
            "type": "Feature",
            "id": "station-1",
            "geometry": {"type": "Point", "coordinates": [-122.42, 37.78]},
            "properties": {"name": "Ferry", "score": 95, "region": "south"},
        },
    ]
    if extra_features:
        features.extend(extra_features)

    return {
        "version": 1,
        "name": "SF CI Test Map",
        "appParameters": [{"id": "min_score", "value": 50}],
        "layers": [
            {
                "id": "base-layer",
                "name": "SF Features",
                "type": "geojson",
                "visible": True,
                "opacity": 0.9,
                "style": {
                    "fillColor": fill_color,
                    "strokeColor": "#0f172a",
                    "circleRadius": 5,
                },
                "geojson": {"type": "FeatureCollection", "features": features},
            },
            {
                "id": "hidden-layer",
                "name": "Hidden",
                "type": "geojson",
                "visible": False,
                "geojson": {"type": "FeatureCollection", "features": []},
            },
        ],
        "processingModels": [
            {
                "id": "ci-model",
                "name": "Score Filter and Buffer",
                "steps": [
                    {
                        "id": "s1",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "base-layer",
                            "field": "score",
                            "operator": ">=",
                            "value": "$param:min_score",
                        },
                    },
                    {"id": "s2", "toolId": "centroids", "parameters": {}},
                    {
                        "id": "s3",
                        "toolId": "buffer",
                        "parameters": {"distance": 500, "units": "meters"},
                    },
                ],
            }
        ],
    }


def _write_point_workflow(
    tmp_path: Path,
    tool_id: str,
    parameters: dict,
    *,
    coordinates: list[list[float]] | None = None,
) -> Path:
    """Write a point GeoJSON input and a one-step workflow that reads it.

    Args:
        tmp_path: Directory to write ``input.geojson`` and ``workflow.json`` into.
        tool_id: The processing tool id for the single workflow step.
        parameters: The step's parameters.
        coordinates: Point coordinates for the input features; two nearby
            points by default.

    Returns:
        The path to the written workflow file.
    """
    input_path = tmp_path / "input.geojson"
    input_path.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": coordinate},
                        "properties": {},
                    }
                    for coordinate in (coordinates or [[0.0, 0.0], [0.001, 0.0]])
                ],
            }
        ),
        encoding="utf-8",
    )
    workflow_path = tmp_path / "workflow.json"
    workflow_path.write_text(
        json.dumps(
            {
                "input": "input.geojson",
                "steps": [{"id": "step-1", "toolId": tool_id, "parameters": parameters}],
            }
        ),
        encoding="utf-8",
    )
    return workflow_path


class TestCliValidate:
    def test_valid_project_passes(self, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
        proj = tmp_path / "map.geolibre.json"
        data = _sample_project()
        # Remove empty hidden layer so strict mode passes cleanly
        data["layers"] = [data["layers"][0]]
        proj.write_text(json.dumps(data), encoding="utf-8")

        report = validate_project(proj, strict=True)
        assert report.passed is True
        assert report.layer_count == 1
        assert report.feature_count == 3
        assert report.errors == []
        assert report.warnings == []

        code = main(["validate", str(proj), "--strict", "--json"])
        assert code == 0
        parsed = json.loads(capsys.readouterr().out)
        assert parsed["passed"] is True

    def test_validate_catches_errors_cycles_secrets_and_missing_files(self, tmp_path: Path) -> None:
        assert validate_project(tmp_path / "missing.json").passed is False

        bad_json = tmp_path / "bad.json"
        bad_json.write_text("{broken", encoding="utf-8")
        assert validate_project(bad_json).passed is False

        non_obj = tmp_path / "list.json"
        non_obj.write_text("[1,2]", encoding="utf-8")
        assert validate_project(non_obj).passed is False

        no_layers = tmp_path / "nolayers.json"
        no_layers.write_text("{}", encoding="utf-8")
        assert validate_project(no_layers).passed is False

        broken = {
            "layers": [
                "not-a-dict",
                {
                    "id": "dup",
                    "name": "",
                    "type": "",
                    "sourcePath": "does-not-exist.geojson",
                    "derivedFrom": {"inputLayerIds": ["other"], "sourceLayerId": "missing-dep"},
                    "geojson": {
                        "type": "FeatureCollection",
                        "features": [
                            {"type": "Feature", "geometry": None, "properties": {}},
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [500000, 4000000]},
                                "properties": {"token": "ghp_1234567890abcdefghijklmno"},
                            },
                            {
                                "type": "Feature",
                                "geometry": {"type": "BogusGeom", "coordinates": []},
                                "properties": {},
                            },
                        ],
                    },
                },
                {
                    "id": "dup",
                    "name": "Duplicate",
                    "type": "geojson",
                    "geojson": {"type": "Feature", "geometry": None},
                },
                {
                    "id": "other",
                    "name": "Cycle Partner",
                    "type": "geojson",
                    "derivedFrom": {"inputLayerIds": ["dup"]},
                    "geojson": {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "geometry": {
                                    "type": "GeometryCollection",
                                    "geometries": [{"type": "Point", "coordinates": [0]}],
                                },
                                "properties": {},
                            }
                        ],
                    },
                },
            ]
        }
        broken_path = tmp_path / "broken.geolibre.json"
        broken_path.write_text(json.dumps(broken), encoding="utf-8")
        report = validate_project(broken_path, check_files=True)
        codes = {issue.code for issue in report.errors}
        assert report.passed is False
        assert {
            "invalid_layer",
            "missing_layer_type",
            "duplicate_layer_id",
            "missing_source_file",
            "invalid_geojson",
            "invalid_geometry",
            "non_wgs84_coords",
            "missing_dag_dependency",
            "dag_cycle",
            "credential_leak",
        }.issubset(codes)
        assert any(w.code == "missing_version" for w in report.warnings)
        assert any(w.code == "null_geometry" for w in report.warnings)
        assert main(["validate", str(broken_path)]) == 1

    @pytest.mark.parametrize(
        "geometry",
        [
            {"type": "GeometryCollection"},
            {"type": "GeometryCollection", "geometries": 5},
        ],
        ids=["missing-geometries", "scalar-geometries"],
    )
    def test_validate_rejects_geometry_collection_without_geometries_array(
        self, tmp_path: Path, geometry: dict
    ) -> None:
        data = _sample_project()
        data["layers"] = [data["layers"][0]]
        data["layers"][0]["geojson"]["features"] = [
            {"type": "Feature", "geometry": geometry, "properties": {}}
        ]
        proj = tmp_path / "invalid-geometry-collection.geolibre.json"
        proj.write_text(json.dumps(data), encoding="utf-8")

        report = validate_project(proj)

        assert report.passed is False
        assert any(issue.code == "invalid_geometry" for issue in report.errors)

    def test_validate_accepts_empty_geometry_collection(self, tmp_path: Path) -> None:
        data = _sample_project()
        data["layers"] = [data["layers"][0]]
        data["layers"][0]["geojson"]["features"] = [
            {
                "type": "Feature",
                "geometry": {"type": "GeometryCollection", "geometries": []},
                "properties": {},
            }
        ]
        proj = tmp_path / "empty-geometry-collection.geolibre.json"
        proj.write_text(json.dumps(data), encoding="utf-8")

        report = validate_project(proj)

        assert report.passed is True
        assert report.errors == []


class TestCliRun:
    def test_run_project_pipeline_and_param_overrides(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        proj = tmp_path / "pipeline.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        out_geojson = tmp_path / "result.geojson"
        code = main(["run", str(proj), "-o", str(out_geojson), "--param", "min_score=80", "--json"])
        assert code == 0
        report = json.loads(capsys.readouterr().out)
        assert len(report["steps_executed"]) == 3
        assert report["output_feature_count"] == 2
        assert report["applied_parameters"]["min_score"] == 80

        fc = json.loads(out_geojson.read_text(encoding="utf-8"))
        assert fc["type"] == "FeatureCollection"
        assert len(fc["features"]) == 2
        assert all(f["geometry"]["type"] == "Polygon" for f in fc["features"])

        # Output as updated .geolibre.json project
        out_proj = tmp_path / "updated.geolibre.json"
        run_report = run_workflow(proj, output_path=out_proj, params={"min_score": 90})
        assert run_report.output_feature_count == 1
        updated = json.loads(out_proj.read_text(encoding="utf-8"))
        assert any(layer["id"] == "cli-run-output" for layer in updated["layers"])

    def test_run_standalone_model_all_operators(self, tmp_path: Path) -> None:
        input_fc = tmp_path / "input.geojson"
        input_fc.write_text(
            json.dumps(_sample_project()["layers"][0]["geojson"]),
            encoding="utf-8",
        )
        model = {
            "id": "m1",
            "input": "input.geojson",
            "steps": [
                {
                    "id": "a",
                    "toolId": "filter",
                    "parameters": {"field": "name", "operator": "contains", "value": "o"},
                },
                {"id": "b", "toolId": "bounding_box", "parameters": {}},
                {"id": "c", "toolId": "centroids", "parameters": {}},
                {"id": "d", "toolId": "dissolve", "parameters": {"field": "region"}},
            ],
        }
        model_path = tmp_path / "model.json"
        model_path.write_text(json.dumps(model), encoding="utf-8")
        rep = run_workflow(model_path)
        assert rep.output_feature_count == 1
        assert [s.tool_id for s in rep.steps_executed] == [
            "filter",
            "bounding_box",
            "centroids",
            "dissolve",
        ]

        # Error handling for invalid param or unknown tool
        assert main(["run", str(model_path), "--param", "badparam"]) == 2
        bad_model = tmp_path / "bad_model.json"
        bad_model.write_text(
            json.dumps(
                {
                    "geojson": {"type": "FeatureCollection", "features": []},
                    "steps": [{"toolId": "nope"}],
                }
            ),
            encoding="utf-8",
        )
        assert main(["run", str(bad_model)]) == 2

    @pytest.mark.parametrize("dissolve", ["false", "0", "", "off"])
    def test_run_buffer_parses_false_checkbox_strings(self, tmp_path: Path, dissolve: str) -> None:
        workflow = _write_point_workflow(
            tmp_path,
            "buffer",
            {"distance": 1, "units": "kilometers", "dissolve": dissolve},
        )

        assert run_workflow(workflow).output_feature_count == 2

    def test_run_buffer_checkbox_and_side_validation(self, tmp_path: Path) -> None:
        workflow = _write_point_workflow(tmp_path, "buffer", {"distance": 1})
        assert run_workflow(workflow).output_feature_count == 2

        workflow = _write_point_workflow(tmp_path, "buffer", {"distance": 1, "side": None})
        assert run_workflow(workflow).output_feature_count == 2

        workflow = _write_point_workflow(tmp_path, "buffer", {"distance": 1, "dissolve": "maybe"})
        with pytest.raises(ValueError, match="^buffer dissolve must be true or false$"):
            run_workflow(workflow)

        workflow = _write_point_workflow(tmp_path, "buffer", {"distance": 1, "side": ""})
        with pytest.raises(ValueError, match="^Unsupported buffer side: ''"):
            run_workflow(workflow)

        # Multi-error calls follow the browser/backend validation order.
        workflow = _write_point_workflow(
            tmp_path,
            "buffer",
            {"units": "bad", "side": "bad", "dissolve": "maybe", "distance": 0},
        )
        with pytest.raises(ValueError, match="^Unsupported buffer units"):
            run_workflow(workflow)

        workflow = _write_point_workflow(
            tmp_path, "buffer", {"side": "bad", "dissolve": "maybe", "distance": 0}
        )
        with pytest.raises(ValueError, match="^Unsupported buffer side"):
            run_workflow(workflow)

        workflow = _write_point_workflow(tmp_path, "buffer", {"dissolve": "maybe", "distance": 0})
        with pytest.raises(ValueError, match="^buffer dissolve must be true or false$"):
            run_workflow(workflow)

    def test_run_buffer_dissolve_true_string(self, tmp_path: Path) -> None:
        pytest.importorskip("shapely")
        workflow = _write_point_workflow(tmp_path, "buffer", {"distance": 1, "dissolve": "true"})

        assert run_workflow(workflow).output_feature_count == 1

    @pytest.mark.parametrize("field", ["units", "distance"])
    def test_run_buffer_null_units_and_distance_use_defaults(
        self, tmp_path: Path, field: str
    ) -> None:
        parameters: dict[str, object] = {"distance": 1, field: None}
        workflow = _write_point_workflow(tmp_path, "buffer", parameters)

        assert run_workflow(workflow).output_feature_count == 2

    def test_run_bounding_box_parses_per_feature_checkbox(self, tmp_path: Path) -> None:
        workflow = _write_point_workflow(
            tmp_path,
            "bounding_box",
            {"per_feature": "false"},
            coordinates=[[0, 0], [2, 3]],
        )
        assert run_workflow(workflow).output_feature_count == 1

        workflow = _write_point_workflow(
            tmp_path,
            "bounding_box",
            {"perFeature": "true"},
            coordinates=[[0, 0], [2, 3]],
        )
        assert run_workflow(workflow).output_feature_count == 2

        workflow = _write_point_workflow(
            tmp_path,
            "bounding_box",
            {"perFeature": "maybe"},
            coordinates=[[0, 0], [2, 3]],
        )
        with pytest.raises(ValueError, match="^bounding box per_feature must be true or false$"):
            run_workflow(workflow)

    def test_headless_boolean_param_truth_table(self) -> None:
        from geolibre.cli.run import _boolean_param

        assert _boolean_param(None) is False
        assert _boolean_param(False) is False
        assert _boolean_param(True) is True
        assert _boolean_param(0) is False
        assert _boolean_param(2) is True
        assert _boolean_param(-0.0) is False
        assert _boolean_param(0.25) is True
        for value in ("true", " 1 ", "YES", "on"):
            assert _boolean_param(value) is True
        for value in ("", " false ", "0", "NO", "off"):
            assert _boolean_param(value) is False
        for value in (
            "maybe",
            [],
            {},
            math.nan,
            math.inf,
            -math.inf,
            10**400,
        ):
            assert _boolean_param(value) is None


class TestCliRenderAndDiff:
    @pytest.mark.parametrize(
        ("project", "message"),
        [
            ([], "Project root must be a JSON object"),
            ("project", "Project root must be a JSON object"),
            (None, "Project root must be a JSON object"),
            (3, "Project root must be a JSON object"),
            ({}, "Project must contain a layers array"),
            ({"layers": None}, "Project must contain a layers array"),
            ({"layers": {"id": "x"}}, "Project must contain a layers array"),
            ({"layers": ["x"]}, "Layer at index 0 is not an object"),
            ({"layers": [None]}, "Layer at index 0 is not an object"),
            ({"layers": [{}]}, "Layer at index 0 lacks a valid id"),
            ({"layers": [{"id": ""}]}, "Layer at index 0 lacks a valid id"),
            ({"layers": [{"id": "   "}]}, "Layer at index 0 lacks a valid id"),
            ({"layers": [{"id": 1}]}, "Layer at index 0 lacks a valid id"),
            ({"layers": [{"id": True}]}, "Layer at index 0 lacks a valid id"),
            (
                {"layers": [{"id": "duplicate"}, {"id": "duplicate"}]},
                "Duplicate layer id: duplicate",
            ),
        ],
    )
    def test_diff_rejects_malformed_projects(
        self, tmp_path: Path, project: object, message: str
    ) -> None:
        before = tmp_path / "before.geolibre.json"
        after = tmp_path / "after.geolibre.json"
        valid_project = {"layers": []}
        before.write_text(json.dumps(project), encoding="utf-8")
        after.write_text(json.dumps(valid_project), encoding="utf-8")

        with pytest.raises(ValueError, match=rf"{re.escape(str(before))}: {re.escape(message)}"):
            diff_projects(before, after)

        before.write_text(json.dumps(valid_project), encoding="utf-8")
        after.write_text(json.dumps(project), encoding="utf-8")
        with pytest.raises(ValueError, match=rf"{re.escape(str(after))}: {re.escape(message)}"):
            diff_projects(before, after)

    def test_diff_preserves_layer_ids_with_surrounding_spaces(self, tmp_path: Path) -> None:
        before = tmp_path / "before.geolibre.json"
        after = tmp_path / "after.geolibre.json"
        before_layer = {"id": " a ", "name": "Before", "type": "geojson"}
        after_layer = {"id": " a ", "name": "After", "type": "geojson"}
        before.write_text(
            json.dumps({"version": 1, "layers": [before_layer]}),
            encoding="utf-8",
        )
        after.write_text(
            json.dumps({"version": 1, "layers": [after_layer]}),
            encoding="utf-8",
        )

        report = diff_projects(before, after)

        assert validate_project(before).passed is True
        assert validate_project(after).passed is True
        assert [entry.layer_id for entry in report.modified_layers] == [" a "]
        assert report.modified_layers[0].changed_fields == ["name"]

    def test_cli_diff_rejects_malformed_layer_containers(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        (tmp_path / "old").mkdir()
        (tmp_path / "new").mkdir()
        before = tmp_path / "old" / "project.geolibre.json"
        after = tmp_path / "new" / "project.geolibre.json"
        before.write_text(json.dumps({"layers": []}), encoding="utf-8")
        after.write_text(json.dumps({"layers": {"id": "after"}}), encoding="utf-8")

        assert main(["diff", str(before), str(after), "--json"]) == 2
        assert f"{after}: Project must contain a layers array." in capsys.readouterr().err

    def test_render_png_svg_geopdf_and_atlas(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        proj = tmp_path / "map.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        png_out = tmp_path / "out.png"
        assert (
            main(["render", str(proj), "-o", str(png_out), "--width", "200", "--height", "150"])
            == 0
        )
        capsys.readouterr()
        assert png_out.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
        w, h, rgba = decode_png(png_out.read_bytes())
        assert (w, h) == (200, 150)
        assert len(rgba) == 200 * 150 * 4

        svg_out = tmp_path / "out.svg"
        svg_rep = render_project(proj, svg_out, width=300, height=200)
        assert svg_rep.format == "svg"
        svg_text = svg_out.read_text(encoding="utf-8")
        assert (
            "<svg" in svg_text
            and "<path" in svg_text
            and 'fill-rule="evenodd"' in svg_text
            and "<circle" in svg_text
        )

        pdf_out = tmp_path / "out.pdf"
        pdf_rep = render_project(
            proj, pdf_out, width=400, height=300, bbox=(-122.5, 37.7, -122.35, 37.85)
        )
        assert pdf_rep.format == "geopdf"
        pdf_bytes = pdf_out.read_bytes()
        assert pdf_bytes.startswith(b"%PDF-1.7")
        assert b"/Subtype /GEO" in pdf_bytes
        assert b"/Type /PROJCS" in pdf_bytes
        assert b"/EPSG 3857" in pdf_bytes
        assert b'EXTENSION["PROJ4","+proj=merc +a=6378137 +b=6378137' in pdf_bytes
        assert b'AUTHORITY["EPSG","3857"]' in pdf_bytes
        assert b"/ExtGState" in pdf_bytes

        atlas_dir = tmp_path / "atlas"
        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(atlas_dir),
                    "--format",
                    "atlas",
                    "--atlas-field",
                    "name",
                    "--width",
                    "120",
                    "--height",
                    "90",
                    "--json",
                ]
            )
            == 0
        )
        atlas_rep = json.loads(capsys.readouterr().out)
        assert atlas_rep["format"] == "atlas"
        manifest = json.loads((atlas_dir / "atlas-manifest.json").read_text(encoding="utf-8"))
        assert manifest["pageCount"] == 3

        # Invalid bbox / small dimensions error cleanly
        assert main(["render", str(proj), "-o", str(png_out), "--bbox", "1,2"]) == 2
        assert main(["render", str(proj), "-o", str(png_out), "--width", "8"]) == 2

    def test_render_uses_web_mercator_aspect_ratio(self, tmp_path: Path) -> None:
        bbox = (12.822, 37.445, 14.404, 38.815)
        west, south, east, north = bbox
        top_left = _project(west, north, bbox, 1000, 1000)
        bottom_right = _project(east, south, bbox, 1000, 1000)
        drawn_ratio = (bottom_right[0] - top_left[0]) / (bottom_right[1] - top_left[1])

        south_rad = math.radians(south)
        north_rad = math.radians(north)
        mercator_height = math.log(
            math.tan(math.pi / 4 + north_rad / 2) / math.tan(math.pi / 4 + south_rad / 2)
        )
        expected_ratio = math.radians(east - west) / mercator_height

        assert drawn_ratio == pytest.approx(expected_ratio, rel=0.01)
        assert all(
            math.isfinite(value)
            for point in (
                _project(west, -90.0, (west, -90.0, east, 90.0), 1000, 1000),
                _project(east, 90.0, (west, -90.0, east, 90.0), 1000, 1000),
            )
            for value in point
        )
        polar_bbox = _compute_layers_bbox(
            [
                {
                    "geojson": {
                        "features": [{"geometry": {"type": "Point", "coordinates": [0.0, 90.0]}}]
                    }
                }
            ]
        )
        assert polar_bbox[1] < polar_bbox[3] <= 85.0511287798

        polar_project = tmp_path / "polar.geolibre.json"
        polar_project.write_text(
            json.dumps(
                {
                    "layers": [
                        {
                            "geojson": {
                                "type": "FeatureCollection",
                                "features": [
                                    {
                                        "type": "Feature",
                                        "geometry": {
                                            "type": "Point",
                                            "coordinates": [0.0, 90.0],
                                        },
                                        "properties": {},
                                    }
                                ],
                            }
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        polar_pdf = tmp_path / "polar.pdf"
        render_project(polar_project, polar_pdf)
        gpts = polar_pdf.read_bytes().split(b"/GPTS [", 1)[1].split(b"]", 1)[0].split()
        assert float(gpts[0]) < float(gpts[2])

        polar_atlas = tmp_path / "polar-atlas"
        render_project(polar_project, polar_atlas, fmt="atlas")
        manifest = json.loads((polar_atlas / "atlas-manifest.json").read_text(encoding="utf-8"))
        page_bbox = manifest["pages"][0]["bbox"]
        assert page_bbox[1] < page_bbox[3] <= 85.0511287798

    def test_render_clamps_explicit_bbox(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        proj = tmp_path / "map.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        invalid_out = tmp_path / "invalid.png"
        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(invalid_out),
                    "--bbox=-10,86,10,89",
                ]
            )
            == 2
        )
        assert (
            "Invalid --bbox: no latitude span left after clamping south and north to "
            "±85.0511287798° (the Web Mercator limit)." in capsys.readouterr().err
        )

        mid_latitude_collapse_out = tmp_path / "mid-latitude-collapse.png"
        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(mid_latitude_collapse_out),
                    "--bbox=0,10.00000000001,1,10.00000000002",
                ]
            )
            == 2
        )
        assert (
            "Invalid --bbox: no latitude span left after serializing south and north "
            "to 10 decimal places." in capsys.readouterr().err
        )

        serialized_collapse_out = tmp_path / "serialized-collapse.pdf"
        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(serialized_collapse_out),
                    "--bbox=-0.000001,85.05112877979,0.000001,86",
                ]
            )
            == 2
        )
        assert (
            "Invalid --bbox: no latitude span left after serializing south and north "
            "to 10 decimal places." in capsys.readouterr().err
        )

        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(tmp_path / "serialized-longitude-collapse.pdf"),
                    "--bbox=0.00000000001,0,0.00000000002,1",
                ]
            )
            == 2
        )
        assert (
            "Invalid --bbox: no longitude span left after serializing west and east "
            "to 10 decimal places." in capsys.readouterr().err
        )

        global_out = tmp_path / "global.png"
        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(global_out),
                    "--bbox=-180,-90,180,90",
                    "--json",
                ]
            )
            == 0
        )
        report = json.loads(capsys.readouterr().out)
        assert report["bbox"] == pytest.approx([-180.0, -85.0511287798, 180.0, 85.0511287798])

    @pytest.mark.parametrize(
        ("bbox", "message"),
        [
            (
                "-1,-0.00000000002,1,0.00000000002",
                "Invalid --bbox: no latitude span left after serializing south and north "
                "to 10 decimal places.",
            ),
            (
                "-0.00000000002,-1,0.00000000002,1",
                "Invalid --bbox: no longitude span left after serializing west and east "
                "to 10 decimal places.",
            ),
        ],
    )
    def test_render_rejects_zero_crossing_serialized_bbox(
        self,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        bbox: str,
        message: str,
    ) -> None:
        proj = tmp_path / "map.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        assert main(["render", str(proj), "-o", str(tmp_path / "out.pdf"), f"--bbox={bbox}"]) == 2
        assert message in capsys.readouterr().err

    @pytest.mark.parametrize(
        "bbox_text",
        ["-10,-10,10,nan", "-10,-10,10,inf", "-inf,-10,10,10"],
    )
    def test_render_rejects_non_finite_explicit_bbox(
        self,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        bbox_text: str,
    ) -> None:
        proj = tmp_path / "map.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        assert (
            main(
                [
                    "render",
                    str(proj),
                    "-o",
                    str(tmp_path / "invalid.png"),
                    f"--bbox={bbox_text}",
                ]
            )
            == 2
        )
        assert "Invalid --bbox: values must be finite numbers." in capsys.readouterr().err

    def test_geopdf_gpts_preserves_clamped_endpoint_precision(self, tmp_path: Path) -> None:
        proj = tmp_path / "map.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")
        output = tmp_path / "polar.pdf"

        render_project(
            output_path=output,
            project_path=proj,
            bbox=(-0.000001, 85.0511287, 0.000001, 86),
        )

        gpts = output.read_bytes().split(b"/GPTS [", 1)[1].split(b"]", 1)[0]
        assert gpts == (
            b"85.0511287000 -0.0000010000 85.0511287798 -0.0000010000 "
            b"85.0511287798 0.0000010000 85.0511287000 0.0000010000"
        )

    def test_structural_and_visual_png_diff(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        p1 = tmp_path / "before.geolibre.json"
        p2 = tmp_path / "after.geolibre.json"
        proj_before = _sample_project(fill_color="#2563eb")
        proj_after = _sample_project(
            fill_color="#dc2626",
            extra_features=[
                {
                    "type": "Feature",
                    "id": "extra-pt",
                    "geometry": {"type": "Point", "coordinates": [-122.43, 37.77]},
                    "properties": {"name": "New", "score": 70},
                }
            ],
        )
        proj_after["layers"].append(
            {
                "id": "new-layer",
                "name": "Added",
                "type": "geojson",
                "geojson": {"type": "FeatureCollection", "features": []},
            }
        )
        p1.write_text(json.dumps(proj_before), encoding="utf-8")
        p2.write_text(json.dumps(proj_after), encoding="utf-8")

        img1 = tmp_path / "before.png"
        img2 = tmp_path / "after.png"
        diff_img = tmp_path / "diff.png"
        render_project(p1, img1, width=160, height=120)
        render_project(p2, img2, width=160, height=120)

        # Identical image passes with 0% diff
        same = compare_png_images(img1, img1, tolerance=0.0)
        assert same.passed is True
        assert same.changed_pixels == 0

        # Tight tolerance fails and writes highlighted diff PNG
        code = main(
            [
                "diff",
                str(p1),
                str(p2),
                "--image-before",
                str(img1),
                "--image-after",
                str(img2),
                "--diff-image",
                str(diff_img),
                "--tolerance",
                "0.0001",
                "--json",
            ]
        )
        assert code == 1
        rep = json.loads(capsys.readouterr().out)
        assert rep["has_structural_changes"] is True
        assert rep["added_layers"] == ["new-layer"]
        assert rep["modified_layers"][0]["feature_delta"] == 1
        assert rep["visual"]["changed_pixels"] > 0
        assert rep["visual"]["passed"] is False
        assert diff_img.exists() and diff_img.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")

        # Generous tolerance passes
        ok_rep = diff_projects(p1, p2, image_before=img1, image_after=img2, tolerance=1.0)
        assert ok_rep.passed is True

        # Verify decode_png handles filtered RGB PNGs (Sub/Up/Average/Paeth)
        def _make_rgb_png(filter_type: int) -> bytes:
            w, h = 4, 2
            rows = bytearray()
            for y in range(h):
                rows.append(filter_type)
                rows.extend(bytes([10, 20, 30] * w))
            ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)

            def _chunk(tag: bytes, payload: bytes) -> bytes:
                return (
                    struct.pack(">I", len(payload))
                    + tag
                    + payload
                    + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
                )

            return (
                b"\x89PNG\r\n\x1a\n"
                + _chunk(b"IHDR", ihdr)
                + _chunk(b"IDAT", zlib.compress(bytes(rows)))
                + _chunk(b"IEND", b"")
            )

        for ftype in (0, 1, 2, 3, 4):
            dw, dh, drgba = decode_png(_make_rgb_png(ftype))
            assert (dw, dh) == (4, 2)
            assert len(drgba) == 4 * 2 * 4

        # Encode/decode roundtrip check
        buf = bytes([12, 34, 56, 255] * 16)
        assert decode_png(encode_png(4, 4, buf))[2] == buf


def _require_kml_driver(modes: str = "rw") -> None:
    """Skip the calling test unless geopandas, pyogrio and GDAL's KML driver are usable.

    Args:
        modes: The KML driver modes the test needs, e.g. ``"r"`` or ``"rw"``.
    """
    pytest.importorskip("geopandas")
    pyogrio = pytest.importorskip("pyogrio")
    available = pyogrio.list_drivers().get("KML", "")
    if not all(mode in available for mode in modes):
        pytest.skip(f"GDAL KML driver lacks mode(s) {modes!r}")


class TestCliConvert:
    def test_convert_rejects_symlink_to_input_as_output(self, tmp_path: Path) -> None:
        geojson_in = tmp_path / "points.geojson"
        geojson_in.write_text(
            json.dumps({"type": "FeatureCollection", "features": []}), encoding="utf-8"
        )
        output_alias = tmp_path / "points.ndjson"
        output_alias.symlink_to(geojson_in)
        original = geojson_in.read_bytes()

        with pytest.raises(
            ValueError,
            match=re.escape(f"Refusing to overwrite input dataset in place: {geojson_in}"),
        ):
            convert_dataset(geojson_in, output_alias)

        assert geojson_in.read_bytes() == original
        assert output_alias.is_symlink()

    def test_convert_cli_rejects_hardlink_to_input_as_output(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        geojson_in = tmp_path / "points.geojson"
        geojson_in.write_text(
            json.dumps({"type": "FeatureCollection", "features": []}), encoding="utf-8"
        )
        output_alias = tmp_path / "points.ndjson"
        os.link(geojson_in, output_alias)
        original = geojson_in.read_bytes()

        assert main(["convert", str(geojson_in), str(output_alias)]) == 2
        assert capsys.readouterr().err == (
            f"Error: Refusing to overwrite input dataset in place: {geojson_in}\n"
        )
        assert geojson_in.read_bytes() == original
        assert output_alias.read_bytes() == original

    def test_convert_cli_rejects_same_path_as_output(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        geojson_in = tmp_path / "points.geojson"
        geojson_in.write_text(
            json.dumps({"type": "FeatureCollection", "features": []}), encoding="utf-8"
        )
        original = geojson_in.read_bytes()

        assert main(["convert", str(geojson_in), str(geojson_in)]) == 2
        assert capsys.readouterr().err == (
            f"Error: Refusing to overwrite input dataset in place: {geojson_in}\n"
        )
        assert geojson_in.read_bytes() == original

    def test_convert_tabular_tilde_output_remains_literal(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        home = tmp_path / "home"
        home.mkdir()
        csv_in = home / "points.csv"
        csv_in.write_text("lon,lat\n-122,37\n", encoding="utf-8")
        original = csv_in.read_bytes()
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("USERPROFILE", str(home))
        monkeypatch.chdir(tmp_path)

        convert_dataset(csv_in, Path("~/points.csv"))

        assert csv_in.read_bytes() == original
        assert (tmp_path / "~" / "points.csv").exists()

    def test_convert_missing_in_place_input_still_reports_missing_file(
        self, tmp_path: Path
    ) -> None:
        missing = tmp_path / "missing.geojson"

        with pytest.raises(FileNotFoundError):
            convert_dataset(missing, missing)

    def test_convert_detects_kml_but_rejects_kmz(self) -> None:
        assert _detect_format(Path("points.kml")) == "kml"
        assert _detect_format(Path("POINTS.KML")) == "kml"
        with pytest.raises(ValueError, match=r"Unsupported geospatial file format: '\.kmz'"):
            _detect_format(Path("points.kmz"))

    def test_convert_round_trips_geojson_through_kml(self, tmp_path: Path, request) -> None:
        _require_kml_driver()
        gpd = pytest.importorskip("geopandas")
        # When fiona is installed, pin the global default to it so the test
        # proves the KML paths select pyogrio explicitly instead of relying on
        # the default engine. Without fiona the default is pyogrio anyway.
        try:
            import fiona  # noqa: F401  # type: ignore[import-untyped]
        except ImportError:
            pass
        else:
            previous_engine = gpd.options.io_engine
            gpd.options.io_engine = "fiona"
            request.addfinalizer(lambda: setattr(gpd.options, "io_engine", previous_engine))

        geojson_in = tmp_path / "points.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {
                                "type": "Point",
                                "coordinates": [-122.4194, 37.7749],
                            },
                            "properties": {
                                "label": "San Francisco",
                                "count": 3,
                                "large_count": 2**31,
                                "ratio": 1.5,
                                "active": True,
                                "missing": None,
                            },
                        },
                        {
                            "type": "Feature",
                            "geometry": None,
                            "properties": {
                                "label": "No geometry",
                                "count": 4,
                                "large_count": 2**31 + 1,
                                "ratio": 2.5,
                                "active": False,
                                "missing": None,
                            },
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        kml_out = tmp_path / "points.kml"
        geojson_out = tmp_path / "roundtrip.geojson"

        kml_report = convert_dataset(geojson_in, kml_out)
        geojson_report = convert_dataset(kml_out, geojson_out)

        assert kml_report.output_format == "kml"
        assert kml_report.feature_count == 2
        assert geojson_report.input_format == "kml"
        assert geojson_report.feature_count == 2
        roundtrip = json.loads(geojson_out.read_text(encoding="utf-8"))
        assert len(roundtrip["features"]) == 2
        assert sum(feature["geometry"] is None for feature in roundtrip["features"]) == 1
        point = next(
            feature for feature in roundtrip["features"] if feature["geometry"] is not None
        )
        assert point["geometry"]["type"] == "Point"
        assert point["geometry"]["coordinates"][:2] == [-122.4194, 37.7749]
        assert point["properties"]["label"] == "San Francisco"
        assert isinstance(point["properties"]["label"], str)
        assert point["properties"]["count"] == 3
        assert isinstance(point["properties"]["count"], int)
        assert point["properties"]["large_count"] == "2147483648"
        assert sorted(feature["properties"]["active"] for feature in roundtrip["features"]) == [
            0,
            1,
        ]
        assert point["properties"]["ratio"] == 1.5
        assert isinstance(point["properties"]["ratio"], float)

    def test_convert_kml_with_nullable_integer_property(self, tmp_path: Path) -> None:
        _require_kml_driver()

        geojson_in = tmp_path / "nullable.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [0, 0]},
                            "properties": {"count": 1},
                        },
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [1, 1]},
                            "properties": {"count": None},
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        kml_out = tmp_path / "nullable.kml"
        geojson_out = tmp_path / "nullable-roundtrip.geojson"

        convert_dataset(geojson_in, kml_out)
        convert_dataset(kml_out, geojson_out)

        roundtrip = json.loads(geojson_out.read_text(encoding="utf-8"))
        assert len(roundtrip["features"]) == 2
        assert roundtrip["features"][0]["properties"]["count"] == 1.0
        assert roundtrip["features"][1]["properties"]["count"] is None

    def test_convert_kml_output_folder_name(self, tmp_path: Path) -> None:
        _require_kml_driver()
        pyogrio = pytest.importorskip("pyogrio")

        geojson_in = tmp_path / "point.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-122, 37]},
                            "properties": {},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

        default_out = tmp_path / "default_folder.kml"
        named_out = tmp_path / "named-folder.kml"
        convert_dataset(geojson_in, default_out)
        convert_dataset(geojson_in, named_out, layer_name="Cities")

        assert pyogrio.list_layers(default_out)[0][0] == "default_folder"
        assert pyogrio.list_layers(named_out)[0][0] == "Cities"

    def test_convert_kml_without_pyogrio_raises_install_hint(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        """KML conversion fails with an install hint instead of reading one folder."""
        pytest.importorskip("geopandas")
        kml_in = tmp_path / "point.kml"
        kml_in.write_text(
            """<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Folder>
<name>Point</name><Placemark><Point><coordinates>-122,37</coordinates></Point></Placemark>
</Folder></Document></kml>""",
            encoding="utf-8",
        )
        monkeypatch.setitem(sys.modules, "pyogrio", None)

        with pytest.raises(RuntimeError, match=r"requires pyogrio"):
            convert_dataset(kml_in, tmp_path / "point.geojson")

    def test_convert_kml_failed_write_keeps_existing_output(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        """A failed KML write leaves the previous output and no temp file behind."""
        _require_kml_driver()
        gpd = pytest.importorskip("geopandas")
        geojson_in = tmp_path / "point.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-122, 37]},
                            "properties": {},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        kml_out = tmp_path / "point.kml"
        kml_out.write_text("previous", encoding="utf-8")

        def failing_to_file(self, path, *args, **kwargs):
            Path(path).write_text("partial", encoding="utf-8")
            raise OSError("disk full")

        monkeypatch.setattr(gpd.GeoDataFrame, "to_file", failing_to_file)

        with pytest.raises(OSError, match="disk full"):
            convert_dataset(geojson_in, kml_out)

        assert kml_out.read_text(encoding="utf-8") == "previous"
        assert sorted(path.name for path in tmp_path.iterdir()) == ["point.geojson", "point.kml"]

    @pytest.mark.parametrize("suffix", ["csv", "tsv"])
    def test_convert_tabular_late_geometry_error_keeps_existing_output(
        self, tmp_path: Path, suffix: str
    ) -> None:
        """A failed tabular write leaves the previous output and no temp file behind."""
        geojson_in = tmp_path / "features.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [1, 2]},
                            "properties": {"id": 1},
                        },
                        {
                            "type": "Feature",
                            "geometry": {
                                "type": "GeometryCollection",
                                "geometries": [],
                            },
                            "properties": {"id": 2},
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        output = tmp_path / f"features.{suffix}"
        output.write_text("previous", encoding="utf-8")

        with pytest.raises(ValueError, match="Unsupported GeoJSON geometry type"):
            convert_dataset(geojson_in, output)

        assert output.read_text(encoding="utf-8") == "previous"
        assert sorted(path.name for path in tmp_path.iterdir()) == sorted(
            ["features.geojson", f"features.{suffix}"]
        )

    @pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes only")
    def test_convert_tabular_existing_output_mode_used_for_temp_file(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from geolibre import authoring

        geojson_in = tmp_path / "point.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-122, 37]},
                            "properties": {},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        output = tmp_path / "point.csv"
        output.write_text("previous", encoding="utf-8")
        output.chmod(0o600)
        original_open = authoring.os.open
        create_modes: list[int] = []

        def recording_open(path: Path, flags: int, mode: int = 0o777) -> int:
            """Record the create mode of the atomic writer's sibling temp file.

            Args:
                path: Path passed to ``os.open``.
                flags: Open flags passed to ``os.open``.
                mode: Create mode passed to ``os.open``.

            Returns:
                The file descriptor from the real ``os.open``.
            """
            if Path(path).name.startswith(f".{output.name}."):
                create_modes.append(mode)
            return original_open(path, flags, mode)

        monkeypatch.setattr(authoring.os, "open", recording_open)

        convert_dataset(geojson_in, output)

        assert create_modes == [0o600]

    def test_convert_kml_requires_layer_for_multiple_folders(self, tmp_path: Path) -> None:
        _require_kml_driver("r")

        kml_in = tmp_path / "folders.kml"
        kml_in.write_text(
            """<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <Folder>
      <name>Alpha</name>
      <Placemark><name>A</name><Point><coordinates>-122,37</coordinates></Point></Placemark>
    </Folder>
    <Folder>
      <name>Beta</name>
      <Placemark><name>B</name><Point><coordinates>-121,38</coordinates></Point></Placemark>
    </Folder>
  </Document>
</kml>
""",
            encoding="utf-8",
        )

        with pytest.raises(
            ValueError,
            match=r"KML contains multiple layers: Alpha, Beta\. Select one with --layer\.",
        ):
            convert_dataset(kml_in, tmp_path / "all.geojson")

        report = convert_dataset(
            kml_in,
            tmp_path / "alpha.geojson",
            layer_name="Alpha",
        )
        assert report.feature_count == 1
        selected = json.loads((tmp_path / "alpha.geojson").read_text(encoding="utf-8"))
        assert selected["features"][0]["properties"]["Name"] == "A"

    @pytest.mark.parametrize(
        "wkt",
        [
            "LINESTRING (0 0, 1 1) trailing",
            "MULTIPOINT (0 0, 1 1) junk",
            "LINESTRINGEVIL (0 0, 1 1)",
            "POLYGONAL ((0 0, 1 0, 0 0))",
            "LINESTRING (0 0, 1 1",
            "POLYGON ((0 0, 1 0, 0 0)",
            "LINESTRING (0 0), (1 1)",
            "POLYGON ((0 0, 1 0, 0 0), junk)",
            "POLYGON ((0 0, 1 0, 0 0)) (1 1, 2 2, 1 1))",
            "MULTIPOINT ((0 0), junk)",
            "MULTILINESTRING ((0 0, 1 1) x (2 2, 3 3))",
            "MULTIPOLYGON (((0 0, 1 0, 0 0)) junk)",
            "POLYGON (, (0 0, 1 0, 0 0))",
            "MULTILINESTRING ((0 0, 1 1),)",
            "MULTIPOLYGON (((0 0, 1 0, 0 0)),, ((2 2, 3 2, 2 2)))",
            "MULTIPOINT ((0 0, 1 1))",
            "POLYGON ((0 0, 1 0, 1 1, 0 0), ((1 1, 2 2)))",
        ],
    )
    def test_convert_rejects_invalid_non_point_wkt(self, tmp_path: Path, wkt: str) -> None:
        csv_in = tmp_path / "invalid-shape.csv"
        csv_in.write_text(f'id,wkt\n1,"{wkt}"\n', encoding="utf-8")
        output_path = tmp_path / "invalid-shape.geojson"

        with pytest.raises(ValueError) as exc_info:
            convert_dataset(csv_in, output_path)

        assert str(exc_info.value) == (
            f"Unsupported or invalid WKT geometry at row 2 in invalid-shape.csv: {wkt!r}"
        )
        assert not output_path.exists()

    def test_convert_rejects_keyword_followed_by_long_whitespace_and_junk(
        self, tmp_path: Path
    ) -> None:
        wkt = "LINESTRING" + " " * 5000 + "x"
        csv_in = tmp_path / "invalid-shape.csv"
        csv_in.write_text(f'id,wkt\n1,"{wkt}"\n', encoding="utf-8")

        with pytest.raises(ValueError) as exc_info:
            convert_dataset(csv_in, tmp_path / "invalid-shape.geojson")

        assert str(exc_info.value) == (
            f"Unsupported or invalid WKT geometry at row 2 in invalid-shape.csv: {wkt!r}"
        )

    @pytest.mark.parametrize(
        ("wkt", "reason"),
        [
            ("LINESTRING (0 nope, 1 1)", "could not convert string to float: 'nope'"),
            (
                "POLYGON ((0 0, 1 nope, 0 0))",
                "could not convert string to float: 'nope'",
            ),
            (
                "MULTIPOLYGON (((0 0, 1 0, nope 0, 0 0)))",
                "could not convert string to float: 'nope'",
            ),
            ("LINESTRING (0 NaN, 1 1)", "Non-finite coordinate in WKT: '0 NaN'"),
        ],
    )
    def test_convert_reports_context_for_non_point_numeric_errors(
        self, tmp_path: Path, wkt: str, reason: str
    ) -> None:
        csv_in = tmp_path / "invalid-numeric-shape.csv"
        csv_in.write_text(f'id,wkt\n1,"{wkt}"\n', encoding="utf-8")
        output_path = tmp_path / "invalid-numeric-shape.geojson"

        with pytest.raises(ValueError) as exc_info:
            convert_dataset(csv_in, output_path)

        assert str(exc_info.value) == (
            "Unsupported or invalid WKT geometry at row 2 in "
            f"invalid-numeric-shape.csv: {wkt!r} ({reason})"
        )
        assert isinstance(exc_info.value.__cause__, ValueError)
        assert str(exc_info.value.__cause__) == reason
        assert not output_path.exists()

    @pytest.mark.parametrize(
        ("wkt", "expected_geometry"),
        [
            (
                "linestring (0 0, 1 1)",
                {"type": "LineString", "coordinates": [[0.0, 0.0], [1.0, 1.0]]},
            ),
            (
                "LINESTRING Z (0 0 2, 1 1 3)",
                {
                    "type": "LineString",
                    "coordinates": [[0.0, 0.0, 2.0], [1.0, 1.0, 3.0]],
                },
            ),
            (
                "POLYGON ((0 0, 1 0, 1 1, 0 0))",
                {
                    "type": "Polygon",
                    "coordinates": [[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 0.0]]],
                },
            ),
            (
                "LINESTRINGZ(0 0 1, 1 1 2)",
                {
                    "type": "LineString",
                    "coordinates": [[0.0, 0.0, 1.0], [1.0, 1.0, 2.0]],
                },
            ),
            # Known limitation, unchanged by this parser: the Z/M tag is not
            # interpreted, so an M ordinate in third position is read as the
            # GeoJSON altitude and a fourth ordinate is dropped.
            (
                "POLYGONM((0 0 7, 1 0 8, 1 1 9, 0 0 7))",
                {
                    "type": "Polygon",
                    "coordinates": [
                        [
                            [0.0, 0.0, 7.0],
                            [1.0, 0.0, 8.0],
                            [1.0, 1.0, 9.0],
                            [0.0, 0.0, 7.0],
                        ]
                    ],
                },
            ),
            (
                "MULTIPOINTZM(0 0 1 7, 1 1 2 8)",
                {
                    "type": "MultiPoint",
                    "coordinates": [[0.0, 0.0, 1.0], [1.0, 1.0, 2.0]],
                },
            ),
            (
                "MULTIPOINT ((0 0), (1 1))",
                {"type": "MultiPoint", "coordinates": [[0.0, 0.0], [1.0, 1.0]]},
            ),
            (
                "MULTILINESTRING ((0 0, 1 1), (2 2, 3 3))",
                {
                    "type": "MultiLineString",
                    "coordinates": [
                        [[0.0, 0.0], [1.0, 1.0]],
                        [[2.0, 2.0], [3.0, 3.0]],
                    ],
                },
            ),
            (
                "MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)))",
                {
                    "type": "MultiPolygon",
                    "coordinates": [
                        [
                            [
                                [0.0, 0.0],
                                [1.0, 0.0],
                                [1.0, 1.0],
                                [0.0, 0.0],
                            ]
                        ]
                    ],
                },
            ),
        ],
    )
    def test_convert_accepts_valid_non_point_wkt(
        self, tmp_path: Path, wkt: str, expected_geometry: dict[str, object]
    ) -> None:
        csv_in = tmp_path / "shape.csv"
        csv_in.write_text(f'id,wkt\n1,"{wkt}"\n', encoding="utf-8")
        output_path = tmp_path / "shape.geojson"

        assert convert_dataset(csv_in, output_path).feature_count == 1
        converted = json.loads(output_path.read_text(encoding="utf-8"))
        assert converted["features"][0]["geometry"] == expected_geometry

    @pytest.mark.parametrize(
        ("wkt", "expected_geometry"),
        [
            ("POLYGON ()", {"type": "Polygon", "coordinates": []}),
            ("MULTIPOLYGON (())", {"type": "MultiPolygon", "coordinates": [[]]}),
        ],
    )
    def test_parse_wkt_accepts_main_compatible_empty_group_lists(
        self, wkt: str, expected_geometry: dict[str, object]
    ) -> None:
        assert _parse_wkt_geometry(wkt) == expected_geometry

    @pytest.mark.parametrize(
        ("geometry_type", "expected_wkt"),
        [
            ("MultiPoint", "MULTIPOINT ()"),
            ("LineString", "LINESTRING ()"),
            ("MultiLineString", "MULTILINESTRING ()"),
            ("MultiPolygon", "MULTIPOLYGON ()"),
            # Polygon is absent on purpose: POLYGON () is accepted on read, but
            # _geometry_to_wkt refuses to write an empty Polygon.
        ],
    )
    def test_convert_round_trips_empty_geometry_through_csv(
        self, tmp_path: Path, geometry_type: str, expected_wkt: str
    ) -> None:
        geojson_in = tmp_path / "empty.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": geometry_type, "coordinates": []},
                            "properties": {},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        csv_out = tmp_path / "empty.csv"
        geojson_out = tmp_path / "round-trip.geojson"

        convert_dataset(geojson_in, csv_out)
        assert expected_wkt in csv_out.read_text(encoding="utf-8")
        convert_dataset(csv_out, geojson_out)

        converted = json.loads(geojson_out.read_text(encoding="utf-8"))
        geometry = converted["features"][0]["geometry"]
        assert geometry == {"type": geometry_type, "coordinates": []}

    def test_convert_rejects_point_wkt_with_trailing_coordinates(self, tmp_path: Path) -> None:
        csv_in = tmp_path / "invalid-point.csv"
        csv_in.write_text('id,wkt\n1,"POINT (1 2, 99 88)"\n', encoding="utf-8")
        output_path = tmp_path / "invalid-point.geojson"

        with pytest.raises(
            ValueError,
            match="Unsupported or invalid WKT geometry at row 2",
        ):
            convert_dataset(csv_in, output_path)
        assert not output_path.exists()

    def test_convert_rejects_point_wkt_with_trailing_text(self, tmp_path: Path) -> None:
        csv_in = tmp_path / "invalid-point.csv"
        csv_in.write_text('id,wkt\n1,"POINT (1 2 junk)"\n', encoding="utf-8")
        output_path = tmp_path / "invalid-point.geojson"

        with pytest.raises(
            ValueError,
            match="Unsupported or invalid WKT geometry at row 2",
        ):
            convert_dataset(csv_in, output_path)
        assert not output_path.exists()

    @pytest.mark.parametrize("wkt", ["POINT (1 2 3 -)", "POINT (1 2 e)"])
    def test_convert_rejects_point_wkt_with_malformed_ordinate(
        self, tmp_path: Path, wkt: str
    ) -> None:
        csv_in = tmp_path / "invalid-point.csv"
        csv_in.write_text(f'id,wkt\n1,"{wkt}"\n', encoding="utf-8")
        output_path = tmp_path / "invalid-point.geojson"

        with pytest.raises(
            ValueError,
            match="Unsupported or invalid WKT geometry at row 2",
        ):
            convert_dataset(csv_in, output_path)
        assert not output_path.exists()

    @pytest.mark.parametrize(
        ("wkt", "coordinates"),
        [
            ("POINT (1 2)", [1.0, 2.0]),
            ("POINT Z (1 2 3)", [1.0, 2.0, 3.0]),
            ("POINT ZM (1 2 3 4)", [1.0, 2.0, 3.0]),
            ("POINT ZM (1 2 3 1e999)", [1.0, 2.0, 3.0]),
            ("POINT( 1   2 )", [1.0, 2.0]),
        ],
    )
    def test_convert_accepts_valid_point_wkt(
        self, tmp_path: Path, wkt: str, coordinates: list[float]
    ) -> None:
        csv_in = tmp_path / "point.csv"
        csv_in.write_text(f'id,wkt\n1,"{wkt}"\n', encoding="utf-8")
        output_path = tmp_path / "point.geojson"

        assert convert_dataset(csv_in, output_path).feature_count == 1
        converted = json.loads(output_path.read_text(encoding="utf-8"))
        assert converted["features"][0]["geometry"] == {
            "type": "Point",
            "coordinates": coordinates,
        }

    def test_convert_accepts_bom_csv_with_lon_lat(self, tmp_path: Path) -> None:
        csv_in = tmp_path / "points.csv"
        csv_in.write_text("lon,lat,name\n1,2,one\n", encoding="utf-8-sig")
        output = tmp_path / "out.geojson"

        convert_dataset(csv_in, output)

        assert json.loads(output.read_text(encoding="utf-8"))["features"] == [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
                "properties": {"lon": 1, "lat": 2, "name": "one"},
            }
        ]

    def test_convert_accepts_bom_csv_with_explicit_lon_lat_fields(self, tmp_path: Path) -> None:
        csv_in = tmp_path / "points.csv"
        csv_in.write_text("lon,lat,name\n1,2,one\n", encoding="utf-8-sig")
        output = tmp_path / "out.geojson"

        convert_dataset(csv_in, output, lon_field="lon", lat_field="lat")

        assert json.loads(output.read_text(encoding="utf-8"))["features"] == [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
                "properties": {"lon": 1, "lat": 2, "name": "one"},
            }
        ]

    def test_convert_accepts_bom_tsv(self, tmp_path: Path) -> None:
        tsv_in = tmp_path / "points.tsv"
        tsv_in.write_text("lon\tlat\tname\n3\t4\ttwo\n", encoding="utf-8-sig")
        output = tmp_path / "out.geojson"

        convert_dataset(tsv_in, output)

        assert json.loads(output.read_text(encoding="utf-8"))["features"] == [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [3.0, 4.0]},
                "properties": {"lon": 3, "lat": 4, "name": "two"},
            }
        ]

    def test_convert_accepts_bom_csv_with_wkt(self, tmp_path: Path) -> None:
        csv_in = tmp_path / "points.csv"
        csv_in.write_text('WKT,name\n"POINT (5 6)",three\n', encoding="utf-8-sig")
        output = tmp_path / "out.geojson"

        convert_dataset(csv_in, output)

        assert json.loads(output.read_text(encoding="utf-8"))["features"] == [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [5.0, 6.0]},
                "properties": {"name": "three"},
            }
        ]

    def test_convert_accepts_bom_geojson(self, tmp_path: Path) -> None:
        feature = {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [7, 8]},
            "properties": {"name": "four"},
        }
        geojson_in = tmp_path / "point.geojson"
        geojson_in.write_text(
            json.dumps({"type": "FeatureCollection", "features": [feature]}),
            encoding="utf-8-sig",
        )
        output = tmp_path / "out.geojson"

        convert_dataset(geojson_in, output)

        assert json.loads(output.read_text(encoding="utf-8"))["features"] == [feature]

    def test_convert_accepts_bom_ndjson(self, tmp_path: Path) -> None:
        feature = {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [9, 10]},
            "properties": {"name": "five"},
        }
        ndjson_in = tmp_path / "point.ndjson"
        ndjson_in.write_text(json.dumps(feature) + "\n", encoding="utf-8-sig")
        output = tmp_path / "out.geojson"

        convert_dataset(ndjson_in, output)

        assert json.loads(output.read_text(encoding="utf-8"))["features"] == [feature]

    def test_dataset_loader_accepts_bom_csv(self, tmp_path: Path) -> None:
        csv_in = tmp_path / "points.csv"
        csv_in.write_text("lon,lat,name\n11,12,six\n", encoding="utf-8-sig")

        collection = load_vector_file_collection(csv_in)

        assert collection["features"] == [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [11.0, 12.0]},
                "properties": {"lon": 11, "lat": 12, "name": "six"},
            }
        ]

    def test_convert_between_geojson_csv_tsv_and_ndjson(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        csv_in = tmp_path / "points.csv"
        csv_in.write_text(
            "name,lon,lat,pop\nSF,-122.4194,37.7749,870000\nNYC,-74.006,40.7128,8300000\n",
            encoding="utf-8",
        )
        geojson_out = tmp_path / "points.geojson"
        assert main(["convert", str(csv_in), str(geojson_out), "--json"]) == 0
        rep = json.loads(capsys.readouterr().out)
        assert rep["feature_count"] == 2
        assert rep["input_format"] == "csv"
        assert rep["output_format"] == "geojson"

        ndjson_out = tmp_path / "points.ndjson"
        rep2 = convert_dataset(geojson_out, ndjson_out)
        assert rep2.feature_count == 2
        assert len(ndjson_out.read_text(encoding="utf-8").splitlines()) == 2

        tsv_out = tmp_path / "points.tsv"
        rep3 = convert_dataset(ndjson_out, tsv_out)
        assert rep3.feature_count == 2
        assert "POINT (-122.4194 37.7749)" in tsv_out.read_text(encoding="utf-8")

        # Round-trip WKT TSV back to GeoJSON
        back_out = tmp_path / "back.geojson"
        rep4 = convert_dataset(tsv_out, back_out)
        assert rep4.feature_count == 2
        fc = json.loads(back_out.read_text(encoding="utf-8"))
        assert fc["features"][0]["geometry"] == {
            "type": "Point",
            "coordinates": [-122.4194, 37.7749],
        }

        # WKT Polygon and LineString conversion
        wkt_csv = tmp_path / "shapes.csv"
        wkt_csv.write_text(
            'id,wkt\n1,"LINESTRING (0 0, 1 1)"\n2,"POLYGON ((0 0, 1 0, 1 1, 0 0))"\n',
            encoding="utf-8",
        )
        shapes_out = tmp_path / "shapes.geojson"
        assert convert_dataset(wkt_csv, shapes_out).feature_count == 2
        shapes_fc = json.loads(shapes_out.read_text(encoding="utf-8"))
        assert shapes_fc["features"][0]["geometry"]["type"] == "LineString"
        assert shapes_fc["features"][1]["geometry"]["type"] == "Polygon"

        # Unsupported extension errors cleanly
        assert main(["convert", str(csv_in), str(tmp_path / "out.xyz")]) == 2

    @pytest.mark.parametrize("suffix", ["csv", "tsv"])
    @pytest.mark.parametrize("property_name", ["wkt", "WKT"])
    def test_convert_rejects_point_wkt_property_collision(
        self, tmp_path: Path, suffix: str, property_name: str
    ) -> None:
        geojson_in = tmp_path / "point.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [10, 20]},
                            "properties": {property_name: "POINT (99 88)"},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

        output_path = tmp_path / f"point.{suffix}"
        with pytest.raises(
            ValueError,
            match=(
                "Cannot write tabular output: feature properties already contain a 'wkt' "
                "column, which is reserved for the geometry. Rename the 'wkt' property and retry"
            ),
        ):
            convert_dataset(geojson_in, output_path)
        assert not output_path.exists()

    def test_convert_reports_point_wkt_property_collision(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        geojson_in = tmp_path / "point.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [10, 20]},
                    "properties": {"wkt": "POINT (99 88)"},
                }
            ),
            encoding="utf-8",
        )

        assert main(["convert", str(geojson_in), str(tmp_path / "point.csv")]) == 2
        assert not (tmp_path / "point.csv").exists()
        assert capsys.readouterr().err == (
            "Error: Cannot write tabular output: feature properties already contain a 'wkt' "
            "column, which is reserved for the geometry. Rename the 'wkt' property and retry.\n"
        )

    @pytest.mark.parametrize(
        "invalid_member",
        [
            {"type": "Point", "coordinates": [1, 2]},
            {"type": "FeatureCollection", "features": []},
        ],
        ids=["bare-geometry", "nested-feature-collection"],
    )
    def test_convert_rejects_non_feature_geojson_collection_members(
        self, tmp_path: Path, invalid_member: dict
    ) -> None:
        geojson_in = tmp_path / "invalid.geojson"
        geojson_in.write_text(
            json.dumps({"type": "FeatureCollection", "features": [invalid_member]}),
            encoding="utf-8",
        )

        with pytest.raises(
            ValueError,
            match=(
                "GeoJSON FeatureCollection 'features' must be a list of GeoJSON Feature objects"
            ),
        ):
            convert_dataset(geojson_in, tmp_path / "out.ndjson")

    @pytest.mark.parametrize("dataset_loader", [load_vector_file_collection, inspect_dataset_file])
    def test_dataset_loaders_reject_non_feature_geojson_collection_members(
        self, tmp_path: Path, dataset_loader
    ) -> None:
        geojson_in = tmp_path / "invalid.geojson"
        geojson_in.write_text(
            json.dumps(
                {
                    "type": "FeatureCollection",
                    "features": [{"type": "Point", "coordinates": [1, 2]}],
                }
            ),
            encoding="utf-8",
        )

        with pytest.raises(
            ValueError,
            match=(
                "GeoJSON FeatureCollection 'features' must be a list of GeoJSON Feature objects"
            ),
        ):
            dataset_loader(geojson_in)

    @pytest.mark.parametrize(
        "root_kind", ["feature", "collection", "empty-collection", "null-geometry"]
    )
    def test_convert_accepts_valid_geojson_feature_inputs(
        self, tmp_path: Path, root_kind: str
    ) -> None:
        feature = {
            "type": "Feature",
            "geometry": (
                None if root_kind == "null-geometry" else {"type": "Point", "coordinates": [1, 2]}
            ),
            "properties": {"name": "one"},
        }
        expected_features = [] if root_kind == "empty-collection" else [feature]
        input_object = (
            feature
            if root_kind in ("feature", "null-geometry")
            else {"type": "FeatureCollection", "features": expected_features}
        )
        geojson_in = tmp_path / "valid.geojson"
        geojson_in.write_text(json.dumps(input_object), encoding="utf-8")

        output = tmp_path / "out.geojson"
        report = convert_dataset(geojson_in, output)

        assert report.feature_count == len(expected_features)
        assert json.loads(output.read_text(encoding="utf-8"))["features"] == expected_features

    @pytest.mark.parametrize(
        "invalid_object",
        [
            {"type": "Point", "coordinates": [1, 2]},
            {"type": "FeatureCollection", "features": []},
        ],
        ids=["bare-geometry", "feature-collection"],
    )
    def test_convert_rejects_non_feature_ndjson_lines(
        self, tmp_path: Path, invalid_object: dict
    ) -> None:
        ndjson_in = tmp_path / "invalid.ndjson"
        ndjson_in.write_text(json.dumps(invalid_object) + "\n", encoding="utf-8")

        with pytest.raises(
            ValueError,
            match="NDJSON lines must each decode to a GeoJSON Feature object",
        ):
            convert_dataset(ndjson_in, tmp_path / "out.geojson")

    def test_convert_accepts_feature_ndjson_lines_with_blank_line(self, tmp_path: Path) -> None:
        features = [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [1, 2]},
                "properties": {"name": "one"},
            },
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [3, 4]},
                "properties": {"name": "two"},
            },
        ]
        ndjson_in = tmp_path / "valid.ndjson"
        ndjson_in.write_text(
            json.dumps(features[0]) + "\n\n" + json.dumps(features[1]) + "\n",
            encoding="utf-8",
        )

        output = tmp_path / "out.geojson"
        report = convert_dataset(ndjson_in, output)

        assert report.feature_count == 2
        assert json.loads(output.read_text(encoding="utf-8"))["features"] == features

    @pytest.mark.parametrize("record_separator", ["\n", "\r\n"], ids=["lf", "crlf"])
    def test_convert_preserves_unicode_separators_in_ndjson_strings(
        self, tmp_path: Path, record_separator: str
    ) -> None:
        features = [
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [1, 2]},
                "properties": {"name": "north\u2028south"},
            },
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [3, 4]},
                "properties": {"name": "east\u2029west"},
            },
        ]
        ndjson_in = tmp_path / "unicode-separators.ndjson"
        ndjson_in.write_text(
            record_separator.join(json.dumps(feature, ensure_ascii=False) for feature in features)
            + record_separator,
            encoding="utf-8",
        )

        output = tmp_path / "out.geojson"
        report = convert_dataset(ndjson_in, output)

        assert report.feature_count == 2
        assert json.loads(output.read_text(encoding="utf-8"))["features"] == features


def _point(x: float, y: float) -> dict:
    return {"type": "Point", "coordinates": [x, y]}


def _line(*points: tuple[float, float]) -> dict:
    return {"type": "LineString", "coordinates": [list(point) for point in points]}


def _polygon(*points: tuple[float, float]) -> dict:
    return {"type": "Polygon", "coordinates": [[list(point) for point in points]]}


_COLLECTION_CASES = [
    ([_point(0, 0), _point(2, 4)], (1.0, 2.0)),
    (
        [{"type": "MultiPoint", "coordinates": [[0, 0], [2, 4]]}],
        (1.0, 2.0),
    ),
    ([_line((0, 0), (2, 0)), _line((0, 0), (0, 6))], (0.25, 2.25)),
    (
        [
            {
                "type": "MultiLineString",
                "coordinates": [[[0, 0], [2, 0]], [[0, 0], [0, 6]]],
            }
        ],
        (0.25, 2.25),
    ),
    (
        [
            {
                "type": "MultiPolygon",
                "coordinates": [
                    [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
                    [[[2, 0], [4, 0], [4, 2], [2, 2], [2, 0]]],
                ],
            }
        ],
        (2.5, 0.9),
    ),
    (
        [
            _polygon((0, 0), (4, 0), (4, 2), (0, 2), (0, 0)),
            _line((0, 0), (20, 0)),
            _point(100, 100),
        ],
        (2.0, 1.0),
    ),
    ([_polygon((0, 0), (1, 0), (2, 0), (0, 0)), _point(7, 8)], (1.0, 0.0)),
    ([_line((0, 0), (0, 0)), _point(4, 4)], (2.0, 2.0)),
    ([], None),
]


class TestGeometryCollectionCentroid:
    @pytest.mark.parametrize(("geometry", "expected"), _COLLECTION_CASES)
    def test_geometry_collection_centroid_fallback(
        self, monkeypatch: pytest.MonkeyPatch, geometry: list, expected: tuple[float, float] | None
    ) -> None:
        monkeypatch.setitem(sys.modules, "shapely", None)
        monkeypatch.setitem(sys.modules, "shapely.geometry", None)
        collection = {"type": "GeometryCollection", "geometries": geometry}
        actual = _feature_centroid({"geometry": collection})
        if expected is None:
            assert actual is None
        else:
            assert actual == pytest.approx(expected)

    def test_geometry_collection_centroid_skips_malformed_siblings(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setitem(sys.modules, "shapely", None)
        monkeypatch.setitem(sys.modules, "shapely.geometry", None)
        geom = {
            "type": "GeometryCollection",
            "geometries": [
                {"type": "Point", "coordinates": [[100, 100]]},
                {"type": "LineString", "coordinates": [[True, 0], [True, 0]]},
                _point(4, 4),
            ],
        }
        assert _feature_centroid({"geometry": geom}) == pytest.approx((4.0, 4.0))

    def test_geometry_collection_centroid_nesting_invariant(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setitem(sys.modules, "shapely", None)
        monkeypatch.setitem(sys.modules, "shapely.geometry", None)
        members = [
            {"type": "Point", "coordinates": [0, 0]},
            {"type": "Point", "coordinates": [4, 2]},
            {"type": "Point", "coordinates": [2, 4]},
        ]
        flat = {"type": "GeometryCollection", "geometries": members}
        nested = {
            "type": "GeometryCollection",
            "geometries": [{"type": "GeometryCollection", "geometries": members[:2]}, members[2]],
        }
        assert _feature_centroid({"geometry": nested}) == _feature_centroid({"geometry": flat})

    def test_run_centroids_handles_geometry_collection_without_shapely(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setitem(sys.modules, "shapely", None)
        monkeypatch.setitem(sys.modules, "shapely.geometry", None)
        model = {
            "geojson": {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "id": "collection",
                        "geometry": {
                            "type": "GeometryCollection",
                            "geometries": [_line((0, 0), (0, 0)), _point(4, 4)],
                        },
                        "properties": {"kept": True},
                    },
                ],
            },
            "steps": [{"id": "centroids", "toolId": "centroids", "parameters": {}}],
        }
        model_path = tmp_path / "geometry-collections.json"
        output_path = tmp_path / "centroids.geojson"
        model_path.write_text(json.dumps(model), encoding="utf-8")

        report = run_workflow(model_path, output_path=output_path)

        assert report.output_feature_count == 1
        output = json.loads(output_path.read_text(encoding="utf-8"))
        assert output["features"][0]["geometry"]["coordinates"] == [2.0, 2.0]

    @pytest.mark.parametrize(
        "geometries",
        [
            [{"coordinates": [1, 2]}, None, []],
            "not-a-list",
            [{"type": "Point", "coordinates": [math.nan, 0]}],
            [{"type": "LineString", "coordinates": [[-1e308, 0], [1e308, 0]]}],
            [{"type": "Polygon", "coordinates": [[["bad", 0], [1, 0], [0, 1]]]}],
            [{"type": "Point", "coordinates": [[4, 4]]}],
            [{"type": "Point", "coordinates": [True, 0]}],
            [{"type": "LineString", "coordinates": [[True, 0], [True, 0]]}],
            [{"type": "Polygon", "coordinates": [[[0, 0], [True, 0], [1, 1], [0, 0]]]}],
            [{"type": "MultiLineString", "coordinates": [[[True, 0], [2, 0]]]}],
        ],
    )
    def test_geometry_collection_centroid_ignores_malformed_members(
        self, monkeypatch: pytest.MonkeyPatch, geometries: object
    ) -> None:
        monkeypatch.setitem(sys.modules, "shapely", None)
        monkeypatch.setitem(sys.modules, "shapely.geometry", None)
        geom = {"type": "GeometryCollection", "geometries": geometries}
        assert _feature_centroid({"geometry": geom}) is None

    @pytest.mark.parametrize("members", [case[0] for case in _COLLECTION_CASES if case[1]])
    def test_geometry_collection_fallback_matches_shapely(
        self, monkeypatch: pytest.MonkeyPatch, members: list[dict]
    ) -> None:
        shapely_geometry = pytest.importorskip("shapely.geometry")
        expected = shapely_geometry.shape(
            {"type": "GeometryCollection", "geometries": members}
        ).centroid
        monkeypatch.setitem(sys.modules, "shapely", None)
        monkeypatch.setitem(sys.modules, "shapely.geometry", None)
        actual = _feature_centroid(
            {"geometry": {"type": "GeometryCollection", "geometries": members}}
        )
        assert actual == pytest.approx((expected.x, expected.y))


class TestCliSecurityAndEdgeCases:
    def test_validate_clean_preferences_and_third_party_plugin_settings(
        self, tmp_path: Path
    ) -> None:
        data = _sample_project()
        data["layers"] = [data["layers"][0]]
        data["preferences"] = {"theme": "dark"}
        data["plugins"] = {"settings": {"third-party-plugin": {"mode": "compact"}}}
        proj = tmp_path / "clean.geolibre.json"
        proj.write_text(json.dumps(data), encoding="utf-8")

        report = validate_project(proj, strict=True)
        assert report.passed is True, report.errors

    def test_run_redacts_credentials_and_confines_model_input(self, tmp_path: Path) -> None:
        data = _sample_project()
        data["preferences"] = {
            "environmentVariables": [{"name": "API_SECRET", "value": "topsecret", "secret": True}],
            "geocoding": {"apiKeys": {"mapbox": "pk.secret123"}},
        }
        proj = tmp_path / "creds.geolibre.json"
        proj.write_text(json.dumps(data), encoding="utf-8")
        out_proj = tmp_path / "out.geolibre.json"
        run_workflow(proj, output_path=out_proj)
        written = json.loads(out_proj.read_text(encoding="utf-8"))
        assert written["preferences"]["environmentVariables"] == []
        assert written["preferences"]["geocoding"]["apiKeys"] == {}

        # Model input path traversal and absolute paths are rejected
        for bad_input in ("/etc/passwd", "../outside.geojson"):
            model_path = tmp_path / "bad-model.json"
            model_path.write_text(json.dumps({"input": bad_input, "steps": []}), encoding="utf-8")
            with pytest.raises(ValueError):
                run_workflow(model_path)

    def test_run_multi_model_layer_selection_and_small_polygon_centroid(
        self, tmp_path: Path
    ) -> None:
        from geolibre.cli.run import _polygon_area_centroid

        # Tiny positive net area (< 1e-12) still preserves net centroid
        tiny_ring = [[0.0, 0.0], [1e-7, 0.0], [1e-7, 1e-7], [0.0, 1e-7], [0.0, 0.0]]
        res = _polygon_area_centroid([tiny_ring])
        assert res is not None and res[0] > 0.0
        assert abs(res[1] - 5e-8) < 1e-12 and abs(res[2] - 5e-8) < 1e-12

        # Multi-model project selects each model's own named layer
        proj_data = {
            "version": 1,
            "layers": [
                {
                    "id": "layer-a",
                    "name": "A",
                    "type": "geojson",
                    "geojson": {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [0, 0]},
                                "properties": {"tag": "a"},
                            }
                        ],
                    },
                },
                {
                    "id": "layer-b",
                    "name": "B",
                    "type": "geojson",
                    "geojson": {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [1, 1]},
                                "properties": {"tag": "b"},
                            },
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [2, 2]},
                                "properties": {"tag": "b"},
                            },
                        ],
                    },
                },
            ],
            "processingModels": [
                {
                    "id": "m1",
                    "steps": [
                        {"id": "s1", "toolId": "centroids", "parameters": {"layer": "layer-a"}}
                    ],
                },
                {
                    "id": "m2",
                    "steps": [
                        {"id": "s2", "toolId": "centroids", "parameters": {"layer": "layer-b"}}
                    ],
                },
            ],
        }
        proj = tmp_path / "multi.geolibre.json"
        proj.write_text(json.dumps(proj_data), encoding="utf-8")
        rep = run_workflow(proj)
        assert [s.input_count for s in rep.steps_executed] == [1, 2]
        assert rep.output_feature_count == 2

    def test_decode_png_rejects_oversized_decompressed_stream(self) -> None:
        ihdr = struct.pack(">IIBBBBB", 2, 2, 8, 6, 0, 0, 0)
        # Declare 2x2 RGBA (expected = 2 * (1 + 8) = 18 bytes), supply 1024 zero bytes
        oversized = zlib.compress(b"\x00" * 1024)

        def _chunk(tag: bytes, payload: bytes) -> bytes:
            return (
                struct.pack(">I", len(payload))
                + tag
                + payload
                + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
            )

        bad_png = (
            b"\x89PNG\r\n\x1a\n"
            + _chunk(b"IHDR", ihdr)
            + _chunk(b"IDAT", oversized)
            + _chunk(b"IEND", b"")
        )
        with pytest.raises(ValueError, match="exceeds declared image dimensions"):
            decode_png(bad_png)


class TestCliDagExecution:
    def test_linear_dag_with_param_substitution_and_project_output(self, tmp_path: Path) -> None:
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "dag-linear",
                "name": "Linear DAG",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "in-1", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {
                            "id": "filter-1",
                            "kind": "tool",
                            "x": 100,
                            "y": 0,
                            "toolId": "filter",
                            "parameters": {
                                "field": "score",
                                "operator": ">=",
                                "value": "$param:min_score",
                            },
                        },
                        {
                            "id": "cent-1",
                            "kind": "tool",
                            "x": 200,
                            "y": 0,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {
                            "id": "out-1",
                            "kind": "output",
                            "x": 300,
                            "y": 0,
                            "name": "Filtered Centroids",
                        },
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "in-1",
                            "fromPort": "out",
                            "to": "filter-1",
                            "toPort": "layer",
                        },
                        {
                            "id": "e2",
                            "from": "filter-1",
                            "fromPort": "out",
                            "to": "cent-1",
                            "toPort": "layer",
                        },
                        {
                            "id": "e3",
                            "from": "cent-1",
                            "fromPort": "out",
                            "to": "out-1",
                            "toPort": "in",
                        },
                    ],
                },
            }
        ]
        proj_path = tmp_path / "linear_dag.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")

        out_proj = tmp_path / "linear_out.geolibre.json"
        report = run_workflow(proj_path, output_path=out_proj, params={"min_score": 80})
        assert [s.step_id for s in report.steps_executed] == ["filter-1", "cent-1"]
        assert report.output_feature_count == 2

        written = json.loads(out_proj.read_text(encoding="utf-8"))
        out_layers = [lyr for lyr in written["layers"] if lyr.get("name") == "Filtered Centroids"]
        assert len(out_layers) == 1
        assert len(out_layers[0]["geojson"]["features"]) == 2
        assert all(f["geometry"]["type"] == "Point" for f in out_layers[0]["geojson"]["features"])

    def test_branching_and_diamond_dag(self, tmp_path: Path) -> None:
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "dag-diamond",
                "name": "Diamond DAG",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "src", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {
                            "id": "north-filter",
                            "kind": "tool",
                            "x": 100,
                            "y": -50,
                            "toolId": "filter",
                            "parameters": {"field": "region", "operator": "==", "value": "north"},
                        },
                        {
                            "id": "south-filter",
                            "kind": "tool",
                            "x": 100,
                            "y": 50,
                            "toolId": "filter",
                            "parameters": {"field": "region", "operator": "==", "value": "south"},
                        },
                        {
                            "id": "north-cent",
                            "kind": "tool",
                            "x": 200,
                            "y": -50,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {
                            "id": "south-cent",
                            "kind": "tool",
                            "x": 200,
                            "y": 50,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {
                            "id": "merge-dissolve",
                            "kind": "tool",
                            "x": 300,
                            "y": 0,
                            "toolId": "dissolve",
                            "parameters": {"field": "region"},
                        },
                        {"id": "out", "kind": "output", "x": 400, "y": 0, "name": "Merged Regions"},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "src",
                            "fromPort": "out",
                            "to": "north-filter",
                            "toPort": "layer",
                        },
                        {
                            "id": "e2",
                            "from": "src",
                            "fromPort": "out",
                            "to": "south-filter",
                            "toPort": "layer",
                        },
                        {
                            "id": "e3",
                            "from": "north-filter",
                            "fromPort": "out",
                            "to": "north-cent",
                            "toPort": "layer",
                        },
                        {
                            "id": "e4",
                            "from": "south-filter",
                            "fromPort": "out",
                            "to": "south-cent",
                            "toPort": "layer",
                        },
                        {
                            "id": "e5",
                            "from": "north-cent",
                            "fromPort": "out",
                            "to": "merge-dissolve",
                            "toPort": "layer",
                        },
                        {
                            "id": "e6",
                            "from": "south-cent",
                            "fromPort": "out",
                            "to": "merge-dissolve",
                            "toPort": "layer",
                        },
                        {
                            "id": "e7",
                            "from": "merge-dissolve",
                            "fromPort": "out",
                            "to": "out",
                            "toPort": "in",
                        },
                    ],
                },
            }
        ]
        proj_path = tmp_path / "diamond.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")
        out_geojson = tmp_path / "diamond_out.geojson"

        report = run_workflow(proj_path, output_path=out_geojson)
        assert report.output_feature_count == 2
        assert report.steps_executed[-1].step_id == "merge-dissolve"
        assert report.steps_executed[-1].input_count == 3
        fc = json.loads(out_geojson.read_text(encoding="utf-8"))
        regions = sorted(f["properties"]["region"] for f in fc["features"])
        assert regions == ["north", "south"]

    def test_standalone_dag_param_binding_and_unbound_param_error(self, tmp_path: Path) -> None:
        model = {
            "input": {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [0, 0]},
                        "properties": {"tag": "keep"},
                    },
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [1, 1]},
                        "properties": {"tag": "drop"},
                    },
                ],
            },
            "parameters": [{"id": "wanted_tag", "defaultValue": "keep"}],
            "graph": {
                "nodes": [
                    {"id": "n-in", "kind": "input", "x": 0, "y": 0},
                    {
                        "id": "n-flt",
                        "kind": "tool",
                        "x": 100,
                        "y": 0,
                        "toolId": "filter",
                        "parameters": {
                            "field": "tag",
                            "operator": "==",
                            "value": "$param:wanted_tag",
                        },
                    },
                    {"id": "n-out", "kind": "output", "x": 200, "y": 0, "name": "Result"},
                ],
                "edges": [
                    {
                        "id": "e1",
                        "from": "n-in",
                        "fromPort": "out",
                        "to": "n-flt",
                        "toPort": "layer",
                    },
                    {"id": "e2", "from": "n-flt", "fromPort": "out", "to": "n-out", "toPort": "in"},
                ],
            },
        }
        model_path = tmp_path / "standalone_dag.json"
        model_path.write_text(json.dumps(model), encoding="utf-8")

        rep = run_workflow(model_path)
        assert rep.output_feature_count == 1
        assert rep.applied_parameters["wanted_tag"] == "keep"

        rep_override = run_workflow(model_path, params={"wanted_tag": "missing"})
        assert rep_override.output_feature_count == 0

        # Unbound parameter reference raises clearly.
        model["parameters"] = []
        model_path.write_text(json.dumps(model), encoding="utf-8")
        with pytest.raises(ValueError, match="Unbound parameter reference"):
            run_workflow(model_path)

    def test_dag_cycle_detection_and_invalid_edge_errors(self, tmp_path: Path) -> None:
        cyclic = {
            "nodes": [
                {
                    "id": "a",
                    "kind": "tool",
                    "x": 0,
                    "y": 0,
                    "toolId": "centroids",
                    "parameters": {},
                },
                {
                    "id": "b",
                    "kind": "tool",
                    "x": 100,
                    "y": 0,
                    "toolId": "centroids",
                    "parameters": {},
                },
            ],
            "edges": [
                {"id": "e1", "from": "a", "fromPort": "out", "to": "b", "toPort": "layer"},
                {"id": "e2", "from": "b", "fromPort": "out", "to": "a", "toPort": "layer"},
            ],
        }
        cyclic_path = tmp_path / "cyclic.json"
        cyclic_path.write_text(json.dumps(cyclic), encoding="utf-8")
        with pytest.raises(ValueError, match="cycle"):
            run_workflow(cyclic_path)

        bad_edge = {
            "nodes": [
                {"id": "in-1", "kind": "input", "x": 0, "y": 0},
            ],
            "edges": [
                {"id": "e1", "from": "in-1", "fromPort": "out", "to": "ghost", "toPort": "layer"},
            ],
        }
        bad_edge_path = tmp_path / "bad_edge.json"
        bad_edge_path.write_text(json.dumps(bad_edge), encoding="utf-8")
        with pytest.raises(ValueError, match="unknown target node 'ghost'"):
            run_workflow(bad_edge_path)

    def test_mixed_linear_and_graph_models_run_in_declared_order_and_preserve_both_outputs(
        self, tmp_path: Path
    ) -> None:
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "linear-first",
                "name": "Linear First",
                "parameters": [{"id": "linear_min_score", "defaultValue": 80}],
                "steps": [
                    {
                        "id": "lin-filter",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "base-layer",
                            "field": "score",
                            "operator": ">=",
                            "value": "$param:linear_min_score",
                        },
                    }
                ],
            },
            {
                "id": "graph-second",
                "name": "Graph Second",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "g-in", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {
                            "id": "g-cent",
                            "kind": "tool",
                            "x": 100,
                            "y": 0,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {"id": "g-out", "kind": "output", "x": 200, "y": 0, "name": "Graph Points"},
                    ],
                    "edges": [
                        {
                            "id": "ge1",
                            "from": "g-in",
                            "fromPort": "out",
                            "to": "g-cent",
                            "toPort": "layer",
                        },
                        {
                            "id": "ge2",
                            "from": "g-cent",
                            "fromPort": "out",
                            "to": "g-out",
                            "toPort": "in",
                        },
                    ],
                },
            },
            {
                "id": "linear-third",
                "name": "Linear Chained After Graph",
                "steps": [
                    {
                        "id": "lin-after-graph",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "Graph Points",
                            "field": "name",
                            "operator": "==",
                            "value": "Downtown",
                        },
                    }
                ],
            },
        ]
        proj_path = tmp_path / "mixed.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")
        out_proj = tmp_path / "mixed_out.geolibre.json"

        report = run_workflow(proj_path, output_path=out_proj)
        assert [s.step_id for s in report.steps_executed] == [
            "lin-filter",
            "g-cent",
            "lin-after-graph",
        ]
        assert report.steps_executed[0].output_count == 2
        assert report.steps_executed[1].output_count == 3
        assert report.steps_executed[2].output_count == 1
        assert report.output_feature_count == 1

        written = json.loads(out_proj.read_text(encoding="utf-8"))
        layer_names = {lyr.get("name"): lyr for lyr in written["layers"]}
        assert "Graph Points" in layer_names
        assert "CLI Output" in layer_names
        assert len(layer_names["Graph Points"]["geojson"]["features"]) == 3
        cli_feats = layer_names["CLI Output"]["geojson"]["features"]
        assert len(cli_feats) == 1
        # Downtown was a Polygon in base-layer; a Point proves the graph output was consumed.
        assert cli_feats[0]["properties"]["name"] == "Downtown"
        assert cli_feats[0]["geometry"]["type"] == "Point"

    def test_linear_model_respects_model_level_parameter_defaults_and_overrides(
        self, tmp_path: Path
    ) -> None:
        proj_data = _sample_project()
        proj_data["appParameters"] = []
        proj_data["processingModels"] = [
            {
                "id": "linear-defaults",
                "name": "Linear With Defaults",
                "parameters": [{"id": "threshold", "defaultValue": 90}],
                "steps": [
                    {
                        "id": "s1",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "base-layer",
                            "field": "score",
                            "operator": ">=",
                            "value": "$param:threshold",
                        },
                    }
                ],
            }
        ]
        proj_path = tmp_path / "linear_defaults.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")

        default_report = run_workflow(proj_path)
        assert default_report.output_feature_count == 1

        override_report = run_workflow(proj_path, params={"threshold": 50})
        assert override_report.output_feature_count == 2

    def test_param_precedence_project_under_model_under_cli(self, tmp_path: Path) -> None:
        # Scores in _sample_project(): 40, 85, 95
        # project default = 95 (1 feat) < model default = 80 (2 feats) < CLI = 30 (3 feats)
        proj_data = _sample_project()
        proj_data["appParameters"] = [{"id": "min_score", "value": 95}]
        proj_data["processingModels"] = [
            {
                "id": "graph-precedence",
                "name": "Graph Precedence",
                "parameters": [{"id": "min_score", "defaultValue": 80}],
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "in", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {
                            "id": "flt",
                            "kind": "tool",
                            "x": 100,
                            "y": 0,
                            "toolId": "filter",
                            "parameters": {
                                "field": "score",
                                "operator": ">=",
                                "value": "$param:min_score",
                            },
                        },
                        {"id": "out", "kind": "output", "x": 200, "y": 0, "name": "Filtered"},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "in",
                            "fromPort": "out",
                            "to": "flt",
                            "toPort": "layer",
                        },
                        {"id": "e2", "from": "flt", "fromPort": "out", "to": "out", "toPort": "in"},
                    ],
                },
            }
        ]
        proj_path = tmp_path / "precedence.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")

        # Model default (80) beats project appParameters (95) -> 2 features
        model_report = run_workflow(proj_path)
        assert model_report.output_feature_count == 2
        assert model_report.applied_parameters["min_score"] == 80
        assert model_report.model_parameters["graph-precedence"]["min_score"] == 80

        # CLI override (30) beats both model default and project default -> 3 features
        cli_report = run_workflow(proj_path, params={"min_score": 30})
        assert cli_report.output_feature_count == 3
        assert cli_report.applied_parameters["min_score"] == 30
        assert cli_report.model_parameters["graph-precedence"]["min_score"] == 30

        # Multi-model project records distinct per-model overrides without collapsing them
        proj_data["processingModels"].append(
            {
                "id": "linear-override",
                "name": "Linear Override",
                "parameters": [{"id": "min_score", "defaultValue": 50}],
                "steps": [
                    {
                        "id": "s1",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "base-layer",
                            "field": "score",
                            "operator": ">=",
                            "value": "$param:min_score",
                        },
                    }
                ],
            }
        )
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")
        multi_report = run_workflow(proj_path)
        assert multi_report.applied_parameters["min_score"] == 95
        assert multi_report.model_parameters["graph-precedence"]["min_score"] == 80
        assert multi_report.model_parameters["linear-override"]["min_score"] == 50

    def test_unary_tool_rejects_multiple_distinct_to_ports(self, tmp_path: Path) -> None:
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "multi-port-reject",
                "name": "Multi-Port Rejection",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "in-a", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {"id": "in-b", "kind": "input", "x": 0, "y": 100, "layerId": "base-layer"},
                        {
                            "id": "unary-cent",
                            "kind": "tool",
                            "x": 150,
                            "y": 50,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {"id": "out", "kind": "output", "x": 300, "y": 50, "name": "Result"},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "in-a",
                            "fromPort": "out",
                            "to": "unary-cent",
                            "toPort": "target",
                        },
                        {
                            "id": "e2",
                            "from": "in-b",
                            "fromPort": "out",
                            "to": "unary-cent",
                            "toPort": "overlay",
                        },
                        {
                            "id": "e3",
                            "from": "unary-cent",
                            "fromPort": "out",
                            "to": "out",
                            "toPort": "in",
                        },
                    ],
                },
            }
        ]
        proj_path = tmp_path / "multi_port.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")

        with pytest.raises(ValueError, match="multiple distinct input ports"):
            run_workflow(proj_path)

    def test_empty_graph_falls_back_to_linear_steps(self, tmp_path: Path) -> None:
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "empty-graph-with-steps",
                "name": "Fallback Linear",
                "graph": {"nodes": [], "edges": []},
                "steps": [
                    {
                        "id": "s1",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "base-layer",
                            "field": "score",
                            "operator": ">=",
                            "value": 80,
                        },
                    }
                ],
            }
        ]
        proj_path = tmp_path / "empty_graph_fallback.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")

        rep = run_workflow(proj_path)
        assert [s.step_id for s in rep.steps_executed] == ["s1"]
        assert rep.output_feature_count == 2

        # Empty graph placeholder with no steps skips cleanly instead of raising.
        proj_data["processingModels"][0]["steps"] = []
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")
        empty_rep = run_workflow(proj_path)
        assert empty_rep.steps_executed == []

    def test_linear_then_graph_cli_output_matches_report_feature_count(
        self, tmp_path: Path
    ) -> None:
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "linear-1",
                "name": "Linear Filter",
                "steps": [
                    {
                        "id": "lin-s1",
                        "toolId": "filter",
                        "parameters": {
                            "layer": "base-layer",
                            "field": "score",
                            "operator": ">=",
                            "value": 90,
                        },
                    }
                ],
            },
            {
                "id": "graph-2",
                "name": "Graph Centroids",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "g-in", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {
                            "id": "g-cent",
                            "kind": "tool",
                            "x": 100,
                            "y": 0,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {"id": "g-out", "kind": "output", "x": 200, "y": 0, "name": "All Centers"},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "g-in",
                            "fromPort": "out",
                            "to": "g-cent",
                            "toPort": "layer",
                        },
                        {
                            "id": "e2",
                            "from": "g-cent",
                            "fromPort": "out",
                            "to": "g-out",
                            "toPort": "in",
                        },
                    ],
                },
            },
        ]
        proj_path = tmp_path / "lin_then_graph.geolibre.json"
        proj_path.write_text(json.dumps(proj_data), encoding="utf-8")
        out_proj = tmp_path / "lin_then_graph_out.geolibre.json"

        report = run_workflow(proj_path, output_path=out_proj)
        assert report.output_feature_count == 3

        written = json.loads(out_proj.read_text(encoding="utf-8"))
        layers_by_name = {lyr.get("name"): lyr for lyr in written["layers"]}
        assert "All Centers" in layers_by_name
        assert "CLI Output" in layers_by_name
        assert (
            len(layers_by_name["CLI Output"]["geojson"]["features"]) == report.output_feature_count
        )

    def test_dag_ports_input_bindings_buffer_options_and_standalone_fallback(
        self, tmp_path: Path
    ) -> None:
        from geolibre.authoring import feature_bbox

        # Nested GeometryCollection bounds recursion
        nested_gc = {
            "type": "Feature",
            "geometry": {
                "type": "GeometryCollection",
                "geometries": [
                    {
                        "type": "GeometryCollection",
                        "geometries": [{"type": "Point", "coordinates": [1.0, 2.0]}],
                    }
                ],
            },
            "properties": {},
        }
        assert feature_bbox(nested_gc) == (1.0, 2.0, 1.0, 2.0)

        # Explicit null fromPort/toPort fall back cleanly; unknown explicit fromPort is rejected
        proj_data = _sample_project()
        proj_data["processingModels"] = [
            {
                "id": "null-ports",
                "name": "Null Ports",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "src", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {
                            "id": "cent",
                            "kind": "tool",
                            "x": 100,
                            "y": 0,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {"id": "out", "kind": "output", "x": 200, "y": 0, "name": "Out"},
                    ],
                    "edges": [
                        {"id": "e1", "from": "src", "fromPort": None, "to": "cent", "toPort": None},
                        {"id": "e2", "from": "cent", "fromPort": None, "to": "out", "toPort": None},
                    ],
                },
            }
        ]
        null_ports_path = tmp_path / "null_ports.geolibre.json"
        null_ports_path.write_text(json.dumps(proj_data), encoding="utf-8")
        assert run_workflow(null_ports_path).output_feature_count == 3

        proj_data["processingModels"][0]["graph"]["edges"][0]["fromPort"] = "missing"
        null_ports_path.write_text(json.dumps(proj_data), encoding="utf-8")
        with pytest.raises(ValueError, match="unknown source port 'missing'"):
            run_workflow(null_ports_path)

        # Unknown explicit destination port on tool node is rejected
        proj_data["processingModels"][0]["graph"]["edges"][0]["fromPort"] = "out"
        proj_data["processingModels"][0]["graph"]["edges"][0]["toPort"] = "missing"
        null_ports_path.write_text(json.dumps(proj_data), encoding="utf-8")
        with pytest.raises(ValueError, match="unknown destination port 'missing'"):
            run_workflow(null_ports_path)

        # Unknown explicit destination port on output node is rejected
        proj_data["processingModels"][0]["graph"]["edges"][0]["toPort"] = "layer"
        proj_data["processingModels"][0]["graph"]["edges"][1]["toPort"] = "bogus"
        null_ports_path.write_text(json.dumps(proj_data), encoding="utf-8")
        with pytest.raises(ValueError, match="unknown destination port 'bogus'"):
            run_workflow(null_ports_path)

        # Direct CLI override beats unbound $param and parameter defaults do not clobber input id
        override_proj = _sample_project()
        override_proj["processingModels"] = [
            {
                "id": "override-test",
                "name": "Override Test",
                "parameters": [{"id": "src", "defaultValue": "not-a-file"}],
                "steps": [],
                "graph": {
                    "nodes": [
                        {
                            "id": "src",
                            "kind": "input",
                            "x": 0,
                            "y": 0,
                            "parameters": {"layer": "$param:unbound_ref"},
                        },
                        {
                            "id": "cent",
                            "kind": "tool",
                            "x": 100,
                            "y": 0,
                            "toolId": "centroids",
                            "parameters": {},
                        },
                        {"id": "out", "kind": "output", "x": 200, "y": 0, "name": "Out"},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "src",
                            "fromPort": "out",
                            "to": "cent",
                            "toPort": "layer",
                        },
                        {
                            "id": "e2",
                            "from": "cent",
                            "fromPort": "out",
                            "to": "out",
                            "toPort": "in",
                        },
                    ],
                },
            }
        ]
        override_path = tmp_path / "override.geolibre.json"
        override_path.write_text(json.dumps(override_proj), encoding="utf-8")
        # Dedicated inputs override resolves before evaluating unbound_ref even when
        # a parameter shares the same name as the input node id.
        assert run_workflow(override_path, inputs={"src": "base-layer"}).output_feature_count == 3
        # Passing --param for a name shared by both a parameter and an input node raises.
        with pytest.raises(ValueError, match="Ambiguous parameter override 'src'"):
            run_workflow(override_path, params={"src": "base-layer"})
        # Without any override, parameter default 'src' does NOT hijack input node 'src'
        with pytest.raises(ValueError, match="Unbound parameter reference"):
            run_workflow(override_path)

        # CLI --input flag overrides an input node cleanly
        assert main(["run", str(override_path), "--input", "src=base-layer"]) == 0

        # Unknown --input override key (typo or non-input node id) raises clearly
        with pytest.raises(ValueError, match="Unknown graph input override"):
            run_workflow(override_path, inputs={"src": "base-layer", "raw-dta": "base-layer"})
        with pytest.raises(ValueError, match="Unknown graph input override"):
            run_workflow(override_path, inputs={"src": "base-layer", "cent": "base-layer"})

        # Explicit graph missing 'nodes' (with no usable linear steps) fails validation
        bad_graph_model = tmp_path / "graph_missing_nodes.json"
        bad_graph_model.write_text(
            json.dumps(
                {
                    "id": "bad-graph",
                    "input": _sample_project()["layers"][0]["geojson"],
                    "graph": {"edges": [{"id": "e1", "from": "a", "to": "b"}]},
                    "steps": [],
                }
            ),
            encoding="utf-8",
        )
        with pytest.raises(ValueError, match="non-empty list"):
            run_workflow(bad_graph_model)

        # bounding-box returns a single collection-wide envelope across all features
        bbox_fc = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
                    },
                    "properties": {"id": 1},
                },
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [[[10, 10], [11, 10], [11, 11], [10, 11], [10, 10]]],
                    },
                    "properties": {"id": 2},
                },
            ],
        }
        bbox_model = tmp_path / "bbox_graph.json"
        bbox_out = tmp_path / "bbox_out.geojson"
        bbox_model.write_text(
            json.dumps(
                {
                    "id": "bbox-dag",
                    "input": bbox_fc,
                    "graph": {
                        "nodes": [
                            {"id": "in1", "kind": "input"},
                            {
                                "id": "bb",
                                "kind": "tool",
                                "toolId": "bounding-box",
                                "parameters": {},
                            },
                            {"id": "out", "kind": "output", "name": "Envelope"},
                        ],
                        "edges": [
                            {"id": "e1", "from": "in1", "to": "bb"},
                            {"id": "e2", "from": "bb", "to": "out"},
                        ],
                    },
                }
            ),
            encoding="utf-8",
        )
        bbox_rep = run_workflow(bbox_model, output_path=bbox_out)
        assert bbox_rep.output_feature_count == 1
        from geolibre.authoring import feature_bbox

        written_bbox = json.loads(bbox_out.read_text(encoding="utf-8"))
        assert len(written_bbox["features"]) == 1
        assert feature_bbox(written_bbox["features"][0]) == (0.0, 0.0, 11.0, 11.0)

        # Unbound project input node without layerId raises instead of inheriting first layer
        unbound_proj = _sample_project()
        unbound_proj["processingModels"] = [
            {
                "id": "missing-layer",
                "name": "Missing Layer",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "in-1", "kind": "input", "x": 0, "y": 0},
                        {"id": "out-1", "kind": "output", "x": 100, "y": 0, "name": "Out"},
                    ],
                    "edges": [
                        {
                            "id": "e1",
                            "from": "in-1",
                            "fromPort": "out",
                            "to": "out-1",
                            "toPort": "in",
                        }
                    ],
                },
            }
        ]
        unbound_path = tmp_path / "unbound.geolibre.json"
        unbound_path.write_text(json.dumps(unbound_proj), encoding="utf-8")
        with pytest.raises(ValueError, match="missing a 'layerId' binding"):
            run_workflow(unbound_path)

        # Standalone empty graph falls back to linear steps; linear merge step is rejected
        standalone_fallback = {
            "input": _sample_project()["layers"][0]["geojson"],
            "graph": {"nodes": [], "edges": []},
            "steps": [{"id": "s1", "toolId": "centroids", "parameters": {}}],
        }
        sf_path = tmp_path / "standalone_fallback.json"
        sf_path.write_text(json.dumps(standalone_fallback), encoding="utf-8")
        assert run_workflow(sf_path).output_feature_count == 3

        linear_merge = {
            "input": _sample_project()["layers"][0]["geojson"],
            "steps": [{"id": "s1", "toolId": "merge", "parameters": {}}],
        }
        lm_path = tmp_path / "linear_merge.json"
        lm_path.write_text(json.dumps(linear_merge), encoding="utf-8")
        with pytest.raises(ValueError, match="Unsupported headless CLI tool"):
            run_workflow(lm_path)

        # Buffer dissolve=True and side="inside"
        pytest.importorskip("shapely")
        from shapely.geometry import shape

        buf_model = {
            "input": {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [0.0, 0.0]},
                        "properties": {},
                    },
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [0.001, 0.0]},
                        "properties": {},
                    },
                ],
            },
            "steps": [
                {
                    "id": "b1",
                    "toolId": "buffer",
                    "parameters": {"distance": 1.0, "units": "kilometers", "dissolve": True},
                }
            ],
        }
        bm_path = tmp_path / "buf_dissolve.json"
        bm_path.write_text(json.dumps(buf_model), encoding="utf-8")
        assert run_workflow(bm_path).output_feature_count == 1

        orig_poly = _sample_project()["layers"][0]["geojson"]["features"][0]
        inside_model = {
            "input": {"type": "FeatureCollection", "features": [orig_poly]},
            "steps": [
                {
                    "id": "b_in",
                    "toolId": "buffer",
                    "parameters": {"distance": 500, "units": "meters", "side": "inside"},
                }
            ],
        }
        in_path = tmp_path / "buf_inside.json"
        in_out = tmp_path / "buf_inside_out.geojson"
        in_path.write_text(json.dumps(inside_model), encoding="utf-8")
        assert run_workflow(in_path, output_path=in_out).output_feature_count == 1
        shrunk = json.loads(in_out.read_text(encoding="utf-8"))["features"][0]
        assert shape(shrunk["geometry"]).area < shape(orig_poly["geometry"]).area

        # Duplicate graph output names are rejected as ambiguous downstream
        ambig_proj = _sample_project()
        ambig_proj["processingModels"] = [
            {
                "id": "g1",
                "name": "G1",
                "steps": [],
                "graph": {
                    "nodes": [
                        {"id": "in1", "kind": "input", "x": 0, "y": 0, "layerId": "base-layer"},
                        {"id": "o1", "kind": "output", "x": 100, "y": 0, "name": "Result"},
                        {"id": "o2", "kind": "output", "x": 100, "y": 50, "name": "Result"},
                    ],
                    "edges": [
                        {"id": "e1", "from": "in1", "fromPort": "out", "to": "o1", "toPort": "in"},
                        {"id": "e2", "from": "in1", "fromPort": "out", "to": "o2", "toPort": "in"},
                    ],
                },
            },
            {
                "id": "l2",
                "name": "L2",
                "steps": [{"id": "s1", "toolId": "centroids", "parameters": {"layer": "Result"}}],
            },
        ]
        ambig_path = tmp_path / "ambig.geolibre.json"
        ambig_path.write_text(json.dumps(ambig_proj), encoding="utf-8")
        with pytest.raises(ValueError, match="ambiguous layer name 'Result'"):
            run_workflow(ambig_path)


class TestCliExportHtml:
    def test_export_html_generates_standalone_page(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        proj = tmp_path / "demo.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")
        out_html = tmp_path / "out" / "demo.html"

        code = main(
            [
                "export-html",
                str(proj),
                "-o",
                str(out_html),
                "--title",
                "SF Demo",
                "--base-url",
                "https://maps.example.org/app/",
                "--width",
                "960px",
                "--height",
                "640px",
                "--layout",
                "embed",
                "--theme",
                "dark",
                "--no-toolbar",
                "--no-layer-panel",
                "--json",
            ]
        )
        assert code == 0
        payload = json.loads(capsys.readouterr().out)
        assert Path(payload["output_path"]) == out_html
        assert payload["title"] == "SF Demo"
        assert payload["bytes"] > 0

        html_text = out_html.read_text(encoding="utf-8")
        assert "<title>SF Demo</title>" in html_text
        assert "https://maps.example.org/app/" in html_text
        assert "theme=dark" in html_text
        assert "toolbar=hidden" in html_text
        assert "layerPanel=hidden" in html_text
        assert "width: 960px" in html_text
        assert "height: 640px" in html_text

    def test_export_html_default_output_and_errors(
        self, tmp_path: Path, capsys: pytest.CaptureFixture[str]
    ) -> None:
        proj = tmp_path / "site.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        code = main(["export-html", str(proj)])
        assert code == 0
        default_html = tmp_path / "site.html"
        assert default_html.is_file()
        assert "Exported HTML" in capsys.readouterr().out

        # Missing project returns exit code 2
        assert main(["export-html", str(tmp_path / "missing.geolibre.json")]) == 2
        assert "Error:" in capsys.readouterr().err

        # Invalid base URL returns exit code 2
        assert (
            main(
                [
                    "export-html",
                    str(proj),
                    "-o",
                    str(tmp_path / "bad.html"),
                    "--base-url",
                    "javascript:alert(1)",
                ]
            )
            == 2
        )
        assert "Error:" in capsys.readouterr().err

        # Overwriting the source project file with HTML is rejected
        original_text = proj.read_text(encoding="utf-8")
        assert main(["export-html", str(proj), "-o", str(proj)]) == 2
        assert "Refusing to overwrite source project" in capsys.readouterr().err
        assert proj.read_text(encoding="utf-8") == original_text

    def test_export_html_expands_tilde_output_path(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from geolibre.cli import export_project_html

        fake_home = tmp_path / "home"
        fake_home.mkdir()
        monkeypatch.setenv("HOME", str(fake_home))
        proj = tmp_path / "site.geolibre.json"
        proj.write_text(json.dumps(_sample_project()), encoding="utf-8")

        report = export_project_html(proj, Path("~/exported.html"))
        expected = fake_home / "exported.html"
        assert Path(report.output_path) == expected
        assert expected.is_file()
        assert not (Path.cwd() / "~").exists()

    def test_input_overrides_preserve_scalar_names_and_empty_graph_skips(
        self, tmp_path: Path
    ) -> None:
        from geolibre.authoring import flatten_positions
        from geolibre.cli import _parse_input_overrides

        # Numeric/boolean/null layer names stay raw strings; inline JSON objects decode.
        parsed = _parse_input_overrides(
            [
                "stations=2024",
                "flag=true",
                "empty=null",
                'inline={"type":"FeatureCollection","features":[]}',
            ]
        )
        assert parsed["stations"] == "2024"
        assert parsed["flag"] == "true"
        assert parsed["empty"] == "null"
        assert parsed["inline"] == {"type": "FeatureCollection", "features": []}

        # Malformed or huge coordinates are skipped instead of raising TypeError/OverflowError.
        positions: list[tuple[float, float]] = []
        flatten_positions([[1, "a"], [1, None], [True, 2], [10**400, 0], [3, 4]], positions)
        assert positions == [(3.0, 4.0)]

        # Empty graph placeholder with no steps skips cleanly.
        proj = _sample_project()
        proj["processingModels"] = [
            {"id": "empty-placeholder", "name": "Empty", "graph": {"nodes": []}, "steps": []}
        ]
        proj_path = tmp_path / "empty_placeholder.geolibre.json"
        proj_path.write_text(json.dumps(proj), encoding="utf-8")
        rep = run_workflow(proj_path)
        assert rep.steps_executed == []

        # bounding-box supports perFeature=True when per-feature envelopes are desired.
        per_feat_model = tmp_path / "bbox_per_feature.json"
        per_feat_model.write_text(
            json.dumps(
                {
                    "id": "bbox-per-feature",
                    "input": {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "id": "f1",
                                "geometry": {"type": "Point", "coordinates": [0, 0]},
                                "properties": {"name": "a"},
                            },
                            {
                                "type": "Feature",
                                "id": "f2",
                                "geometry": {"type": "Point", "coordinates": [2, 3]},
                                "properties": {"name": "b"},
                            },
                        ],
                    },
                    "steps": [
                        {
                            "id": "s1",
                            "toolId": "bounding_box",
                            "parameters": {"perFeature": True},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        per_feat_out = tmp_path / "bbox_per_feature_out.geojson"
        per_feat_rep = run_workflow(per_feat_model, output_path=per_feat_out)
        assert per_feat_rep.output_feature_count == 2
        out_fc = json.loads(per_feat_out.read_text(encoding="utf-8"))
        assert [f["id"] for f in out_fc["features"]] == ["f1", "f2"]
