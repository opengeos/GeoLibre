"""Tests for per-tenant artifact storage, managed runtimes, and shared saved-view helpers."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi import HTTPException

from geolibre_server.app import fs_sandbox, obia, pointcloud, runtime, saved_views, tenant, whitebox
from geolibre_server.app.artifact_store import JobArtifactRegistry, PerTenantArtifactStore
from geolibre_server.app.caller_identity import CallerIdentity


def test_per_tenant_artifact_store_isolates_directories_and_managed_paths(tmp_path: Path) -> None:
    store = PerTenantArtifactStore("geolibre-test-artifacts")
    gettempdir = lambda: str(tmp_path)  # noqa: E731

    single_dir = store.tenant_dir(gettempdir=gettempdir, create=True)
    assert single_dir == tmp_path / "geolibre-test-artifacts"
    single_file = single_dir / "out.geojson"
    single_file.write_text("{}", encoding="utf-8")
    assert store.is_managed_path(single_file, gettempdir=gettempdir) is True

    tok_a = tenant.set_current_tenant("tenant-a")
    try:
        dir_a = store.tenant_dir(gettempdir=gettempdir, create=True)
        assert dir_a == tmp_path / "geolibre-test-artifacts" / "tenants" / "tenant-a"
        file_a = dir_a / "result.geojson"
        file_a.write_text("{}", encoding="utf-8")
        assert store.is_managed_path(file_a, gettempdir=gettempdir) is True
        # Tenant A cannot claim single-user root files as managed paths.
        assert store.is_managed_path(single_file, gettempdir=gettempdir) is False
    finally:
        tenant.reset_current_tenant(tok_a)

    tok_b = tenant.set_current_tenant("tenant-b")
    try:
        dir_b = store.tenant_dir(gettempdir=gettempdir, create=True)
        assert dir_b == tmp_path / "geolibre-test-artifacts" / "tenants" / "tenant-b"
        assert store.is_managed_path(file_a, gettempdir=gettempdir) is False
    finally:
        tenant.reset_current_tenant(tok_b)


def test_per_tenant_artifact_store_falls_back_from_untrusted_shared_dir(tmp_path: Path) -> None:
    if not hasattr(os, "getuid"):
        pytest.skip("POSIX permissions only")
    shared = tmp_path / "geolibre-shared"
    shared.mkdir()
    shared.chmod(0o777)

    store = PerTenantArtifactStore("geolibre-shared", fallback_prefix="geolibre-private-")
    folder = store.tenant_dir(gettempdir=lambda: str(tmp_path), create=True)
    assert folder != shared
    assert folder.stat().st_mode & 0o077 == 0

    # Pre-created symlink pointing to a 0o700 dir is also rejected as untrusted.
    target = tmp_path / "real-private"
    target.mkdir(mode=0o700)
    planted = target / "planted.geojson"
    planted.write_text("{}", encoding="utf-8")
    link_dir = tmp_path / "geolibre-symlinked"
    link_dir.symlink_to(target)
    sym_store = PerTenantArtifactStore("geolibre-symlinked", fallback_prefix="geolibre-sym-")
    sym_folder = sym_store.tenant_dir(gettempdir=lambda: str(tmp_path), create=True)
    assert sym_folder != link_dir and sym_folder != target
    assert sym_folder.stat().st_mode & 0o077 == 0
    # is_managed_path also refuses paths under untrusted shared or symlinked bases.
    assert sym_store.is_managed_path(planted, gettempdir=lambda: str(tmp_path)) is False
    shared_file = shared / "shared.geojson"
    shared_file.write_text("{}", encoding="utf-8")
    assert store.is_managed_path(shared_file, gettempdir=lambda: str(tmp_path)) is False

    # Traversal tenant id raises ValueError BEFORE creating any directory outside base.
    escape_probe = tmp_path / "escaped-tenant"
    with pytest.raises(ValueError, match="Invalid tenant artifact directory"):
        store.tenant_dir(tenant_id="../../escaped-tenant", gettempdir=lambda: str(tmp_path))
    assert not escape_probe.exists()


def test_per_tenant_artifact_store_prunes_stale_files_per_tenant(tmp_path: Path) -> None:
    store = PerTenantArtifactStore("geolibre-payloads")
    gettempdir = lambda: str(tmp_path)  # noqa: E731

    dir_a = store.tenant_dir(tenant_id="alice", gettempdir=gettempdir, create=True)
    dir_b = store.tenant_dir(tenant_id="bob", gettempdir=gettempdir, create=True)

    stale_a = dir_a / "labels-old.json"
    fresh_a = dir_a / "labels-new.json"
    stale_b = dir_b / "labels-old.json"
    for p in (stale_a, fresh_a, stale_b):
        p.write_text("{}", encoding="utf-8")

    old_mtime = time.time() - 7200
    os.utime(stale_a, (old_mtime, old_mtime))
    os.utime(stale_b, (old_mtime, old_mtime))

    store.prune_stale_files(
        "labels-*.json", max_age_secs=3600, tenant_id="alice", gettempdir=gettempdir
    )
    assert not stale_a.exists()
    assert fresh_a.exists()
    # Pruning alice's directory must not touch bob's directory.
    assert stale_b.exists()


def test_job_artifact_registry_enforces_tenant_isolation_and_pruning(tmp_path: Path) -> None:
    store = PerTenantArtifactStore(
        "geolibre-jobs", ephemeral=True, fallback_prefix="geolibre-jobs-"
    )
    registry = JobArtifactRegistry(store, max_job_dirs=2, max_age_secs=3600)

    pruned: list[str] = []
    in_flight: set[str] = set()

    tok_a = tenant.set_current_tenant("alice")
    try:
        d1 = registry.allocate_job_dir(is_in_flight=lambda jid: jid in in_flight)
        registry.register_job_dir("job-1", d1)
        assert registry.get_job_dir("job-1") == d1
        assert registry.has_job("job-1") is True

        # Second finished job pushes oldest folder out when allocating a third.
        d2 = registry.allocate_job_dir(is_in_flight=lambda jid: jid in in_flight)
        registry.register_job_dir("job-2", d2)
        old_ts = time.time() - 7200
        os.utime(d1, (old_ts, old_ts))

        # Protect d2 while allocating d3; expired d1 should be pruned.
        d3 = registry.allocate_job_dir(
            protect=d2,
            is_in_flight=lambda jid: jid in in_flight,
            on_pruned=pruned.append,
        )
        registry.register_job_dir("job-3", d3)
        assert "job-1" in pruned
        assert not Path(d1).exists()
        assert Path(d2).exists()
    finally:
        tenant.reset_current_tenant(tok_a)

    # Another tenant cannot access alice's job directory.
    tok_b = tenant.set_current_tenant("bob")
    try:
        assert registry.get_job_dir("job-2") is None
        assert registry.has_job("job-2") is False
    finally:
        tenant.reset_current_tenant(tok_b)

    # Single-user context also cannot access tenant-owned job directories.
    assert registry.get_job_dir("job-2") is None

    # Another tenant's in-flight jobs must not reduce Alice's retained folder count.
    reg2 = JobArtifactRegistry(
        PerTenantArtifactStore("geolibre-jobs-2", ephemeral=True, fallback_prefix="geolibre-j2-"),
        max_job_dirs=3,
        max_age_secs=3600,
    )
    active_jobs = {"bob-1", "bob-2"}
    tok_b = tenant.set_current_tenant("bob")
    try:
        for jid in ("bob-1", "bob-2"):
            d = reg2.allocate_job_dir(is_in_flight=lambda x: x in active_jobs)
            reg2.register_job_dir(jid, d)
    finally:
        tenant.reset_current_tenant(tok_b)

    tok_a = tenant.set_current_tenant("alice")
    try:
        a1 = reg2.allocate_job_dir(is_in_flight=lambda x: x in active_jobs)
        reg2.register_job_dir("alice-1", a1)
        a2 = reg2.allocate_job_dir(is_in_flight=lambda x: x in active_jobs)
        reg2.register_job_dir("alice-2", a2)
        # With max_job_dirs=3 and 0 busy Alice jobs, keep=2 so both a1 and a2 survive a3 allocation.
        a3 = reg2.allocate_job_dir(is_in_flight=lambda x: x in active_jobs)
        reg2.register_job_dir("alice-3", a3)
        assert Path(a1).exists() and Path(a2).exists() and Path(a3).exists()
    finally:
        tenant.reset_current_tenant(tok_a)


def test_whitebox_and_pointcloud_partition_artifacts_by_tenant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(whitebox.tempfile, "gettempdir", lambda: str(tmp_path))
    monkeypatch.setattr(pointcloud.tempfile, "gettempdir", lambda: str(tmp_path))
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [tmp_path / "sandbox"])
    (tmp_path / "sandbox").mkdir()

    tok_a = tenant.set_current_tenant("alice")
    try:
        wb_out_a = Path(whitebox._default_output_path("slope", "output", "vector_out"))
        assert "tenants" in wb_out_a.parts and "alice" in wb_out_a.parts
        wb_out_a.write_text('{"type":"FeatureCollection","features":[]}', encoding="utf-8")
        pc_dir_a = Path(pointcloud._payload_dir())
        assert "tenants" in pc_dir_a.parts and "alice" in pc_dir_a.parts
    finally:
        tenant.reset_current_tenant(tok_a)

    # Tenant bob cannot read alice's generated Whitebox output even if somehow listed.
    tok_b = tenant.set_current_tenant("bob")
    try:
        monkeypatch.setattr(
            whitebox,
            "_known_output_paths",
            lambda: {whitebox._normalize_output_path(str(wb_out_a))},
        )
        with pytest.raises(HTTPException) as exc:
            whitebox.whitebox_output(str(wb_out_a))
        assert exc.value.status_code == 403
    finally:
        tenant.reset_current_tenant(tok_b)

    # OBIA registry is backed by PerTenantArtifactStore.
    assert isinstance(obia._ARTIFACT_STORE, PerTenantArtifactStore)
    assert isinstance(obia._ARTIFACT_REGISTRY, JobArtifactRegistry)


def test_shared_saved_view_helpers_match_postgis_and_mssql(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    saved_views.clear_saved_view_cache()
    store = saved_views.parse_saved_view_store(
        {
            "require_view": False,
            "views": [
                {
                    "name": "parcels-area",
                    "schema_name": "public",
                    "table": "parcels",
                    "spatial_filter": {"bbox": [-84.0, 35.0, -83.0, 36.0]},
                    "allowed_roles": ["analyst"],
                },
                {
                    "name": "no-query-view",
                    "schema_name": "public",
                    "table": "parcels",
                    "capabilities": {"query": False},
                },
            ],
        }
    )
    monkeypatch.setattr(saved_views, "load_saved_view_store", lambda: store)

    # 1) resolve_view_table_info binds default geometry column and rejects mismatched overrides.
    view = store.views["parcels-area"]
    info = saved_views.resolve_view_table_info(
        lambda s, t, g: {"schema": s, "table": t, "geometry_column": g or "geom"},
        "public",
        "parcels",
        None,
        view,
    )
    assert info["geometry_column"] == "geom"

    with pytest.raises(HTTPException) as mismatch:
        saved_views.resolve_view_table_info(
            lambda s, t, g: {"schema": s, "table": t, "geometry_column": g or "geom"},
            "public",
            "parcels",
            "alt_geom",
            view,
        )
    assert mismatch.value.status_code == 403

    # 2) require_view_query_allowed blocks query=False views.
    saved_views.require_view_query_allowed(view)
    with pytest.raises(HTTPException) as denied:
        saved_views.require_view_query_allowed(store.views["no-query-view"])
    assert denied.value.status_code == 403

    # 3) list_saved_views_payload & get_saved_view_detail_payload enforce auth and env overrides.
    analyst = CallerIdentity(user="alice", roles=frozenset({"analyst"}))
    guest = CallerIdentity(user="bob", roles=frozenset())
    monkeypatch.setenv(saved_views.MSSQL_REQUIRE_VIEW_ENV, "1")

    listed_analyst = saved_views.list_saved_views_payload(
        schema_name="public",
        table="parcels",
        caller=analyst,
        require_view_env=saved_views.MSSQL_REQUIRE_VIEW_ENV,
    )
    assert [v["name"] for v in listed_analyst["views"]] == ["no-query-view", "parcels-area"]
    assert listed_analyst["require_view"] is True

    detail = saved_views.get_saved_view_detail_payload("parcels-area", caller=analyst)
    assert detail["view"]["name"] == "parcels-area"

    with pytest.raises(HTTPException) as forbidden_detail:
        saved_views.get_saved_view_detail_payload("parcels-area", caller=guest)
    assert forbidden_detail.value.status_code == 404


def test_unified_runtime_helpers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1) resolve_configured_python validates executable paths.
    monkeypatch.setenv("TEST_PY_ENV", sys.executable)
    assert runtime.resolve_configured_python("TEST_PY_ENV", label="test") == sys.executable
    monkeypatch.setenv("TEST_PY_ENV", str(tmp_path / "missing-python"))
    with pytest.raises(runtime.RuntimeBootstrapError, match="not executable"):
        runtime.resolve_configured_python("TEST_PY_ENV", label="test")

    # 2) ensure_managed_venv creates venv + installs packages + checks import.
    env_dir = tmp_path / "managed-env"
    ran: list[list[str]] = []
    ready = {"ok": False}

    def _fake_setup(cmd: list[str]) -> None:
        ran.append(cmd)
        if cmd[1] == "venv":
            py = runtime._venv_python(env_dir)
            py.parent.mkdir(parents=True, exist_ok=True)
            py.write_text("#!/bin/sh\n", encoding="utf-8")
        elif cmd[1] == "pip":
            ready["ok"] = True

    def _check(py: str) -> None:
        if not ready["ok"]:
            raise runtime.RuntimeBootstrapError(f"missing in {py}")

    py_path = runtime.ensure_managed_venv(
        env_dir,
        python_version="3.12",
        packages=("pkg-a>=1",),
        check_import=_check,
        lock=threading.Lock(),
        label="Test",
        uv_executable_fn=lambda: "/usr/bin/uv",
        run_setup_fn=_fake_setup,
    )
    assert Path(py_path) == runtime._venv_python(env_dir)
    assert [cmd[1] for cmd in ran] == ["venv", "pip"]

    # 3) ensure_runtime_packages runs uv pip install when import initially fails.
    pkg_installed = {"ok": False}

    def _fake_run(cmd, **_kwargs):
        pkg_installed["ok"] = True
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    assert (
        runtime.ensure_runtime_packages(
            sys.executable,
            packages=("demo>=1",),
            check_import=lambda _p: pkg_installed["ok"],
            lock=threading.Lock(),
            label="demo",
            uv_executable_fn=lambda: "/usr/bin/uv",
            run_subprocess=_fake_run,
        )
        == sys.executable
    )

    # 4) ensure_runtime_packages raises RuntimeBootstrapError when install fails.
    def _fail_run(cmd, **_kwargs):
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="boom")

    with pytest.raises(runtime.RuntimeBootstrapError, match="Could not install demo support"):
        runtime.ensure_runtime_packages(
            sys.executable,
            packages=("demo>=1",),
            check_import=lambda _p: False,
            lock=threading.Lock(),
            label="demo",
            uv_executable_fn=lambda: "/usr/bin/uv",
            run_subprocess=_fail_run,
        )
