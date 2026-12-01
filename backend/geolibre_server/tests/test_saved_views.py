"""Tests for server-enforced saved view definitions and caller identity (issue #1675)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from geolibre_server.app.caller_identity import (
    CallerIdentity,
    reset_current_caller,
    resolve_caller_from_headers,
    set_current_caller,
    verify_identity_jwt,
)
from geolibre_server.app.main import app
from geolibre_server.app.postgis import (
    PostgisReadRequest,
    PostgisWriteRequest,
    postgis_read,
    postgis_write,
)
from geolibre_server.app.saved_views import (
    SAVED_VIEWS_FILE_ENV,
    SAVED_VIEWS_JSON_ENV,
    clear_saved_view_cache,
    compile_view_predicate,
    load_saved_view_store,
    parse_saved_view_store,
    resolve_effective_capabilities,
    resolve_saved_view,
)

try:
    import psycopg

    HAS_PSYCOPG = True
except Exception:  # pragma: no cover
    HAS_PSYCOPG = False

requires_psycopg = pytest.mark.skipif(
    not HAS_PSYCOPG, reason="psycopg optional extra not installed"
)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _make_hs256_jwt(
    payload: dict[str, Any], secret: str, header: dict[str, Any] | None = None
) -> str:
    hdr = header or {"alg": "HS256", "typ": "JWT"}
    h_seg = _b64url(json.dumps(hdr, separators=(",", ":")).encode("utf-8"))
    p_seg = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = hmac.new(
        secret.encode("utf-8"), f"{h_seg}.{p_seg}".encode("ascii"), hashlib.sha256
    ).digest()
    return f"{h_seg}.{p_seg}.{_b64url(sig)}"


@pytest.fixture(autouse=True)
def _clean_saved_view_env(monkeypatch):
    clear_saved_view_cache()
    for var in (
        SAVED_VIEWS_FILE_ENV,
        SAVED_VIEWS_JSON_ENV,
        "GEOLIBRE_POSTGIS_REQUIRE_VIEW",
        "GEOLIBRE_IDENTITY_JWT_SECRET",
        "GEOLIBRE_IDENTITY_JWT_ISSUER",
        "GEOLIBRE_IDENTITY_JWT_AUDIENCE",
        "GEOLIBRE_TRUST_IDENTITY_HEADERS",
        "GEOLIBRE_ROW_HASH_SECRET",
    ):
        monkeypatch.delenv(var, raising=False)
    token = set_current_caller(None)
    try:
        yield
    finally:
        reset_current_caller(token)
        clear_saved_view_cache()


# ---------------------------------------------------------------------------
# Caller identity tests
# ---------------------------------------------------------------------------


def test_resolve_caller_from_trusted_headers(monkeypatch) -> None:
    # Fails closed by default when neither JWT secret nor trusted-header opt-in is set.
    assert (
        resolve_caller_from_headers(
            {"x-geolibre-user": "alice@example.org", "x-geolibre-roles": "Supervisor"}
        )
        is None
    )

    monkeypatch.setenv("GEOLIBRE_TRUST_IDENTITY_HEADERS", "1")
    caller = resolve_caller_from_headers(
        {"x-geolibre-user": "alice@example.org", "x-geolibre-roles": "Field_Editor, Supervisor"}
    )
    assert caller == CallerIdentity(
        user="alice@example.org",
        roles=frozenset({"field_editor", "supervisor"}),
        source="header",
    )
    assert caller.has_any_role({"supervisor"})
    assert not caller.has_any_role({"admin"})


def test_roles_header_without_user_is_ignored(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_TRUST_IDENTITY_HEADERS", "1")
    assert resolve_caller_from_headers({"x-geolibre-roles": "admin,supervisor"}) is None


def test_invalid_user_or_role_header_rejected(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_TRUST_IDENTITY_HEADERS", "1")
    with pytest.raises(HTTPException) as exc:
        resolve_caller_from_headers({"x-geolibre-user": "alice\nbob"})
    assert exc.value.status_code == 400

    with pytest.raises(HTTPException) as exc:
        resolve_caller_from_headers({"x-geolibre-user": "alice", "x-geolibre-roles": "ok,\x00bad"})
    assert exc.value.status_code == 400


def test_jwt_verification_valid_and_rejections(monkeypatch) -> None:
    secret = "super-secret-signing-key"
    now = time.time()
    token = _make_hs256_jwt(
        {
            "sub": "inspector-7",
            "roles": ["Field", "Supervisor"],
            "iss": "https://auth.example.org",
            "aud": "geolibre-sidecar",
            "exp": now + 300,
            "nbf": now - 10,
        },
        secret,
    )
    caller = verify_identity_jwt(
        token,
        secret,
        now=now,
        issuer="https://auth.example.org",
        audience="geolibre-sidecar",
    )
    assert caller == CallerIdentity(
        user="inspector-7",
        roles=frozenset({"field", "supervisor"}),
        source="jwt",
    )

    # Wrong signature
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(token, "other-secret", now=now)
    assert exc.value.status_code == 401

    # alg: none rejected
    none_tok = _make_hs256_jwt({"sub": "alice", "exp": now + 300}, secret, header={"alg": "none"})
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(none_tok, secret, now=now)
    assert exc.value.status_code == 401

    # Unsupported crit header rejected (RFC 7515)
    crit_tok = _make_hs256_jwt(
        {"sub": "alice", "exp": now + 300},
        secret,
        header={"alg": "HS256", "crit": ["x-ext"], "x-ext": True},
    )
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(crit_tok, secret, now=now)
    assert exc.value.status_code == 401

    # Expired token rejected
    expired_tok = _make_hs256_jwt({"sub": "alice", "exp": now - 5}, secret)
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(expired_tok, secret, now=now)
    assert exc.value.status_code == 401

    # Missing exp rejected
    no_exp_tok = _make_hs256_jwt({"sub": "alice"}, secret)
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(no_exp_tok, secret, now=now)
    assert exc.value.status_code == 401

    # Future nbf rejected
    future_tok = _make_hs256_jwt({"sub": "alice", "exp": now + 300, "nbf": now + 60}, secret)
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(future_tok, secret, now=now)
    assert exc.value.status_code == 401

    # Oversized integer exp/nbf does not raise OverflowError
    huge_exp_tok = _make_hs256_jwt({"sub": "alice", "exp": 10**400}, secret)
    assert verify_identity_jwt(huge_exp_tok, secret, now=now).user == "alice"

    huge_nbf_tok = _make_hs256_jwt({"sub": "alice", "exp": 10**400, "nbf": 10**400}, secret)
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(huge_nbf_tok, secret, now=now)
    assert exc.value.status_code == 401

    # JWT subjects with leading/trailing whitespace are rejected rather than colliding
    ws_sub_tok = _make_hs256_jwt({"sub": "alice ", "exp": now + 300}, secret)
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(ws_sub_tok, secret, now=now)
    assert exc.value.status_code == 401

    # Issuer / audience mismatch rejected
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(token, secret, now=now, issuer="https://wrong.example.org")
    assert exc.value.status_code == 401
    with pytest.raises(HTTPException) as exc:
        verify_identity_jwt(token, secret, now=now, audience="wrong-aud")
    assert exc.value.status_code == 401

    # When JWT secret is configured, plain unsigned headers are ignored
    monkeypatch.setenv("GEOLIBRE_IDENTITY_JWT_SECRET", secret)
    assert (
        resolve_caller_from_headers({"x-geolibre-user": "spoofed", "x-geolibre-roles": "admin"})
        is None
    )
    resolved = resolve_caller_from_headers({"x-geolibre-identity-token": token})
    assert resolved is not None
    assert resolved.user == "inspector-7"
    assert resolved.source == "jwt"


# ---------------------------------------------------------------------------
# Saved view configuration validation & loading tests
# ---------------------------------------------------------------------------


def test_parse_and_load_views_from_file_and_env(tmp_path, monkeypatch) -> None:
    cfg = {
        "require_view_for_tables": ["public.parcels"],
        "views": [
            {
                "name": "knox-public",
                "label": "Knox Public Parcels",
                "description": "Public records in Knox County.",
                "schema_name": "public",
                "table": "parcels",
                "where": {
                    "op": "and",
                    "conditions": [
                        {"field": "county", "op": "eq", "value": "Knox"},
                        {"field": "status", "op": "in", "value": ["active", "pending"]},
                        {"field": "deleted_at", "op": "is_null"},
                        {"op": "not", "condition": {"field": "secret", "op": "eq", "value": True}},
                    ],
                },
                "spatial_filter": {
                    "bbox": [-84.2, 35.8, -83.7, 36.1],
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [
                                [-84.1, 35.85],
                                [-83.8, 35.85],
                                [-83.8, 36.05],
                                [-84.1, 36.05],
                                [-84.1, 35.85],
                            ]
                        ],
                    },
                },
                "fields": ["id", "county", "status"],
                "capabilities": {"create": False, "delete": False},
            }
        ],
    }
    views_file = tmp_path / "views.json"
    views_file.write_text(json.dumps(cfg), encoding="utf-8")
    monkeypatch.setenv(SAVED_VIEWS_FILE_ENV, str(views_file))

    store = load_saved_view_store()
    assert store.requires_view_for("public", "parcels") is True
    assert store.requires_view_for("public", "other") is False
    assert "knox-public" in store.views
    view = store.views["knox-public"]
    assert view.label == "Knox Public Parcels"
    assert view.fields == ("id", "county", "status")
    assert view.capabilities == {"create": False, "delete": False}

    # Setting both file and inline JSON fails closed with HTTP 500
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    with pytest.raises(HTTPException) as exc:
        load_saved_view_store()
    assert exc.value.status_code == 500


@pytest.mark.parametrize(
    "bad_config",
    [
        {"unknown_root": True},
        {"views": "not-a-list"},
        {"views": [{"name": "../bad", "table": "t"}]},
        {"views": [{"name": "dup", "table": "t"}, {"name": "dup", "table": "t"}]},
        {"views": [{"name": "v1", "table": "t", "where": {"op": "raw_sql", "sql": "1=1"}}]},
        {
            "views": [
                {"name": "v1", "table": "t", "where": {"field": "a", "op": "eq", "value": None}}
            ]
        },
        {
            "views": [
                {"name": "v1", "table": "t", "where": {"field": "a", "op": "gt", "value": True}}
            ]
        },
        {"views": [{"name": "v1", "table": "t", "where": {"field": "a", "op": "in", "value": []}}]},
        {
            "views": [
                {"name": "v1", "table": "t", "where": {"field": "a", "op": "like", "value": 42}}
            ]
        },
        {
            "views": [
                {"name": "v1", "table": "t", "where": {"field": "a", "op": "is_null", "value": 1}}
            ]
        },
        {"views": [{"name": "v1", "table": "t", "spatial_filter": {"bbox": [10, 0, -10, 10]}}]},
        {"views": [{"name": "v1", "table": "t", "spatial_filter": {"bbox": [-200, 0, 10, 10]}}]},
        {
            "views": [
                {"name": "v1", "table": "t", "spatial_filter": {"bbox": [-(10**400), 0, 10, 10]}}
            ]
        },
        {"views": [{"name": "v1", "table": "t", "allowed_roles": []}]},
        {"views": [{"name": "v1", "table": "t", "allowed_users": [" alice "]}]},
        {
            "views": [
                {
                    "name": "v1",
                    "table": "t",
                    "spatial_filter": {"geometry": {"type": "Point", "coordinates": [0, 0]}},
                }
            ]
        },
        {
            "views": [
                {
                    "name": "v1",
                    "table": "t",
                    "spatial_filter": {
                        "geometry": {
                            "type": "Polygon",
                            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1]]],  # unclosed
                        }
                    },
                }
            ]
        },
        {"views": [{"name": "v1", "table": "t", "fields": []}]},
        {"views": [{"name": "v1", "table": "t", "capabilities": {"admin": True}}]},
        {"views": [{"name": "v1", "table": "t", "capabilities": {"export": False}}]},
        {"require_view_for_tables": ["missing_schema_dot"]},
    ],
)
def test_invalid_saved_view_configs_fail_closed(bad_config: dict[str, Any]) -> None:
    with pytest.raises(HTTPException) as exc:
        parse_saved_view_store(bad_config)
    assert exc.value.status_code == 500


def test_resolve_effective_capabilities_never_widens_server_restrictions() -> None:
    assert resolve_effective_capabilities(
        {"create": False, "update": True, "delete": False},
        {"create": True, "update": False, "delete": True},
    ) == {"create": False, "update": False, "delete": False}


def test_resolve_saved_view_enforces_target_and_require_view(monkeypatch) -> None:
    cfg = {
        "require_view_for_tables": ["public.parcels"],
        "views": [
            {
                "name": "parcels-knox",
                "schema_name": "public",
                "table": "parcels",
                "geometry_column": "geom",
            }
        ],
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))

    # Omitting view_name on a protected table is blocked with 403
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view(None, schema_name="public", table="parcels")
    assert exc.value.status_code == 403

    # Unknown view returns 404
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view("does-not-exist", schema_name="public", table="parcels")
    assert exc.value.status_code == 404

    # Targeting wrong table with a valid view returns 403
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view("parcels-knox", schema_name="public", table="secrets")
    assert exc.value.status_code == 403

    # Targeting wrong geometry column returns 403
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view(
            "parcels-knox", schema_name="public", table="parcels", geometry_column="other_geom"
        )
    assert exc.value.status_code == 403

    # Matching target succeeds
    view = resolve_saved_view("parcels-knox", schema_name="public", table="parcels")
    assert view is not None and view.name == "parcels-knox"


@requires_psycopg
def test_compile_view_predicate_parameterized_and_rejects_unknown_columns() -> None:
    store = parse_saved_view_store(
        {
            "views": [
                {
                    "name": "strict-view",
                    "schema_name": "public",
                    "table": "reports",
                    "where": {
                        "op": "and",
                        "conditions": [
                            {
                                "field": "county",
                                "op": "eq",
                                "value": "Knox'; DROP TABLE reports;--",
                            },
                            {"field": "priority", "op": "gte", "value": 2},
                        ],
                    },
                    "spatial_filter": {"bbox": [-84.2, 35.8, -83.7, 36.1]},
                    "own_features_only": True,
                    "creator_column": "created_by",
                    "exempt_roles": ["supervisor"],
                    "fields": ["id", "county", "priority", "created_by"],
                }
            ]
        }
    )
    view = store.views["strict-view"]
    table_info = {
        "geometry_column": "geom",
        "srid": 3857,
        "columns": ["id", "county", "priority", "secret_notes", "created_by"],
    }

    # Unauthenticated caller rejected with 401
    with pytest.raises(HTTPException) as exc:
        compile_view_predicate(psycopg.sql, view, table_info, caller=None)
    assert exc.value.status_code == 401

    # Regular caller gets parameterized SQL (injection string stays in params, never in SQL)
    compiled = compile_view_predicate(
        psycopg.sql,
        view,
        table_info,
        caller=CallerIdentity(user="alice", roles=frozenset({"editor"})),
    )
    rendered = compiled.clause.as_string(None)
    assert "DROP TABLE" not in rendered
    assert "ST_Intersects" in rendered
    assert "ST_Transform(ST_MakeEnvelope(%s, %s, %s, %s, 4326), 3857)" in rendered
    assert '"created_by" = %s' in rendered
    assert compiled.params == (
        "Knox'; DROP TABLE reports;--",
        2,
        -84.2,
        35.8,
        -83.7,
        36.1,
        "alice",
    )
    assert compiled.is_exempt is False

    # Exempt supervisor skips creator_column predicate, keeps attribute + spatial predicates
    sup_compiled = compile_view_predicate(
        psycopg.sql,
        view,
        table_info,
        caller=CallerIdentity(user="chief", roles=frozenset({"supervisor"})),
    )
    sup_rendered = sup_compiled.clause.as_string(None)
    assert '"created_by" = %s' not in sup_rendered
    assert "ST_Intersects" in sup_rendered
    assert sup_compiled.is_exempt is True

    # Missing column in database table fails closed with HTTP 500
    bad_table_info = {**table_info, "columns": ["id", "county", "created_by"]}
    with pytest.raises(HTTPException) as exc:
        compile_view_predicate(
            psycopg.sql,
            view,
            bad_table_info,
            caller=CallerIdentity(user="alice"),
        )
    assert exc.value.status_code == 500


# ---------------------------------------------------------------------------
# HTTP endpoint tests (/postgis/views, /postgis/read, /postgis/write)
# ---------------------------------------------------------------------------


def test_views_endpoints_list_and_detail_with_jwt_and_headers(monkeypatch) -> None:
    cfg = {
        "require_view_for_tables": ["public.reports"],
        "views": [
            {
                "name": "reports-mine",
                "label": "My Field Reports",
                "schema_name": "public",
                "table": "reports",
                "own_features_only": True,
                "creator_column": "created_by",
                "exempt_roles": ["supervisor"],
                "where": {"field": "status", "op": "neq", "value": "archived"},
            },
            {
                "name": "parcels-knox",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
            },
        ],
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    monkeypatch.setenv("GEOLIBRE_TRUST_IDENTITY_HEADERS", "1")
    client = TestClient(app)

    res = client.get(
        "/postgis/views",
        params={"schema_name": "public", "table": "reports"},
        headers={"X-GeoLibre-User": "chief", "X-GeoLibre-Roles": "supervisor"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["require_view"] is False
    assert body["require_view_for_tables"] == ["public.reports"]
    assert len(body["views"]) == 1
    assert body["views"][0]["name"] == "reports-mine"
    assert body["views"][0]["own_features_only"] is True
    assert body["views"][0]["own_features_exempt"] is True
    assert body["views"][0]["enforced_server_side"] is True
    assert "exempt_roles" not in body["views"][0]
    assert "status != 'archived'" in body["views"][0]["filter_summary"]

    # GEOLIBRE_POSTGIS_REQUIRE_VIEW=1 is reflected in discovery require_view
    monkeypatch.setenv("GEOLIBRE_POSTGIS_REQUIRE_VIEW", "1")
    req_res = client.get("/postgis/views")
    assert req_res.status_code == 200
    assert req_res.json()["require_view"] is True
    monkeypatch.delenv("GEOLIBRE_POSTGIS_REQUIRE_VIEW")

    detail = client.get("/postgis/views/parcels-knox")
    assert detail.status_code == 200
    assert detail.json()["view"]["name"] == "parcels-knox"

    missing = client.get("/postgis/views/nope")
    assert missing.status_code == 404


class _FakePostgisCursor:
    """Scriptable psycopg cursor recording executed SQL and parameters."""

    def __init__(self, conn: _FakePostgisConn) -> None:
        self._conn = conn
        self._rows: list[tuple[Any, ...]] = []
        self.rowcount = 0

    def __enter__(self) -> _FakePostgisCursor:
        return self

    def __exit__(self, *args: Any) -> None:
        return None

    def execute(self, query: Any, params: Any = None) -> None:
        sql_text = query.as_string(None) if hasattr(query, "as_string") else str(query)
        self._conn.executed.append((sql_text, params))
        self._rows, self.rowcount = self._conn.dispatch(sql_text, params)

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._rows[0] if self._rows else None


class _FakePostgisConn:
    """Minimal psycopg connection fake with configurable query dispatch."""

    def __init__(
        self,
        *,
        columns: list[tuple[str, str]],
        pk: str = "id",
        geom_col: str = "geom",
        geom_cols: list[tuple[str, int]] | None = None,
        srid: int = 4326,
        read_rows: list[tuple[Any, ...]] | None = None,
        existing_rows: list[tuple[Any, ...]] | None = None,
        outside_keys: list[Any] | None = None,
        post_write_violations: list[Any] | None = None,
        missing_verified_keys: list[Any] | None = None,
        update_returns_none: bool = False,
        delete_rowcount: int | None = None,
        next_insert_id: Any = 100,
    ) -> None:
        self.columns = columns
        self.pk = pk
        self.geom_col = geom_col
        self.geom_cols = geom_cols
        self.srid = srid
        self.read_rows = read_rows or []
        self.existing_rows = existing_rows or []
        self.outside_keys = outside_keys or []
        self.post_write_violations = post_write_violations or []
        self.missing_verified_keys = missing_verified_keys or []
        self.update_returns_none = update_returns_none
        self.delete_rowcount = delete_rowcount
        self.next_insert_id = next_insert_id
        self.executed: list[tuple[str, Any]] = []
        self.committed = False
        self.rolled_back = False

    def __enter__(self) -> _FakePostgisConn:
        return self

    def __exit__(self, *args: Any) -> None:
        return None

    def cursor(self) -> _FakePostgisCursor:
        return _FakePostgisCursor(self)

    def commit(self) -> None:
        self.committed = True

    def rollback(self) -> None:
        self.rolled_back = True

    def dispatch(self, sql_text: str, params: Any) -> tuple[list[tuple[Any, ...]], int]:
        normalized = " ".join(sql_text.split())
        if "FROM geometry_columns" in normalized:
            rows = (
                list(self.geom_cols) if self.geom_cols is not None else [(self.geom_col, self.srid)]
            )
            return rows, len(rows)
        if "FROM pg_index" in normalized:
            return [(self.pk, True, False)], 1
        if "FROM information_schema.columns" in normalized:
            return list(self.columns), len(self.columns)
        if normalized.startswith("SELECT count(*) FROM"):
            return [(len(self.existing_rows),)], 1
        if "COALESCE(" in normalized and "= ANY(%s)" in normalized:
            requested = list(params[-1]) if params else []
            violation_set = set(self.post_write_violations)
            missing_set = set(self.missing_verified_keys)
            rows = [(key, key not in violation_set) for key in requested if key not in missing_set]
            return rows, len(rows)
        if normalized.startswith(f'SELECT "{self.pk}" FROM') and "= ANY(%s)" in normalized:
            requested = set(params[0]) if params else set()
            hits = [(k,) for k in self.outside_keys if str(k) in requested]
            return hits, len(hits)
        if normalized.startswith("SELECT ST_AsGeoJSON"):
            return list(self.read_rows), len(self.read_rows)
        if normalized.startswith(f'SELECT "{self.pk}", ST_AsGeoJSON'):
            return list(self.existing_rows), len(self.existing_rows)
        if normalized.startswith("UPDATE "):
            if self.update_returns_none:
                return [], 0
            # Primary key param is placed before view_clause params; look up by first matching key
            key_val = self.existing_rows[0][0] if self.existing_rows else 1
            return [(key_val,)], 1
        if normalized.startswith("INSERT INTO "):
            key_val = self.next_insert_id
            if isinstance(self.next_insert_id, int):
                self.next_insert_id += 1
            return [(key_val,)], 1
        if normalized.startswith("DELETE FROM "):
            if self.delete_rowcount is not None:
                return [], self.delete_rowcount
            count = len(params[0]) if params and isinstance(params[0], list) else 0
            return [], count
        return [], 0


@requires_psycopg
def test_postgis_read_enforces_saved_view_predicates_and_field_allowlist(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "knox-public",
                "label": "Knox Public",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
                "spatial_filter": {"bbox": [-84.2, 35.8, -83.7, 36.1]},
                "fields": ["id", "county"],
                "capabilities": {"create": False, "update": False, "delete": False},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    fake_conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text"), ("owner_ssn", "text")],
        read_rows=[('{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox", "123-45-6789")],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: fake_conn)

    res = postgis_read(
        PostgisReadRequest(
            connection="postgresql://ignored",
            schema_name="public",
            table="parcels",
            view_name="knox-public",
            bbox=[-84.0, 35.9, -83.8, 36.0],
        )
    )
    assert res["feature_count"] == 1
    props = res["geojson"]["features"][0]["properties"]
    assert props == {"id": 1, "county": "Knox"}
    assert "owner_ssn" not in props
    assert res["view"]["name"] == "knox-public"
    assert res["view"]["enforced_server_side"] is True
    assert res["view"]["fields"] == ["id", "county"]

    # Confirm BOTH view predicate AND client bbox were ANDed in parameterized SQL
    select_calls = [item for item in fake_conn.executed if "SELECT ST_AsGeoJSON" in item[0]]
    assert len(select_calls) == 1
    sql_text, params = select_calls[0]
    where_segment = sql_text.split(" WHERE ", 1)[1].split(" LIMIT ", 1)[0]
    assert " OR " not in where_segment
    assert '("county" = %s) AND ST_Intersects(' in where_segment
    assert where_segment.count("ST_Intersects") == 2
    assert where_segment.count(" AND ") == 2
    assert params[:9] == ("Knox", -84.2, 35.8, -83.7, 36.1, -84.0, 35.9, -83.8, 36.0)
    # Field-restricted view uses server-keyed HMAC row hash rather than raw SHA-256
    assert res["row_hashes"]["1"].startswith("sv1:")


@requires_psycopg
def test_postgis_read_blocks_query_capability_false_and_hides_pk_when_not_allowed(
    monkeypatch,
) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "no-query",
                "schema_name": "public",
                "table": "parcels",
                "capabilities": {"query": False},
            },
            {
                "name": "no-pk-view",
                "schema_name": "public",
                "table": "parcels",
                "fields": ["county"],
            },
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    fake_conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        read_rows=[('{"type":"Point","coordinates":[-83.9,35.95]}', 7, "Knox")],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: fake_conn)

    with pytest.raises(HTTPException) as exc:
        postgis_read(
            PostgisReadRequest(
                connection="postgresql://ignored", table="parcels", view_name="no-query"
            )
        )
    assert exc.value.status_code == 403

    res = postgis_read(
        PostgisReadRequest(
            connection="postgresql://ignored", table="parcels", view_name="no-pk-view"
        )
    )
    feat = res["geojson"]["features"][0]
    assert feat["properties"] == {"county": "Knox"}
    assert "id" not in feat
    assert res["primary_key"] is None
    assert res["row_hashes"] == {}
    assert res["view"]["capabilities"] == {"create": False, "update": False, "delete": False}

    # Attempting to write through a PK-excluded view fails closed with HTTP 403
    write_conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[(7, '{"type":"Point","coordinates":[-83.9,35.95]}', 7, "Knox")],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: write_conn)
    with pytest.raises(HTTPException) as write_exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="no-pk-view",
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"county": "Knox"},
                        }
                    ],
                },
            )
        )
    assert write_exc.value.status_code == 403
    assert "excludes the primary key" in write_exc.value.detail
    assert not any(
        stmt.startswith(("INSERT", "UPDATE", "DELETE")) for stmt, _ in write_conn.executed
    )


@requires_psycopg
def test_postgis_write_enforces_own_features_creator_stamping_and_anti_tampering(
    monkeypatch,
) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "reports-mine",
                "schema_name": "public",
                "table": "reports",
                "own_features_only": True,
                "creator_column": "created_by",
                "exempt_roles": ["supervisor"],
                "where": {"field": "status", "op": "neq", "value": "archived"},
                "fields": ["id", "title", "status", "created_by"],
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))

    # 1) Non-exempt caller ("alice") tries to spoof created_by = "bob" -> HTTP 403
    tok = set_current_caller(CallerIdentity(user="alice", roles=frozenset({"editor"})))
    try:
        fake_conn = _FakePostgisConn(
            columns=[
                ("id", "integer"),
                ("title", "text"),
                ("status", "text"),
                ("secret", "text"),
                ("created_by", "text"),
            ],
            existing_rows=[
                (1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Mine", "open", "x", "alice")
            ],
        )
        monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: fake_conn)

        with pytest.raises(HTTPException) as exc:
            postgis_write(
                PostgisWriteRequest(
                    connection="postgresql://ignored",
                    table="reports",
                    view_name="reports-mine",
                    geojson={
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                                "properties": {
                                    "title": "Spoof",
                                    "status": "open",
                                    "created_by": "bob",
                                },
                            }
                        ],
                    },
                )
            )
        assert exc.value.status_code == 403
        assert fake_conn.committed is False

        # 2) Non-exempt caller tries to write disallowed column "secret" -> HTTP 403
        with pytest.raises(HTTPException) as exc:
            postgis_write(
                PostgisWriteRequest(
                    connection="postgresql://ignored",
                    table="reports",
                    view_name="reports-mine",
                    geojson={
                        "type": "FeatureCollection",
                        "features": [
                            {
                                "type": "Feature",
                                "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                                "properties": {
                                    "title": "Sneaky",
                                    "status": "open",
                                    "secret": "hacked",
                                },
                            }
                        ],
                    },
                )
            )
        assert exc.value.status_code == 403

        # 3) Non-exempt caller inserts a new feature without created_by -> server stamps "alice"
        fake_conn_insert = _FakePostgisConn(
            columns=[
                ("id", "integer"),
                ("title", "text"),
                ("status", "text"),
                ("secret", "text"),
                ("created_by", "text"),
            ],
            existing_rows=[],
        )
        monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: fake_conn_insert)
        result = postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="reports",
                view_name="reports-mine",
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"title": "New report", "status": "open"},
                        }
                    ],
                },
            )
        )
        assert result["inserted"] == 1
        assert fake_conn_insert.committed is True
        insert_calls = [
            item for item in fake_conn_insert.executed if item[0].startswith("INSERT INTO")
        ]
        assert len(insert_calls) == 1
        insert_sql, insert_params = insert_calls[0]
        assert '"created_by"' in insert_sql
        assert "alice" in insert_params

        # Post-write verification query ran before commit
        verify_calls = [item for item in fake_conn_insert.executed if "COALESCE(" in item[0]]
        assert len(verify_calls) == 1
    finally:
        reset_current_caller(tok)


@requires_psycopg
def test_postgis_write_rejects_outside_view_target_and_post_write_violation(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "knox-only",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
                "capabilities": {"delete": False},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))

    # 1) Attempting to overwrite row 2 which exists OUTSIDE the view -> HTTP 403 + rollback
    conn_outside = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[(1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox")],
        outside_keys=[2],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_outside)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="knox-only",
                baseline_keys=[1],
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 1, "county": "Knox"},
                        },
                        {
                            "type": "Feature",
                            "id": 2,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 2, "county": "Knox"},
                        },
                    ],
                },
            )
        )
    assert exc.value.status_code == 403
    assert conn_outside.rolled_back is True
    assert conn_outside.committed is False

    # 2) Updating row 1 so it falls outside the view -> post-write check rejects with 403 + rollback
    conn_violation = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[(1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox")],
        post_write_violations=[1],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_violation)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="knox-only",
                baseline_keys=[1],
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 1, "county": "Blount"},
                        }
                    ],
                },
            )
        )
    assert exc.value.status_code == 403
    assert "outside saved view" in exc.value.detail
    assert conn_violation.rolled_back is True
    assert conn_violation.committed is False

    # 3) Client tries to widen view's delete: False capability -> HTTP 403
    conn_del = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[
            (1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox"),
            (3, '{"type":"Point","coordinates":[-83.9,35.95]}', 3, "Knox"),
        ],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_del)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="knox-only",
                baseline_keys=[1, 3],
                capabilities={"delete": True},
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 1, "county": "Knox"},
                        }
                    ],
                },
            )
        )
    assert exc.value.status_code == 403
    assert conn_del.rolled_back is True
    assert conn_del.committed is False


@requires_psycopg
def test_postgis_write_delete_includes_view_predicate(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "knox-editable",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[
            (1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox"),
            (3, '{"type":"Point","coordinates":[-83.9,35.95]}', 3, "Knox"),
        ],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn)

    res = postgis_write(
        PostgisWriteRequest(
            connection="postgresql://ignored",
            table="parcels",
            view_name="knox-editable",
            baseline_keys=[1, 3],
            geojson={
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "id": 1,
                        "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                        "properties": {"id": 1, "county": "Knox"},
                    }
                ],
            },
        )
    )
    assert res["deleted"] == 1
    assert conn.committed is True
    delete_calls = [item for item in conn.executed if item[0].startswith("DELETE FROM")]
    assert len(delete_calls) == 1
    del_sql, del_params = delete_calls[0]
    assert '("county" = %s)' in del_sql
    assert del_params == (["3"], "Knox")


@requires_psycopg
def test_compile_all_operators_and_multipolygon_clip_geometry() -> None:
    store = parse_saved_view_store(
        {
            "views": [
                {
                    "name": "complex-view",
                    "schema_name": "public",
                    "table": "parcels",
                    "where": {
                        "op": "or",
                        "conditions": [
                            {
                                "op": "and",
                                "conditions": [
                                    {"field": "name", "op": "ilike", "value": "%oak%"},
                                    {"field": "code", "op": "not_in", "value": ["X", "Y"]},
                                    {"field": "notes", "op": "is_not_null"},
                                    {"field": "area", "op": "gt", "value": 10},
                                    {"field": "area", "op": "lte", "value": 500},
                                ],
                            },
                            {"field": "tier", "op": "lt", "value": 3},
                        ],
                    },
                    "spatial_filter": {
                        "geometry": {
                            "type": "MultiPolygon",
                            "coordinates": [
                                [
                                    [
                                        [-84.1, 35.85],
                                        [-83.8, 35.85],
                                        [-83.8, 36.05],
                                        [-84.1, 36.05],
                                        [-84.1, 35.85],
                                    ]
                                ]
                            ],
                        }
                    },
                }
            ]
        }
    )
    view = store.views["complex-view"]
    info = {
        "geometry_column": "geom",
        "srid": 4326,
        "columns": ["id", "name", "code", "notes", "area", "tier"],
    }
    compiled = compile_view_predicate(psycopg.sql, view, info, caller=None)
    rendered = compiled.clause.as_string(None)
    assert "ILIKE %s" in rendered
    assert "NOT IN (%s, %s)" in rendered
    assert "IS NOT NULL" in rendered
    assert "ST_GeomFromGeoJSON(%s)" in rendered
    assert "intersects clip multipolygon" in compiled.filter_summary
    assert "name ILIKE '%oak%'" in compiled.filter_summary


def test_http_middleware_rejects_bad_jwt_and_require_view_env(monkeypatch) -> None:
    import geolibre_server.app.main as main_module

    monkeypatch.setenv("GEOLIBRE_IDENTITY_JWT_SECRET", "top-secret")
    client = TestClient(app)
    res = client.get("/postgis/views", headers={"X-GeoLibre-Identity-Token": "not.a.jwt"})
    assert res.status_code == 401

    # Trusted headers are ignored by default when GEOLIBRE_TRUST_IDENTITY_HEADERS is unset
    monkeypatch.delenv("GEOLIBRE_IDENTITY_JWT_SECRET")
    ignored_hdr = client.get("/postgis/views", headers={"X-GeoLibre-User": "bad\x01user"})
    assert ignored_hdr.status_code == 200

    # When trusted header mode is enabled, malformed user headers return 400
    monkeypatch.setenv("GEOLIBRE_TRUST_IDENTITY_HEADERS", "1")
    bad_hdr = client.get("/postgis/views", headers={"X-GeoLibre-User": "bad\x01user"})
    assert bad_hdr.status_code == 400

    # Sidecar token gate runs before caller identity resolution (missing token -> 401, not 400)
    monkeypatch.setattr(main_module, "SIDECAR_TOKEN", "launch-secret")
    monkeypatch.setattr(main_module, "_SIDECAR_TOKEN_BYTES", b"launch-secret")
    missing_tok = client.get("/postgis/views", headers={"X-GeoLibre-User": "bad\x01user"})
    assert missing_tok.status_code == 401
    health_ok = client.get("/health", headers={"X-GeoLibre-User": "bad\x01user"})
    assert health_ok.status_code == 200

    monkeypatch.setenv("GEOLIBRE_POSTGIS_REQUIRE_VIEW", "1")
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view(None, schema_name="public", table="anything")
    assert exc.value.status_code == 403


@requires_psycopg
def test_supervisor_exempt_role_can_update_and_insert_on_own_features_view(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "reports-mine",
                "schema_name": "public",
                "table": "reports",
                "own_features_only": True,
                "creator_column": "created_by",
                "exempt_roles": ["supervisor"],
                "where": {"field": "status", "op": "neq", "value": "archived"},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    tok = set_current_caller(CallerIdentity(user="chief", roles=frozenset({"supervisor"})))
    try:
        conn = _FakePostgisConn(
            columns=[
                ("id", "integer"),
                ("title", "text"),
                ("status", "text"),
                ("created_by", "text"),
            ],
            existing_rows=[
                (1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Old", "open", "alice")
            ],
        )
        monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn)
        res = postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="reports",
                view_name="reports-mine",
                baseline_keys=[1],
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {
                                "id": 1,
                                "title": "Reviewed",
                                "status": "open",
                                "created_by": "alice",
                            },
                        },
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"title": "Supervisor Note", "status": "open"},
                        },
                    ],
                },
            )
        )
        assert res["updated"] == 1
        assert res["inserted"] == 1
        assert conn.committed is True
        # Exempt supervisor insert defaults creator_column to "chief"
        insert_calls = [item for item in conn.executed if item[0].startswith("INSERT INTO")]
        assert len(insert_calls) == 1
        assert "chief" in insert_calls[0][1]
    finally:
        reset_current_caller(tok)


def test_filter_summary_parenthesizes_root_or_when_combined() -> None:
    from geolibre_server.app.saved_views import build_view_filter_summary

    store = parse_saved_view_store(
        {
            "views": [
                {
                    "name": "or-only",
                    "schema_name": "public",
                    "table": "parcels",
                    "where": {
                        "op": "or",
                        "conditions": [
                            {"field": "county", "op": "eq", "value": "Knox"},
                            {"field": "county", "op": "eq", "value": "Blount"},
                        ],
                    },
                },
                {
                    "name": "or-plus-own",
                    "schema_name": "public",
                    "table": "parcels",
                    "own_features_only": True,
                    "where": {
                        "op": "or",
                        "conditions": [
                            {"field": "county", "op": "eq", "value": "Knox"},
                            {"field": "county", "op": "eq", "value": "Blount"},
                        ],
                    },
                },
            ]
        }
    )
    assert (
        build_view_filter_summary(store.views["or-only"]) == "county = 'Knox' OR county = 'Blount'"
    )
    assert build_view_filter_summary(store.views["or-plus-own"]) == (
        "(county = 'Knox' OR county = 'Blount') AND own features only (created_by = current user)"
    )


def test_allowed_roles_and_users_block_view_switching(monkeypatch) -> None:
    cfg = {
        "require_view_for_tables": ["public.parcels"],
        "views": [
            {
                "name": "parcels-public",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
            },
            {
                "name": "parcels-supervisors",
                "schema_name": "public",
                "table": "parcels",
                "allowed_roles": ["supervisor"],
                "allowed_users": ["auditor-1"],
            },
        ],
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    monkeypatch.setenv("GEOLIBRE_TRUST_IDENTITY_HEADERS", "1")
    client = TestClient(app)

    # Unauthenticated caller sees only public view; detail returns 404 (no enumeration)
    anon_list = client.get("/postgis/views")
    assert [v["name"] for v in anon_list.json()["views"]] == ["parcels-public"]
    assert client.get("/postgis/views/parcels-supervisors").status_code == 404
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view(
            "parcels-supervisors", schema_name="public", table="parcels", caller=None
        )
    assert exc.value.status_code == 401

    # Field editor cannot switch to supervisor view (detail returns 404, resolve returns 403)
    editor = CallerIdentity(user="alice", roles=frozenset({"field_editor"}))
    editor_list = client.get(
        "/postgis/views",
        headers={"X-GeoLibre-User": "alice", "X-GeoLibre-Roles": "field_editor"},
    )
    assert [v["name"] for v in editor_list.json()["views"]] == ["parcels-public"]
    assert (
        client.get(
            "/postgis/views/parcels-supervisors",
            headers={"X-GeoLibre-User": "alice", "X-GeoLibre-Roles": "field_editor"},
        ).status_code
        == 404
    )
    with pytest.raises(HTTPException) as exc:
        resolve_saved_view(
            "parcels-supervisors", schema_name="public", table="parcels", caller=editor
        )
    assert exc.value.status_code == 403

    # Supervisor role or explicitly listed user is authorized
    sup = CallerIdentity(user="chief", roles=frozenset({"supervisor"}))
    assert (
        resolve_saved_view("parcels-supervisors", schema_name="public", table="parcels", caller=sup)
        is not None
    )
    auditor = CallerIdentity(user="auditor-1", roles=frozenset())
    assert (
        resolve_saved_view(
            "parcels-supervisors", schema_name="public", table="parcels", caller=auditor
        )
        is not None
    )


@requires_psycopg
def test_spatial_view_binds_catalog_default_geometry_column(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "spatial-default",
                "schema_name": "public",
                "table": "parcels",
                "spatial_filter": {"bbox": [-84.2, 35.8, -83.7, 36.1]},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        geom_cols=[("alt_geom", 4326), ("geom", 4326)],
        read_rows=[('{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox")],
        existing_rows=[(1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox")],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn)

    # Requesting non-default geometry column is rejected on read and write
    with pytest.raises(HTTPException) as read_exc:
        postgis_read(
            PostgisReadRequest(
                connection="postgresql://ignored",
                table="parcels",
                geometry_column="geom",
                view_name="spatial-default",
            )
        )
    assert read_exc.value.status_code == 403

    with pytest.raises(HTTPException) as write_exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                geometry_column="geom",
                view_name="spatial-default",
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 1, "county": "Knox"},
                        }
                    ],
                },
            )
        )
    assert write_exc.value.status_code == 403

    # Matching catalog-default geometry column succeeds
    ok = postgis_read(
        PostgisReadRequest(
            connection="postgresql://ignored",
            table="parcels",
            geometry_column="alt_geom",
            view_name="spatial-default",
        )
    )
    assert ok["geometry_column"] == "alt_geom"


@requires_psycopg
def test_keyed_row_hash_hides_low_entropy_columns_and_detects_conflicts(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module
    from geolibre_server.app.db_common import row_state_hash

    cfg = {
        "views": [
            {
                "name": "public-cols",
                "schema_name": "public",
                "table": "parcels",
                "fields": ["id", "county"],
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    monkeypatch.setenv("GEOLIBRE_ROW_HASH_SECRET", "unit-test-hmac-secret")

    geom_json = '{"type":"Point","coordinates":[-83.9,35.95]}'
    read_conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text"), ("is_vip", "boolean")],
        read_rows=[(geom_json, 1, "Knox", True)],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: read_conn)
    res = postgis_read(
        PostgisReadRequest(
            connection="postgresql://ignored", table="parcels", view_name="public-cols"
        )
    )
    token = res["row_hashes"]["1"]
    unkeyed = row_state_hash(
        {"type": "Point", "coordinates": [-83.9, 35.95]},
        {"id": 1, "county": "Knox", "is_vip": True},
    )
    assert token.startswith("sv1:")
    assert token != unkeyed

    # Write with matching server-issued token succeeds
    write_ok_conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text"), ("is_vip", "boolean")],
        existing_rows=[(1, geom_json, 1, "Knox", True)],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: write_ok_conn)
    ok = postgis_write(
        PostgisWriteRequest(
            connection="postgresql://ignored",
            table="parcels",
            view_name="public-cols",
            baseline_keys=[1],
            expected_row_hashes={"1": token},
            geojson={
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "id": 1,
                        "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                        "properties": {"id": 1, "county": "Blount"},
                    }
                ],
            },
        )
    )
    assert ok["updated"] == 1

    # Changing hidden column invalidates keyed token -> HTTP 409
    write_conflict_conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text"), ("is_vip", "boolean")],
        existing_rows=[(1, geom_json, 1, "Knox", False)],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: write_conflict_conn)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="public-cols",
                baseline_keys=[1],
                expected_row_hashes={"1": token},
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 1, "county": "Blount"},
                        }
                    ],
                },
            )
        )
    assert exc.value.status_code == 409


@requires_psycopg
def test_baseline_delete_disappearing_from_view_raises_409(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "knox-editable",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    # Row 5 moved out of the view before save, so filtered existing_rows is empty
    conn = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="knox-editable",
                baseline_keys=[5],
                expected_row_hashes={"5": "stale-hash"},
                geojson={"type": "FeatureCollection", "features": []},
            )
        )
    assert exc.value.status_code == 409


@requires_psycopg
def test_native_bytea_pk_verification_and_missing_row_fail_closed(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "knox-only",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))
    bytea_pk = b"\xde\xad\xbe\xef"

    # 1) Native bytea PK passed directly (no ::text cast) to verification query
    conn_ok = _FakePostgisConn(
        columns=[("id", "bytea"), ("county", "text")],
        existing_rows=[],
        next_insert_id=bytea_pk,
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_ok)
    res = postgis_write(
        PostgisWriteRequest(
            connection="postgresql://ignored",
            table="parcels",
            view_name="knox-only",
            geojson={
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                        "properties": {"county": "Knox"},
                    }
                ],
            },
        )
    )
    assert res["inserted"] == 1
    verify_calls = [item for item in conn_ok.executed if "COALESCE(" in item[0]]
    assert len(verify_calls) == 1
    assert "::text" not in verify_calls[0][0]
    assert verify_calls[0][1][-1] == [bytea_pk]

    # 2) Missing verification row fails closed with HTTP 403 and rollback
    conn_missing = _FakePostgisConn(
        columns=[("id", "bytea"), ("county", "text")],
        existing_rows=[],
        next_insert_id=bytea_pk,
        missing_verified_keys=[bytea_pk],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_missing)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="knox-only",
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"county": "Knox"},
                        }
                    ],
                },
            )
        )
    assert exc.value.status_code == 403
    assert conn_missing.rolled_back is True
    assert conn_missing.committed is False


@requires_psycopg
def test_unhashed_delete_moved_outside_view_rolls_back_with_403(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    cfg = {
        "views": [
            {
                "name": "knox-editable",
                "schema_name": "public",
                "table": "parcels",
                "where": {"field": "county", "op": "eq", "value": "Knox"},
            }
        ]
    }
    monkeypatch.setenv(SAVED_VIEWS_JSON_ENV, json.dumps(cfg))

    # Row 3 moved outside the view between read and DELETE: rowcount=0, row still exists -> 403
    conn_moved = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[
            (1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox"),
            (3, '{"type":"Point","coordinates":[-83.9,35.95]}', 3, "Knox"),
        ],
        delete_rowcount=0,
        outside_keys=[3],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_moved)
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection="postgresql://ignored",
                table="parcels",
                view_name="knox-editable",
                baseline_keys=[1, 3],
                geojson={
                    "type": "FeatureCollection",
                    "features": [
                        {
                            "type": "Feature",
                            "id": 1,
                            "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                            "properties": {"id": 1, "county": "Knox"},
                        }
                    ],
                },
            )
        )
    assert exc.value.status_code == 403
    assert conn_moved.rolled_back is True
    assert conn_moved.committed is False

    # Row 3 already deleted by another writer: rowcount=0, row no longer exists -> commits cleanly
    conn_gone = _FakePostgisConn(
        columns=[("id", "integer"), ("county", "text")],
        existing_rows=[
            (1, '{"type":"Point","coordinates":[-83.9,35.95]}', 1, "Knox"),
            (3, '{"type":"Point","coordinates":[-83.9,35.95]}', 3, "Knox"),
        ],
        delete_rowcount=0,
        outside_keys=[],
    )
    monkeypatch.setattr(postgis_module, "_connect", lambda _dsn: conn_gone)
    res = postgis_write(
        PostgisWriteRequest(
            connection="postgresql://ignored",
            table="parcels",
            view_name="knox-editable",
            baseline_keys=[1, 3],
            geojson={
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "id": 1,
                        "geometry": {"type": "Point", "coordinates": [-83.9, 35.95]},
                        "properties": {"id": 1, "county": "Knox"},
                    }
                ],
            },
        )
    )
    assert res["deleted"] == 0
    assert conn_gone.committed is True
