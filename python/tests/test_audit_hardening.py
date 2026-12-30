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


def test_credentials_redaction_covers_feature_wrapper_params_and_processing_models() -> None:
    from geolibre.project.credentials import _redact_config, _redact_url, redact_credentials

    # A dict claiming GeoJSON type must not skip nested secret keys, and a
    # non-numeric coordinates list carrying URLs must still be redacted.
    wrapped = {"type": "Feature", "apiKey": "sk-secret-123", "coordinates": [1.0, 2.0]}
    redacted = _redact_config(wrapped)
    assert "apiKey" not in redacted
    assert redacted["coordinates"] == [1.0, 2.0]
    url_coords = _redact_config({"coordinates": ["https://u:pw@host/?token=secret"]})
    assert "pw" not in url_coords["coordinates"][0]
    assert "secret" not in url_coords["coordinates"][0]

    # AWS / Google / normalized x_amz query params must be stripped.
    url = "https://s3.amazonaws.com/b/k?AWSAccessKeyId=AKIA123&x_amz_signature=deadbeef&access_key=foo&ok=1"
    cleaned = _redact_url(url)
    assert "AKIA123" not in cleaned
    assert "deadbeef" not in cleaned
    assert "access_key" not in cleaned
    assert "ok=1" in cleaned

    # processingModels must be redacted alongside models.
    project = {
        "version": 1,
        "layers": [],
        "processingModels": [
            {"id": "pm1", "steps": [{"toolId": "x", "parameters": {"apiKey": "sk-live-9"}}]}
        ],
    }
    safe = redact_credentials(project)
    assert "apiKey" not in safe["processingModels"][0]["steps"][0]["parameters"]


def test_validate_project_scans_models_and_app_parameters(tmp_path: Path) -> None:
    from geolibre.cli.validate import validate_project

    p = tmp_path / "creds.geolibre.json"
    p.write_text(
        json.dumps(
            {
                "version": 1,
                "layers": [],
                "models": [
                    {"id": "m1", "steps": [{"toolId": "x", "parameters": {"apiKey": "sk-live-1"}}]}
                ],
                "appParameters": [
                    {
                        "id": "p1",
                        "type": "select",
                        "options": [{"value": "https://user:pass@api.example.com?token=abc"}],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    report = validate_project(p)
    messages = " ".join(i.message for i in (*report.errors, *report.warnings))
    assert "models" in messages
    assert "appParameters" in messages


def test_render_project_html_rejects_script_breakout_in_app_url() -> None:
    from geolibre._html_export import render_project_html

    with pytest.raises(ValueError):
        render_project_html({"version": 1, "layers": []}, app_url="https://a<!--b<script>c/")


def test_workspace_resolve_output_rejects_existing_directory(tmp_path: Path) -> None:
    from geolibre.mcp.workspace import Workspace, WorkspaceError

    ws = Workspace([tmp_path])
    dir_target = tmp_path / "out.html"
    dir_target.mkdir()
    with pytest.raises(WorkspaceError, match="directory"):
        ws.resolve_output("out.html", suffixes=(".html",), overwrite=True)


def test_cli_render_handles_expression_styles_and_non_finite_coords(tmp_path: Path) -> None:
    from geolibre.cli.render import render_project

    proj = tmp_path / "expr.geolibre.json"
    proj.write_text(
        json.dumps(
            {
                "version": 1,
                "layers": [
                    {
                        "id": "l1",
                        "name": "Points",
                        "type": "geojson",
                        "visible": True,
                        "style": {
                            "fillColor": ["step", ["get", "pop"], "#2563eb", 100, "#dc2626"],
                            "strokeColor": ["literal", "#0f172a"],
                            "circleRadius": ["interpolate", ["linear"], ["zoom"], 4, 3, 12, 10],
                            "strokeWidth": ["interpolate", ["linear"], ["zoom"], 4, 1, 12, 3],
                        },
                        "geojson": {
                            "type": "FeatureCollection",
                            "features": [
                                {
                                    "type": "Feature",
                                    "properties": {"pop": 200},
                                    "geometry": {"type": "Point", "coordinates": [-83.9, 35.9]},
                                },
                                {
                                    "type": "Feature",
                                    "properties": {"pop": 10},
                                    "geometry": {
                                        "type": "Point",
                                        "coordinates": [float("nan"), 35.9],
                                    },
                                },
                            ],
                        },
                    }
                ],
            },
            allow_nan=True,
        ),
        encoding="utf-8",
    )
    png_out = tmp_path / "out.png"
    svg_out = tmp_path / "out.svg"
    render_project(proj, png_out, width=128, height=128)
    render_project(proj, svg_out, width=128, height=128)
    assert png_out.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
    svg_text = svg_out.read_text(encoding="utf-8")
    assert "['step'" not in svg_text


def test_map_save_project_rejects_nan_and_layer_sync_and_clear(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import geolibre.geolibre as gmod
    from geolibre import Map

    monkeypatch.setattr(gmod, "serve_app", lambda _dir: "http://127.0.0.1:0")
    m = Map()
    m.add_geojson(
        {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {},
                    "geometry": {"type": "Point", "coordinates": [0.0, 0.0]},
                }
            ],
        },
        name="pts",
    )
    lid = m.layers[0].id
    # Populate styles reference so we verify both set_style sync and clear_layers cleanup.
    m._update_project(lambda p: p.update({"styles": {lid: {"fillColor": "#111111"}}}))
    m.get_layer(lid).set_style(fillColor="#ff0000")
    assert m.to_project()["styles"][lid]["fillColor"] == "#ff0000"

    m.clear_layers()
    proj = m.to_project()
    assert proj["layers"] == []
    assert lid not in (proj.get("styles") or {})

    # Non-finite values must be refused by save_project rather than writing NaN JSON.
    m._update_project(lambda p: p["mapView"].update({"zoom": float("nan")}))
    with pytest.raises(ValueError):
        m.save_project(str(tmp_path / "nan.geolibre.json"))


def test_polyline_convert_run_diff_live_and_color_ramp_edge_cases(tmp_path: Path) -> None:
    from geolibre.cli.convert import convert_dataset
    from geolibre.cli.diff import decode_png
    from geolibre.cli.run import run_workflow
    from geolibre.color_ramp import graduated_stops
    from geolibre.mcp.live import _with_relay_path
    from geolibre.polyline import decode_polyline

    # Polyline unbounded shift returns [] instead of OverflowError.
    assert decode_polyline("~" * 250 + "?" + "~" * 5 + "?") == []

    # Whitespace-only WKT row is treated as empty geometry, while non-finite POINT fails.
    csv_ws = tmp_path / "ws.csv"
    csv_ws.write_text("name,wkt\na,   \nb,POINT (1 2)\n", encoding="utf-8")
    out_gj = tmp_path / "ws.geojson"
    convert_dataset(csv_ws, out_gj)
    fc = json.loads(out_gj.read_text(encoding="utf-8"))
    assert len(fc["features"]) == 2
    assert fc["features"][0]["geometry"] is None

    csv_inf = tmp_path / "inf.csv"
    csv_inf.write_text("name,wkt\nbad,POINT (1e999 2)\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Unsupported or invalid WKT geometry"):
        convert_dataset(csv_inf, tmp_path / "inf.geojson")

    # Dissolve with list-typed property values must not raise TypeError.
    dissolve_proj = tmp_path / "dissolve.geolibre.json"
    dissolve_proj.write_text(
        json.dumps(
            {
                "version": 1,
                "layers": [
                    {
                        "id": "pts",
                        "name": "pts",
                        "type": "geojson",
                        "geojson": {
                            "type": "FeatureCollection",
                            "features": [
                                {
                                    "type": "Feature",
                                    "properties": {"tags": ["a", "b"]},
                                    "geometry": {"type": "Point", "coordinates": [0.0, 0.0]},
                                }
                            ],
                        },
                    }
                ],
                "models": [
                    {
                        "id": "m1",
                        "steps": [
                            {
                                "id": "s1",
                                "toolId": "dissolve",
                                "parameters": {"layer": "pts", "field": "tags"},
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    run_workflow(dissolve_proj, output_path=tmp_path / "dissolved.geolibre.json")

    # Truncated PNG raises ValueError instead of struct.error.
    with pytest.raises(ValueError):
        decode_png(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x02IHDR\x00\x00\x00\x00\x00\x00")

    # _with_relay_path preserves bare /relay while appending /geolibre/relay to nested paths.
    assert _with_relay_path("http://127.0.0.1:8765/relay") == "http://127.0.0.1:8765/relay"
    assert (
        _with_relay_path("http://127.0.0.1:8765/x/relay")
        == "http://127.0.0.1:8765/x/relay/geolibre/relay"
    )

    # graduated_stops ignores booleans and huge integers without crashing.
    stops_bool = graduated_stops([True, False], class_count=3)
    assert [s["value"] for s in stops_bool] == [0, 1, 2]
    stops_big = graduated_stops([10**400, 1, 5], class_count=2)
    assert len(stops_big) == 2


def test_mcp_set_plugin_state_redacts_secrets(tmp_path: Path) -> None:
    import asyncio

    pytest.importorskip("mcp")
    from geolibre.mcp.server import build_server
    from geolibre.mcp.workspace import Workspace

    proj_path = tmp_path / "plug.geolibre.json"
    proj_path.write_text(
        json.dumps(
            {
                "version": 1,
                "mapView": {"center": [0, 0], "zoom": 2},
                "layers": [],
                "plugins": {
                    "settings": {
                        "ext.secret": {
                            "state": {
                                "apiKey": "sk-secret-999",
                                "endpoint": "https://user:pass@api.example.com?token=xyz",
                            }
                        }
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    server = build_server(Workspace([tmp_path]))

    async def _run():
        return await server.call_tool(
            "set_plugin_state",
            {
                "path": "plug.geolibre.json",
                "plugin_id": "ext.secret",
                "position": "top-left",
                "allow_unknown": True,
            },
        )

    plugin_res = asyncio.run(_run())
    plugin_text = json.dumps(plugin_res, default=str)
    assert "sk-secret-999" not in plugin_text
    assert "user:pass" not in plugin_text
    assert "token=xyz" not in plugin_text


def test_round2_review_regressions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import geolibre
    import geolibre.geolibre as gmod
    from geolibre.cli.render import _collect_feature_coords
    from geolibre.cli.validate import validate_project
    from geolibre.project.credentials import redact_credentials
    from geolibre.spaceborne_lidar import _is_finite_numeric_value

    monkeypatch.setattr(gmod, "serve_app", lambda _dir: "http://127.0.0.1:0")

    # 1. Layer.set_style skips non-dict entries in project["layers"].
    m = geolibre.Map()
    m.add_geojson(
        {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {},
                    "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
                }
            ],
        },
        name="valid-layer",
    )
    lid = m.layers[0].id
    m._update_project(lambda p: p["layers"].insert(0, None))
    m.get_layer(lid).set_style(fillColor="#00ff00")
    assert m.get_layer(lid).style["fillColor"] == "#00ff00"

    # 2. _collect_feature_coords excludes boolean coordinates like [False, False].
    pts: list[tuple[float, float]] = []
    _collect_feature_coords({"type": "Point", "coordinates": [False, False]}, pts)
    _collect_feature_coords({"type": "Point", "coordinates": [100, 40]}, pts)
    assert pts == [(100.0, 40.0)]

    # 3. validate_project allows deeply nested iterator model graphs without false credential alert.
    body: dict[str, object] = {"nodes": [{"id": "leaf", "kind": "tool", "parameters": {"x": 1}}]}
    for i in range(5):
        body = {"nodes": [{"id": f"iter_{i}", "kind": "iterator", "parameters": {}, "body": body}]}
    deep_proj = tmp_path / "deep-model.geolibre.json"
    deep_proj.write_text(
        json.dumps(
            {
                "version": 1,
                "mapView": {"center": [0, 0], "zoom": 2},
                "layers": [],
                "models": [{"id": "m-deep", "name": "Deep", "graph": body}],
            }
        ),
        encoding="utf-8",
    )
    report = validate_project(deep_proj)
    assert not any("Credential" in issue.message for issue in (*report.errors, *report.warnings))

    # 4. Layer metadata.embeddedGeoJSON keeps feature properties (e.g. "signature")
    # while plugins.settings still redacts credentials inside GeoJSON-shaped objects.
    proj_geo = {
        "version": 1,
        "layers": [
            {
                "id": "v1",
                "name": "Vector",
                "type": "geojson",
                "metadata": {
                    "apiKey": "layer-meta-secret",
                    "embeddedGeoJSON": {
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [0, 0]},
                                "properties": {"signature": "S-123"},
                            }
                        ],
                    },
                },
            }
        ],
        "plugins": {
            "settings": {
                "map-legend": {
                    "type": "FeatureCollection",
                    "apiKey": "plugin-secret",
                    "features": [{"type": "Feature", "properties": {"token": "plugin-tok"}}],
                }
            }
        },
    }
    safe = redact_credentials(proj_geo)
    assert "apiKey" not in safe["layers"][0]["metadata"]
    assert (
        safe["layers"][0]["metadata"]["embeddedGeoJSON"]["features"][0]["properties"]["signature"]
        == "S-123"
    )
    assert "plugin-secret" not in json.dumps(safe["plugins"])
    assert "plugin-tok" not in json.dumps(safe["plugins"])

    # 5. Spaceborne LiDAR numeric check accepts numeric strings and rejects bools/overflows.
    assert _is_finite_numeric_value("100") is True
    assert _is_finite_numeric_value("200.5") is True
    assert _is_finite_numeric_value(42) is True
    assert _is_finite_numeric_value(10**400) is False
    assert _is_finite_numeric_value(True) is False
    assert _is_finite_numeric_value("nan") is False
    assert _is_finite_numeric_value("abc") is False

    # 6. Layer.source / redact_layer_field preserves GeoJSON source.data properties verbatim.
    from geolibre.project.credentials import redact_layer_field

    source_with_geojson = {
        "apiKey": "source-secret",
        "data": {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [0, 0]},
                    "properties": {"signature": "S-999", "question": "Where is it?"},
                }
            ],
        },
    }
    safe_source = redact_layer_field(source_with_geojson)
    assert "apiKey" not in safe_source
    assert safe_source["data"]["features"][0]["properties"] == {
        "signature": "S-999",
        "question": "Where is it?",
    }

    # 7. _collect_feature_coords walks past None in LineString; _numeric_style handles overflow;
    #    validate_project tolerates malformed non-list steps/nodes in models without crashing.
    from geolibre.cli.render import _numeric_style

    line_pts: list[tuple[float, float]] = []
    _collect_feature_coords(
        {"type": "LineString", "coordinates": [None, [100, 40], [101, 41]]}, line_pts
    )
    assert line_pts == [(100.0, 40.0), (101.0, 41.0)]
    assert _numeric_style({"circleRadius": 10**400}, "circleRadius", 4.0) == 4.0

    bad_model_proj = tmp_path / "bad-model-shape.geolibre.json"
    bad_model_proj.write_text(
        json.dumps(
            {
                "version": 1,
                "mapView": {"center": [0, 0], "zoom": 2},
                "layers": [],
                "models": [{"id": "m", "steps": 1, "graph": {"nodes": 1}}],
            }
        ),
        encoding="utf-8",
    )
    bad_report = validate_project(bad_model_proj)
    assert bad_report is not None


def test_python_credential_redaction_parity_and_inline_urls(tmp_path: Path) -> None:
    from geolibre.cli.validate import validate_project
    from geolibre.project.credentials import _redact_url, redact_credentials

    # Inline URLs inside SQL or error text must have userinfo and sensitive query params scrubbed,
    # while plain text with trailing '?' must remain untouched.
    sql = (
        "SELECT * FROM read_parquet("
        "'https://alice:pw123@data.example.com/a.parquet?token=tok1&v=1') "
        "JOIN read_parquet('https://data.example.com/b.parquet?api_key=key2&ok=2')"
    )
    redacted_sql = _redact_url(sql)
    assert "pw123" not in redacted_sql
    assert "tok1" not in redacted_sql
    assert "key2" not in redacted_sql
    assert "v=1" in redacted_sql
    assert "ok=2" in redacted_sql
    assert _redact_url("Position locked?") == "Position locked?"
    assert (
        _redact_url("Failed (https://u:p@host.example/x?sig=s1)")
        == "Failed (https://host.example/x)"
    )
    # Apostrophes in unquoted error text must not truncate URL credential redaction.
    apostrophe_err = "Failed https://host.example/O'Reilly?token=example-secret"
    assert _redact_url(apostrophe_err) == "Failed https://host.example/O'Reilly"
    # Long dotted prefix before an embedded URL must run in linear time.
    dotted = ("a." * 8000) + " See https://host.example/x?token=secret"
    redacted_dotted = _redact_url(dotted)
    assert "secret" not in redacted_dotted
    assert redacted_dotted.endswith("See https://host.example/x")

    project = {
        "version": 1,
        "preferences": {
            "environmentVariables": [],
            "geocoding": {
                "apiKeys": {},
                "locators": [
                    {
                        "id": "loc1",
                        "url": "https://user:locpass@geo.example.com/find?apiKey=loc-secret",
                        "headers": {"Authorization": "Bearer loc-header"},
                    }
                ],
            },
        },
        "layers": [
            {
                "id": "sql-layer",
                "name": "SQL Layer",
                "type": "geojson",
                "derivation": {
                    "kind": "sql-query",
                    "engine": "duckdb",
                    "sql": "SELECT * FROM read_parquet('https://u:derpass@s3.example.com/d.parquet?token=der-tok')",
                },
            }
        ],
        "storymap": {
            "title": "Is this safe?",
            "chapters": [
                {
                    "id": "ch1",
                    "image": "https://u:storypass@cdn.example.com/img.png?access_token=story-tok",
                }
            ],
        },
        "processingHistory": [
            {
                "id": "run1",
                "toolId": "fetch",
                "parameters": {
                    "apiKey": "hist-secret",
                    "url": "https://host.example/a?token=hist-tok",
                },
            }
        ],
        "obia": {
            "endpoint": "https://u:obiapass@ml.example.com/infer?key=obia-key",
            "secret": "obia-secret",
        },
    }

    safe = redact_credentials(project)
    dumped = json.dumps(safe)
    for secret in (
        "locpass",
        "loc-secret",
        "loc-header",
        "derpass",
        "der-tok",
        "storypass",
        "story-tok",
        "hist-secret",
        "hist-tok",
        "obiapass",
        "obia-key",
        "obia-secret",
    ):
        assert secret not in dumped, f"secret leaked: {secret}"
    assert safe["storymap"]["title"] == "Is this safe?"

    proj_path = tmp_path / "parity-creds.geolibre.json"
    proj_path.write_text(json.dumps(project), encoding="utf-8")
    report = validate_project(proj_path)
    joined = "\n".join(issue.message for issue in report.errors)
    assert "preferences.geocoding.locators" in joined
    assert "derivation" in joined
    assert "storymap" in joined
    assert "processingHistory" in joined
    assert "obia" in joined


def test_validate_project_derivation_dag_and_max_project_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import geolibre.cli.validate as validate_mod
    from geolibre.cli.validate import validate_project

    # 1. Real layer.derivation (vector-tool, sql-query, model-graph) catches cycles & dangling refs.
    dag_proj = tmp_path / "deriv-dag.geolibre.json"
    dag_proj.write_text(
        json.dumps(
            {
                "version": 1,
                "layers": [
                    {
                        "id": "a",
                        "name": "A",
                        "type": "geojson",
                        "derivation": {
                            "kind": "vector-tool",
                            "toolId": "buffer",
                            "parameters": {"layer": "b"},
                        },
                    },
                    {
                        "id": "b",
                        "name": "B",
                        "type": "geojson",
                        "derivation": {
                            "kind": "sql-query",
                            "engine": "duckdb",
                            "sql": "SELECT * FROM a",
                            "upstreamLayerIds": ["a"],
                        },
                    },
                    {
                        "id": "c",
                        "name": "C",
                        "type": "geojson",
                        "derivation": {
                            "kind": "model-graph",
                            "modelId": "m1",
                            "outputNodeId": "out1",
                        },
                    },
                ],
                "models": [
                    {
                        "id": "m1",
                        "name": "M1",
                        "graph": {
                            "nodes": [
                                {"id": "in1", "kind": "input", "layerId": "missing-layer"},
                                {"id": "out1", "kind": "output"},
                            ],
                            "edges": [],
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    report = validate_project(dag_proj)
    codes = {issue.code for issue in report.errors}
    assert "dag_cycle" in codes
    assert "missing_dag_dependency" in codes

    # 2. MAX_PROJECT_BYTES enforced before reading full file.
    oversized = tmp_path / "big.geolibre.json"
    oversized.write_text('{"version": 1, "layers": []}' + (" " * 200), encoding="utf-8")
    monkeypatch.setattr(validate_mod, "MAX_PROJECT_BYTES", 64)
    big_report = validate_project(oversized)
    assert big_report.passed is False
    assert any(issue.code == "file_too_large" for issue in big_report.errors)

    # 3. Long acyclic derivation chains (>1000 layers) must not raise RecursionError.
    monkeypatch.undo()
    chain_layers = []
    for i in range(1200):
        layer: dict[str, object] = {"id": f"l{i}", "name": f"L{i}", "type": "geojson"}
        if i + 1 < 1200:
            layer["derivation"] = {
                "kind": "sql-query",
                "engine": "duckdb",
                "sql": f"SELECT * FROM l{i + 1}",
                "upstreamLayerIds": [f"l{i + 1}"],
            }
        chain_layers.append(layer)
    chain_proj = tmp_path / "long-chain.geolibre.json"
    chain_proj.write_text(json.dumps({"version": 1, "layers": chain_layers}), encoding="utf-8")
    chain_report = validate_project(chain_proj)
    assert chain_report.passed is True


def test_diff_and_mcp_enforce_png_suffix_and_size_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    import geolibre.cli.diff as diff_mod
    from geolibre.cli.diff import compare_png_images
    from geolibre.cli.render import encode_png

    valid_png = encode_png(2, 2, bytes([255, 0, 0, 255] * 4))
    not_png = tmp_path / "secret.txt"
    not_png.write_bytes(valid_png)
    good_png = tmp_path / "good.png"
    good_png.write_bytes(valid_png)

    with pytest.raises(ValueError, match=r"\.png"):
        compare_png_images(not_png, good_png)
    with pytest.raises(ValueError, match=r"\.png"):
        compare_png_images(good_png, not_png)

    monkeypatch.setattr(diff_mod, "MAX_PNG_BYTES", 16)
    with pytest.raises(ValueError, match="limit"):
        compare_png_images(good_png, good_png)

    # Also verify MCP diff_projects enforces .png suffix and size cap.
    pytest.importorskip("mcp")
    from geolibre.mcp.server import build_server
    from geolibre.mcp.workspace import Workspace

    p1 = tmp_path / "p1.geolibre.json"
    p2 = tmp_path / "p2.geolibre.json"
    p1.write_text(
        json.dumps({"version": 1, "mapView": {"center": [0, 0], "zoom": 2}, "layers": []}),
        encoding="utf-8",
    )
    p2.write_text(
        json.dumps({"version": 1, "mapView": {"center": [0, 0], "zoom": 2}, "layers": []}),
        encoding="utf-8",
    )
    server = build_server(Workspace([tmp_path]))

    with pytest.raises(Exception, match=r"\.png"):
        asyncio.run(
            server.call_tool(
                "diff_projects",
                {
                    "before_path": "p1.geolibre.json",
                    "after_path": "p2.geolibre.json",
                    "image_before": "secret.txt",
                    "image_after": "good.png",
                },
            )
        )
    with pytest.raises(Exception, match="limit"):
        asyncio.run(
            server.call_tool(
                "diff_projects",
                {
                    "before_path": "p1.geolibre.json",
                    "after_path": "p2.geolibre.json",
                    "image_before": "good.png",
                    "image_after": "good.png",
                },
            )
        )


def test_native_geolibre_suffix_in_workspace_and_cli_run(tmp_path: Path) -> None:
    from geolibre.mcp.workspace import PROJECT_SUFFIXES, Workspace

    ws = Workspace([tmp_path])
    resolved = ws.resolve_output("map.geolibre", suffixes=PROJECT_SUFFIXES)
    assert resolved == (tmp_path / "map.geolibre").resolve()

    proj_in = tmp_path / "in.geolibre"
    proj_out = tmp_path / "out.geolibre"
    proj_in.write_text(
        json.dumps(
            {
                "version": 1,
                "layers": [
                    {
                        "id": "pts",
                        "name": "Points",
                        "type": "geojson",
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
                        "steps": [
                            {
                                "id": "s1",
                                "toolId": "buffer",
                                "parameters": {
                                    "layer": "pts",
                                    "distance": 1,
                                    "units": "kilometers",
                                },
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    run_workflow(proj_in, output_path=proj_out)
    saved = json.loads(proj_out.read_text(encoding="utf-8"))
    assert "layers" in saved
    assert any(layer.get("id") == "cli-run-output" for layer in saved["layers"])

    # Output project size cap is enforced before writing to disk.
    import geolibre.authoring as authoring_mod

    too_big_out = tmp_path / "too-big.geolibre"
    with patch.object(authoring_mod, "MAX_PROJECT_BYTES", 64):
        with pytest.raises(ValueError, match="limit"):
            run_workflow(proj_in, output_path=too_big_out)
    assert not too_big_out.exists()


def test_remove_layer_scrubs_comments_legend_selection_and_identify() -> None:
    from geolibre.authoring import remove_layer

    project = {
        "version": 1,
        "selectedLayerId": "l1",
        "layers": [
            {"id": "l1", "name": "Roads", "type": "geojson"},
            {"id": "l2", "name": "Parcels", "type": "geojson"},
            {"id": "l1::x", "name": "Namespaced", "type": "geojson"},
            {"id": "all", "name": "All Layer", "type": "geojson"},
        ],
        "comments": [
            {"id": "c-feat-del", "anchor": {"type": "feature", "layerId": "l1", "featureId": 1}},
            {"id": "c-feat-keep", "anchor": {"type": "feature", "layerId": "l2", "featureId": 2}},
            {"id": "c-point", "anchor": {"type": "point", "lngLat": [0, 0]}},
        ],
        "legend": {
            "order": ["l1", "l2"],
            "overrides": {
                "l1": {"label": "Removed"},
                "l1::catA": {"label": "Sub"},
                "l1::x": {"label": "Surviving exact layer id"},
                "l2": {"label": "Kept"},
            },
            "customEntries": {
                "l1": {"label": "Custom for l1"},
                "custom:note": {"label": "Standalone custom"},
            },
        },
        "interaction": {"identify": ["l1", "l2"]},
    }

    remove_layer(project, "l1")

    assert project["selectedLayerId"] is None
    assert [c["id"] for c in project["comments"]] == ["c-feat-keep", "c-point"]
    assert project["legend"]["order"] == ["l2"]
    assert sorted(project["legend"]["overrides"].keys()) == ["l1::x", "l2"]
    assert list(project["legend"]["customEntries"].keys()) == ["custom:note"]
    assert project["interaction"]["identify"] == ["l2"]

    # Keep ["all"] as a list so removing another layer does not turn it into the "all" sentinel.
    project["interaction"]["identify"] = ["l2", "all"]
    project["legend"]["customEntries"] = {"l2": {"label": "Only l2"}}
    remove_layer(project, "l2")
    assert "customEntries" not in project["legend"]
    assert project["interaction"]["identify"] == ["all"]

    remove_layer(project, "all")
    assert project["interaction"]["identify"] is None


def test_redact_credentials_covers_descriptive_links_overview_map_and_svg_styles() -> None:
    from geolibre.project.credentials import redact_credentials, redact_layer

    layer = {
        "id": "l1",
        "name": "Sites",
        "type": "geojson",
        "descriptiveMetadata": {
            "title": "Sites",
            "links": [
                {
                    "label": "Docs",
                    "href": "https://user:linkpass@docs.example.com/spec?token=linktok&v=1",
                }
            ],
        },
        "style": {
            "markerShape": "custom",
            "markerSvg": "https://user:markpass@cdn.example.com/pin.svg?apiKey=markkey",
            "fillPattern": "svg",
            "fillPatternSvg": (
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<image href="https://user:patpass@cdn.example.com/p.png?sig=patsig"/>'
                "</svg>"
            ),
        },
    }
    project = {
        "version": 1,
        "overviewMap": {
            "visible": True,
            "basemapStyleUrl": "https://user:ovpass@tiles.example.com/style.json?access_token=ovtok",
            "layerIds": ["l1"],
        },
        "layers": [layer],
        "styles": {
            "l1": {
                "markerSvg": "https://user:stpass@cdn.example.com/s.svg?token=sttok",
            }
        },
        "styleLibrary": [
            {
                "id": "sl1",
                "name": "Custom",
                "kind": "symbol",
                "tags": [],
                "updatedAt": "",
                "style": {
                    "markerSvg": "https://user:libmpass@cdn.example.com/m.svg?api_key=libmkey",
                    "fillPatternSvg": (
                        '<svg xmlns="http://www.w3.org/2000/svg">'
                        '<image href="https://user:libppass@cdn.example.com/f.png?token=libptok"/>'
                        "</svg>"
                    ),
                },
            }
        ],
    }

    safe_layer = redact_layer(layer)
    assert (
        safe_layer["descriptiveMetadata"]["links"][0]["href"] == "https://docs.example.com/spec?v=1"
    )
    assert safe_layer["style"]["markerSvg"] == "https://cdn.example.com/pin.svg"
    assert "patpass" not in safe_layer["style"]["fillPatternSvg"]
    assert "patsig" not in safe_layer["style"]["fillPatternSvg"]
    assert "http://www.w3.org/2000/svg" in safe_layer["style"]["fillPatternSvg"]

    safe = redact_credentials(project)
    dumped = json.dumps(safe)
    for secret in (
        "linkpass",
        "linktok",
        "markpass",
        "markkey",
        "patpass",
        "patsig",
        "ovpass",
        "ovtok",
        "stpass",
        "sttok",
        "libmpass",
        "libmkey",
        "libppass",
        "libptok",
    ):
        assert secret not in dumped, f"secret leaked: {secret}"
    assert safe["overviewMap"]["basemapStyleUrl"] == "https://tiles.example.com/style.json"
    assert safe["styleLibrary"][0]["style"]["markerSvg"] == "https://cdn.example.com/m.svg"

    # Inline SVG XML entities (&amp;, &#38;, &#x26;) must be decoded before redaction
    # in both parameter orders, and data: SVG URLs with literal '?' text must stay intact.
    from urllib.parse import quote

    literal_q_svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>?token=legend</text></svg>'
    data_url_literal_q = "data:image/svg+xml;utf8," + quote(literal_q_svg, safe="?=")
    data_url_secret = "data:image/svg+xml;utf8," + quote(
        '<svg xmlns="http://www.w3.org/2000/svg">'
        '<image href="https://u:dpass@cdn.example.com/i.png?size=20&amp;token=dtok"/>'
        "<text>?token=legend</text></svg>",
        safe="?=",
    )
    svg_project = {
        "version": 1,
        "layers": [
            {
                "id": "svg-1",
                "name": "Entities",
                "type": "geojson",
                "style": {
                    "markerSvg": (
                        '<svg xmlns="http://www.w3.org/2000/svg">'
                        '<image href="https://h.example/a.png?token=priv1&amp;size=20"/>'
                        '<image href="https://h.example/b.png?size=20&amp;token=priv2"/>'
                        '<image href="https://h.example/c.png?a=1&#38;token=priv3&#x26;b=2"/>'
                        "</svg>"
                    ),
                    "fillPatternSvg": data_url_literal_q,
                },
            },
            {
                "id": "svg-2",
                "name": "DataUrlSecret",
                "type": "geojson",
                "style": {"markerSvg": data_url_secret},
            },
        ],
    }
    svg_safe = redact_credentials(svg_project)
    marker_out = svg_safe["layers"][0]["style"]["markerSvg"]
    assert "priv1" not in marker_out
    assert "priv2" not in marker_out
    assert "priv3" not in marker_out
    assert 'href="https://h.example/a.png?size=20"' in marker_out
    assert 'href="https://h.example/b.png?size=20"' in marker_out
    assert 'href="https://h.example/c.png?a=1&amp;b=2"' in marker_out
    # Data URL with non-credential '?token=legend' text stays untouched and valid.
    assert svg_safe["layers"][0]["style"]["fillPatternSvg"] == data_url_literal_q
    # Data URL carrying a credentialed embedded URL scrubs the credential and escapes '?'.
    data_out = svg_safe["layers"][1]["style"]["markerSvg"]
    assert "dpass" not in data_out
    assert "dtok" not in data_out
    assert "%3Fsize=20" in data_out
    assert "%3Ftoken=legend" in data_out

    # Percent-encoded base64 SVG data URL is decoded before redaction.
    import base64

    b64_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg">'
        '<image href="https://u:b64pass@cdn.example.com/x.png?token=b64tok&amp;size=10"/></svg>'
    )
    encoded_b64 = quote(base64.b64encode(b64_svg.encode("utf-8")).decode("ascii"), safe="")
    b64_proj = {
        "version": 1,
        "layers": [
            {
                "id": "svg-b64",
                "name": "B64",
                "type": "geojson",
                "style": {"markerSvg": f"data:image/svg+xml;base64,{encoded_b64}"},
            }
        ],
    }
    b64_safe = redact_credentials(b64_proj)
    b64_out = b64_safe["layers"][0]["style"]["markerSvg"]
    decoded_out = base64.b64decode(b64_out.split(",", 1)[1]).decode("utf-8")
    assert "b64pass" not in decoded_out
    assert "b64tok" not in decoded_out
    assert 'href="https://cdn.example.com/x.png?size=10"' in decoded_out

    # Nested SVG data URL inside inline SVG and UTF-16 base64 SVG are both redacted;
    # undecodable base64 SVG fails closed.
    nested_inner = quote(
        '<svg xmlns="http://www.w3.org/2000/svg">'
        '<image href="https://h.example/a?token=nestedtok&amp;size=5"/></svg>',
        safe="",
    )
    nested_outer = (
        f'<svg xmlns="http://www.w3.org/2000/svg">'
        f'<image href="data:image/svg+xml;utf8,{nested_inner}"/></svg>'
    )
    utf16_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg">'
        '<image href="https://u:u16pass@h.example/b?token=u16tok"/></svg>'
    ).encode("utf-16")
    utf16_data_url = "data:image/svg+xml;base64," + base64.b64encode(utf16_svg).decode("ascii")
    corrupt_data_url = "data:image/svg+xml;base64," + base64.b64encode(b"\xff\xfe\x00").decode(
        "ascii"
    )
    nested_proj = {
        "version": 1,
        "layers": [
            {
                "id": "svg-nested",
                "name": "Nested",
                "type": "geojson",
                "style": {
                    "markerSvg": nested_outer,
                    "fillPatternSvg": utf16_data_url,
                },
            },
            {
                "id": "svg-corrupt",
                "name": "Corrupt",
                "type": "geojson",
                "style": {"markerSvg": corrupt_data_url},
            },
        ],
    }
    nested_safe = redact_credentials(nested_proj)
    assert "nestedtok" not in nested_safe["layers"][0]["style"]["markerSvg"]
    assert "%3Fsize=5" in nested_safe["layers"][0]["style"]["markerSvg"]
    utf16_out = nested_safe["layers"][0]["style"]["fillPatternSvg"]
    utf16_decoded = base64.b64decode(utf16_out.split(",", 1)[1]).decode("utf-16")
    assert "u16pass" not in utf16_decoded
    assert "u16tok" not in utf16_decoded
    assert 'href="https://h.example/b"' in utf16_decoded
    assert nested_safe["layers"][1]["style"]["markerSvg"] == ""


def test_remove_layer_scrubs_overview_map_joins_and_attribute_form_value_relations() -> None:
    from geolibre.authoring import remove_layer

    shared_geojson = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {
                    "code": "A1",
                    "a_name": "Alpha",
                    "c_name": "Charlie",
                },
                "geometry": {"type": "Point", "coordinates": [0.0, 0.0]},
            }
        ],
    }
    project = {
        "version": 1,
        "overviewMap": {
            "visible": True,
            "datasetMode": "custom",
            "layerIds": ["lookup-a", "parcels", "lookup-c"],
        },
        "layers": [
            {"id": "lookup-a", "name": "Lookup A", "type": "geojson"},
            {"id": "lookup-c", "name": "Lookup C", "type": "geojson"},
            {
                "id": "snapshot",
                "name": "Snapshot",
                "type": "geojson",
                "geojson": shared_geojson,
            },
            {
                "id": "parcels",
                "name": "Parcels",
                "type": "geojson",
                "geojson": shared_geojson,
                "joins": [
                    {
                        "id": "j-a",
                        "joinLayerId": "lookup-a",
                        "targetField": "code",
                        "joinField": "id",
                        "addedFields": ["a_name"],
                    },
                    {
                        "id": "j-c",
                        "joinLayerId": "lookup-c",
                        "targetField": "code",
                        "joinField": "id",
                        "addedFields": ["c_name"],
                    },
                ],
                "attributeForm": {
                    "fields": [
                        {
                            "field": "code",
                            "widget": "valueMap",
                            "valueMap": [{"value": "A1", "label": "Alpha"}],
                            "valueRelation": {"layerId": "lookup-a", "keyField": "id"},
                        },
                        {
                            "field": "cat",
                            "widget": "valueMap",
                            "valueRelation": {"layerId": "lookup-c", "keyField": "id"},
                        },
                    ]
                },
            },
        ],
    }

    remove_layer(project, "lookup-a")

    assert project["overviewMap"]["layerIds"] == ["parcels", "lookup-c"]
    parcels = next(layer for layer in project["layers"] if layer["id"] == "parcels")
    assert [j["id"] for j in parcels["joins"]] == ["j-c"]
    props = parcels["geojson"]["features"][0]["properties"]
    assert "a_name" not in props
    assert props == {"code": "A1", "c_name": "Charlie"}
    assert "valueRelation" not in parcels["attributeForm"]["fields"][0]
    assert parcels["attributeForm"]["fields"][0]["valueMap"] == [{"value": "A1", "label": "Alpha"}]
    assert parcels["attributeForm"]["fields"][1]["valueRelation"] == {
        "layerId": "lookup-c",
        "keyField": "id",
    }

    remove_layer(project, "lookup-c")
    assert project["overviewMap"]["layerIds"] == ["parcels"]
    assert "joins" not in parcels
    assert "c_name" not in parcels["geojson"]["features"][0]["properties"]
    assert "valueRelation" not in parcels["attributeForm"]["fields"][1]
    # Unjoined layer sharing the original GeoJSON object must not be mutated.
    snapshot = next(layer for layer in project["layers"] if layer["id"] == "snapshot")
    assert snapshot["geojson"]["features"][0]["properties"] == {
        "code": "A1",
        "a_name": "Alpha",
        "c_name": "Charlie",
    }
