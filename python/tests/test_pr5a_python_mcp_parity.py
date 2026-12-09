"""Tests for PR 5A (Part of opengeos/GeoLibre#3885):
1. Shared IP-pinning no-proxy transport and atomic MCP/CLI writes.
2. MCP validate_project and render_project_image tools.
3. Python & MCP authoring parity for Streaming layers, Model Builder, and appParameters.
"""

from __future__ import annotations

import asyncio
import base64
import http.server
import ipaddress
import json
import os
import socket
import ssl
import stat
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.error import URLError

import pytest

import geolibre.geolibre as gmod
from geolibre import Map, _network, authoring
from geolibre import project as _project
from geolibre.cli import render as cli_render
from geolibre.mcp.workspace import Workspace

mcp = pytest.importorskip("mcp", reason="the mcp SDK is an optional extra")

from mcp.server.mcpserver.exceptions import ToolError, UnexpectedToolError  # noqa: E402
from mcp.types import ImageContent  # noqa: E402

from geolibre.mcp import live as mcp_live  # noqa: E402
from geolibre.mcp import network as mcp_network  # noqa: E402
from geolibre.mcp.server import build_server  # noqa: E402

POINT_FC: dict[str, Any] = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "properties": {"name": "Knoxville", "pop": 195000},
            "geometry": {"type": "Point", "coordinates": [-83.92, 35.96]},
        },
        {
            "type": "Feature",
            "properties": {"name": "Chattanooga", "pop": 182000},
            "geometry": {"type": "Point", "coordinates": [-85.31, 35.05]},
        },
    ],
}

SAMPLE_POLYGON: dict[str, Any] = {
    "type": "Polygon",
    "coordinates": [[[-84.5, 35.5], [-83.5, 35.5], [-83.5, 36.2], [-84.5, 36.2], [-84.5, 35.5]]],
}


def _call_raw(server: Any, tool: str, /, **arguments: Any) -> Any:
    result = asyncio.run(server.call_tool(tool, arguments))
    if result.is_error:
        raise AssertionError(f"{tool} failed: {result.content[0].text}")
    return result


def _call(server: Any, tool: str, /, **arguments: Any) -> dict[str, Any]:
    return _call_raw(server, tool, **arguments).structured_content


def _call_error(server: Any, tool: str, /, **arguments: Any) -> str:
    with pytest.raises(ToolError) as excinfo:
        asyncio.run(server.call_tool(tool, arguments))
    return str(excinfo.value)


@pytest.fixture
def server(tmp_path: Path) -> Any:
    return build_server(Workspace([tmp_path]))


@pytest.fixture
def sample_project(server: Any) -> str:
    _call(server, "create_project", path="demo.geolibre.json", name="Demo")
    _call(
        server,
        "add_geojson_layer",
        path="demo.geolibre.json",
        name="Cities",
        data=json.dumps(POINT_FC),
    )
    return "demo.geolibre.json"


@contextmanager
def _local_http_server(routes: dict[str, tuple[int, dict[str, str], bytes]]):
    seen_hosts: list[str | None] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            seen_hosts.append(self.headers.get("Host"))
            status, headers, body = routes.get(self.path, (404, {}, b"not found"))
            self.send_response(status)
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        yield srv.server_port, seen_hosts
    finally:
        srv.shutdown()
        srv.server_close()
        thread.join(timeout=2)


# =============================================================================
# 1. Shared IP-pinning no-proxy transport & atomic writes
# =============================================================================


def test_shared_public_ip_policy_matches_between_fetch_and_mcp_network() -> None:
    non_public = [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "224.0.0.1",
        "::1",
        "fe80::1",
        "fc00::1",
        "::ffff:127.0.0.1",
        "64:ff9b::169.254.169.254",
        "64:ff9b:1::8.8.8.8",
        "2002:0808:0808::1",
        "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
        "2001:db8::5efe:192.0.2.1",
    ]
    for raw in non_public:
        ip = ipaddress.ip_address(raw)
        assert not _network.is_public_ip(ip), raw
        assert not _project._is_public_ip(ip), raw
        assert not mcp_network._public(ip), raw

    for raw in ("93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"):
        ip = ipaddress.ip_address(raw)
        assert _network.is_public_ip(ip), raw
        assert _project._is_public_ip(ip), raw
        assert mcp_network._public(ip), raw


def test_fetch_pins_ip_preserves_host_header_and_ignores_env_proxies(monkeypatch) -> None:
    payload = json.dumps(POINT_FC).encode("utf-8")
    with _local_http_server(
        {"/points.geojson": (200, {"Content-Type": "application/geo+json"}, payload)}
    ) as (port, seen_hosts):
        # Set broken proxies and clear proxy bypass env vars BEFORE constructing a
        # fresh opener, so ProxyHandler({}) is genuinely exercised against env proxies.
        monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:1")
        monkeypatch.delenv("NO_PROXY", raising=False)
        monkeypatch.delenv("no_proxy", raising=False)

        connected_targets: list[tuple[str, int]] = []
        real_getaddrinfo = socket.getaddrinfo
        real_create = socket.create_connection

        def fake_getaddrinfo(host: str, port_arg: Any, *args: Any, **kwargs: Any):
            if host == "geo.example.test":
                return [
                    (
                        socket.AF_INET,
                        socket.SOCK_STREAM,
                        socket.IPPROTO_TCP,
                        "",
                        ("93.184.216.34", port_arg or 0),
                    )
                ]
            return real_getaddrinfo(host, port_arg, *args, **kwargs)

        def fake_create_connection(
            address: tuple[str, int], timeout: Any = None, source_address: Any = None
        ):
            connected_targets.append(address)
            if address[0] == "93.184.216.34":
                return real_create(("127.0.0.1", port), timeout, source_address)
            return real_create(address, timeout, source_address)

        fresh_opener = _network.build_pinned_opener(
            redirect_handler=_project.fetch._PublicOnlyRedirectHandler(),
            getaddrinfo=fake_getaddrinfo,
            create_connection=fake_create_connection,
        )
        monkeypatch.setattr(_project.fetch, "_GEOJSON_OPENER", fresh_opener)
        monkeypatch.setattr(_project.fetch.socket, "getaddrinfo", fake_getaddrinfo)
        monkeypatch.setattr(_project.fetch.socket, "create_connection", fake_create_connection)

        fc = _project.load_featurecollection(f"http://geo.example.test:{port}/points.geojson")
        assert fc == POINT_FC
        # TCP connected strictly to the pinned public IP, not the hostname.
        assert connected_targets == [("93.184.216.34", port)]
        # HTTP Host header retained the original hostname and port.
        assert seen_hosts == [f"geo.example.test:{port}"]


def test_fetch_blocks_dns_rebinding_between_check_and_connect(monkeypatch) -> None:
    calls = {"count": 0}

    def rebinding_getaddrinfo(host: str, port_arg: Any, *args: Any, **kwargs: Any):
        calls["count"] += 1
        # First call (_assert_public_url) sees a public IP;
        # second call (connect) rebinds to loopback.
        ip = "93.184.216.34" if calls["count"] == 1 else "127.0.0.1"
        return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, port_arg or 0))]

    def fail_if_connected(*args: Any, **kwargs: Any):
        pytest.fail("TCP connection must not be opened after DNS rebinding to loopback")

    monkeypatch.setattr(_project.fetch.socket, "getaddrinfo", rebinding_getaddrinfo)
    monkeypatch.setattr(_project.fetch.socket, "create_connection", fail_if_connected)

    with pytest.raises(ValueError, match="non-public address"):
        _project.load_featurecollection("http://rebind.example.test/data.geojson")
    assert calls["count"] == 2


def test_fetch_blocks_redirect_to_non_public_address_and_rejects_file_scheme(monkeypatch) -> None:
    with _local_http_server(
        {"/redirect": (302, {"Location": "http://169.254.169.254/latest/meta-data/"}, b"")}
    ) as (port, _):
        real_create = socket.create_connection

        def fake_getaddrinfo(host: str, port_arg: Any, *args: Any, **kwargs: Any):
            if host == "geo.example.test":
                return [
                    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port_arg or 0))
                ]
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (host, port_arg or 0))]

        def fake_create_connection(
            address: tuple[str, int], timeout: Any = None, source_address: Any = None
        ):
            if address[0] == "93.184.216.34":
                return real_create(("127.0.0.1", port), timeout, source_address)
            pytest.fail(f"must not connect to {address}")

        monkeypatch.setattr(_project.fetch.socket, "getaddrinfo", fake_getaddrinfo)
        monkeypatch.setattr(_project.fetch.socket, "create_connection", fake_create_connection)

        with pytest.raises(ValueError, match="non-public address"):
            _project.load_featurecollection(f"http://geo.example.test:{port}/redirect")

    # Non-HTTP(S) schemes like file:// are omitted from the pinned opener entirely.
    with pytest.raises(URLError, match="unknown url type"):
        _project.fetch._GEOJSON_OPENER.open("file:///etc/hosts")


def test_pinned_https_connection_preserves_sni_and_falls_back_across_public_ips(
    monkeypatch,
) -> None:
    # Building a pinned opener without an explicit context must defer TLS setup.
    monkeypatch.setattr(
        ssl,
        "create_default_context",
        lambda *a, **k: pytest.fail("default SSLContext must not be created at opener build time"),
    )
    opener = _network.build_pinned_opener()
    assert opener is not None

    attempted: list[tuple[str, int]] = []
    wrapped_sni: list[str | None] = []

    class FakeSocket:
        closed = False

        def close(self) -> None:
            self.closed = True

    class StubSSLContext(ssl.SSLContext):
        def wrap_socket(self, sock: Any, *args: Any, **kwargs: Any) -> Any:
            wrapped_sni.append(kwargs.get("server_hostname"))
            return sock

    ctx = StubSSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE

    def fake_getaddrinfo(host: str, port: Any):
        assert host == "secure.example.test"
        return [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.35", port)),
        ]

    def fake_create_connection(address: tuple[str, int], timeout: Any, source_address: Any):
        attempted.append(address)
        if address[0] == "93.184.216.34":
            raise OSError("first IP unreachable")
        return FakeSocket()

    conn = _network.PinnedHTTPSConnection(
        "secure.example.test",
        443,
        context=ctx,
        getaddrinfo=fake_getaddrinfo,
        create_connection=fake_create_connection,  # type: ignore[arg-type]
    )
    conn.connect()
    assert attempted == [("93.184.216.34", 443), ("93.184.216.35", 443)]
    assert wrapped_sni == ["secure.example.test"]

    # Mixed public + private DNS result fails closed before opening any socket.
    mixed_conn = _network.PinnedHTTPConnection(
        "mixed.example.test",
        80,
        getaddrinfo=lambda _h, p: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", p)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", p)),
        ],
        create_connection=lambda *a, **k: pytest.fail("must not connect"),
    )
    with pytest.raises(_network.NonPublicAddressError):
        mixed_conn.connect()


def test_atomic_writes_protect_export_html_live_to_image_and_render(
    server: Any, sample_project: str, tmp_path: Path, monkeypatch
) -> None:
    # 1. export_html atomic failure leaves existing file untouched and cleans temp files.
    html_file = tmp_path / "map.html"
    html_file.write_text("original-html", encoding="utf-8")

    def boom_replace(src: Any, dst: Any) -> None:
        raise OSError("simulated disk error")

    real_replace = os.replace
    monkeypatch.setattr(authoring.os, "replace", boom_replace)
    with pytest.raises(UnexpectedToolError):
        _call_raw(
            server,
            "export_html",
            path=sample_project,
            out_path="map.html",
            overwrite=True,
        )
    assert html_file.read_text(encoding="utf-8") == "original-html"
    assert not list(tmp_path.glob(".map.html.*"))

    # 2. live_to_image atomic failure leaves existing PNG untouched and cleans temp files.
    png_file = tmp_path / "snap.png"
    png_file.write_bytes(b"original-png")
    fake_png = cli_render.encode_png(2, 2, b"\xff\x00\x00\xff" * 4)
    data_url = "data:image/png;base64," + base64.b64encode(fake_png).decode("ascii")

    class FakeRelay:
        def call(self, method: str, params: Any = None, timeout: Any = None) -> Any:
            assert method == "toImage"
            return data_url

    monkeypatch.setattr(mcp_live, "require", lambda: FakeRelay())
    with pytest.raises(UnexpectedToolError):
        _call_raw(server, "live_to_image", out_path="snap.png", overwrite=True)
    assert png_file.read_bytes() == b"original-png"
    assert not list(tmp_path.glob(".snap.png.*"))

    # 3. cli/render.py atomic failure cleans up temp files too.
    render_file = tmp_path / "out.png"
    render_file.write_bytes(b"original-render")
    with pytest.raises(OSError, match="simulated disk error"):
        cli_render.render_project(tmp_path / sample_project, render_file, width=64, height=64)
    assert render_file.read_bytes() == b"original-render"
    assert not list(tmp_path.glob(".out.png.*"))

    # Restore os.replace and verify both MCP tools write atomically on success.
    monkeypatch.setattr(authoring.os, "replace", real_replace)
    res_html = _call(
        server, "export_html", path=sample_project, out_path="map.html", overwrite=True
    )
    assert res_html["bytes"] == html_file.stat().st_size
    assert "GeoLibre" in html_file.read_text(encoding="utf-8")

    res_png = _call(server, "live_to_image", out_path="snap.png", overwrite=True)
    assert res_png["bytes"] == len(fake_png)
    assert png_file.read_bytes() == fake_png

    # Newly created atomic exports inherit umask-default mode (matching Path.write_bytes),
    # while newly created project files keep owner-only 0o600 permissions.
    if os.name == "posix":
        ref_file = tmp_path / "reference.bin"
        ref_file.write_bytes(b"ref")
        expected_mode = stat.S_IMODE(ref_file.stat().st_mode)
        fresh_html = tmp_path / "fresh.html"
        _call(server, "export_html", path=sample_project, out_path="fresh.html")
        assert stat.S_IMODE(fresh_html.stat().st_mode) == expected_mode
        fresh_proj = tmp_path / "private_project.geolibre.json"
        _call(server, "create_project", path="private_project.geolibre.json", name="Private")
        assert stat.S_IMODE(fresh_proj.stat().st_mode) == 0o600


# =============================================================================
# 2. MCP validate_project and render_project_image tools
# =============================================================================


def test_mcp_validate_project_valid_invalid_strict_and_workspace_confinement(
    server: Any, sample_project: str, tmp_path: Path
) -> None:
    report = _call(server, "validate_project", path=sample_project)
    assert report["valid"] is True
    assert report["passed"] is True
    assert report["layerCount"] == 1
    assert report["featureCount"] == 2
    assert report["errors"] == []
    assert report["warnings"] == []

    # Invalid project: non-WGS84 coords, duplicate layer id, and credential leak.
    bad_path = tmp_path / "bad.geolibre.json"
    bad_project = {
        "layers": [
            {
                "id": "dup",
                "name": "Bad Coords",
                "type": "geojson",
                "geojson": {
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "properties": {},
                            "geometry": {"type": "Point", "coordinates": [500000, 4500000]},
                        }
                    ],
                },
            },
            {
                "id": "dup",
                "name": "Leak",
                "type": "geojson",
                "source": {"url": "https://example.com/a?token=ghp_1234567890abcdefghij123456"},
            },
        ]
    }
    bad_path.write_text(json.dumps(bad_project), encoding="utf-8")
    bad_report = _call(server, "validate_project", path="bad.geolibre.json")
    assert bad_report["valid"] is False
    codes = {err["code"] for err in bad_report["errors"]}
    assert {"duplicate_layer_id", "non_wgs84_coords", "credential_leak"} <= codes
    assert any(w["code"] == "missing_version" for w in bad_report["warnings"])

    # Strict mode fails on warnings even without errors.
    warn_only = tmp_path / "warn.geolibre.json"
    warn_only.write_text(json.dumps({"layers": []}), encoding="utf-8")
    assert _call(server, "validate_project", path="warn.geolibre.json")["valid"] is True
    strict_res = _call(server, "validate_project", path="warn.geolibre.json", strict=True)
    assert strict_res["valid"] is False

    # check_files confines local sourcePath checks to the workspace AND still
    # validates inline GeoJSON and counts features on the same layer.
    escape_project = tmp_path / "escape.geolibre.json"
    escape_project.write_text(
        json.dumps(
            {
                "version": "0.2.0",
                "layers": [
                    {
                        "id": "ext",
                        "name": "External",
                        "type": "geojson",
                        "sourcePath": "/etc/passwd",
                        "geojson": {
                            "type": "FeatureCollection",
                            "features": [
                                {
                                    "type": "Feature",
                                    "properties": {},
                                    "geometry": {"type": "Point", "coordinates": [500, 0]},
                                }
                            ],
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    esc_report = _call(server, "validate_project", path="escape.geolibre.json", check_files=True)
    assert esc_report["valid"] is False
    assert esc_report["featureCount"] == 1
    assert {e["code"] for e in esc_report["errors"]} == {
        "source_file_outside_workspace",
        "non_wgs84_coords",
    }

    # Project path outside workspace is rejected.
    err = _call_error(server, "validate_project", path="/etc/passwd")
    assert "outside this server's workspace" in err


def test_mcp_render_project_image_png_svg_geopdf_confinement_and_errors(
    server: Any, sample_project: str, tmp_path: Path, monkeypatch
) -> None:
    # 1. PNG written to workspace returns ImageContent + metadata.
    raw_res = _call_raw(
        server,
        "render_project_image",
        path=sample_project,
        out_path="preview.png",
        width=200,
        height=150,
    )
    meta = raw_res.structured_content
    out_png = tmp_path / "preview.png"
    assert out_png.is_file()
    png_bytes = out_png.read_bytes()
    assert png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    assert meta["path"] == str(out_png.resolve())
    assert meta["format"] == "png"
    assert meta["width"] == 200
    assert meta["height"] == 150
    assert meta["featureCount"] == 2
    assert meta["bytes"] == len(png_bytes)
    assert len(raw_res.content) == 1
    assert isinstance(raw_res.content[0], ImageContent)
    assert raw_res.content[0].mime_type == "image/png"
    assert base64.b64decode(raw_res.content[0].data) == png_bytes

    # Overwrite guard works on existing output.
    assert "already exists" in _call_error(
        server, "render_project_image", path=sample_project, out_path="preview.png"
    )
    _call(
        server,
        "render_project_image",
        path=sample_project,
        out_path="preview.png",
        width=128,
        height=96,
        bbox=[-86.0, 34.5, -83.0, 36.5],
        overwrite=True,
    )

    # 2. In-memory PNG (out_path omitted) returns ImageContent without creating files.
    before_files = set(tmp_path.iterdir())
    mem_res = _call_raw(server, "render_project_image", path=sample_project, width=100, height=80)
    assert set(tmp_path.iterdir()) == before_files
    assert "path" not in mem_res.structured_content
    assert mem_res.structured_content["format"] == "png"
    assert base64.b64decode(mem_res.content[0].data).startswith(b"\x89PNG\r\n\x1a\n")

    # 3. SVG and GeoPDF outputs.
    svg_meta = _call(
        server,
        "render_project_image",
        path=sample_project,
        out_path="map.svg",
        width=160,
        height=120,
    )
    assert svg_meta["format"] == "svg"
    assert "<svg" in (tmp_path / "map.svg").read_text(encoding="utf-8")

    pdf_meta = _call(
        server,
        "render_project_image",
        path=sample_project,
        out_path="map.pdf",
        fmt="geopdf",
        width=160,
        height=120,
    )
    assert pdf_meta["format"] == "geopdf"
    assert (tmp_path / "map.pdf").read_bytes().startswith(b"%PDF-1.7")

    # 4. Confinement and parameter validation.
    assert "outside this server's workspace" in _call_error(
        server, "render_project_image", path="/etc/passwd"
    )
    assert "outside this server's workspace" in _call_error(
        server, "render_project_image", path=sample_project, out_path="../escape.png"
    )
    assert "Refusing to write" in _call_error(
        server, "render_project_image", path=sample_project, out_path="bad.txt"
    )
    assert "between 32 and 4096" in _call_error(
        server, "render_project_image", path=sample_project, width=16, height=100
    )
    assert "between 32 and 4096" in _call_error(
        server, "render_project_image", path=sample_project, width=5000, height=100
    )
    assert "4-element" in _call_error(
        server, "render_project_image", path=sample_project, bbox=[0, 1, 2]
    )
    assert "does not match" in _call_error(
        server, "render_project_image", path=sample_project, out_path="mismatch.png", fmt="svg"
    )
    assert "out_path is required" in _call_error(
        server, "render_project_image", path=sample_project, fmt="svg"
    )
    assert "Unsupported render format" in _call_error(
        server, "render_project_image", path=sample_project, fmt="atlas"
    )

    # 5. Graceful actionable error when renderer raises RuntimeError / ImportError.
    def failing_renderer(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("Playwright browser binary not installed")

    monkeypatch.setattr(cli_render, "render_project", failing_renderer)
    err = _call_error(server, "render_project_image", path=sample_project)
    assert "Headless image rendering failed" in err
    assert "Playwright browser binary not installed" in err


# =============================================================================
# 3. Streaming layers, Model Builder, and appParameters parity
# =============================================================================


def test_streaming_layer_builders_authoring_map_and_mcp(
    server: Any, sample_project: str, tmp_path: Path, monkeypatch
) -> None:
    polygon_fence = _project.streaming_geofence(
        "Depot",
        "polygon",
        ring=[[-84.0, 35.9], [-83.8, 35.9], [-83.8, 36.1], [-84.0, 36.1]],
        geofence_id="gf-depot",
    )
    circle_fence = _project.streaming_geofence(
        "Airport",
        "circle",
        center=[-83.99, 35.81],
        radius_meters=2500,
        geofence_id="gf-airport",
    )
    assert polygon_fence["kind"] == "polygon"
    assert circle_fence == {
        "id": "gf-airport",
        "name": "Airport",
        "kind": "circle",
        "center": [-83.99, 35.81],
        "radiusMeters": 2500.0,
    }

    # Test all 4 protocols.
    for proto, url, topic in (
        ("websocket", "wss://stream.example.com/vehicles", None),
        ("sse", "https://stream.example.com/events", None),
        ("mqtt", "wss://broker.example.com/mqtt", "fleet/+/pos"),
        ("sensorthings", "https://st.example.com/v1.1/Observations", "Datastreams(1)/Observations"),
    ):
        layer = _project.streaming_layer(
            f"Live {proto}",
            proto,
            url,
            topic=topic,
            entity_id_field="vehicle_id",
            timestamp_field="ts",
            trail_max_points=120,
            max_entities=1000,
            temporal_window_ms=60000,
            poll_interval_ms=5000 if proto == "sensorthings" else None,
            geofences=[polygon_fence, circle_fence],
            fillColor="#ef4444",
        )
        assert layer["type"] == "streaming"
        assert layer["source"] == {"type": "geojson"}
        assert layer["geojson"] == {"type": "FeatureCollection", "features": []}
        assert layer["style"]["fillColor"] == "#ef4444"
        cfg = layer["streaming"]
        assert cfg["protocol"] == proto
        assert cfg["url"] == url
        assert cfg["entityIdField"] == "vehicle_id"
        assert cfg["timestampField"] == "ts"
        assert cfg["trailMaxPoints"] == 120
        assert cfg["maxEntities"] == 1000
        assert cfg["temporalWindowMs"] == 60000.0
        assert len(cfg["geofences"]) == 2

    # Validation checks.
    with pytest.raises(ValueError, match="protocol"):
        _project.streaming_layer("Bad", "grpc", "https://example.com")
    with pytest.raises(ValueError, match="must use one of"):
        _project.streaming_layer("Bad", "websocket", "https://example.com/ws")
    with pytest.raises(ValueError, match="credentials"):
        _project.streaming_layer("Bad", "websocket", "wss://user:secret@example.com/ws")
    with pytest.raises(ValueError, match="relative path"):
        _project.streaming_layer(
            "Bad", "sensorthings", "https://st.example.com/v1.1", topic="https://evil.test/x"
        )
    with pytest.raises(ValueError, match="positive integer"):
        _project.streaming_layer("Bad", "sse", "https://example.com/sse", trail_max_points=0)
    with pytest.raises(ValueError, match="WGS84"):
        _project.streaming_geofence("Bad", "circle", center=[200, 0], radius_meters=100)

    # Credential redaction sweeps streaming URL query tokens.
    proj = _project.build_empty_project("Stream")
    authoring.add_streaming_layer(
        proj,
        "Fleet",
        "websocket",
        "wss://stream.example.com/live?token=secret123",
    )
    described = authoring.describe_project(proj)
    assert "secret123" not in json.dumps(described)
    assert described["layers"][0]["streaming"]["protocol"] == "websocket"

    # Map convenience method.
    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: "http://127.0.0.1:0/")
    monkeypatch.setattr(gmod, "app_port", lambda: 0)
    m = Map()
    lid = m.add_streaming_layer(
        "Fleet",
        "mqtt",
        "wss://broker.example.com/mqtt",
        topic="fleet/pos",
        trail_max_points=50,
        geofences=[circle_fence],
        fillColor="#22c55e",
    )
    assert m.project["layers"][-1]["id"] == lid
    assert m.project["layers"][-1]["streaming"]["topic"] == "fleet/pos"

    # MCP add_streaming_layer tool.
    res = _call(
        server,
        "add_streaming_layer",
        path=sample_project,
        name="Live Buses",
        protocol="sse",
        url="https://transit.example.com/events",
        trail_max_points=32,
        geofences=[circle_fence],
        style={"circleRadius": 8},
    )
    assert res["protocol"] == "sse"
    saved = json.loads((tmp_path / sample_project).read_text(encoding="utf-8"))
    stream_layer = next(layer for layer in saved["layers"] if layer["id"] == res["addedLayerId"])
    assert stream_layer["type"] == "streaming"
    assert stream_layer["streaming"]["trailMaxPoints"] == 32
    assert stream_layer["style"]["circleRadius"] == 8

    # Style key colliding with builder parameter is rejected.
    err = _call_error(
        server,
        "add_streaming_layer",
        path=sample_project,
        name="Collision",
        protocol="sse",
        url="https://transit.example.com/events",
        style={"topic": "sneaky"},
    )
    assert "topic" in err


def test_model_builder_builders_authoring_map_and_mcp(
    server: Any, sample_project: str, tmp_path: Path, monkeypatch
) -> None:
    steps = [
        _project.processing_model_step(
            "buffer", {"distance": 5, "units": "kilometers"}, step_id="s1"
        ),
        _project.processing_model_step("dissolve", {}, step_id="s2", input_param="layer"),
    ]
    graph = _project.processing_model_graph(
        nodes=[
            _project.model_graph_node("in-1", "input", x=40, y=80, layer_id="Cities"),
            _project.model_graph_node(
                "buf-1",
                "tool",
                x=260,
                y=80,
                tool_id="buffer",
                provider="vector",
                parameters={"distance": 5, "units": "kilometers"},
            ),
            _project.model_graph_node("out-1", "output", x=480, y=80, name="Buffered Cities"),
        ],
        edges=[
            _project.model_graph_edge("in-1", "output", "buf-1", "layer", edge_id="e1"),
            _project.model_graph_edge("buf-1", "output", "out-1", "input", edge_id="e2"),
        ],
    )
    model = _project.processing_model("Buffer Pipeline", steps=steps, graph=graph, model_id="m-buf")
    assert model["id"] == "m-buf"
    assert len(model["steps"]) == 2
    assert len(model["graph"]["nodes"]) == 3
    assert len(model["graph"]["edges"]) == 2

    # Validation checks.
    with pytest.raises(ValueError, match="at least one step or a graph"):
        _project.processing_model("Empty")
    with pytest.raises(ValueError, match="self-edge"):
        _project.model_graph_edge("a", "out", "a", "in")
    with pytest.raises(ValueError, match="unknown node"):
        _project.processing_model_graph(
            nodes=[{"id": "a", "kind": "input"}],
            edges=[{"id": "e1", "from": "a", "fromPort": "out", "to": "missing", "toPort": "in"}],
        )

    # Max body nesting depth (16) enforced.
    deep_graph: dict[str, Any] = {
        "nodes": [{"id": "leaf", "kind": "output", "name": "Leaf"}],
        "edges": [],
    }
    for i in range(17):
        deep_graph = {
            "nodes": [{"id": f"iter-{i}", "kind": "iterate-features", "body": deep_graph}],
            "edges": [],
        }
    with pytest.raises(ValueError, match="maximum depth"):
        _project.processing_model("TooDeep", graph=deep_graph)

    # MCP add_model resolves input node layerId by layer name ("Cities" -> UUID).
    added = _call(
        server,
        "add_model",
        path=sample_project,
        name="Buffer Pipeline",
        steps=steps,
        graph=graph,
        model_id="m-buf",
    )
    saved = json.loads((tmp_path / sample_project).read_text(encoding="utf-8"))
    cities_id = saved["layers"][0]["id"]
    assert added["model"]["graph"]["nodes"][0]["layerId"] == cities_id

    # Duplicate id fails without overwrite, succeeds with overwrite=True.
    assert "already exists" in _call_error(
        server, "add_model", path=sample_project, name="Dup", steps=steps, model_id="m-buf"
    )
    # MCP add_app_parameter preserves explicit null on AOI parameters in both directions.
    aoi_null_val = _call(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="aoi_null_val",
        param_type="aoi",
        value=None,
        default_value=SAMPLE_POLYGON,
    )
    assert aoi_null_val["appParameter"]["value"] is None
    assert aoi_null_val["appParameter"]["defaultValue"] == SAMPLE_POLYGON

    aoi_null_default = _call(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="aoi_null_default",
        param_type="aoi",
        value=SAMPLE_POLYGON,
        default_value=None,
    )
    assert aoi_null_default["appParameter"]["value"] == SAMPLE_POLYGON
    assert aoi_null_default["appParameter"]["defaultValue"] is None

    replaced = _call(
        server,
        "add_model",
        path=sample_project,
        name="Buffer Pipeline v2",
        steps=steps,
        model_id="m-buf",
        overwrite=True,
    )
    assert replaced["model"]["name"] == "Buffer Pipeline v2"

    # MCP add_model redacts credentials in its returned model payload while keeping
    # the persisted project lossless; export_html / redact_credentials scrubs them too.
    secret_model_res = _call(
        server,
        "add_model",
        path=sample_project,
        name="Secret Step",
        model_id="m-sec",
        steps=[
            {
                "toolId": "fetch",
                "parameters": {
                    "url": "https://example.com/s?token=MCPMODELSECRET",
                    "apiKey": "MCPKEY",
                },
            }
        ],
    )
    assert "MCPMODELSECRET" not in json.dumps(secret_model_res["model"])
    assert "MCPKEY" not in json.dumps(secret_model_res["model"])
    assert "MCPMODELSECRET" in (tmp_path / sample_project).read_text(encoding="utf-8")
    _call(server, "export_html", path=sample_project, out_path="redacted_model.html")
    exported_html = (tmp_path / "redacted_model.html").read_text(encoding="utf-8")
    assert "MCPMODELSECRET" not in exported_html
    assert "MCPKEY" not in exported_html
    _call(server, "remove_model", path=sample_project, model="m-sec")

    listed = _call(server, "list_models", path=sample_project)
    assert len(listed["models"]) == 1
    assert listed["models"][0]["id"] == "m-buf"

    described = _call(server, "describe_project", path=sample_project)
    assert len(described["models"]) == 1

    removed = _call(server, "remove_model", path=sample_project, model="m-buf")
    assert removed["models"] == []
    saved_after = json.loads((tmp_path / sample_project).read_text(encoding="utf-8"))
    assert "models" not in saved_after

    # Map methods.
    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: "http://127.0.0.1:0/")
    monkeypatch.setattr(gmod, "app_port", lambda: 0)
    m = Map()
    m.add_geojson(POINT_FC, name="Cities")
    m_added = m.add_model("Chain", steps=steps, model_id="m-1")
    assert m_added["id"] == "m-1"
    assert len(m.list_models()) == 1
    m.remove_model("m-1")
    assert m.list_models() == []


def test_app_parameters_builders_authoring_map_and_mcp(
    server: Any, sample_project: str, tmp_path: Path, monkeypatch
) -> None:
    p_num = _project.app_parameter(
        "buffer_km",
        "number",
        label="Buffer Radius",
        description="Distance around cities",
        min_value=1,
        max_value=50,
        value=10,
        default_value=5,
        step=0.5,
        unit="km",
    )
    assert p_num == {
        "id": "buffer_km",
        "label": "Buffer Radius",
        "description": "Distance around cities",
        "type": "number",
        "min": 1.0,
        "max": 50.0,
        "value": 10.0,
        "defaultValue": 5.0,
        "step": 0.5,
        "unit": "km",
    }

    p_sel = _project.app_parameter(
        "metric",
        "select",
        options=["pop", {"value": "density", "label": "Density"}],
        default_value="pop",
    )
    assert p_sel["options"] == [{"value": "pop"}, {"value": "density", "label": "Density"}]
    assert p_sel["value"] == "pop"

    p_bool = _project.app_parameter("dissolve_out", "boolean", value=True, default_value=False)
    assert p_bool["value"] is True and p_bool["defaultValue"] is False

    p_dates = _project.app_parameter(
        "window",
        "date-range",
        value=["2024-01-01", "2024-12-31"],
        min_date="2020-01-01",
        max_date="2025-12-31",
    )
    assert p_dates["value"] == ["2024-01-01", "2024-12-31"]
    assert p_dates["minDate"] == "2020-01-01"
    assert p_dates["maxDate"] == "2025-12-31"

    p_aoi = _project.app_parameter("study_area", "aoi", value=SAMPLE_POLYGON, default_value=None)
    assert p_aoi["value"] == SAMPLE_POLYGON
    assert p_aoi["defaultValue"] is None

    # Validation checks.
    with pytest.raises(ValueError, match="param_id"):
        _project.app_parameter("1invalid", "boolean")
    with pytest.raises(ValueError, match="max_value"):
        _project.app_parameter("bad_num", "number", min_value=10, max_value=5)
    with pytest.raises(ValueError, match="within"):
        _project.app_parameter("bad_num", "number", min_value=0, max_value=10, value=25)
    with pytest.raises(ValueError, match="not in options"):
        _project.app_parameter("bad_sel", "select", options=["a", "b"], value="c")
    with pytest.raises(ValueError, match="boolean"):
        _project.app_parameter("bad_bool", "boolean", value="yes")
    with pytest.raises(ValueError, match="date-range"):
        _project.app_parameter("bad_date", "date-range")
    with pytest.raises(ValueError, match="Polygon"):
        _project.app_parameter("bad_aoi", "aoi", value={"type": "Point", "coordinates": [0, 0]})

    # MCP add_app_parameter, list_app_parameters, set_app_parameters, remove_app_parameter.
    added = _call(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="buffer_km",
        param_type="number",
        label="Buffer Radius",
        min_value=1,
        max_value=50,
        value=10,
        default_value=5,
        step=1,
        unit="km",
    )
    assert added["appParameter"]["id"] == "buffer_km"

    assert "already exists" in _call_error(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="buffer_km",
        param_type="number",
    )
    _call(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="buffer_km",
        param_type="number",
        value=20,
        overwrite=True,
    )

    # MCP add_app_parameter preserves explicit null on AOI parameters in both directions.
    aoi_null_val = _call(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="aoi_null_val",
        param_type="aoi",
        value=None,
        default_value=SAMPLE_POLYGON,
    )
    assert aoi_null_val["appParameter"]["value"] is None
    assert aoi_null_val["appParameter"]["defaultValue"] == SAMPLE_POLYGON

    aoi_null_default = _call(
        server,
        "add_app_parameter",
        path=sample_project,
        param_id="aoi_null_default",
        param_type="aoi",
        value=SAMPLE_POLYGON,
        default_value=None,
    )
    assert aoi_null_default["appParameter"]["value"] == SAMPLE_POLYGON
    assert aoi_null_default["appParameter"]["defaultValue"] is None

    replaced = _call(
        server,
        "set_app_parameters",
        path=sample_project,
        parameters=[p_num, p_sel, p_bool, p_dates, p_aoi],
    )
    assert [p["id"] for p in replaced["appParameters"]] == [
        "buffer_km",
        "metric",
        "dissolve_out",
        "window",
        "study_area",
    ]

    listed = _call(server, "list_app_parameters", path=sample_project)
    assert len(listed["appParameters"]) == 5

    described = _call(server, "describe_project", path=sample_project)
    assert len(described["appParameters"]) == 5

    # Full project containing streaming + model + appParameters validates cleanly via CLI validator!
    _call(
        server,
        "add_streaming_layer",
        path=sample_project,
        name="Sensors",
        protocol="sensorthings",
        url="https://st.example.com/v1.1",
        poll_interval_ms=3000,
    )
    _call(
        server,
        "add_model",
        path=sample_project,
        name="Buffer",
        steps=[{"toolId": "buffer", "parameters": {"distance": 10}}],
    )
    val_report = _call(server, "validate_project", path=sample_project)
    assert val_report["valid"] is True
    assert val_report["errors"] == []

    # Removing and clearing appParameters.
    after_remove = _call(server, "remove_app_parameter", path=sample_project, param_id="metric")
    assert len(after_remove["appParameters"]) == 4
    cleared = _call(server, "set_app_parameters", path=sample_project, parameters=[])
    assert cleared["appParameters"] == []
    assert "appParameters" not in json.loads(
        (tmp_path / sample_project).read_text(encoding="utf-8")
    )

    # Map methods.
    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: "http://127.0.0.1:0/")
    monkeypatch.setattr(gmod, "app_port", lambda: 0)
    m = Map()
    m.add_app_parameter("threshold", "number", min_value=0, max_value=100, value=25)
    assert len(m.list_app_parameters()) == 1
    m.set_app_parameters([p_sel, p_bool])
    assert [p["id"] for p in m.list_app_parameters()] == ["metric", "dissolve_out"]
    m.remove_app_parameter("metric")
    assert [p["id"] for p in m.list_app_parameters()] == ["dissolve_out"]


def test_extra_edge_cases_for_network_streaming_models_and_app_params() -> None:
    # _network edge cases: empty DNS result, gaierror, TLS wrap failure closes raw socket.
    with pytest.raises(ValueError, match="Could not resolve"):
        _network.extract_public_addresses([])
    with pytest.raises(ValueError, match="Could not resolve"):
        _network.resolve_public_addresses(
            "missing.test",
            80,
            getaddrinfo=lambda _h, _p: (_ for _ in ()).throw(socket.gaierror("nxdomain")),
        )

    closed = {"flag": False}

    class FailingSocket:
        def close(self) -> None:
            closed["flag"] = True

    class FailingContext(ssl.SSLContext):
        def wrap_socket(self, sock: Any, *args: Any, **kwargs: Any) -> Any:
            raise OSError("tls handshake failed")

    failing_ctx = FailingContext(ssl.PROTOCOL_TLS_CLIENT)
    failing_ctx.check_hostname = False
    failing_ctx.verify_mode = ssl.CERT_NONE

    conn = _network.PinnedHTTPSConnection(
        "tlsfail.example.test",
        443,
        context=failing_ctx,
        getaddrinfo=lambda _h, p: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", p))
        ],
        create_connection=lambda _a, _t, _s: FailingSocket(),  # type: ignore[arg-type]
    )
    with pytest.raises(OSError, match="tls handshake failed"):
        conn.connect()
    assert closed["flag"] is True

    # streaming edge cases: duplicate geofence id, invalid kinds/fields/rings/bounds.
    with pytest.raises(ValueError, match="non-empty string"):
        _project.streaming_geofence("", "circle", center=[0, 0], radius_meters=10)
    with pytest.raises(ValueError, match="kind"):
        _project.streaming_geofence("Bad", "line")
    with pytest.raises(ValueError, match="at least 3"):
        _project.streaming_geofence("Bad", "polygon", ring=[[0, 0], [1, 1]])
    with pytest.raises(ValueError, match="center"):
        _project.streaming_geofence("Bad", "circle", radius_meters=10)
    with pytest.raises(ValueError, match="radius_meters"):
        _project.streaming_geofence("Bad", "circle", center=[0, 0])
    with pytest.raises(ValueError, match="positive finite"):
        _project.streaming_geofence("Bad", "circle", center=[0, 0], radius_meters=-5)
    with pytest.raises(ValueError, match="duplicate geofence id"):
        _project.streaming_layer(
            "DupFence",
            "sse",
            "https://example.com/sse",
            geofences=[
                {"id": "g1", "name": "A", "kind": "circle", "center": [0, 0], "radiusMeters": 10},
                {"id": "g1", "name": "B", "kind": "circle", "center": [1, 1], "radiusMeters": 10},
            ],
        )
    with pytest.raises(ValueError, match="geofences must be a list"):
        _project.streaming_layer("Bad", "sse", "https://example.com/sse", geofences="nope")  # type: ignore[arg-type]

    # models edge cases: bad provider, step params, duplicate ids, remove by index/name.
    with pytest.raises(ValueError, match="provider"):
        _project.model_graph_node("n1", "tool", tool_id="buffer", provider="unknown")
    with pytest.raises(ValueError, match="step parameters"):
        _project.processing_model_step("buffer", "bad")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="duplicate graph node id"):
        _project.processing_model_graph(
            nodes=[{"id": "n1", "kind": "input"}, {"id": "n1", "kind": "output"}]
        )
    with pytest.raises(ValueError, match="duplicate step id"):
        _project.processing_model(
            "DupStep",
            steps=[
                {"id": "s1", "toolId": "buffer"},
                {"id": "s1", "toolId": "dissolve"},
            ],
        )
    proj = _project.build_empty_project("Models")
    authoring.add_model(proj, "Same", steps=[{"toolId": "buffer"}], model_id="m1")
    authoring.add_model(proj, "Same", steps=[{"toolId": "dissolve"}], model_id="m2")
    with pytest.raises(ValueError, match="several processing models"):
        authoring.remove_model(proj, "Same")
    with pytest.raises(ValueError, match="out of range"):
        authoring.remove_model(proj, 9)
    authoring.remove_model(proj, 0)
    assert [m["id"] for m in authoring.model_summary(proj)] == ["m2"]

    # appParameters edge cases: MultiPolygon AOI, duplicate options, bad step/dates/ids.
    mp = {
        "type": "MultiPolygon",
        "coordinates": [
            [[[0, 0], [1, 0], [1, 1], [0, 0]]],
            [[[2, 2], [3, 2], [3, 3], [2, 2]]],
        ],
    }
    p_mp = _project.app_parameter("multi_aoi", "aoi", value=mp)
    assert p_mp["value"]["type"] == "MultiPolygon"
    assert _project.app_parameter("empty_aoi", "aoi")["value"] is None
    with pytest.raises(ValueError, match="step must be > 0"):
        _project.app_parameter("bad_step", "number", step=0)
    with pytest.raises(ValueError, match="duplicate select option"):
        _project.app_parameter("dup_opt", "select", options=["a", "a"])
    with pytest.raises(ValueError, match="non-empty options"):
        _project.app_parameter("empty_opt", "select", options=[])
    with pytest.raises(ValueError, match="at least 4 positions"):
        _project.app_parameter(
            "bad_ring", "aoi", value={"type": "Polygon", "coordinates": [[[0, 0], [1, 1]]]}
        )
    with pytest.raises(ValueError, match="duplicate app parameter id"):
        authoring.set_app_parameters(
            proj,
            [
                {"id": "dup_p", "type": "boolean", "value": True},
                {"id": "dup_p", "type": "boolean", "value": False},
            ],
        )
    # Auto-generated step IDs never collide with explicit step IDs on other steps.
    mixed_steps_model = _project.processing_model(
        "ReservedStepIds",
        steps=[
            {"id": "step-2", "toolId": "buffer"},
            {"toolId": "dissolve"},
        ],
    )
    assert [s["id"] for s in mixed_steps_model["steps"]] == ["step-2", "step-1"]

    # model_summary and describe_project redact credentials in model parameters while
    # keeping persisted project["models"] lossless.
    secret_proj = _project.build_empty_project("SecretModel")
    authoring.add_model(
        secret_proj,
        "Remote Fetch",
        model_id="m-secret",
        steps=[
            {
                "toolId": "fetch",
                "parameters": {
                    "url": "https://example.com/data?token=SUPERSECRET",
                    "apiKey": "KEY123",
                },
            }
        ],
        graph={
            "nodes": [
                {
                    "id": "n1",
                    "kind": "tool",
                    "toolId": "fetch",
                    "parameters": {"url": "https://example.com/g?api_key=GRAPHSECRET"},
                }
            ],
            "edges": [],
        },
    )
    assert "SUPERSECRET" in json.dumps(secret_proj["models"])
    assert "SUPERSECRET" not in json.dumps(authoring.model_summary(secret_proj))
    assert "KEY123" not in json.dumps(authoring.model_summary(secret_proj))
    assert "GRAPHSECRET" not in json.dumps(authoring.describe_project(secret_proj))

    # redact_credentials sweeps both models and appParameters (including select options/URLs).
    authoring.add_app_parameter(
        secret_proj,
        "endpoint",
        "select",
        options=["https://example.com/a?token=PARAMSECRET"],
        description="Endpoint https://user:pw@example.com/api?api_key=DESCSECRET",
    )
    assert "PARAMSECRET" in json.dumps(secret_proj["appParameters"])
    assert "PARAMSECRET" not in json.dumps(authoring.app_parameter_summary(secret_proj))
    assert "DESCSECRET" not in json.dumps(authoring.app_parameter_summary(secret_proj))
    redacted_proj = _project.redact_credentials(secret_proj)
    redacted_dump = json.dumps(redacted_proj)
    assert "SUPERSECRET" not in redacted_dump
    assert "KEY123" not in redacted_dump
    assert "GRAPHSECRET" not in redacted_dump
    assert "PARAMSECRET" not in redacted_dump
    assert "DESCSECRET" not in redacted_dump

    # date-range normalizes descending endpoints chronologically (including TZ offsets).
    rev_dates = _project.app_parameter("rev", "date-range", value=["2025-12-31", "2025-01-01"])
    assert rev_dates["value"] == ["2025-01-01", "2025-12-31"]
    assert rev_dates["defaultValue"] == ["2025-01-01", "2025-12-31"]
    tz_dates = _project.app_parameter(
        "tz_rev",
        "date-range",
        value=["2025-01-01T12:00:00+00:00", "2025-01-01T13:00:00+02:00"],
    )
    assert tz_dates["value"] == ["2025-01-01T13:00:00+02:00", "2025-01-01T12:00:00+00:00"]

    # Non-AOI value=None behaves identically to omitted across Python and MCP.
    assert (
        _project.app_parameter("num_none", "number", min_value=2, max_value=10, value=None)["value"]
        == 2.0
    )

    with pytest.raises(ValueError, match="no app parameter"):
        authoring.remove_app_parameter(proj, "missing")
