"""Organization security policy: sessions, lockout, rotation, admin re-auth, IP allowlist."""

from __future__ import annotations

import json

from conftest import OAUTH_CLIENTS, PUBLIC_URL, _make_app
from fastapi.testclient import TestClient
from helpers import (
    add_member,
    admin_token,
    approve,
    auth,
    create_org,
    ensure_account,
    refresh,
    set_policy,
    sign_in,
    start_authorize,
)
from sqlalchemy import inspect, text


def _org_with_policy(client, **fields) -> tuple[str, str]:
    """Create an org administered by ada with *fields* set; bob is a member."""
    token = admin_token(client)
    org_id = create_org(client, token)
    response = set_policy(client, token, org_id, **fields)
    assert response.status_code == 200, response.text
    add_member(client, token, org_id, "bob")
    return token, org_id


def _login(client, password, username="bob"):
    return client.post("/api/auth/token", json={"username": username, "password": password})


def _change_password(client, current, new, username="bob"):
    return client.post(
        "/api/account/password",
        json={"username": username, "currentPassword": current, "newPassword": new},
    )


def test_idle_timeout_revokes_unused_session(oauth_client, clock):
    _org_with_policy(oauth_client, idleTimeoutSeconds=300)
    token = sign_in(oauth_client, username="bob")["access_token"]
    clock.advance(301)
    assert oauth_client.get("/api/users/me", headers=auth(token)).status_code == 401


def test_idle_timeout_is_extended_by_use(oauth_client, clock):
    _org_with_policy(oauth_client, idleTimeoutSeconds=300)
    token = sign_in(oauth_client, username="bob")["access_token"]
    clock.advance(200)
    assert oauth_client.get("/api/users/me", headers=auth(token)).status_code == 200
    clock.advance(200)
    assert oauth_client.get("/api/users/me", headers=auth(token)).status_code == 200


def test_absolute_session_lifetime_stops_refresh(oauth_client, clock):
    _org_with_policy(oauth_client, absoluteSessionSeconds=900)
    tokens = sign_in(oauth_client, username="bob")
    clock.advance(901)
    response = refresh(oauth_client, tokens["refresh_token"])
    assert response.status_code == 400
    assert response.json()["error"] == "invalid_grant"


def test_lockout_after_threshold_then_expires(oauth_client, clock):
    _org_with_policy(oauth_client, lockoutThreshold=3, lockoutSeconds=60)
    for _ in range(3):
        response = _login(oauth_client, "wrong password")
        assert response.status_code == 401
        assert response.json() == {"error": "invalid username or password"}
    locked = _login(oauth_client, "correct horse")
    assert locked.status_code == 401
    assert locked.json() == {"error": "account temporarily locked"}
    clock.advance(61)
    assert _login(oauth_client, "correct horse").status_code == 200


def test_password_rotation_and_change(oauth_client, clock):
    _org_with_policy(oauth_client, passwordMaxAgeDays=1)
    assert _login(oauth_client, "correct horse").status_code == 200
    clock.advance(86401)
    expired = _login(oauth_client, "correct horse")
    assert expired.status_code == 403
    assert expired.json() == {"error": "password expired"}

    _, _, interaction, csrf = start_authorize(oauth_client)
    page = approve(oauth_client, interaction, csrf, username="bob")
    assert page.status_code == 200
    assert "Your password has expired" in page.text

    assert _change_password(oauth_client, "correct horse", "a new Passw0rd!").status_code == 204
    assert _login(oauth_client, "a new Passw0rd!").status_code == 200


def test_password_change_enforces_min_classes(oauth_client):
    _org_with_policy(oauth_client, passwordMinClasses=3)
    response = _change_password(oauth_client, "correct horse", "alllowercase1")
    assert response.status_code == 422
    assert "at least 3 of" in response.json()["error"]


def test_admin_reauthentication_required_for_mutations(oauth_client, clock):
    token = admin_token(oauth_client)
    org_id = create_org(oauth_client, token)
    assert set_policy(oauth_client, token, org_id, adminReauthSeconds=60).status_code == 200
    clock.advance(61)
    stale = oauth_client.patch(
        f"/api/organizations/{org_id}", json={"name": "X"}, headers=auth(token)
    )
    assert stale.status_code == 401
    assert stale.json() == {"error": "reauthentication_required"}
    assert "insufficient_user_authentication" in stale.headers["www-authenticate"]
    listed = oauth_client.get(f"/api/organizations/{org_id}/invitations", headers=auth(token))
    assert listed.status_code == 200
    fresh = admin_token(oauth_client)
    patched = oauth_client.patch(
        f"/api/organizations/{org_id}", json={"name": "X"}, headers=auth(fresh)
    )
    assert patched.status_code == 200


def test_admin_ip_allowlist(oauth_client):
    app = oauth_client.app
    with (
        TestClient(app, base_url=PUBLIC_URL, client=("203.0.113.9", 5000)) as c1,
        TestClient(app, base_url=PUBLIC_URL, client=("198.51.100.7", 5000)) as c2,
    ):
        token = admin_token(c1)
        org_id = create_org(c1, token)
        excluded = set_policy(c1, token, org_id, adminIpAllowlist=["198.51.100.0/24"])
        assert excluded.status_code == 422
        assert excluded.json() == {"error": "adminIpAllowlist must include your current address"}
        assert set_policy(c1, token, org_id, adminIpAllowlist=["203.0.113.0/24"]).status_code == 200
        add_member(c1, token, org_id, "bob", role="administrator")

        other = admin_token(c2, username="bob")
        denied = c2.get(f"/api/organizations/{org_id}/invitations", headers=auth(other))
        assert denied.status_code == 403
        assert denied.json() == {"error": "administrative access is not allowed from this network"}


def test_admin_ip_allowlist_through_trusted_proxy(tmp_path, monkeypatch, clock):
    monkeypatch.setenv("GEOLIBRE_OAUTH_CLIENTS", json.dumps(OAUTH_CLIENTS))
    monkeypatch.setenv("GEOLIBRE_TRUSTED_PROXIES", "10.0.0.0/8")
    proxied_dir = tmp_path / "proxied"
    proxied_dir.mkdir()
    app = _make_app(proxied_dir, PUBLIC_URL, clock=clock.now)
    forwarded = {"X-Forwarded-For": "203.0.113.50"}
    with (
        TestClient(app, base_url=PUBLIC_URL, client=("10.0.0.5", 5000), headers=forwarded) as ok,
        TestClient(app, base_url=PUBLIC_URL, client=("192.0.2.1", 5000), headers=forwarded) as bad,
    ):
        token = admin_token(ok)
        org_id = create_org(ok, token)
        assert set_policy(ok, token, org_id, adminIpAllowlist=["203.0.113.0/24"]).status_code == 200
        allowed = ok.get(f"/api/organizations/{org_id}/invitations", headers=auth(token))
        assert allowed.status_code == 200

        spoofed = admin_token(bad)
        denied = bad.get(f"/api/organizations/{org_id}/invitations", headers=auth(spoofed))
        assert denied.status_code == 403
        assert denied.json() == {"error": "administrative access is not allowed from this network"}


def test_strictest_policy_wins_across_organizations(oauth_client):
    token = admin_token(oauth_client)
    first = create_org(oauth_client, token, slug="first", name="First")
    second = create_org(oauth_client, token, slug="second", name="Second")
    assert set_policy(oauth_client, token, first, passwordMinLength=10).status_code == 200
    assert set_policy(oauth_client, token, second, passwordMinLength=14).status_code == 200
    add_member(oauth_client, token, first, "bob")
    add_member(oauth_client, token, second, "bob")
    response = _change_password(oauth_client, "correct horse", "Twelve chars")
    assert response.status_code == 422
    assert "at least 14 characters" in response.json()["error"]


def test_sqlite_schema_upgrade_adds_legacy_columns(oauth_client, tmp_path, clock):
    ensure_account(oauth_client)
    engine = oauth_client.app.state.engine
    with engine.begin() as connection:
        connection.execute(text("DROP INDEX ix_federated_identities_claimed_username"))
        connection.execute(text("DROP INDEX ix_federated_identities_claimed_email"))
        for table, column in (
            ("oauth_authorization_codes", "authenticated_at"),
            ("oauth_sessions", "authenticated_at"),
            ("federated_identities", "claimed_username"),
            ("federated_identities", "claimed_email"),
        ):
            connection.execute(text(f"ALTER TABLE {table} DROP COLUMN {column}"))

    upgraded = _make_app(tmp_path, PUBLIC_URL, clock=clock.now)
    try:
        for table, expected in (
            ("oauth_authorization_codes", "authenticated_at"),
            ("oauth_sessions", "authenticated_at"),
            ("federated_identities", "claimed_username"),
            ("federated_identities", "claimed_email"),
        ):
            columns = {c["name"] for c in inspect(upgraded.state.engine).get_columns(table)}
            assert expected in columns
        with TestClient(upgraded, base_url=PUBLIC_URL) as client:
            assert sign_in(client)["access_token"]
    finally:
        upgraded.state.engine.dispose()


def test_password_change_revokes_active_oauth_sessions(oauth_client):
    from helpers import approve, exchange_code, redirect_params, start_authorize

    def _approve_code(password: str = "correct horse") -> tuple[str, str]:
        resp, verifier, interaction, csrf = start_authorize(oauth_client)
        assert resp.status_code == 200
        approved = approve(oauth_client, interaction, csrf, username="bob", password=password)
        assert approved.status_code == 303
        return redirect_params(approved)["code"], verifier

    _org_with_policy(oauth_client, passwordMinLength=10)
    tokens = sign_in(oauth_client, username="bob")
    assert (
        oauth_client.get("/api/users/me", headers=auth(tokens["access_token"])).status_code == 200
    )
    # An authorization code approved BEFORE the password change must be invalidated.
    stale_code, stale_verifier = _approve_code()
    assert (
        _change_password(oauth_client, "correct horse", "new-strong-passphrase").status_code == 204
    )
    assert (
        oauth_client.get("/api/users/me", headers=auth(tokens["access_token"])).status_code == 401
    )
    assert refresh(oauth_client, tokens["refresh_token"]).status_code == 400
    stale_exchange = exchange_code(oauth_client, stale_code, verifier=stale_verifier)
    assert stale_exchange.status_code == 400
    assert stale_exchange.json()["error"] == "invalid_grant"
    # A code approved AFTER the password change still exchanges normally.
    fresh_code, fresh_verifier = _approve_code(password="new-strong-passphrase")
    assert exchange_code(oauth_client, fresh_code, verifier=fresh_verifier).status_code == 200


def test_sso_sentinel_account_does_not_accumulate_lockout(oauth_client):
    from geolibre_server_api.auth_models import Account

    _org_with_policy(oauth_client, lockoutThreshold=3, lockoutSeconds=60)
    with oauth_client.app.state.session_factory() as session:
        bob = session.query(Account).filter_by(username="bob").one()
        bob.password_hash = "!sso"
        session.commit()
    for _ in range(5):
        response = _login(oauth_client, "wrong password")
        assert response.status_code == 401
        assert response.json() == {"error": "invalid username or password"}


def _full_admin_token(client, username: str = "alice") -> str:
    return sign_in(client, username=username, scope="read:projects write:projects share:public")[
        "access_token"
    ]


def _create_org_project(
    client, token: str, org_id: str, *, title: str, visibility: str = "private", **extra
) -> dict:
    payload = {
        "filename": f"{title.lower().replace(' ', '-')}.geolibre.json",
        "content": json.dumps({"version": "1.0", "title": title, "layers": []}),
        "visibility": visibility,
        "organizationId": org_id,
        **extra,
    }
    response = client.post("/api/projects", headers=auth(token), json=payload)
    assert response.status_code == 201, response.text
    return response.json()["project"]


def test_admin_ip_allowlist_covers_org_project_publication_transfer_and_management(oauth_client):
    app = oauth_client.app
    with (
        TestClient(app, base_url=PUBLIC_URL, client=("203.0.113.9", 5000)) as allowed_client,
        TestClient(app, base_url=PUBLIC_URL, client=("198.51.100.7", 5000)) as excluded_client,
    ):
        alice_token = _full_admin_token(allowed_client, username="alice")
        org_id = create_org(allowed_client, alice_token, slug="acme", name="Acme")
        assert (
            set_policy(
                allowed_client, alice_token, org_id, adminIpAllowlist=["203.0.113.0/24"]
            ).status_code
            == 200
        )
        add_member(allowed_client, alice_token, org_id, "bob", role="member")
        ensure_account(allowed_client, username="carol")
        bob_token = sign_in(
            excluded_client, username="bob", scope="read:projects write:projects share:public"
        )["access_token"]

        bob_proj1 = _create_org_project(excluded_client, bob_token, org_id, title="Bob Secret One")
        bob_proj2 = _create_org_project(excluded_client, bob_token, org_id, title="Bob Secret Two")
        alice_proj = _create_org_project(
            allowed_client, alice_token, org_id, title="Alice Own Project"
        )

        # From an excluded IP, Alice's admin credential cannot publish, transfer,
        # edit, delete, fork, or inspect another member's private org project.
        excluded_err = {"error": "administrative access is not allowed from this network"}

        pub = excluded_client.patch(
            f"/api/projects/{bob_proj1['id']}",
            headers=auth(alice_token),
            json={"visibility": "public"},
        )
        assert pub.status_code == 403
        assert pub.json() == excluded_err
        assert excluded_client.get(f"/api/projects/{bob_proj1['id']}").status_code == 404

        xfer = excluded_client.post(
            f"/api/projects/{bob_proj2['id']}/transfers",
            headers=auth(alice_token),
            json={"username": "carol"},
        )
        assert xfer.status_code == 403
        assert xfer.json() == excluded_err

        for method, path, kwargs in (
            ("GET", f"/api/projects/{bob_proj1['id']}", {}),
            ("GET", f"/api/projects/{bob_proj1['id']}/versions", {}),
            ("GET", f"/api/projects/{bob_proj1['id']}/versions/1", {}),
            ("GET", f"/api/projects/{bob_proj1['id']}/activity", {}),
            ("DELETE", f"/api/projects/{bob_proj1['id']}/activity", {}),
            (
                "PUT",
                f"/api/projects/{bob_proj1['id']}/content",
                {
                    "json": {
                        "content": json.dumps({"version": "1.0", "title": "Hacked", "layers": []})
                    }
                },
            ),
            (
                "PUT",
                f"/api/projects/{bob_proj1['id']}/thumbnail",
                {"content": b"\x89PNG\r\n\x1a\n", "headers": {"Content-Type": "image/png"}},
            ),
            ("DELETE", f"/api/projects/{bob_proj1['id']}/thumbnail", {}),
            ("DELETE", f"/api/projects/{bob_proj1['id']}", {}),
            ("POST", f"/api/projects/{bob_proj1['id']}/forks", {}),
            ("GET", f"/org/acme/{bob_proj1['slug']}.geolibre.json", {}),
        ):
            headers = auth(alice_token) | kwargs.pop("headers", {})
            resp = excluded_client.request(method, path, headers=headers, **kwargs)
            assert resp.status_code == 403, (method, path, resp.status_code, resp.text)
            assert resp.json() == excluded_err

        # Listings from an excluded IP must not disclose Bob's private org projects,
        # while still showing Alice's own created project.
        org_list = excluded_client.get(
            f"/api/organizations/{org_id}/projects", headers=auth(alice_token)
        )
        assert org_list.status_code == 200
        org_ids = {p["id"] for p in org_list.json()["projects"]}
        assert alice_proj["id"] in org_ids
        assert bob_proj1["id"] not in org_ids
        assert bob_proj2["id"] not in org_ids

        shared_list = excluded_client.get(
            "/api/projects?shared_with_me=true", headers=auth(alice_token)
        )
        assert shared_list.status_code == 200
        shared_ids = {p["id"] for p in shared_list.json()["projects"]}
        assert alice_proj["id"] in shared_ids
        assert bob_proj1["id"] not in shared_ids

        # Ordinary creator editing is preserved from outside the admin IP allowlist.
        own_patch = excluded_client.patch(
            f"/api/projects/{alice_proj['id']}",
            headers=auth(alice_token),
            json={"title": "Alice Own Updated"},
        )
        assert own_patch.status_code == 200
        own_save = excluded_client.put(
            f"/api/projects/{alice_proj['id']}/content",
            headers=auth(alice_token),
            json={"content": json.dumps({"version": "1.0", "title": "Alice v2", "layers": []})},
        )
        assert own_save.status_code == 201
        bob_patch = excluded_client.patch(
            f"/api/projects/{bob_proj1['id']}",
            headers=auth(bob_token),
            json={"title": "Bob Updated"},
        )
        assert bob_patch.status_code == 200

        # From an allowed IP, Alice can publish, revoke shares, and transfer Bob's projects.
        pub_ok = allowed_client.patch(
            f"/api/projects/{bob_proj1['id']}",
            headers=auth(alice_token),
            json={"visibility": "public"},
        )
        assert pub_ok.status_code == 200

        # From an excluded IP, Alice still cannot revoke Bob's public share.
        revoke_denied = excluded_client.delete(
            f"/api/shares/{bob_proj1['id']}", headers=auth(alice_token)
        )
        assert revoke_denied.status_code == 403
        assert revoke_denied.json() == excluded_err

        # From an allowed IP, revoking and transferring succeed.
        assert (
            allowed_client.delete(
                f"/api/shares/{bob_proj1['id']}", headers=auth(alice_token)
            ).status_code
            == 204
        )
        assert (
            allowed_client.post(
                f"/api/projects/{bob_proj2['id']}/transfers",
                headers=auth(alice_token),
                json={"username": "carol"},
            ).status_code
            == 201
        )


def test_admin_ip_allowlist_covers_admin_overrides_groups_link_gate_and_transfer_cancel(
    oauth_client,
):
    app = oauth_client.app
    with (
        TestClient(app, base_url=PUBLIC_URL, client=("203.0.113.9", 5000)) as allowed_client,
        TestClient(app, base_url=PUBLIC_URL, client=("198.51.100.7", 5000)) as excluded_client,
    ):
        alice_token = _full_admin_token(allowed_client, username="alice")
        org_id = create_org(allowed_client, alice_token, slug="strict-org", name="Strict Org")
        assert (
            allowed_client.patch(
                f"/api/organizations/{org_id}",
                headers=auth(alice_token),
                json={"publicSharingPolicy": "no"},
            ).status_code
            == 200
        )
        assert (
            set_policy(
                allowed_client, alice_token, org_id, adminIpAllowlist=["203.0.113.0/24"]
            ).status_code
            == 200
        )
        add_member(allowed_client, alice_token, org_id, "bob", role="member")
        add_member(allowed_client, alice_token, org_id, "dave", role="administrator")
        ensure_account(allowed_client, username="carol")
        bob_token = sign_in(
            excluded_client, username="bob", scope="read:projects write:projects share:public"
        )["access_token"]
        dave_token = admin_token(allowed_client, username="dave")
        excluded_err = {"error": "administrative access is not allowed from this network"}

        # Admin overriding publicSharingPolicy="no" on own org project requires admin IP allowlist.
        alice_proj = _create_org_project(
            allowed_client, alice_token, org_id, title="Alice Strict Project"
        )
        pub_override = excluded_client.patch(
            f"/api/projects/{alice_proj['id']}",
            headers=auth(alice_token),
            json={"visibility": "public"},
        )
        assert pub_override.status_code == 403
        assert pub_override.json() == excluded_err
        # Creating a public org project directly while overriding policy="no" is also blocked.
        create_override = excluded_client.post(
            "/api/projects",
            headers=auth(alice_token),
            json={
                "filename": "direct.geolibre.json",
                "content": json.dumps({"version": "1.0", "title": "Direct", "layers": []}),
                "visibility": "public",
                "organizationId": org_id,
            },
        )
        assert create_override.status_code == 403
        assert create_override.json() == excluded_err
        # Non-override org visibility still works from excluded IP.
        assert (
            excluded_client.patch(
                f"/api/projects/{alice_proj['id']}",
                headers=auth(alice_token),
                json={"visibility": "organization"},
            ).status_code
            == 200
        )
        # Under publicSharingPolicy="publishers", admin publication also enforces
        # the admin IP allowlist while ordinary publishers remain unaffected.
        assert (
            allowed_client.patch(
                f"/api/organizations/{org_id}",
                headers=auth(alice_token),
                json={"publicSharingPolicy": "publishers"},
            ).status_code
            == 200
        )
        add_member(allowed_client, alice_token, org_id, "erin", role="publisher")
        erin_token = sign_in(
            excluded_client, username="erin", scope="read:projects write:projects share:public"
        )["access_token"]
        pub_publishers_denied = excluded_client.patch(
            f"/api/projects/{alice_proj['id']}",
            headers=auth(alice_token),
            json={"visibility": "public"},
        )
        assert pub_publishers_denied.status_code == 403
        assert pub_publishers_denied.json() == excluded_err
        erin_pub = _create_org_project(
            excluded_client, erin_token, org_id, title="Erin Publisher Map", visibility="public"
        )
        assert erin_pub["visibility"] == "public"
        assert (
            allowed_client.patch(
                f"/api/organizations/{org_id}",
                headers=auth(alice_token),
                json={"publicSharingPolicy": "no"},
            ).status_code
            == 200
        )
        # Once published from an allowed IP, creator metadata-only edits on that
        # already-public project still work from outside the allowlist.
        assert (
            allowed_client.patch(
                f"/api/projects/{alice_proj['id']}",
                headers=auth(alice_token),
                json={"visibility": "public"},
            ).status_code
            == 200
        )
        assert (
            excluded_client.patch(
                f"/api/projects/{alice_proj['id']}",
                headers=auth(alice_token),
                json={"title": "Alice Already Public Edit"},
            ).status_code
            == 200
        )
        assert (
            excluded_client.patch(
                f"/api/projects/{alice_proj['id']}",
                headers=auth(alice_token),
                json={"visibility": "organization"},
            ).status_code
            == 200
        )

        # Sharing an org project with an external personal group requires admin IP allowlist.
        ext_group = excluded_client.post(
            "/api/groups",
            headers=auth(alice_token),
            json={"name": "External Group", "joinPolicy": "invite"},
        )
        assert ext_group.status_code == 201
        ext_group_id = ext_group.json()["group"]["id"]
        ext_share = excluded_client.patch(
            f"/api/projects/{alice_proj['id']}",
            headers=auth(alice_token),
            json={"groupIds": [ext_group_id]},
        )
        assert ext_share.status_code == 403
        assert ext_share.json() == excluded_err
        assert (
            allowed_client.patch(
                f"/api/projects/{alice_proj['id']}",
                headers=auth(alice_token),
                json={"groupIds": [ext_group_id]},
            ).status_code
            == 200
        )

        # Non-member admin reading an invite-only org group requires admin IP allowlist.
        org_group = excluded_client.post(
            "/api/groups",
            headers=auth(bob_token),
            json={"name": "Private Org Group", "joinPolicy": "invite", "organizationId": org_id},
        )
        assert org_group.status_code == 201
        org_group_id = org_group.json()["group"]["id"]
        group_denied = excluded_client.get(f"/api/groups/{org_group_id}", headers=auth(alice_token))
        assert group_denied.status_code == 403
        assert group_denied.json() == excluded_err
        assert (
            allowed_client.get(f"/api/groups/{org_group_id}", headers=auth(alice_token)).status_code
            == 200
        )

        # Password-protected unlisted project: admin outside allowlist does not bypass link_gate.
        protected_proj = _create_org_project(
            excluded_client,
            bob_token,
            org_id,
            title="Bob Protected Share",
            visibility="unlisted",
            password="secret-link-password",
        )
        assert (
            excluded_client.get(
                f"/api/projects/{protected_proj['id']}", headers=auth(alice_token)
            ).status_code
            == 401
        )
        assert (
            allowed_client.get(
                f"/api/projects/{protected_proj['id']}", headers=auth(alice_token)
            ).status_code
            == 200
        )

        # Another admin cancelling someone else's pending org transfer requires admin IP allowlist.
        xfer = allowed_client.post(
            f"/api/projects/{alice_proj['id']}/transfers",
            headers=auth(alice_token),
            json={"username": "carol"},
        )
        assert xfer.status_code == 201
        transfer_id = xfer.json()["transfer"]["id"]
        cancel_denied = excluded_client.delete(
            f"/api/transfers/{transfer_id}", headers=auth(dave_token)
        )
        assert cancel_denied.status_code == 403
        assert cancel_denied.json() == excluded_err
        assert (
            allowed_client.delete(
                f"/api/transfers/{transfer_id}", headers=auth(dave_token)
            ).status_code
            == 204
        )


def test_admin_reauth_covers_admin_org_project_mutations_not_reads_or_creator_edits(
    oauth_client, clock
):
    alice_token = _full_admin_token(oauth_client, username="alice")
    org_id = create_org(oauth_client, alice_token, slug="reauth-org", name="Reauth Org")
    assert (
        oauth_client.patch(
            f"/api/organizations/{org_id}",
            headers=auth(alice_token),
            json={"publicSharingPolicy": "no"},
        ).status_code
        == 200
    )
    assert set_policy(oauth_client, alice_token, org_id, adminReauthSeconds=60).status_code == 200
    add_member(oauth_client, alice_token, org_id, "bob", role="member")
    ensure_account(oauth_client, username="carol")
    bob_token = sign_in(
        oauth_client, username="bob", scope="read:projects write:projects share:public"
    )["access_token"]

    bob_proj = _create_org_project(oauth_client, bob_token, org_id, title="Bob Reauth Project")
    alice_proj = _create_org_project(
        oauth_client, alice_token, org_id, title="Alice Reauth Project", visibility="public"
    )

    clock.advance(61)

    # Reads and ordinary creator edits (including title edits on an already-public
    # project under publicSharingPolicy="no") continue to work with a stale admin token.
    assert (
        oauth_client.get(f"/api/projects/{bob_proj['id']}", headers=auth(alice_token)).status_code
        == 200
    )
    assert (
        oauth_client.get(
            f"/api/projects/{bob_proj['id']}/activity", headers=auth(alice_token)
        ).status_code
        == 200
    )
    assert (
        oauth_client.patch(
            f"/api/projects/{alice_proj['id']}",
            headers=auth(alice_token),
            json={"title": "Alice Stale Edit"},
        ).status_code
        == 200
    )
    assert (
        oauth_client.put(
            f"/api/projects/{alice_proj['id']}/content",
            headers=auth(alice_token),
            json={"content": json.dumps({"version": "1.0", "title": "Alice v2", "layers": []})},
        ).status_code
        == 201
    )

    # Admin-privileged mutations on Bob's project require fresh authentication.
    for method, path, kwargs in (
        ("PATCH", f"/api/projects/{bob_proj['id']}", {"json": {"visibility": "public"}}),
        (
            "PUT",
            f"/api/projects/{bob_proj['id']}/content",
            {"json": {"content": json.dumps({"version": "1.0", "title": "Stale", "layers": []})}},
        ),
        ("DELETE", f"/api/projects/{bob_proj['id']}", {}),
        ("POST", f"/api/projects/{bob_proj['id']}/transfers", {"json": {"username": "carol"}}),
    ):
        resp = oauth_client.request(method, path, headers=auth(alice_token), **kwargs)
        assert resp.status_code == 401, (method, path, resp.status_code, resp.text)
        assert resp.json() == {"error": "reauthentication_required"}
        assert "insufficient_user_authentication" in resp.headers["www-authenticate"]

    # Fresh admin sign-in succeeds.
    fresh = _full_admin_token(oauth_client, username="alice")
    assert (
        oauth_client.patch(
            f"/api/projects/{bob_proj['id']}",
            headers=auth(fresh),
            json={"visibility": "public"},
        ).status_code
        == 200
    )

    # Under publicSharingPolicy="publishers", admin publication also requires fresh auth.
    assert (
        oauth_client.patch(
            f"/api/organizations/{org_id}",
            headers=auth(fresh),
            json={"publicSharingPolicy": "publishers"},
        ).status_code
        == 200
    )
    alice_private = _create_org_project(
        oauth_client, fresh, org_id, title="Alice Publishers Policy Project", visibility="private"
    )
    clock.advance(61)
    stale_pub = oauth_client.patch(
        f"/api/projects/{alice_private['id']}",
        headers=auth(fresh),
        json={"visibility": "public"},
    )
    assert stale_pub.status_code == 401
    assert stale_pub.json() == {"error": "reauthentication_required"}


def test_admin_ip_allowlist_applies_per_organization_in_listings(oauth_client):
    app = oauth_client.app
    with (
        TestClient(app, base_url=PUBLIC_URL, client=("203.0.113.9", 5000)) as allowed_client,
        TestClient(app, base_url=PUBLIC_URL, client=("198.51.100.7", 5000)) as excluded_client,
    ):
        alice_token = _full_admin_token(allowed_client, username="alice")
        ensure_account(allowed_client, username="bob")
        bob_token = sign_in(
            allowed_client, username="bob", scope="read:projects write:projects share:public"
        )["access_token"]
        org_ids = {}
        project_ids = {}
        for slug in ("open", "limited"):
            org_id = create_org(allowed_client, alice_token, slug=slug, name=slug.title())
            org_ids[slug] = org_id
            add_member(allowed_client, alice_token, org_id, "bob", role="publisher")
            project = _create_org_project(
                allowed_client, bob_token, org_id, title=f"Bob {slug}", visibility="public"
            )
            project_ids[slug] = project["id"]
        policy = set_policy(
            allowed_client, alice_token, org_ids["limited"], adminIpAllowlist=["203.0.113.0/24"]
        )
        assert policy.status_code == 200

        def can_edit(client) -> dict[str, bool]:
            listed = client.get("/api/projects", headers=auth(alice_token)).json()["projects"]
            by_id = {project["id"]: project["canEdit"] for project in listed}
            return {slug: by_id[project_id] for slug, project_id in project_ids.items()}

        assert can_edit(allowed_client) == {"open": True, "limited": True}
        assert can_edit(excluded_client) == {"open": True, "limited": False}
