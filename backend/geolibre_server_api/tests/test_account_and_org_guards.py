"""Regression tests for account email verification, reparenting quotas, and org audit parity."""

from __future__ import annotations

import json
import uuid

from fastapi.testclient import TestClient
from geolibre_server_api.account_lifecycle import (
    AccountEmailVerification,
    AccountLifecycleToken,
    AuditLogEntry,
    _is_backup_code_candidate,
    generate_backup_codes,
)
from geolibre_server_api.auth import token_digest
from geolibre_server_api.main import create_app
from helpers import account, auth, pat, verify_email
from sqlalchemy import select


def _project_payload(title: str, extra: str = "") -> str:
    return json.dumps(
        {
            "version": 1,
            "title": title,
            "layers": [],
            "note": extra,
        }
    )


def test_backup_codes_round_trip_candidate_check() -> None:
    codes = generate_backup_codes()
    assert len(codes) == 8
    for code in codes:
        assert _is_backup_code_candidate(code) is True
        assert _is_backup_code_candidate(code.lower()) is True
        assert _is_backup_code_candidate(code.replace("-", "")) is True
        assert _is_backup_code_candidate(f"  {code.replace('-', ' ')}  ") is True

    for invalid in ["123456", "", "ABCD-EFGH", "ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ", "A" * 19, "A" * 21]:
        assert _is_backup_code_candidate(invalid) is False


def test_patch_account_requires_recent_auth_and_invalidates_email_state(tmp_path, clock) -> None:
    delivered: list[dict] = []
    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'email_auth.db'}",
        clock=clock.now,
        lifecycle_delivery=delivered.append,
    )
    with TestClient(app) as client:
        tok = account(client, "alice", email="alice@example.org")
        verify_email(client, tok)

        # Issue an unconsumed password reset token and an unconsumed verify token.
        reset_req = client.post(
            "/api/auth/password-reset/request",
            json={"identifier": "alice@example.org"},
        )
        assert reset_req.status_code == 202
        reset_token = delivered[-1]["token"]

        verify_req = client.post("/api/auth/verify-email/request", headers=auth(tok))
        assert verify_req.status_code == 202
        verify_token = delivered[-1]["token"]

        # Stale session (> 15 min) cannot change email.
        clock.advance(901)
        stale = client.patch(
            "/api/account",
            headers=auth(tok),
            json={"email": "new-alice@example.org"},
        )
        assert stale.status_code == 401
        assert stale.json()["error"] == "reauthentication_required"
        assert "insufficient_user_authentication" in stale.headers["www-authenticate"]

        # Freshly authenticated token can change email.
        fresh = pat(client, username="alice", scopes=["read:projects", "write:projects"])
        updated = client.patch(
            "/api/account",
            headers=auth(fresh),
            json={"email": "new-alice@example.org"},
        )
        assert updated.status_code == 200
        assert updated.json()["account"]["email"] == "new-alice@example.org"

        # Prior verification row was cleared and old lifecycle tokens were invalidated.
        with app.state.session_factory() as session:
            assert session.scalar(select(AccountEmailVerification)) is None
            audit_actions = list(session.scalars(select(AuditLogEntry.action)))
            assert "account.email.update" in audit_actions

        assert (
            client.post("/api/auth/verify-email/confirm", json={"token": verify_token}).status_code
            == 400
        )
        assert (
            client.post(
                "/api/auth/password-reset/confirm",
                json={"token": reset_token, "newPassword": "another password 2"},
            ).status_code
            == 400
        )


def test_password_reset_requires_verified_email_and_non_empty_target(tmp_path, clock) -> None:
    delivered: list[dict] = []
    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'reset_verify.db'}",
        clock=clock.now,
        lifecycle_delivery=delivered.append,
    )
    with TestClient(app) as client:
        # Account with unverified email gets 202 but no reset token is delivered.
        tok = account(client, "bob", email="bob@example.org")
        res = client.post("/api/auth/password-reset/request", json={"identifier": "bob"})
        assert res.status_code == 202
        assert delivered == []

        # Account with no email also gets 202 with no delivery.
        account(client, "noemail")
        res2 = client.post("/api/auth/password-reset/request", json={"identifier": "noemail"})
        assert res2.status_code == 202
        assert delivered == []

        # Verify bob's email; now password reset delivers a token.
        verify_email(client, tok)
        res3 = client.post("/api/auth/password-reset/request", json={"identifier": "bob"})
        assert res3.status_code == 202
        assert len(delivered) == 1
        reset_token = delivered[-1]["token"]

        # A lifecycle token with an empty target_email must not bypass email matching.
        raw_empty_target = "empty-target-reset-token-123456"
        with app.state.session_factory() as session:
            account_id = client.get("/api/account", headers=auth(tok)).json()["account"]["id"]
            session.add(
                AccountLifecycleToken(
                    id=str(uuid.uuid4()),
                    account_id=account_id,
                    purpose="password_reset",
                    token_digest=token_digest(raw_empty_target),
                    target_email=None,
                    created_at=clock.now(),
                    expires_at=clock.now() + 3600,
                )
            )
            session.commit()
        assert (
            client.post(
                "/api/auth/password-reset/confirm",
                json={"token": raw_empty_target, "newPassword": "new valid password"},
            ).status_code
            == 400
        )

        # If verification record is removed before confirm, reset fails even with matching email.
        with app.state.session_factory() as session:
            row = session.get(AccountEmailVerification, account_id)
            assert row is not None
            session.delete(row)
            session.commit()
        assert (
            client.post(
                "/api/auth/password-reset/confirm",
                json={"token": reset_token, "newPassword": "new valid password"},
            ).status_code
            == 400
        )


def test_group_email_invitation_requires_verified_email(client) -> None:
    owner = account(client, "owner")
    invitee = account(client, "invitee", email="invitee@example.org")

    group = client.post(
        "/api/groups",
        headers=auth(owner),
        json={"name": "Field Team", "joinPolicy": "invite"},
    ).json()["group"]

    inv = client.post(
        f"/api/groups/{group['id']}/invitations",
        headers=auth(owner),
        json={"email": "invitee@example.org", "role": "member"},
    )
    assert inv.status_code == 201
    inv_token = inv.json()["invitation"]["token"]

    # Unverified email cannot accept the email-addressed group invitation.
    assert (
        client.post(
            f"/api/groups/invitations/{inv_token}/accept", headers=auth(invitee)
        ).status_code
        == 403
    )

    verify_email(client, invitee)
    assert (
        client.post(
            f"/api/groups/invitations/{inv_token}/accept", headers=auth(invitee)
        ).status_code
        == 204
    )


def test_storage_quotas_and_org_admin_policy_on_reparent_and_transfer(tmp_path, clock) -> None:
    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'quotas.db'}",
        clock=clock.now,
        user_storage_quota_bytes=250,
        org_storage_quota_bytes=250,
    )
    with TestClient(app) as client:
        alice = account(client, "alice")
        bob = account(client, "bob")

        org_a = client.post(
            "/api/organizations",
            headers=auth(alice),
            json={"slug": "org-a", "name": "Org A"},
        ).json()["organization"]
        org_b = client.post(
            "/api/organizations",
            headers=auth(alice),
            json={"slug": "org-b", "name": "Org B"},
        ).json()["organization"]

        # Fill org_b with ~180 bytes and bob's personal space with ~180 bytes.
        filler = _project_payload("Filler", extra="x" * 110)
        assert (
            client.post(
                "/api/projects",
                headers=auth(alice),
                json={
                    "filename": "org-b-filler.geolibre.json",
                    "content": filler,
                    "visibility": "organization",
                    "organizationId": org_b["id"],
                },
            ).status_code
            == 201
        )
        assert (
            client.post(
                "/api/projects",
                headers=auth(bob),
                json={
                    "filename": "bob-filler.geolibre.json",
                    "content": filler,
                    "visibility": "private",
                },
            ).status_code
            == 201
        )

        # Create a personal project for alice (~180 bytes) with a distinct slug.
        proj_res = client.post(
            "/api/projects",
            headers=auth(alice),
            json={
                "filename": "map.geolibre.json",
                "content": _project_payload("Alice Map", extra="y" * 110),
                "visibility": "private",
            },
        )
        assert proj_res.status_code == 201
        proj_id = proj_res.json()["project"]["id"]

        # 1) patch_project personal -> org_b exceeds org_b's quota (413) and does not move it.
        reparent_over = client.patch(
            f"/api/projects/{proj_id}",
            headers=auth(alice),
            json={"organizationId": org_b["id"], "visibility": "organization"},
        )
        assert reparent_over.status_code == 413
        assert (
            client.get(f"/api/projects/{proj_id}", headers=auth(alice)).json()["project"][
                "organization"
            ]
            is None
        )

        # 2) create_project_transfer immediate org_b also returns 413.
        transfer_over = client.post(
            f"/api/projects/{proj_id}/transfers",
            headers=auth(alice),
            json={"organizationId": org_b["id"]},
        )
        assert transfer_over.status_code == 413

        # 3) Move project into org_a (which has room), verify org_a -> org_b fails 413,
        #    and after alice fills her personal quota, org_a -> personal also fails 413.
        assert (
            client.patch(
                f"/api/projects/{proj_id}",
                headers=auth(alice),
                json={"organizationId": org_a["id"], "visibility": "organization"},
            ).status_code
            == 200
        )
        assert (
            client.patch(
                f"/api/projects/{proj_id}",
                headers=auth(alice),
                json={"organizationId": org_b["id"]},
            ).status_code
            == 413
        )
        assert (
            client.post(
                "/api/projects",
                headers=auth(alice),
                json={
                    "filename": "alice-filler.geolibre.json",
                    "content": filler,
                    "visibility": "private",
                },
            ).status_code
            == 201
        )
        assert (
            client.patch(
                f"/api/projects/{proj_id}",
                headers=auth(alice),
                json={"organizationId": None, "visibility": "private"},
            ).status_code
            == 413
        )

        # 4) Enforce org_a's admin_reauth_seconds on patch_project and create_project_transfer.
        assert (
            client.put(
                f"/api/organizations/{org_a['id']}/security-policy",
                headers=auth(alice),
                json={"adminReauthSeconds": 60},
            ).status_code
            == 200
        )
        clock.advance(120)
        assert (
            client.patch(
                f"/api/projects/{proj_id}",
                headers=auth(alice),
                json={"organizationId": None, "visibility": "private"},
            ).status_code
            == 401
        )
        assert (
            client.post(
                f"/api/projects/{proj_id}/transfers",
                headers=auth(alice),
                json={"username": "bob"},
            ).status_code
            == 401
        )

        # 5) Fresh auth creates a pending transfer to bob; bob's accept fails 413
        #    and leaves the transfer pending (not accepted/consumed).
        fresh_alice = pat(client, username="alice")
        offer = client.post(
            f"/api/projects/{proj_id}/transfers",
            headers=auth(fresh_alice),
            json={"username": "bob"},
        )
        assert offer.status_code == 201
        transfer_id = offer.json()["transfer"]["id"]

        accept_over = client.post(
            f"/api/transfers/{transfer_id}/accept",
            headers=auth(bob),
        )
        assert accept_over.status_code == 413

        # Transfer must still be pending in bob's incoming queue.
        incoming = client.get("/api/transfers/incoming", headers=auth(bob)).json()["transfers"]
        assert [t["id"] for t in incoming] == [transfer_id]


def test_core_org_routes_support_admin_org_scope_and_record_audit_events(tmp_path, clock) -> None:
    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'org_admin_audit.db'}",
        clock=clock.now,
    )
    with TestClient(app) as client:
        owner = account(client, "owner")
        account(client, "member1")
        account(client, "member2")

        org = client.post(
            "/api/organizations",
            headers=auth(owner),
            json={"slug": "audit-org", "name": "Audit Org"},
        ).json()["organization"]
        org_id = org["id"]

        admin_only = pat(client, username="owner", scopes=["admin:org"])
        admin_headers = auth(admin_only)

        # 1) PATCH /api/organizations/{id}
        patch_res = client.patch(
            f"/api/organizations/{org_id}",
            headers=admin_headers,
            json={"name": "Audit Org Renamed"},
        )
        assert patch_res.status_code == 200

        # 2) PUT /api/organizations/{id}/members (upsert + role_update)
        add_res = client.put(
            f"/api/organizations/{org_id}/members",
            headers=admin_headers,
            json={"username": "member1", "role": "member"},
        )
        assert add_res.status_code == 200
        promote_res = client.put(
            f"/api/organizations/{org_id}/members",
            headers=admin_headers,
            json={"username": "member1", "role": "publisher"},
        )
        assert promote_res.status_code == 200

        # 3) POST / GET / DELETE /api/organizations/{id}/invitations
        inv_res = client.post(
            f"/api/organizations/{org_id}/invitations",
            headers=admin_headers,
            json={"username": "member2", "role": "viewer"},
        )
        assert inv_res.status_code == 201
        inv_id = inv_res.json()["invitation"]["id"]

        list_inv = client.get(
            f"/api/organizations/{org_id}/invitations",
            headers=admin_headers,
        )
        assert list_inv.status_code == 200
        assert len(list_inv.json()["invitations"]) == 1

        revoke_inv = client.delete(
            f"/api/organizations/{org_id}/invitations/{inv_id}",
            headers=admin_headers,
        )
        assert revoke_inv.status_code == 204

        # 4) DELETE /api/organizations/{id}/members/{username}
        rem_res = client.delete(
            f"/api/organizations/{org_id}/members/member1",
            headers=admin_headers,
        )
        assert rem_res.status_code == 204

        # Verify audit log contains every mutation above before org deletion.
        audit = client.get(f"/api/organizations/{org_id}/audit-log", headers=admin_headers)
        assert audit.status_code == 200
        actions = [entry["action"] for entry in audit.json()["entries"]]
        for expected in [
            "org.settings.update",
            "org.member.upsert",
            "org.member.role_update",
            "org.invitation.create",
            "org.invitation.revoke",
            "org.member.remove",
        ]:
            assert expected in actions

        # 5) DELETE /api/organizations/{id} with admin:org scope records org.delete
        del_res = client.delete(f"/api/organizations/{org_id}", headers=admin_headers)
        assert del_res.status_code == 204
        with app.state.session_factory() as session:
            deleted_actions = list(
                session.scalars(
                    select(AuditLogEntry.action).where(AuditLogEntry.organization_id == org_id)
                )
            )
            assert "org.delete" in deleted_actions


def test_trusted_proxy_account_email_step_up_and_mfa_boundary(
    tmp_path, monkeypatch, clock, fake_idp
) -> None:
    from conftest import OAUTH_CLIENTS, PUBLIC_URL, _make_app
    from helpers import approve, exchange_code, redirect_params, refresh, start_authorize

    monkeypatch.setenv("GEOLIBRE_OAUTH_CLIENTS", json.dumps(OAUTH_CLIENTS))
    monkeypatch.setenv("GEOLIBRE_TRUSTED_PROXIES", "10.0.0.0/8")
    monkeypatch.setenv("GEOLIBRE_PROXY_AUTH", "1")
    app = _make_app(
        tmp_path / "proxy_step_up",
        PUBLIC_URL,
        clock=clock.now,
        oidc_transport=fake_idp.transport,
    )
    proxy_headers = {"Remote-User": "proxy-alice", "Remote-Email": "proxy-alice@example.org"}
    with TestClient(
        app, base_url=PUBLIC_URL, client=("10.0.0.5", 5000), headers=proxy_headers
    ) as proxy_client:
        _, verifier, interaction, csrf = start_authorize(
            proxy_client, scope="read:projects write:projects"
        )
        approved = approve(proxy_client, interaction, csrf, username="", password="")
        ex = exchange_code(proxy_client, redirect_params(approved)["code"], verifier=verifier)
        token = ex.json()["access_token"]

        # Fresh proxy session through the trusted proxy can update account email.
        ok = proxy_client.patch(
            "/api/account",
            headers=auth(token),
            json={"email": "updated-proxy@example.org"},
        )
        assert ok.status_code == 200
        assert ok.json()["account"]["email"] == "updated-proxy@example.org"

        # MFA enrollment still requires a verified auth timestamp (not proxy step-up).
        mfa_denied = proxy_client.post("/api/account/mfa/totp/enroll", headers=auth(token))
        assert mfa_denied.status_code == 401
        assert mfa_denied.json()["error"] == "reauthentication_required"

        # A refreshed token from a stale proxy session (> 15 min) must re-authenticate.
        clock.advance(901)
        refreshed = refresh(proxy_client, ex.json()["refresh_token"])
        assert refreshed.status_code == 200
        stale = proxy_client.patch(
            "/api/account",
            headers=auth(refreshed.json()["access_token"]),
            json={"email": "stale-proxy@example.org"},
        )
        assert stale.status_code == 401
        assert stale.json()["error"] == "reauthentication_required"

        # Re-authorizing through the trusted proxy yields a fresh session that works again.
        _, verifier2, interaction2, csrf2 = start_authorize(
            proxy_client, scope="read:projects write:projects"
        )
        approved2 = approve(proxy_client, interaction2, csrf2, username="", password="")
        ex2 = exchange_code(proxy_client, redirect_params(approved2)["code"], verifier=verifier2)
        fresh_token = ex2.json()["access_token"]
        stepped_up = proxy_client.patch(
            "/api/account",
            headers=auth(fresh_token),
            json={"email": "fresh-proxy@example.org"},
        )
        assert stepped_up.status_code == 200

    # Using the same fresh proxy bearer token from an untrusted peer fails step-up.
    with TestClient(app, base_url=PUBLIC_URL, client=("198.51.100.9", 5000)) as direct_client:
        denied = direct_client.patch(
            "/api/account",
            headers=auth(fresh_token),
            json={"email": "off-proxy@example.org"},
        )
        assert denied.status_code == 401
        assert denied.json()["error"] == "reauthentication_required"


def test_env_driven_lifecycle_delivery_webhook_and_smtp(
    tmp_path, monkeypatch, clock, caplog
) -> None:
    import ssl
    from unittest.mock import MagicMock

    import httpx
    import pytest
    from geolibre_server_api import account_lifecycle

    # 1) Webhook delivery auto-wired by create_app() from environment variables.
    monkeypatch.setenv("GEOLIBRE_EMAIL_WEBHOOK_URL", "https://mail.example.org/hooks/lifecycle")
    monkeypatch.setenv("GEOLIBRE_EMAIL_WEBHOOK_TOKEN", "hook-secret-123")
    monkeypatch.delenv("GEOLIBRE_SMTP_HOST", raising=False)

    posted: list[dict] = []
    client_init_kwargs: list[dict] = []
    post_error: list[Exception | None] = [None]

    class _FakeHttpxClient:
        def __init__(self, **kwargs):
            client_init_kwargs.append(kwargs)

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def post(self, url: str, *, json: dict, headers: dict):
            if post_error[0] is not None:
                raise post_error[0]
            posted.append({"url": url, "json": json, "headers": headers})
            resp = MagicMock()
            resp.raise_for_status.return_value = None
            return resp

    monkeypatch.setattr(account_lifecycle.httpx, "Client", _FakeHttpxClient)
    app_hook = create_app(
        database_url=f"sqlite:///{tmp_path / 'hook.db'}",
        public_url="https://share.example.org",
        clock=clock.now,
    )
    assert callable(app_hook.state.lifecycle_delivery)
    with TestClient(app_hook) as client:
        tok = account(client, "hookuser", email="hookuser@example.org")
        req = client.post("/api/auth/verify-email/request", headers=auth(tok))
        assert req.status_code == 202
        assert len(posted) == 1
        assert posted[0]["url"] == "https://mail.example.org/hooks/lifecycle"
        assert posted[0]["headers"]["Authorization"] == "Bearer hook-secret-123"
        assert posted[0]["json"]["purpose"] == "email_verify"
        assert posted[0]["json"]["email"] == "hookuser@example.org"
        assert posted[0]["json"]["baseUrl"] == "https://share.example.org"
        assert client_init_kwargs[-1]["follow_redirects"] is False
        assert client_init_kwargs[-1]["trust_env"] is False
        assert isinstance(client_init_kwargs[-1]["verify"], ssl.SSLContext)
        confirm = client.post(
            "/api/auth/verify-email/confirm",
            json={"token": posted[0]["json"]["token"]},
        )
        assert confirm.status_code == 200

        # Failing webhook returns 502 on verify-email, but password-reset still returns 202.
        post_error[0] = httpx.ConnectError("upstream down")
        assert client.post("/api/auth/verify-email/request", headers=auth(tok)).status_code == 502
        assert (
            client.post(
                "/api/auth/password-reset/request",
                json={"identifier": "hookuser@example.org"},
            ).status_code
            == 202
        )

    # 2) SMTP STARTTLS delivery auto-wired by create_app() with verified TLS context.
    monkeypatch.delenv("GEOLIBRE_EMAIL_WEBHOOK_URL", raising=False)
    monkeypatch.delenv("GEOLIBRE_EMAIL_WEBHOOK_TOKEN", raising=False)
    monkeypatch.setenv("GEOLIBRE_SMTP_HOST", "smtp.example.org")
    monkeypatch.setenv("GEOLIBRE_SMTP_PORT", "587")
    monkeypatch.setenv("GEOLIBRE_SMTP_STARTTLS", "1")
    monkeypatch.setenv("GEOLIBRE_SMTP_USE_SSL", "0")
    monkeypatch.setenv("GEOLIBRE_SMTP_USERNAME", "mailer")
    monkeypatch.setenv("GEOLIBRE_SMTP_PASSWORD", "smtp-pass")
    monkeypatch.setenv("GEOLIBRE_SMTP_FROM", "GeoLibre <noreply@example.org>")

    sent_messages: list = []
    smtp_instance = MagicMock()
    smtp_instance.__enter__.return_value = smtp_instance
    smtp_instance.send_message.side_effect = sent_messages.append
    smtp_ctor = MagicMock(return_value=smtp_instance)
    monkeypatch.setattr(account_lifecycle.smtplib, "SMTP", smtp_ctor)

    app_smtp = create_app(
        database_url=f"sqlite:///{tmp_path / 'smtp.db'}",
        public_url="https://share.example.org",
        clock=clock.now,
    )
    assert callable(app_smtp.state.lifecycle_delivery)
    with TestClient(app_smtp) as client:
        tok = account(client, "smtpuser", email="smtpuser@example.org")
        req = client.post("/api/auth/verify-email/request", headers=auth(tok))
        assert req.status_code == 202
        smtp_ctor.assert_called_once_with("smtp.example.org", 587, timeout=10)
        smtp_instance.starttls.assert_called_once()
        tls_ctx = smtp_instance.starttls.call_args.kwargs["context"]
        assert isinstance(tls_ctx, ssl.SSLContext)
        assert tls_ctx.verify_mode == ssl.CERT_REQUIRED
        assert tls_ctx.check_hostname is True
        smtp_instance.login.assert_called_once_with("mailer", "smtp-pass")
        assert len(sent_messages) == 1
        assert sent_messages[0]["To"] == "smtpuser@example.org"
        assert sent_messages[0]["From"] == "GeoLibre <noreply@example.org>"
        assert "Verify your GeoLibre email address" in sent_messages[0]["Subject"]

        # Failing SMTP relay during send_message returns 502 on verify-email/request.
        smtp_instance.send_message.side_effect = OSError("relay unreachable")
        assert client.post("/api/auth/verify-email/request", headers=auth(tok)).status_code == 502

        # Cleanup/QUIT error AFTER send_message accepted the mail still returns 202.
        smtp_instance.send_message.side_effect = sent_messages.append
        smtp_instance.__exit__.side_effect = account_lifecycle.smtplib.SMTPResponseException(
            451, b"quit failed"
        )
        assert client.post("/api/auth/verify-email/request", headers=auth(tok)).status_code == 202
        smtp_instance.__exit__.side_effect = None

    # 3) SMTP_SSL also passes a verified TLS context.
    monkeypatch.setenv("GEOLIBRE_SMTP_PORT", "465")
    monkeypatch.setenv("GEOLIBRE_SMTP_USE_SSL", "1")
    monkeypatch.setenv("GEOLIBRE_SMTP_STARTTLS", "0")
    smtp_ssl_instance = MagicMock()
    smtp_ssl_instance.__enter__.return_value = smtp_ssl_instance
    smtp_ssl_ctor = MagicMock(return_value=smtp_ssl_instance)
    monkeypatch.setattr(account_lifecycle.smtplib, "SMTP_SSL", smtp_ssl_ctor)
    ssl_delivery = account_lifecycle.build_env_lifecycle_delivery(
        base_url="https://share.example.org"
    )
    assert callable(ssl_delivery)
    ssl_delivery(
        {
            "purpose": "email_verify",
            "accountId": "acct-1",
            "username": "u",
            "email": "u@example.org",
            "token": "tok-1234567890123456",
            "expiresAt": "2026-01-01T00:00:00Z",
        }
    )
    smtp_ssl_ctor.assert_called_once()
    ssl_ctx = smtp_ssl_ctor.call_args.kwargs["context"]
    assert isinstance(ssl_ctx, ssl.SSLContext)
    assert ssl_ctx.verify_mode == ssl.CERT_REQUIRED
    assert ssl_ctx.check_hostname is True

    # 4) GEOLIBRE_SMTP_FROM rejects CR/LF header injection at startup.
    monkeypatch.setenv("GEOLIBRE_SMTP_FROM", "noreply@example.org\r\nBcc: attacker@example.org")
    with pytest.raises(ValueError, match="newline"):
        account_lifecycle.build_env_lifecycle_delivery(base_url="https://share.example.org")

    # 4b) SMTP credentials require TLS (either USE_SSL or STARTTLS).
    monkeypatch.setenv("GEOLIBRE_SMTP_FROM", "noreply@example.org")
    monkeypatch.setenv("GEOLIBRE_SMTP_USE_SSL", "0")
    monkeypatch.setenv("GEOLIBRE_SMTP_STARTTLS", "0")
    monkeypatch.setenv("GEOLIBRE_SMTP_USERNAME", "mailer")
    with pytest.raises(ValueError, match="requires TLS"):
        account_lifecycle.build_env_lifecycle_delivery(base_url="https://share.example.org")

    # 4c) Unencrypted SMTP without credentials logs a startup warning.
    monkeypatch.delenv("GEOLIBRE_SMTP_USERNAME", raising=False)
    monkeypatch.delenv("GEOLIBRE_SMTP_PASSWORD", raising=False)
    with caplog.at_level("WARNING", logger=account_lifecycle.logger.name):
        unencrypted = account_lifecycle.build_env_lifecycle_delivery(
            base_url="https://share.example.org"
        )
    assert callable(unencrypted)
    assert "without TLS" in caplog.text

    # 5) Without any configured delivery backend, verify-email returns 503 with no token created,
    #    while password-reset keeps returning 202.
    monkeypatch.delenv("GEOLIBRE_SMTP_HOST", raising=False)
    monkeypatch.delenv("GEOLIBRE_SMTP_FROM", raising=False)
    monkeypatch.delenv("GEOLIBRE_EMAIL_WEBHOOK_URL", raising=False)
    app_nodelivery = create_app(
        database_url=f"sqlite:///{tmp_path / 'nodelivery.db'}",
        public_url="https://share.example.org",
        clock=clock.now,
    )
    assert app_nodelivery.state.lifecycle_delivery is None
    with TestClient(app_nodelivery) as client:
        tok = account(client, "nodeliv", email="nodeliv@example.org")
        resp = client.post("/api/auth/verify-email/request", headers=auth(tok))
        assert resp.status_code == 503
        with app_nodelivery.state.session_factory() as session:
            assert session.scalar(select(AccountLifecycleToken)) is None
        reset = client.post(
            "/api/auth/password-reset/request",
            json={"identifier": "nodeliv@example.org"},
        )
        assert reset.status_code == 202


def test_organization_and_group_invitation_accept_are_atomic(tmp_path, clock) -> None:
    from geolibre_server_api.org_models import (
        GroupInvitation,
        GroupMember,
        OrganizationInvitation,
        OrganizationMember,
    )
    from sqlalchemy import event, update

    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'inv_atomic.db'}",
        clock=clock.now,
    )
    try:
        with TestClient(app) as client:
            owner = account(client, "owner")
            invitee = account(client, "invitee")
            invitee_id = client.get("/api/account", headers=auth(invitee)).json()["account"]["id"]

            org = client.post(
                "/api/organizations",
                headers=auth(owner),
                json={"slug": "atomic-org", "name": "Atomic Org"},
            ).json()["organization"]
            org_inv = client.post(
                f"/api/organizations/{org['id']}/invitations",
                headers=auth(owner),
                json={"username": "invitee", "role": "member"},
            )
            assert org_inv.status_code == 201
            org_inv_id = org_inv.json()["invitation"]["id"]
            org_inv_token = org_inv.json()["invitation"]["token"]

            # Simulate revocation landing right after accept reads the pending invitation.
            org_revoked = False

            def _revoke_org_mid_accept(_conn, _cursor, statement, _params, _context, _many):
                nonlocal org_revoked
                sql = statement.lower()
                if (
                    not org_revoked
                    and sql.lstrip().startswith("select")
                    and "from organization_invitations" in sql
                ):
                    org_revoked = True
                    with app.state.session_factory() as other:
                        other.execute(
                            update(OrganizationInvitation)
                            .where(OrganizationInvitation.id == org_inv_id)
                            .values(status="revoked", revoked_at="2026-01-01T00:00:00Z")
                        )
                        other.commit()

            event.listen(app.state.engine, "after_cursor_execute", _revoke_org_mid_accept)
            try:
                res = client.post(
                    f"/api/organizations/invitations/{org_inv_token}/accept",
                    headers=auth(invitee),
                )
            finally:
                event.remove(app.state.engine, "after_cursor_execute", _revoke_org_mid_accept)

            assert org_revoked is True
            assert res.status_code == 409
            with app.state.session_factory() as db:
                assert db.get(OrganizationMember, (org["id"], invitee_id)) is None
                assert db.get(OrganizationInvitation, org_inv_id).status == "revoked"

            # Now test the same race for group invitations (including a pending join request).
            group = client.post(
                "/api/groups",
                headers=auth(owner),
                json={"name": "Atomic Group", "joinPolicy": "request"},
            ).json()["group"]
            assert (
                client.post(f"/api/groups/{group['id']}/join", headers=auth(invitee)).status_code
                == 204
            )
            grp_inv = client.post(
                f"/api/groups/{group['id']}/invitations",
                headers=auth(owner),
                json={"username": "invitee", "role": "manager"},
            )
            assert grp_inv.status_code == 201
            grp_inv_id = grp_inv.json()["invitation"]["id"]
            grp_inv_token = grp_inv.json()["invitation"]["token"]

            grp_revoked = False

            def _revoke_grp_mid_accept(_conn, _cursor, statement, _params, _context, _many):
                nonlocal grp_revoked
                sql = statement.lower()
                if (
                    not grp_revoked
                    and sql.lstrip().startswith("select")
                    and "from group_invitations" in sql
                ):
                    grp_revoked = True
                    with app.state.session_factory() as other:
                        other.execute(
                            update(GroupInvitation)
                            .where(GroupInvitation.id == grp_inv_id)
                            .values(status="revoked", revoked_at="2026-01-01T00:00:00Z")
                        )
                        other.commit()

            event.listen(app.state.engine, "after_cursor_execute", _revoke_grp_mid_accept)
            try:
                grp_res = client.post(
                    f"/api/groups/invitations/{grp_inv_token}/accept",
                    headers=auth(invitee),
                )
            finally:
                event.remove(app.state.engine, "after_cursor_execute", _revoke_grp_mid_accept)

            assert grp_revoked is True
            assert grp_res.status_code == 409
            with app.state.session_factory() as db:
                member = db.get(GroupMember, (group["id"], invitee_id))
                assert member is not None
                assert member.status == "pending"
                assert member.role == "member"
                assert db.get(GroupInvitation, grp_inv_id).status == "revoked"
    finally:
        app.state.engine.dispose()


def test_mfa_totp_enroll_guards_concurrent_confirm_and_duplicate_insert(tmp_path, clock) -> None:
    import sqlite3

    from geolibre_server_api.account_lifecycle import AccountMfaTotp, totp_code
    from sqlalchemy import event, update

    app = create_app(
        database_url=f"sqlite:///{tmp_path / 'mfa_atomic.db'}",
        clock=clock.now,
    )
    try:
        with TestClient(app) as client:
            alice = account(client, "alice")
            alice_id = client.get("/api/account", headers=auth(alice)).json()["account"]["id"]
            bob = account(client, "bob")
            bob_id = client.get("/api/account", headers=auth(bob)).json()["account"]["id"]

            # 1) Normal re-enrollment while still pending rotates secret and stays encrypted.
            first = client.post("/api/account/mfa/totp/enroll", headers=auth(alice))
            assert first.status_code == 201
            second = client.post("/api/account/mfa/totp/enroll", headers=auth(alice))
            assert second.status_code == 201
            active_secret = second.json()["secret"]
            assert active_secret != first.json()["secret"]
            conn = sqlite3.connect(tmp_path / "mfa_atomic.db")
            raw_secret = conn.execute(
                "SELECT secret_b32 FROM account_mfa_totp WHERE account_id = ?", (alice_id,)
            ).fetchone()[0]
            conn.close()
            assert raw_secret.startswith("enc:v1:")

            # 2) Concurrent confirmation between read and update must fail enroll with 409
            #    and leave the confirmed MFA enabled and untouched.
            confirmed_mid_enroll = False

            def _confirm_mid_enroll(_conn, _cursor, statement, _params, _context, _many):
                nonlocal confirmed_mid_enroll
                sql = statement.lower()
                if (
                    not confirmed_mid_enroll
                    and sql.lstrip().startswith("select")
                    and "from account_mfa_totp" in sql
                ):
                    confirmed_mid_enroll = True
                    with app.state.session_factory() as other:
                        other.execute(
                            update(AccountMfaTotp)
                            .where(AccountMfaTotp.account_id == alice_id)
                            .values(enabled=True, confirmed_at=clock.now())
                        )
                        other.commit()

            event.listen(app.state.engine, "after_cursor_execute", _confirm_mid_enroll)
            try:
                raced = client.post("/api/account/mfa/totp/enroll", headers=auth(alice))
            finally:
                event.remove(app.state.engine, "after_cursor_execute", _confirm_mid_enroll)

            assert confirmed_mid_enroll is True
            assert raced.status_code == 409
            assert "changed during enrollment" in raced.json()["error"]
            with app.state.session_factory() as db:
                row = db.get(AccountMfaTotp, alice_id)
                assert row is not None
                assert row.enabled is True
                assert row.secret_b32 == active_secret

            # 3) Concurrent first insert hits IntegrityError -> clean 409 (not 500).
            inserted_mid_enroll = False

            def _insert_mid_enroll(_conn, _cursor, statement, _params, _context, _many):
                nonlocal inserted_mid_enroll
                sql = statement.lower()
                if (
                    not inserted_mid_enroll
                    and sql.lstrip().startswith("select")
                    and "from account_mfa_totp" in sql
                ):
                    inserted_mid_enroll = True
                    with app.state.session_factory() as other:
                        other.add(
                            AccountMfaTotp(
                                account_id=bob_id,
                                secret_b32="JBSWY3DPEHPK3PXP",
                                enabled=False,
                                backup_code_hashes_json="[]",
                                created_at=clock.now(),
                            )
                        )
                        other.commit()

            event.listen(app.state.engine, "after_cursor_execute", _insert_mid_enroll)
            try:
                dup = client.post("/api/account/mfa/totp/enroll", headers=auth(bob))
            finally:
                event.remove(app.state.engine, "after_cursor_execute", _insert_mid_enroll)

            assert inserted_mid_enroll is True
            assert dup.status_code == 409
            # Bob can confirm the winning row normally.
            confirm = client.post(
                "/api/account/mfa/totp/confirm",
                headers=auth(bob),
                json={"code": totp_code("JBSWY3DPEHPK3PXP", clock.now())},
            )
            assert confirm.status_code == 200
    finally:
        app.state.engine.dispose()
