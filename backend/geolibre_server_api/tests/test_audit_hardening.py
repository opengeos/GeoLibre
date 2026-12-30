"""Regression tests for broker origin handling, root_path rate limits, and storage sizing."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import MagicMock

import pytest
from geolibre_server_api.broker import extract_caller_origin
from geolibre_server_api.limits import FixedWindowLimiter, Rate, RateLimitMiddleware
from geolibre_server_api.storage import FileStorage, S3Storage
from starlette.requests import Request


def _make_request(headers: list[tuple[bytes, bytes]]) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/broker/proxy/cred-1",
        "headers": headers,
        "query_string": b"",
    }
    return Request(scope)


def test_extract_caller_origin_does_not_fall_back_on_null_origin() -> None:
    req = _make_request(
        [
            (b"origin", b"null"),
            (b"referer", b"https://allowed.example/map"),
        ]
    )
    assert extract_caller_origin(req) is None


@pytest.mark.anyio
async def test_rate_limit_middleware_strips_root_path() -> None:
    async def _ok_app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    limiter = FixedWindowLimiter()
    mw = RateLimitMiddleware(
        _ok_app,
        auth_rate=Rate(limit=1, window=60),
        api_rate=Rate(limit=100, window=60),
        limiter=limiter,
    )

    fake_proxy = type("Proxy", (), {"networks": ()})()
    fake_app = type("FakeApp", (), {"state": type("State", (), {"trusted_proxy": fake_proxy})()})()
    statuses: list[int] = []
    for _ in range(2):
        scope = {
            "type": "http",
            "method": "POST",
            "root_path": "/geolibre",
            "path": "/geolibre/api/auth/token",
            "headers": [],
            "client": ("203.0.113.10", 12345),
            "app": fake_app,
        }

        async def _receive():
            return {"type": "http.request", "body": b""}

        async def _send(message):
            if message["type"] == "http.response.start":
                statuses.append(message["status"])

        await mw(scope, _receive, _send)

    assert statuses == [200, 429]


def test_file_storage_size_reports_bytes_without_reading(tmp_path: Path) -> None:
    store = FileStorage(str(tmp_path))
    store.put("projects/p1/v1.json", b"1234567890", "application/json")
    assert store.size("projects/p1/v1.json") == 10
    with pytest.raises(KeyError):
        store.size("projects/p1/missing.json")


def test_s3_storage_size_uses_head_object() -> None:
    store = S3Storage.__new__(S3Storage)
    store.bucket = "test-bucket"
    store.client = MagicMock()
    store.client.head_object.return_value = {"ContentLength": 4242}
    assert store.size("projects/p1/v1.json") == 4242
    store.client.head_object.assert_called_once_with(
        Bucket="test-bucket", Key="projects/p1/v1.json"
    )


def test_org_admin_reauth_rejects_unattested_sso_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_idp, clock
) -> None:
    import json

    from conftest import OAUTH_CLIENTS, PUBLIC_URL, _make_app
    from fastapi.testclient import TestClient
    from helpers import (
        admin_token,
        auth,
        configure_idp,
        create_org,
        exchange_code,
        redirect_params,
        sso_sign_in,
    )

    monkeypatch.setenv("GEOLIBRE_OAUTH_CLIENTS", json.dumps(OAUTH_CLIENTS))
    app = _make_app(
        tmp_path / "reauth",
        PUBLIC_URL,
        clock=clock.now,
        oidc_transport=fake_idp.transport,
    )
    try:
        with TestClient(app, base_url=PUBLIC_URL) as client:
            admin = admin_token(client)
            org_id = create_org(client, admin)
            assert configure_idp(client, admin, org_id).status_code == 200
            pol = client.put(
                f"/api/organizations/{org_id}/security-policy",
                headers=auth(admin),
                json={"adminReauthSeconds": 300},
            )
            assert pol.status_code == 200

            # Sign in via OIDC without auth_time and promote to org administrator.
            no_auth_claims = fake_idp.base_claims("u-org-admin", preferred_username="orgadm")
            cb, verifier = sso_sign_in(
                client, fake_idp, "acme", no_auth_claims, scope="write:projects"
            )
            assert cb.status_code == 303
            ex = exchange_code(client, redirect_params(cb)["code"], verifier=verifier)
            assert ex.status_code == 200
            sso_tok = ex.json()["access_token"]
            me = client.get("/api/account", headers=auth(sso_tok)).json()["account"]
            add_res = client.put(
                f"/api/organizations/{org_id}/members",
                headers=auth(admin),
                json={"username": me["username"], "role": "administrator"},
            )
            assert add_res.status_code in (200, 201), add_res.text

            # Unattested session (verified_authenticated_at is None) must be rejected with 401.
            denied = client.put(
                f"/api/organizations/{org_id}/security-policy",
                headers=auth(sso_tok),
                json={"adminReauthSeconds": 600},
            )
            assert denied.status_code == 401

            # OIDC session WITH fresh auth_time must succeed.
            at_claims = fake_idp.base_claims("u-org-admin", preferred_username="orgadm")
            at_claims["auth_time"] = clock.now()
            cb2, verifier2 = sso_sign_in(
                client, fake_idp, "acme", at_claims, scope="write:projects"
            )
            assert cb2.status_code == 303
            ex2 = exchange_code(client, redirect_params(cb2)["code"], verifier=verifier2)
            assert ex2.status_code == 200
            ok = client.put(
                f"/api/organizations/{org_id}/security-policy",
                headers=auth(ex2.json()["access_token"]),
                json={"adminReauthSeconds": 600},
            )
            assert ok.status_code == 200
    finally:
        app.state.engine.dispose()


def test_org_open_group_thumbnail_requires_org_membership_and_private_cache(
    tmp_path: Path,
) -> None:
    from conftest import PUBLIC_URL, _make_app
    from fastapi.testclient import TestClient
    from helpers import account, auth, create_org

    app = _make_app(tmp_path / "group-thumb", PUBLIC_URL)
    png_bytes = (
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0"
        b"\x00\x00\x03\x01\x01\x00\x18\xdd\x8d\xb0\x00\x00\x00\x00IEND\xaeB`\x82"
    )
    try:
        with TestClient(app, base_url=PUBLIC_URL) as client:
            admin = account(client, "admin", "Str0ngPass!99", email="admin@example.org")
            org_id = create_org(client, admin)
            grp = client.post(
                "/api/groups",
                headers=auth(admin),
                json={"name": "Org Open", "joinPolicy": "open", "organizationId": org_id},
            )
            assert grp.status_code == 201
            group_id = grp.json()["group"]["id"]
            up = client.put(
                f"/api/groups/{group_id}/thumbnail",
                headers={**auth(admin), "Content-Type": "image/png"},
                content=png_bytes,
            )
            assert up.status_code == 204

            # Anonymous request must be denied.
            anon = client.get(f"/api/groups/{group_id}/thumbnail")
            assert anon.status_code == 404

            # Non-org outsider must be denied.
            outsider = account(client, "outsider", "Str0ngPass!99", email="outsider@example.org")
            out_res = client.get(f"/api/groups/{group_id}/thumbnail", headers=auth(outsider))
            assert out_res.status_code == 404

            # Non-org request group thumbnail stays member-only (404 to non-members).
            non_org = client.post(
                "/api/groups",
                headers=auth(admin),
                json={"name": "Personal Request", "joinPolicy": "request"},
            )
            assert non_org.status_code == 201
            non_org_id = non_org.json()["group"]["id"]
            assert (
                client.put(
                    f"/api/groups/{non_org_id}/thumbnail",
                    headers={**auth(admin), "Content-Type": "image/png"},
                    content=png_bytes,
                ).status_code
                == 204
            )
            assert (
                client.get(
                    f"/api/groups/{non_org_id}/thumbnail", headers=auth(outsider)
                ).status_code
                == 404
            )

            # Org member can fetch it, with private cache headers.
            member_tok = account(client, "orgmem", "Str0ngPass!99", email="orgmem@example.org")
            assert client.put(
                f"/api/organizations/{org_id}/members",
                headers=auth(admin),
                json={"username": "orgmem", "role": "member"},
            ).status_code in (200, 201)
            mem_res = client.get(f"/api/groups/{group_id}/thumbnail", headers=auth(member_tok))
            assert mem_res.status_code == 200
            assert "private" in mem_res.headers.get("cache-control", "").lower()
    finally:
        app.state.engine.dispose()


def test_share_password_and_expiry_cleared_on_visibility_change(tmp_path: Path, clock) -> None:
    import json

    from conftest import PUBLIC_URL, _make_app
    from fastapi.testclient import TestClient
    from helpers import account, auth, create_org

    app = _make_app(tmp_path / "share-clear", PUBLIC_URL, clock=clock.now)
    try:
        with TestClient(app, base_url=PUBLIC_URL) as client:
            admin = account(client, "admin", "Str0ngPass!99", email="admin@example.org")
            org_id = create_org(client, admin)
            member_tok = account(client, "teammate", "Str0ngPass!99", email="team@example.org")
            assert client.put(
                f"/api/organizations/{org_id}/members",
                headers=auth(admin),
                json={"username": "teammate", "role": "member"},
            ).status_code in (200, 201)

            created = client.post(
                "/api/projects",
                headers=auth(admin),
                json={
                    "filename": "protected.geolibre.json",
                    "title": "Protected Map",
                    "visibility": "public",
                    "organizationId": org_id,
                    "password": "link-secret-password",
                    "expiresIn": "24h",
                    "content": json.dumps({"version": "1.0", "layers": []}),
                },
            )
            assert created.status_code == 201, created.text
            pid = created.json()["project"]["id"]

            # Demote to organization visibility and verify share password/expiry are cleared.
            patched = client.patch(
                f"/api/projects/{pid}",
                headers=auth(admin),
                json={"visibility": "organization"},
            )
            assert patched.status_code == 200, patched.text

            from geolibre_server_api.project_models import Project

            with app.state.session_factory() as db:
                row = db.get(Project, pid)
                assert row is not None
                assert row.share_password_hash is None
                assert row.share_expires_at is None
                assert row.share_role == "edit"

            # An org member must be able to read the organization project without 401/410.
            read = client.get(f"/api/projects/{pid}", headers=auth(member_tok))
            assert read.status_code == 200, read.text
    finally:
        app.state.engine.dispose()


def test_broker_rate_limiter_masks_ipv6_and_bounds_keys() -> None:
    import ipaddress

    from geolibre_server_api.broker import _MinuteRateLimiter
    from geolibre_server_api.limits import client_rate_limit_key

    k1 = f"ip:{client_rate_limit_key(ipaddress.ip_address('2001:db8:abcd:1::1'))}:cred"
    k2 = f"ip:{client_rate_limit_key(ipaddress.ip_address('2001:db8:abcd:1::ffff'))}:cred"
    assert k1 == k2

    limiter = _MinuteRateLimiter(max_keys=64)
    for idx in range(64):
        allowed, _ = limiter.allow(f"ip:192.0.2.{idx}:cred", 5, 1000)
        assert allowed is True
    # 65th distinct live key must fail closed rather than evicting live windows.
    allowed_overflow, retry = limiter.allow("ip:192.0.2.99:cred", 5, 1000)
    assert allowed_overflow is False
    assert retry > 0
    assert sum(len(keys) for keys in limiter._hits.values()) == 64
    assert limiter._total_keys == 64


def test_mfa_invalid_totp_skips_backup_code_scrypt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, clock
) -> None:
    import json

    from conftest import OAUTH_CLIENTS, PUBLIC_URL, _make_app
    from fastapi.testclient import TestClient
    from geolibre_server_api import account_lifecycle as lifecycle
    from helpers import admin_token, auth

    monkeypatch.setenv("GEOLIBRE_OAUTH_CLIENTS", json.dumps(OAUTH_CLIENTS))
    app = _make_app(tmp_path / "mfa-scrypt", PUBLIC_URL, clock=clock.now)
    try:
        with TestClient(app, base_url=PUBLIC_URL) as client:
            admin = admin_token(client)
            enroll = client.post("/api/account/mfa/totp/enroll", headers=auth(admin))
            assert enroll.status_code == 201
            secret = enroll.json()["secret"]
            totp_ok = lifecycle.totp_code(secret, clock.now())
            conf = client.post(
                "/api/account/mfa/totp/confirm",
                headers=auth(admin),
                json={"code": totp_ok},
            )
            assert conf.status_code == 200

            calls = 0
            real_matches = lifecycle._matches_backup_code

            def _counting_matches(code: str, stored: str) -> bool:
                nonlocal calls
                calls += 1
                return real_matches(code, stored)

            monkeypatch.setattr(lifecycle, "_matches_backup_code", _counting_matches)
            with app.state.session_factory() as db:
                account_id = client.get("/api/account", headers=auth(admin)).json()["account"]["id"]
                wrong_totp = "000000" if totp_ok != "000000" else "999999"
                ok, err = lifecycle.verify_account_mfa(db, account_id, wrong_totp, clock.now())
                assert ok is False
                assert err == "invalid_mfa_code"
            assert calls == 0
    finally:
        app.state.engine.dispose()


def test_oidc_fetch_json_enforces_identity_header_bounded_gzip_and_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import gzip
    import ipaddress
    import socket
    import threading
    import time
    import zlib

    import httpx
    from geolibre_server_api import egress, oidc

    # 1. Sends Accept-Encoding: identity while preserving caller headers without mutating them.
    seen_headers: list[httpx.Headers] = []

    class _ChunkedStream(httpx.SyncByteStream):
        def __init__(self, data: bytes, chunk_size: int = 1024) -> None:
            self._data = data
            self._chunk_size = chunk_size

        def __iter__(self):
            for offset in range(0, len(self._data), self._chunk_size):
                yield self._data[offset : offset + self._chunk_size]

    def _raw_deflate(data: bytes) -> bytes:
        compressor = zlib.compressobj(wbits=-zlib.MAX_WBITS)
        return compressor.compress(data) + compressor.flush()

    def _handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(request.headers)
        if request.url.path == "/plain":
            return httpx.Response(200, stream=_ChunkedStream(b'{"ok": true}'))
        if request.url.path == "/gzip-ok":
            payload = gzip.compress(b'{"compressed": true}')
            return httpx.Response(
                200, stream=_ChunkedStream(payload), headers={"Content-Encoding": "gzip"}
            )
        if request.url.path == "/deflate-zlib-ok":
            payload = zlib.compress(b'{"deflate": "zlib"}')
            return httpx.Response(
                200,
                stream=_ChunkedStream(payload, chunk_size=1),
                headers={"Content-Encoding": "deflate"},
            )
        if request.url.path == "/deflate-raw-ok":
            payload = _raw_deflate(b'{"deflate": "raw"}')
            return httpx.Response(
                200,
                stream=_ChunkedStream(payload, chunk_size=1),
                headers={"Content-Encoding": "deflate"},
            )
        if request.url.path == "/deflate-raw-bomb":
            bomb = _raw_deflate(b'{"a":"' + (b"0" * (oidc.MAX_BODY + 65_536)) + b'"}')
            assert len(bomb) < oidc.MAX_BODY
            return httpx.Response(
                200, stream=_ChunkedStream(bomb), headers={"Content-Encoding": "deflate"}
            )
        if request.url.path == "/gzip-bomb":
            # 2 MiB of zeros compresses to ~2 KiB, well under MAX_BODY raw, > MAX_BODY decoded.
            bomb = gzip.compress(b'{"a":"' + (b"0" * (oidc.MAX_BODY + 65_536)) + b'"}')
            assert len(bomb) < oidc.MAX_BODY
            return httpx.Response(
                200, stream=_ChunkedStream(bomb), headers={"Content-Encoding": "gzip"}
            )
        if request.url.path == "/brotli":
            return httpx.Response(
                200, stream=_ChunkedStream(b"{}"), headers={"Content-Encoding": "br"}
            )
        return httpx.Response(404)

    caller_headers = {"Accept": "application/json"}
    with httpx.Client(transport=httpx.MockTransport(_handler)) as client:
        assert oidc.fetch_json(
            client, "GET", "https://idp.example/plain", headers=caller_headers
        ) == {"ok": True}
        assert caller_headers == {"Accept": "application/json"}
        assert seen_headers[-1]["accept"] == "application/json"
        assert seen_headers[-1]["accept-encoding"] == "identity"

        assert oidc.fetch_json(client, "GET", "https://idp.example/gzip-ok") == {"compressed": True}
        assert oidc.fetch_json(client, "GET", "https://idp.example/deflate-zlib-ok") == {
            "deflate": "zlib"
        }
        assert oidc.fetch_json(client, "GET", "https://idp.example/deflate-raw-ok") == {
            "deflate": "raw"
        }

        # Gzip and raw-DEFLATE bombs must fail with "response too large" via iter_raw().
        def _forbid_iter_bytes(self, *args, **kwargs):
            raise AssertionError("fetch_json must use iter_raw(), not iter_bytes()")

        monkeypatch.setattr(httpx.Response, "iter_bytes", _forbid_iter_bytes)
        with pytest.raises(oidc.OidcError, match="response too large"):
            oidc.fetch_json(client, "GET", "https://idp.example/gzip-bomb")
        with pytest.raises(oidc.OidcError, match="response too large"):
            oidc.fetch_json(client, "GET", "https://idp.example/deflate-raw-bomb")
        with pytest.raises(oidc.OidcError, match="unsupported content encoding"):
            oidc.fetch_json(client, "GET", "https://idp.example/brotli")

    # 2. Wraps http.stream(...) in egress.outbound_deadline so trickling headers abort on time.
    stop_event = threading.Event()
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    port = listener.getsockname()[1]

    def _trickle_headers():
        try:
            conn, _ = listener.accept()
        except OSError:
            return
        with conn:
            conn.settimeout(2.0)
            try:
                conn.recv(4096)
                conn.sendall(b"HTTP/1.1 200 OK\r\n")
                stop_event.wait(0.12)
                conn.sendall(b"X-Slow: 1\r\n")
            except OSError:
                return
            stop_event.wait(3.0)

    thread = threading.Thread(target=_trickle_headers, daemon=True)
    thread.start()
    ssl_context = httpx.create_ssl_context(trust_env=False)
    transport = egress.GuardedTransport(ssl_context, (ipaddress.ip_network("127.0.0.0/8"),))
    monkeypatch.setattr(oidc, "FETCH_DEADLINE_SECONDS", 0.35)
    try:
        with httpx.Client(transport=transport, timeout=5.0, trust_env=False) as client:
            started = time.monotonic()
            with pytest.raises(oidc.OidcError, match="timeout"):
                oidc.fetch_json(client, "GET", f"http://127.0.0.1:{port}/")
            elapsed = time.monotonic() - started
            assert elapsed < 1.5, elapsed
    finally:
        stop_event.set()
        listener.close()
        thread.join(timeout=2.0)
        transport.close()
