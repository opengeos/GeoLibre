"""Tests for the server-side credential broker (#1679)."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime

import httpx
import pytest
from conftest import PUBLIC_URL, TestClock
from fastapi.testclient import TestClient
from geolibre_server_api.main import FileStorage, create_app
from helpers import account as create_account_and_token
from helpers import auth as auth_header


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

        # Header auth strips client Authorization/Cookie/Origin and strips Set-Cookie/WWW-Authenticate.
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
        {"upstreamBaseUrl": "https://api.mapbox.com/v1/?token=abc"},
        {"upstreamBaseUrl": "https://api.mapbox.com/v1/../secret"},
        {"authType": "header", "authName": "Host"},
        {"authType": "header", "authName": "Cookie"},
        {"authType": "query", "authName": "bad name!"},
        {"credential": "bad\r\nheader"},
        {"allowedOrigins": ["https://web.geolibre.app/path"]},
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
