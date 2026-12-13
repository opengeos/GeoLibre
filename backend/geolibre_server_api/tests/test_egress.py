"""Identity-provider requests never reach internal addresses unless allowlisted."""

from __future__ import annotations

import ipaddress
import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from geolibre_server_api import egress, oidc

BLOCKED = [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "240.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fec0::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "2002:7f00:1::",
    "64:ff9b::a9fe:a9fe",
]
PUBLIC = ["93.184.215.14", "2606:4700::1111", "::ffff:93.184.215.14", "64:ff9b::5db8:d70e"]


@pytest.mark.parametrize("address", BLOCKED)
def test_internal_addresses_are_blocked(address):
    assert not egress.address_allowed(ipaddress.ip_address(address), ())


@pytest.mark.parametrize("address", PUBLIC)
def test_public_addresses_pass(address):
    assert egress.address_allowed(ipaddress.ip_address(address), ())


def test_allowlist_admits_internal_networks():
    loopback = (ipaddress.ip_network("127.0.0.0/8"),)
    assert egress.address_allowed(ipaddress.ip_address("127.0.0.1"), loopback)
    assert egress.address_allowed(ipaddress.ip_address("::ffff:127.0.0.1"), loopback)
    assert egress.address_allowed(ipaddress.ip_address("64:ff9b::7f00:1"), loopback)
    assert not egress.address_allowed(ipaddress.ip_address("64:ff9b::a00:1"), loopback)
    assert not egress.address_allowed(ipaddress.ip_address("10.0.0.1"), loopback)


class _Json(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture
def local_server():
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Json)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server.server_address[1]
    server.shutdown()
    server.server_close()


def _fetch(url: str) -> dict:
    with oidc.build_http_client(oidc.build_transport()) as http:
        return oidc.fetch_json(http, "GET", url)


def test_identity_provider_client_refuses_loopback(local_server, monkeypatch):
    monkeypatch.delenv("GEOLIBRE_OIDC_ALLOWED_NETWORKS", raising=False)
    with pytest.raises(oidc.OidcError, match="transport error"):
        _fetch(f"http://localhost:{local_server}/")
    monkeypatch.setenv("GEOLIBRE_OIDC_ALLOWED_NETWORKS", "127.0.0.0/8")
    assert _fetch(f"http://localhost:{local_server}/") == {"ok": True}


def test_connection_goes_to_the_checked_address(local_server, monkeypatch):
    # The name resolves once; a second lookup could return another address.
    lookups = []
    real_getaddrinfo = socket.getaddrinfo

    def resolve(host, port, *args, **kwargs):
        if host != "idp.internal.test":
            return real_getaddrinfo(host, port, *args, **kwargs)
        lookups.append(host)
        address = "127.0.0.1" if len(lookups) == 1 else "192.0.2.1"
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port))]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    monkeypatch.setenv("GEOLIBRE_OIDC_ALLOWED_NETWORKS", "127.0.0.1/32")
    assert _fetch(f"http://idp.internal.test:{local_server}/") == {"ok": True}
    assert lookups == ["idp.internal.test"]


def test_invalid_allowed_network_fails_startup(monkeypatch):
    monkeypatch.setenv("GEOLIBRE_OIDC_ALLOWED_NETWORKS", "127.0.0.1/32, nope")
    with pytest.raises(RuntimeError, match="GEOLIBRE_OIDC_ALLOWED_NETWORKS entry 'nope'"):
        oidc.build_transport()


def test_outbound_deadline_bounds_trickling_headers_and_stalled_body():
    """Per-socket deadline clamping aborts trickling headers and stalled bodies on time."""
    import time

    import httpx

    stop_event = threading.Event()

    def _run_raw_server(mode: str):
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(2)
        port = listener.getsockname()[1]

        def _serve():
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            with conn:
                conn.settimeout(2.0)
                try:
                    conn.recv(4096)
                except OSError:
                    return
                if mode == "trickle_headers":
                    conn.sendall(b"HTTP/1.1 200 OK\r\n")
                    stop_event.wait(0.12)
                    try:
                        conn.sendall(b"X-Slow: 1\r\n")
                    except OSError:
                        return
                    stop_event.wait(3.0)
                else:
                    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n")
                    stop_event.wait(0.12)
                    try:
                        conn.sendall(b"hello")
                    except OSError:
                        return
                    stop_event.wait(3.0)

        thread = threading.Thread(target=_serve, daemon=True)
        thread.start()
        return listener, thread, port

    ssl_context = httpx.create_ssl_context(trust_env=False)
    transport = egress.GuardedTransport(ssl_context, (ipaddress.ip_network("127.0.0.0/8"),))
    try:
        with httpx.Client(transport=transport, timeout=5.0, trust_env=False) as client:
            for mode in ("trickle_headers", "stalled_body"):
                stop_event.clear()
                listener, thread, port = _run_raw_server(mode)
                try:
                    started = time.monotonic()
                    with egress.outbound_deadline(started + 0.35):
                        with pytest.raises(httpx.TimeoutException):
                            with client.stream(
                                "GET", f"http://127.0.0.1:{port}/", timeout=5.0
                            ) as resp:
                                for _chunk in resp.iter_raw():
                                    pass
                    elapsed = time.monotonic() - started
                    # Must abort near the 0.35s wall-clock deadline, far below the 5.0s hop timeout.
                    assert elapsed < 1.5, (mode, elapsed)
                finally:
                    stop_event.set()
                    listener.close()
                    thread.join(timeout=2.0)
    finally:
        transport.close()


@pytest.mark.anyio
async def test_async_guarded_transport_refuses_loopback_and_pins_checked_address(
    local_server, monkeypatch
):
    """AsyncGuardedBackend enforces SSRF allowlists and single-lookup IP pinning."""
    import httpcore
    import httpx

    ssl_context = httpx.create_ssl_context(trust_env=False)
    blocked_transport = egress.AsyncGuardedTransport(ssl_context, allowed=())
    try:
        async with httpx.AsyncClient(
            transport=blocked_transport, timeout=5.0, trust_env=False
        ) as client:
            with pytest.raises(httpx.ConnectError):
                await client.get(f"http://localhost:{local_server}/")
    finally:
        await blocked_transport.aclose()

    # Unix sockets are rejected explicitly.
    backend = egress.AsyncGuardedBackend(allowed=())
    with pytest.raises(httpcore.ConnectError, match="unix sockets are not allowed"):
        await backend.connect_unix_socket("/tmp/unused.sock")

    # DNS lookup runs once and connects directly to the checked address (anti-rebinding).
    lookups: list[str] = []
    real_getaddrinfo = socket.getaddrinfo

    def resolve(host, port, *args, **kwargs):
        if host != "async-idp.internal.test":
            return real_getaddrinfo(host, port, *args, **kwargs)
        lookups.append(host)
        address = "127.0.0.1" if len(lookups) == 1 else "192.0.2.1"
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port))]

    monkeypatch.setattr(socket, "getaddrinfo", resolve)
    allowed_transport = egress.AsyncGuardedTransport(
        ssl_context, allowed=(ipaddress.ip_network("127.0.0.1/32"),)
    )
    try:
        async with httpx.AsyncClient(
            transport=allowed_transport, timeout=5.0, trust_env=False
        ) as client:
            resp = await client.get(f"http://async-idp.internal.test:{local_server}/")
            assert resp.status_code == 200
            assert resp.json() == {"ok": True}
    finally:
        await allowed_transport.aclose()
    assert lookups == ["async-idp.internal.test"]


@pytest.mark.anyio
async def test_async_outbound_deadline_bounds_trickling_headers_and_stalled_body():
    """AsyncGuardedBackend clamps socket I/O to outbound_deadline just like GuardedBackend."""
    import time

    import httpx

    stop_event = threading.Event()

    def _run_raw_server(mode: str):
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", 0))
        listener.listen(2)
        port = listener.getsockname()[1]

        def _serve():
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            with conn:
                conn.settimeout(2.0)
                try:
                    conn.recv(4096)
                except OSError:
                    return
                if mode == "trickle_headers":
                    conn.sendall(b"HTTP/1.1 200 OK\r\n")
                    stop_event.wait(0.12)
                    try:
                        conn.sendall(b"X-Slow: 1\r\n")
                    except OSError:
                        return
                    stop_event.wait(3.0)
                else:
                    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n")
                    stop_event.wait(0.12)
                    try:
                        conn.sendall(b"hello")
                    except OSError:
                        return
                    stop_event.wait(3.0)

        thread = threading.Thread(target=_serve, daemon=True)
        thread.start()
        return listener, thread, port

    ssl_context = httpx.create_ssl_context(trust_env=False)
    transport = egress.AsyncGuardedTransport(ssl_context, (ipaddress.ip_network("127.0.0.0/8"),))
    try:
        async with httpx.AsyncClient(transport=transport, timeout=5.0, trust_env=False) as client:
            for mode in ("trickle_headers", "stalled_body"):
                stop_event.clear()
                listener, thread, port = _run_raw_server(mode)
                try:
                    started = time.monotonic()
                    with egress.outbound_deadline(started + 0.35):
                        with pytest.raises(httpx.TimeoutException):
                            async with client.stream(
                                "GET", f"http://127.0.0.1:{port}/", timeout=5.0
                            ) as resp:
                                async for _chunk in resp.aiter_raw():
                                    pass
                    elapsed = time.monotonic() - started
                    assert elapsed < 1.5, (mode, elapsed)
                finally:
                    stop_event.set()
                    listener.close()
                    thread.join(timeout=2.0)
    finally:
        await transport.aclose()


@pytest.mark.anyio
async def test_async_guarded_backend_aborts_slow_dns_at_deadline(monkeypatch):
    """Slow DNS resolution does not outlive outbound_deadline."""
    import time

    import httpcore

    release_dns = threading.Event()
    active_lock = threading.Lock()
    active = {"current": 0, "peak": 0}

    def _slow_getaddrinfo(host, port, *args, **kwargs):
        with active_lock:
            active["current"] += 1
            active["peak"] = max(active["peak"], active["current"])
        try:
            release_dns.wait(timeout=3.0)
        finally:
            with active_lock:
                active["current"] -= 1
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.215.14", port))]

    monkeypatch.setattr(socket, "getaddrinfo", _slow_getaddrinfo)
    backend = egress.AsyncGuardedBackend(allowed=(), max_dns_concurrency=2)
    started = time.monotonic()
    try:
        for _ in range(4):
            deadline = time.monotonic() + 0.08
            with egress.outbound_deadline(deadline):
                with pytest.raises(httpcore.ConnectTimeout, match="deadline"):
                    await backend.connect_tcp("slow-dns.example", 443, timeout=5.0)
        elapsed = time.monotonic() - started
        assert elapsed < 1.2, elapsed
        # Live resolver threads stay strictly bounded by max_dns_concurrency even across timeouts.
        assert active["peak"] <= 2
    finally:
        release_dns.set()
        backend.close_dns_executor()
