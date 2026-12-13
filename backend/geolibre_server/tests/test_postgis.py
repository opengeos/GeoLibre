"""Tests for the PostGIS editable-layer endpoints (issue #1070 phase 2).

Two tiers:

- Validation and status tests that need only psycopg installed (no server).
- Live round-trip tests against a real PostGIS database, enabled by setting
  ``GEOLIBRE_TEST_POSTGIS_DSN`` to a connection string with rights to create
  and drop tables and allowing its host with ``GEOLIBRE_POSTGIS_HOSTS``.
  Without it they skip, mirroring how the other optional engines
  (geopandas/rasterio/sedona) gate their suites.
"""

from __future__ import annotations

import os

import pytest
from fastapi import HTTPException

from geolibre_server.app.postgis import (
    PostgisReadRequest,
    PostgisTablesRequest,
    PostgisWriteRequest,
    _validate_postgis_target,
    postgis_read,
    postgis_status,
    postgis_tables,
    postgis_write,
)

try:
    import psycopg

    HAS_PSYCOPG = True
except Exception:  # pragma: no cover - depends on the optional extra
    HAS_PSYCOPG = False

requires_psycopg = pytest.mark.skipif(
    not HAS_PSYCOPG, reason="psycopg optional extra not installed"
)

LIVE_DSN = os.environ.get("GEOLIBRE_TEST_POSTGIS_DSN", "")

requires_live_postgis = pytest.mark.skipif(
    not (HAS_PSYCOPG and LIVE_DSN),
    reason="GEOLIBRE_TEST_POSTGIS_DSN not set",
)


@pytest.fixture(autouse=True)
def _default_feature_cap(monkeypatch):
    """Pin the default editable-layer cap so a value exported in the shell cannot leak in."""
    monkeypatch.delenv("GEOLIBRE_DB_MAX_FEATURES", raising=False)


TABLE = "geolibre_writeback_test"
NO_PK_TABLE = "geolibre_writeback_nopk"


def _collection(features: list[dict]) -> dict:
    return {"type": "FeatureCollection", "features": features}


def _point(lon: float, lat: float) -> dict:
    return {"type": "Point", "coordinates": [lon, lat]}


def test_status_reports_availability() -> None:
    result = postgis_status()
    assert result["available"] is HAS_PSYCOPG
    assert "message" in result


def test_postgis_wildcard_lifts_the_restriction(monkeypatch) -> None:
    """``*`` (what the desktop app passes its own sidecar) allows any DSN."""
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "*")
    for conninfo in (
        {"host": "anything.internal", "port": "5432"},
        {"host": "/var/run/postgresql"},
        {"service": "production"},
        {},
    ):
        assert _validate_postgis_target(conninfo) is None


def test_postgis_access_is_disabled_without_allowlist(monkeypatch) -> None:
    monkeypatch.delenv("GEOLIBRE_POSTGIS_HOSTS", raising=False)
    with pytest.raises(HTTPException) as exc:
        _validate_postgis_target({"host": "db.example"})
    assert exc.value.status_code == 403


def test_postgis_allowlist_rejects_unlisted_and_wrong_port(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "db.example:5433")
    for conninfo in (
        {"host": "internal.example", "port": "5433"},
        {"host": "db.example", "port": "5432"},
    ):
        with pytest.raises(HTTPException) as exc:
            _validate_postgis_target(conninfo)
        assert exc.value.status_code == 403


def test_postgis_allowlist_validates_every_failover_host(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "db-a.example:5432,db-b.example:5433")
    assert _validate_postgis_target({"host": "db-a.example,db-b.example", "port": "5432,5433"}) == (
        "db-a.example,db-b.example",
        "5432,5433",
    )
    # libpq reads an empty port item as that host's default port.
    assert _validate_postgis_target({"host": "db-a.example,db-b.example", "port": ",5433"}) == (
        "db-a.example,db-b.example",
        "5432,5433",
    )
    with pytest.raises(HTTPException) as exc:
        _validate_postgis_target({"host": "db-a.example,metadata.internal", "port": "5432"})
    assert exc.value.status_code == 403


def test_postgis_host_list_whitespace_is_not_passed_to_libpq(monkeypatch) -> None:
    """A quoted multi-host DSN can carry spacing libpq would read as the name."""
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "db-a.example,db-b.example")
    assert _validate_postgis_target(
        {"host": "db-a.example, db-b.example", "port": "5432, 5433"}
    ) == (
        "db-a.example,db-b.example",
        "5432,5433",
    )


def test_postgis_allowlist_matches_dsn_host_case_insensitively(monkeypatch) -> None:
    """Comparison normalizes the DSN host too, not just the allowlist entry."""
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "db.example")
    # The host is returned as written: libpq resolves case and the DNS root dot.
    assert _validate_postgis_target({"host": "DB.EXAMPLE."}) == ("DB.EXAMPLE.", "5432")


def test_postgis_malformed_allowlist_is_a_server_error(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "db.example:99999")
    with pytest.raises(HTTPException) as exc:
        _validate_postgis_target({"host": "db.example"})
    assert exc.value.status_code == 500


def test_postgis_allowlist_rejects_indirect_destinations(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "localhost")
    for conninfo in (
        {},
        {"host": "/var/run/postgresql"},
        {"service": "production"},
        {"host": "localhost", "hostaddr": "169.254.169.254"},
    ):
        with pytest.raises(HTTPException) as exc:
            _validate_postgis_target(conninfo)
        assert exc.value.status_code == 400


@requires_psycopg
def test_nested_dbname_cannot_redirect_the_connection(monkeypatch) -> None:
    """A conninfo-shaped ``dbname`` must not move the connection off its host.

    libpq re-parses a ``dbname`` that looks like a connection string only on
    its keyword/value array path (``expand_dbname``); psycopg hands the DSN to
    ``PQconnectStart`` as a *string*, whose parser leaves the value literal. If
    a psycopg upgrade ever switched paths, a nested ``dbname`` would become a
    way past the allowlist, so the behavior is pinned here: the attempt must
    still land on the validated loopback host, never on the embedded one.
    """
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "127.0.0.1:1")
    request = PostgisTablesRequest(
        connection="host=127.0.0.1 port=1 dbname='host=192.0.2.9 port=5432 dbname=real'",
    )
    with pytest.raises(HTTPException) as exc:
        postgis_tables(request)
    # Port 1 on loopback refuses the connection: unreachable, reported as 503.
    assert exc.value.status_code == 503
    assert "192.0.2.9" not in str(exc.value.detail)


@requires_psycopg
def test_empty_connection_rejected() -> None:
    with pytest.raises(HTTPException) as exc:
        postgis_tables(PostgisTablesRequest(connection="   "))
    assert exc.value.status_code == 400


@requires_psycopg
def test_connect_failure_does_not_leak_password(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "127.0.0.1:1")
    request = PostgisReadRequest(
        connection="postgresql://alice:sekretpw@127.0.0.1:1/nope",
        table="whatever",
    )
    with pytest.raises(HTTPException) as exc:
        postgis_read(request)
    # Nothing listens on port 1: the server is unreachable, not refusing.
    assert exc.value.status_code == 503
    assert "sekretpw" not in str(exc.value.detail)


@requires_psycopg
def test_connect_refusal_by_the_server_stays_a_client_error(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    def refuse(*_args, **_kwargs):
        # A server with a localized lc_messages translates its own wording.
        raise psycopg.OperationalError(
            'connection failed: connection to server at "db", port 5432 failed: '
            'FATAL:  Passwort-Authentifizierung für Benutzer "alice" fehlgeschlagen'
        )

    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "*")
    monkeypatch.setattr(postgis_module._import_psycopg(), "connect", refuse)
    with pytest.raises(HTTPException) as exc:
        postgis_read(PostgisReadRequest(connection="postgresql://alice@db/x", table="t"))
    assert exc.value.status_code == 400


@requires_psycopg
def test_write_still_refuses_an_empty_direct_save() -> None:
    # No hashes (the direct save), or a hash missing for one deleted row.
    for hashes in (None, {"1": "a"}):
        request = PostgisWriteRequest(
            connection="postgresql://localhost/ignored",
            table=TABLE,
            geojson=_collection([]),
            baseline_keys=[1, 2],
            expected_row_hashes=hashes,
        )
        with pytest.raises(HTTPException) as exc:
            postgis_write(request)
        assert exc.value.status_code == 400


def test_server_not_ready_is_retryable() -> None:
    from geolibre_server.app.postgis import _is_transport_failure

    assert _is_transport_failure("FATAL:  the database system is starting up")
    assert _is_transport_failure("FATAL:  sorry, too many clients already")
    assert _is_transport_failure(
        'connection to server on socket "/run/postgresql/.s.PGSQL.5432" failed: '
        "No such file or directory\n\tIs the server running locally and accepting "
        "connections on that socket?"
    )
    assert not _is_transport_failure('FATAL:  password authentication failed for user "a"')


@requires_psycopg
def test_write_allows_a_delete_only_change_set(monkeypatch) -> None:
    import geolibre_server.app.postgis as postgis_module

    reached: list[str] = []

    def connect(*_args, **_kwargs):
        reached.append("connect")
        raise psycopg.OperationalError("connection failed: timeout expired")

    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "*")
    monkeypatch.setattr(postgis_module._import_psycopg(), "connect", connect)
    request = PostgisWriteRequest(
        connection="postgresql://alice@db/x",
        table=TABLE,
        geojson=_collection([]),
        baseline_keys=[1, 2],
        expected_row_hashes={"1": "a", "2": "b"},
    )
    with pytest.raises(HTTPException) as exc:
        postgis_write(request)
    # Validation let the empty payload through to the connection attempt.
    assert reached == ["connect"]
    assert exc.value.status_code == 503


@requires_psycopg
def test_write_requires_features() -> None:
    request = PostgisWriteRequest(
        connection="postgresql://localhost/ignored",
        table=TABLE,
        geojson=_collection([]),
    )
    with pytest.raises(HTTPException) as exc:
        postgis_write(request)
    assert exc.value.status_code == 400


@requires_psycopg
def test_write_rejects_oversized_payloads(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", "2")
    feature = {"type": "Feature", "properties": {}, "geometry": _point(0, 0)}
    request = PostgisWriteRequest(
        connection="postgresql://localhost/ignored",
        table=TABLE,
        geojson=_collection([feature] * 3),
    )
    with pytest.raises(HTTPException) as exc:
        postgis_write(request)
    assert exc.value.status_code == 413
    assert "GEOLIBRE_DB_MAX_FEATURES" in exc.value.detail


def test_write_request_capabilities_parsing() -> None:
    req = PostgisWriteRequest(
        connection="postgresql://localhost/db",
        table="roads",
        geojson=_collection([{"type": "Feature", "properties": {}, "geometry": _point(0, 0)}]),
        capabilities={"update": False, "create": True, "delete": False},
    )
    assert req.capabilities == {"update": False, "create": True, "delete": False}


# --- Live round-trip tests ---------------------------------------------------


@pytest.fixture()
def live_table():
    """(Re)create the test tables with real city rows in EPSG:3857."""
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {TABLE}")
            cur.execute(f"DROP TABLE IF EXISTS {NO_PK_TABLE}")
            cur.execute(
                f"""
                CREATE TABLE {TABLE} (
                    gid integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                    name text NOT NULL,
                    population integer,
                    geom geometry(Point, 3857)
                )
                """
            )
            # Knoxville, Memphis, Nashville (lon/lat), stored projected.
            for name, population, lon, lat in [
                ("Knoxville", 190740, -83.9207, 35.9606),
                ("Memphis", 633104, -90.0490, 35.1495),
                ("Nashville", 689447, -86.7816, 36.1627),
            ]:
                cur.execute(
                    f"""
                    INSERT INTO {TABLE} (name, population, geom)
                    VALUES (%s, %s,
                            ST_Transform(ST_SetSRID(ST_MakePoint(%s, %s), 4326), 3857))
                    """,
                    (name, population, lon, lat),
                )
            cur.execute(
                f"""
                CREATE TABLE {NO_PK_TABLE} (
                    name text,
                    geom geometry(Point, 4326)
                )
                """
            )
            cur.execute(
                f"INSERT INTO {NO_PK_TABLE} (name, geom) "
                "VALUES ('x', ST_SetSRID(ST_MakePoint(0, 0), 4326))"
            )
        conn.commit()
    yield
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {TABLE}")
            cur.execute(f"DROP TABLE IF EXISTS {NO_PK_TABLE}")
        conn.commit()


def _rows(query: str, params: tuple = ()) -> list[tuple]:
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(query, params)
            return cur.fetchall()


@requires_live_postgis
def test_tables_lists_spatial_tables(live_table) -> None:
    result = postgis_tables(PostgisTablesRequest(connection=LIVE_DSN))
    by_name = {entry["table"]: entry for entry in result["tables"]}
    assert by_name[TABLE]["primary_key"] == "gid"
    assert by_name[TABLE]["srid"] == 3857
    assert by_name[TABLE]["geometry_column"] == "geom"
    assert by_name[NO_PK_TABLE]["primary_key"] is None


@requires_live_postgis
def test_read_returns_wgs84_with_primary_key(live_table) -> None:
    result = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    assert result["srid"] == 3857
    assert result["primary_key"] == "gid"
    assert result["feature_count"] == 3
    features = result["geojson"]["features"]
    knox = next(f for f in features if f["properties"]["name"] == "Knoxville")
    lon, lat = knox["geometry"]["coordinates"]
    # Transformed back to lon/lat despite the projected source table.
    assert lon == pytest.approx(-83.9207, abs=1e-4)
    assert lat == pytest.approx(35.9606, abs=1e-4)
    assert knox["id"] == knox["properties"]["gid"]


@requires_live_postgis
def test_read_drops_excluded_fields(live_table) -> None:
    result = postgis_read(
        PostgisReadRequest(
            connection=LIVE_DSN, table=TABLE, excluded_fields=["population", "name", "gid"]
        )
    )
    features = result["geojson"]["features"]
    assert len(features) == 3
    knox = features[0]
    assert "population" not in knox["properties"]
    assert "name" not in knox["properties"]
    assert "gid" not in knox["properties"]
    # The geometry and id must still be populated correctly.
    assert "geometry" in knox
    assert "id" in knox


@requires_live_postgis
def test_read_unknown_table_404(live_table) -> None:
    with pytest.raises(HTTPException) as exc:
        postgis_read(PostgisReadRequest(connection=LIVE_DSN, table="no_such"))
    assert exc.value.status_code == 404


@requires_live_postgis
def test_write_updates_inserts_and_deletes(live_table) -> None:
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    knox = next(f for f in features if f["properties"]["name"] == "Knoxville")
    memphis = next(f for f in features if f["properties"]["name"] == "Memphis")

    # Update Knoxville's attributes and move its point; drop Memphis; add a new
    # city without a primary key (exercises the identity default).
    knox["properties"]["population"] = 200000
    knox["geometry"] = _point(-84.0, 36.0)
    chattanooga = {
        "type": "Feature",
        "properties": {"name": "Chattanooga", "population": 181099},
        "geometry": _point(-85.3097, 35.0456),
    }
    edited = [f for f in features if f is not memphis] + [chattanooga]

    result = postgis_write(
        PostgisWriteRequest(connection=LIVE_DSN, table=TABLE, geojson=_collection(edited))
    )
    # Only the actually-edited row is rewritten; the untouched one is skipped.
    assert result["updated"] == 1
    assert result["inserted"] == 1
    assert result["deleted"] == 1

    rows = _rows(
        f"SELECT name, population, ST_SRID(geom), "
        f"ST_X(ST_Transform(geom, 4326)) FROM {TABLE} ORDER BY name"
    )
    names = [row[0] for row in rows]
    assert names == ["Chattanooga", "Knoxville", "Nashville"]
    by_name = {row[0]: row for row in rows}
    assert by_name["Knoxville"][1] == 200000
    # The source table keeps its projected SRID and gets the moved point back.
    assert by_name["Knoxville"][2] == 3857
    assert by_name["Knoxville"][3] == pytest.approx(-84.0, abs=1e-6)
    # The identity key survived the update and advanced for the insert.
    knox_gid = _rows(f"SELECT gid FROM {TABLE} WHERE name = 'Knoxville'")[0][0]
    assert knox_gid == knox["properties"]["gid"]


@requires_live_postgis
def test_write_skips_unchanged_rows(live_table) -> None:
    """Saving an untouched layer must not rewrite (or delete) any row."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    result = postgis_write(
        PostgisWriteRequest(connection=LIVE_DSN, table=TABLE, geojson=read["geojson"])
    )
    assert result["updated"] == 0
    assert result["inserted"] == 0
    assert result["deleted"] == 0


@requires_live_postgis
def test_write_reports_skipped_columns(live_table) -> None:
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    features[0]["properties"]["added_in_editor"] = "not a column"
    result = postgis_write(
        PostgisWriteRequest(connection=LIVE_DSN, table=TABLE, geojson=_collection(features))
    )
    assert any("added_in_editor" in message for message in result["messages"])
    # Also exposed structurally so clients can build a translated warning.
    assert result["skipped_fields"] == ["added_in_editor"]


@requires_live_postgis
def test_write_rolls_back_on_failure(live_table) -> None:
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    # First feature is a valid update, second violates NOT NULL on name: the
    # whole commit must roll back, leaving all three original rows intact.
    features[0]["properties"]["population"] = 1
    features[1]["properties"]["name"] = None
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(connection=LIVE_DSN, table=TABLE, geojson=_collection(features))
        )
    assert exc.value.status_code == 400
    rows = _rows(f"SELECT name, population FROM {TABLE} ORDER BY name")
    assert [row[0] for row in rows] == ["Knoxville", "Memphis", "Nashville"]
    assert all(row[1] not in (1, None) for row in rows)


@requires_live_postgis
def test_write_null_pk_property_falls_back_to_feature_id(live_table) -> None:
    """A nulled primary-key property must not turn an update into an insert."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    features[0]["properties"]["gid"] = None  # feature["id"] still carries the key
    result = postgis_write(
        PostgisWriteRequest(connection=LIVE_DSN, table=TABLE, geojson=_collection(features))
    )
    # Matched as updates (none inserted or deleted); the key column itself is
    # never written, so no row values changed and all three are skipped.
    assert result["inserted"] == 0
    assert result["deleted"] == 0
    assert result["updated"] == 0
    assert _rows(f"SELECT count(*) FROM {TABLE}")[0][0] == 3


@requires_live_postgis
def test_write_keyless_insert_needs_pk_default(live_table) -> None:
    """Fail fast when the key column cannot generate a value for an insert."""
    table = "geolibre_writeback_nodefault"
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {table}")
            cur.execute(
                f"""
                CREATE TABLE {table} (
                    gid integer PRIMARY KEY,
                    name text,
                    geom geometry(Point, 4326)
                )
                """
            )
        conn.commit()
    try:
        feature = {
            "type": "Feature",
            "properties": {"name": "keyless"},
            "geometry": _point(0, 0),
        }
        with pytest.raises(HTTPException) as exc:
            postgis_write(
                PostgisWriteRequest(
                    connection=LIVE_DSN,
                    table=table,
                    geojson=_collection([feature]),
                )
            )
        assert exc.value.status_code == 400
        assert "default or identity" in str(exc.value.detail)
    finally:
        with psycopg.connect(LIVE_DSN) as conn:
            with conn.cursor() as cur:
                cur.execute(f"DROP TABLE IF EXISTS {table}")
            conn.commit()


@requires_live_postgis
def test_read_excludes_secondary_geometry_columns(live_table) -> None:
    """A requested geometry is loaded while the others stay out of attributes."""
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"ALTER TABLE {TABLE} ADD COLUMN geom2 geometry(Point, 4326)")
            cur.execute(f"UPDATE {TABLE} SET geom2 = ST_Translate(ST_Transform(geom, 4326), 10, 0)")
        conn.commit()
    read = postgis_read(
        PostgisReadRequest(
            connection=LIVE_DSN,
            table=TABLE,
            geometry_column="geom2",
        )
    )
    assert read["geometry_column"] == "geom2"
    properties = read["geojson"]["features"][0]["properties"]
    assert "geom2" not in properties
    assert "geom" not in properties
    # The selected secondary geometry is the translated lon/lat point, not the
    # alphabetically first column.
    source_lon = _rows(f"SELECT ST_X(ST_Transform(geom, 4326)) FROM {TABLE} ORDER BY gid LIMIT 1")[
        0
    ][0]
    assert read["geojson"]["features"][0]["geometry"]["coordinates"][0] == pytest.approx(
        source_lon + 10
    )
    edited = read["geojson"]["features"][0]
    edited_id = edited["id"]
    original_primary = _rows(f"SELECT ST_AsEWKT(geom) FROM {TABLE} WHERE gid = %s", (edited_id,))[
        0
    ][0]
    edited["geometry"] = _point(42, 43)
    # Write-back updates the selected geometry and leaves the other registered
    # geometry column untouched.
    postgis_write(
        PostgisWriteRequest(
            connection=LIVE_DSN,
            table=TABLE,
            geometry_column="geom2",
            geojson=read["geojson"],
        )
    )
    assert _rows(f"SELECT count(*) FROM {TABLE} WHERE geom2 IS NOT NULL")[0][0] == 3
    written = _rows(
        f"SELECT ST_X(geom2), ST_Y(geom2), ST_AsEWKT(geom) FROM {TABLE} WHERE gid = %s",
        (edited_id,),
    )[0]
    assert written[:2] == pytest.approx((42, 43))
    assert written[2] == original_primary


@requires_live_postgis
def test_multi_geometry_omitted_column_uses_first(live_table) -> None:
    """Omitted read and write selectors consistently use the first geometry."""
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"ALTER TABLE {TABLE} ADD COLUMN geom2 geometry(Point, 4326)")
            cur.execute(f"UPDATE {TABLE} SET geom2 = ST_Translate(ST_Transform(geom, 4326), 10, 0)")
        conn.commit()

    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    assert read["geometry_column"] == "geom"
    edited = read["geojson"]["features"][0]
    edited_id = edited["id"]
    original_secondary = _rows(
        f"SELECT ST_AsEWKT(geom2) FROM {TABLE} WHERE gid = %s", (edited_id,)
    )[0][0]
    edited["geometry"] = _point(41, 42)

    postgis_write(
        PostgisWriteRequest(
            connection=LIVE_DSN,
            table=TABLE,
            geojson=read["geojson"],
        )
    )
    written = _rows(
        f"SELECT ST_X(ST_Transform(geom, 4326)), "
        f"ST_Y(ST_Transform(geom, 4326)), ST_AsEWKT(geom2) "
        f"FROM {TABLE} WHERE gid = %s",
        (edited_id,),
    )[0]
    assert written[:2] == pytest.approx((41, 42))
    assert written[2] == original_secondary


@requires_live_postgis
@pytest.mark.parametrize("geometry_column", ["not_a_geometry", ""])
def test_read_rejects_unknown_geometry_column(live_table, geometry_column: str) -> None:
    with pytest.raises(HTTPException) as exc:
        postgis_read(
            PostgisReadRequest(
                connection=LIVE_DSN,
                table=TABLE,
                geometry_column=geometry_column,
            )
        )
    assert exc.value.status_code == 400
    assert "Geometry column not found" in str(exc.value.detail)


@requires_live_postgis
def test_write_diffs_correctly_with_uuid_primary_key(live_table) -> None:
    """Non-integer keys must diff by value, not delete-and-recreate rows."""
    table = "geolibre_writeback_uuid"
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {table}")
            cur.execute(
                f"""
                CREATE TABLE {table} (
                    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                    name text,
                    geom geometry(Point, 4326)
                )
                """
            )
            for name, lon in [("a", 0.0), ("b", 1.0)]:
                cur.execute(
                    f"INSERT INTO {table} (name, geom) "
                    "VALUES (%s, ST_SetSRID(ST_MakePoint(%s, 0), 4326))",
                    (name, lon),
                )
        conn.commit()
    try:
        read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=table))
        features = read["geojson"]["features"]
        original_ids = sorted(f["properties"]["id"] for f in features)
        features[0]["properties"]["name"] = "a-edited"
        result = postgis_write(
            PostgisWriteRequest(connection=LIVE_DSN, table=table, geojson=_collection(features))
        )
        # A str-vs-UUID mismatch would report 0 updated, 2 inserted, 2 deleted.
        assert result["updated"] == 1  # the edited row; the untouched one skips
        assert result["inserted"] == 0
        assert result["deleted"] == 0
        rows = _rows(f"SELECT id::text, name FROM {table} ORDER BY id::text")
        assert [row[0] for row in rows] == original_ids
        assert "a-edited" in {row[1] for row in rows}
    finally:
        with psycopg.connect(LIVE_DSN) as conn:
            with conn.cursor() as cur:
                cur.execute(f"DROP TABLE IF EXISTS {table}")
            conn.commit()


@requires_live_postgis
def test_partial_change_set_deletes_only_listed_rows(live_table) -> None:
    """The offline edit outbox sends only changed rows with a delete-only baseline."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    doomed = features[0]["properties"]["gid"]
    result = postgis_write(
        PostgisWriteRequest(
            connection=LIVE_DSN,
            table=TABLE,
            geojson=_collection([]),
            baseline_keys=[doomed],
            expected_row_hashes={str(doomed): read["row_hashes"][str(doomed)]},
        )
    )
    assert result["deleted"] == 1
    remaining = {row[0] for row in _rows(f"SELECT gid FROM {TABLE}")}
    # Rows absent from the (empty) payload but not in the baseline survive.
    assert remaining == {f["properties"]["gid"] for f in features[1:]}


@requires_live_postgis
def test_stale_row_hash_rolls_back_the_change_set(live_table) -> None:
    """A row changed since the read fails the whole write with 409."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    first, second = read["geojson"]["features"][:2]
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"UPDATE {TABLE} SET name = 'Theirs' WHERE gid = %s",
                (first["properties"]["gid"],),
            )
        conn.commit()
    mine_first = {**first, "properties": {**first["properties"], "name": "Mine"}}
    mine_second = {**second, "properties": {**second["properties"], "name": "Mine too"}}
    keys = [str(f["properties"]["gid"]) for f in (first, second)]
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=TABLE,
                geojson=_collection([mine_first, mine_second]),
                baseline_keys=[],
                expected_row_hashes={key: read["row_hashes"][key] for key in keys},
            )
        )
    assert exc.value.status_code == 409
    names = {row[0] for row in _rows(f"SELECT name FROM {TABLE}")}
    assert "Theirs" in names
    assert "Mine too" not in names


@requires_live_postgis
def test_write_baseline_keys_protect_concurrent_inserts(live_table) -> None:
    """Deletions are scoped to the session baseline when one is provided."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    baseline = [f["properties"]["gid"] for f in features]

    # Another session inserts a row between the read and the save.
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"INSERT INTO {TABLE} (name, population, geom) VALUES "
                "('Concurrent', 1, ST_Transform("
                "ST_SetSRID(ST_MakePoint(-80, 35), 4326), 3857))"
            )
        conn.commit()

    # This session deletes one of its own rows and saves with its baseline.
    edited = features[1:]
    result = postgis_write(
        PostgisWriteRequest(
            connection=LIVE_DSN,
            table=TABLE,
            geojson=_collection(edited),
            baseline_keys=baseline,
        )
    )
    assert result["deleted"] == 1
    names = {row[0] for row in _rows(f"SELECT name FROM {TABLE}")}
    # The session's own deletion applied; the concurrent insert survived.
    assert features[0]["properties"]["name"] not in names
    assert "Concurrent" in names


@requires_live_postgis
def test_write_explicit_key_insert_overrides_always_identity(live_table) -> None:
    """A client-assigned key that matches no row must insert, not error out."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    stray = {
        "type": "Feature",
        "properties": {"name": "Stray", "population": 1, "gid": 9999},
        "geometry": _point(-84.5, 35.5),
    }
    result = postgis_write(
        PostgisWriteRequest(
            connection=LIVE_DSN,
            table=TABLE,
            geojson=_collection(features + [stray]),
        )
    )
    assert result["inserted"] == 1
    # GENERATED ALWAYS AS IDENTITY accepted the explicit key via the override.
    assert _rows(f"SELECT name FROM {TABLE} WHERE gid = 9999") == [("Stray",)]


@requires_live_postgis
def test_read_reaches_past_the_geoprocessing_cap(live_table) -> None:
    """Editable reads are not bound by the 50k geoprocessing payload cap (#3270)."""
    from geolibre_server import vector_ops

    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""
                INSERT INTO {TABLE} (name, population, geom)
                SELECT 'grid', g,
                       ST_Transform(ST_SetSRID(ST_MakePoint(g %% 360 - 180, 0), 4326), 3857)
                FROM generate_series(1, %s) AS g
                """,
                (vector_ops.MAX_FEATURES,),
            )
        conn.commit()
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    assert read["feature_count"] == vector_ops.MAX_FEATURES + 3


@requires_live_postgis
def test_read_rejects_tables_beyond_feature_cap(live_table, monkeypatch) -> None:
    """A table over the cap is refused with a message naming the way out."""
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", "2")
    with pytest.raises(HTTPException) as exc:
        postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    assert exc.value.status_code == 413
    assert "2-feature limit" in exc.value.detail
    assert "vector tiles" in exc.value.detail
    assert "GEOLIBRE_DB_MAX_FEATURES" in exc.value.detail
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", "3")
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    assert read["feature_count"] == 3


@requires_live_postgis
def test_write_rejects_tables_beyond_feature_cap(live_table, monkeypatch) -> None:
    """The key-set diff refuses tables larger than the editable-layer cap."""
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", "2")
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=TABLE,
                geojson=_collection(read["geojson"]["features"][:2]),
            )
        )
    assert exc.value.status_code == 413
    # Nothing was written: the three original rows are intact.
    assert _rows(f"SELECT count(*) FROM {TABLE}")[0][0] == 3


@requires_live_postgis
def test_native_array_and_jsonb_columns_round_trip(live_table) -> None:
    """text[] binds as an array and jsonb as JSON on write-back."""
    table = "geolibre_writeback_arrays"
    with psycopg.connect(LIVE_DSN) as conn:
        with conn.cursor() as cur:
            cur.execute(f"DROP TABLE IF EXISTS {table}")
            cur.execute(
                f"""
                CREATE TABLE {table} (
                    gid integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                    tags text[],
                    attrs jsonb,
                    geom geometry(Point, 4326)
                )
                """
            )
            cur.execute(
                f"INSERT INTO {table} (tags, attrs, geom) VALUES "
                "(%s, %s, ST_SetSRID(ST_MakePoint(0, 0), 4326))",
                (["a", "b"], '{"k": 1}'),
            )
        conn.commit()
    try:
        read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=table))
        properties = read["geojson"]["features"][0]["properties"]
        assert properties["tags"] == ["a", "b"]
        assert properties["attrs"] == {"k": 1}
        properties["tags"] = ["a", "b", "c"]
        properties["attrs"] = {"k": 2}
        result = postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=table,
                geojson=read["geojson"],
            )
        )
        assert result["updated"] == 1
        rows = _rows(f"SELECT tags[3], attrs->>'k', pg_typeof(tags)::text FROM {table}")
        assert rows == [("c", "2", "text[]")]
    finally:
        with psycopg.connect(LIVE_DSN) as conn:
            with conn.cursor() as cur:
                cur.execute(f"DROP TABLE IF EXISTS {table}")
            conn.commit()


@requires_live_postgis
def test_write_requires_single_column_primary_key(live_table) -> None:
    feature = {
        "type": "Feature",
        "properties": {"name": "y"},
        "geometry": _point(1, 1),
    }
    with pytest.raises(HTTPException) as exc:
        postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=NO_PK_TABLE,
                geojson=_collection([feature]),
            )
        )
    assert exc.value.status_code == 400
    assert "primary key" in str(exc.value.detail)


@requires_live_postgis
def test_write_enforces_layer_capabilities(live_table) -> None:
    read = postgis_read(PostgisReadRequest(connection=LIVE_DSN, table=TABLE))
    features = read["geojson"]["features"]
    knox = next(f for f in features if f["properties"]["name"] == "Knoxville")

    # 1. Update rejected when update capability is False
    knox_modified = [dict(f) for f in features]
    knox_mod_target = next(f for f in knox_modified if f["properties"]["name"] == "Knoxville")
    knox_mod_target["properties"] = dict(knox_mod_target["properties"])
    knox_mod_target["properties"]["population"] = 999999

    with pytest.raises(HTTPException) as exc_update:
        postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=TABLE,
                geojson=_collection(knox_modified),
                capabilities={"update": False},
            )
        )
    assert exc_update.value.status_code == 403
    assert "updates" in str(exc_update.value.detail)

    # 2. Insert rejected when create capability is False
    new_city = {
        "type": "Feature",
        "properties": {"name": "New City", "population": 1000},
        "geometry": _point(-85.0, 35.0),
    }
    with pytest.raises(HTTPException) as exc_create:
        postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=TABLE,
                geojson=_collection(features + [new_city]),
                capabilities={"create": False},
            )
        )
    assert exc_create.value.status_code == 403
    assert "creation" in str(exc_create.value.detail)

    # 3. Delete rejected when delete capability is False
    with pytest.raises(HTTPException) as exc_delete:
        postgis_write(
            PostgisWriteRequest(
                connection=LIVE_DSN,
                table=TABLE,
                geojson=_collection([knox]),
                capabilities={"delete": False},
            )
        )
    assert exc_delete.value.status_code == 403
    assert "deletion" in str(exc_delete.value.detail)


def test_postgis_pooled_connection_isolates_tenants_on_same_dsn(monkeypatch) -> None:
    from geolibre_server.app import postgis as postgis_module
    from geolibre_server.app.db_common import TenantConnectionPool
    from geolibre_server.app.tenant import reset_current_tenant, set_current_tenant

    test_pool = TenantConnectionPool(
        max_per_key=4,
        max_total=16,
        idle_ttl_seconds=60.0,
        is_healthy=postgis_module._pg_conn_healthy,
        reset_conn=postgis_module._pg_conn_reset,
    )
    monkeypatch.setattr(postgis_module, "_POSTGIS_POOL", test_pool)
    monkeypatch.setenv("GEOLIBRE_POSTGIS_HOSTS", "db.example.com:5432")
    created: list = []

    class _FakePgConn:
        def __init__(self) -> None:
            self.closed = False
            self.broken = False
            self.rollbacks = 0

        def rollback(self) -> None:
            self.rollbacks += 1

        def close(self) -> None:
            self.closed = True

    class _FakeConnInfo:
        @staticmethod
        def conninfo_to_dict(_dsn: str) -> dict[str, str]:
            return {"host": "db.example.com", "port": "5432", "dbname": "gis"}

    class _FakePsycopg:
        OperationalError = RuntimeError
        conninfo = _FakeConnInfo

        @staticmethod
        def connect(*_args, **_kwargs):
            conn = _FakePgConn()
            created.append(conn)
            return conn

    monkeypatch.setattr(postgis_module, "psycopg_import_error", lambda: None)
    monkeypatch.setattr(postgis_module, "_import_psycopg", lambda: _FakePsycopg)
    dsn = "postgresql://gis:secret@db.example.com:5432/gis"

    try:
        tok_a = set_current_tenant("tenant-a")
        try:
            with postgis_module._pooled_connection(dsn) as ca1:
                pass
            with postgis_module._pooled_connection(dsn) as ca2:
                assert ca2 is ca1
        finally:
            reset_current_tenant(tok_a)

        tok_b = set_current_tenant("tenant-b")
        try:
            with postgis_module._pooled_connection(dsn) as cb:
                assert cb is not ca1
        finally:
            reset_current_tenant(tok_b)

        assert len(created) == 2
        assert ca1.rollbacks >= 1
        assert postgis_module.close_postgis_pool() == 2
        assert ca1.closed and cb.closed
    finally:
        test_pool.close_all()


def test_postgis_write_safe_rollback_preserves_original_error_and_scrubs_secrets(
    monkeypatch, caplog
) -> None:
    import logging
    from contextlib import contextmanager

    from geolibre_server.app import postgis as postgis_module

    class _DeadCursor:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def execute(self, *_args, **_kwargs):
            raise RuntimeError("query failed for postgresql://alice:TopSecret123@db.local:5432/gis")

    class _DeadConn:
        def cursor(self):
            return _DeadCursor()

        def rollback(self):
            raise RuntimeError(
                "rollback failed on dead socket postgresql://alice:TopSecret123@db.local:5432/gis"
            )

        def commit(self):
            pass

    @contextmanager
    def _fake_pooled(_dsn):
        yield _DeadConn()

    class _FakeSqlPiece(str):
        def format(self, *args, **kwargs):
            return _FakeSqlPiece(super().format(*args, **kwargs))

        def join(self, iterable):
            return _FakeSqlPiece(super().join(iterable))

    class _FakeSql:
        @staticmethod
        def SQL(s):
            return _FakeSqlPiece(s)

        @staticmethod
        def Identifier(s):
            return _FakeSqlPiece(s)

        @staticmethod
        def Literal(v):
            return _FakeSqlPiece(str(v))

    class _FakePsycopg:
        sql = _FakeSql

    monkeypatch.setattr(postgis_module, "psycopg_import_error", lambda: None)
    monkeypatch.setattr(postgis_module, "_import_psycopg", lambda: _FakePsycopg)
    monkeypatch.setattr(postgis_module, "_pooled_connection", _fake_pooled)
    monkeypatch.setattr(
        postgis_module,
        "_resolve_view_table_info",
        lambda *_args, **_kwargs: {
            "primary_key": "id",
            "geometry_column": "geom",
            "srid": 4326,
            "columns": ["id", "name"],
            "column_types": {"id": "integer", "name": "text"},
            "pk_is_generated": False,
            "pk_always_identity": False,
        },
    )

    sample_feature = {
        "type": "Feature",
        "properties": {"id": 1, "name": "Knoxville"},
        "geometry": _point(-83.92, 35.96),
    }

    with caplog.at_level(logging.WARNING, logger=postgis_module.__name__):
        with pytest.raises(HTTPException) as exc_info:
            postgis_write(
                PostgisWriteRequest(
                    connection="postgresql://alice:TopSecret123@db.local:5432/gis",
                    table="cities",
                    geojson=_collection([sample_feature]),
                )
            )
    # Original write error becomes HTTP 400 (not an unhandled rollback RuntimeError),
    # and the secret is scrubbed from both HTTP detail and rollback warning logs.
    assert exc_info.value.status_code == 400
    assert "TopSecret123" not in str(exc_info.value.detail)
    assert any("rollback failed" in rec.message.lower() for rec in caplog.records)
    assert all("TopSecret123" not in rec.message for rec in caplog.records)
