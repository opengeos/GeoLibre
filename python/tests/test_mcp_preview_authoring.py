"""Tests for MCP App Phase 4 deliberate authoring integration.

Covers session-bound project write-backs, SHA-256 optimistic concurrency
(`STALE_PROJECT`), strict input validation, and credential preservation on disk.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from geolibre.mcp.network import PreviewNetworkError, PreviewSessions, compute_file_version
from geolibre.mcp.workspace import Workspace

mcp = pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")

from mcp.server.mcpserver.exceptions import ToolError  # noqa: E402

from geolibre.mcp.server import build_server  # noqa: E402

POLYGON_FC = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "id": "poly-1",
            "properties": {"name": "Downtown", "value": 42},
            "geometry": {
                "type": "Polygon",
                "coordinates": [
                    [
                        [-84.0, 35.9],
                        [-83.9, 35.9],
                        [-83.9, 36.0],
                        [-84.0, 36.0],
                        [-84.0, 35.9],
                    ]
                ],
            },
        }
    ],
}


@pytest.fixture
def server(tmp_path: Path):
    return build_server(Workspace([tmp_path]))


def call(server, tool: str, /, **arguments):
    result = asyncio.run(server.call_tool(tool, arguments))
    if result.is_error:
        raise AssertionError(f"{tool} failed: {result.content[0].text}")
    return result.structured_content


def call_error(server, tool: str, /, **arguments) -> str:
    with pytest.raises(ToolError) as excinfo:
        asyncio.run(server.call_tool(tool, arguments))
    return str(excinfo.value)


@pytest.fixture
def project_with_layers(server, tmp_path: Path):
    path = "phase4.geolibre.json"
    call(server, "create_project", path=path, name="Phase 4 Demo", center=[-83.95, 35.95], zoom=10)
    vec = call(
        server,
        "add_geojson_layer",
        path=path,
        name="Districts",
        data=json.dumps(POLYGON_FC),
    )
    wms = call(
        server,
        "add_ogc_layer",
        path=path,
        name="Secret WMS",
        service="wms",
        endpoint="https://maps.example.com/wms?api_key=TOPSECRET999",
        layers="demo:base",
    )
    return {
        "path": path,
        "file": tmp_path / path,
        "vector_id": vec["layerId"],
        "wms_id": wms["layerId"],
    }


def test_phase4_write_tools_are_app_only_and_never_accept_path(server):
    tools = {tool.name: tool for tool in asyncio.run(server.list_tools())}
    for name in ("save_map_preview_state", "apply_map_preview_style"):
        assert name in tools
        meta = tools[name].model_dump(by_alias=True)["_meta"]
        assert meta == {"ui": {"visibility": ["app"]}}
        schema_props = tools[name].input_schema.get("properties", {})
        assert "path" not in schema_props


def test_get_map_preview_returns_sha256_project_version(server, project_with_layers):
    preview = call(server, "get_map_preview", path=project_with_layers["path"])
    expected_sha = compute_file_version(project_with_layers["file"])
    assert preview["projectVersion"] == expected_sha
    assert len(preview["projectVersion"]) == 64


def test_save_map_preview_state_updates_camera_visibility_and_preserves_credentials(
    server, project_with_layers
):
    preview = call(server, "get_map_preview", path=project_with_layers["path"])
    assert "TOPSECRET999" not in json.dumps(preview)

    saved = call(
        server,
        "save_map_preview_state",
        preview_id=preview["previewId"],
        expected_version=preview["projectVersion"],
        map_view={"center": [-83.92, 35.96], "zoom": 13.5, "bearing": 15.0, "pitch": 30.0},
        layer_visibility={project_with_layers["vector_id"]: False},
    )

    assert saved["ok"] is True
    assert saved["projectVersion"] != preview["projectVersion"]
    assert saved["projectVersion"] == compute_file_version(project_with_layers["file"])
    assert saved["mapView"]["center"] == [-83.92, 35.96]
    assert saved["mapView"]["zoom"] == 13.5
    assert saved["mapView"]["bearing"] == 15.0
    assert saved["mapView"]["pitch"] == 30.0
    assert saved["layerVisibility"][project_with_layers["vector_id"]] is False
    assert "TOPSECRET999" not in json.dumps(saved)

    # On-disk project must retain original credentials while persisting the new view/visibility.
    on_disk = json.loads(project_with_layers["file"].read_text(encoding="utf-8"))
    assert on_disk["mapView"]["center"] == [-83.92, 35.96]
    assert on_disk["mapView"]["zoom"] == 13.5
    vec_layer = next(l for l in on_disk["layers"] if l["id"] == project_with_layers["vector_id"])
    wms_layer = next(l for l in on_disk["layers"] if l["id"] == project_with_layers["wms_id"])
    assert vec_layer["visible"] is False
    assert "TOPSECRET999" in json.dumps(wms_layer)

    # A second save using the updated projectVersion succeeds.
    saved2 = call(
        server,
        "save_map_preview_state",
        preview_id=preview["previewId"],
        expected_version=saved["projectVersion"],
        layer_visibility={project_with_layers["vector_id"]: True},
    )
    assert saved2["ok"] is True
    assert saved2["layerVisibility"][project_with_layers["vector_id"]] is True


def test_apply_map_preview_style_updates_vector_and_raster_and_preserves_credentials(
    server, project_with_layers
):
    preview = call(server, "get_map_preview", path=project_with_layers["path"])

    vec_res = call(
        server,
        "apply_map_preview_style",
        preview_id=preview["previewId"],
        expected_version=preview["projectVersion"],
        layer_id=project_with_layers["vector_id"],
        style={
            "opacity": 0.75,
            "fillColor": "#ef4444",
            "fillOpacity": 0.5,
            "strokeColor": "#7f1d1d",
            "strokeWidth": 3.5,
            "strokeOpacity": 0.9,
            "circleRadius": 8,
        },
    )
    assert vec_res["ok"] is True
    assert "TOPSECRET999" not in json.dumps(vec_res)
    assert vec_res["appliedStyle"]["fillColor"] == "#ef4444"
    assert vec_res["appliedStyle"]["opacity"] == 0.75

    # Raster/WMS layer allows opacity update using the updated projectVersion.
    wms_res = call(
        server,
        "apply_map_preview_style",
        preview_id=preview["previewId"],
        expected_version=vec_res["projectVersion"],
        layer_id=project_with_layers["wms_id"],
        style={"opacity": 0.4},
    )
    assert wms_res["ok"] is True
    assert wms_res["layer"]["opacity"] == 0.4
    assert "TOPSECRET999" not in json.dumps(wms_res)

    on_disk = json.loads(project_with_layers["file"].read_text(encoding="utf-8"))
    vec_layer = next(l for l in on_disk["layers"] if l["id"] == project_with_layers["vector_id"])
    wms_layer = next(l for l in on_disk["layers"] if l["id"] == project_with_layers["wms_id"])
    assert vec_layer["opacity"] == 0.75
    assert vec_layer["style"]["fillColor"] == "#ef4444"
    assert vec_layer["style"]["strokeWidth"] == 3.5
    assert vec_layer["style"]["circleRadius"] == 8
    assert wms_layer["opacity"] == 0.4
    assert "TOPSECRET999" in json.dumps(wms_layer)


def test_stale_project_conflict_prevents_overwrite(server, project_with_layers):
    preview = call(server, "get_map_preview", path=project_with_layers["path"])
    original_version = preview["projectVersion"]

    # Simulate an external edit on disk after the preview opened.
    call(server, "set_view", path=project_with_layers["path"], center=[10.0, 20.0], zoom=5)
    external_version = compute_file_version(project_with_layers["file"])
    assert external_version != original_version

    state_conflict = call(
        server,
        "save_map_preview_state",
        preview_id=preview["previewId"],
        expected_version=original_version,
        map_view={"center": [-80.0, 30.0], "zoom": 12},
    )
    assert state_conflict["ok"] is False
    assert state_conflict["code"] == "STALE_PROJECT"
    assert state_conflict["currentVersion"] == external_version
    assert "changed on disk" in state_conflict["error"]

    style_conflict = call(
        server,
        "apply_map_preview_style",
        preview_id=preview["previewId"],
        expected_version=original_version,
        layer_id=project_with_layers["vector_id"],
        style={"fillColor": "#00ff00"},
    )
    assert style_conflict["ok"] is False
    assert style_conflict["code"] == "STALE_PROJECT"
    assert style_conflict["currentVersion"] == external_version

    # External edit must remain untouched on disk.
    on_disk = json.loads(project_with_layers["file"].read_text(encoding="utf-8"))
    assert on_disk["mapView"]["center"] == [10.0, 20.0]
    assert on_disk["mapView"]["zoom"] == 5


def test_session_authorization_rejects_unknown_closed_expired_and_unbound(
    server, project_with_layers
):
    preview = call(server, "get_map_preview", path=project_with_layers["path"])

    assert "Unknown or expired" in call_error(
        server,
        "save_map_preview_state",
        preview_id="not-a-session",
        expected_version=preview["projectVersion"],
        map_view={"zoom": 8},
    )

    call(server, "close_map_preview", preview_id=preview["previewId"])
    assert "Unknown or expired" in call_error(
        server,
        "apply_map_preview_style",
        preview_id=preview["previewId"],
        expected_version=preview["projectVersion"],
        layer_id=project_with_layers["vector_id"],
        style={"opacity": 0.5},
    )

    # Unit-test PreviewSessions expiry and unbound session directly with a deterministic clock.
    now = [100.0]
    sessions = PreviewSessions(clock=lambda: now[0])
    unbound_id = sessions.create()
    with pytest.raises(PreviewNetworkError, match="not bound"):
        sessions.authorize_project_write(unbound_id)

    bound_id = sessions.create(project_path=project_with_layers["file"])
    assert sessions.authorize_project_write(bound_id) == project_with_layers["file"].resolve()
    now[0] += 31 * 60
    with pytest.raises(PreviewNetworkError, match="Unknown or expired"):
        sessions.authorize_project_write(bound_id)


def test_write_back_validation_rejects_malicious_and_invalid_inputs(server, project_with_layers):
    preview = call(server, "get_map_preview", path=project_with_layers["path"])
    pid = preview["previewId"]
    ver = preview["projectVersion"]
    vec_id = project_with_layers["vector_id"]
    wms_id = project_with_layers["wms_id"]

    # Must provide at least one of map_view or layer_visibility.
    assert "map_view" in call_error(
        server, "save_map_preview_state", preview_id=pid, expected_version=ver
    )

    # Reject unknown map_view keys and out-of-range / non-finite / bool values.
    assert "Unsupported map_view keys" in call_error(
        server,
        "save_map_preview_state",
        preview_id=pid,
        expected_version=ver,
        map_view={"zoom": 10, "basemapStyleUrl": "https://evil.example/style.json"},
    )
    assert "between 0.0 and 24.0" in call_error(
        server,
        "save_map_preview_state",
        preview_id=pid,
        expected_version=ver,
        map_view={"zoom": 30},
    )
    assert "between -90.0 and 90.0" in call_error(
        server,
        "save_map_preview_state",
        preview_id=pid,
        expected_version=ver,
        map_view={"center": [0, 95]},
    )
    assert "finite number" in call_error(
        server,
        "save_map_preview_state",
        preview_id=pid,
        expected_version=ver,
        map_view={"zoom": True},
    )

    # Reject unknown layer id or display name alias in layer_visibility.
    assert "Unknown layer id" in call_error(
        server,
        "save_map_preview_state",
        preview_id=pid,
        expected_version=ver,
        layer_visibility={"Districts": False},
    )

    # Reject URL injection or arbitrary source mutation in style.
    assert "Unsupported preview style keys" in call_error(
        server,
        "apply_map_preview_style",
        preview_id=pid,
        expected_version=ver,
        layer_id=vec_id,
        style={"url": "https://evil.example/data.geojson"},
    )
    assert "valid hex, rgb(), or hsl()" in call_error(
        server,
        "apply_map_preview_style",
        preview_id=pid,
        expected_version=ver,
        layer_id=vec_id,
        style={"fillColor": "url(https://evil.example/x.png)"},
    )
    assert "between 0.0 and 1.0" in call_error(
        server,
        "apply_map_preview_style",
        preview_id=pid,
        expected_version=ver,
        layer_id=vec_id,
        style={"opacity": 1.5},
    )

    # Reject vector-only paint keys on a WMS raster layer.
    assert "supports only opacity" in call_error(
        server,
        "apply_map_preview_style",
        preview_id=pid,
        expected_version=ver,
        layer_id=wms_id,
        style={"fillColor": "#ff0000"},
    )

    # Reject display name instead of exact layer id.
    assert "Unknown layer id" in call_error(
        server,
        "apply_map_preview_style",
        preview_id=pid,
        expected_version=ver,
        layer_id="Districts",
        style={"opacity": 0.5},
    )
