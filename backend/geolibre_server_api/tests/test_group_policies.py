"""Group-specific deployment policies: validation, admin CRUD, priority, OIDC, and migrations."""

from __future__ import annotations

import io
import json
import re
from contextlib import redirect_stdout
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from geolibre_server_api.group_policies import (
    MAX_POLICY_JSON_BYTES,
    GroupPolicyValidationError,
    validate_group_deployment_policy,
)
from geolibre_server_api.group_policy_models import GroupDeploymentPolicy
from geolibre_server_api.main import create_app
from helpers import (
    account,
    add_member,
    admin_token,
    auth,
    configure_idp,
    create_org,
    exchange_code,
    pat,
    redirect_params,
    sso_sign_in,
)
from sqlalchemy import create_engine, inspect, update
from sqlalchemy.orm import Session

VIEWER_POLICY = {
    "version": 1,
    "capabilities": ["data:add"],
    "interface": {
        "enabled": True,
        "level": "beginner",
        "lock": True,
        "hiddenDataSources": ["postgres", "arcgis"],
        "hiddenMenus": ["processing"],
        "hiddenMenuItems": ["project.print"],
    },
    "plugins": {
        "allowed": ["acme-viewer"],
        "blocked": ["bad-plugin"],
        "sideload": False,
        "defaultActive": ["acme-viewer"],
    },
    "services": {
        "builtins": False,
        "catalog": [
            {
                "id": "city-wms",
                "name": "City WMS",
                "kind": "wms",
                "category": "Municipal",
                "fields": {"endpoint": "https://maps.example.com/wms", "transparent": True},
            }
        ],
    },
    "basemaps": {"regional": False},
    "branding": {"appName": "Acme Viewer", "welcome": False},
}

ANALYST_POLICY = {
    "version": 1,
    "capabilities": [
        "project:edit",
        "data:add",
        "processing:run",
        "export:data",
        "plugins:install",
        "settings:manage",
    ],
    "interface": {
        "enabled": True,
        "level": "advanced",
        "lock": False,
    },
    "plugins": {
        "registryUrl": "https://plugins.example.com/registry.json",
        "allowed": ["acme-viewer", "acme-analyst"],
        "sideload": True,
        "openPanel": "acme-analyst-panel",
    },
    "services": {
        "builtins": True,
        "catalog": [
            {
                "id": "analyst-wfs",
                "name": "Analyst WFS",
                "kind": "wfs",
                "fields": {"endpoint": "https://maps.example.com/wfs", "maxFeatures": 500},
            }
        ],
    },
    "sharing": {
        "collabUrl": "wss://relay.example.com",
        "embedOrigins": ["https://portal.example.com"],
    },
    "geolens": {"url": "same-origin"},
    "osm": {"overpassUrl": "https://overpass.example.com/api/interpreter"},
    "ai": {"enabled": True, "model": "gpt-5-mini"},
}


def _create_group(client, token: str, org_id: str | None, name: str, **extra) -> str:
    body = {"name": name, **extra}
    if org_id is not None:
        body["organizationId"] = org_id
    resp = client.post("/api/groups", headers=auth(token), json=body)
    assert resp.status_code == 201, resp.text
    return resp.json()["group"]["id"]


def _add_group_member(client, token: str, group_id: str, username: str, role: str = "member"):
    resp = client.put(
        f"/api/groups/{group_id}/members",
        headers=auth(token),
        json={"username": username, "role": role},
    )
    assert resp.status_code == 200, resp.text


# ---------------------------------------------------------------------------
# Strict deployment.json v1 policy validation
# ---------------------------------------------------------------------------


def test_validate_policy_accepts_complete_document_and_strips_schema():
    doc = {
        "$schema": "https://raw.githubusercontent.com/opengeos/GeoLibre/main/schema/deployment.schema.json",
        **ANALYST_POLICY,
        "plugins": {
            **ANALYST_POLICY["plugins"],
            "openPanel": "  acme-analyst-panel  ",
        },
        "osm": {"overpassUrl": "http://127.0.0.1:8080/api/interpreter"},
    }
    normalized = validate_group_deployment_policy(doc)
    assert "$schema" not in normalized
    assert normalized["version"] == 1
    assert normalized["plugins"]["openPanel"] == "acme-analyst-panel"
    assert normalized["osm"]["overpassUrl"] == "http://127.0.0.1:8080/api/interpreter"
    # Loopback registryUrl, sharing.shareUrl="off", fractional and safe integral floats are valid.
    extra = validate_group_deployment_policy(
        {
            "version": 1,
            "plugins": {"registryUrl": "http://127.0.0.1:8080/registry.json"},
            "sharing": {"shareUrl": "off"},
            "layerLibrary": {"url": "/layers/library.json"},
            "services": {
                "catalog": [
                    {
                        "id": "num-svc",
                        "name": "Numeric",
                        "kind": "wms",
                        "fields": {"opacity": 0.75, "maxZoom": 18.0},
                    }
                ]
            },
        }
    )
    assert extra["sharing"]["shareUrl"] == "off"
    assert extra["layerLibrary"]["url"] == "/layers/library.json"
    assert extra["plugins"]["registryUrl"] == "http://127.0.0.1:8080/registry.json"


@pytest.mark.parametrize(
    ("invalid_doc", "expected_fragment"),
    [
        ("not-an-object", "JSON object"),
        ({}, "version"),
        ({"version": 2}, "version"),
        ({"version": True}, "version"),
        ({"version": 1.0}, "version"),
        ({"version": 1, "$schema": 123}, "$schema"),
        ({"version": 1, "unknown": {}}, "unknown"),
        ({"version": 1, "capabilities": "data:add"}, "capabilities"),
        ({"version": 1, "capabilities": ["not:a:cap"]}, "capabilities[0]"),
        ({"version": 1, "capabilities": ["data:add", "data:add"]}, "duplicate"),
        ({"version": 1, "interface": []}, "interface"),
        ({"version": 1, "interface": {"extra": True}}, "interface.extra"),
        ({"version": 1, "interface": {"enabled": "yes"}}, "boolean"),
        ({"version": 1, "interface": {"level": "expert"}}, "interface.level"),
        ({"version": 1, "interface": {"hiddenMenus": "help"}}, "list"),
        ({"version": 1, "interface": {"hiddenMenus": [" "]}}, "nonblank"),
        ({"version": 1, "interface": {"hiddenMenus": ["help", " help "]}}, "duplicate"),
        ({"version": 1, "plugins": {"fileAccess": {"p": ["/etc/a"]}}}, "fileAccess"),
        ({"version": 1, "plugins": {"registryUrl": "   "}}, "whitespace"),
        ({"version": 1, "plugins": {"registryUrl": "http://evil.example/reg.json"}}, "https://"),
        ({"version": 1, "plugins": {"registryUrl": "https://:443/registry.json"}}, "https://"),
        ({"version": 1, "plugins": {"registryUrl": "javascript:alert(1)"}}, "https://"),
        (
            {"version": 1, "plugins": {"registryUrl": "https://user:pass@plugins.example/r.json"}},
            "credentials",
        ),
        ({"version": 1, "layerLibrary": {"url": ""}}, "nonblank"),
        ({"version": 1, "layerLibrary": {"url": "\ufeffhttps://u:p@a.example/l"}}, "whitespace"),
        ({"version": 1, "layerLibrary": {"url": "//evil.example/l.json"}}, "https://"),
        ({"version": 1, "layerLibrary": {"url": "\\\\evil.example/l.json"}}, "https://"),
        ({"version": 1, "layerLibrary": {"url": "http://evil.example/l.json"}}, "https://"),
        ({"version": 1, "layerLibrary": {"url": "data:application/json,[]"}}, "https://"),
        ({"version": 1, "plugins": {"openPanel": ""}}, "nonblank"),
        ({"version": 1, "services": {"catalog": "bad"}}, "list"),
        ({"version": 1, "services": {"catalog": ["bad"]}}, "object"),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [
                        {
                            "id": "a",
                            "name": "A",
                            "kind": "wms",
                            "fields": {"url": "https://a.example"},
                            "extra": 1,
                        }
                    ]
                },
            },
            "extra",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [{"id": " ", "name": "A", "kind": "wms", "fields": {"u": "x"}}]
                },
            },
            "id",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [
                        {"id": "a", "name": "A", "kind": "wms", "fields": {"u": "x"}},
                        {"id": " a ", "name": "B", "kind": "wms", "fields": {"u": "y"}},
                    ]
                },
            },
            "duplicate",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [{"id": "a", "name": "A", "kind": "invalid", "fields": {"u": "x"}}]
                },
            },
            "kind",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [
                        {
                            "id": "a",
                            "name": "A",
                            "kind": "wms",
                            "category": 42,
                            "fields": {"u": "x"},
                        }
                    ]
                },
            },
            "category",
        ),
        (
            {
                "version": 1,
                "services": {"catalog": [{"id": "a", "name": "A", "kind": "wms", "fields": {}}]},
            },
            "fields",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [
                        {
                            "id": "a",
                            "name": "A",
                            "kind": "wms",
                            "fields": {"big": 2**53},
                        }
                    ]
                },
            },
            "fields",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [
                        {
                            "id": "a",
                            "name": "A",
                            "kind": "wms",
                            "fields": {"bad": float("inf")},
                        }
                    ]
                },
            },
            "fields",
        ),
        (
            {
                "version": 1,
                "services": {
                    "catalog": [
                        {
                            "id": "a",
                            "name": "A",
                            "kind": "wms",
                            "fields": {"hugeFloat": 1e20},
                        }
                    ]
                },
            },
            "fields",
        ),
        ({"version": 1, "sharing": {"shareUrl": "https://other.example"}}, 'must be "off"'),
        ({"version": 1, "sharing": {"shareUrl": "http://evil.example"}}, 'must be "off"'),
        ({"version": 1, "sharing": {"collabUrl": "https://a.example"}}, "wss://"),
        ({"version": 1, "sharing": {"collabUrl": "wss://user:pass@a.example"}}, "credentials"),
        ({"version": 1, "sharing": {"collabUrl": "wss://a.example/x y"}}, "whitespace"),
        ({"version": 1, "sharing": {"collabUrl": "wss://[bad"}}, "valid URL"),
        ({"version": 1, "sharing": {"collabUrl": "wss://a.example:99999"}}, "port"),
        ({"version": 1, "sharing": {"embedOrigins": "https://a.example"}}, "list"),
        ({"version": 1, "sharing": {"embedOrigins": ["https://a.example/path"]}}, "origin"),
        (
            {"version": 1, "sharing": {"embedOrigins": ["https://a.example", "https://a.example"]}},
            "duplicate",
        ),
        ({"version": 1, "geolens": {"url": "ftp://a.example"}}, "off"),
        ({"version": 1, "geolens": {"url": "https://a.example#frag"}}, "fragment"),
        ({"version": 1, "osm": {"overpassUrl": "http://overpass.example/api"}}, "https://"),
        ({"version": 1, "osm": {"overpassUrl": "https://overpass.example/api?a=1"}}, "query"),
        ({"version": 1, "osm": {"overpassUrl": "https://overpass.example/a b"}}, "whitespace"),
        ({"version": 1, "osm": {"overpassUrl": "https://123.456/api"}}, "lowercase https://"),
        ({"version": 1, "branding": {"appName": "x" * 61}}, "at most 60"),
        ({"version": 1, "branding": {"appName": "   "}}, "nonblank"),
        ({"version": 1, "ai": {"enabled": "true"}}, "boolean"),
    ],
)
def test_validate_policy_rejects_invalid_documents(invalid_doc, expected_fragment):
    with pytest.raises(GroupPolicyValidationError, match=re.escape(expected_fragment)):
        validate_group_deployment_policy(invalid_doc)


def test_validate_policy_rejects_oversized_document():
    huge_catalog = [
        {
            "id": f"svc-{i}",
            "name": f"Service {i}",
            "kind": "wms",
            "fields": {"url": "https://maps.example.com/" + ("a" * 1000)},
        }
        for i in range(300)
    ]
    with pytest.raises(GroupPolicyValidationError, match=str(MAX_POLICY_JSON_BYTES)):
        validate_group_deployment_policy({"version": 1, "services": {"catalog": huge_catalog}})


# ---------------------------------------------------------------------------
# Admin CRUD & authorization
# ---------------------------------------------------------------------------


def test_admin_crud_lifecycle_and_authorization(client):
    admin = account(client, username="orgadmin")
    org_id = create_org(client, admin, slug="geo-corp", name="Geo Corp")
    member_tok = account(client, username="alice")
    add_member(client, admin, org_id, "alice", role="member")
    outsider_tok = account(client, username="outsider")

    viewers_id = _create_group(client, admin, org_id, "Viewers")
    analysts_id = _create_group(client, admin, org_id, "Analysts")
    standalone_id = _create_group(client, admin, None, "Personal Group")

    # Non-admin org member and outsider cannot read or mutate org group policies.
    for tok in (member_tok, outsider_tok):
        assert (
            client.get(
                f"/api/organizations/{org_id}/deployment-policies", headers=auth(tok)
            ).status_code
            == 403
        )
        assert (
            client.put(
                f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
                headers=auth(tok),
                json={"priority": 10, "policy": VIEWER_POLICY},
            ).status_code
            == 403
        )

    # Read-only token cannot mutate.
    read_only = pat(client, username="orgadmin", scopes=["read:projects"])
    assert (
        client.put(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(read_only),
            json={"priority": 10, "policy": VIEWER_POLICY},
        ).status_code
        == 403
    )

    # Standalone (non-org) group is rejected as 404 in org scope.
    assert (
        client.put(
            f"/api/organizations/{org_id}/groups/{standalone_id}/deployment-policy",
            headers=auth(admin),
            json={"priority": 10, "policy": VIEWER_POLICY},
        ).status_code
        == 404
    )

    # Invalid policy or boolean priority is rejected with 422.
    assert (
        client.put(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
            json={"priority": True, "policy": VIEWER_POLICY},
        ).status_code
        == 422
    )
    assert (
        client.put(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
            json={"priority": 10, "policy": {"version": 1, "capabilities": ["bogus"]}},
        ).status_code
        == 422
    )
    assert (
        client.put(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
            json={
                "priority": 10,
                "policy": {"version": 1, "plugins": {"fileAccess": {"p": ["/etc/x"]}}},
            },
        ).status_code
        == 422
    )

    # Initially empty list and 404 on single GET / PATCH.
    empty = client.get(f"/api/organizations/{org_id}/deployment-policies", headers=auth(admin))
    assert empty.status_code == 200
    assert empty.headers["cache-control"] == "private, no-store"
    assert empty.json() == {"policies": []}
    assert (
        client.get(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
        ).status_code
        == 404
    )
    assert (
        client.patch(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
            json={"priority": 50},
        ).status_code
        == 404
    )

    # Assign policies via PUT.
    put_v = client.put(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 100, "policy": VIEWER_POLICY},
    )
    assert put_v.status_code == 200, put_v.text
    assert put_v.headers["cache-control"] == "private, no-store"
    assert put_v.json()["groupPolicy"]["priority"] == 100
    assert put_v.json()["groupPolicy"]["policy"] == VIEWER_POLICY

    put_a = client.put(
        f"/api/organizations/{org_id}/groups/{analysts_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 200, "policy": ANALYST_POLICY},
    )
    assert put_a.status_code == 200, put_a.text

    # List returns highest priority first.
    listed = client.get(f"/api/organizations/{org_id}/deployment-policies", headers=auth(admin))
    assert listed.status_code == 200
    assert [p["groupId"] for p in listed.json()["policies"]] == [analysts_id, viewers_id]

    # Single GET returns the policy.
    got = client.get(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
    )
    assert got.status_code == 200
    assert got.json()["groupPolicy"]["groupName"] == "Viewers"
    assert got.json()["groupPolicy"]["policy"] == VIEWER_POLICY

    # PATCH updates priority only, and rejects empty PATCH or invalid policy.
    assert (
        client.patch(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
            json={},
        ).status_code
        == 422
    )
    assert (
        client.patch(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
            json={"policy": {"version": 99}},
        ).status_code
        == 422
    )
    patched = client.patch(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 300},
    )
    assert patched.status_code == 200
    assert patched.json()["groupPolicy"]["priority"] == 300
    assert patched.json()["groupPolicy"]["policy"] == VIEWER_POLICY

    # List now orders Viewers (300) ahead of Analysts (200).
    listed2 = client.get(f"/api/organizations/{org_id}/deployment-policies", headers=auth(admin))
    assert [p["groupId"] for p in listed2.json()["policies"]] == [viewers_id, analysts_id]

    # PUT replaces existing assignment cleanly.
    replaced = client.put(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 50, "policy": {"version": 1, "capabilities": []}},
    )
    assert replaced.status_code == 200
    assert replaced.json()["groupPolicy"]["priority"] == 50
    assert replaced.json()["groupPolicy"]["policy"] == {"version": 1, "capabilities": []}

    # DELETE removes the assignment and is idempotent.
    deleted = client.delete(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
    )
    assert deleted.status_code == 204
    assert deleted.headers["cache-control"] == "private, no-store"
    assert (
        client.delete(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
        ).status_code
        == 204
    )
    assert (
        client.get(
            f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
            headers=auth(admin),
        ).status_code
        == 404
    )


# ---------------------------------------------------------------------------
# Effective policy resolution: priority, tie-breaking, unmatched, pending, OIDC
# ---------------------------------------------------------------------------


def test_effective_policy_selection_priority_and_deterministic_tie_break(client):
    # Unauthenticated request is rejected.
    assert client.get("/api/deployment-policy/effective").status_code == 401

    admin = account(client, username="orgadmin")
    org_id = create_org(client, admin, slug="acme-gis", name="Acme GIS")

    viewer_tok = account(client, username="viewer")
    analyst_tok = account(client, username="analyst")
    both_tok = account(client, username="poweruser")
    unmatched_tok = account(client, username="plainuser")
    pending_tok = account(client, username="applicant")

    for uname in ("viewer", "analyst", "poweruser", "plainuser", "applicant"):
        add_member(client, admin, org_id, uname, role="member")

    viewers_id = _create_group(client, admin, org_id, "Viewers", joinPolicy="request")
    analysts_id = _create_group(client, admin, org_id, "Analysts")
    unassigned_id = _create_group(client, admin, org_id, "Unassigned")

    _add_group_member(client, admin, viewers_id, "viewer")
    _add_group_member(client, admin, analysts_id, "analyst")
    _add_group_member(client, admin, viewers_id, "poweruser")
    _add_group_member(client, admin, analysts_id, "poweruser")
    _add_group_member(client, admin, unassigned_id, "plainuser")

    # Applicant has only a pending join request (status != accepted).
    join_resp = client.post(f"/api/groups/{viewers_id}/join", headers=auth(pending_tok))
    assert join_resp.status_code == 204

    client.put(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 100, "policy": VIEWER_POLICY},
    )
    client.put(
        f"/api/organizations/{org_id}/groups/{analysts_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 200, "policy": ANALYST_POLICY},
    )

    # Viewer gets the complete Viewer policy.
    r_viewer = client.get("/api/deployment-policy/effective", headers=auth(viewer_tok))
    assert r_viewer.status_code == 200
    assert r_viewer.headers["cache-control"] == "private, no-store"
    assert r_viewer.json()["policy"] == VIEWER_POLICY
    assert r_viewer.json()["assignment"]["groupId"] == viewers_id
    assert r_viewer.json()["assignment"]["priority"] == 100

    # Analyst gets the complete Analyst policy.
    r_analyst = client.get("/api/deployment-policy/effective", headers=auth(analyst_tok))
    assert r_analyst.status_code == 200
    assert r_analyst.json()["policy"] == ANALYST_POLICY
    assert r_analyst.json()["assignment"]["groupId"] == analysts_id

    # Poweruser in both groups gets the higher-priority complete policy (NOT merged!).
    r_both = client.get("/api/deployment-policy/effective", headers=auth(both_tok))
    assert r_both.status_code == 200
    assert r_both.json()["policy"] == ANALYST_POLICY
    assert "branding" not in r_both.json()["policy"]  # Not merged from VIEWER_POLICY
    assert r_both.json()["assignment"]["groupId"] == analysts_id

    # Unmatched user (member of org + group with no policy) gets null.
    r_unmatched = client.get("/api/deployment-policy/effective", headers=auth(unmatched_tok))
    assert r_unmatched.status_code == 200
    assert r_unmatched.json() == {"policy": None, "assignment": None}

    # Pending join request must NOT match.
    r_pending = client.get("/api/deployment-policy/effective", headers=auth(pending_tok))
    assert r_pending.status_code == 200
    assert r_pending.json() == {"policy": None, "assignment": None}

    # Equal priority breaks ties deterministically by ascending groupId.
    client.patch(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 200},
    )
    expected_winner = min(viewers_id, analysts_id)
    r_tie = client.get("/api/deployment-policy/effective", headers=auth(both_tok))
    assert r_tie.status_code == 200
    assert r_tie.json()["assignment"]["groupId"] == expected_winner

    # Deleting a group cleans up its deployment policy so it no longer matches.
    del_group = client.delete(f"/api/groups/{analysts_id}", headers=auth(admin))
    assert del_group.status_code == 204
    r_after_del = client.get("/api/deployment-policy/effective", headers=auth(analyst_tok))
    assert r_after_del.status_code == 200
    assert r_after_del.json() == {"policy": None, "assignment": None}


def test_effective_policy_resolves_oidc_mapped_group_memberships(oauth_client, fake_idp):
    admin = admin_token(oauth_client)
    org_id = create_org(oauth_client, admin)
    viewers_id = _create_group(oauth_client, admin, org_id, "OIDC Viewers")
    analysts_id = _create_group(oauth_client, admin, org_id, "OIDC Analysts")

    resp = configure_idp(
        oauth_client,
        admin,
        org_id,
        groupMappings=[
            {"value": "idp-viewers", "groupId": viewers_id},
            {"value": "idp-analysts", "groupId": analysts_id},
        ],
    )
    assert resp.status_code == 200, resp.text

    oauth_client.put(
        f"/api/organizations/{org_id}/groups/{viewers_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 10, "policy": VIEWER_POLICY},
    )
    oauth_client.put(
        f"/api/organizations/{org_id}/groups/{analysts_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 50, "policy": ANALYST_POLICY},
    )

    # User with OIDC claim mapped to Viewers receives VIEWER_POLICY via GeoLibre membership.
    cb1, v1 = sso_sign_in(
        oauth_client,
        fake_idp,
        "acme",
        fake_idp.base_claims("sub-viewer", preferred_username="sso-viewer", groups=["idp-viewers"]),
    )
    assert cb1.status_code == 303
    tok1 = exchange_code(oauth_client, redirect_params(cb1)["code"], verifier=v1).json()[
        "access_token"
    ]
    eff1 = oauth_client.get("/api/deployment-policy/effective", headers=auth(tok1))
    assert eff1.status_code == 200
    assert eff1.json()["policy"] == VIEWER_POLICY
    assert eff1.json()["assignment"]["groupId"] == viewers_id

    # User with raw IdP claim NOT mapped to a GeoLibre group gets null (never trusts raw claims).
    cb2, v2 = sso_sign_in(
        oauth_client,
        fake_idp,
        "acme",
        fake_idp.base_claims(
            "sub-unmapped", preferred_username="sso-unmapped", groups=["unmapped-claim"]
        ),
    )
    assert cb2.status_code == 303
    tok2 = exchange_code(oauth_client, redirect_params(cb2)["code"], verifier=v2).json()[
        "access_token"
    ]
    eff2 = oauth_client.get("/api/deployment-policy/effective", headers=auth(tok2))
    assert eff2.status_code == 200
    assert eff2.json() == {"policy": None, "assignment": None}

    # User mapped to both groups receives the higher-priority Analysts policy.
    cb3, v3 = sso_sign_in(
        oauth_client,
        fake_idp,
        "acme",
        fake_idp.base_claims(
            "sub-both",
            preferred_username="sso-both",
            groups=["idp-viewers", "idp-analysts"],
        ),
    )
    assert cb3.status_code == 303
    tok3 = exchange_code(oauth_client, redirect_params(cb3)["code"], verifier=v3).json()[
        "access_token"
    ]
    eff3 = oauth_client.get("/api/deployment-policy/effective", headers=auth(tok3))
    assert eff3.status_code == 200
    assert eff3.json()["policy"] == ANALYST_POLICY
    assert eff3.json()["assignment"]["groupId"] == analysts_id


def test_corrupted_stored_policy_is_refused_on_read(client):
    admin = account(client, username="orgadmin")
    org_id = create_org(client, admin, slug="tamper-org", name="Tamper Org")
    group_id = _create_group(client, admin, org_id, "Tampered")
    member_tok = account(client, username="bob")
    add_member(client, admin, org_id, "bob", role="member")
    _add_group_member(client, admin, group_id, "bob")

    put_resp = client.put(
        f"/api/organizations/{org_id}/groups/{group_id}/deployment-policy",
        headers=auth(admin),
        json={"priority": 10, "policy": VIEWER_POLICY},
    )
    assert put_resp.status_code == 200

    # Corrupt the DB row directly to verify invalid stored policies are never served.
    with Session(client.app.state.engine) as session:
        session.execute(
            update(GroupDeploymentPolicy)
            .where(GroupDeploymentPolicy.group_id == group_id)
            .values(policy_json=json.dumps({"version": 999}))
        )
        session.commit()

    eff = client.get("/api/deployment-policy/effective", headers=auth(member_tok))
    assert eff.status_code == 500
    assert "invalid" in eff.json()["error"].lower()


def test_alembic_0005_migration_upgrade_downgrade_and_offline_sql(tmp_path: Path, monkeypatch):
    db_file = tmp_path / "group-policy-alembic.db"
    db_url = f"sqlite:///{db_file}"
    monkeypatch.setenv("GEOLIBRE_DATABASE_URL", db_url)
    alembic_ini = Path(__file__).resolve().parents[1] / "alembic.ini"
    cfg = Config(str(alembic_ini))
    cfg.set_main_option("sqlalchemy.url", db_url)

    command.upgrade(cfg, "head")
    engine = create_engine(db_url)
    try:
        insp = inspect(engine)
        assert insp.has_table("group_deployment_policies")
        idx_names = {idx["name"] for idx in insp.get_indexes("group_deployment_policies")}
        assert "ix_group_deployment_policies_priority" in idx_names
    finally:
        engine.dispose()

    # Offline SQL from 0004 -> 0005 emits table and index cleanly.
    buf = io.StringIO()
    with redirect_stdout(buf):
        command.upgrade(cfg, "0004_credential_broker:0005_group_deployment_policies", sql=True)
    sql_out = buf.getvalue()
    assert "CREATE TABLE group_deployment_policies" in sql_out
    assert "ix_group_deployment_policies_priority" in sql_out

    # Downgrade drops the table cleanly, and re-upgrade restores it.
    command.downgrade(cfg, "0004_credential_broker")
    engine = create_engine(db_url)
    try:
        assert not inspect(engine).has_table("group_deployment_policies")
    finally:
        engine.dispose()

    command.upgrade(cfg, "head")
    monkeypatch.setenv("GEOLIBRE_SKIP_DDL_CREATE_ALL", "1")
    app = create_app(database_url=db_url)
    app.state.engine.dispose()


def test_validate_deployment_policy_container_mode_and_errors():
    from geolibre_server_api.group_policies import (
        PolicyValidationError,
        validate_deployment_policy,
    )

    doc = {
        "version": 1,
        "plugins": {
            "registryUrl": "https://plugins.example.com/registry.json",
            "openPanel": "inspector",
            "fileAccess": {" local-plugin ": [" /data/a ", "/data/b"]},
        },
        "sharing": {
            "shareUrl": "https://share.example.com",
            "collabUrl": "wss://relay.example.com/ws",
        },
        "geolens": {"url": "https://geolens.example.com"},
        "osm": {"overpassUrl": "https://overpass.example.com/api/interpreter"},
    }
    normalized = validate_deployment_policy(doc, label="GEOLIBRE_DEPLOYMENT_FILE", mode="container")
    assert normalized["plugins"]["fileAccess"] == {"local-plugin": ["/data/a", "/data/b"]}
    assert normalized["sharing"]["shareUrl"] == "https://share.example.com"

    with pytest.raises(PolicyValidationError, match="must use https:// in the container"):
        validate_deployment_policy(
            {"version": 1, "osm": {"overpassUrl": "http://127.0.0.1:8080/api/interpreter"}},
            label="GEOLIBRE_DEPLOYMENT_FILE",
            mode="container",
        )
    with pytest.raises(PolicyValidationError, match="duplicate key after trimming"):
        validate_deployment_policy(
            {"version": 1, "plugins": {"fileAccess": {"a": ["/x"], " a ": ["/y"]}}},
            label="GEOLIBRE_DEPLOYMENT_FILE",
            mode="container",
        )
    with pytest.raises(PolicyValidationError, match="must not contain whitespace"):
        validate_deployment_policy(
            {"version": 1, "sharing": {"shareUrl": "https://share.example.com/a b"}},
            label="GEOLIBRE_DEPLOYMENT_FILE",
            mode="container",
        )
    with pytest.raises(PolicyValidationError, match="must not include query parameters"):
        validate_deployment_policy(
            {"version": 1, "geolens": {"url": "https://geolens.example.com/?k=1"}},
            label="GEOLIBRE_DEPLOYMENT_FILE",
            mode="container",
        )
    with pytest.raises(ValueError, match="Unsupported deployment policy validation mode"):
        validate_deployment_policy({"version": 1}, mode="invalid")
