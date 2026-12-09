"""Regression tests for server API schema and security policy upgrades (Part of #3885)."""

from __future__ import annotations

import io
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from conftest import PUBLIC_URL, TEST_SECRET_KEY, _make_app
from conftest import TestClock as _Clock
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from geolibre_server_api.account_lifecycle import (
    MFA_REAUTH_MAX_AGE_SECONDS,
    totp_code,
)
from geolibre_server_api.auth_models import OAuthAuthorizationCode
from geolibre_server_api.enterprise_models import OidcLoginState
from geolibre_server_api.limits import BoundedAttemptTracker, client_rate_limit_key
from geolibre_server_api.main import FileStorage, create_app
from geolibre_server_api.secret_crypto import CIPHERTEXT_PREFIX, SecretKeyError, decrypt_secret
from helpers import (
    account,
    admin_token,
    auth,
    configure_idp,
    create_org,
    create_project,
    exchange_code,
    pat,
    redirect_params,
    set_policy,
    start_authorize,
)
from sqlalchemy import create_engine, event, inspect, select, text

ALEMBIC_INI = Path(__file__).resolve().parents[1] / "alembic.ini"


def _raw_mfa_secrets(db_url: str) -> list[str]:
    engine = create_engine(db_url)
    try:
        with engine.connect() as connection:
            return list(connection.scalars(text("SELECT secret_b32 FROM account_mfa_totp")))
    finally:
        engine.dispose()


def _set_raw_mfa_secret(db_url: str, value: str) -> None:
    engine = create_engine(db_url)
    try:
        with engine.begin() as connection:
            connection.execute(text("UPDATE account_mfa_totp SET secret_b32 = :s"), {"s": value})
    finally:
        engine.dispose()


def _enroll_and_confirm_mfa(client: TestClient, headers: dict[str, str], clock: _Clock):
    enroll = client.post("/api/account/mfa/totp/enroll", headers=headers)
    assert enroll.status_code == 201, enroll.text
    secret = enroll.json()["secret"]
    backup_codes = enroll.json()["backupCodes"]
    confirm = client.post(
        "/api/account/mfa/totp/confirm",
        headers=headers,
        json={"code": totp_code(secret, clock.now())},
    )
    assert confirm.status_code == 200, confirm.text
    return secret, backup_codes


# ---------------------------------------------------------------------------
# 1. AccountMfaTotp.secret_b32 EncryptedText & migration
# ---------------------------------------------------------------------------


def test_mfa_totp_secret_encrypted_at_rest_and_unprotected_enroll_refused(tmp_path, monkeypatch):
    clock = _Clock()
    db_url = f"sqlite:///{tmp_path / 'mfa-enc.db'}"
    app = create_app(db_url, public_url=PUBLIC_URL, clock=clock.now)
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = account(client, "alice")
        secret, _ = _enroll_and_confirm_mfa(client, auth(token), clock)
        (raw,) = _raw_mfa_secrets(db_url)
        assert raw.startswith(CIPHERTEXT_PREFIX)
        assert secret not in raw
        assert decrypt_secret(raw) == secret

        clock.advance(30)
        login = client.post(
            "/api/auth/token",
            json={
                "username": "alice",
                "password": "correct horse",
                "totpCode": totp_code(secret, clock.now()),
            },
        )
        assert login.status_code == 200
    app.state.engine.dispose()

    # Without GEOLIBRE_SECRET_KEYS on a public URL, new MFA enrollment returns 503.
    monkeypatch.delenv("GEOLIBRE_SECRET_KEYS")
    nokey_url = f"sqlite:///{tmp_path / 'mfa-nokey.db'}"
    nokey_app = create_app(nokey_url, public_url=PUBLIC_URL, clock=clock.now)
    try:
        with TestClient(nokey_app, base_url=PUBLIC_URL) as client:
            token = account(client, "bob")
            denied = client.post("/api/account/mfa/totp/enroll", headers=auth(token))
            assert denied.status_code == 503
            assert "GEOLIBRE_SECRET_KEYS" in denied.json()["error"]
    finally:
        nokey_app.state.engine.dispose()


def test_startup_encrypts_legacy_plaintext_totp_secret_and_rotates_keys(tmp_path, monkeypatch):
    clock = _Clock()
    db_url = f"sqlite:///{tmp_path / 'mfa-legacy.db'}"
    app = create_app(db_url, public_url=PUBLIC_URL, clock=clock.now)
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = account(client, "alice")
        secret, _ = _enroll_and_confirm_mfa(client, auth(token), clock)
    app.state.engine.dispose()

    # Simulate a legacy plaintext row written before EncryptedText existed.
    _set_raw_mfa_secret(db_url, secret)
    assert _raw_mfa_secrets(db_url) == [secret]

    # Startup encrypts plaintext secrets in place while keeping TOTP logins working.
    upgraded = create_app(db_url, public_url=PUBLIC_URL, clock=clock.now)
    try:
        (encrypted,) = _raw_mfa_secrets(db_url)
        assert encrypted.startswith(CIPHERTEXT_PREFIX)
        assert decrypt_secret(encrypted) == secret
        clock.advance(30)
        with TestClient(upgraded, base_url=PUBLIC_URL) as client:
            res = client.post(
                "/api/auth/token",
                json={
                    "username": "alice",
                    "password": "correct horse",
                    "totpCode": totp_code(secret, clock.now()),
                },
            )
            assert res.status_code == 200
    finally:
        upgraded.state.engine.dispose()

    # Key rotation: prepend a new key, restart, drop old key.
    new_key = Fernet.generate_key().decode()
    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", f"{new_key},{TEST_SECRET_KEY}")
    create_app(db_url, public_url=PUBLIC_URL, clock=clock.now).state.engine.dispose()

    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", new_key)
    (rotated,) = _raw_mfa_secrets(db_url)
    assert rotated != encrypted
    assert decrypt_secret(rotated) == secret

    # Starting without any key when MFA secrets are stored fails clearly.
    monkeypatch.delenv("GEOLIBRE_SECRET_KEYS")
    with pytest.raises(RuntimeError, match="GEOLIBRE_SECRET_KEYS is required"):
        create_app(db_url, public_url=PUBLIC_URL, clock=clock.now)


def test_alembic_0006_migrates_totp_secrets_and_requested_max_age(tmp_path, monkeypatch):
    db_url = f"sqlite:///{tmp_path / 'alembic-0006.db'}"
    monkeypatch.setenv("GEOLIBRE_DATABASE_URL", db_url)
    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "0005_group_deployment_policies")

    # Simulate a pre-0006 DB that lacks requested_max_age and has a plaintext TOTP secret.
    plain_secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
    engine = create_engine(db_url)
    try:
        with engine.begin() as conn:
            cols = {c["name"] for c in inspect(conn).get_columns("oauth_authorization_codes")}
            if "requested_max_age" in cols:
                conn.execute(
                    text("ALTER TABLE oauth_authorization_codes DROP COLUMN requested_max_age")
                )
            conn.execute(
                text(
                    "INSERT INTO accounts (id, username, email, password_hash, created_at) "
                    "VALUES ('acc-1', 'alice', 'alice@example.com', 'scrypt$00$00', "
                    "'2026-01-01T00:00:00Z')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO account_mfa_totp "
                    "(account_id, secret_b32, enabled, backup_code_hashes_json, created_at) "
                    "VALUES ('acc-1', :sec, 1, '[]', 1700000000)"
                ),
                {"sec": plain_secret},
            )
    finally:
        engine.dispose()

    # Upgrading without a key on a public URL must refuse to leave TOTP secrets plaintext.
    monkeypatch.delenv("GEOLIBRE_SECRET_KEYS")
    monkeypatch.setenv("GEOLIBRE_PUBLIC_URL", PUBLIC_URL)
    with pytest.raises(SecretKeyError, match="before upgrading"):
        command.upgrade(cfg, "head")

    # Restore key and upgrade cleanly.
    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", TEST_SECRET_KEY)
    command.upgrade(cfg, "head")

    (raw,) = _raw_mfa_secrets(db_url)
    assert raw.startswith(CIPHERTEXT_PREFIX)
    assert decrypt_secret(raw) == plain_secret

    engine = create_engine(db_url)
    try:
        cols = {c["name"] for c in inspect(engine).get_columns("oauth_authorization_codes")}
        assert "requested_max_age" in cols
    finally:
        engine.dispose()

    # Downgrade decrypts TOTP secrets and drops requested_max_age.
    command.downgrade(cfg, "0005_group_deployment_policies")
    assert _raw_mfa_secrets(db_url) == [plain_secret]
    engine = create_engine(db_url)
    try:
        cols = {c["name"] for c in inspect(engine).get_columns("oauth_authorization_codes")}
        assert "requested_max_age" not in cols
    finally:
        engine.dispose()

    # Offline SQL must be refused for both directions of 0006.
    offline_cfg = Config(str(ALEMBIC_INI), output_buffer=io.StringIO())
    offline_cfg.set_main_option("sqlalchemy.url", db_url)
    with pytest.raises(SecretKeyError, match="requires an online migration"):
        command.upgrade(
            offline_cfg, "0005_group_deployment_policies:0006_security_policy_upgrades", sql=True
        )
    with pytest.raises(SecretKeyError, match="requires an online migration"):
        command.downgrade(
            offline_cfg, "0006_security_policy_upgrades:0005_group_deployment_policies", sql=True
        )


# ---------------------------------------------------------------------------
# 2. Scope/re-auth requirements for MFA routes & password change MFA
# ---------------------------------------------------------------------------


def test_mfa_mutations_require_write_or_management_scope(oauth_client, clock):
    read_only = pat(oauth_client, username="alice", scopes=["read:projects"])
    admin_only = pat(oauth_client, username="alice", scopes=["admin:org"])
    writer = pat(oauth_client, username="alice", scopes=["write:projects"])

    # Status read is allowed with a read-only token.
    assert oauth_client.get("/api/account/mfa/totp", headers=auth(read_only)).status_code == 200

    # Enroll is refused for read:projects and admin:org tokens.
    for low_priv in (read_only, admin_only):
        res = oauth_client.post("/api/account/mfa/totp/enroll", headers=auth(low_priv))
        assert res.status_code == 403
        assert res.json()["error"] == "insufficient_scope"

    # Enroll with write:projects succeeds, but confirm and disable refuse read:projects.
    enroll = oauth_client.post("/api/account/mfa/totp/enroll", headers=auth(writer))
    assert enroll.status_code == 201
    secret = enroll.json()["secret"]

    bad_confirm = oauth_client.post(
        "/api/account/mfa/totp/confirm",
        headers=auth(read_only),
        json={"code": totp_code(secret, clock.now())},
    )
    assert bad_confirm.status_code == 403

    ok_confirm = oauth_client.post(
        "/api/account/mfa/totp/confirm",
        headers=auth(writer),
        json={"code": totp_code(secret, clock.now())},
    )
    assert ok_confirm.status_code == 200

    clock.advance(30)
    bad_disable = oauth_client.request(
        "DELETE",
        "/api/account/mfa/totp",
        headers=auth(read_only),
        json={"code": totp_code(secret, clock.now())},
    )
    assert bad_disable.status_code == 403

    # OAuth manage:sessions token is explicitly allowed to manage MFA.
    _, verifier, interaction, csrf = start_authorize(oauth_client, scope="manage:sessions")
    approved = oauth_client.post(
        "/oauth/authorize",
        data={
            "interaction": interaction,
            "csrf": csrf,
            "label": "Test device",
            "decision": "allow",
            "username": "alice",
            "password": "correct horse",
            "totp_code": totp_code(secret, clock.now()),
        },
        headers={"Origin": PUBLIC_URL},
        follow_redirects=False,
    )
    assert approved.status_code == 303, approved.text
    exchanged = exchange_code(oauth_client, redirect_params(approved)["code"], verifier=verifier)
    assert exchanged.status_code == 200, exchanged.text
    mgmt = exchanged.json()["access_token"]
    clock.advance(30)
    ok_disable = oauth_client.request(
        "DELETE",
        "/api/account/mfa/totp",
        headers=auth(mgmt),
        json={"code": totp_code(secret, clock.now())},
    )
    assert ok_disable.status_code == 204


def test_mfa_mutations_require_recent_authentication(oauth_client, clock):
    token = admin_token(oauth_client)
    org_id = create_org(oauth_client, token)

    # Stale token past default 300s window is challenged with RFC 9470 max_age.
    clock.advance(MFA_REAUTH_MAX_AGE_SECONDS + 1)
    stale_enroll = oauth_client.post("/api/account/mfa/totp/enroll", headers=auth(token))
    assert stale_enroll.status_code == 401
    assert stale_enroll.json() == {"error": "reauthentication_required"}
    assert 'max_age="300"' in stale_enroll.headers["www-authenticate"]

    # Fresh token enrolls and confirms cleanly, then becomes stale for disable.
    fresh = admin_token(oauth_client)
    secret, _ = _enroll_and_confirm_mfa(oauth_client, auth(fresh), clock)
    clock.advance(MFA_REAUTH_MAX_AGE_SECONDS + 1)
    stale_disable = oauth_client.request(
        "DELETE",
        "/api/account/mfa/totp",
        headers=auth(fresh),
        json={"code": totp_code(secret, clock.now())},
    )
    assert stale_disable.status_code == 401
    assert stale_disable.json() == {"error": "reauthentication_required"}

    # Organization admin with stricter adminReauthSeconds=60 gets tightened max_age.
    reauth_tok = oauth_client.post(
        "/api/auth/token",
        json={
            "username": "ada",
            "password": "correct horse",
            "totpCode": totp_code(secret, clock.now()),
        },
    ).json()["token"]
    assert set_policy(oauth_client, reauth_tok, org_id, adminReauthSeconds=60).status_code == 200
    clock.advance(61)
    tight_disable = oauth_client.request(
        "DELETE",
        "/api/account/mfa/totp",
        headers=auth(reauth_tok),
        json={"code": totp_code(secret, clock.now())},
    )
    assert tight_disable.status_code == 401
    assert 'max_age="60"' in tight_disable.headers["www-authenticate"]


def test_password_change_enforces_totp_mfa_and_preserves_code_on_422(oauth_client, clock):
    token = account(oauth_client, "alice")
    secret, backup_codes = _enroll_and_confirm_mfa(oauth_client, auth(token), clock)
    clock.advance(30)

    # Missing TOTP code is rejected.
    missing = oauth_client.post(
        "/api/account/password",
        json={
            "username": "alice",
            "currentPassword": "correct horse",
            "newPassword": "new password 1!",
        },
    )
    assert missing.status_code == 401
    assert missing.json() == {"error": "mfa_required"}

    # Wrong TOTP code is rejected.
    wrong = oauth_client.post(
        "/api/account/password",
        json={
            "username": "alice",
            "currentPassword": "correct horse",
            "newPassword": "new password 1!",
            "totpCode": "000000",
        },
    )
    assert wrong.status_code == 401
    assert wrong.json() == {"error": "invalid_mfa_code"}

    # Valid TOTP code with a 422 validation error does not burn the TOTP step.
    valid_step = totp_code(secret, clock.now())
    same_pw = oauth_client.post(
        "/api/account/password",
        json={
            "username": "alice",
            "currentPassword": "correct horse",
            "newPassword": "correct horse",
            "totpCode": valid_step,
        },
    )
    assert same_pw.status_code == 422

    # Same valid TOTP step succeeds when paired with a valid new password.
    changed = oauth_client.post(
        "/api/account/password",
        json={
            "username": "alice",
            "currentPassword": "correct horse",
            "newPassword": "new password 1!",
            "totpCode": valid_step,
        },
    )
    assert changed.status_code == 204

    # Replaying the consumed TOTP step fails.
    replay = oauth_client.post(
        "/api/account/password",
        json={
            "username": "alice",
            "currentPassword": "new password 1!",
            "newPassword": "new password 2!",
            "totpCode": valid_step,
        },
    )
    assert replay.status_code == 401
    assert replay.json() == {"error": "invalid_mfa_code"}

    # Single-use backup code also works once for password change.
    backup_change = oauth_client.post(
        "/api/account/password",
        json={
            "username": "alice",
            "currentPassword": "new password 1!",
            "newPassword": "new password 2!",
            "totpCode": backup_codes[0],
        },
    )
    assert backup_change.status_code == 204


# ---------------------------------------------------------------------------
# 3. Persist OIDC requested_max_age on OAuthAuthorizationCode
# ---------------------------------------------------------------------------


def test_oauth_requested_max_age_persisted_and_cannot_be_stripped_in_post(
    oauth_client, fake_idp, clock
):
    token = admin_token(oauth_client)
    org_id = create_org(oauth_client, token)
    assert configure_idp(oauth_client, token, org_id).status_code == 200
    assert set_policy(oauth_client, token, org_id, adminReauthSeconds=600).status_code == 200

    page, _, interaction, csrf = start_authorize(oauth_client, params_extra={"max_age": "30"})
    assert page.status_code == 200

    with oauth_client.app.state.session_factory() as session:
        row = session.get(OAuthAuthorizationCode, interaction)
        assert row is not None
        assert row.requested_max_age == 30

    # Tamper / omit max_age and reauth on a failed password retry: server still preserves 30.
    retry_page = oauth_client.post(
        "/oauth/authorize",
        data={
            "interaction": interaction,
            "csrf": csrf,
            "label": "Test device",
            "decision": "allow",
            "username": "ada",
            "password": "wrong password",
            "max_age": "999999",
        },
        headers={"Origin": PUBLIC_URL},
        follow_redirects=False,
    )
    assert retry_page.status_code == 200
    assert "name='max_age' value='30'" in retry_page.text

    # Strip max_age/reauth when launching SSO: server still enforces max_age=30 against IdP.
    redirect = oauth_client.post(
        "/oauth/authorize",
        data={
            "interaction": interaction,
            "csrf": csrf,
            "label": "Test device",
            "decision": "sso",
            "organization": "acme",
        },
        headers={"Origin": PUBLIC_URL},
        follow_redirects=False,
    )
    assert redirect.status_code == 303
    params = redirect_params(redirect)
    assert params.get("max_age") == "30"

    with oauth_client.app.state.session_factory() as session:
        login_state = session.scalar(
            select(OidcLoginState).where(OidcLoginState.interaction_id == interaction)
        )
        assert login_state is not None
        assert login_state.max_age == 30

    # Upstream IdP response without fresh auth_time must be rejected on callback.
    stale_claims = fake_idp.base_claims(
        "u-stale", preferred_username="staleadmin", nonce=params["nonce"]
    )
    stale_claims["auth_time"] = clock.now() - 120
    fake_idp.issue("idp-stale-code", stale_claims, params["code_challenge"])
    rejected = oauth_client.get(
        "/oauth/sso/callback",
        params={"state": params["state"], "code": "idp-stale-code"},
        follow_redirects=False,
    )
    assert rejected.status_code == 400


def test_sqlite_schema_upgrade_adds_requested_max_age_column(oauth_client, tmp_path, clock):
    engine = oauth_client.app.state.engine
    with engine.begin() as conn:
        conn.execute(text("ALTER TABLE oauth_authorization_codes DROP COLUMN requested_max_age"))
    upgraded = _make_app(tmp_path, PUBLIC_URL, clock=clock.now)
    try:
        cols = {
            c["name"]
            for c in inspect(upgraded.state.engine).get_columns("oauth_authorization_codes")
        }
        assert "requested_max_age" in cols
    finally:
        upgraded.state.engine.dispose()


# ---------------------------------------------------------------------------
# 4. IPv6 /64 masking and bounded eviction for share-password attempts
# ---------------------------------------------------------------------------


def test_share_password_throttling_masks_ipv6_to_64(tmp_path, clock):
    app = _make_app(tmp_path, PUBLIC_URL, clock=clock.now)
    try:
        with TestClient(app, base_url=PUBLIC_URL) as owner_client:
            ada = account(owner_client, "ada")
            res = owner_client.post(
                "/api/projects",
                headers=auth(ada),
                json={
                    "filename": "share.geolibre.json",
                    "content": json.dumps({"version": "1.0", "title": "V6", "layers": []}),
                    "visibility": "unlisted",
                    "password": "s3cret",
                },
            )
            assert res.status_code == 201, res.text
            slug = res.json()["project"]["slug"]

        access = f"/ada/{slug}/access"
        # 10 wrong attempts from 10 distinct host addresses inside one /64 fill the quota.
        for host in range(1, 11):
            with TestClient(
                app, base_url=PUBLIC_URL, client=(f"2001:db8:abcd:1::{host:x}", 5000)
            ) as v6_client:
                resp = v6_client.post(access, json={"password": "wrong"})
                assert resp.status_code == 401

        # An 11th address in the same /64 is throttled.
        with TestClient(
            app, base_url=PUBLIC_URL, client=("2001:db8:abcd:1::beef", 5000)
        ) as same_prefix:
            assert same_prefix.post(access, json={"password": "wrong"}).status_code == 429

        # A different /64 is unaffected and can unlock with the valid password.
        with TestClient(
            app, base_url=PUBLIC_URL, client=("2001:db8:abcd:2::1", 5000)
        ) as other_prefix:
            assert other_prefix.post(access, json={"password": "s3cret"}).status_code == 200
    finally:
        app.state.engine.dispose()


def test_bounded_attempt_tracker_evicts_expired_then_oldest():
    now_value = 100.0
    tracker = BoundedAttemptTracker(
        max_failures=3,
        window_seconds=60.0,
        max_keys=10,
        clock=lambda: now_value,
    )
    assert client_rate_limit_key(None) == "unknown"

    # Fill capacity with 10 keys.
    for i in range(10):
        assert tracker.reserve(("p1", f"198.51.100.{i}")) is not None
    assert len(tracker._attempts) == 10

    # Touch key 0 so it becomes most-recently-active; key 1 is now oldest.
    now_value = 110.0
    assert tracker.reserve(("p1", "198.51.100.0")) is not None

    # Spray 25 more active keys: size stays strictly bounded at <= 10.
    for i in range(10, 35):
        now_value += 0.1
        assert tracker.reserve(("p1", f"198.51.100.{i}")) is not None
        assert len(tracker._attempts) <= 10

    # Expired entries are evicted ahead of fresh active entries.
    now_value = 500.0
    fresh_key = ("p1", "203.0.113.1")
    stamp = tracker.reserve(fresh_key)
    assert stamp is not None
    assert list(tracker._attempts) == [fresh_key]

    # Releasing the last reserved attempt removes the key completely.
    tracker.release(fresh_key, stamp)
    assert tracker._attempts == {}


# ---------------------------------------------------------------------------
# 5. Decouple put_thumbnail DB work from event loop & SQLite locking
# ---------------------------------------------------------------------------


def test_put_thumbnail_decoupled_from_event_loop_and_session_safe(tmp_path, clock):
    db_url = f"sqlite:///{tmp_path / 'thumb-loop.db'}"
    app = create_app(
        db_url,
        public_url=PUBLIC_URL,
        storage=FileStorage(str(tmp_path / "objects")),
        clock=clock.now,
    )
    try:
        with TestClient(app, base_url=PUBLIC_URL) as client:
            owner = account(client, "ada")
            project, _ = create_project(client, owner, "public", "Thumb Test")
            group = client.post(
                "/api/groups", headers=auth(owner), json={"name": "Thumb Group"}
            ).json()["group"]

            loop_threads: set[int] = set()
            db_threads: list[int] = []

            async def _record_loop_thread():
                loop_threads.add(threading.get_ident())

            def _before_exec(_conn, _cursor, _stmt, _params, _ctx, _many):
                db_threads.append(threading.get_ident())

            event.listen(app.state.engine, "before_cursor_execute", _before_exec)
            try:
                assert client.portal is not None
                client.portal.call(_record_loop_thread)
                db_threads.clear()

                png = b"\x89PNG\r\n\x1a\nhello"
                resp = client.put(
                    f"/api/projects/{project['id']}/thumbnail",
                    headers={**auth(owner), "Content-Type": "image/png"},
                    content=png,
                )
                assert resp.status_code == 204
                assert db_threads, "expected DB queries during put_thumbnail"
                assert loop_threads.isdisjoint(db_threads), (
                    f"DB queries ran on the asyncio event loop thread: "
                    f"{loop_threads} vs {db_threads}"
                )

                db_threads.clear()
                grp_resp = client.put(
                    f"/api/groups/{group['id']}/thumbnail",
                    headers={**auth(owner), "Content-Type": "image/png"},
                    content=png,
                )
                assert grp_resp.status_code == 204
                assert db_threads
                assert loop_threads.isdisjoint(db_threads)
            finally:
                event.remove(app.state.engine, "before_cursor_execute", _before_exec)

            got = client.get(f"/api/projects/{project['id']}/thumbnail")
            assert got.status_code == 200
            assert got.content == png
    finally:
        app.state.engine.dispose()


def test_concurrent_put_thumbnail_uploads_keep_bytes_and_type_consistent(client):
    owner = account(client, "ada")
    project, _ = create_project(client, owner, "public", "Concurrent Thumbs")
    path = f"/api/projects/{project['id']}/thumbnail"
    payloads = [
        ("image/png", b"\x89PNG\r\n\x1a\npng-body"),
        ("image/jpeg", b"\xff\xd8\xff\xe0jpeg-body"),
    ]

    def _upload(idx: int) -> int:
        ctype, body = payloads[idx % 2]
        res = client.put(path, headers={**auth(owner), "Content-Type": ctype}, content=body)
        return res.status_code

    with ThreadPoolExecutor(max_workers=6) as pool:
        statuses = list(pool.map(_upload, range(12)))
    assert statuses == [204] * 12

    fetched = client.get(path)
    assert fetched.status_code == 200
    expected = dict(payloads)[fetched.headers["content-type"]]
    assert fetched.content == expected


# ---------------------------------------------------------------------------
# 6. Review-feedback regression tests
# ---------------------------------------------------------------------------


def test_bounded_attempt_tracker_preserves_live_lockouts_under_spray():
    now_value = 100.0
    tracker = BoundedAttemptTracker(
        max_failures=10,
        window_seconds=300.0,
        max_keys=10,
        clock=lambda: now_value,
    )
    target = ("target-proj", "2001:db8::/64")

    # Fill 10 failures on target key -> locked.
    for _ in range(10):
        now_value += 1.0
        assert tracker.reserve(target) is not None
    assert tracker.reserve(target) is None

    # Spray 50 distinct unrelated keys: unrelated attempts still succeed,
    # _attempts stays bounded, and the live lockout on target is never evicted.
    for idx in range(50):
        now_value += 0.5
        assert tracker.reserve((f"spray-{idx}", f"198.51.100.{idx % 250}")) is not None
        assert len(tracker._attempts) <= 10
    assert tracker.reserve(target) is None

    # Releasing a 10th attempt when _attempts is full preserves all 9 prior failures.
    other = ("other-proj", "203.0.113.5")
    for _ in range(9):
        assert tracker.reserve(other) is not None
    tenth = tracker.reserve(other)
    assert tenth is not None
    assert other in tracker._locked
    # Fill every slot in _attempts while the 10th check is in flight.
    for idx in range(15):
        assert tracker.reserve((f"fill-{idx}", f"198.51.100.{idx}")) is not None
    assert len(tracker._attempts) == 10
    tracker.release(other, tenth)
    assert other not in tracker._locked
    assert other in tracker._attempts
    assert len(tracker._attempts[other]) == 9

    # When _locked itself is full of live lockouts, new lock transitions fail
    # closed without evicting any existing live lockout.
    tight = BoundedAttemptTracker(
        max_failures=2,
        window_seconds=300.0,
        max_keys=5,
        max_locked_keys=2,
        clock=lambda: now_value,
    )
    for k in (("p", "1"), ("p", "2")):
        assert tight.reserve(k) is not None
        assert tight.reserve(k) is not None
    # Key ("p", "3") can make its 1st attempt, fails closed on reaching lock threshold,
    # and live lockouts ("p", "1") / ("p", "2") stay locked.
    assert tight.reserve(("p", "3")) is not None
    assert tight.reserve(("p", "3")) is None
    assert tight.reserve(("p", "1")) is None
    assert tight.reserve(("p", "2")) is None
    # Unrelated 1st-attempt keys remain unaffected.
    assert tight.reserve(("p", "4")) is not None


def test_mfa_mutations_reject_unattested_sso_and_proxy_sessions(
    tmp_path, monkeypatch, fake_idp, clock
):
    from conftest import OAUTH_CLIENTS
    from helpers import approve, sso_sign_in

    monkeypatch.setenv("GEOLIBRE_OAUTH_CLIENTS", json.dumps(OAUTH_CLIENTS))
    monkeypatch.setenv("GEOLIBRE_TRUSTED_PROXIES", "10.0.0.0/8")
    monkeypatch.setenv("GEOLIBRE_PROXY_AUTH", "true")
    app = _make_app(
        tmp_path / "mfa-attest", PUBLIC_URL, clock=clock.now, oidc_transport=fake_idp.transport
    )
    try:
        with TestClient(app, base_url=PUBLIC_URL) as client:
            admin = admin_token(client)
            org_id = create_org(client, admin)
            assert configure_idp(client, admin, org_id).status_code == 200

            # OIDC SSO omitting auth_time has no verified auth timestamp -> 401 reauth.
            no_auth_claims = fake_idp.base_claims("u-no-at", preferred_username="noat")
            cb, verifier = sso_sign_in(
                client, fake_idp, "acme", no_auth_claims, scope="write:projects"
            )
            assert cb.status_code == 303
            ex = exchange_code(client, redirect_params(cb)["code"], verifier=verifier)
            assert ex.status_code == 200
            sso_tok = ex.json()["access_token"]
            denied = client.post("/api/account/mfa/totp/enroll", headers=auth(sso_tok))
            assert denied.status_code == 401
            assert denied.json() == {"error": "reauthentication_required"}

            # OIDC SSO WITH a fresh attested auth_time succeeds.
            at_claims = fake_idp.base_claims("u-no-at", preferred_username="noat")
            at_claims["auth_time"] = clock.now()
            cb2, verifier2 = sso_sign_in(
                client, fake_idp, "acme", at_claims, scope="write:projects"
            )
            assert cb2.status_code == 303
            ex2 = exchange_code(client, redirect_params(cb2)["code"], verifier=verifier2)
            assert ex2.status_code == 200
            assert (
                client.post(
                    "/api/account/mfa/totp/enroll", headers=auth(ex2.json()["access_token"])
                ).status_code
                == 201
            )

        # Trusted proxy sign-in has no attested auth timestamp -> 401 reauth for MFA.
        proxy_headers = {"Remote-User": "grace@example.org", "Remote-Email": "grace@example.org"}
        with TestClient(
            app, base_url=PUBLIC_URL, client=("10.0.0.5", 5000), headers=proxy_headers
        ) as proxy:
            _, verifier_p, interaction_p, csrf_p = start_authorize(proxy, scope="write:projects")
            approved = approve(proxy, interaction_p, csrf_p, username="", password="")
            assert approved.status_code == 303
            ex_p = exchange_code(proxy, redirect_params(approved)["code"], verifier=verifier_p)
            assert ex_p.status_code == 200
            proxy_denied = proxy.post(
                "/api/account/mfa/totp/enroll", headers=auth(ex_p.json()["access_token"])
            )
            assert proxy_denied.status_code == 401
            assert proxy_denied.json() == {"error": "reauthentication_required"}
    finally:
        app.state.engine.dispose()


def test_alembic_0006_wrong_key_retry_and_pending_interaction_invalidation(tmp_path, monkeypatch):
    from geolibre_server_api.secret_crypto import encrypt_secret

    db_url = f"sqlite:///{tmp_path / 'retry-0006.db'}"
    monkeypatch.setenv("GEOLIBRE_DATABASE_URL", db_url)
    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "0005_group_deployment_policies")

    secret_plain = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
    encrypted_under_test_key = encrypt_secret(secret_plain)
    engine = create_engine(db_url)
    try:
        with engine.begin() as conn:
            cols = {c["name"] for c in inspect(conn).get_columns("oauth_authorization_codes")}
            if "requested_max_age" in cols:
                conn.execute(
                    text("ALTER TABLE oauth_authorization_codes DROP COLUMN requested_max_age")
                )
            conn.execute(
                text(
                    "INSERT INTO accounts (id, username, email, password_hash, created_at) "
                    "VALUES ('acc-r', 'retryuser', 'retry@example.com', 'scrypt$00$00', "
                    "'2026-01-01T00:00:00Z')"
                )
            )
            conn.execute(
                text(
                    "INSERT INTO account_mfa_totp "
                    "(account_id, secret_b32, enabled, backup_code_hashes_json, created_at) "
                    "VALUES ('acc-r', :sec, 1, '[]', 1700000000)"
                ),
                {"sec": encrypted_under_test_key},
            )
            conn.execute(
                text(
                    "INSERT INTO oauth_authorization_codes "
                    "(id, client_id, redirect_uri, scope, code_challenge, state, csrf_digest, "
                    "label, interaction_expires_at) "
                    "VALUES ('pending-1', 'geolibre-web', "
                    "'https://share.example/oauth-callback.html', "
                    "'read:projects', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', "
                    "'state1234567890123', 'csrf', 'Test', 9999999999)"
                )
            )
    finally:
        engine.dispose()

    # Running 0006 with a wrong key fails preflight before DDL, leaving no _alembic_tmp table.
    wrong_key = Fernet.generate_key().decode()
    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", wrong_key)
    with pytest.raises(SecretKeyError, match="cannot be decrypted"):
        command.upgrade(cfg, "head")

    engine = create_engine(db_url)
    try:
        tables = set(inspect(engine).get_table_names())
        assert "_alembic_tmp_account_mfa_totp" not in tables
    finally:
        engine.dispose()

    # Retrying with the correct key succeeds and invalidates the pre-upgrade pending row.
    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", TEST_SECRET_KEY)
    command.upgrade(cfg, "head")
    engine = create_engine(db_url)
    try:
        with engine.connect() as conn:
            consumed = conn.scalar(
                text("SELECT consumed_at FROM oauth_authorization_codes WHERE id = 'pending-1'")
            )
            assert consumed is not None
    finally:
        engine.dispose()


def test_reencrypt_stored_secrets_does_not_overwrite_concurrent_totp_update(tmp_path, monkeypatch):
    from geolibre_server_api.account_lifecycle import AccountMfaTotp
    from geolibre_server_api.secret_crypto import encrypt_secret, reencrypt_stored_secrets

    db_url = f"sqlite:///{tmp_path / 'cas-rotate.db'}"
    clock = _Clock()
    app = create_app(db_url, public_url=PUBLIC_URL, clock=clock.now)
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = account(client, "alice")
        old_secret, _ = _enroll_and_confirm_mfa(client, auth(token), clock)
    app.state.engine.dispose()

    new_key = Fernet.generate_key().decode()
    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", f"{new_key},{TEST_SECRET_KEY}")
    replacement_secret = "NB2HI4DTHIXS653XO4XHS33VO2LWC==="
    replacement_ciphertext = encrypt_secret(replacement_secret)

    # Simulate another worker replacing secret_b32 under new_key after the initial SELECT
    # and right before reencrypt_stored_secrets executes its conditional UPDATE.
    engine = create_engine(db_url)
    writer_engine = create_engine(db_url)
    injected = {"done": False}

    def _inject_concurrent_write(_conn, _cursor, statement, _params, _ctx, _many):
        if not injected["done"] and statement.lstrip().upper().startswith(
            "UPDATE ACCOUNT_MFA_TOTP"
        ):
            injected["done"] = True
            with writer_engine.begin() as other_conn:
                other_conn.execute(
                    text("UPDATE account_mfa_totp SET secret_b32 = :s"),
                    {"s": replacement_ciphertext},
                )

    event.listen(engine, "before_cursor_execute", _inject_concurrent_write)
    try:
        with engine.begin() as connection:
            rewritten = reencrypt_stored_secrets(
                connection,
                AccountMfaTotp.__table__,
                AccountMfaTotp.__table__.c.secret_b32,
                pk_column=AccountMfaTotp.__table__.c.account_id,
            )
        assert injected["done"] is True
        assert rewritten == 0
        (stored,) = _raw_mfa_secrets(db_url)
        assert stored == replacement_ciphertext
        assert decrypt_secret(stored) == replacement_secret
        assert decrypt_secret(stored) != old_secret
    finally:
        event.remove(engine, "before_cursor_execute", _inject_concurrent_write)
        writer_engine.dispose()
        engine.dispose()


def test_reencrypt_stored_secrets_raises_when_cas_retries_exhausted(tmp_path, monkeypatch):
    from geolibre_server_api.account_lifecycle import AccountMfaTotp
    from geolibre_server_api.secret_crypto import reencrypt_stored_secrets

    db_url = f"sqlite:///{tmp_path / 'cas-exhaust.db'}"
    clock = _Clock()
    app = create_app(db_url, public_url=PUBLIC_URL, clock=clock.now)
    with TestClient(app, base_url=PUBLIC_URL) as client:
        token = account(client, "alice")
        _enroll_and_confirm_mfa(client, auth(token), clock)
    app.state.engine.dispose()

    new_key = Fernet.generate_key().decode()
    monkeypatch.setenv("GEOLIBRE_SECRET_KEYS", f"{new_key},{TEST_SECRET_KEY}")

    class _LosingCasConnection:
        def __init__(self, inner):
            self._inner = inner
            self.updates = 0

        def execute(self, stmt, *args, **kwargs):
            if getattr(stmt, "is_update", False):
                self.updates += 1
                return type("Res", (), {"rowcount": 0})()
            return self._inner.execute(stmt, *args, **kwargs)

        def scalar(self, stmt, *args, **kwargs):
            return f"PLAINSECRET{self.updates}"

    engine = create_engine(db_url)
    try:
        with engine.begin() as connection:
            proxy = _LosingCasConnection(connection)
            with pytest.raises(SecretKeyError, match="concurrent updates prevented rotating"):
                reencrypt_stored_secrets(
                    proxy,
                    AccountMfaTotp.__table__,
                    AccountMfaTotp.__table__.c.secret_b32,
                    pk_column=AccountMfaTotp.__table__.c.account_id,
                )
            assert proxy.updates == 3
    finally:
        engine.dispose()


def test_postgresql_upgrade_statements_guard_totp_and_pending_oauth():
    from geolibre_server_api.db_migrations import postgresql_upgrade_statements

    joined = "\n".join(postgresql_upgrade_statements())
    assert "to_regclass('account_mfa_totp')" in joined
    assert "format_type(atttypid, atttypmod) <> 'text'" in joined
    assert "to_regclass('oauth_authorization_codes')" in joined
    assert "WHERE approved_at IS NULL AND consumed_at IS NULL" in joined
