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
