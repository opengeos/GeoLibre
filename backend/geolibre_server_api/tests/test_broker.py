"""Tests for the server-side credential broker (#1679)."""

from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
from datetime import UTC, datetime

import httpx
import pytest
from conftest import PUBLIC_URL, TestClock
from fastapi.testclient import TestClient
from geolibre_server_api.main import FileStorage, create_app
from helpers import account as create_account_and_token
from helpers import auth as auth_header
from starlette.requests import Request as StarletteRequest


def _make_broker_app(tmp_path, clock: TestClock, handler):
    transport = httpx.MockTransport(handler)
    app = create_app(
        f"sqlite:///{tmp_path / 'broker.db'}",
        public_url=PUBLIC_URL,
        storage=FileStorage(str(tmp_path / "objects")),
        clock=clock.now,
        broker_transport=transport,
    )
    return app


def _register_payload(**overrides):
    base = {
        "name": "Mapbox Tiles",
        "upstreamBaseUrl": "https://api.mapbox.com/styles/v1/demo/",
        "authType": "header",
        "authName": "Authorization",
        "authPrefix": "Bearer ",
        "credential": "sk.super-secret-value",
        "allowedOrigins": ["https://web.geolibre.app", "https://embed.example.org"],
        "allowedMethods": ["GET", "HEAD"],
        "rateLimitPerMinute": 5,
        "monthlyCap": 10,
    }
    base.update(overrides)
    return base


def test_broker_crud_owner_isolation_and_encryption_at_rest(tmp_path):
    clock = TestClock(1_760_000_000)
    app = _make_broker_app(tmp_path, clock, lambda req: httpx.Response(200, text="ok"))

    with TestClient(app, base_url=PUBLIC_URL) as client:
        alice_token = create_account_and_token(client, "alice")
        bob_token = create_account_and_token(client, "bob")

        created = client.post(
            "/api/broker/credentials",
            headers=auth_header(alice_token),
            json=_register_payload(),
        )
        assert created.status_code == 201, created.text
        data = created.json()
        cred_id = data["id"]
        assert cred_id.startswith("brk_")
        assert data["brokerUrl"] == f"{PUBLIC_URL}/broker/{cred_id}"
        assert data["status"] == "active"
        assert data["monthRequests"] == 0
        assert data["totalRequests"] == 0
        assert data["capReached"] is False
        assert "credential" not in data
        assert "sk.super-secret-value" not in created.text

        # Secret must be encrypted at rest in SQLite.
        conn = sqlite3.connect(tmp_path / "broker.db")
        raw_secret = conn.execute(
            "SELECT encrypted_secret FROM broker_credentials WHERE id = ?", (cred_id,)
        ).fetchone()[0]
        conn.close()
        assert raw_secret.startswith("enc:v1:")
        assert "sk.super-secret-value" not in raw_secret

        # List and get for owner.
        listed = client.get("/api/broker/credentials", headers=auth_header(alice_token))
        assert listed.status_code == 200
        assert len(listed.json()["credentials"]) == 1

        fetched = client.get(f"/api/broker/credentials/{cred_id}", headers=auth_header(alice_token))
        assert fetched.status_code == 200
        assert fetched.json()["id"] == cred_id

        # Another user cannot inspect, update, or revoke Alice's credential.
        assert (
            client.get(
                f"/api/broker/credentials/{cred_id}", headers=auth_header(bob_token)
            ).status_code
            == 404
        )
        assert (
            client.patch(
                f"/api/broker/credentials/{cred_id}",
                headers=auth_header(bob_token),
                json={"name": "Hijack"},
            ).status_code
            == 404
        )
        assert (
            client.delete(
                f"/api/broker/credentials/{cred_id}", headers=auth_header(bob_token)
            ).status_code
            == 404
        )

        # Update name, cap, and rotate secret.
        updated = client.patch(
            f"/api/broker/credentials/{cred_id}",
            headers=auth_header(alice_token),
            json={"name": "Mapbox Renamed", "monthlyCap": 25, "credential": "sk.rotated-secret"},
        )
        assert updated.status_code == 200
        assert updated.json()["name"] == "Mapbox Renamed"
        assert updated.json()["monthlyCap"] == 25
        assert "sk.rotated-secret" not in updated.text

        # Revoke clears secret and rejects further updates.
        revoked = client.delete(
            f"/api/broker/credentials/{cred_id}", headers=auth_header(alice_token)
        )
        assert revoked.status_code == 200
        assert revoked.json()["status"] == "revoked"
        assert revoked.json()["revokedAt"] is not None

        conn = sqlite3.connect(tmp_path / "broker.db")
        cleared = conn.execute(
            "SELECT encrypted_secret FROM broker_credentials WHERE id = ?", (cred_id,)
        ).fetchone()[0]
        conn.close()
        assert cleared is None

        assert (
            client.patch(
                f"/api/broker/credentials/{cred_id}",
                headers=auth_header(alice_token),
                json={"name": "After Revoke"},
            ).status_code
            == 409
        )


def test_broker_proxy_header_and_query_injection_and_sanitization(tmp_path):
    clock = TestClock(1_760_000_000)
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(
            200,
            content=b"tile-bytes",
            headers={
                "Content-Type": "application/octet-stream",
                "ETag": '"v1"',
                "Set-Cookie": "upstream=bad; HttpOnly",
                "WWW-Authenticate": "Basic realm=secret",
            },
        )

    app = _make_broker_app(tmp_path, clock, handler)
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")
        header_cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(),
        ).json()
        query_cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(
                name="Google 3D",
                upstreamBaseUrl="https://tile.googleapis.com/v1/3dtiles/",
                authType="query",
                authName="key",
                authPrefix="",
                credential="AIzaSecretKey123",
            ),
        ).json()

        # Preflight succeeds for allowed origin and denies unknown origin.
        pre_ok = client.options(
            f"/broker/{header_cred['id']}/tiles/0/0/0",
            headers={"Origin": "https://web.geolibre.app"},
        )
        assert pre_ok.status_code == 204
        assert pre_ok.headers["access-control-allow-origin"] == "https://web.geolibre.app"
        assert "X-GeoLibre-Broker-Status" in pre_ok.headers["access-control-expose-headers"]

        pre_bad = client.options(
            f"/broker/{header_cred['id']}/tiles/0/0/0",
            headers={"Origin": "https://evil.example"},
        )
        assert pre_bad.status_code == 403
        assert "access-control-allow-origin" not in pre_bad.headers

        # Header auth strips client auth/cookies and upstream Set-Cookie/WWW-Authenticate.
        resp = client.get(
            f"/broker/{header_cred['id']}/tiles/0/0/0?foo=bar",
            headers={
                "Origin": "https://web.geolibre.app",
                "Authorization": "Bearer client-secret",
                "Cookie": "session=client",
                "Accept": "application/octet-stream",
            },
        )
        assert resp.status_code == 200
        assert resp.content == b"tile-bytes"
        assert resp.headers["access-control-allow-origin"] == "https://web.geolibre.app"
        assert resp.headers["x-geolibre-broker-remaining"] == "9"
        assert "set-cookie" not in resp.headers
        assert "www-authenticate" not in resp.headers
        assert len(seen) == 1
        assert str(seen[0].url) == "https://api.mapbox.com/styles/v1/demo/tiles/0/0/0?foo=bar"
        assert seen[0].headers["authorization"] == "Bearer sk.super-secret-value"
        assert "cookie" not in seen[0].headers
        assert "origin" not in seen[0].headers

        # Query auth works via Referer fallback and overrides any client-supplied key param.
        resp_q = client.get(
            f"/broker/{query_cred['id']}/root.json?key=spoofed&v=1",
            headers={"Referer": "https://embed.example.org/map/page.html"},
        )
        assert resp_q.status_code == 200
        assert resp_q.headers["access-control-allow-origin"] == "https://embed.example.org"
        assert len(seen) == 2
        assert (
            str(seen[1].url)
            == "https://tile.googleapis.com/v1/3dtiles/root.json?v=1&key=AIzaSecretKey123"
        )


def test_broker_proxy_security_boundaries_redirects_and_traversal(tmp_path):
    clock = TestClock(1_760_000_000)
    seen_urls: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen_urls.append(str(req.url))
        if req.url.path.endswith("/good-redir"):
            return httpx.Response(
                302, headers={"Location": "https://api.mapbox.com/styles/v1/demo/final"}
            )
        if req.url.path.endswith("/off-host-redir"):
            return httpx.Response(302, headers={"Location": "https://evil.example/steal"})
        if req.url.path.endswith("/off-prefix-redir"):
            return httpx.Response(
                302, headers={"Location": "https://api.mapbox.com/styles/v1/other-org/secret"}
            )
        return httpx.Response(200, text="final-ok")

    app = _make_broker_app(tmp_path, clock, handler)
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")
        cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(rateLimitPerMinute=50, monthlyCap=50),
        ).json()
        cid = cred["id"]
        origin = {"Origin": "https://web.geolibre.app"}

        # Missing origin/referer denied.
        no_origin = client.get(f"/broker/{cid}/tiles")
        assert no_origin.status_code == 403
        assert no_origin.headers["x-geolibre-broker-status"] == "origin-denied"

        # Disallowed method denied.
        post_denied = client.post(f"/broker/{cid}/tiles", headers=origin, content=b"{}")
        assert post_denied.status_code == 405
        assert post_denied.headers["x-geolibre-broker-status"] == "method-denied"

        # Encoded traversal denied before reaching upstream.
        traversal = client.get(f"/broker/{cid}/foo%2f..%2f..%2fsecret", headers=origin)
        assert traversal.status_code == 400
        assert traversal.headers["x-geolibre-broker-status"] == "bad-request"
        assert seen_urls == []

        # Same-host + same-prefix redirect succeeds.
        ok_redir = client.get(f"/broker/{cid}/good-redir", headers=origin)
        assert ok_redir.status_code == 200
        assert ok_redir.text == "final-ok"

        # Cross-host redirect blocked with 502 and evil host never contacted.
        bad_host = client.get(f"/broker/{cid}/off-host-redir", headers=origin)
        assert bad_host.status_code == 502
        assert bad_host.headers["x-geolibre-broker-status"] == "redirect-blocked"
        assert not any("evil.example" in url for url in seen_urls)

        # Off-prefix redirect on same host also blocked.
        bad_prefix = client.get(f"/broker/{cid}/off-prefix-redir", headers=origin)
        assert bad_prefix.status_code == 502
        assert bad_prefix.headers["x-geolibre-broker-status"] == "redirect-blocked"
        assert not any("other-org" in url for url in seen_urls)


def test_broker_rate_limit_monthly_cap_rollover_expiry_and_revocation(tmp_path):
    # 2026-10-31T23:59:00Z
    clock = TestClock(int(datetime(2026, 10, 31, 23, 59, 0, tzinfo=UTC).timestamp()))
    app = _make_broker_app(tmp_path, clock, lambda req: httpx.Response(200, text="ok"))

    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")
        cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(
                rateLimitPerMinute=2,
                monthlyCap=3,
                expiresAt="2026-11-05T00:00:00Z",
            ),
        ).json()
        cid = cred["id"]
        origin = {"Origin": "https://web.geolibre.app"}

        # First two succeed; third in same minute hits per-minute rate limit.
        assert client.get(f"/broker/{cid}/t/1", headers=origin).status_code == 200
        assert client.get(f"/broker/{cid}/t/2", headers=origin).status_code == 200
        rl = client.get(f"/broker/{cid}/t/3", headers=origin)
        assert rl.status_code == 429
        assert rl.headers["x-geolibre-broker-status"] == "rate-limited"
        assert "retry-after" in rl.headers

        # Advance 61 seconds into the next month (2026-11-01T00:00:01Z) -> monthly count resets!
        clock.advance(61)
        assert client.get(f"/broker/{cid}/t/4", headers=origin).status_code == 200
        assert client.get(f"/broker/{cid}/t/5", headers=origin).status_code == 200
        clock.advance(61)
        assert client.get(f"/broker/{cid}/t/6", headers=origin).status_code == 200

        # Fourth request in November hits monthly cap of 3.
        cap = client.get(f"/broker/{cid}/t/7", headers=origin)
        assert cap.status_code == 429
        assert cap.headers["x-geolibre-broker-status"] == "cap-reached"
        assert cap.headers["x-geolibre-broker-remaining"] == "0"
        assert cap.json()["code"] == "cap_reached"

        # Usage visibility reflects capReached and totals.
        status = client.get(f"/api/broker/credentials/{cid}", headers=auth_header(token)).json()
        assert status["monthRequests"] == 3
        assert status["totalRequests"] == 5
        assert status["capReached"] is True
        assert status["status"] == "cap_reached"

        # Advance past expiry -> 403 expired.
        clock.advance(5 * 86400)
        expired = client.get(f"/broker/{cid}/t/8", headers=origin)
        assert expired.status_code == 403
        assert expired.headers["x-geolibre-broker-status"] == "expired"

        # Revoke -> 403 revoked.
        client.delete(f"/api/broker/credentials/{cid}", headers=auth_header(token))
        revoked = client.get(f"/broker/{cid}/t/9", headers=origin)
        assert revoked.status_code == 403
        assert revoked.headers["x-geolibre-broker-status"] == "revoked"


@pytest.mark.parametrize(
    "patch",
    [
        {"upstreamBaseUrl": "http://api.mapbox.com/v1/"},
        {"upstreamBaseUrl": "https://127.0.0.1/tiles/"},
        {"upstreamBaseUrl": "https://localhost/tiles/"},
        {"upstreamBaseUrl": "https://user:pass@api.mapbox.com/v1/"},
        {"upstreamBaseUrl": "https://api.mapbox.com:8443/v1/"},
        {"upstreamBaseUrl": "https://api.mapbox.com:99999/v1/"},
        {"upstreamBaseUrl": "https://api.mapbox.com/v1/?token=abc"},
        {"upstreamBaseUrl": "https://api.mapbox.com/v1/../secret"},
        {"authType": "header", "authName": "Host"},
        {"authType": "header", "authName": "Cookie"},
        {"authType": "header", "credential": "non-ascii-é"},
        {"authType": "query", "authName": "bad name!"},
        {"credential": "bad\r\nheader"},
        {"allowedOrigins": ["https://web.geolibre.app/path"]},
        {"allowedOrigins": ["https://web.geolibre.app:99999"]},
        {"allowedOrigins": ["http://example.com"]},
        {"allowedOrigins": ["*"]},
        {"expiresAt": "2020-01-01T00:00:00Z"},
    ],
)
def test_broker_rejects_unsafe_registrations(tmp_path, patch):
    clock = TestClock(1_760_000_000)
    app = _make_broker_app(tmp_path, clock, lambda req: httpx.Response(200))
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")
        resp = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(**patch),
        )
        assert resp.status_code == 422, (
            f"Expected 422 for {patch}, got {resp.status_code}: {resp.text}"
        )


def test_broker_refuses_registration_without_secret_keys(tmp_path, monkeypatch):
    monkeypatch.delenv("GEOLIBRE_SECRET_KEYS", raising=False)
    monkeypatch.delenv("GEOLIBRE_ALLOW_PLAINTEXT_SECRETS", raising=False)
    clock = TestClock(1_760_000_000)
    app = _make_broker_app(tmp_path, clock, lambda req: httpx.Response(200))
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")
        resp = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(),
        )
        assert resp.status_code == 503


def test_broker_hardening_ports_cookies_logs_streaming_and_headers(tmp_path, monkeypatch, caplog):
    from geolibre_server_api import broker as broker_mod

    seen_requests: list[httpx.Request] = []
    stream_chunks_read = 0

    class _ChunkedStream(httpx.SyncByteStream):
        def __iter__(self):
            nonlocal stream_chunks_read
            for _ in range(10):
                stream_chunks_read += 1
                yield b"x" * 200

    def handler(req: httpx.Request) -> httpx.Response:
        seen_requests.append(req)
        if req.url.path.endswith("/set-cookie"):
            return httpx.Response(
                200,
                content=b"ok",
                headers={
                    "Set-Cookie": "upstream_sess=leakme; Path=/",
                    "Connection": "X-Hop-Secret",
                    "X-Hop-Secret": "drop-me",
                    "X-GeoLibre-Broker-Status": "spoofed",
                    "Cache-Control": "public, max-age=99999",
                    "Content-Type": "text/html",
                },
            )
        if req.url.path.endswith("/huge"):
            return httpx.Response(200, stream=_ChunkedStream())
        if req.url.path.endswith("/redir-303"):
            return httpx.Response(
                303, headers={"Location": "https://api.mapbox.com:443/styles/v1/demo/final"}
            )
        return httpx.Response(200, content=b"ok", headers={"Content-Length": "1024"})

    clock = TestClock(1_760_000_000)
    app = _make_broker_app(tmp_path, clock, handler)
    caplog.set_level(logging.INFO, logger="httpx")

    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")

        # Explicit :443 on upstreamBaseUrl and allowedOrigins is accepted and normalized.
        q_cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(
                upstreamBaseUrl="https://api.mapbox.com:443/styles/v1/demo",
                authType="query",
                authName="access_token",
                authPrefix="",
                credential="pk.never-log-me",
                allowedOrigins=["https://web.geolibre.app:443"],
            ),
        )
        assert q_cred.status_code == 201
        q_id = q_cred.json()["id"]
        assert q_cred.json()["upstreamBaseUrl"] == "https://api.mapbox.com/styles/v1/demo"
        assert q_cred.json()["allowedOrigins"] == ["https://web.geolibre.app"]

        # Malformed Origin port returns 403 (not 500).
        bad_port = client.get(
            f"/broker/{q_id}/set-cookie",
            headers={"Origin": "https://web.geolibre.app:99999"},
        )
        assert bad_port.status_code == 403

        # Upstream Set-Cookie, Connection-nominated headers, spoofed status, and
        # Cache-Control are stripped; security headers are set; query secret is not logged.
        ok = client.get(
            f"/broker/{q_id}/set-cookie?Access_Token=spoof&name=hello%20world",
            headers={
                "Origin": "https://web.geolibre.app:443",
                "Connection": "Range",
                "Range": "bytes=0-10",
            },
        )
        assert ok.status_code == 200
        assert "set-cookie" not in ok.headers
        assert "x-hop-secret" not in ok.headers
        assert "x-geolibre-broker-status" not in ok.headers
        assert ok.headers["cache-control"] == "private, no-store"
        assert ok.headers["x-content-type-options"] == "nosniff"
        assert ok.headers["content-security-policy"] == "sandbox"
        assert "range" not in seen_requests[0].headers
        assert str(seen_requests[0].url) == (
            "https://api.mapbox.com/styles/v1/demo/set-cookie"
            "?name=hello%20world&access_token=pk.never-log-me"
        )
        assert "pk.never-log-me" not in caplog.text

        # Second request must not replay the upstream cookie from the first response.
        ok2 = client.get(
            f"/broker/{q_id}/next%20tile",
            headers={"Origin": "https://web.geolibre.app"},
        )
        assert ok2.status_code == 200
        assert "cookie" not in seen_requests[-1].headers
        assert seen_requests[-1].url.raw_path.startswith(b"/styles/v1/demo/next%20tile?")

        # Encoded '?' and '#' in path are rejected.
        for bad_path in (f"/broker/{q_id}/a%3fb", f"/broker/{q_id}/a%23b"):
            r = client.get(bad_path, headers={"Origin": "https://web.geolibre.app"})
            assert r.status_code == 400

        # HEAD response must not fabricate Content-Length: 0.
        head_ok = client.head(
            f"/broker/{q_id}/next%20tile",
            headers={"Origin": "https://web.geolibre.app"},
        )
        assert head_ok.status_code == 200
        assert head_ok.headers.get("content-length") != "0"

        # Streaming response limit stops reading chunks once the limit is crossed.
        monkeypatch.setattr(broker_mod, "MAX_PROXY_RESPONSE_BODY_BYTES", 512)
        huge = client.get(f"/broker/{q_id}/huge", headers={"Origin": "https://web.geolibre.app"})
        assert huge.status_code == 502
        assert stream_chunks_read < 10

        # POST-only credential rejects 303 redirect to GET and rejects >limit streamed body.
        post_cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(
                allowedMethods=["POST"],
                monthlyCap=2,
            ),
        ).json()
        pid = post_cred["id"]
        monkeypatch.setattr(broker_mod, "MAX_PROXY_REQUEST_BODY_BYTES", 16)

        def _chunked_post():
            for _ in range(10):
                yield b"0123456789"

        too_big = client.post(
            f"/broker/{pid}/upload",
            headers={"Origin": "https://web.geolibre.app"},
            content=_chunked_post(),
        )
        assert too_big.status_code == 413
        # Quota must remain untouched after 413.
        info = client.get(f"/api/broker/credentials/{pid}", headers=auth_header(token)).json()
        assert info["monthRequests"] == 0

        # Direct ASGI stream check verifies _read_bounded_request_body stops pulling chunks.
        pulled = 0

        async def _chunked_receive():
            nonlocal pulled
            pulled += 1
            return {"type": "http.request", "body": b"0123456789", "more_body": pulled < 10}

        fake_req = StarletteRequest(
            {"type": "http", "method": "POST", "path": "/broker/x", "headers": []},
            receive=_chunked_receive,
        )
        body_out, too_large = asyncio.run(broker_mod._read_bounded_request_body(fake_req, 16))
        assert body_out is None
        assert too_large is True
        assert pulled == 2

        # ASGI root_path is stripped cleanly when extracting wire suffix.
        assert (
            broker_mod._extract_wire_rest_path(
                f"/maps/broker/{q_id}/next%20tile", q_id, root_path="/maps"
            )
            == "next%20tile"
        )

        redir303 = client.post(
            f"/broker/{pid}/redir-303",
            headers={"Origin": "https://web.geolibre.app"},
            content=b"ok",
        )
        assert redir303.status_code == 405
        assert redir303.headers["x-geolibre-broker-status"] == "method-denied"

        # Existing account named 'broker' is not shadowed by /broker/brk_* proxy routes.
        broker_user_token = create_account_and_token(client, "broker")
        proj = client.post(
            "/api/projects",
            headers=auth_header(broker_user_token),
            json={
                "filename": "my-map.json",
                "visibility": "public",
                "content": json.dumps({"title": "My Map", "layers": []}),
            },
        )
        assert proj.status_code == 201, proj.text
        slug = proj.json()["project"]["slug"]
        raw_proj = client.get(f"/broker/{slug}.geolibre.json")
        assert raw_proj.status_code == 200


def test_build_broker_transport_ignores_oidc_allowed_networks(monkeypatch):
    from geolibre_server_api.broker import build_broker_transport

    monkeypatch.setenv("GEOLIBRE_OIDC_ALLOWED_NETWORKS", "127.0.0.0/8,10.0.0.0/8")
    transport = build_broker_transport()
    try:
        assert transport._pool._network_backend._allowed == ()
    finally:
        transport.close()


def test_minute_rate_limiter_isolates_per_credential_scopes():
    from geolibre_server_api.broker import _MinuteRateLimiter

    limiter = _MinuteRateLimiter(max_keys=10, max_keys_per_scope=2)
    now = 1_700_000_000
    assert limiter.allow("ip:1.1.1.1:credA", 5, now, scope="cred-ip:credA") == (True, 0)
    assert limiter.allow("ip:2.2.2.2:credA", 5, now, scope="cred-ip:credA") == (True, 0)
    # Third distinct IP on credA hits credA's scope cap and fails closed.
    assert limiter.allow("ip:3.3.3.3:credA", 5, now, scope="cred-ip:credA") == (False, 60)
    # Unrelated credential B is unaffected.
    assert limiter.allow("ip:9.9.9.9:credB", 5, now, scope="cred-ip:credB") == (True, 0)
    assert limiter.allow("cred:credB", 5, now) == (True, 0)

    # Re-hitting an expired key that gets pruned during global cleanup keeps _total_keys exact.
    limiter2 = _MinuteRateLimiter(max_keys=3000, max_keys_per_scope=3000)
    for i in range(2050):
        assert limiter2.allow(f"k:{i}", 5, now) == (True, 0)
    assert limiter2.allow("k:0", 5, now + 120) == (True, 0)
    assert limiter2._total_keys == sum(len(b) for b in limiter2._hits.values()) == 1


def test_broker_proxy_enforces_total_wall_clock_deadline(tmp_path, monkeypatch):
    import types
    import zlib

    from geolibre_server_api import broker as broker_mod

    monotonic_now = [1000.0]
    monkeypatch.setattr(
        broker_mod,
        "time",
        types.SimpleNamespace(monotonic=lambda: monotonic_now[0]),
    )
    monkeypatch.setattr(broker_mod, "UPSTREAM_TOTAL_DEADLINE_SECONDS", 10.0)
    monkeypatch.setattr(broker_mod, "UPSTREAM_TIMEOUT_SECONDS", 10.0)

    slow_chunks_read = 0
    gzip_chunks_read = 0
    redirect_timeouts: list[float] = []
    redirect_hops = 0

    class _SlowStream(httpx.SyncByteStream):
        def __iter__(self):
            nonlocal slow_chunks_read
            for _ in range(10):
                slow_chunks_read += 1
                monotonic_now[0] += 4.0
                yield b"chunk"

    class _SlowEofStream(httpx.SyncByteStream):
        def __iter__(self):
            monotonic_now[0] += 5.0
            yield b"final-chunk"
            # Simulates a delayed EOF arriving after the total deadline passed.
            monotonic_now[0] += 8.0

    class _SlowGzipStream(httpx.SyncByteStream):
        def __init__(self) -> None:
            comp = zlib.compressobj(wbits=16 + zlib.MAX_WBITS)
            raw = comp.compress(b"a" * 4000) + comp.flush()
            self._parts = [raw[i : i + 10] for i in range(0, len(raw), 10)]

        def __iter__(self):
            nonlocal gzip_chunks_read
            for part in self._parts:
                gzip_chunks_read += 1
                monotonic_now[0] += 6.0
                yield part

    def handler(req: httpx.Request) -> httpx.Response:
        nonlocal redirect_hops
        if req.url.path.endswith("/delayed-headers"):
            monotonic_now[0] += 12.0
            return httpx.Response(200, text="too-late")
        if req.url.path.endswith("/slow-eof"):
            return httpx.Response(200, stream=_SlowEofStream())
        if req.url.path.endswith("/slow-stream"):
            return httpx.Response(200, stream=_SlowStream())
        if req.url.path.endswith("/slow-gzip"):
            return httpx.Response(
                200,
                headers={"Content-Encoding": "gzip"},
                stream=_SlowGzipStream(),
            )
        if req.url.path.endswith("/timeout-exc"):
            raise httpx.ReadTimeout("upstream timed out", request=req)
        if req.url.path.endswith("/pool-timeout-exc"):
            raise httpx.PoolTimeout("pool saturated", request=req)
        if req.url.path.endswith("/redir-1"):
            redirect_hops += 1
            timeout_ext = req.extensions.get("timeout", {})
            redirect_timeouts.append(timeout_ext.get("read"))
            monotonic_now[0] += 6.0
            return httpx.Response(
                302, headers={"Location": "https://api.mapbox.com/styles/v1/demo/redir-2"}
            )
        if req.url.path.endswith("/redir-2"):
            redirect_hops += 1
            timeout_ext = req.extensions.get("timeout", {})
            redirect_timeouts.append(timeout_ext.get("read"))
            monotonic_now[0] += 6.0
            return httpx.Response(
                302, headers={"Location": "https://api.mapbox.com/styles/v1/demo/redir-3"}
            )
        if req.url.path.endswith("/redir-3"):
            redirect_hops += 1
            return httpx.Response(200, text="should-never-reach")
        return httpx.Response(200, text="ok")

    clock = TestClock(1_760_000_000)
    app = _make_broker_app(tmp_path, clock, handler)
    origin = {"Origin": "https://web.geolibre.app"}

    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = create_account_and_token(client, "alice")
        cred = client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(rateLimitPerMinute=50, monthlyCap=50),
        ).json()
        cid = cred["id"]

        # 1) Delayed headers past the deadline return 504 for both GET and HEAD.
        late_get = client.get(f"/broker/{cid}/delayed-headers", headers=origin)
        assert late_get.status_code == 504
        assert late_get.headers["x-geolibre-broker-status"] == "upstream-timeout"
        late_head = client.head(f"/broker/{cid}/delayed-headers", headers=origin)
        assert late_head.status_code == 504
        assert late_head.headers["x-geolibre-broker-status"] == "upstream-timeout"

        # 2) Delayed end-of-stream past the deadline returns 504 instead of 200.
        late_eof = client.get(f"/broker/{cid}/slow-eof", headers=origin)
        assert late_eof.status_code == 504
        assert late_eof.headers["x-geolibre-broker-status"] == "upstream-timeout"

        # 3) Slow streaming response aborts once total deadline is exceeded.
        slow = client.get(f"/broker/{cid}/slow-stream", headers=origin)
        assert slow.status_code == 504
        assert slow.headers["x-geolibre-broker-status"] == "upstream-timeout"
        assert slow.headers["access-control-allow-origin"] == "https://web.geolibre.app"
        assert slow_chunks_read < 10

        # 4) Slow gzip streaming response also aborts once total deadline is exceeded.
        slow_gz = client.get(f"/broker/{cid}/slow-gzip", headers=origin)
        assert slow_gz.status_code == 504
        assert slow_gz.headers["x-geolibre-broker-status"] == "upstream-timeout"
        assert gzip_chunks_read <= 3

        # 5) Upstream timeouts map to 504, while local PoolTimeout stays 502.
        timed = client.get(f"/broker/{cid}/timeout-exc", headers=origin)
        assert timed.status_code == 504
        assert timed.headers["x-geolibre-broker-status"] == "upstream-timeout"
        pool_timed = client.get(f"/broker/{cid}/pool-timeout-exc", headers=origin)
        assert pool_timed.status_code == 502
        assert pool_timed.headers["x-geolibre-broker-status"] == "upstream-error"

        # 6) Redirect chain clamps per-hop timeout and stops once total deadline expires.
        redir = client.get(f"/broker/{cid}/redir-1", headers=origin)
        assert redir.status_code == 504
        assert redir.headers["x-geolibre-broker-status"] == "upstream-timeout"
        assert redirect_hops == 2
        assert redirect_timeouts[0] == pytest.approx(10.0)
        assert redirect_timeouts[1] == pytest.approx(4.0)


@pytest.mark.anyio
async def test_build_async_broker_transport_ignores_oidc_allowed_networks(monkeypatch):
    from geolibre_server_api.broker import build_async_broker_transport
    from geolibre_server_api.egress import AsyncGuardedBackend, AsyncGuardedTransport

    monkeypatch.setenv("GEOLIBRE_OIDC_ALLOWED_NETWORKS", "127.0.0.0/8,10.0.0.0/8")
    transport = build_async_broker_transport()
    try:
        assert isinstance(transport, AsyncGuardedTransport)
        assert isinstance(transport._pool._network_backend, AsyncGuardedBackend)
        assert transport._pool._network_backend._allowed == ()
    finally:
        await transport.aclose()


@pytest.mark.anyio
async def test_broker_proxy_streams_natively_on_event_loop_with_async_client(tmp_path, monkeypatch):
    """Broker proxying uses httpx.AsyncClient on the event loop without threadpool workers."""
    import threading
    import zlib

    from geolibre_server_api import broker as broker_mod

    loop_thread_id = threading.get_ident()
    transport_thread_ids: list[int] = []
    chunks_emitted = 0

    class _AsyncChunkedStream(httpx.AsyncByteStream):
        def __init__(self, chunks: list[bytes]) -> None:
            self._chunks = chunks

        async def __aiter__(self):
            nonlocal chunks_emitted
            for chunk in self._chunks:
                chunks_emitted += 1
                yield chunk

    class _RecordingAsyncTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            transport_thread_ids.append(threading.get_ident())
            if request.url.path.endswith("/gzip"):
                compressed = zlib.compress(b"hello-async-gzip")
                return httpx.Response(
                    200,
                    headers={"Content-Encoding": "deflate", "Content-Type": "text/plain"},
                    stream=_AsyncChunkedStream([compressed[:6], compressed[6:]]),
                )
            if request.url.path.endswith("/oversized"):
                return httpx.Response(
                    200,
                    stream=_AsyncChunkedStream([b"x" * 100 for _ in range(10)]),
                )
            return httpx.Response(
                200,
                headers={"Content-Type": "application/octet-stream"},
                stream=_AsyncChunkedStream([b"part1-", b"part2"]),
            )

    clock = TestClock(1_760_000_000)
    app = create_app(
        f"sqlite:///{tmp_path / 'async-broker.db'}",
        public_url=PUBLIC_URL,
        storage=FileStorage(str(tmp_path / "objects")),
        clock=clock.now,
        broker_transport=_RecordingAsyncTransport(),
    )
    assert isinstance(app.state.broker_http, httpx.AsyncClient)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url=PUBLIC_URL,
    ) as client:
        acct = await client.post(
            "/api/accounts", json={"username": "alice", "password": "Password123!"}
        )
        assert acct.status_code == 201
        token = acct.json()["token"]

        cred = await client.post(
            "/api/broker/credentials",
            headers=auth_header(token),
            json=_register_payload(rateLimitPerMinute=50, monthlyCap=50),
        )
        assert cred.status_code == 201
        cid = cred.json()["id"]
        origin = {"Origin": "https://web.geolibre.app"}

        resp = await client.get(f"/broker/{cid}/tile", headers=origin)
        assert resp.status_code == 200
        assert resp.content == b"part1-part2"

        gz_resp = await client.get(f"/broker/{cid}/gzip", headers=origin)
        assert gz_resp.status_code == 200
        assert gz_resp.content == b"hello-async-gzip"

        chunks_emitted = 0
        monkeypatch.setattr(broker_mod, "MAX_PROXY_RESPONSE_BODY_BYTES", 250)
        too_big = await client.get(f"/broker/{cid}/oversized", headers=origin)
        assert too_big.status_code == 502
        assert chunks_emitted < 10

    # Every upstream call executed on the asyncio event-loop thread, never a sync worker thread.
    assert transport_thread_ids == [loop_thread_id, loop_thread_id, loop_thread_id]


@pytest.mark.anyio
async def test_sync_mock_transport_dispatches_and_closes_off_event_loop(tmp_path):
    """Injected sync MockTransport handlers, streams, and close() stay off the event loop."""
    import threading

    loop_thread_id = threading.get_ident()
    threads: dict[str, int] = {}
    closed = {"sync_close": False}

    class _SyncStream(httpx.SyncByteStream):
        def __iter__(self):
            threads["read"] = threading.get_ident()
            yield b"hello-sync"

        def close(self) -> None:
            threads["stream_close"] = threading.get_ident()

    class _ClosingMockTransport(httpx.MockTransport):
        def close(self) -> None:
            closed["sync_close"] = True
            threads["transport_close"] = threading.get_ident()
            super().close()

    def _sync_handler(_req: httpx.Request) -> httpx.Response:
        threads["handler"] = threading.get_ident()
        return httpx.Response(200, stream=_SyncStream())

    clock = TestClock(1_760_000_000)
    transport = _ClosingMockTransport(_sync_handler)
    app = create_app(
        f"sqlite:///{tmp_path / 'sync-mock-broker.db'}",
        public_url=PUBLIC_URL,
        storage=FileStorage(str(tmp_path / "objects")),
        clock=clock.now,
        broker_transport=transport,
    )
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url=PUBLIC_URL,
        ) as client:
            acct = await client.post(
                "/api/accounts", json={"username": "alice", "password": "Password123!"}
            )
            token = acct.json()["token"]
            cred = await client.post(
                "/api/broker/credentials",
                headers=auth_header(token),
                json=_register_payload(rateLimitPerMinute=50, monthlyCap=50),
            )
            cid = cred.json()["id"]
            resp = await client.get(
                f"/broker/{cid}/tile", headers={"Origin": "https://web.geolibre.app"}
            )
            assert resp.status_code == 200
            assert resp.content == b"hello-sync"

    assert closed["sync_close"] is True
    for phase in ("handler", "read", "stream_close", "transport_close"):
        assert threads[phase] != loop_thread_id, (phase, threads)
