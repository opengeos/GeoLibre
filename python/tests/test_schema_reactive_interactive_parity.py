"""Comprehensive tests for #4021 Section 2:
1. Single-source-of-truth project schema & redaction contract (2.1).
2. Real reactive DAG execution in ``geolibre run`` (2.2).
3. Python SDK & MCP builders for v3.13 interactive authoring (2.3).
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import pytest

import geolibre.geolibre as gmod
from geolibre import Map, authoring
from geolibre import project as proj
from geolibre.cli._reactive import (
    _clip_features,
    _execute_sql_query_derivation,
    _point_in_polygon_geom,
    assign_sql_table_names,
    interpolate_sql_parameters,
)
from geolibre.cli.run import run_workflow
from geolibre.cli.validate import validate_project
from geolibre.mcp.workspace import Workspace

mcp = pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")
from mcp.server.mcpserver.exceptions import ToolError  # noqa: E402

from geolibre.mcp.server import build_server  # noqa: E402

CITIES_FC: dict[str, Any] = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "properties": {
                "name": "Knoxville",
                "state": "TN",
                "pop": 195000,
                "income": 55,
                "edu": 40,
                "active": True,
                "opened": "2024-03-15",
            },
            "geometry": {"type": "Point", "coordinates": [-83.92, 35.96]},
        },
        {
            "type": "Feature",
            "properties": {
                "name": "Nashville",
                "state": "TN",
                "pop": 689000,
                "income": 90,
                "edu": 85,
                "active": True,
                "opened": "2024-06-01",
            },
            "geometry": {"type": "Point", "coordinates": [-86.78, 36.16]},
        },
        {
            "type": "Feature",
            "properties": {
                "name": "Asheville",
                "state": "NC",
                "pop": 94000,
                "income": 15,
                "edu": 20,
                "active": False,
                "opened": "2023-11-10",
            },
            "geometry": {"type": "Point", "coordinates": [-82.55, 35.59]},
        },
        {
            "type": "Feature",
            "properties": {
                "name": "Missing",
                "state": "NC",
                "pop": 45000,
                "income": None,
                "edu": 60,
                "active": True,
                "opened": "2024-01-05",
            },
            "geometry": {"type": "Point", "coordinates": [-81.0, 35.2]},
        },
    ],
}

AOI_EAST_TN: dict[str, Any] = {
    "type": "Polygon",
    "coordinates": [[[-84.5, 35.5], [-83.0, 35.5], [-83.0, 36.5], [-84.5, 36.5], [-84.5, 35.5]]],
}


def _call(server: Any, tool: str, /, **arguments: Any) -> dict[str, Any]:
    result = asyncio.run(server.call_tool(tool, arguments))
    if result.is_error:
        raise AssertionError(f"{tool} failed: {result.content[0].text}")
    return result.structured_content


def _call_error(server: Any, tool: str, /, **arguments: Any) -> str:
    with pytest.raises(ToolError) as excinfo:
        asyncio.run(server.call_tool(tool, arguments))
    return str(excinfo.value)


# =============================================================================
# 2.1 Schema constants & validate_project canonical LAYER_TYPES
# =============================================================================


def test_validate_project_rejects_unknown_layer_type(tmp_path: Path) -> None:
    p = tmp_path / "unknown-type.geolibre.json"
    data = {
        "version": proj.PROJECT_VERSION,
        "name": "Bad Type",
        "mapView": {"center": [0, 0], "zoom": 2, "bearing": 0, "pitch": 0},
        "basemapStyleUrl": "",
        "layers": [
            {"id": "l1", "name": "Bogus", "type": "not-a-real-layer-type", "source": {}},
        ],
    }
    p.write_text(json.dumps(data), encoding="utf-8")
    report = validate_project(p)
    assert report.passed is False
    assert any(issue.code == "unknown_layer_type" for issue in report.errors)


def test_validate_project_accepts_all_canonical_layer_types(tmp_path: Path) -> None:
    p = tmp_path / "all-types.geolibre.json"
    data = {
        "version": proj.PROJECT_VERSION,
        "name": "All Types",
        "mapView": {"center": [0, 0], "zoom": 2, "bearing": 0, "pitch": 0},
        "basemapStyleUrl": "",
        "layers": [
            {"id": f"l-{idx}", "name": f"Layer {idx}", "type": ltype, "source": {}}
            for idx, ltype in enumerate(proj.LAYER_TYPES)
        ],
    }
    p.write_text(json.dumps(data), encoding="utf-8")
    report = validate_project(p, strict=True)
    assert report.passed is True
    assert report.errors == []


# =============================================================================
# 2.2 Reactive DAG execution in geolibre run
# =============================================================================


def _build_reactive_dag_project() -> dict[str, Any]:
    """Build an out-of-order 4-layer DAG: cities -> filtered -> sql_top -> buffered_model."""
    p = proj.build_empty_project("Reactive DAG", center=[-84, 36], zoom=6)
    cities = proj.geojson_layer("Cities", CITIES_FC)
    cities["id"] = "cities"
    filtered = proj.geojson_layer("Filtered Cities", {"type": "FeatureCollection", "features": []})
    filtered["id"] = "filtered"
    sql_top = proj.geojson_layer("Top SQL", {"type": "FeatureCollection", "features": []})
    sql_top["id"] = "sql-top"
    model_out = proj.geojson_layer("Buffered Model", {"type": "FeatureCollection", "features": []})
    model_out["id"] = "model-out"

    # Deliberately store derived layers BEFORE their upstream sources to verify topo sort!
    p["layers"] = [model_out, sql_top, filtered, cities]

    authoring.add_app_parameter(
        p, "min_pop", "number", value=100000, default_value=100000, min_value=0, max_value=1000000
    )
    authoring.add_app_parameter(
        p,
        "state_code",
        "select",
        value="TN",
        default_value="TN",
        options=[{"value": "TN"}, {"value": "NC"}],
    )
    authoring.add_app_parameter(p, "only_active", "boolean", value=True, default_value=True)
    authoring.add_app_parameter(
        p,
        "date_win",
        "date-range",
        value=["2024-01-01", "2024-12-31"],
        default_value=["2024-01-01", "2024-12-31"],
    )
    authoring.add_app_parameter(
        p, "buf_km", "number", value=2.0, default_value=2.0, min_value=1, max_value=50
    )

    authoring.add_model(
        p,
        "Buffer Pipeline",
        model_id="m-buf",
        graph={
            "nodes": [
                {"id": "in1", "kind": "input", "layerId": "sql-top"},
                {
                    "id": "buf1",
                    "kind": "tool",
                    "toolId": "buffer",
                    "parameters": {"distance": 1.0, "units": "kilometers"},
                },
                {"id": "out1", "kind": "output", "name": "Buffered Result"},
            ],
            "edges": [
                {"id": "e1", "from": "in1", "fromPort": "out", "to": "buf1", "toPort": "input"},
                {"id": "e2", "from": "buf1", "fromPort": "out", "to": "out1", "toPort": "in"},
            ],
        },
    )

    # Layer 1 -> Layer 2 (vector-tool filter bound to min_pop)
    authoring.set_layer_derivation(
        p,
        "filtered",
        "vector-tool",
        tool_id="filter",
        parameters={"layer": "Cities", "field": "pop", "operator": ">=", "value": 0},
        parameter_bindings={"value": "min_pop"},
    )
    # Layer 2 -> Layer 3 (sql-query with {{state_code}}, {{only_active}}, {{date_win.start/end}})
    authoring.set_layer_derivation(
        p,
        "sql-top",
        "sql-query",
        sql=(
            "SELECT name, state, pop, geom FROM filtered_cities "
            "WHERE state = {{state_code}} AND active = {{only_active}} "
            "AND opened >= {{date_win.start}} AND opened <= {{date_win.end}} "
            "ORDER BY pop DESC"
        ),
        upstream_layer_ids=["filtered"],
        parameter_ids=["state_code", "only_active", "date_win"],
    )
    # Layer 3 -> Layer 4 (model-graph bound to buf_km)
    authoring.set_layer_derivation(
        p,
        "model-out",
        "model-graph",
        model_id="Buffer Pipeline",
        output_node_id="out1",
        parameter_bindings={"buf1.distance": "buf_km"},
    )
    return p


def test_run_workflow_executes_reactive_dag_in_topological_order(tmp_path: Path) -> None:
    proj_path = tmp_path / "dag.geolibre.json"
    out_path = tmp_path / "dag-out.geolibre.json"
    proj_path.write_text(json.dumps(_build_reactive_dag_project()), encoding="utf-8")

    # Override min_pop to 200000 so only Nashville (689k) survives all 3 stages.
    report = run_workflow(
        proj_path,
        output_path=out_path,
        params={"min_pop": 200000, "buf_km": 5.0},
    )

    assert [rec["layer_id"] for rec in report.derived_layers_executed] == [
        "filtered",
        "sql-top",
        "model-out",
    ]
    assert report.output_feature_count == 1
    assert any(s.step_id == "derivation:filtered" for s in report.steps_executed)
    assert any(s.step_id == "derivation:sql-top" for s in report.steps_executed)
    assert any(s.step_id == "derivation:model-out" for s in report.steps_executed)

    saved = json.loads(out_path.read_text(encoding="utf-8"))
    # Model claimed by model-graph derivation should NOT emit a stray cli-run-output layer.
    assert not any(layer["id"].startswith("cli-run-output") for layer in saved["layers"])

    params_by_id = {p["id"]: p for p in saved["appParameters"]}
    assert params_by_id["min_pop"]["value"] == 200000
    assert params_by_id["buf_km"]["value"] == 5.0

    by_id = {layer["id"]: layer for layer in saved["layers"]}
    assert [f["properties"]["name"] for f in by_id["filtered"]["geojson"]["features"]] == [
        "Nashville"
    ]
    assert [f["properties"]["name"] for f in by_id["sql-top"]["geojson"]["features"]] == [
        "Nashville"
    ]
    model_feats = by_id["model-out"]["geojson"]["features"]
    assert len(model_feats) == 1
    assert model_feats[0]["geometry"]["type"] == "Polygon"

    # Output project remains valid under validate_project.
    assert validate_project(out_path).passed is True


def test_reactive_sql_query_duckdb_and_sqlite_fallback_parity() -> None:
    cities = proj.geojson_layer("Cities", CITIES_FC)
    cities["id"] = "cities"
    derived = proj.geojson_layer("Filtered", {"type": "FeatureCollection", "features": []})
    derived["id"] = "derived"
    derivation = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": (
            "-- comment with {{ignored}}\n"
            "SELECT name, pop, geom FROM cities "
            "WHERE pop >= {{min_pop}} AND state = {{st}} AND name != '{{literal}}' "
            "ORDER BY pop DESC"
        ),
    }
    params = {"min_pop": 100000, "st": "TN"}
    app_params = {
        "min_pop": {"id": "min_pop", "type": "number", "value": 100000},
        "st": {"id": "st", "type": "select", "value": "TN"},
    }

    in_duck, out_duck = _execute_sql_query_derivation(
        "derived",
        derivation,
        all_layers=[cities, derived],
        effective_params=params,
        app_params_by_id=app_params,
        prefer_duckdb=True,
    )
    in_sqlite, out_sqlite = _execute_sql_query_derivation(
        "derived",
        derivation,
        all_layers=[cities, derived],
        effective_params=params,
        app_params_by_id=app_params,
        prefer_duckdb=False,
    )
    assert in_duck == in_sqlite == 4
    assert out_duck == out_sqlite
    assert [f["properties"]["name"] for f in out_duck] == ["Nashville", "Knoxville"]
    assert out_duck[0]["geometry"]["type"] == "Point"


def test_reactive_sql_interpolation_edge_cases_and_safety(tmp_path: Path) -> None:
    sql = "SELECT x - {{neg}} AS v, '{{neg}}' AS s, /* {{neg}} */ {{flag}}, {{aoi}}, {{win.end}}"
    rendered = interpolate_sql_parameters(
        sql,
        {"neg": -5, "flag": False, "aoi": None, "win": ["2024-01-01", "2024-06-30"]},
        {
            "neg": {"id": "neg", "type": "number", "value": -5},
            "flag": {"id": "flag", "type": "boolean", "value": False},
            "aoi": {"id": "aoi", "type": "aoi", "value": None},
            "win": {"id": "win", "type": "date-range", "value": ["2024-01-01", "2024-06-30"]},
        },
    )
    assert "x - (-5)" in rendered
    assert "'{{neg}}'" in rendered
    assert "FALSE" in rendered
    assert "NULL" in rendered
    assert "'2024-06-30'" in rendered

    with pytest.raises(ValueError, match="non-finite"):
        interpolate_sql_parameters(
            "SELECT {{bad}}",
            {"bad": float("nan")},
            {"bad": {"id": "bad", "type": "number", "value": float("nan")}},
        )

    # Reject write / DDL / multi-statement SQL
    cities = proj.geojson_layer("Cities", CITIES_FC)
    cities["id"] = "cities"
    for bad_sql in (
        "DROP TABLE cities",
        "SELECT * FROM cities; DROP TABLE cities",
        "COPY cities TO '/tmp/out.csv'",
        "   ",
    ):
        with pytest.raises(ValueError):
            _execute_sql_query_derivation(
                "d1",
                {"kind": "sql-query", "engine": "duckdb", "sql": bad_sql},
                all_layers=[cities],
                effective_params={},
                app_params_by_id={},
            )

    # Reserved table names get prefixed with t_ and duplicates suffixed _2
    l_res = proj.geojson_layer("Group", CITIES_FC)
    l_dup1 = proj.geojson_layer("Cities", CITIES_FC)
    l_dup2 = proj.geojson_layer("Cities", CITIES_FC)
    names = [name for _layer, name in assign_sql_table_names([l_res, l_dup1, l_dup2])]
    assert names == ["t_group", "cities", "cities_2"]


def test_reactive_vector_tool_clip_aoi_and_auto_update_false(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    p = proj.build_empty_project("AOI Clip")
    cities = proj.geojson_layer("Cities", CITIES_FC)
    cities["id"] = "cities"
    clipped = proj.geojson_layer("Clipped", {"type": "FeatureCollection", "features": []})
    clipped["id"] = "clipped"
    paused = proj.geojson_layer(
        "Paused",
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "geometry": None, "properties": {"keep": True}}],
        },
    )
    paused["id"] = "paused"
    p["layers"] = [cities, clipped, paused]

    authoring.add_app_parameter(p, "aoi", "aoi", value=AOI_EAST_TN, default_value=AOI_EAST_TN)
    authoring.set_layer_derivation(
        p,
        "clipped",
        "vector-tool",
        tool_id="clip",
        parameters={"layer": "cities"},
        parameter_bindings={"overlay": "aoi"},
    )
    authoring.set_layer_derivation(
        p,
        "paused",
        "vector-tool",
        tool_id="filter",
        parameters={"layer": "cities", "field": "pop", "operator": ">", "value": 0},
        auto_update=False,
    )

    proj_path = tmp_path / "aoi.geolibre.json"
    out_path = tmp_path / "aoi-out.geolibre.json"
    proj_path.write_text(json.dumps(p), encoding="utf-8")

    rep = run_workflow(proj_path, output_path=out_path)
    assert [r["layer_id"] for r in rep.derived_layers_executed] == ["clipped"]
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    by_id = {layer["id"]: layer for layer in saved["layers"]}
    assert [f["properties"]["name"] for f in by_id["clipped"]["geojson"]["features"]] == [
        "Knoxville"
    ]
    # Paused layer with autoUpdate=False must not be overwritten
    assert by_id["paused"]["geojson"]["features"][0]["properties"]["keep"] is True

    # Also test pure-Python point-in-polygon fallback when shapely is unavailable
    assert _point_in_polygon_geom(-83.92, 35.96, AOI_EAST_TN) is True
    assert _point_in_polygon_geom(-86.78, 36.16, AOI_EAST_TN) is False
    monkeypatch.setitem(sys.modules, "shapely", None)
    monkeypatch.setitem(sys.modules, "shapely.geometry", None)
    monkeypatch.setitem(sys.modules, "shapely.ops", None)
    fallback = _clip_features(
        CITIES_FC["features"],
        [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {}}],
    )
    assert [f["properties"]["name"] for f in fallback] == ["Knoxville"]


def test_reactive_dag_errors_cycles_and_missing_upstream(tmp_path: Path) -> None:
    # Cycle: a -> b -> a
    p_cycle = proj.build_empty_project("Cycle")
    la = proj.geojson_layer("A", CITIES_FC)
    la["id"] = "a"
    lb = proj.geojson_layer("B", CITIES_FC)
    lb["id"] = "b"
    la["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "b", "field": "pop", "operator": ">", "value": 0},
    }
    lb["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "a", "field": "pop", "operator": ">", "value": 0},
    }
    p_cycle["layers"] = [la, lb]
    cycle_path = tmp_path / "cycle.geolibre.json"
    cycle_path.write_text(json.dumps(p_cycle), encoding="utf-8")
    with pytest.raises(ValueError, match="Cyclic reactive layer dependency"):
        run_workflow(cycle_path)

    # Missing upstream layer
    p_missing = proj.build_empty_project("Missing")
    lm = proj.geojson_layer("M", CITIES_FC)
    lm["id"] = "m"
    lm["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "does-not-exist", "field": "pop", "operator": ">", "value": 0},
    }
    p_missing["layers"] = [lm]
    missing_path = tmp_path / "missing.geolibre.json"
    missing_path.write_text(json.dumps(p_missing), encoding="utf-8")
    with pytest.raises(ValueError, match="unknown upstream layer"):
        run_workflow(missing_path)

    # Unknown derivation kind
    p_kind = proj.build_empty_project("Bad Kind")
    lk = proj.geojson_layer("K", CITIES_FC)
    lk["id"] = "k"
    lk["derivation"] = {"kind": "magic"}
    p_kind["layers"] = [lk]
    kind_path = tmp_path / "kind.geolibre.json"
    kind_path.write_text(json.dumps(p_kind), encoding="utf-8")
    with pytest.raises(ValueError, match="unsupported derivation kind"):
        run_workflow(kind_path)


# =============================================================================
# 2.3 Python SDK (project / authoring / Map) & MCP interactive authoring
# =============================================================================


def test_quick_filters_authoring_map_and_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gmod, "serve_app", lambda _dir: "http://127.0.0.1:0")
    m = Map()
    m.add_geojson(CITIES_FC, name="Cities")

    qf_cat = m.add_quick_filter(
        "Cities",
        "state",
        "categorical",
        filter_id="qf-state",
        values=["TN"],
        include_blank=False,
    )
    assert qf_cat == {
        "id": "qf-state",
        "field": "state",
        "kind": "categorical",
        "values": ["TN"],
        "includeBlank": False,
    }

    qf_range = m.add_quick_filter(
        "Cities", "pop", "range", filter_id="qf-pop", min_value=50000, max_value=500000
    )
    assert qf_range["min"] == 50000.0
    assert qf_range["max"] == 500000.0

    qf_date = m.add_quick_filter(
        "Cities",
        "opened",
        "date",
        filter_id="qf-date",
        start="2024-01-01",
        end="2024-12-31",
        date_kind="iso",
    )
    assert qf_date["dateKind"] == "iso"

    qf_text = m.add_quick_filter(
        "Cities",
        "name",
        "text",
        filter_id="qf-name",
        operator="startsWith",
        text="Knox",
        enabled=False,
    )
    assert qf_text["operator"] == "startsWith"
    assert qf_text["enabled"] is False
    assert len(m.list_quick_filters("Cities")) == 4

    # Duplicate id rejected without overwrite=True
    with pytest.raises(ValueError, match="already exists"):
        m.add_quick_filter("Cities", "state", "categorical", filter_id="qf-state", values=["NC"])

    replaced = m.add_quick_filter(
        "Cities",
        "state",
        "categorical",
        filter_id="qf-state",
        values=["NC"],
        overwrite=True,
    )
    assert replaced["values"] == ["NC"]

    # Remove by id, field, and index
    m.remove_quick_filter("Cities", "qf-date")
    m.remove_quick_filter("Cities", "name")
    m.remove_quick_filter("Cities", 0)
    assert [f["id"] for f in m.list_quick_filters("Cities")] == ["qf-pop"]

    # set_quick_filters accepts snake_case & camelCase; empty clears
    updated = m.set_quick_filters(
        "Cities",
        [
            {"id": "a", "field": "pop", "kind": "range", "min_value": 10},
            {"id": "b", "field": "state", "kind": "categorical", "include_blank": True},
        ],
    )
    assert [f["id"] for f in updated] == ["a", "b"]
    assert m.set_quick_filters("Cities", []) == []
    assert "quickFilters" not in m.project["layers"][0]

    # Validation errors
    with pytest.raises(ValueError, match="valid calendar date"):
        proj.quick_filter("opened", "date", start="2026-02-30")
    with pytest.raises(ValueError, match="kind must be one of"):
        proj.quick_filter("x", "unknown")
    with pytest.raises(ValueError, match="finite number"):
        proj.quick_filter("pop", "range", min_value=float("inf"))
    with pytest.raises(ValueError, match="operator must be one of"):
        proj.quick_filter("name", "text", operator="regex")


def test_layer_derivation_and_bivariate_map_methods(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gmod, "serve_app", lambda _dir: "http://127.0.0.1:0")
    m = Map()
    cities_id = m.add_geojson(CITIES_FC, name="Cities")
    derived_id = m.add_geojson({"type": "FeatureCollection", "features": []}, name="Derived")

    # Vector-tool resolves unique layer name -> layer id
    spec = m.set_layer_derivation(
        derived_id,
        "vector-tool",
        tool_id="buffer",
        parameters={"layer": "Cities", "distance": 2},
        parameter_bindings={"distance": "buf_km"},
    )
    assert spec is not None
    assert spec["kind"] == "vector-tool"
    assert spec["parameters"]["layer"] == cities_id
    assert spec["parameterBindings"] == {"distance": "buf_km"}

    # SQL-query redacts embedded credentials on returned spec
    sql_spec = m.set_layer_derivation(
        derived_id,
        "sql-query",
        sql="SELECT * FROM read_parquet('https://host/a.parquet?token=secret')",
        upstream_layer_ids=["Cities"],
        parameter_ids=["min_pop"],
    )
    assert sql_spec is not None
    assert "secret" not in sql_spec["sql"]
    assert sql_spec["upstreamLayerIds"] == [cities_id]

    # Model-graph resolves model name -> model id
    m.add_model("My Model", model_id="mod-1", steps=[{"toolId": "buffer", "parameters": {}}])
    mg_spec = m.set_layer_derivation(
        derived_id,
        "model-graph",
        model_id="My Model",
        output_node_id="out-1",
        parameter_bindings={"n1.distance": "buf_km"},
        auto_update=False,
    )
    assert mg_spec == {
        "kind": "model-graph",
        "modelId": "mod-1",
        "outputNodeId": "out-1",
        "parameterBindings": {"n1.distance": "buf_km"},
        "autoUpdate": False,
    }

    # Clearing derivation
    assert m.set_layer_derivation(derived_id, None) is None
    assert "derivation" not in m.project["layers"][1]

    # Bivariate choropleth (3x3 equal-interval + 4x4 quantile)
    res3 = m.classify_bivariate_layer(
        "Cities",
        "income",
        "edu",
        grid_size=3,
        method="equal-interval",
        palette="stevens-pink-blue",
        x_label="Income",
        y_label="Education",
    )
    assert res3["bivariate"]["gridSize"] == 3
    assert len(res3["bivariate"]["xBreaks"]) == 2
    assert res3["colorExpression"][0] == "case"
    layer0 = m.project["layers"][0]
    assert layer0["style"]["vectorStyleMode"] == "expression"
    assert json.loads(layer0["style"]["vectorStyleExpression"]) == res3["colorExpression"]
    assert layer0["metadata"]["bivariateStyle"]["xLabel"] == "Income"

    res4 = m.classify_bivariate_layer("Cities", "income", "edu", grid_size=4, method="quantile")
    assert res4["bivariate"]["gridSize"] == 4
    assert len(res4["bivariate"]["matrix"]) == 4
    assert len(res4["bivariate"]["matrix"][0]) == 4

    with pytest.raises(ValueError, match="grid_size must be 3 or 4"):
        m.classify_bivariate_layer("Cities", "income", "edu", grid_size=5)
    with pytest.raises(ValueError, match="at least one finite numeric value"):
        m.classify_bivariate_layer("Cities", "state", "edu")


def test_mcp_tools_for_quick_filters_derivation_and_bivariate(tmp_path: Path) -> None:
    server = build_server(Workspace([tmp_path]))
    _call(server, "create_project", path="demo.geolibre.json", name="Demo")
    cities_res = _call(
        server,
        "add_geojson_layer",
        path="demo.geolibre.json",
        name="Cities",
        data=json.dumps(CITIES_FC),
    )
    cities_id = cities_res["layerId"]
    _call(
        server,
        "add_geojson_layer",
        path="demo.geolibre.json",
        name="Filtered",
        data=json.dumps({"type": "FeatureCollection", "features": []}),
    )

    # quickFilters via MCP
    added = _call(
        server,
        "add_quick_filter",
        path="demo.geolibre.json",
        layer="Cities",
        field="state",
        kind="categorical",
        filter_id="qf-state",
        values=["TN"],
    )
    assert added["quickFilter"]["id"] == "qf-state"

    listed = _call(server, "list_quick_filters", path="demo.geolibre.json", layer="Cities")
    assert len(listed["quickFilters"]) == 1

    dup_err = _call_error(
        server,
        "add_quick_filter",
        path="demo.geolibre.json",
        layer="Cities",
        field="state",
        kind="categorical",
        filter_id="qf-state",
        values=["NC"],
    )
    assert "already exists" in dup_err

    replaced = _call(
        server,
        "set_quick_filters",
        path="demo.geolibre.json",
        layer="Cities",
        filters=[
            {"id": "qf-1", "field": "pop", "kind": "range", "min": 100000},
            {"id": "qf-2", "field": "name", "kind": "text", "text": "Knox"},
        ],
    )
    assert [q["id"] for q in replaced["quickFilters"]] == ["qf-1", "qf-2"]

    after_rm = _call(
        server,
        "remove_quick_filter",
        path="demo.geolibre.json",
        layer="Cities",
        filter_ref="qf-1",
    )
    assert [q["id"] for q in after_rm["quickFilters"]] == ["qf-2"]

    # layer.derivation via MCP + execute with geolibre run!
    _call(
        server,
        "add_app_parameter",
        path="demo.geolibre.json",
        param_id="min_pop",
        param_type="number",
        value=100000,
        default_value=100000,
        min_value=0,
        max_value=1000000,
    )
    deriv = _call(
        server,
        "set_layer_derivation",
        path="demo.geolibre.json",
        layer="Filtered",
        kind="vector-tool",
        tool_id="filter",
        parameters={"layer": "Cities", "field": "pop", "operator": ">=", "value": 0},
        parameter_bindings={"value": "min_pop"},
    )
    assert deriv["derivation"]["parameters"]["layer"] == cities_id

    # Bivariate choropleth via MCP
    biv = _call(
        server,
        "classify_bivariate_layer",
        path="demo.geolibre.json",
        layer="Cities",
        x_field="income",
        y_field="edu",
        grid_size=3,
        method="equal-interval",
        palette="viridian-gold",
        x_label="Income",
        y_label="Education",
    )
    assert biv["bivariate"]["palette"] == "viridian-gold"
    assert biv["symbology"]["vectorStyleMode"] == "expression"

    # End-to-end: run the MCP-authored project with geolibre run --param min_pop=500000
    out_proj = tmp_path / "executed.geolibre.json"
    rep = run_workflow(
        tmp_path / "demo.geolibre.json",
        output_path=out_proj,
        params={"min_pop": 500000},
    )
    assert len(rep.derived_layers_executed) == 1
    saved = json.loads(out_proj.read_text(encoding="utf-8"))
    filtered_layer = next(layer for layer in saved["layers"] if layer["name"] == "Filtered")
    assert [f["properties"]["name"] for f in filtered_layer["geojson"]["features"]] == ["Nashville"]
    assert validate_project(out_proj).passed is True


def test_reactive_edge_cases_and_interactive_validation_coverage(tmp_path: Path) -> None:
    # Merge vector-tool derivation across multiple layers + inline model-graph derivation
    p = proj.build_empty_project("Multi Merge & Inline Graph")
    l1 = proj.geojson_layer(
        "Part 1", {"type": "FeatureCollection", "features": [CITIES_FC["features"][0]]}
    )
    l1["id"] = "p1"
    l2 = proj.geojson_layer(
        "Part 2", {"type": "FeatureCollection", "features": [CITIES_FC["features"][1]]}
    )
    l2["id"] = "p2"
    merged = proj.geojson_layer("Merged", {"type": "FeatureCollection", "features": []})
    merged["id"] = "merged"
    merged["derivation"] = {
        "kind": "vector-tool",
        "toolId": "merge",
        "parameters": {"layers": ["p1", "p2"]},
    }
    inline_mg = proj.geojson_layer("Inline Graph", {"type": "FeatureCollection", "features": []})
    inline_mg["id"] = "inline-mg"
    inline_mg["derivation"] = {
        "kind": "model-graph",
        "outputNodeId": "Final",
        "graph": {
            "nodes": [
                {"id": "in1", "kind": "input", "layerId": "merged"},
                {"id": "c1", "kind": "tool", "toolId": "centroids", "parameters": {}},
                {"id": "out1", "kind": "output", "name": "Final"},
            ],
            "edges": [
                {"id": "e1", "from": "in1", "fromPort": "out", "to": "c1", "toPort": "input"},
                {"id": "e2", "from": "c1", "fromPort": "out", "to": "out1", "toPort": "in"},
            ],
        },
    }
    p["layers"] = [inline_mg, merged, l1, l2]
    proj_path = tmp_path / "merge-inline.geolibre.json"
    out_path = tmp_path / "merge-inline-out.geolibre.json"
    proj_path.write_text(json.dumps(p), encoding="utf-8")

    rep = run_workflow(proj_path, output_path=out_path)
    assert [r["layer_id"] for r in rep.derived_layers_executed] == ["merged", "inline-mg"]
    assert rep.output_feature_count == 2

    # Self-cycle detection
    p_self = proj.build_empty_project("Self")
    ls = proj.geojson_layer("Self", CITIES_FC)
    ls["id"] = "self"
    ls["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "SELECT * FROM self",
        "upstreamLayerIds": ["self"],
    }
    p_self["layers"] = [ls]
    self_path = tmp_path / "self.geolibre.json"
    self_path.write_text(json.dumps(p_self), encoding="utf-8")
    with pytest.raises(ValueError, match="Cyclic reactive layer dependency"):
        run_workflow(self_path)

    # Unknown modelId and unknown parameter binding
    p_bad_mod = proj.build_empty_project("Bad Mod")
    lm = proj.geojson_layer("LM", CITIES_FC)
    lm["id"] = "lm"
    lm["derivation"] = {"kind": "model-graph", "modelId": "missing-model", "outputNodeId": "out1"}
    p_bad_mod["layers"] = [lm]
    bad_mod_path = tmp_path / "bad-mod.geolibre.json"
    bad_mod_path.write_text(json.dumps(p_bad_mod), encoding="utf-8")
    with pytest.raises(ValueError, match="unknown model"):
        run_workflow(bad_mod_path)

    p_bad_bind = proj.build_empty_project("Bad Bind")
    lc = proj.geojson_layer("Cities", CITIES_FC)
    lc["id"] = "cities"
    ld = proj.geojson_layer("Derived", {"type": "FeatureCollection", "features": []})
    ld["id"] = "derived"
    ld["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "cities", "field": "pop", "operator": ">", "value": 0},
        "parameterBindings": {"value": "no_such_param"},
    }
    p_bad_bind["layers"] = [lc, ld]
    bad_bind_path = tmp_path / "bad-bind.geolibre.json"
    bad_bind_path.write_text(json.dumps(p_bad_bind), encoding="utf-8")
    with pytest.raises(ValueError, match="unknown parameter"):
        run_workflow(bad_bind_path)

    # interactive.py validation edge cases
    with pytest.raises(ValueError, match="field must be a non-empty string"):
        proj.quick_filter("", "text")
    with pytest.raises(ValueError, match="enabled must be a boolean"):
        proj.quick_filter("f", "text", enabled="yes")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="date_kind must be one of"):
        proj.quick_filter("d", "date", date_kind="unix")
    with pytest.raises(ValueError, match="derivation kind must be one of"):
        proj.layer_derivation("invalid")
    with pytest.raises(ValueError, match="requires a non-empty tool_id"):
        proj.layer_derivation("vector-tool")
    with pytest.raises(ValueError, match="engine must be 'duckdb'"):
        proj.layer_derivation("sql-query", sql="SELECT 1", engine="postgres")
    with pytest.raises(ValueError, match="requires a non-empty model_id"):
        proj.layer_derivation("model-graph", output_node_id="out")
    with pytest.raises(ValueError, match="requires a non-empty output_node_id"):
        proj.layer_derivation("model-graph", model_id="m1")
    with pytest.raises(ValueError, match="palette must be one of"):
        proj.build_bivariate_style(CITIES_FC["features"], "income", "edu", palette="unknown")
    with pytest.raises(ValueError, match="missing_color must be a hex color"):
        proj.build_bivariate_style(CITIES_FC["features"], "income", "edu", missing_color="blue")
    with pytest.raises(ValueError, match="only applies to 'range'"):
        proj.quick_filter("state", "categorical", min_value=5)


def test_reactive_sql_property_name_collisions_comma_joins_and_clip_polygon_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. User properties named "geometry" or "geom" stay intact alongside feature geometry
    fc_geom_prop = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"name": "A", "geometry": "custom-label", "pop": 10},
                "geometry": {"type": "Point", "coordinates": [-83.9, 35.9]},
            }
        ],
    }
    fc_geom_col = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"name": "B", "geom": 42, "pop": 20},
                "geometry": {"type": "Point", "coordinates": [-84.0, 36.0]},
            }
        ],
    }
    l_prop = proj.geojson_layer("WithGeometryProp", fc_geom_prop)
    l_prop["id"] = "l-prop"
    l_col = proj.geojson_layer("WithGeomProp", fc_geom_col)
    l_col["id"] = "l-col"
    l_unused = proj.geojson_layer("UnusedLayer", CITIES_FC)
    l_unused["id"] = "l-unused"

    for prefer_duckdb in (True, False):
        in1, out1 = _execute_sql_query_derivation(
            "out1",
            {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT * FROM withgeometryprop"},
            all_layers=[l_prop, l_unused],
            effective_params={},
            app_params_by_id={},
            prefer_duckdb=prefer_duckdb,
        )
        # Only referenced table features should be counted/loaded (1, not 1 + 4 unused)
        assert in1 == 1
        assert out1[0]["properties"]["geometry"] == "custom-label"
        assert out1[0]["geometry"] == {"type": "Point", "coordinates": [-83.9, 35.9]}

        in2, out2 = _execute_sql_query_derivation(
            "out2",
            {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT * FROM withgeomprop"},
            all_layers=[l_col, l_unused],
            effective_params={},
            app_params_by_id={},
            prefer_duckdb=prefer_duckdb,
        )
        assert in2 == 1
        assert out2[0]["properties"]["geom"] == 42
        assert out2[0]["geometry"] == {"type": "Point", "coordinates": [-84.0, 36.0]}

    # 2. Comma-separated FROM join with alias where the second table is itself derived
    p = proj.build_empty_project("Comma Join DAG")
    base = proj.geojson_layer("Cities", CITIES_FC)
    base["id"] = "cities"
    derived_rhs = proj.geojson_layer("HighPop", {"type": "FeatureCollection", "features": []})
    derived_rhs["id"] = "high-pop"
    derived_rhs["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "cities", "field": "pop", "operator": ">=", "value": 500000},
    }
    joined = proj.geojson_layer("CommaJoined", {"type": "FeatureCollection", "features": []})
    joined["id"] = "comma-joined"
    joined["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": (
            "SELECT c.name, c.pop, c.geom FROM cities AS c, highpop AS h WHERE c.name = h.name"
        ),
    }
    # Place comma-joined before its derived second table to prove dependency ordering
    p["layers"] = [joined, derived_rhs, base]
    proj_path = tmp_path / "comma-join.geolibre.json"
    out_path = tmp_path / "comma-join-out.geolibre.json"
    proj_path.write_text(json.dumps(p), encoding="utf-8")

    rep = run_workflow(proj_path, output_path=out_path)
    assert [r["layer_id"] for r in rep.derived_layers_executed] == ["high-pop", "comma-joined"]
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    by_id = {layer["id"]: layer for layer in saved["layers"]}
    assert [f["properties"]["name"] for f in by_id["comma-joined"]["geojson"]["features"]] == [
        "Nashville"
    ]

    # 3. Clipping a non-point (Polygon) feature without shapely raises a clear RuntimeError
    monkeypatch.setitem(sys.modules, "shapely", None)
    monkeypatch.setitem(sys.modules, "shapely.geometry", None)
    monkeypatch.setitem(sys.modules, "shapely.ops", None)
    with pytest.raises(RuntimeError, match="geolibre\\[vector\\]"):
        _clip_features(
            [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {}}],
            [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {}}],
        )


def test_reactive_review_regressions_simplify_defaults_node_id_and_ordering(
    tmp_path: Path,
) -> None:
    # 1. Comment token boundary in SQL validation (`SELECT/*c*/1 AS n`)
    _, rows = _execute_sql_query_derivation(
        "d-comment",
        {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT/*comment*/1 AS n"},
        all_layers=[],
        effective_params={},
        app_params_by_id={},
    )
    assert rows[0]["properties"]["n"] == 1

    # 2. Simplify derivation + derived input refreshed before ordinary model + model defaults
    #    + exact outputNodeId precedence over output name
    line_fc = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"id": 1, "score": 100},
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[0.0, 0.0], [0.5, 0.0001], [1.0, 0.0]],
                },
            },
            {
                "type": "Feature",
                "properties": {"id": 2, "score": 10},
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[2.0, 0.0], [2.5, 0.0001], [3.0, 0.0]],
                },
            },
        ],
    }
    p = proj.build_empty_project("Regressions")
    src = proj.geojson_layer("Roads", line_fc)
    src["id"] = "roads"
    filtered = proj.geojson_layer("FilteredRoads", line_fc)
    filtered["id"] = "filtered-roads"
    filtered["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {
            "layer": "$param:src_layer",
            "field": "score",
            "operator": ">=",
            "value": 50,
        },
    }
    simplified = proj.geojson_layer(
        "SimplifiedRoads", {"type": "FeatureCollection", "features": []}
    )
    simplified["id"] = "simplified-roads"
    simplified["derivation"] = {
        "kind": "vector-tool",
        "toolId": "simplify",
        "parameters": {"layer": "filtered-roads", "tolerance": 0.01},
    }
    # Model-graph with model-level parameter defaults and ambiguous output name/id
    mg_layer = proj.geojson_layer("ModelOut", {"type": "FeatureCollection", "features": []})
    mg_layer["id"] = "mg-layer"
    mg_layer["derivation"] = {
        "kind": "model-graph",
        "modelId": "m-ambig",
        "outputNodeId": "b",
    }
    p["layers"] = [simplified, mg_layer, filtered, src]
    p["parameters"] = {"src_layer": "roads"}
    p["models"] = [
        {
            "id": "m-ambig",
            "name": "Ambiguous Outputs",
            "parameters": {"min_score": 50},
            "graph": {
                "nodes": [
                    {"id": "in1", "kind": "input", "layerId": "roads"},
                    {
                        "id": "f1",
                        "kind": "tool",
                        "toolId": "filter",
                        "parameters": {
                            "field": "score",
                            "operator": ">=",
                            "value": "$param:min_score",
                        },
                    },
                    {"id": "a", "kind": "output", "name": "b"},
                    {"id": "b", "kind": "output", "name": "FilteredOut"},
                ],
                "edges": [
                    {"id": "e1", "from": "in1", "fromPort": "out", "to": "a", "toPort": "in"},
                    {"id": "e2", "from": "in1", "fromPort": "out", "to": "f1", "toPort": "input"},
                    {"id": "e3", "from": "f1", "fromPort": "out", "to": "b", "toPort": "in"},
                ],
            },
        },
        {
            "id": "m-ordinary",
            "name": "Ordinary Consumer",
            "steps": [
                {
                    "id": "s-ord",
                    "toolId": "centroids",
                    "parameters": {"layer": "filtered-roads"},
                }
            ],
        },
    ]

    proj_path = tmp_path / "regressions.geolibre.json"
    out_path = tmp_path / "regressions-out.geolibre.json"
    proj_path.write_text(json.dumps(p), encoding="utf-8")

    rep = run_workflow(proj_path, output_path=out_path)
    saved = json.loads(out_path.read_text(encoding="utf-8"))
    by_id = {layer["id"]: layer for layer in saved["layers"]}

    # Filtered ran before simplified and before ordinary model
    assert len(by_id["filtered-roads"]["geojson"]["features"]) == 1
    assert len(by_id["simplified-roads"]["geojson"]["features"]) == 1
    assert len(by_id["simplified-roads"]["geojson"]["features"][0]["geometry"]["coordinates"]) == 2
    # Output node id "b" (1 filtered feature) won over node "a" named "b" (2 features)
    assert len(by_id["mg-layer"]["geojson"]["features"]) == 1
    # Ordinary model read the refreshed 1-feature filtered layer, not stale 2 features
    assert rep.output_feature_count == 1

    # 3. Bivariate _to_strict_finite parity with JS Number(): accepts 0x10, rejects 1_000
    assert proj._to_strict_finite("0x10") == 16.0
    assert proj._to_strict_finite("1_000") is None
    biv = proj.build_bivariate_style(
        [
            {"type": "Feature", "geometry": None, "properties": {"x": "0x10", "y": 1}},
            {"type": "Feature", "geometry": None, "properties": {"x": "abc", "y": 2}},
        ],
        "x",
        "y",
    )
    # Non-numeric string guard uses safe fallback to-number comparison
    assert '["to-number", ["get", "x"], 0]' in json.dumps(biv["colorExpression"])
