"""Tests for the kernel-side ``geolibre`` client's transport choice (issue #1442).

``notebook_client.py`` has to reach the live map from three very different
kernels: the desktop Notebook panel, an external frontend attached to the same
Jupyter server (VS Code), and JupyterLite in the browser. What it must never do
again is quietly do nothing, so every path here is checked for *which* transport
it used and whether it warned.
"""

from __future__ import annotations

import ast
import io
import json
import math
import os
import urllib.error
from pathlib import Path

import pytest

pytest.importorskip("IPython", reason="the notebook client renders IPython displays")

import notebook_client  # noqa: E402


class FakeResponse(io.BytesIO):
    """Minimal ``urlopen`` result: a context manager exposing ``read()``."""

    def __enter__(self) -> FakeResponse:
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()


@pytest.fixture
def relay(monkeypatch):
    """Point the client at a relay and record what it posts."""
    monkeypatch.setenv(notebook_client._RELAY_URL_ENV, "http://127.0.0.1:8766/geolibre/relay")
    monkeypatch.setenv(notebook_client._RELAY_TOKEN_ENV, "s3cret")

    class Relay:
        listeners = 1
        error: Exception | None = None
        calls: list[object] = []

    def fake_urlopen(request, timeout=None):  # noqa: ARG001 - signature parity
        Relay.calls.append(request)
        if Relay.error is not None:
            raise Relay.error
        body = (
            {"listeners": Relay.listeners}
            if request.full_url.endswith("/status")
            else _command_response(request, Relay.listeners)
        )
        return FakeResponse(json.dumps(body).encode())

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    return Relay


def _command_response(request, listeners):
    message = json.loads(request.data)
    response = {"delivered": listeners}
    if message.get("requestId"):
        response.update({"ok": True, "value": f"result-for-{message['method']}"})
    return response


@pytest.fixture
def displays(monkeypatch):
    """Capture the ``display(Javascript(...))`` fallback transport."""
    captured: list[object] = []
    monkeypatch.setattr(notebook_client, "display", captured.append)
    return captured


# -- the relay transport (any Jupyter frontend, including VS Code) -----------


def test_uses_the_relay_and_stays_quiet_when_a_window_receives_it(relay, displays, recwarn):
    notebook_client.HostMap().fly_to(-122.4, 37.8, zoom=11)

    assert len(relay.calls) == 1
    request = relay.calls[0]
    assert request.full_url == "http://127.0.0.1:8766/geolibre/relay/command"
    assert json.loads(request.data) == {
        "type": "geolibre:command",
        "requestId": "",
        "method": "flyTo",
        "params": {"center": [-122.4, 37.8], "zoom": 11.0},
    }
    # Delivered, so no postMessage output and nothing to warn about.
    assert displays == []
    assert [w for w in recwarn if issubclass(w.category, UserWarning)] == []


def test_authenticates_with_the_server_token(relay, displays):
    notebook_client.HostMap().fly_to(0, 0)

    assert relay.calls[0].get_header("Authorization") == "token s3cret"


def test_model_builder_graph_is_sent_as_one_command(relay, displays):
    graph = {"nodes": [{"id": "input", "kind": "input"}], "edges": []}

    notebook_client.HostMap().run_model_builder(graph)

    assert json.loads(relay.calls[0].data) == {
        "type": "geolibre:command",
        "requestId": "",
        "method": "runModelBuilder",
        "params": {"graph": graph},
    }
    assert displays == []


def test_add_raster_sends_base64_and_display_options(relay, displays):
    notebook_client.HostMap().add_raster(b"II*\x00", "Slope", colormap="magma", rescale=(0, 45))

    assert json.loads(relay.calls[0].data) == {
        "type": "geolibre:command",
        "requestId": json.loads(relay.calls[0].data)["requestId"],
        "method": "addRasterBytes",
        "params": {
            "name": "Slope",
            "data": "SUkqAA==",
            "options": {"colormap": "magma", "rescaleMin": 0.0, "rescaleMax": 45.0},
        },
        "timeoutSeconds": 120.0,
    }


def test_add_cog_and_tile_layer_send_their_urls(relay, displays):
    host = notebook_client.HostMap()
    host.add_cog("https://x.test/dem.tif", "DEM", colormap="terrain", opacity=0.5)
    host.add_tile_layer("https://x.test/{z}/{x}/{y}.png", "Imagery", attribution="X")

    cog, tiles = (json.loads(call.data) for call in relay.calls)
    assert cog["method"] == "addCogLayer"
    assert cog["params"] == {
        "name": "DEM",
        "url": "https://x.test/dem.tif",
        "options": {"opacity": 0.5, "colormap": "terrain"},
    }
    assert tiles["method"] == "addTileLayer"
    assert tiles["params"]["options"] == {"attribution": "X"}


def test_rescale_must_be_a_pair(relay, displays):
    with pytest.raises(ValueError, match="min, max"):
        notebook_client.HostMap().add_raster(b"II*\x00", rescale=(0,))


def test_add_raster_rejects_a_raw_array(relay, displays):
    with pytest.raises(TypeError, match="GeoTIFF bytes"):
        notebook_client.HostMap().add_raster([1, 2, 3])


def test_add_layer_warning_points_at_the_caller(relay, displays):
    relay.listeners = 0

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning) as caught:
        notebook_client.HostMap().add_cog("https://x.test/dem.tif")

    assert caught[0].filename == __file__


def test_run_whitebox_tool_is_fire_and_forget(relay, displays):
    notebook_client.HostMap().run_whitebox_tool("slope", input="layer-1")

    assert json.loads(relay.calls[0].data) == {
        "type": "geolibre:command",
        "requestId": "",
        "method": "runWhiteboxTool",
        "params": {"id": "slope", "params": {"input": "layer-1"}},
    }


def test_warns_when_no_window_is_listening(relay, displays):
    relay.listeners = 0

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning, match="no GeoLibre window"):
        notebook_client.HostMap().fly_to(0, 0)

    # Still tries the embedded-panel transport rather than dropping the command.
    assert len(displays) == 1


def test_warns_when_the_relay_cannot_be_reached(relay, displays):
    relay.error = urllib.error.URLError("connection refused")

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning, match="could not be reached"):
        notebook_client.HostMap().fly_to(0, 0)

    assert len(displays) == 1


def test_connect_warns_up_front_when_nothing_is_listening(relay):
    relay.listeners = 0

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning):
        notebook_client.connect()


def test_connect_is_quiet_when_a_window_is_listening(relay, recwarn):
    notebook_client.connect()

    assert [w for w in recwarn if issubclass(w.category, UserWarning)] == []


def test_is_connected_reports_the_relay_status(relay):
    assert notebook_client.is_connected() is True
    relay.listeners = 0
    assert notebook_client.is_connected() is False


def test_is_connected_is_false_when_the_relay_is_unreachable(relay):
    relay.error = OSError("boom")

    assert notebook_client.is_connected() is False


# -- the postMessage transport (embedded panel / JupyterLite) ----------------


def test_falls_back_to_post_message_without_a_relay(monkeypatch, displays):
    monkeypatch.delenv(notebook_client._RELAY_URL_ENV, raising=False)
    monkeypatch.setattr(notebook_client.sys, "platform", "emscripten")

    notebook_client.HostMap().fly_to(0, 0)

    # JupyterLite: the notebook page IS the app's iframe, so this is the right
    # transport and there is nothing to warn about.
    assert len(displays) == 1


def test_warns_on_a_plain_kernel_with_no_relay(monkeypatch, displays):
    monkeypatch.delenv(notebook_client._RELAY_URL_ENV, raising=False)
    monkeypatch.setattr(notebook_client.sys, "platform", "linux")

    with pytest.warns(
        notebook_client.GeoLibreNotConnectedWarning, match="not running on a GeoLibre Jupyter"
    ):
        notebook_client.HostMap().fly_to(0, 0)

    assert len(displays) == 1


def test_is_connected_without_a_relay_follows_the_kernel_kind(monkeypatch):
    monkeypatch.delenv(notebook_client._RELAY_URL_ENV, raising=False)
    monkeypatch.setattr(notebook_client.sys, "platform", "emscripten")
    assert notebook_client.is_connected() is True

    monkeypatch.setattr(notebook_client.sys, "platform", "linux")
    assert notebook_client.is_connected() is False


# -- payloads ----------------------------------------------------------------


def test_fit_bounds_unwraps_antimeridian_crossings(relay, displays):
    host = notebook_client.HostMap()

    host.fit_bounds([170, -10, -170, 10])
    # Compare endpoints directly: float64 addition rounds this just above 180.
    host.fit_bounds([180, 0, -179.99999999999997, 1])

    messages = [json.loads(call.data) for call in relay.calls]
    assert [message["params"]["bounds"] for message in messages] == [
        [170.0, -10.0, 190.0, 10.0],
        [180.0, 0.0, 180.00000000000003, 1.0],
    ]


@pytest.mark.parametrize(
    ("bounds", "message"),
    [
        ([0, 1, 2], "contain"),
        ([float("nan"), 0, 1, 1], "finite numbers"),
        ([0, 0, float("inf"), 1], "finite numbers"),
        ([0, 10, 1, 0], "south <= north"),
        ([190, -10, -170, 10], "antimeridian"),
        ([170, -10, -181, 10], "antimeridian"),
        ([180, -10, -180, 10], "antimeridian"),
    ],
)
def test_fit_bounds_rejects_invalid_bounds_before_sending(bounds, message, relay, displays):
    with pytest.raises(ValueError, match=message):
        notebook_client.HostMap().fit_bounds(bounds)

    assert relay.calls == []


_MAP_VIEW = Path(__file__).resolve().parents[3] / "python" / "src" / "geolibre" / "_map_view.py"


def _package_validate_bounds():
    """Load the ``geolibre`` package's ``validate_bounds`` without importing the package.

    Returns:
        The ``validate_bounds`` function compiled from ``_map_view.py``'s source.
    """
    if not _MAP_VIEW.is_file():
        # CI always checks out python/, so a missing file there is a real error.
        if os.environ.get("CI"):
            pytest.fail(f"{_MAP_VIEW} is missing, so bounds parity is unverified")
        pytest.skip("python/src/geolibre is not in this checkout")
    tree = ast.parse(_MAP_VIEW.read_text(encoding="utf-8"))
    func = next(
        node
        for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "validate_bounds"
    )
    module = ast.Module(body=[func], type_ignores=[])
    namespace: dict[str, object] = {"math": math}
    exec(compile(module, str(_MAP_VIEW), "exec"), namespace)  # noqa: S102 - repo source
    return namespace["validate_bounds"]


@pytest.mark.parametrize(
    "bounds",
    [
        [0, 0, 1, 1],
        [170, -10, -170, 10],
        [180, 0, -179.99999999999997, 1],
        [-180, -90, 180, 90],
        [0, 1, 2],
        [float("nan"), 0, 1, 1],
        [0, 10, 1, 0],
        [190, -10, -170, 10],
        [170, -10, -181, 10],
        [180, -10, -180, 10],
    ],
)
def test_validate_bounds_matches_the_python_package(bounds):
    """The standalone copy must agree with ``geolibre._map_view.validate_bounds``."""
    package_validate = _package_validate_bounds()

    def outcome(validate):
        try:
            return validate(bounds)
        except ValueError as exc:
            return ("ValueError", str(exc))

    assert outcome(notebook_client._validate_bounds) == outcome(package_validate)


def test_add_geojson_wraps_a_bare_geometry(relay, displays):
    layer_id = notebook_client.HostMap().add_geojson(
        {"type": "Point", "coordinates": [1, 2]}, name="Pin"
    )

    params = json.loads(relay.calls[0].data)["params"]
    assert json.loads(relay.calls[0].data)["requestId"]
    assert layer_id == "result-for-addGeoJsonLayer"
    assert params["name"] == "Pin"
    assert params["geojson"]["features"][0]["geometry"]["coordinates"] == [1, 2]
    assert params["style"] == {}


def test_add_geojson_sends_inline_style_overrides(relay, displays):
    notebook_client.HostMap().add_geojson(
        {"type": "FeatureCollection", "features": []},
        name="Major Cities",
        fillColor="#facc15",
        strokeColor="#d97706",
    )

    params = json.loads(relay.calls[0].data)["params"]
    assert params["style"] == {
        "fillColor": "#facc15",
        "strokeColor": "#d97706",
    }


def test_add_markers_builds_a_point_collection(relay, displays):
    notebook_client.HostMap().add_markers([(-122.4, 37.8), {"lng": 1, "lat": 2, "kind": "x"}])

    features = json.loads(relay.calls[0].data)["params"]["geojson"]["features"]
    assert [f["geometry"]["coordinates"] for f in features] == [[-122.4, 37.8], [1.0, 2.0]]
    assert features[1]["properties"] == {"kind": "x"}


def test_list_layers_returns_live_metadata(relay, monkeypatch):
    layers = [{"id": "cities", "name": "Cities", "type": "geojson"}]
    monkeypatch.setattr(
        notebook_client,
        "_request",
        lambda method, params=None: layers if method == "listLayers" else None,
    )

    assert notebook_client.HostMap().list_layers() == layers


def test_get_layer_returns_a_matching_layer(monkeypatch):
    layers = [
        {"id": "roads", "name": "Roads", "type": "geojson"},
        {"id": "cities", "name": "Cities", "type": "geojson"},
    ]
    monkeypatch.setattr(notebook_client.HostMap, "list_layers", lambda self: layers)

    assert notebook_client.HostMap().get_layer("cities") == layers[1]


def test_get_layer_raises_for_an_unknown_id(monkeypatch):
    monkeypatch.setattr(notebook_client.HostMap, "list_layers", lambda self: [])

    with pytest.raises(ValueError, match="missing"):
        notebook_client.HostMap().get_layer("missing")


def test_list_layers_raises_on_a_non_list_result(relay, monkeypatch):
    # An empty list would read as "the map has no layers" and hide the bug.
    monkeypatch.setattr(notebook_client, "_request", lambda method, params=None: {"oops": True})

    with pytest.raises(RuntimeError, match="unexpected layer list"):
        notebook_client.HostMap().list_layers()


def test_add_geojson_falls_back_when_no_window_is_connected(relay, displays):
    # Every other mutation degrades to the display transport (which still reaches
    # the embedded Notebook panel) rather than failing, so this must too.
    relay.listeners = 0

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning):
        layer_id = notebook_client.HostMap().add_geojson(
            {"type": "FeatureCollection", "features": []}
        )

    assert layer_id is None
    assert len(displays) == 1


def test_add_geojson_does_not_resend_after_a_result_timeout(relay, displays):
    # A window took the command (504 from the relay) and is probably still adding
    # the layer, so re-sending it would add a duplicate. Only the id is lost.
    relay.error = urllib.error.HTTPError(
        "http://127.0.0.1:8766/geolibre/relay/command", 504, "Gateway Timeout", {}, None
    )

    with pytest.warns(notebook_client.GeoLibreTimeoutWarning, match="still running") as caught:
        layer_id = notebook_client.HostMap().add_geojson(
            {"type": "FeatureCollection", "features": []}
        )

    assert layer_id is None
    assert displays == []
    assert len(relay.calls) == 1
    assert json.loads(relay.calls[0].data)["timeoutSeconds"] == 60.0
    # The warning must blame the caller's line, not notebook_client's internals,
    # so it points at the user's cell and repeats per cell.
    assert caught[0].filename == __file__


def test_add_geojson_falls_back_when_the_relay_is_unreachable(relay, displays):
    # Nothing was dispatched, so re-sending is safe — and is what every other
    # mutation does.
    relay.error = urllib.error.URLError("connection refused")

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning):
        layer_id = notebook_client.HostMap().add_geojson(
            {"type": "FeatureCollection", "features": []}
        )

    assert layer_id is None
    assert len(displays) == 1
    # One POST, not two: re-asking an endpoint that just failed to answer would
    # wait out a second full timeout on top of the read-back's.
    assert len(relay.calls) == 1


def test_add_geojson_still_retries_the_relay_when_it_is_merely_unsubscribed(relay, displays):
    # Here the relay answered (delivered: 0), so it is up and the second POST is
    # immediate — worth making, since a window may have connected in between.
    relay.listeners = 0

    with pytest.warns(notebook_client.GeoLibreNotConnectedWarning):
        notebook_client.HostMap().add_geojson({"type": "FeatureCollection", "features": []})

    assert len(relay.calls) == 2


def test_read_back_timeout_raises_rather_than_reporting_no_layers(relay):
    relay.error = urllib.error.HTTPError(
        "http://127.0.0.1:8766/geolibre/relay/command", 504, "Gateway Timeout", {}, None
    )

    with pytest.raises(notebook_client.GeoLibreTimeoutError, match="still running"):
        notebook_client.HostMap().list_layers()


def test_add_geojson_still_raises_when_the_handler_fails(relay, monkeypatch):
    # Only the not-connected case degrades; a real handler error must surface.
    def fail(url, method, params=None):
        raise RuntimeError("layerId must be a non-empty string")

    monkeypatch.setattr(notebook_client, "_request_from_relay", fail)

    with pytest.raises(RuntimeError, match="layerId"):
        notebook_client.HostMap().add_geojson({"type": "FeatureCollection", "features": []})


def test_add_geojson_raises_on_a_missing_layer_id(relay, monkeypatch):
    # str(None) would hand back "None", an id no later call could ever resolve.
    monkeypatch.setattr(
        notebook_client, "_request_from_relay", lambda url, method, params=None: None
    )

    with pytest.raises(RuntimeError, match="unexpected layer id"):
        notebook_client.HostMap().add_geojson({"type": "FeatureCollection", "features": []})


# -- relay failures ----------------------------------------------------------


def test_read_back_reports_an_answered_error_status_as_such(relay):
    # The relay answered (400 = it rejected the command), so the message must not
    # send the reader looking for an unreachable server. 504 is its own case, see
    # test_read_back_timeout_raises_rather_than_reporting_no_layers.
    relay.error = urllib.error.HTTPError(
        "http://127.0.0.1:8766/geolibre/relay/command",
        400,
        "Bad Request",
        {},
        io.BytesIO(json.dumps({"message": "Missing a non-empty 'method'."}).encode()),
    )

    with pytest.raises(RuntimeError, match="returned HTTP 400") as excinfo:
        notebook_client.HostMap().list_layers()

    assert "Missing a non-empty" in str(excinfo.value)
    assert "could not be reached" not in str(excinfo.value)


def test_read_back_reports_an_unreachable_relay_as_such(relay):
    relay.error = urllib.error.URLError("connection refused")

    with pytest.raises(RuntimeError, match="could not be reached"):
        notebook_client.HostMap().list_layers()


def test_notebook_budgets_match_relay():
    """Standalone kernels and both relay hosts use the same command budgets."""
    from geolibre_server import relay_protocol

    assert (
        notebook_client._METHOD_RESULT_TIMEOUT_SECONDS
        == relay_protocol.METHOD_RESULT_TIMEOUT_SECONDS
    )
    assert notebook_client._RELAY_TIMEOUT_SECONDS == relay_protocol.DEFAULT_RESULT_TIMEOUT_SECONDS


@pytest.mark.parametrize(
    "method",
    [
        "listLayers",
        "getLayerFeatures",
        "toImage",
        "toLightweightHtml",
        "addGeoJsonLayer",
        "addRasterBytes",
        "runAlgorithm",
        "runModelBuilder",
    ],
)
def test_correlated_request_socket_outlasts_result_budget(monkeypatch, method):
    """Long-running commands receive their full budget before the socket expires.

    Args:
        monkeypatch: The pytest patch fixture.
        method: A read-back or long-running scripting command.
    """
    waits = []

    def respond(request, timeout):
        """Record the command budget and simulate a successful response.

        Args:
            request: The outgoing relay request.
            timeout: The socket deadline in seconds.

        Returns:
            A valid relay response carrying the command result.
        """
        waits.append((json.loads(request.data)["timeoutSeconds"], timeout))
        return FakeResponse(b'{"delivered":1,"ok":true,"value":"result"}')

    monkeypatch.setattr(notebook_client.urllib.request, "urlopen", respond)
    assert notebook_client._request_from_relay("http://127.0.0.1/relay", method) == "result"
    expected = notebook_client._METHOD_RESULT_TIMEOUT_SECONDS.get(method, 5.0)
    assert waits == [(expected, expected + 1)]
