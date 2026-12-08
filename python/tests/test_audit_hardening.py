"""Regression tests for Python project credential redaction, URL checks, and CLI layer schema."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError

import pytest

from geolibre.cli.run import run_workflow
from geolibre.project.credentials import redact_credentials
from geolibre.project.fetch import load_featurecollection
from geolibre.project.services import arcgis_layer


def test_redact_credentials_sweeps_streaming_layer_urls() -> None:
    project = {
        "version": 1,
        "layers": [
            {
                "id": "stream-1",
                "name": "Live Telemetry",
                "type": "geojson",
                "visible": True,
                "opacity": 1.0,
                "streaming": {
                    "protocol": "websocket",
                    "url": "wss://user:topsecret@broker.example.com/feed?token=secret123",
                },
            }
        ],
    }
    redacted = redact_credentials(project)
    url = redacted["layers"][0]["streaming"]["url"]
    assert "topsecret" not in url
    assert "secret123" not in url


def test_load_featurecollection_redacts_url_in_transport_error() -> None:
    secret_url = "https://user:supersecret@example.com/data.geojson?api_key=mykey123"
    with (
        patch("geolibre.project.fetch._assert_public_url"),
        patch("geolibre.project.fetch._GEOJSON_OPENER.open", side_effect=URLError("boom")),
        pytest.raises(ValueError) as exc,
    ):
        load_featurecollection(secret_url)
    msg = str(exc.value)
    assert "supersecret" not in msg
    assert "mykey123" not in msg


def test_arcgis_layer_rejects_percent_encoded_token_query() -> None:
    with pytest.raises(ValueError, match="token"):
        arcgis_layer(
            "Demo",
            "https://services.example.com/arcgis/rest/services/Demo/MapServer?token%3Dabc123",
            service="map",
        )


def test_cli_run_output_layer_matches_geolibre_layer_schema(tmp_path: Path) -> None:
    project_path = tmp_path / "model.geolibre.json"
    out_path = tmp_path / "out.geolibre.json"
    project = {
        "version": 1,
        "layers": [
            {
                "id": "pts",
                "name": "Points",
                "type": "geojson",
                "visible": True,
                "opacity": 1.0,
                "source": {"kind": "geojson"},
                "style": {},
                "metadata": {},
                "geojson": {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "properties": {"id": 1},
                            "geometry": {"type": "Point", "coordinates": [0.0, 0.0]},
                        }
                    ],
                },
            }
        ],
        "models": [
            {
                "id": "m1",
                "name": "Buffer Points",
                "steps": [
                    {
                        "id": "s1",
                        "toolId": "buffer",
                        "parameters": {"layer": "pts", "distance": 1, "units": "kilometers"},
                    }
                ],
            }
        ],
    }
    project_path.write_text(json.dumps(project), encoding="utf-8")
    run_workflow(project_path, output_path=out_path)
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    out_layer = next(layer for layer in saved["layers"] if layer["id"] == "cli-run-output")
    assert "source" in out_layer
    assert "style" in out_layer
    assert "metadata" in out_layer
