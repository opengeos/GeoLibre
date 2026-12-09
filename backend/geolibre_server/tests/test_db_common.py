from __future__ import annotations

import pytest
from fastapi import HTTPException

from geolibre_server.app.db_common import (
    DEFAULT_DB_MAX_FEATURES,
    db_max_features,
    host_port_allowed,
    json_safe,
    normalize_host,
    parse_host_allowlist,
    plan_feature_diff,
    require_features,
    scrub_secrets,
)


def test_json_safe_stringifies_unsafe_integers() -> None:
    """Integers beyond JavaScript's safe range must not round through JSON."""
    assert json_safe(42) == 42
    assert json_safe(2**53 - 1) == 2**53 - 1
    assert json_safe(2**60) == str(2**60)
    assert json_safe(-(2**60)) == str(-(2**60))
    assert json_safe(True) is True


def test_host_allowlist_parses_hosts_ips_and_ports() -> None:
    """Hosts, ports, wildcards, and IPv6 brackets parse into normalized targets."""
    assert parse_host_allowlist("DB.EXAMPLE., db.internal:5433, 10.0.0.4, [2001:db8::1]:5432") == {
        ("db.example", None),
        ("db.internal", 5433),
        ("10.0.0.4", None),
        ("2001:db8::1", 5432),
    }
    with pytest.raises(ValueError):
        parse_host_allowlist("2001:db8::1:5432")
    assert parse_host_allowlist("[2001:db8::1]") == {("2001:db8::1", None)}
    assert parse_host_allowlist("*") is None
    with pytest.raises(ValueError):
        parse_host_allowlist("db.example,*")
    with pytest.raises(ValueError):
        parse_host_allowlist("[]")
    assert normalize_host("DB.EXAMPLE.") == "db.example"


def test_scrub_secrets_covers_urls_odbc_and_known_literals() -> None:
    """URL, key/value, ODBC-braced, and literal secrets are all redacted."""
    url = "connection to postgresql://alice:hunter2@db.example.com/gis failed"
    assert "hunter2" not in scrub_secrets(url)
    kv = "invalid dsn: host=db user=alice password=hunter2 dbname=gis"
    assert "hunter2" not in scrub_secrets(kv)
    assert "hunter2" not in scrub_secrets("postgresql://:hunter2@db.example.com/gis")
    scrubbed = scrub_secrets("postgresql://alice:p@ss@db.example.com/gis")
    assert "p@ss" not in scrubbed
    assert "****@db.example.com" in scrubbed
    assert "secret" not in scrub_secrets("db_password=secret")
    assert "secret" not in scrub_secrets("old_pwd=secret")
    assert "secret" not in scrub_secrets("userPassword=secret")
    assert "a}}b" not in scrub_secrets("PWD={a}}b};")
    assert "sekret" not in scrub_secrets("token sekret", ["sekret"])


def test_host_port_allowed_named_instance_host_only() -> None:
    """A port-less target (named instance) matches only a host-only entry."""
    assert host_port_allowed({("db.example", None)}, "DB.EXAMPLE.", None)
    assert not host_port_allowed({("db.example", 1433)}, "db.example", None)
    assert host_port_allowed({("db.example", 1433)}, "db.example", 1433)


def test_plan_feature_diff_semantics() -> None:
    """Unchanged rows and dropped insert keys are skipped, not rewritten."""
    geometry = {"type": "Point", "coordinates": [0, 0]}
    existing = {1: (geometry, {"name": "old"})}
    diff = plan_feature_diff(
        [
            {
                "type": "Feature",
                "id": 1,
                "properties": {"id": None, "name": "old", "extra": 2},
                "geometry": geometry,
            },
            {"type": "Feature", "id": 2, "properties": {"id": 2, "name": "new"}, "geometry": None},
            {"type": "Feature", "properties": {"name": "new"}, "geometry": None},
        ],
        primary_key="id",
        writable_columns=["name"],
        existing_rows=existing,
        pk_is_generated=True,
        insert_explicit_key=False,
        baseline_keys=[1, 3],
        capabilities=None,
        table_label="dbo.t",
    )
    assert diff.updates == []
    assert [row.key for row in diff.inserts] == [None, None]
    assert diff.deletes == []
    assert diff.skipped_fields == ["extra"]


def test_plan_feature_diff_key_fallback_drives_explicit_insert() -> None:
    """feature.id may stand in for a cleared key only where the DB accepts it."""
    feature = {"id": 42, "properties": {"name": "new"}, "geometry": None}
    options = dict(
        primary_key="id",
        writable_columns=["name"],
        existing_rows={},
        baseline_keys=None,
        capabilities=None,
        table_label="dbo.t",
    )
    diff = plan_feature_diff(
        [feature],
        **{**options, "pk_is_generated": True, "insert_explicit_key": True},
    )
    assert [change.key for change in diff.inserts] == [42]

    # A non-generated key column cannot accept the dropped fallback value.
    with pytest.raises(HTTPException) as exc:
        plan_feature_diff(
            [feature],
            **{**options, "pk_is_generated": False, "insert_explicit_key": False},
        )
    assert exc.value.status_code == 400


def test_plan_feature_diff_rejects_keyless_non_generated() -> None:
    """A keyless insert against a non-generated key column is rejected."""
    with pytest.raises(HTTPException) as exc:
        plan_feature_diff(
            [{"properties": {}, "geometry": None}],
            primary_key="id",
            writable_columns=[],
            existing_rows={},
            pk_is_generated=False,
            insert_explicit_key=True,
            baseline_keys=None,
            capabilities=None,
            table_label="dbo.t",
        )
    assert exc.value.status_code == 400


def test_plan_feature_diff_reports_updates_and_enforces_each_capability() -> None:
    """Updates are planned and each denied capability raises 403."""
    existing = {1: (None, {"name": "before"})}
    update = {"id": 1, "properties": {"name": "after"}, "geometry": None}
    insert = {"properties": {"name": "new"}, "geometry": None}
    options = dict(
        primary_key="id",
        writable_columns=["name"],
        existing_rows=existing,
        pk_is_generated=True,
        insert_explicit_key=True,
        baseline_keys=None,
        capabilities=None,
        table_label="dbo.t",
    )
    diff = plan_feature_diff([update], **options)
    assert [(change.key, change.values) for change in diff.updates] == [(1, {"name": "after"})]

    cases = [
        ([insert], {"create": False}, "Layer capability excludes feature creation."),
        ([update], {"update": False}, "Layer capability excludes feature updates."),
        ([], {"delete": False}, "Layer capability excludes feature deletion."),
    ]
    for features, capabilities, message in cases:
        with pytest.raises(HTTPException) as exc:
            plan_feature_diff(features, **{**options, "capabilities": capabilities})
        assert exc.value.status_code == 403
        assert exc.value.detail == message


def test_plan_feature_diff_baseline_protects_concurrent_rows() -> None:
    """Rows outside the baseline are never scheduled for deletion."""
    existing = {1: (None, {"name": "kept"}), 2: (None, {"name": "concurrent"})}
    diff = plan_feature_diff(
        [{"id": 1, "properties": {"name": "kept"}, "geometry": None}],
        primary_key="id",
        writable_columns=["name"],
        existing_rows=existing,
        pk_is_generated=False,
        insert_explicit_key=True,
        baseline_keys=[1],
        capabilities=None,
        table_label="dbo.t",
    )
    assert diff.deletes == []


def test_plan_feature_diff_updates_only_changed_columns_and_geometry() -> None:
    geometry = {"type": "Point", "coordinates": [0, 0]}
    options = dict(
        primary_key="id",
        writable_columns=["name", "pop"],
        existing_rows={1: (geometry, {"name": "a", "pop": 1})},
        pk_is_generated=False,
        insert_explicit_key=True,
        baseline_keys=None,
        capabilities=None,
        table_label="dbo.t",
    )

    diff = plan_feature_diff(
        [
            {
                "id": 1,
                "properties": {"id": 1, "name": "a", "pop": 2},
                "geometry": geometry,
            }
        ],
        **options,
    )

    assert [(row.key, row.values, row.geometry_changed) for row in diff.updates] == [
        (1, {"pop": 2}, False)
    ]

    moved_geometry = {"type": "Point", "coordinates": [1, 1]}
    diff = plan_feature_diff(
        [
            {
                "id": 1,
                "properties": {"id": 1, "name": "a", "pop": 1},
                "geometry": moved_geometry,
            }
        ],
        unchanged_geometry_keys=[1],
        **options,
    )
    assert diff.updates == []


def test_plan_feature_diff_changed_columns_protect_stale_values_and_full_reinserts() -> None:
    """Edited-column hints limit updates but never strip a reinserted row."""
    geometry = {"type": "Point", "coordinates": [0, 0]}
    diff = plan_feature_diff(
        [
            {"id": 1, "properties": {"id": 1, "name": "stale", "pop": 2}, "geometry": geometry},
            {"id": 2, "properties": {"id": 2, "name": "kept", "pop": 5}, "geometry": geometry},
        ],
        primary_key="id",
        writable_columns=["name", "pop"],
        existing_rows={1: (geometry, {"name": "external", "pop": 1})},
        pk_is_generated=False,
        insert_explicit_key=True,
        baseline_keys=[1, 2],
        capabilities=None,
        table_label="dbo.t",
        changed_columns={1: ["pop"], 2: []},
    )

    assert [(row.key, row.values) for row in diff.updates] == [(1, {"pop": 2})]
    assert [(row.key, row.values) for row in diff.inserts] == [(2, {"name": "kept", "pop": 5})]


def test_db_max_features_defaults_far_above_the_geoprocessing_cap(monkeypatch) -> None:
    from geolibre_server import vector_ops

    monkeypatch.delenv("GEOLIBRE_DB_MAX_FEATURES", raising=False)
    assert db_max_features() == DEFAULT_DB_MAX_FEATURES
    assert DEFAULT_DB_MAX_FEATURES > vector_ops.MAX_FEATURES
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", "  ")
    assert db_max_features() == DEFAULT_DB_MAX_FEATURES


def test_db_max_features_reads_the_environment(monkeypatch) -> None:
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", " 5000000 ")
    assert db_max_features() == 5_000_000


@pytest.mark.parametrize("raw", ["0", "-1", "lots", "1.5", "99999999999999999999"])
def test_db_max_features_rejects_invalid_values(monkeypatch, raw: str) -> None:
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", raw)
    with pytest.raises(HTTPException) as exc:
        db_max_features()
    assert exc.value.status_code == 500


def test_require_features_uses_the_database_cap(monkeypatch) -> None:
    feature = {"type": "Feature", "properties": {}, "geometry": None}
    monkeypatch.setenv("GEOLIBRE_DB_MAX_FEATURES", "2")
    assert len(require_features({"features": [feature] * 2})) == 2
    with pytest.raises(HTTPException) as exc:
        require_features({"features": [feature] * 3})
    assert exc.value.status_code == 413


def test_tenant_connection_pool_isolates_tenants_and_enforces_bounds() -> None:
    from geolibre_server.app.db_common import TenantConnectionPool

    clock = {"now": 100.0}
    created: list[dict] = []

    class _Conn:
        def __init__(self, label: str) -> None:
            self.label = label
            self.closed = False
            self.rollbacks = 0
            self.healthy = True

        def rollback(self) -> None:
            self.rollbacks += 1

        def close(self) -> None:
            self.closed = True

    def factory(label: str):
        def _make():
            conn = _Conn(label)
            created.append({"label": label, "conn": conn})
            return conn

        return _make

    pool = TenantConnectionPool(
        max_per_key=2,
        max_total=3,
        idle_ttl_seconds=10.0,
        is_healthy=lambda c: not c.closed and c.healthy,
        reset_conn=lambda c: c.rollback(),
        clock=lambda: clock["now"],
    )
    key = TenantConnectionPool.hash_key("postgresql://user:secret@db.internal/gis")
    assert "secret" not in key

    # Same tenant reuses its own connection and runs reset_conn on release.
    with pool.connection("tenant-a", key, factory("a1")) as c1:
        pass
    assert c1.rollbacks == 1 and not c1.closed

    with pool.connection("tenant-a", key, factory("a2")) as c2:
        assert c2 is c1

    # Tenant B using the EXACT SAME connection key gets a separate connection.
    with pool.connection("tenant-b", key, factory("b1")) as cb:
        assert cb is not c1

    assert pool.stats()["hits"] == 1
    assert pool.stats()["misses"] == 2
    assert pool.stats()["total_idle"] == 2

    # Broken/errored checkout closes the connection instead of pooling it.
    with pytest.raises(RuntimeError, match="boom"):
        with pool.connection("tenant-a", key, factory("unused")) as c_err:
            assert c_err is c1
            raise RuntimeError("boom")
    assert c1.closed

    # Global max_total (3) evicts the oldest idle connection across tenants.
    conns = []
    for idx in range(4):
        clock["now"] += 1.0
        with pool.connection(f"t-{idx}", key, factory(f"c-{idx}")) as conn:
            conns.append(conn)
    assert pool.stats()["total_idle"] == 3
    assert cb.closed or any(c.closed for c in conns)

    # Idle TTL expires and closes stale connections on next checkout.
    clock["now"] += 20.0
    with pool.connection("t-3", key, factory("fresh")) as fresh:
        assert fresh not in conns
    assert all(c.closed for c in conns)

    # close_tenant and close_all cleanly close remaining idle entries.
    assert pool.close_tenant("t-3") == 1
    assert fresh.closed
    assert pool.close_all() == 0


def test_pool_config_from_env_parses_and_falls_back(monkeypatch) -> None:
    from geolibre_server.app.db_common import (
        DEFAULT_DB_POOL_IDLE_TTL_SECS,
        DEFAULT_DB_POOL_MAX_PER_KEY,
        DEFAULT_DB_POOL_MAX_TOTAL,
        pool_config_from_env,
    )

    monkeypatch.setenv("GEOLIBRE_DB_POOL_MAX_PER_KEY", "6")
    monkeypatch.setenv("GEOLIBRE_DB_POOL_MAX_TOTAL", "48")
    monkeypatch.setenv("GEOLIBRE_DB_POOL_IDLE_TTL_SECS", "120.5")
    assert pool_config_from_env() == (6, 48, 120.5)

    monkeypatch.setenv("GEOLIBRE_DB_POOL_MAX_PER_KEY", "bad")
    monkeypatch.setenv("GEOLIBRE_DB_POOL_MAX_TOTAL", "-5")
    monkeypatch.setenv("GEOLIBRE_DB_POOL_IDLE_TTL_SECS", "nan")
    assert pool_config_from_env() == (
        DEFAULT_DB_POOL_MAX_PER_KEY,
        0,
        DEFAULT_DB_POOL_IDLE_TTL_SECS,
    )
    monkeypatch.delenv("GEOLIBRE_DB_POOL_MAX_TOTAL")
    assert pool_config_from_env()[1] == DEFAULT_DB_POOL_MAX_TOTAL


def test_tenant_connection_pool_discards_failed_checkout_probe() -> None:
    from geolibre_server.app.db_common import TenantConnectionPool

    class _Conn:
        def __init__(self, alive: bool) -> None:
            self.alive = alive
            self.closed = False

        def close(self) -> None:
            self.closed = True

    conns = [_Conn(True), _Conn(True)]
    pool = TenantConnectionPool(
        probe_on_checkout=lambda c: c.alive,
    )
    key = TenantConnectionPool.hash_key("dsn")

    with pool.connection("t1", key, lambda: conns[0]) as first:
        assert first is conns[0]
    conns[0].alive = False

    with pool.connection("t1", key, lambda: conns[1]) as second:
        assert second is conns[1]
    assert conns[0].closed
    assert pool.stats()["hits"] == 0
    assert pool.stats()["misses"] == 2
    pool.close_all()


def test_tenant_connection_pool_closes_in_flight_connection_when_key_retired() -> None:
    from geolibre_server.app.db_common import TenantConnectionPool

    class _Conn:
        def __init__(self) -> None:
            self.closed = False

        def close(self) -> None:
            self.closed = True

    pool = TenantConnectionPool()
    key = TenantConnectionPool.hash_key("ephemeral-session")
    conn = _Conn()
    with pool.connection("t1", key, lambda: conn) as active:
        assert active is conn
        # Retire the key while the connection is still checked out (e.g. session disconnect).
        assert pool.close_key("t1", key) == 0
    # On release, the retired connection must be closed instead of re-pooled.
    assert conn.closed
    assert pool.stats()["total_idle"] == 0


def test_tenant_connection_pool_probes_only_after_idle_threshold() -> None:
    from geolibre_server.app.db_common import TenantConnectionPool

    clock = {"now": 100.0}
    probes = {"count": 0}

    class _Conn:
        def __init__(self) -> None:
            self.closed = False

        def close(self) -> None:
            self.closed = True

    def _probe(_conn: _Conn) -> bool:
        probes["count"] += 1
        return True

    pool = TenantConnectionPool(
        probe_on_checkout=_probe,
        probe_idle_after_seconds=30.0,
        clock=lambda: clock["now"],
    )
    key = TenantConnectionPool.hash_key("dsn")
    conn = _Conn()

    with pool.connection("t1", key, lambda: conn):
        pass
    # Hot reuse (< 30s idle) skips the probe round trip.
    clock["now"] += 5.0
    with pool.connection("t1", key, lambda: _Conn()) as reused:
        assert reused is conn
    assert probes["count"] == 0

    # Idle >= 30s triggers the checkout probe.
    clock["now"] += 35.0
    with pool.connection("t1", key, lambda: _Conn()) as reused2:
        assert reused2 is conn
    assert probes["count"] == 1
    pool.close_all()


def test_tenant_connection_pool_evicts_same_bucket_without_orphaning() -> None:
    from geolibre_server.app.db_common import TenantConnectionPool

    clock = {"now": 10.0}

    class _Conn:
        def __init__(self, name: str) -> None:
            self.name = name
            self.closed = False

        def close(self) -> None:
            self.closed = True

    pool = TenantConnectionPool(
        max_per_key=2,
        max_total=1,
        idle_ttl_seconds=60.0,
        clock=lambda: clock["now"],
    )
    key = TenantConnectionPool.hash_key("dsn")
    c1, c2 = _Conn("c1"), _Conn("c2")
    with pool.connection("t1", key, lambda: c1):
        with pool.connection("t1", key, lambda: c2):
            pass
        clock["now"] += 1.0
    # Releasing c1 evicted c2 (sole entry in bucket) and must re-register bucket for c1.
    assert c2.closed and not c1.closed
    assert pool.stats()["total_idle"] == 1
    assert pool.stats()["buckets"] == 1
    with pool.connection("t1", key, lambda: _Conn("c3")) as reused:
        assert reused is c1
    pool.close_all()


def test_tenant_connection_pool_close_tenant_retires_active_checkout_and_stats_sweeps() -> None:
    from geolibre_server.app.db_common import TenantConnectionPool

    clock = {"now": 10.0}

    class _Conn:
        def __init__(self) -> None:
            self.closed = False

        def close(self) -> None:
            self.closed = True

    pool = TenantConnectionPool(
        max_per_key=2,
        max_total=4,
        idle_ttl_seconds=5.0,
        clock=lambda: clock["now"],
    )
    key = TenantConnectionPool.hash_key("dsn")
    active = _Conn()
    with pool.connection("t-retire", key, lambda: active):
        # Bucket has no idle entries yet, but close_tenant must still bump tenant generation.
        assert pool.close_tenant("t-retire") == 0
    assert active.closed
    assert pool.stats()["total_idle"] == 0

    # stats() lazily sweeps expired idle connections.
    idle_conn = _Conn()
    with pool.connection("t-ttl", key, lambda: idle_conn):
        pass
    assert not idle_conn.closed
    clock["now"] += 10.0
    snap = pool.stats()
    assert snap["total_idle"] == 0
    assert idle_conn.closed
