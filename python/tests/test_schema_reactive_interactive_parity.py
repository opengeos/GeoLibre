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
    from mcp.server.mcpserver.exceptions import ToolError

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

    # Verify the bound `buf_km=5.0` override actually expanded the buffer vs `buf_km=1.0`.
    out_small = tmp_path / "dag-out-small.geolibre.json"
    run_workflow(proj_path, output_path=out_small, params={"min_pop": 200000, "buf_km": 1.0})
    small_saved = json.loads(out_small.read_text(encoding="utf-8"))
    small_by_id = {layer["id"]: layer for layer in small_saved["layers"]}
    small_ring = small_by_id["model-out"]["geojson"]["features"][0]["geometry"]["coordinates"][0]
    big_ring = model_feats[0]["geometry"]["coordinates"][0]
    small_span = max(pt[0] for pt in small_ring) - min(pt[0] for pt in small_ring)
    big_span = max(pt[0] for pt in big_ring) - min(pt[0] for pt in big_ring)
    assert big_span > small_span * 3.0

    # Output project remains valid under validate_project.
    assert validate_project(out_path).passed is True


def test_reactive_sql_query_duckdb_and_sqlite_fallback_parity() -> None:
    import warnings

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

    # SQLite assertions always run unconditionally.
    in_sqlite, out_sqlite = _execute_sql_query_derivation(
        "derived",
        derivation,
        all_layers=[cities, derived],
        effective_params=params,
        app_params_by_id=app_params,
        prefer_duckdb=False,
    )
    assert in_sqlite == 4
    assert [f["properties"]["name"] for f in out_sqlite] == ["Nashville", "Knoxville"]
    assert out_sqlite[0]["geometry"]["type"] == "Point"

    # Cross-engine parity check requires DuckDB to actually be installed (no silent fallback).
    pytest.importorskip("duckdb")
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        in_duck, out_duck = _execute_sql_query_derivation(
            "derived",
            derivation,
            all_layers=[cities, derived],
            effective_params=params,
            app_params_by_id=app_params,
            prefer_duckdb=True,
        )
    assert not any("sqlite3 fallback" in str(w.message) for w in caught)
    assert in_duck == in_sqlite == 4
    assert out_duck == out_sqlite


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
    pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")
    from geolibre.mcp.server import build_server
    from geolibre.mcp.workspace import Workspace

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

    # SQLite path runs unconditionally; DuckDB path is tested separately when installed.
    engines_to_test = [False]
    try:
        import duckdb  # type: ignore[import-untyped]  # noqa: F401

        engines_to_test.append(True)
    except ImportError:
        pass

    for prefer_duckdb in engines_to_test:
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
        "parameters": {"layer": "filtered-roads", "tolerance": 0.01, "preserveTopology": False},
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
    s_ord_summaries = [s for s in rep.steps_executed if s.step_id == "s-ord"]
    assert len(s_ord_summaries) == 1
    assert s_ord_summaries[0].input_count == 1
    assert s_ord_summaries[0].output_count == 1
    assert rep.output_feature_count == 1

    # 3. Bivariate _to_strict_finite parity with JS Number(): accepts 0x10, rejects 1_000 & overflow
    assert proj._to_strict_finite("0x10") == 16.0
    assert proj._to_strict_finite("1_000") is None
    assert proj._to_strict_finite("0x" + "f" * 256) is None
    biv = proj.build_bivariate_style(
        [
            {"type": "Feature", "geometry": None, "properties": {"x": "0x10", "y": 1}},
            {"type": "Feature", "geometry": None, "properties": {"x": "abc", "y": 2}},
            {"type": "Feature", "geometry": None, "properties": {"x": "0x" + "f" * 256, "y": 3}},
        ],
        "x",
        "y",
    )
    # Non-numeric string guard uses safe fallback to-number comparison
    assert '["to-number", ["get", "x"], 0]' in json.dumps(biv["colorExpression"])


def test_sql_security_parsing_and_geometry_projection_regressions(
    tmp_path: Path,
) -> None:
    from geolibre.cli._reactive import (
        _execute_sql_query_derivation,
        _extract_sql_relation_names,
        _validate_readonly_sql,
    )

    # 1. Dollar-quoted multi-statement SQL injection is rejected
    with pytest.raises(ValueError, match="single SELECT statement"):
        _validate_readonly_sql(
            "SELECT $$'$$; SET enable_external_access = true; SELECT * FROM read_csv('/etc/passwd')"
        )
    with pytest.raises(ValueError, match="Unterminated dollar-quoted"):
        _validate_readonly_sql("SELECT $tag$unterminated")

    # 2. Parenthesized JOINs, comma-after-JOIN, and CTE shadowing
    assert _extract_sql_relation_names("SELECT a.id FROM (a JOIN b ON a.id = b.id)") == {"a", "b"}
    assert _extract_sql_relation_names("SELECT c.id FROM a JOIN b ON a.id = b.id, c") == {
        "a",
        "b",
        "c",
    }
    assert _extract_sql_relation_names("WITH b AS (SELECT 2 AS id) SELECT * FROM b") == set()

    # 3. Case-insensitive property lookup + collision-free generated geom col + projections
    fc_mixed_case = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"Name": "First", "geom": "note", "__geolibre_geom": "also-user"},
                "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
            },
            {
                "type": "Feature",
                "properties": {"name": "Second", "geom": "note2", "__geolibre_geom": "also-user2"},
                "geometry": {"type": "Point", "coordinates": [3.0, 4.0]},
            },
        ],
    }
    fc_b = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"tag": "B"},
                "geometry": {"type": "Point", "coordinates": [9.0, 10.0]},
            }
        ],
    }
    la = proj.geojson_layer("a", fc_mixed_case)
    la["id"] = "a"
    lb = proj.geojson_layer("b", fc_b)
    lb["id"] = "b"

    # Case-insensitive property lookup preserves both rows without dropping "Second" to NULL
    _, rows_all = _execute_sql_query_derivation(
        "q1",
        {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT * FROM a"},
        all_layers=[la],
        effective_params={},
        app_params_by_id={},
        prefer_duckdb=False,
    )
    assert [r["properties"]["Name"] for r in rows_all] == ["First", "Second"]
    assert rows_all[0]["properties"]["geom"] == "note"
    assert rows_all[0]["properties"]["__geolibre_geom"] == "also-user"
    assert rows_all[0]["geometry"] == {"type": "Point", "coordinates": [1.0, 2.0]}

    # SELECT geom AS geometry FROM b decodes Point geometry
    _, rows_alias = _execute_sql_query_derivation(
        "q2",
        {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT geom AS geometry FROM b"},
        all_layers=[lb],
        effective_params={},
        app_params_by_id={},
        prefer_duckdb=False,
    )
    assert rows_alias[0]["geometry"] == {"type": "Point", "coordinates": [9.0, 10.0]}
    assert "geometry" not in rows_alias[0]["properties"]

    # SELECT a.geom FROM a CROSS JOIN b preserves user attribute a.geom ("note")
    _, rows_cross = _execute_sql_query_derivation(
        "q3",
        {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT a.geom FROM a CROSS JOIN b"},
        all_layers=[la, lb],
        effective_params={},
        app_params_by_id={},
        prefer_duckdb=False,
    )
    assert rows_cross[0]["properties"]["geom"] == "note"
    assert rows_cross[0]["geometry"] is None

    # 4. CTE shadowing another derived layer does not trigger a false dependency cycle
    p = proj.build_empty_project("CTE No False Cycle")
    da = proj.geojson_layer("a", {"type": "FeatureCollection", "features": []})
    da["id"] = "a"
    da["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "WITH b AS (SELECT 2 AS id) SELECT * FROM b",
    }
    db = proj.geojson_layer("b", {"type": "FeatureCollection", "features": []})
    db["id"] = "b"
    db["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "SELECT id FROM a",
    }
    p["layers"] = [db, da]
    p_path = tmp_path / "cte-dag.geolibre.json"
    p_out = tmp_path / "cte-dag-out.geolibre.json"
    p_path.write_text(json.dumps(p), encoding="utf-8")
    rep = run_workflow(p_path, output_path=p_out)
    assert [r["layer_id"] for r in rep.derived_layers_executed] == ["a", "b"]
    saved = json.loads(p_out.read_text(encoding="utf-8"))
    by_id = {layer["id"]: layer for layer in saved["layers"]}
    assert by_id["b"]["geojson"]["features"][0]["properties"]["id"] == 2


def test_clip_boundary_simplify_iterative_and_topology_regressions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from geolibre.cli._reactive import _clip_features
    from geolibre.cli.run import _execute_step

    # Force no-Shapely fallback paths
    monkeypatch.setitem(sys.modules, "shapely", None)
    monkeypatch.setitem(sys.modules, "shapely.geometry", None)
    monkeypatch.setitem(sys.modules, "shapely.ops", None)
    monkeypatch.setitem(sys.modules, "shapely.errors", None)

    # 1. No-Shapely clip keeps exterior and hole boundary points, excludes strict hole interior
    poly_with_hole = {
        "type": "Polygon",
        "coordinates": [
            [[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0], [0.0, 0.0]],
            [[3.0, 3.0], [7.0, 3.0], [7.0, 7.0], [3.0, 7.0], [3.0, 3.0]],
        ],
    }
    pts = [
        {
            "type": "Feature",
            "properties": {"id": "left"},
            "geometry": {"type": "Point", "coordinates": [0.0, 5.0]},
        },
        {
            "type": "Feature",
            "properties": {"id": "right"},
            "geometry": {"type": "Point", "coordinates": [10.0, 5.0]},
        },
        {
            "type": "Feature",
            "properties": {"id": "hole_edge"},
            "geometry": {"type": "Point", "coordinates": [3.0, 5.0]},
        },
        {
            "type": "Feature",
            "properties": {"id": "hole_in"},
            "geometry": {"type": "Point", "coordinates": [5.0, 5.0]},
        },
        {
            "type": "Feature",
            "properties": {"id": "outside"},
            "geometry": {"type": "Point", "coordinates": [12.0, 5.0]},
        },
    ]
    clipped = _clip_features(
        pts, [{"type": "Feature", "geometry": poly_with_hole, "properties": {}}]
    )
    assert [f["properties"]["id"] for f in clipped] == ["left", "right", "hole_edge"]

    # 2. Simplify default tolerance matches 0.01 (drops 0.005 midpoint offset), retains explicit 0
    mid_line = [
        {
            "type": "Feature",
            "properties": {},
            "geometry": {
                "type": "LineString",
                "coordinates": [[0.0, 0.0], [0.5, 0.005], [1.0, 0.0]],
            },
        }
    ]
    # Without shapely, positive-tolerance line simplify with preserveTopology=True raises
    with pytest.raises(RuntimeError, match="geolibre\\[vector\\]"):
        _execute_step("simplify", mid_line, {})
    assert (
        len(
            _execute_step("simplify", mid_line, {"preserveTopology": False})[0]["geometry"][
                "coordinates"
            ]
        )
        == 2
    )
    assert (
        len(_execute_step("simplify", mid_line, {"tolerance": 0})[0]["geometry"]["coordinates"])
        == 3
    )

    # 3. Iterative DP handles 1,500-vertex zigzag without hitting Python recursion limit
    long_line = [
        {
            "type": "Feature",
            "properties": {},
            "geometry": {
                "type": "LineString",
                "coordinates": [[i / 1024.0, (i % 2) / 1024.0] for i in range(1500)],
            },
        }
    ]
    simplified_long = _execute_step(
        "simplify", long_line, {"tolerance": 0.0002, "preserveTopology": False}
    )
    assert len(simplified_long[0]["geometry"]["coordinates"]) == 1500

    # 4. Polygon simplify without shapely requires shapely when preserveTopology=True
    poly_feat = [{"type": "Feature", "properties": {}, "geometry": poly_with_hole}]
    with pytest.raises(RuntimeError, match="geolibre\\[vector\\]"):
        _execute_step("simplify", poly_feat, {"tolerance": 1.0})
    # Explicit preserveTopology=False succeeds with fallback
    out_poly = _execute_step("simplify", poly_feat, {"tolerance": 0.1, "preserveTopology": False})
    assert out_poly[0]["geometry"]["type"] == "Polygon"


def test_unified_scheduling_edge_precedence_node_override_and_quick_filter_coercion(
    tmp_path: Path,
) -> None:
    # 1. Ordinary model producing "Intermediate" runs BEFORE derived layer consuming it,
    #    and tool node incoming edge overrides stale saved `parameters.layer` self-ref.
    p = proj.build_empty_project("Unified Schedule")
    roads = proj.geojson_layer("Roads", CITIES_FC)
    roads["id"] = "roads"
    derived = proj.geojson_layer("DerivedConsumer", {"type": "FeatureCollection", "features": []})
    derived["id"] = "derived-consumer"
    derived["derivation"] = {"kind": "model-graph", "modelId": "m-consumer"}
    p["layers"] = [derived, roads]
    p["models"] = [
        {
            "id": "m-producer",
            "name": "Producer",
            "graph": {
                "nodes": [
                    {"id": "in1", "kind": "input", "layerId": "roads"},
                    {
                        "id": "f1",
                        "kind": "tool",
                        "toolId": "filter",
                        "parameters": {"field": "pop", "operator": ">=", "value": 200000},
                    },
                    {"id": "out1", "kind": "output", "name": "Intermediate"},
                ],
                "edges": [
                    {"id": "e1", "from": "in1", "fromPort": "out", "to": "f1", "toPort": "input"},
                    {"id": "e2", "from": "f1", "fromPort": "out", "to": "out1", "toPort": "in"},
                ],
            },
        },
        {
            "id": "m-consumer",
            "name": "Consumer",
            "graph": {
                "nodes": [
                    {"id": "in2", "kind": "input", "layerId": "Intermediate"},
                    {
                        "id": "f2",
                        "kind": "tool",
                        "toolId": "filter",
                        # Stale self-ref layer parameter is ignored because edge e3 supplies input
                        "parameters": {
                            "layer": "derived-consumer",
                            "field": "pop",
                            "operator": ">=",
                            "value": 500000,
                        },
                    },
                    {"id": "out2", "kind": "output", "name": "FinalOut"},
                ],
                "edges": [
                    {"id": "e3", "from": "in2", "fromPort": "out", "to": "f2", "toPort": "input"},
                    {"id": "e4", "from": "f2", "fromPort": "out", "to": "out2", "toPort": "in"},
                ],
            },
        },
    ]
    p_path = tmp_path / "unified.geolibre.json"
    p_out = tmp_path / "unified-out.geolibre.json"
    p_path.write_text(json.dumps(p), encoding="utf-8")
    rep = run_workflow(p_path, output_path=p_out)
    assert [s.step_id for s in rep.steps_executed] == ["f1", "derivation:derived-consumer"]
    saved = json.loads(p_out.read_text(encoding="utf-8"))
    by_id = {layer["id"]: layer for layer in saved["layers"]}
    assert [f["properties"]["name"] for f in by_id["derived-consumer"]["geojson"]["features"]] == [
        "Nashville"
    ]

    # 2. Implicit default input refreshed when first populated layer is derived,
    #    and --param <inputNodeId>=<layer> override works on a claimed model-graph.
    p2 = proj.build_empty_project("Implicit Refresh")
    first_derived = proj.geojson_layer("FirstDerived", CITIES_FC)
    first_derived["id"] = "first-derived"
    first_derived["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "src-cities", "field": "pop", "operator": ">=", "value": 500000},
    }
    src = proj.geojson_layer("SrcCities", CITIES_FC)
    src["id"] = "src-cities"
    claimed = proj.geojson_layer("ClaimedOut", {"type": "FeatureCollection", "features": []})
    claimed["id"] = "claimed-out"
    claimed["derivation"] = {"kind": "model-graph", "modelId": "m-override"}
    p2["layers"] = [first_derived, src, claimed]
    p2["models"] = [
        {
            "id": "m-override",
            "name": "OverrideGraph",
            "graph": {
                "nodes": [
                    {"id": "in_node", "kind": "input"},
                    {"id": "t_id", "kind": "tool", "toolId": "centroids"},
                    {"id": "o_id", "kind": "output", "name": "Out"},
                ],
                "edges": [
                    {
                        "id": "e1",
                        "from": "in_node",
                        "fromPort": "out",
                        "to": "t_id",
                        "toPort": "input",
                    },
                    {"id": "e2", "from": "t_id", "fromPort": "out", "to": "o_id", "toPort": "in"},
                ],
            },
        },
        {
            "id": "m-linear",
            "name": "ImplicitLinear",
            "steps": [{"id": "s-implicit", "toolId": "centroids"}],
        },
    ]
    p2_path = tmp_path / "implicit.geolibre.json"
    p2_path.write_text(json.dumps(p2), encoding="utf-8")
    rep2 = run_workflow(p2_path, params={"in_node": "src-cities"})
    s_imp = [s for s in rep2.steps_executed if s.step_id == "s-implicit"]
    assert len(s_imp) == 1
    # Refreshed first-derived has 1 feature (Nashville), not stale 4 features
    assert s_imp[0].input_count == 1

    # 3. Ambiguous named outputs across two claimed models remain ambiguous for downstream models
    p3 = proj.build_empty_project("Ambiguous Claimed Outputs")
    src3 = proj.geojson_layer("Src", CITIES_FC)
    src3["id"] = "src"
    d1 = proj.geojson_layer("D1", {"type": "FeatureCollection", "features": []})
    d1["id"] = "d1"
    d1["derivation"] = {"kind": "model-graph", "modelId": "m1"}
    d2 = proj.geojson_layer("D2", {"type": "FeatureCollection", "features": []})
    d2["id"] = "d2"
    d2["derivation"] = {"kind": "model-graph", "modelId": "m2"}
    p3["layers"] = [src3, d1, d2]
    p3["models"] = [
        {
            "id": "m1",
            "graph": {
                "nodes": [
                    {"id": "i1", "kind": "input", "layerId": "src"},
                    {"id": "o1", "kind": "output", "name": "SharedName"},
                ],
                "edges": [
                    {"id": "e1", "from": "i1", "fromPort": "out", "to": "o1", "toPort": "in"}
                ],
            },
        },
        {
            "id": "m2",
            "graph": {
                "nodes": [
                    {"id": "i2", "kind": "input", "layerId": "src"},
                    {"id": "o2", "kind": "output", "name": "SharedName"},
                ],
                "edges": [
                    {"id": "e2", "from": "i2", "fromPort": "out", "to": "o2", "toPort": "in"}
                ],
            },
        },
        {
            "id": "m3",
            "steps": [{"id": "s3", "toolId": "centroids", "parameters": {"layer": "SharedName"}}],
        },
    ]
    p3_path = tmp_path / "ambig-claimed.geolibre.json"
    p3_path.write_text(json.dumps(p3), encoding="utf-8")
    with pytest.raises(ValueError, match="ambiguous layer name 'SharedName'"):
        run_workflow(p3_path)

    # 4. coerce_quick_filter accepts app-produced range records with inactive values/text fields
    app_range = {
        "id": "qf-app",
        "field": "pop",
        "kind": "range",
        "values": [],
        "text": "",
        "min": 10,
        "max": 500,
    }
    normalized = proj.coerce_quick_filter(app_range)
    assert normalized == {
        "id": "qf-app",
        "field": "pop",
        "kind": "range",
        "min": 10.0,
        "max": 500.0,
    }


def test_sql_query_derivation_duckdb_engine() -> None:
    duckdb = pytest.importorskip("duckdb")
    from geolibre.cli._reactive import _execute_sql_query_derivation, _execute_sql_with_duckdb

    feats = [
        {
            "type": "Feature",
            "properties": {"name": "A", "geometry": "custom-label"},
            "geometry": {"type": "Point", "coordinates": [-83.9, 35.9]},
        }
    ]
    out = _execute_sql_with_duckdb("SELECT * FROM pts", [("pts", feats)])
    assert out[0]["properties"]["geometry"] == "custom-label"
    assert out[0]["geometry"] == {"type": "Point", "coordinates": [-83.9, 35.9]}
    out_alias = _execute_sql_with_duckdb("SELECT geom AS geometry FROM pts", [("pts", feats)])
    assert out_alias[0]["geometry"] == {"type": "Point", "coordinates": [-83.9, 35.9]}
    assert "geometry" not in out_alias[0]["properties"]

    # Positive control through _execute_sql_query_derivation confirms dispatch reaches DuckDB
    l_pts = proj.geojson_layer("pts", {"type": "FeatureCollection", "features": feats})
    l_pts["id"] = "pts"
    in_c, ok_out = _execute_sql_query_derivation(
        "ok-duckdb",
        {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT name FROM pts"},
        all_layers=[l_pts],
        effective_params={},
        app_params_by_id={},
        prefer_duckdb=True,
    )
    assert in_c == 1 and ok_out[0]["properties"]["name"] == "A"

    # Single-statement external file read must fail with DuckDB permission/external-access error
    with pytest.raises(duckdb.PermissionException, match=r"(?i)external|permission|disabled"):
        _execute_sql_query_derivation(
            "ext-read",
            {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT * FROM glob('/*')"},
            all_layers=[],
            effective_params={},
            app_params_by_id={},
            prefer_duckdb=True,
        )

    # Authoritative DuckDB statement-type check rejects DML hidden behind nested block comments
    with pytest.raises(ValueError, match="single SELECT statement"):
        _execute_sql_with_duckdb(
            "WITH a AS (SELECT 1) /* /* */ ' */ DELETE FROM pts WHERE 1=1 OR ' SELECT 1 '",
            [("pts", feats)],
        )


def test_cycle3_security_limits_dedup_parsing_and_coverage(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import datetime
    import decimal

    from geolibre.cli._reactive import (
        _clip_features,
        _execute_sql_query_derivation,
        _execute_sql_with_sqlite,
        _extract_sql_relation_names,
        _extract_top_level_select_and_from,
        _normalize_sql_scalar,
        _resolve_sql_geometry_column_index,
        _validate_readonly_sql,
        interpolate_sql_parameters,
    )
    from geolibre.cli.run import _execute_step

    # 1. WITH ... DML / modifying CTE statements are rejected
    for bad_sql in (
        "WITH x AS (SELECT 1) DELETE FROM cities",
        "WITH x AS (SELECT 1) INSERT INTO cities VALUES (1)",
        "WITH x AS (SELECT 1) UPDATE cities SET pop = 0",
        "WITH x AS (DELETE FROM cities RETURNING *) SELECT * FROM x",
        "WITH RECURSIVE x(n) AS (SELECT 1) DELETE FROM cities",
        "WITH 123 AS (SELECT 1) SELECT 1",
        "WITH x BAD (SELECT 1) SELECT 1",
        "WITH x AS NOT MATERIALIZED SELECT 1",
    ):
        with pytest.raises(ValueError, match="read-only SELECT/WITH"):
            _validate_readonly_sql(bad_sql)

    # Valid multi-CTE with column list and NOT MATERIALIZED passes
    assert _validate_readonly_sql(
        "WITH a(x) AS NOT MATERIALIZED (SELECT 1), b AS (SELECT x FROM a) SELECT * FROM b"
    ).startswith("WITH")

    # 2. Unbounded recursive CTE aborts cleanly under SQLite operation budget
    with pytest.raises(TimeoutError, match="operation budget"):
        _execute_sql_with_sqlite(
            "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT n FROM r",
            [],
            max_steps=5,
        )

    # 3. Duplicate output column names are deduplicated (name, name_1) instead of overwritten
    fa = [{"type": "Feature", "properties": {"name": "Alpha"}, "geometry": None}]
    fb = [{"type": "Feature", "properties": {"name": "Beta"}, "geometry": None}]
    dup_out = _execute_sql_with_sqlite(
        "SELECT a.name, b.name FROM a CROSS JOIN b",
        [("a", fa), ("b", fb)],
    )
    assert dup_out[0]["properties"] == {"name": "Alpha", "name_1": "Beta"}

    # 4. SQL relation extraction & projection edge cases (quoted idents, subqueries, USING,
    #    EXTRACT(... FROM ...), table.*, DISTINCT, ST_AsGeoJSON, CTE fallback)
    assert _extract_sql_relation_names(
        "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r), "
        'c AS NOT MATERIALIZED (SELECT * FROM "my_tbl") '
        "SELECT DISTINCT EXTRACT(YEAR FROM d), s.* FROM (SELECT * FROM inner_t) sub "
        "JOIN main.outer_t AS o USING (id), tail_t"
    ) == {"my_tbl", "inner_t", "outer_t", "tail_t"}

    items, from_tbls, alias_map = _extract_top_level_select_and_from(
        'SELECT DISTINCT c.*, ST_AsGeoJSON(c.geom) AS geometry FROM (cities AS c JOIN "extra" e '
        "USING (id)) WHERE c.pop > 1"
    )
    assert len(items) == 2
    assert from_tbls == ["cities", "extra"]
    assert alias_map["c"] == "cities"
    assert alias_map["e"] == "extra"

    schemas = {
        "cities": (["name", "geom"], "geom"),
        "extra": (["tag", "geom"], "geom"),
    }
    assert (
        _resolve_sql_geometry_column_index("SELECT c.* FROM cities AS c", ["name", "geom"], schemas)
        == 1
    )
    assert (
        _resolve_sql_geometry_column_index(
            "SELECT ST_AsGeoJSON(geom) AS geometry FROM cities", ["geometry"], schemas
        )
        == 0
    )
    assert (
        _resolve_sql_geometry_column_index(
            "WITH cte AS (SELECT * FROM cities) SELECT * FROM cte", ["name", "geom"], schemas
        )
        == 1
    )

    # 5. Scalar normalization & SQL parameter interpolation coverage
    assert _normalize_sql_scalar(decimal.Decimal("1.5")) == 1.5
    assert _normalize_sql_scalar(datetime.date(2025, 1, 2)) == "2025-01-02"
    assert _normalize_sql_scalar(b"abc") == "abc"
    interp = interpolate_sql_parameters(
        "SELECT '{{keep}}' AS s, {{flag}}, {{neg}}, {{none_v}}, {{dr.start}}, {{dr.end}}, "
        "{{aoi_v}} -- {{ignored}}",
        {
            "flag": True,
            "neg": -5,
            "none_v": None,
            "dr": ["2024-01-01", "2024-12-31"],
            "aoi_v": None,
        },
        {
            "dr": {"id": "dr", "type": "date-range"},
            "aoi_v": {"id": "aoi_v", "type": "aoi"},
        },
    )
    assert "'{{keep}}'" in interp
    assert "TRUE" in interp
    assert "(-5)" in interp
    assert "NULL" in interp
    assert "'2024-01-01'" in interp and "'2024-12-31'" in interp

    # 6. preserveTopology string parsing ("false" -> False, None -> True) + MultiLine/MultiPolygon
    monkeypatch.setitem(sys.modules, "shapely", None)
    monkeypatch.setitem(sys.modules, "shapely.geometry", None)
    monkeypatch.setitem(sys.modules, "shapely.ops", None)
    monkeypatch.setitem(sys.modules, "shapely.errors", None)

    mpoly = {
        "type": "MultiPolygon",
        "coordinates": [[[[0.0, 0.0], [10.0, 0.0], [10.0, 10.0], [0.0, 10.0], [0.0, 0.0]]]],
    }
    mline = {
        "type": "MultiLineString",
        "coordinates": [[[0.0, 0.0], [0.5, 0.005], [1.0, 0.0]]],
    }
    assert (
        _execute_step(
            "simplify",
            [{"type": "Feature", "geometry": mpoly, "properties": {}}],
            {"preserveTopology": "false"},
        )[0]["geometry"]["type"]
        == "MultiPolygon"
    )
    with pytest.raises(RuntimeError, match="geolibre\\[vector\\]"):
        _execute_step(
            "simplify",
            [{"type": "Feature", "geometry": mpoly, "properties": {}}],
            {"preserveTopology": None},
        )
    assert (
        len(
            _execute_step(
                "simplify",
                [{"type": "Feature", "geometry": mline, "properties": {}}],
                {"preserveTopology": False},
            )[0]["geometry"]["coordinates"][0]
        )
        == 2
    )
    clipped_mp = _clip_features(
        [
            {
                "type": "Feature",
                "properties": {},
                "geometry": {"type": "Point", "coordinates": [5.0, 5.0]},
            }
        ],
        [{"type": "Feature", "properties": {}, "geometry": mpoly}],
    )
    assert len(clipped_mp) == 1

    # 7. Multiple independent leaf derived layers emit a UserWarning when no ordinary models exist
    p_warn = proj.build_empty_project("Two Leaves")
    base = proj.geojson_layer("Base", CITIES_FC)
    base["id"] = "base"
    leaf1 = proj.geojson_layer("Leaf1", {"type": "FeatureCollection", "features": []})
    leaf1["id"] = "leaf1"
    leaf1["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "base", "field": "pop", "operator": ">=", "value": 500000},
    }
    leaf2 = proj.geojson_layer("Leaf2", {"type": "FeatureCollection", "features": []})
    leaf2["id"] = "leaf2"
    leaf2["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "base", "field": "pop", "operator": "<", "value": 500000},
    }
    p_warn["layers"] = [base, leaf1, leaf2]
    pw_path = tmp_path / "two-leaves.geolibre.json"
    pw_path.write_text(json.dumps(p_warn), encoding="utf-8")
    with pytest.warns(UserWarning, match="multiple independent derived layers"):
        run_workflow(pw_path)

    # 8. set_layer_derivation(..., kind=None) rejects extra spec args instead of silently wiping
    p_auth = proj.build_empty_project("Auth Guard")
    p_auth["layers"].append(proj.geojson_layer("Pts", CITIES_FC))
    with pytest.raises(ValueError, match="kind=None"):
        authoring.set_layer_derivation(p_auth, "Pts", tool_id="buffer")
    with pytest.raises(ValueError, match="kind=None"):
        authoring.set_layer_derivation(p_auth, "Pts", engine="sqlite")
    with pytest.raises(ValueError, match="kind=None"):
        authoring.set_layer_derivation(p_auth, "Pts", auto_update=False)

    # 9. _to_strict_finite rejects signed/whitespace prefixed numbers matching JS Number()
    for bad in ("0x-1", "0x+1", "0x 1", "0b-1", "0o+7"):
        assert proj._to_strict_finite(bad) is None

    # 10. SQL derivation error validation branches
    with pytest.raises(ValueError, match="unsupported engine"):
        _execute_sql_query_derivation(
            "bad-eng",
            {"kind": "sql-query", "engine": "postgres", "sql": "SELECT 1"},
            all_layers=[],
            effective_params={},
            app_params_by_id={},
        )
    with pytest.raises(ValueError, match="sqlite3 fallback"):
        _execute_sql_query_derivation(
            "bad-sql",
            {"kind": "sql-query", "engine": "duckdb", "sql": "SELECT * FROM nonexistent_tbl"},
            all_layers=[],
            effective_params={},
            app_params_by_id={},
            prefer_duckdb=False,
        )


def test_interactive_and_reactive_validation_coverage(tmp_path: Path) -> None:
    from geolibre.cli._reactive import _resolve_derivation_model

    # QuickFilter validation branches in interactive.py
    with pytest.raises(ValueError):
        proj.quick_filter("x", "range", min_value=True)  # bool bound rejected
    with pytest.raises(ValueError):
        proj.quick_filter("x", "range", min_value=float("nan"))
    with pytest.raises(ValueError):
        proj.quick_filter("x", "date", start=123)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.quick_filter("x", "date", start="2024-99-99")
    with pytest.raises(ValueError):
        proj.quick_filter("x", "categorical", filter_id="   ")
    with pytest.raises(ValueError):
        proj.quick_filter("x", "categorical", values="not-a-list")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.quick_filter("x", "categorical", values=[float("inf")])
    with pytest.raises(ValueError):
        proj.quick_filter("x", "categorical", values=[{"bad": 1}])  # type: ignore[list-item]
    with pytest.raises(ValueError):
        proj.quick_filter("x", "categorical", include_blank="yes")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.quick_filter("x", "text", text=42)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.coerce_quick_filter("not-a-dict")  # type: ignore[arg-type]
    # Categorical bool + finite int values
    qf_cat = proj.quick_filter("flag", "categorical", values=[True, 1, "a"], include_blank=True)
    assert qf_cat["values"] == [True, 1, "a"]
    assert qf_cat["includeBlank"] is True

    # Layer derivation validation branches in interactive.py
    with pytest.raises(ValueError):
        proj.layer_derivation("vector-tool", tool_id="   ")
    with pytest.raises(ValueError):
        proj.layer_derivation("vector-tool", tool_id="buffer", parameters="bad")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.layer_derivation("vector-tool", tool_id="buffer", parameter_bindings="bad")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.layer_derivation("vector-tool", tool_id="buffer", parameter_bindings={"": "p"})
    with pytest.raises(ValueError):
        proj.layer_derivation("sql-query", sql="   ")
    with pytest.raises(ValueError):
        proj.layer_derivation("sql-query", sql="SELECT 1", upstream_layer_ids="bad")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.layer_derivation("sql-query", sql="SELECT 1", parameter_ids="bad")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        proj.layer_derivation("model-graph", model_id="   ")
    with pytest.raises(ValueError):
        proj.layer_derivation("model-graph", model_id="m1", output_node_id="   ")
    with pytest.raises(ValueError):
        proj.layer_derivation("vector-tool", tool_id="buffer", auto_update="yes")  # type: ignore[arg-type]

    # Bivariate style edge branches in interactive.py
    assert proj._to_strict_finite(float("nan")) is None
    assert proj._to_strict_finite({"bad": 1}) is None
    assert proj._compute_bivariate_breaks([], 3, "quantile") == [1 / 3, 2 / 3]
    assert proj._compute_bivariate_breaks([5.0, 5.0], 3, "quantile") == [5.0, 5.0]
    with pytest.raises(ValueError):
        proj.build_bivariate_style([], "", "y")
    with pytest.raises(ValueError):
        proj.build_bivariate_style([], "x", "")
    with pytest.raises(ValueError):
        proj.build_bivariate_style([], "x", "y", method="jenks")
    with pytest.raises(ValueError):
        proj.build_bivariate_style([], "x", "y", grid_size=4)
    with pytest.raises(ValueError):
        proj.build_bivariate_style([], "x", "y", palette="unknown-palette")
    with pytest.raises(ValueError):
        proj.build_bivariate_style([], "x", "y", missing_color="  ")

    # Reactive multi-layer merge (`layers` list) + overlay layer ref clip + model error guards
    p = proj.build_empty_project("MultiAndOverlay")
    a = proj.geojson_layer("A", CITIES_FC)
    a["id"] = "a"
    b = proj.geojson_layer("B", CITIES_FC)
    b["id"] = "b"
    mask = proj.geojson_layer(
        "Mask",
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {}}],
        },
    )
    mask["id"] = "mask"
    merged = proj.geojson_layer("Merged", {"type": "FeatureCollection", "features": []})
    merged["id"] = "merged"
    merged["derivation"] = {
        "kind": "vector-tool",
        "toolId": "merge",
        "parameters": {"layers": ["a", "b"]},
    }
    clipped = proj.geojson_layer("Clipped", {"type": "FeatureCollection", "features": []})
    clipped["id"] = "clipped"
    clipped["derivation"] = {
        "kind": "vector-tool",
        "toolId": "clip",
        "parameters": {"layer": "merged", "overlay": "mask"},
    }
    p["layers"] = [clipped, merged, a, b, mask]
    pp = tmp_path / "multi-overlay.geolibre.json"
    pp.write_text(json.dumps(p), encoding="utf-8")
    rep = run_workflow(pp)
    assert [r["layer_id"] for r in rep.derived_layers_executed] == ["merged", "clipped"]
    assert rep.derived_layers_executed[0]["output_count"] == 8

    with pytest.raises(ValueError, match="missing 'modelId'"):
        _resolve_derivation_model("l1", {"kind": "model-graph"}, {})
    with pytest.raises(ValueError, match="unknown model"):
        _resolve_derivation_model("l1", {"kind": "model-graph", "modelId": "missing"}, {})
    with pytest.raises(ValueError, match="no valid graph"):
        _resolve_derivation_model(
            "l1", {"kind": "model-graph", "modelId": "m1"}, {"m1": {"id": "m1"}}
        )


def test_cycle4_edge_cases_schema_clip_intersection_simplify_and_keys(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import datetime

    from geolibre.cli._reactive import (
        _execute_sql_with_sqlite,
        _extract_sql_relation_names,
        _normalize_sql_scalar,
        _validate_readonly_sql,
    )
    from geolibre.cli.run import _execute_step

    # 1. validate_project flags unredacted credentials inside layer.derivation.sql
    p_cred = proj.build_empty_project("Cred Check")
    l_cred = proj.geojson_layer("L", CITIES_FC)
    l_cred["id"] = "l1"
    p_cred["layers"].append(l_cred)
    authoring.set_layer_derivation(
        p_cred,
        "l1",
        "sql-query",
        sql="SELECT * FROM read_parquet('https://host/a.parquet?token=secret123')",
    )
    cred_path = tmp_path / "cred-deriv.geolibre.json"
    cred_path.write_text(json.dumps(p_cred), encoding="utf-8")
    vrep = validate_project(cred_path)
    assert not vrep.passed
    assert any(e.code == "credential_leak" and "derivation" in e.message for e in vrep.errors)

    # 2. Dollar-quote matcher does not fire inside an identifier (token boundary required)
    with pytest.raises(ValueError, match="single SELECT statement"):
        _validate_readonly_sql("SELECT x$y$ FROM t; DELETE FROM t --$y$")

    # 3. Schema-qualified table bypasses CTE shadowing (`WITH b AS (...) SELECT v FROM main.b`)
    assert _extract_sql_relation_names("WITH b AS (SELECT 2 AS v) SELECT v FROM main.b") == {"b"}

    # 4. datetime.time normalizes to ISO string
    assert _normalize_sql_scalar(datetime.time(12, 34, 56)) == "12:34:56"

    # 5. CTE projecting user property named `__geolibre_geom` does not discard it as geometry
    user_glg = [
        {
            "type": "Feature",
            "properties": {"__geolibre_geom": "label"},
            "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
        }
    ]
    cte_out = _execute_sql_with_sqlite(
        "WITH c AS (SELECT __geolibre_geom FROM a) SELECT * FROM c",
        [("a", user_glg)],
    )
    assert cte_out[0]["properties"]["__geolibre_geom"] == "label"
    assert cte_out[0]["geometry"] is None

    # 6. Empty upstream filter preserves column schema for downstream SQL derivation
    p_empty = proj.build_empty_project("Empty Filter SQL")
    src_e = proj.geojson_layer("Cities", CITIES_FC)
    src_e["id"] = "cities"
    filt_e = proj.geojson_layer("Filtered", CITIES_FC)
    filt_e["id"] = "filtered"
    filt_e["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "cities", "field": "pop", "operator": ">=", "value": 99_000_000},
    }
    sql_e = proj.geojson_layer("SqlOut", {"type": "FeatureCollection", "features": []})
    sql_e["id"] = "sql-out"
    sql_e["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "SELECT name FROM filtered",
    }
    p_empty["layers"] = [src_e, filt_e, sql_e]
    pe_path = tmp_path / "empty-sql.geolibre.json"
    pe_out = tmp_path / "empty-sql-out.geolibre.json"
    pe_path.write_text(json.dumps(p_empty), encoding="utf-8")
    run_workflow(pe_path, output_path=pe_out)
    saved_e = json.loads(pe_out.read_text(encoding="utf-8"))
    by_id_e = {layer["id"]: layer for layer in saved_e["layers"]}
    assert by_id_e["sql-out"]["geojson"]["features"] == []

    # 7. Clip without overlay and without cleared AOI binding raises ValueError
    p_bad_clip = proj.build_empty_project("Missing Overlay")
    p_bad_clip["layers"] = [
        src_e,
        {
            **proj.geojson_layer("BadClip", {"type": "FeatureCollection", "features": []}),
            "id": "bad-clip",
            "derivation": {
                "kind": "vector-tool",
                "toolId": "clip",
                "parameters": {"layer": "cities"},
            },
        },
    ]
    pbc_path = tmp_path / "bad-clip.geolibre.json"
    pbc_path.write_text(json.dumps(p_bad_clip), encoding="utf-8")
    with pytest.raises(ValueError, match="requires an 'overlay'"):
        run_workflow(pbc_path)

    # 8. Headless intersection derivation works and merges overlay properties
    p_inter = proj.build_empty_project("Intersection")
    mask_l = proj.geojson_layer(
        "Mask",
        {
            "type": "FeatureCollection",
            "features": [
                {"type": "Feature", "geometry": AOI_EAST_TN, "properties": {"zone": "EastTN"}}
            ],
        },
    )
    mask_l["id"] = "mask"
    inter_l = proj.geojson_layer("Inter", {"type": "FeatureCollection", "features": []})
    inter_l["id"] = "inter"
    inter_l["derivation"] = {
        "kind": "vector-tool",
        "toolId": "intersection",
        "parameters": {"layer": "cities", "overlay": "mask"},
    }
    p_inter["layers"] = [src_e, mask_l, inter_l]
    pi_path = tmp_path / "inter.geolibre.json"
    pi_out = tmp_path / "inter-out.geolibre.json"
    pi_path.write_text(json.dumps(p_inter), encoding="utf-8")
    run_workflow(pi_path, output_path=pi_out)
    saved_i = json.loads(pi_out.read_text(encoding="utf-8"))
    by_id_i = {layer["id"]: layer for layer in saved_i["layers"]}
    inter_feats = by_id_i["inter"]["geojson"]["features"]
    assert len(inter_feats) == 1
    assert inter_feats[0]["properties"]["zone"] == "EastTN"

    # 9. Later ordinary model with duplicate output name does not cycle an earlier consumer,
    #    and to_node/from_node edge keys are recognized during planning
    p_ord = proj.build_empty_project("Duplicate Later Output")
    d_unrel = proj.geojson_layer("Unrel", {"type": "FeatureCollection", "features": []})
    d_unrel["id"] = "unrel"
    d_unrel["derivation"] = {
        "kind": "vector-tool",
        "toolId": "filter",
        "parameters": {"layer": "cities", "field": "pop", "operator": ">", "value": 0},
    }
    p_ord["layers"] = [src_e, d_unrel]
    p_ord["models"] = [
        {
            "id": "m-c",
            "graph": {
                "nodes": [
                    {"id": "i1", "kind": "input", "layerId": "cities"},
                    {"id": "o1", "kind": "output", "name": "Intermediate"},
                ],
                "edges": [{"id": "e1", "from_node": "i1", "to_node": "o1"}],
            },
        },
        {
            "id": "m-a",
            "graph": {
                "nodes": [
                    {"id": "i2", "kind": "input", "layerId": "Intermediate"},
                    {"id": "o2", "kind": "output", "name": "Consumed"},
                ],
                "edges": [{"id": "e2", "from_node": "i2", "to_node": "o2"}],
            },
        },
        {
            "id": "m-b",
            "graph": {
                "nodes": [
                    {"id": "i3", "kind": "input", "layerId": "cities"},
                    {"id": "o3", "kind": "output", "name": "Intermediate"},
                ],
                "edges": [{"id": "e3", "from_node": "i3", "to_node": "o3"}],
            },
        },
    ]
    po_path = tmp_path / "dup-later.geolibre.json"
    po_path.write_text(json.dumps(p_ord), encoding="utf-8")
    run_workflow(po_path)

    # 10. Simplify -> bounding-box chaining (tuple coords normalized to lists),
    #     boolean tolerance rejection, and clamped segment distance on reversing lines
    with pytest.raises(ValueError, match="numeric tolerance"):
        _execute_step("simplify", [], {"tolerance": True})

    line_feats = [
        {
            "type": "Feature",
            "properties": {},
            "geometry": {"type": "LineString", "coordinates": [[0.0, 0.0], [0.5, 0.0], [1.0, 0.0]]},
        }
    ]
    simp = _execute_step("simplify", line_feats, {"tolerance": 0.1, "preserveTopology": False})
    bbox = _execute_step("bounding-box", simp, {})
    assert len(bbox) == 1

    # Buffer -> bounding-box chaining normalizes Shapely tuple coordinates to lists
    buf = _execute_step("buffer", CITIES_FC["features"][:1], {"distance": 1000, "units": "meters"})
    buf_bbox = _execute_step("bounding-box", buf, {})
    assert len(buf_bbox) == 1

    # Reversing collinear line keeps vertex beyond replacement segment (no-Shapely path)
    monkeypatch.setitem(sys.modules, "shapely", None)
    monkeypatch.setitem(sys.modules, "shapely.geometry", None)
    monkeypatch.setitem(sys.modules, "shapely.errors", None)
    rev_line = [
        {
            "type": "Feature",
            "properties": {},
            "geometry": {"type": "LineString", "coordinates": [[0.0, 0.0], [2.0, 0.0], [1.0, 0.0]]},
        }
    ]
    rev_out = _execute_step("simplify", rev_line, {"tolerance": 0.1, "preserveTopology": False})
    assert len(rev_out[0]["geometry"]["coordinates"]) == 3

    # No-Shapely intersection fallback merges properties with desktop `_right` naming
    from geolibre.cli._reactive import _intersect_features

    inter_fb = _intersect_features(
        CITIES_FC["features"],
        [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {"name": "ov", "zone": "ETN"}}],
    )
    assert len(inter_fb) == 1
    assert inter_fb[0]["properties"]["zone"] == "ETN"
    assert inter_fb[0]["properties"]["name_right"] == "ov"
    with pytest.raises(RuntimeError, match="geolibre\\[vector\\]"):
        _intersect_features(
            [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {}}],
            [{"type": "Feature", "geometry": AOI_EAST_TN, "properties": {}}],
        )

    # 11. Preserve literal whitespace-padded property keys in quick_filter & build_bivariate_style
    #     and include finiteness guard in MapLibre expression (rejecting "Infinity"/"1e400")
    qf_sp = proj.quick_filter(" x ", "categorical", values=[5])
    assert qf_sp["field"] == " x "
    biv_sp = proj.build_bivariate_style(
        [{"type": "Feature", "geometry": None, "properties": {" x ": 10, " y ": 20}}],
        " x ",
        " y ",
    )
    assert biv_sp["bivariate"]["xField"] == " x "
    assert biv_sp["bivariate"]["yField"] == " y "
    assert '["-", ["to-number", ["get", " x "], 0]' in json.dumps(biv_sp["colorExpression"])

    # 12. Date-range parameter without .start/.end raises ValueError
    with pytest.raises(ValueError, match="\\.start"):
        interpolate_sql_parameters(
            "SELECT {{dr}}",
            {"dr": ["2024-01-01", "2024-12-31"]},
            {"dr": {"id": "dr", "type": "date-range"}},
        )

    # 13. Empty intersection preserves overlay columns (including `_right` collisions) for SQL
    p_empty_inter = proj.build_empty_project("Empty Intersection SQL")
    far_mask = proj.geojson_layer(
        "FarMask",
        {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0], [0.0, 0.0]]
                        ],
                    },
                    "properties": {"name": "Far", "zone": "EmptyZone"},
                }
            ],
        },
    )
    far_mask["id"] = "far-mask"
    empty_inter = proj.geojson_layer("EmptyInter", {"type": "FeatureCollection", "features": []})
    empty_inter["id"] = "empty-inter"
    empty_inter["derivation"] = {
        "kind": "vector-tool",
        "toolId": "intersection",
        "parameters": {"layer": "cities", "overlay": "far-mask"},
    }
    sql_after_inter = proj.geojson_layer(
        "SqlAfterInter", {"type": "FeatureCollection", "features": []}
    )
    sql_after_inter["id"] = "sql-after-inter"
    sql_after_inter["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "SELECT name, zone, name_right FROM emptyinter",
    }
    p_empty_inter["layers"] = [src_e, far_mask, empty_inter, sql_after_inter]
    pei_path = tmp_path / "empty-inter.geolibre.json"
    pei_out = tmp_path / "empty-inter-out.geolibre.json"
    pei_path.write_text(json.dumps(p_empty_inter), encoding="utf-8")
    run_workflow(pei_path, output_path=pei_out)
    saved_ei = json.loads(pei_out.read_text(encoding="utf-8"))
    by_id_ei = {layer["id"]: layer for layer in saved_ei["layers"]}
    assert by_id_ei["sql-after-inter"]["geojson"]["features"] == []

    # 14. Cycle 6 regressions:
    # (a) Overflowing integer range bound raises ValueError
    with pytest.raises(ValueError, match="finite number"):
        proj.quick_filter("x", "range", min_value=10**309)

    # (b) Bivariate expression includes digit check rejecting whitespace-only strings (" ")
    assert '["in", "0", ["get", " x "]]' in json.dumps(biv_sp["colorExpression"])

    # (c) CTE projecting literal 'label' AS geom preserves it as a property
    lit_geom = _execute_sql_with_sqlite(
        "WITH c AS (SELECT 'label' AS geom FROM pts) SELECT * FROM c",
        [("pts", CITIES_FC["features"][:1])],
    )
    assert lit_geom[0]["properties"]["geom"] == "label"
    assert lit_geom[0]["geometry"] is None

    # (d) No-Shapely intersection rejects non-polygon overlay geometries (e.g. Point)
    with pytest.raises(RuntimeError, match="geolibre\\[vector\\]"):
        _intersect_features(CITIES_FC["features"][:1], CITIES_FC["features"][:1])

    # (e) Partial intersection preserves disjoint overlay columns + empty SQL preserves columns
    #     + source layer with only metadata.embeddedGeoJSON feeds derivations
    #     + claimed model-graph reports applied parameters in RunReport.model_parameters
    p_c6 = proj.build_empty_project("Cycle 6")
    emb_src = {
        "id": "emb-src",
        "name": "EmbCities",
        "type": "geojson",
        "visible": True,
        "opacity": 1.0,
        "style": dict(proj.DEFAULT_LAYER_STYLE),
        "metadata": {"embeddedGeoJSON": json.loads(json.dumps(CITIES_FC))},
    }
    ov_partial = proj.geojson_layer(
        "OvPartial",
        {
            "type": "FeatureCollection",
            "features": [
                {"type": "Feature", "geometry": AOI_EAST_TN, "properties": {"klass": "match"}},
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0], [0.0, 0.0]]
                        ],
                    },
                    "properties": {"disjoint_col": "far"},
                },
            ],
        },
    )
    ov_partial["id"] = "ov-partial"
    inter_p = proj.geojson_layer("InterP", {"type": "FeatureCollection", "features": []})
    inter_p["id"] = "inter-p"
    inter_p["derivation"] = {
        "kind": "vector-tool",
        "toolId": "intersection",
        "parameters": {"layer": "emb-src", "overlay": "ov-partial"},
    }
    sql_empty1 = proj.geojson_layer("SqlEmpty1", {"type": "FeatureCollection", "features": []})
    sql_empty1["id"] = "sql-empty-1"
    sql_empty1["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "SELECT name, disjoint_col FROM interp WHERE 1 = 0",
    }
    sql_empty2 = proj.geojson_layer("SqlEmpty2", {"type": "FeatureCollection", "features": []})
    sql_empty2["id"] = "sql-empty-2"
    sql_empty2["derivation"] = {
        "kind": "sql-query",
        "engine": "duckdb",
        "sql": "SELECT name, disjoint_col FROM sqlempty1",
    }
    claimed_g = proj.geojson_layer("ClaimedG", {"type": "FeatureCollection", "features": []})
    claimed_g["id"] = "claimed-g"
    claimed_g["derivation"] = {"kind": "model-graph", "modelId": "m-claimed-p"}
    p_c6["layers"] = [emb_src, ov_partial, inter_p, sql_empty1, sql_empty2, claimed_g]
    p_c6["models"] = [
        {
            "id": "m-ord-a",
            "graph": {
                "nodes": [
                    {"id": "ia", "kind": "input", "layerId": "emb-src"},
                    {"id": "oa", "kind": "output", "name": "InterMed"},
                ],
                "edges": [{"id": "ea", "from": "ia", "to": "oa"}],
            },
        },
        {
            "id": "m-ord-b",
            "graph": {
                "nodes": [
                    {"id": "ib", "kind": "input", "layerId": "InterMed"},
                    {"id": "ob", "kind": "output", "name": "Ready"},
                ],
                "edges": [{"id": "eb", "from": "ib", "to": "ob"}],
            },
        },
        {
            "id": "m-claimed-p",
            "parameters": {"min_pop": 500000},
            "graph": {
                "nodes": [
                    {"id": "ic", "kind": "input", "layerId": "Ready"},
                    {
                        "id": "fc",
                        "kind": "tool",
                        "toolId": "filter",
                        "parameters": {
                            "field": "pop",
                            "operator": ">=",
                            "value": "$param:min_pop",
                        },
                    },
                    {"id": "oc", "kind": "output", "name": "InterMed"},
                ],
                "edges": [
                    {"id": "ec1", "from": "ic", "to": "fc"},
                    {"id": "ec2", "from": "fc", "to": "oc"},
                ],
            },
        },
    ]
    pc6_path = tmp_path / "cycle6.geolibre.json"
    pc6_out = tmp_path / "cycle6-out.geolibre.json"
    pc6_path.write_text(json.dumps(p_c6), encoding="utf-8")
    rep_c6 = run_workflow(pc6_path, output_path=pc6_out)
    assert rep_c6.model_parameters["derivation:claimed-g"]["min_pop"] == 500000
    saved_c6 = json.loads(pc6_out.read_text(encoding="utf-8"))
    by_id_c6 = {layer["id"]: layer for layer in saved_c6["layers"]}
    assert len(by_id_c6["inter-p"]["geojson"]["features"]) == 1
    assert by_id_c6["sql-empty-2"]["geojson"]["features"] == []
    assert len(by_id_c6["claimed-g"]["geojson"]["features"]) == 1

    # 15. Final edge-case regressions (overflowing categorical/bivariate ints, fullwidth digits,
    #     large-span bivariate breaks, float grid_size, unset declared appParameter in model-graph)
    with pytest.raises(ValueError, match="non-finite"):
        proj.quick_filter("x", "categorical", values=[10**309])
    assert proj._to_strict_finite(10**309) is None
    assert proj._to_strict_finite("１２") is None
    with pytest.raises(ValueError, match="grid_size must be 3 or 4"):
        proj.build_bivariate_style([], "x", "y", grid_size=3.0)  # type: ignore[arg-type]
    big_biv = proj.build_bivariate_style(
        [
            {"type": "Feature", "geometry": None, "properties": {"x": -1e308, "y": 1}},
            {"type": "Feature", "geometry": None, "properties": {"x": 1e308, "y": 2}},
            {"type": "Feature", "geometry": None, "properties": {"x": 10**309, "y": 3}},
        ],
        "x",
        "y",
        method="equal-interval",
    )
    assert all(
        isinstance(v, float) and v == v and abs(v) < float("inf")
        for v in big_biv["bivariate"]["xBreaks"]
    )
    json.dumps(big_biv, allow_nan=False)

    from geolibre.cli._reactive import _apply_model_graph_bindings

    g_unbound = {"nodes": [{"id": "n1", "kind": "tool", "parameters": {}}], "edges": []}
    gp = _apply_model_graph_bindings(
        g_unbound,
        {"n1.overlay": "unset_aoi"},
        {},
        "d1",
        app_params_by_id={"unset_aoi": {"id": "unset_aoi", "type": "aoi"}},
    )
    assert g_unbound["nodes"][0]["parameters"]["overlay"] is None
    assert isinstance(gp, dict)

    # 16. Bivariate _to_strict_finite parity with MapLibre style-spec evaluation
    assert proj._to_strict_finite(" 0 ") == 0.0
    assert proj._to_strict_finite("0x10") == 16.0
    for bad in ("", "   ", "abc", "Infinity", "1e400", "1_000", True, None):
        assert proj._to_strict_finite(bad) is None

    # 17. Reject .start/.end subfield on scalar/non-pair params + DuckDB memory limit validation
    from geolibre.cli._reactive import _resolve_duckdb_memory_limit

    with pytest.raises(ValueError, match="not a \\[start, end\\] pair"):
        interpolate_sql_parameters("SELECT {{min_pop.start}}", {"min_pop": 100}, {})
    with pytest.raises(ValueError, match="not a \\[start, end\\] pair"):
        interpolate_sql_parameters(
            "SELECT {{aoi.end}}",
            {"aoi": {"type": "Polygon", "coordinates": []}},
            {"aoi": {"id": "aoi", "type": "aoi"}},
        )
    monkeypatch.delenv("GEOLIBRE_SQL_MEMORY_LIMIT", raising=False)
    assert _resolve_duckdb_memory_limit() == "256MB"
    monkeypatch.setenv("GEOLIBRE_SQL_MEMORY_LIMIT", "512MB")
    assert _resolve_duckdb_memory_limit() == "512MB"
    monkeypatch.setenv("GEOLIBRE_SQL_MEMORY_LIMIT", "256MB'; DROP TABLE x; --")
    with pytest.raises(ValueError, match="Invalid GEOLIBRE_SQL_MEMORY_LIMIT"):
        _resolve_duckdb_memory_limit()
    monkeypatch.delenv("GEOLIBRE_SQL_MEMORY_LIMIT", raising=False)
