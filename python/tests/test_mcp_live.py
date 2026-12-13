"""Tests for the MCP server's live desktop relay client.

The HTTP tests speak to a loopback fake of ``/geolibre/relay``. They do not
need GeoLibre Desktop or the optional ``mcp`` SDK. The tool test skips
without the SDK, matching ``test_mcp_server.py``.
"""

from __future__ import annotations

import importlib.util
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from geolibre.mcp.live import DESKTOP_PORT, LiveError, discover, require


def test_timeout_policy_matches_the_backend_protocol():
    """Catch drift between independently installed relay and client packages."""
    from geolibre.mcp import live

    path = (
        Path(__file__).resolve().parents[2]
        / "backend/geolibre_server/geolibre_server/relay_protocol.py"
    )
    if not path.exists():
        pytest.skip("monorepo sources not available")
    spec = importlib.util.spec_from_file_location("relay_timeout_policy", path)
    protocol = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(protocol)
    assert live.METHOD_TIMEOUT_SECONDS == protocol.METHOD_RESULT_TIMEOUT_SECONDS
    assert live.DEFAULT_TIMEOUT_SECONDS == protocol.DEFAULT_RESULT_TIMEOUT_SECONDS
    assert live.MIN_TIMEOUT_SECONDS == protocol.MIN_RESULT_TIMEOUT_SECONDS
    assert live.MAX_TIMEOUT_SECONDS == protocol.MAX_RESULT_TIMEOUT_SECONDS


class _RelayServer:
    """A loopback stand-in for the desktop Jupyter relay."""

    def __init__(self) -> None:
        self.paths: list[str] = []
        self.authorization: str | None = None
        self.body: dict = {}
        self.bodies: list[dict] = []
        self.response: dict = {"delivered": 1, "ok": True, "value": "layer-1"}
        self.status_code = 200
        self.redirect_to: str | None = None
        server = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 - stdlib handler name
                self._handle()

            def do_POST(self) -> None:  # noqa: N802 - stdlib handler name
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length else b""
                server.body = json.loads(raw.decode("utf-8")) if raw else {}
                server.bodies.append(server.body)
                self._handle()

            def _handle(self) -> None:
                server.paths.append(self.path.split("?", 1)[0])
                server.authorization = self.headers.get("Authorization")
                if server.redirect_to:
                    self.send_response(302)
                    self.send_header("Location", server.redirect_to)
                    self.end_headers()
                    return
                encoded = json.dumps(server.response).encode("utf-8")
                self.send_response(server.status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, format: str, *args: object) -> None:
                return

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._httpd.server_address[1]
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._httpd.shutdown()
        self._thread.join(timeout=5)
        self._httpd.server_close()


@pytest.fixture(autouse=True)
def _no_real_sidecar_relay(tmp_path, monkeypatch):
    """Keep a sidecar relay running on this machine out of discovery."""
    monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(tmp_path / "no-sidecar-relay.json"))


@pytest.fixture
def relay_server():
    server = _RelayServer()
    yield server
    server.close()


def _connection_file(directory: Path, **overrides: object) -> None:
    payload = {
        "url": f"http://127.0.0.1:{DESKTOP_PORT}/",
        "token": "secret",
        "port": DESKTOP_PORT,
        "pid": os.getpid(),
        "root_dir": "/tmp/geolibre/runtime/notebooks",
    }
    payload.update(overrides)
    (directory / "jpserver-1.json").write_text(json.dumps(payload), encoding="utf-8")


def test_discover_reads_a_desktop_connection_file(tmp_path, monkeypatch):
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    _connection_file(tmp_path)
    relay = discover()
    assert relay is not None
    assert relay.redacted_url == f"http://127.0.0.1:{DESKTOP_PORT}/geolibre/relay"
    assert relay.token == "secret"
    assert "secret" not in relay.redacted_url


def test_discover_skips_another_jupyter_and_a_dead_pid(tmp_path, monkeypatch):
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    _connection_file(tmp_path, port=8888, pid=os.getpid())
    assert discover() is None
    _connection_file(tmp_path, pid=2**22)
    assert discover() is None


def test_explicit_url_must_be_loopback(monkeypatch):
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", "https://example.com/geolibre/relay")
    with pytest.raises(LiveError, match="loopback"):
        discover()


def test_command_posts_to_the_relay_and_returns_the_value(relay_server, monkeypatch):
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    monkeypatch.setenv("GEOLIBRE_RELAY_TOKEN", "secret")
    value = require().call("listLayers")
    assert value == "layer-1"
    assert relay_server.paths == ["/geolibre/relay/command"]
    assert relay_server.authorization == "token secret"
    assert relay_server.body["method"] == "listLayers"
    assert relay_server.body["requestId"]


def test_zero_listeners_is_a_live_error(relay_server, monkeypatch):
    relay_server.response = {"delivered": 0}
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    monkeypatch.setenv("GEOLIBRE_RELAY_TOKEN", "secret")
    with pytest.raises(LiveError, match="Jupyter Notebook"):
        require().call("flyTo", {"zoom": 4})


def test_redirect_is_not_followed(relay_server, monkeypatch):
    relay_server.redirect_to = f"http://127.0.0.1:{relay_server.port}/evil"
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}/geolibre/relay")
    monkeypatch.setenv("GEOLIBRE_RELAY_TOKEN", "secret")
    with pytest.raises(LiveError, match="redirect"):
        require().listeners()
    assert relay_server.paths == ["/geolibre/relay/status"]


def test_live_fly_to_tool_reports_a_missing_window(tmp_path, monkeypatch):
    pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")
    import asyncio

    from mcp.server.mcpserver.exceptions import ToolError

    from geolibre.mcp.server import build_server
    from geolibre.mcp.workspace import Workspace

    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    server = build_server(Workspace([tmp_path]))
    with pytest.raises(ToolError, match="Jupyter Notebook"):
        asyncio.run(server.call_tool("live_fly_to", {"lng": 72.5, "lat": 23.0, "zoom": 11}))


def test_environment_proxy_is_bypassed(relay_server, monkeypatch):
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.delenv("no_proxy", raising=False)
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    monkeypatch.setenv("GEOLIBRE_RELAY_TOKEN", "secret")
    assert require().call("listLayers") == "layer-1"
    assert relay_server.authorization == "token secret"


def test_live_set_opacity_rejects_out_of_range_values(tmp_path, monkeypatch):
    pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")
    import asyncio

    from mcp.server.mcpserver.exceptions import ToolError

    from geolibre.mcp.server import build_server
    from geolibre.mcp.workspace import Workspace

    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    server = build_server(Workspace([tmp_path]))
    with pytest.raises(ToolError, match="between 0 and 1"):
        asyncio.run(server.call_tool("live_set_opacity", {"layer_id": "a", "opacity": 1.5}))


def _live_server(tmp_path):
    """Build an MCP server for the live tool tests (skips without the SDK)."""
    pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")
    from geolibre.mcp.server import build_server
    from geolibre.mcp.workspace import Workspace

    return build_server(Workspace([tmp_path]))


def _capture_live_calls(monkeypatch):
    """Replace live relay discovery with an in-process command recorder."""
    calls = []

    class Relay:
        def call(self, method, params=None, **_kwargs):
            calls.append((method, params))
            return None

    monkeypatch.setattr("geolibre.mcp._live_tools.live.require", lambda: Relay())
    return calls


def test_live_list_algorithms_filters_by_query(relay_server, monkeypatch, tmp_path):
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": [
            {"id": "buffer", "name": "Buffer", "group": "Geometry", "description": ""},
            {"id": "centroid", "name": "Centroids", "group": "Geometry", "description": ""},
        ],
    }
    result = asyncio.run(server.call_tool("live_list_algorithms", {"query": "BUFF"}))
    assert [item["id"] for item in result.structured_content["result"]] == ["buffer"]
    assert relay_server.body["method"] == "listAlgorithms"


def test_live_run_algorithm_sends_the_parameters(relay_server, monkeypatch, tmp_path):
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": {"logs": ["done"], "resultLayerIds": ["out-1"]},
    }
    result = asyncio.run(
        server.call_tool(
            "live_run_algorithm",
            {"algorithm_id": "buffer", "parameters": {"layer": "a", "distance": 100}},
        )
    )
    assert result.structured_content == {"logs": ["done"], "resultLayerIds": ["out-1"]}
    assert relay_server.body["method"] == "runAlgorithm"
    assert relay_server.body["params"] == {
        "id": "buffer",
        "params": {"layer": "a", "distance": 100},
    }


def test_live_run_algorithm_reports_a_slow_run(relay_server, monkeypatch, tmp_path):
    import asyncio

    server = _live_server(tmp_path)
    from mcp.server.mcpserver.exceptions import ToolError

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.status_code = 504
    relay_server.response = {"message": "GeoLibre did not return a result in time."}
    with pytest.raises(ToolError, match="may still be running"):
        asyncio.run(server.call_tool("live_run_algorithm", {"algorithm_id": "buffer"}))


def test_live_list_plugins_returns_the_app_listing(relay_server, monkeypatch, tmp_path):
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    plugins = [
        {"id": "rndt", "name": "RNDT", "active": True, "tools": [{"name": "search"}]},
        {"id": "other", "name": "Other", "active": False, "tools": []},
    ]
    relay_server.response = {"delivered": 1, "ok": True, "value": plugins}
    result = asyncio.run(server.call_tool("live_list_plugins", {}))
    assert result.structured_content == {"result": plugins}
    assert relay_server.body["method"] == "listPlugins"


def test_live_set_plugin_active_waits_for_activation(relay_server, monkeypatch, tmp_path):
    """Activation gets its own wait: the 5 s default is too short for a lazy plugin."""
    import asyncio

    server = _live_server(tmp_path)
    from geolibre.mcp.server import PLUGIN_ACTIVATION_TIMEOUT_SECONDS

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {"delivered": 1, "ok": True, "value": True}
    result = asyncio.run(
        server.call_tool("live_set_plugin_active", {"plugin_id": "rndt", "active": True})
    )
    assert result.structured_content == {"result": True}
    assert relay_server.body["method"] == "setPluginActive"
    assert relay_server.body["params"] == {"pluginId": "rndt", "active": True}
    assert relay_server.body["timeoutSeconds"] == PLUGIN_ACTIVATION_TIMEOUT_SECONDS
    assert PLUGIN_ACTIVATION_TIMEOUT_SECONDS > 5


def test_live_set_plugin_active_reports_a_slow_activation(relay_server, monkeypatch, tmp_path):
    """A timed-out activation may still finish in the app, and the error says so."""
    import asyncio

    server = _live_server(tmp_path)
    from mcp.server.mcpserver.exceptions import ToolError

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.status_code = 504
    relay_server.response = {"message": "GeoLibre did not return a result in time."}
    with pytest.raises(ToolError, match="may still be running"):
        asyncio.run(
            server.call_tool("live_set_plugin_active", {"plugin_id": "rndt", "active": True})
        )


def test_live_call_plugin_tool_sends_the_call(relay_server, monkeypatch, tmp_path):
    import asyncio

    server = _live_server(tmp_path)
    from geolibre.mcp.server import PLUGIN_TOOL_TIMEOUT_SECONDS

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {"delivered": 1, "ok": True, "value": [{"id": "r1"}, {"id": "r2"}]}
    result = asyncio.run(
        server.call_tool(
            "live_call_plugin_tool",
            {"plugin_id": "rndt", "tool": "search", "arguments": {"text": "alberi"}},
        )
    )
    # One structured result, whatever the tool returned: a list stays one list.
    assert result.structured_content == {
        "pluginId": "rndt",
        "tool": "search",
        "result": [{"id": "r1"}, {"id": "r2"}],
    }
    assert [body["method"] for body in relay_server.bodies] == ["callPluginTool"]
    params = relay_server.body["params"]
    assert params["pluginId"] == "rndt"
    assert params["tool"] == "search"
    assert params["arguments"] == {"text": "alberi"}
    assert isinstance(params["token"], str) and params["token"]
    assert relay_server.body["timeoutSeconds"] == PLUGIN_TOOL_TIMEOUT_SECONDS


def test_live_call_plugin_tool_cancels_in_the_app_on_a_relay_error(
    relay_server, monkeypatch, tmp_path
):
    """A timed-out call may still be running in the app, so its token is cancelled."""
    import asyncio

    server = _live_server(tmp_path)
    from mcp.server.mcpserver.exceptions import ToolError

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.status_code = 504
    relay_server.response = {"message": "GeoLibre did not return a result in time."}
    with pytest.raises(ToolError, match="in time"):
        asyncio.run(
            server.call_tool(
                "live_call_plugin_tool",
                {"plugin_id": "rndt", "tool": "search"},
            )
        )
    call, cancel = relay_server.bodies
    assert call["params"]["arguments"] == {}
    assert call["method"] == "callPluginTool"
    assert cancel["method"] == "cancelPluginTool"
    assert cancel["params"] == {"token": call["params"]["token"]}


def test_live_call_plugin_tool_cancels_after_an_error_reply(relay_server, monkeypatch, tmp_path):
    """The relay returns the first window's answer, so another may still be running."""
    import asyncio

    server = _live_server(tmp_path)
    from mcp.server.mcpserver.exceptions import ToolError

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {"delivered": 2, "ok": False, "error": "Inactive plugin"}
    with pytest.raises(ToolError, match="Inactive plugin"):
        asyncio.run(
            server.call_tool(
                "live_call_plugin_tool",
                {"plugin_id": "rndt", "tool": "search"},
            )
        )
    call, cancel = relay_server.bodies
    assert cancel["method"] == "cancelPluginTool"
    assert cancel["params"] == {"token": call["params"]["token"]}


def test_live_call_plugin_tool_forwards_cancellation(monkeypatch, tmp_path):
    """Cancelling the MCP call sends cancelPluginTool with the running call's token."""
    import asyncio

    from geolibre.mcp import live

    server = _live_server(tmp_path)
    started = threading.Event()
    stopped = threading.Event()
    calls: list[tuple[str, dict]] = []

    class FakeRelay:
        def call(self, method, params=None, **kwargs):
            calls.append((method, params))
            if method == "callPluginTool":
                started.set()
                stopped.wait(5)
                return None
            stopped.set()
            return True

    monkeypatch.setattr(live, "require", lambda: FakeRelay())

    async def run() -> None:
        job = asyncio.create_task(
            server.call_tool(
                "live_call_plugin_tool",
                {"plugin_id": "rndt", "tool": "search", "arguments": {}},
            )
        )
        assert await asyncio.to_thread(started.wait, 5)
        job.cancel()
        with pytest.raises(asyncio.CancelledError):
            await job

    asyncio.run(run())
    assert stopped.is_set()
    (call_method, call_params), (cancel_method, cancel_params) = calls
    assert call_method == "callPluginTool"
    assert cancel_method == "cancelPluginTool"
    assert cancel_params == {"token": call_params["token"]}


def test_live_get_layer_returns_matching_layer_or_raises(relay_server, monkeypatch, tmp_path):
    """live_get_layer resolves one layer by id from listLayers and rejects missing ids."""
    import asyncio

    from mcp.server.mcpserver.exceptions import ToolError

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": [
            {"id": "layer-1", "name": "Roads", "type": "geojson", "visible": True, "opacity": 1.0},
            {"id": "layer-2", "name": "Lakes", "type": "geojson", "visible": False, "opacity": 0.5},
        ],
    }
    result = asyncio.run(server.call_tool("live_get_layer", {"layer_id": "layer-2"}))
    assert result.structured_content == {
        "id": "layer-2",
        "name": "Lakes",
        "type": "geojson",
        "visible": False,
        "opacity": 0.5,
    }
    assert relay_server.body["method"] == "listLayers"

    with pytest.raises(ToolError, match="No layer with id 'missing'"):
        asyncio.run(server.call_tool("live_get_layer", {"layer_id": "missing"}))


def test_live_get_and_set_view_and_fly_to_camera_fields(relay_server, monkeypatch, tmp_path):
    """live_get_view, live_set_view, and live_fly_to round-trip camera fields."""
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": {
            "center": [77.2, 28.6],
            "zoom": 10.5,
            "bearing": 15.0,
            "pitch": 30.0,
            "bbox": [77.0, 28.4, 77.4, 28.8],
        },
    }
    view = asyncio.run(server.call_tool("live_get_view", {}))
    assert view.structured_content["center"] == [77.2, 28.6]
    assert relay_server.body["method"] == "getView"

    set_res = asyncio.run(
        server.call_tool(
            "live_set_view",
            {"lng": 77.2, "lat": 28.6, "zoom": 12, "bearing": 45, "pitch": 60},
        )
    )
    assert set_res.structured_content == {
        "center": [77.2, 28.6],
        "zoom": 12.0,
        "bearing": 45.0,
        "pitch": 60.0,
    }
    assert relay_server.body["method"] == "setView"

    fly_res = asyncio.run(
        server.call_tool(
            "live_fly_to",
            {"lng": 77.2, "lat": 28.6, "zoom": 11, "bearing": 20, "pitch": 40, "duration": 1500},
        )
    )
    assert fly_res.structured_content == {
        "center": [77.2, 28.6],
        "zoom": 11,
        "bearing": 20.0,
        "pitch": 40.0,
        "duration": 1500.0,
    }
    assert relay_server.body["method"] == "flyTo"
    assert relay_server.body["params"] == {
        "center": [77.2, 28.6],
        "zoom": 11.0,
        "bearing": 20.0,
        "pitch": 40.0,
        "duration": 1500.0,
    }


def test_live_fit_bounds_validates_and_unwraps_before_sending(monkeypatch, tmp_path):
    """live_fit_bounds uses the Python live API's bounds contract."""
    import asyncio

    server = _live_server(tmp_path)
    calls = _capture_live_calls(monkeypatch)

    result = asyncio.run(server.call_tool("live_fit_bounds", {"bounds": [170, -10, -170, 10]}))
    # float64 rounds -179.99999999999997 + 360 to 180.00000000000003; exact check, no subtraction.
    rounded = asyncio.run(
        server.call_tool("live_fit_bounds", {"bounds": [180, 0, -179.99999999999997, 1]})
    )

    assert result.structured_content == {"bounds": [170.0, -10.0, 190.0, 10.0]}
    assert rounded.structured_content == {"bounds": [180.0, 0.0, 180.00000000000003, 1.0]}
    assert calls == [
        ("fitBounds", {"bounds": [170.0, -10.0, 190.0, 10.0]}),
        ("fitBounds", {"bounds": [180.0, 0.0, 180.00000000000003, 1.0]}),
    ]


@pytest.mark.parametrize(
    ("bounds", "message"),
    [
        ([float("nan"), 0, 1, 1], "finite numbers"),
        ([0, 0, float("inf"), 1], "finite numbers"),
        ([0, 10, 1, 0], "south <= north"),
        ([190, -10, -170, 10], "antimeridian"),
        ([170, -10, -181, 10], "antimeridian"),
        ([180, -10, -180, 10], "antimeridian"),
    ],
)
def test_live_fit_bounds_rejects_invalid_bounds_before_sending(
    bounds, message, monkeypatch, tmp_path
):
    """Rejected live bounds are reported as anticipated MCP tool errors."""
    import asyncio

    server = _live_server(tmp_path)

    from mcp.server.mcpserver.exceptions import ToolError

    calls = _capture_live_calls(monkeypatch)

    with pytest.raises(ToolError, match=message):
        asyncio.run(server.call_tool("live_fit_bounds", {"bounds": bounds}))

    assert calls == []


@pytest.mark.parametrize("value", [10**400, "not-a-number"])
def test_live_fit_bounds_rejects_values_that_are_not_floats(value, tmp_path):
    """The MCP schema rejects unrepresentable and non-numeric values."""
    import asyncio

    server = _live_server(tmp_path)

    from mcp.server.mcpserver.exceptions import ToolError

    with pytest.raises(ToolError, match="valid number"):
        asyncio.run(server.call_tool("live_fit_bounds", {"bounds": [0, 0, value, 1]}))


def test_live_add_marker_and_add_markers(relay_server, monkeypatch, tmp_path):
    """live_add_marker and live_add_markers build Point FeatureCollections for addGeoJsonLayer."""
    import asyncio

    from mcp.server.mcpserver.exceptions import ToolError

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {"delivered": 1, "ok": True, "value": "marker-layer-1"}

    res1 = asyncio.run(
        server.call_tool(
            "live_add_marker",
            {
                "lng": 77.5946,
                "lat": 12.9716,
                "name": "Bengaluru",
                "properties": {"city": "Bengaluru"},
                "style": {"fillColor": "#ef4444"},
            },
        )
    )
    assert res1.structured_content == {"layerId": "marker-layer-1", "layerName": "Bengaluru"}
    assert relay_server.body["method"] == "addGeoJsonLayer"
    assert relay_server.body["params"]["geojson"]["features"] == [
        {
            "type": "Feature",
            "properties": {"city": "Bengaluru"},
            "geometry": {"type": "Point", "coordinates": [77.5946, 12.9716]},
        }
    ]

    relay_server.response = {"delivered": 1, "ok": True, "value": "markers-layer-2"}
    res2 = asyncio.run(
        server.call_tool(
            "live_add_markers",
            {
                "points": [
                    [72.8777, 19.0760],
                    {"lon": 88.3639, "latitude": 22.5726, "label": "Kolkata"},
                ],
                "name": "Cities",
            },
        )
    )
    assert res2.structured_content == {
        "layerId": "markers-layer-2",
        "layerName": "Cities",
        "count": 2,
    }
    features = relay_server.body["params"]["geojson"]["features"]
    assert len(features) == 2
    assert features[1]["properties"] == {"label": "Kolkata"}

    with pytest.raises(ToolError, match="points must not be empty"):
        asyncio.run(server.call_tool("live_add_markers", {"points": []}))


def test_live_feature_queries_and_identify(relay_server, monkeypatch, tmp_path):
    """Feature query tools and live_identify forward requests and return feature lists."""
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    sample_feature = {
        "type": "Feature",
        "properties": {"name": "Lake"},
        "geometry": {"type": "Point", "coordinates": [77.0, 32.0]},
    }
    relay_server.response = {"delivered": 1, "ok": True, "value": [sample_feature]}

    res_layer = asyncio.run(server.call_tool("live_get_layer_features", {"layer_id": "lakes-1"}))
    assert res_layer.structured_content["result"] == [sample_feature]
    assert relay_server.body["method"] == "getLayerFeatures"
    assert relay_server.body["params"] == {"layerId": "lakes-1"}

    res_sel = asyncio.run(server.call_tool("live_get_selected_features", {}))
    assert res_sel.structured_content["result"] == [sample_feature]
    assert relay_server.body["method"] == "getSelectedFeatures"

    res_drawn = asyncio.run(server.call_tool("live_get_drawn_features", {}))
    assert res_drawn.structured_content["result"] == [sample_feature]
    assert relay_server.body["method"] == "getDrawnFeatures"

    res_id = asyncio.run(
        server.call_tool("live_identify", {"lng": 77.0, "lat": 32.0, "layer_id": "lakes-1"})
    )
    assert res_id.structured_content["result"] == [sample_feature]
    assert relay_server.body["method"] == "identify"
    assert relay_server.body["params"] == {"lngLat": [77.0, 32.0], "layerId": "lakes-1"}


def test_live_identify_toggle_and_control_visibility(relay_server, monkeypatch, tmp_path):
    """live_set_identify, live_get_identify, and live_set_control_visible."""
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {"delivered": 1, "ok": True, "value": "all"}

    set_id = asyncio.run(server.call_tool("live_set_identify", {"layer_id": "all"}))
    assert set_id.structured_content == {"layerId": "all"}
    assert relay_server.body["method"] == "setIdentify"
    assert relay_server.body["params"] == {"layerId": "all"}

    get_id = asyncio.run(server.call_tool("live_get_identify", {}))
    assert get_id.structured_content == {"layerId": "all"}
    assert relay_server.body["method"] == "getIdentify"

    relay_server.response = {"delivered": 1, "ok": True, "value": True}
    ctrl = asyncio.run(
        server.call_tool(
            "live_set_control_visible",
            {"control": "minimap", "visible": True, "options": {"size": "sm"}},
        )
    )
    assert ctrl.structured_content == {"control": "minimap", "visible": True}
    assert relay_server.body["method"] == "setControlVisible"
    assert relay_server.body["params"] == {
        "control": "minimap",
        "visible": True,
        "options": {"size": "sm"},
    }


def test_live_whitebox_tools_and_model_builder(relay_server, monkeypatch, tmp_path):
    """live_list_whitebox_tools, live_run_whitebox_tool, and live_run_model_builder."""
    import asyncio

    from mcp.server.mcpserver.exceptions import ToolError

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": [
            {"id": "slope", "name": "Slope", "category": "Terrain", "description": "Slope angle"},
            {"id": "aspect", "name": "Aspect", "category": "Terrain", "description": "Aspect"},
        ],
    }
    tools_res = asyncio.run(server.call_tool("live_list_whitebox_tools", {"query": "SLOPE"}))
    assert [t["id"] for t in tools_res.structured_content["result"]] == ["slope"]
    assert relay_server.body["method"] == "listWhiteboxTools"

    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": {"logs": ["slope complete"], "resultLayerIds": ["wb-1"]},
    }
    run_wb = asyncio.run(
        server.call_tool(
            "live_run_whitebox_tool",
            {"tool_id": "slope", "parameters": {"dem": "dem-1", "units": "degrees"}},
        )
    )
    assert run_wb.structured_content == {"logs": ["slope complete"], "resultLayerIds": ["wb-1"]}
    assert relay_server.body["method"] == "runWhiteboxTool"
    assert relay_server.body["params"] == {
        "id": "slope",
        "params": {"dem": "dem-1", "units": "degrees"},
    }

    relay_server.response = {
        "delivered": 1,
        "ok": True,
        "value": {"outputLayerIds": ["model-out-1"]},
    }
    graph = {"nodes": [{"id": "n1", "kind": "input", "layerId": "a"}], "edges": []}
    model_res = asyncio.run(server.call_tool("live_run_model_builder", {"graph": graph}))
    assert model_res.structured_content == {"outputLayerIds": ["model-out-1"]}
    assert relay_server.body["method"] == "runModelBuilder"
    assert relay_server.body["params"] == {"graph": graph}

    with pytest.raises(ToolError, match="non-empty"):
        asyncio.run(server.call_tool("live_run_model_builder", {"graph": {}}))


def test_live_to_image_returns_data_url_or_writes_workspace_png(
    relay_server, monkeypatch, tmp_path
):
    """live_to_image returns a PNG dataUrl or writes a confined .png in the workspace."""
    import asyncio
    import base64

    from mcp.server.mcpserver.exceptions import ToolError

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    raw_png = b"\x89PNG\r\n\x1a\nfakepngbytes"
    data_url = "data:image/png;base64," + base64.b64encode(raw_png).decode("ascii")
    relay_server.response = {"delivered": 1, "ok": True, "value": data_url}

    res_inline = asyncio.run(server.call_tool("live_to_image", {}))
    assert res_inline.structured_content == {"dataUrl": data_url, "bytes": len(raw_png)}
    assert relay_server.body["method"] == "toImage"

    res_file = asyncio.run(server.call_tool("live_to_image", {"out_path": "snapshot.png"}))
    written = tmp_path / "snapshot.png"
    assert written.read_bytes() == raw_png
    assert res_file.structured_content == {"path": str(written.resolve()), "bytes": len(raw_png)}

    with pytest.raises(ToolError, match="already exists"):
        asyncio.run(server.call_tool("live_to_image", {"out_path": "snapshot.png"}))

    with pytest.raises(ToolError, match="expected a file ending in .png"):
        asyncio.run(server.call_tool("live_to_image", {"out_path": "bad.txt"}))

    relay_server.response = {"delivered": 1, "ok": True, "value": "data:image/jpeg;base64,AAAA"}
    with pytest.raises(ToolError, match="unexpected image data URL"):
        asyncio.run(server.call_tool("live_to_image", {}))


def _sidecar_file(path: Path, **overrides: object) -> Path:
    payload = {
        "kind": "sidecar",
        "url": "http://127.0.0.1:8765/relay",
        "token": "relay-secret",
        "pid": os.getpid(),
    }
    payload.update(overrides)
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_discover_prefers_the_sidecar_relay(tmp_path, monkeypatch):
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    _connection_file(tmp_path)
    sidecar = _sidecar_file(tmp_path / "live-relay.json")
    monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(sidecar))
    relay = discover()
    assert relay is not None
    assert relay.token == "relay-secret"
    assert relay.redacted_url == "http://127.0.0.1:8765/relay"
    assert "relay-secret" not in relay.redacted_url


@pytest.mark.parametrize(
    "overrides",
    [
        {"pid": 2**22},
        {"pid": None},
        {"url": "http://example.com:8765/relay"},
        {"url": "http://127.0.0.1:invalid/relay"},
        {"url": "http://[broken/relay"},
        {"token": ""},
    ],
)
def test_discover_ignores_an_unusable_sidecar_file(tmp_path, monkeypatch, overrides):
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    sidecar = _sidecar_file(tmp_path / "live-relay.json", **overrides)
    monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(sidecar))
    assert discover() is None


def test_malformed_sidecar_url_falls_back_to_jupyter(tmp_path, monkeypatch):
    """Keep a corrupt discovery file from masking a valid notebook relay."""
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [tmp_path])
    _connection_file(tmp_path)
    sidecar = _sidecar_file(tmp_path / "live-relay.json", url="http://127.0.0.1:no/relay")
    monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(sidecar))
    assert discover().token == "secret"


def test_sidecar_relay_receives_the_command(relay_server, tmp_path, monkeypatch):
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    sidecar = _sidecar_file(
        tmp_path / "live-relay.json", url=f"http://127.0.0.1:{relay_server.port}/relay"
    )
    monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(sidecar))
    assert require().call("getView") == "layer-1"
    assert relay_server.paths == ["/relay/command"]
    assert relay_server.authorization == "token relay-secret"


@pytest.mark.parametrize(
    ("method", "expected"),
    [
        ("getView", 5.0),
        ("runAlgorithm", 1800.0),
        ("runWhiteboxTool", 1800.0),
        ("runModelBuilder", 3600.0),
    ],
)
def test_command_sends_a_per_method_timeout(relay_server, monkeypatch, method, expected):
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    require().call(method)
    assert relay_server.body["timeoutSeconds"] == expected


def test_command_timeout_override_is_clamped_and_validated(relay_server, monkeypatch):
    from geolibre.mcp.live import MAX_TIMEOUT_SECONDS, command_timeout_seconds

    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    require().call("runAlgorithm", timeout=90)
    assert relay_server.body["timeoutSeconds"] == 90.0
    assert command_timeout_seconds("runAlgorithm", 10**9) == MAX_TIMEOUT_SECONDS
    assert command_timeout_seconds("runAlgorithm", 10**400) == MAX_TIMEOUT_SECONDS
    for bad in (0, -1, float("inf"), True):
        with pytest.raises(LiveError, match="positive"):
            command_timeout_seconds("runAlgorithm", bad)


def test_live_run_tools_forward_timeout_seconds(relay_server, monkeypatch, tmp_path):
    import asyncio

    server = _live_server(tmp_path)
    monkeypatch.setenv("GEOLIBRE_RELAY_URL", f"http://127.0.0.1:{relay_server.port}")
    relay_server.response = {"delivered": 1, "ok": True, "value": {"resultLayerIds": []}}
    asyncio.run(
        server.call_tool("live_run_algorithm", {"algorithm_id": "buffer", "timeout_seconds": 120})
    )
    assert relay_server.body["timeoutSeconds"] == 120.0
    asyncio.run(server.call_tool("live_run_whitebox_tool", {"tool_id": "slope"}))
    assert relay_server.body["timeoutSeconds"] == 1800.0
    asyncio.run(
        server.call_tool(
            "live_run_model_builder",
            {"graph": {"nodes": [], "edges": []}, "timeout_seconds": 7200},
        )
    )
    assert relay_server.body["timeoutSeconds"] == 7200.0


def test_timeout_policy_matches_the_desktop_relay():
    """Keep the Rust desktop relay's per-method budgets in step with the client."""
    from geolibre.mcp import live

    path = Path(__file__).resolve().parents[2] / "apps/geolibre-desktop/src-tauri/src/live_relay.rs"
    if not path.exists():
        pytest.skip("monorepo sources not available")
    import re

    source = path.read_text(encoding="utf-8")
    table = source.split("METHOD_RESULT_TIMEOUT_SECONDS: &[(&str, f64)] = &[", 1)[1]
    table = table.split("];", 1)[0]

    def product(expression: str) -> float:
        value = 1.0
        for factor in expression.split("*"):
            value *= float(factor)
        return value

    parsed = {
        name: product(expression)
        for name, expression in re.findall(r'\("(\w+)",\s*([0-9.*\s]+)\)', table)
    }
    assert parsed == live.METHOD_TIMEOUT_SECONDS

    def constant(name: str) -> float:
        match = re.search(rf"const {name}: f64 = ([0-9.*\s]+);", source)
        assert match, name
        return product(match.group(1))

    assert constant("DEFAULT_RESULT_TIMEOUT_SECONDS") == live.DEFAULT_TIMEOUT_SECONDS
    assert constant("MIN_RESULT_TIMEOUT_SECONDS") == live.MIN_TIMEOUT_SECONDS
    assert constant("MAX_RESULT_TIMEOUT_SECONDS") == live.MAX_TIMEOUT_SECONDS


unix_only = pytest.mark.skipif(os.name == "nt", reason="Unix sockets")


class _UnixRelayServer:
    """A Unix-socket stand-in for the Mac App Store desktop relay."""

    def __init__(self, path: Path) -> None:
        import socketserver

        self.path = path
        self.requests: list[tuple[str, str | None, dict]] = []
        server = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 - stdlib handler name
                server.requests.append((self.path, self.headers.get("Authorization"), {}))
                self._reply({"listeners": 1})

            def do_POST(self) -> None:  # noqa: N802 - stdlib handler name
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                server.requests.append((self.path, self.headers.get("Authorization"), body))
                self._reply({"delivered": 1, "ok": True, "value": body["method"]})

            def _reply(self, payload: dict) -> None:
                encoded = json.dumps(payload).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def address_string(self) -> str:
                return "unix"

            def log_message(self, format: str, *args: object) -> None:
                return

        class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
            daemon_threads = True

        self._server = Server(str(path), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._thread.join(timeout=5)
        self._server.server_close()


def _unix_discovery(directory: Path, socket_path: Path, **overrides: object) -> Path:
    payload = {
        "kind": "desktop",
        "transport": "unix",
        "socket": str(socket_path),
        "token": "unix-secret",
        "pid": os.getpid(),
    }
    payload.update(overrides)
    path = directory / "live-relay.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


@pytest.fixture
def short_dir():
    """A short temporary directory, since socket paths are capped near 104 bytes."""
    import shutil
    import tempfile

    directory = Path(tempfile.mkdtemp(prefix="glr", dir="/tmp" if os.name != "nt" else None))
    yield directory
    shutil.rmtree(directory, ignore_errors=True)


@unix_only
def test_unix_socket_relay_is_discovered_and_driven(short_dir, monkeypatch):
    """Reach the Mac App Store relay's socket with the advertised token."""
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    socket_path = short_dir / "live-relay.sock"
    server = _UnixRelayServer(socket_path)
    try:
        discovery = _unix_discovery(short_dir, socket_path)
        monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(discovery))
        relay = require()
        assert relay.redacted_url == f"unix:{socket_path}"
        assert relay.listeners() == 1
        assert relay.call("runAlgorithm", {"id": "buffer"}) == "runAlgorithm"
        path, authorization, body = server.requests[-1]
        assert path == "/relay/command"
        assert authorization == "token unix-secret"
        assert body["timeoutSeconds"] == 1800.0
    finally:
        server.close()


@unix_only
@pytest.mark.parametrize("case", ["elsewhere", "missing", "not_socket", "relative", "absent"])
def test_unix_socket_must_sit_beside_its_discovery_file(short_dir, monkeypatch, case):
    """Refuse a socket the owner-only discovery directory did not create."""
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    monkeypatch.setattr("geolibre.mcp.live.runtime_directories", lambda: [])
    (short_dir / "sub").mkdir()
    socket_path = short_dir / "live-relay.sock"
    if case == "elsewhere":
        socket_path = short_dir / "sub" / "live-relay.sock"
    server = _UnixRelayServer(socket_path) if case not in {"missing", "not_socket"} else None
    if case == "not_socket":
        socket_path.write_text("", encoding="utf-8")
    try:
        overrides: dict[str, object] = {}
        if case == "relative":
            overrides["socket"] = "live-relay.sock"
        elif case == "absent":
            overrides["socket"] = None
        discovery = _unix_discovery(short_dir, socket_path, **overrides)
        monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(discovery))
        assert discover() is None
    finally:
        if server:
            server.close()


@unix_only
def test_relative_discovery_override_finds_the_socket(short_dir, monkeypatch):
    """Accept a relative discovery path naming the socket's directory."""
    monkeypatch.delenv("GEOLIBRE_RELAY_URL", raising=False)
    socket_path = short_dir / "live-relay.sock"
    server = _UnixRelayServer(socket_path)
    try:
        _unix_discovery(short_dir, socket_path)
        monkeypatch.chdir(short_dir.parent)
        monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", f"{short_dir.name}/live-relay.json")
        assert require().listeners() == 1
    finally:
        server.close()


def test_mac_app_store_container_is_searched(tmp_path, monkeypatch):
    """Look in the sandbox container's home when no override is set."""
    from geolibre.mcp import live

    monkeypatch.delenv("GEOLIBRE_LIVE_RELAY_FILE", raising=False)
    monkeypatch.setattr(live.Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setattr(live.sys, "platform", "darwin")
    # Without the store build's container, it is never looked at.
    assert live.discovery_files() == [tmp_path / ".geolibre" / "runtime" / "live-relay.json"]
    (tmp_path / "Library/Containers/org.geolibre.desktop").mkdir(parents=True)
    files = live.discovery_files()
    assert files[0] == tmp_path / ".geolibre" / "runtime" / "live-relay.json"
    assert files[1] == (
        tmp_path / "Library/Containers/org.geolibre.desktop/Data/.geolibre/runtime/live-relay.json"
    )
    monkeypatch.setattr(live.sys, "platform", "linux")
    assert live.discovery_files() == files[:1]
    monkeypatch.setattr(live.sys, "platform", "darwin")
    monkeypatch.setenv("GEOLIBRE_LIVE_RELAY_FILE", str(tmp_path / "x.json"))
    assert live.discovery_files() == [tmp_path / "x.json"]
