"""Regression tests for UTF-8 BOM handling in JSON and GeoJSON readers."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from geolibre.authoring import parse_project_bytes
from geolibre.cli.diff import diff_projects
from geolibre.cli.render import render_project
from geolibre.cli.run import run_workflow
from geolibre.cli.validate import validate_project
from geolibre.project import fetch

FEATURE_COLLECTION = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [1, 2]},
            "properties": {"name": "example"},
        }
    ],
}


@pytest.fixture(params=["utf-8", "utf-8-sig"], ids=["plain", "bom"])
def utf8_encoding(request: pytest.FixtureRequest) -> str:
    """Exercise ordinary UTF-8 and UTF-8 prefixed with a BOM."""
    return str(request.param)


def test_fetch_accepts_utf8_geojson_bytes(utf8_encoding: str) -> None:
    raw = json.dumps(FEATURE_COLLECTION).encode(utf8_encoding)

    assert fetch.load_featurecollection(raw) == FEATURE_COLLECTION


def test_fetch_accepts_utf8_geojson_file(tmp_path: Path, utf8_encoding: str) -> None:
    path = tmp_path / "input.geojson"
    path.write_text(json.dumps(FEATURE_COLLECTION), encoding=utf8_encoding)

    assert fetch.load_featurecollection(str(path)) == FEATURE_COLLECTION


def test_fetch_accepts_utf8_geojson_response(
    monkeypatch: pytest.MonkeyPatch, utf8_encoding: str
) -> None:
    raw = json.dumps(FEATURE_COLLECTION).encode(utf8_encoding)

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self, _limit: int) -> bytes:
            return raw

    class Opener:
        def open(self, _url: str, timeout: int):
            assert timeout == 30
            return Response()

    monkeypatch.setattr(fetch, "_assert_public_url", lambda _url: None)
    monkeypatch.setattr(fetch, "_GEOJSON_OPENER", Opener())

    assert fetch.load_featurecollection("https://example.com/input.geojson") == FEATURE_COLLECTION


def test_run_accepts_utf8_target_json(tmp_path: Path, utf8_encoding: str) -> None:
    target = tmp_path / "model.json"
    target.write_text(
        json.dumps({"input": FEATURE_COLLECTION, "steps": []}),
        encoding=utf8_encoding,
    )

    assert run_workflow(target).output_feature_count == 1


def test_run_accepts_utf8_geojson_input(tmp_path: Path, utf8_encoding: str) -> None:
    geojson_input = tmp_path / "input.geojson"
    geojson_input.write_text(json.dumps(FEATURE_COLLECTION), encoding=utf8_encoding)
    target = tmp_path / "model.json"
    target.write_text(
        json.dumps({"input": geojson_input.name, "steps": []}),
        encoding="utf-8",
    )

    assert run_workflow(target).output_feature_count == 1


def test_fetch_accepts_bom_prefixed_geojson_text() -> None:
    text = "\ufeff" + json.dumps(FEATURE_COLLECTION)

    assert fetch.load_featurecollection(text) == FEATURE_COLLECTION


PROJECT = {"version": 1, "name": "BOM project", "layers": []}


def test_project_readers_accept_utf8_project(tmp_path: Path, utf8_encoding: str) -> None:
    path = tmp_path / "project.geolibre.json"
    path.write_text(json.dumps(PROJECT), encoding=utf8_encoding)

    assert parse_project_bytes(path.read_bytes())["name"] == "BOM project"
    report = validate_project(path)
    assert not any(issue.code == "invalid_json" for issue in report.errors)
    assert not diff_projects(path, path).has_structural_changes


def test_render_accepts_bom_prefixed_project(tmp_path: Path) -> None:
    project_path = tmp_path / "project.geolibre.json"
    project_path.write_text(json.dumps(PROJECT), encoding="utf-8-sig")
    output_path = tmp_path / "project.svg"

    report = render_project(project_path, output_path, width=32, height=32)

    assert report.format == "svg"
    assert output_path.read_text(encoding="utf-8").startswith("<svg")
