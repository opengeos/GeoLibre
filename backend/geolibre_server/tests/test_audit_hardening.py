"""Regression tests for sidecar path confinement, tenant isolation, SQL checks, and bounds."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest
from fastapi import HTTPException

from geolibre_server import sedona_ops
from geolibre_server.app import conversion, db_common, fs_sandbox, ml, obia, tenant, whitebox
from geolibre_server.app.runtime import JobState, _utc_now


def test_whitebox_rejects_list_and_semicolon_paths_outside_roots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    allowed = tmp_path / "allowed"
    allowed.mkdir()
    outside = tmp_path / "secret.tif"
    outside.write_bytes(b"secret")
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", (str(allowed.resolve()),))

    req_list = whitebox.WhiteboxRunRequest(
        tool_id="Mosaic",
        parameters={"inputs": [str(outside)]},
    )
    with pytest.raises(HTTPException) as exc_list:
        whitebox._prepare_arguments(req_list, [])
    assert exc_list.value.status_code == 403

    req_semi = whitebox.WhiteboxRunRequest(
        tool_id="Mosaic",
        parameters={"inputs": f"safe.tif;{outside}"},
    )
    with pytest.raises(HTTPException) as exc_semi:
        whitebox._prepare_arguments(req_semi, [])
    assert exc_semi.value.status_code == 403


def test_whitebox_pins_cwd_in_tenant_workspace_only_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspaces = tmp_path / "workspaces"
    workspaces.mkdir()
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", ())
    monkeypatch.setenv("GEOLIBRE_TENANT_WORKSPACES_ROOT", str(workspaces))
    token = tenant.set_current_tenant("tenant-a")
    try:
        req = whitebox.WhiteboxRunRequest(
            tool_id="Slope",
            parameters={"dem": "input.tif", "output": "slope.tif"},
        )
        _args, wd = whitebox._prepare_arguments(req, [])
        expected_root = tenant.tenant_workspace_root()
        assert expected_root is not None
        assert wd is not None
        assert Path(wd).resolve() == expected_root.resolve()
    finally:
        tenant.reset_current_tenant(token)


def test_whitebox_output_is_isolated_by_tenant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    out_file = tmp_path / "tenant_a.geojson"
    out_file.write_text('{"type": "FeatureCollection", "features": []}', encoding="utf-8")
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", ())

    now = _utc_now()
    job_id = "tenant-a-job"
    job = JobState(
        id=job_id,
        status="succeeded",
        tool_id="TestTool",
        created_at=now,
        updated_at=now,
        outputs={"output": {"path": str(out_file)}},
    )
    with whitebox._JOB_MANAGER.lock:
        whitebox._JOBS[job_id] = job
        whitebox._JOB_MANAGER.job_owners[job_id] = "tenant-a"
    try:
        tok_b = tenant.set_current_tenant("tenant-b")
        try:
            with pytest.raises(HTTPException) as exc:
                whitebox.whitebox_output(str(out_file))
            assert exc.value.status_code == 403
        finally:
            tenant.reset_current_tenant(tok_b)

        tok_a = tenant.set_current_tenant("tenant-a")
        try:
            result = whitebox.whitebox_output(str(out_file))
            assert result["type"] == "FeatureCollection"
        finally:
            tenant.reset_current_tenant(tok_a)
    finally:
        with whitebox._JOB_MANAGER.lock:
            whitebox._JOBS.pop(job_id, None)
            whitebox._JOB_MANAGER.job_owners.pop(job_id, None)


def test_obia_job_file_and_pruning_enforce_tenant_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    job_dir = tmp_path / "job_a"
    job_dir.mkdir()
    seg_file = job_dir / "segments.tif"
    seg_file.write_bytes(b"TIFF")

    now = _utc_now()
    job_id = "obia-tenant-a-job"
    job = JobState(
        id=job_id,
        status="running",
        tool_id="obia-segment",
        created_at=now,
        updated_at=now,
    )
    with conversion._JOB_MANAGER.lock:
        conversion._JOB_MANAGER.jobs[job_id] = job
        conversion._JOB_MANAGER.job_owners[job_id] = "tenant-a"
    with obia._JOB_DIRS_LOCK:
        obia._JOB_DIRS[job_id] = str(job_dir)
    try:
        tok_b = tenant.set_current_tenant("tenant-b")
        try:
            with pytest.raises(HTTPException) as exc:
                obia.obia_job_file(job_id, "segments.tif")
            assert exc.value.status_code == 404

            # Tenant-agnostic in-flight check must protect tenant-a's active job
            # directory even when tenant-b triggers pruning on an old folder.
            import os

            old_ts = 1_000_000_000
            os.utime(job_dir, (old_ts, old_ts))
            # A newer sibling ensures pruning must choose whether to evict job_dir.
            sibling = tmp_path / "job_b"
            sibling.mkdir()
            monkeypatch.setattr(obia, "_base_dir", lambda: tmp_path)
            monkeypatch.setattr(obia, "MAX_JOB_DIRS", 1)
            new_dir = obia._new_job_dir()
            assert job_dir.is_dir()
            assert Path(new_dir).is_dir()
        finally:
            tenant.reset_current_tenant(tok_b)
    finally:
        with conversion._JOB_MANAGER.lock:
            conversion._JOB_MANAGER.jobs.pop(job_id, None)
            conversion._JOB_MANAGER.job_owners.pop(job_id, None)
        with obia._JOB_DIRS_LOCK:
            obia._JOB_DIRS.pop(job_id, None)


@pytest.mark.parametrize(
    "statement",
    [
        "SELECT * FROM E'/etc/passwd'",
        "SELECT * FROM e'/tmp/secret.parquet'",
        "SELECT E'\\', * FROM st_read('/etc/passwd')",
        "SELECT * FROM $$'/etc/passwd'$$",
        "SELECT * FROM $$ , st_read('/etc/passwd')",
        "SELECT 1 AS a$b$, * FROM read_parquet('/tmp/private.parquet')",
        "SELECT * FROM \"read_parquet\"(E'/etc/passwd')",
        "SELECT * FROM \"read_parquet\"(path => '/etc/passwd')",
        "SELECT * FROM parquet_metadata('/etc/passwd')",
        "SELECT * FROM read_ndjson('/etc/passwd')",
        "SELECT * FROM st_read('/etc/passwd')",
    ],
)
def test_sedona_rejects_escaped_and_function_table_references(statement: str) -> None:
    with pytest.raises(ValueError):
        sedona_ops._validate_read_only_sql(statement)


def test_db_common_json_safe_handles_non_finite_floats() -> None:
    assert db_common.json_safe(float("nan")) is None
    assert db_common.json_safe(float("inf")) is None
    assert db_common.json_safe(float("-inf")) is None
    assert db_common.json_safe(1.5) == 1.5
    assert db_common.json_safe(True) is True


def test_conversion_is_within_roots_handles_nul_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", (str(tmp_path.resolve()),))
    assert conversion._is_within_roots(Path(f"{tmp_path}/bad\x00.tif")) is False


@pytest.mark.anyio
async def test_ml_forward_get_scrubs_credentials_from_502_detail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_url = "https://alice:supersecret@ml.example.com"

    async def _fake_resolve_base() -> str:
        return secret_url

    class _BoomClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, url: str, timeout=None):
            raise httpx.ConnectError(f"failed connecting to {url}")

    fake_httpx = MagicMock()
    fake_httpx.AsyncClient = _BoomClient
    fake_httpx.HTTPError = httpx.HTTPError
    monkeypatch.setattr(ml, "_require_httpx", lambda: fake_httpx)
    monkeypatch.setattr(ml, "_resolve_base", _fake_resolve_base)

    with pytest.raises(HTTPException) as exc:
        await ml._forward_get("/models")
    assert exc.value.status_code == 502
    assert "supersecret" not in str(exc.value.detail)
    assert "alice" not in str(exc.value.detail)


def test_raster_workers_reject_nan_and_huge_grids(tmp_path: Path) -> None:
    from geolibre_server.workers.raster_tools import contour, interpolate, resample

    script_contour = Path(contour.__file__)
    res_nan = subprocess.run(
        [
            sys.executable,
            str(script_contour),
            json.dumps(
                {
                    "input_path": str(tmp_path / "missing.tif"),
                    "output_path": str(tmp_path / "out.geojson"),
                    "interval": "nan",
                }
            ),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_nan.returncode != 0
    assert "interval" in res_nan.stderr.lower()

    script_resample = Path(resample.__file__)
    res_rs = subprocess.run(
        [
            sys.executable,
            str(script_resample),
            json.dumps(
                {
                    "input_path": str(tmp_path / "missing.tif"),
                    "output_path": str(tmp_path / "out.tif"),
                    "resolution": "nan",
                }
            ),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_rs.returncode != 0
    assert "resolution" in res_rs.stderr.lower()

    script_interp = Path(interpolate.__file__)
    res_int = subprocess.run(
        [
            sys.executable,
            str(script_interp),
            json.dumps(
                {
                    "input_path": str(tmp_path / "missing.geojson"),
                    "output_path": str(tmp_path / "out.tif"),
                    "field": "z",
                    "method": "idw",
                    "resolution": 1.0,
                    "power": "nan",
                }
            ),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res_int.returncode != 0
    assert "power" in res_int.stderr.lower()


def test_sedona_sql_rejects_keyword_alias_and_table_expressions() -> None:
    from geolibre_server.sedona_ops import _validate_read_only_sql

    blocked_queries = [
        "SELECT * FROM (SELECT 1) AS offset, '/etc/passwd'",
        "SELECT * FROM (SELECT 1) AS set, st_read('/etc/passwd')",
        (
            "SELECT * FROM (SELECT 1 AS set) a "
            "JOIN (SELECT 1 AS set) b ON a.set = b.set, "
            "parquet_metadata('/tmp/secret.parquet')"
        ),
        "SELECT * FROM (SELECT 1) AS window, read_ndjson('/etc/passwd')",
        "SELECT * FROM (TABLE '/etc/passwd')",
        "WITH t AS (TABLE '/etc/passwd') SELECT * FROM t",
        "SELECT * FROM iceberg_metadata('/tmp/table')",
        "SELECT * FROM iceberg_snapshots('/tmp/table')",
    ]
    for query in blocked_queries:
        with pytest.raises(ValueError):
            _validate_read_only_sql(query)

    # Legitimate read-only queries must continue to pass.
    for query in [
        "SELECT * FROM layer_a WHERE id = 1 ORDER BY id LIMIT 10 OFFSET 5",
        "SELECT a.id FROM layer_a AS a JOIN layer_b AS b ON a.id = b.id",
        "SELECT * FROM UNNEST(ARRAY[1, 2, 3])",
        "SELECT 1 AS table, 'x' AS label",
    ]:
        _validate_read_only_sql(query)


def test_whitebox_ensure_cog_resolves_working_directory_and_confines_roots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from geolibre_server.app import whitebox

    allowed_root = tmp_path / "workspace"
    allowed_root.mkdir()
    inside = allowed_root / "sub" / "dem.tif"
    inside.parent.mkdir()
    inside.write_bytes(b"fake-tif")

    outside_cwd = tmp_path / "sidecar_cwd"
    outside_cwd.mkdir()
    decoy = outside_cwd / "sub" / "dem.tif"
    decoy.parent.mkdir()
    decoy.write_bytes(b"decoy")

    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [allowed_root.resolve()])
    monkeypatch.chdir(outside_cwd)

    tool = {"params": [{"name": "output", "kind": "raster_out"}]}

    # Relative path must resolve against working_directory (inside allowed_root),
    # never against the sidecar process CWD.
    resolved = whitebox._raster_output_paths(
        {"output": "sub/dem.tif"}, tool, working_directory=str(allowed_root)
    )
    assert resolved == [str(inside.resolve())]

    # Relative traversal or out-of-root path must be refused.
    escaped = whitebox._raster_output_paths(
        {"output": "../sidecar_cwd/sub/dem.tif"}, tool, working_directory=str(allowed_root)
    )
    assert escaped == []

    # Without working_directory, CWD file outside roots must still be refused.
    no_wd = whitebox._raster_output_paths({"output": "sub/dem.tif"}, tool)
    assert no_wd == []


def test_shutdown_disabled_in_multi_tenant_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import HTTPException

    from geolibre_server.app import main as sidecar_main

    monkeypatch.delenv("GEOLIBRE_DISABLE_SHUTDOWN", raising=False)
    monkeypatch.setenv("GEOLIBRE_MULTI_TENANT", "1")
    monkeypatch.setattr(sidecar_main, "_terminate_current_process", lambda: None)
    monkeypatch.setattr(sidecar_main, "stop_child_server", lambda: None)
    monkeypatch.setattr(sidecar_main, "close_postgis_pool", lambda: None)
    monkeypatch.setattr(sidecar_main, "close_mssql_pool", lambda: None)
    with pytest.raises(HTTPException) as exc_info:
        sidecar_main.shutdown()
    assert exc_info.value.status_code == 403


def test_raster_and_vector_validate_paths_handle_nul_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import HTTPException

    from geolibre_server.app import raster, vector

    monkeypatch.setenv("GEOLIBRE_CONVERSION_ROOTS", str(tmp_path))

    with pytest.raises(HTTPException) as raster_exc:
        raster._validate_extra_input(str(tmp_path / "bad\x00.geojson"), "mask")
    assert raster_exc.value.status_code == 400

    with pytest.raises(HTTPException) as vector_exc:
        vector._validate_write_path(str(tmp_path / "bad\x00.geojson"))
    assert vector_exc.value.status_code == 400


def test_whitebox_generated_default_output_eligible_for_cog_when_roots_exclude_tmp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from geolibre_server.app import whitebox

    roots_dir = tmp_path / "allowed_root"
    roots_dir.mkdir()
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", (str(roots_dir.resolve()),))

    tool = {
        "id": "slope",
        "params": [
            {"name": "dem", "kind": "raster_in"},
            {"name": "output", "kind": "raster_out"},
        ],
    }
    in_dem = roots_dir / "dem.tif"
    in_dem.write_bytes(b"dem")
    request = whitebox.WhiteboxRunRequest(
        tool_id="slope",
        parameters={"dem": str(in_dem)},
        tool=tool,
    )
    temp_paths: list[Path] = []
    generated_outputs: list[Path] = []
    args, working_directory = whitebox._prepare_arguments(request, temp_paths, generated_outputs)
    assert len(generated_outputs) == 1
    out_file = generated_outputs[0]
    assert out_file not in temp_paths
    try:
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_bytes(b"tif")
        cog_paths = whitebox._raster_output_paths(
            args,
            tool,
            working_directory=working_directory,
            allowed_temp_paths=[*temp_paths, *generated_outputs],
        )
        assert str(out_file.resolve()) in cog_paths
    finally:
        out_file.unlink(missing_ok=True)


def test_sedona_rejects_set_alias_and_set_statements() -> None:
    from geolibre_server.sedona_ops import _validate_read_only_sql

    with pytest.raises(ValueError):
        _validate_read_only_sql("SELECT * FROM a set, '/etc/passwd'")
    with pytest.raises(ValueError):
        _validate_read_only_sql("SET search_path = public")
    with pytest.raises(ValueError):
        _validate_read_only_sql("UPDATE a SET x = 1")


def test_conversion_vector_to_vector_rejects_symlink_shapefile_sidecars(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from worker_test_helpers import run_worker

    duckdb = pytest.importorskip("duckdb")
    monkeypatch.delenv("DUCKDB_EXTENSION_DIRECTORY", raising=False)
    try:
        duckdb.connect().execute("LOAD spatial;")
    except Exception:
        pytest.skip("DuckDB spatial extension is not installed")

    src = tmp_path / "pts.geojson"
    src.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"name": "a"},
                        "geometry": {"type": "Point", "coordinates": [1.0, 2.0]},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    outside = tmp_path / "outside_secret.txt"
    outside.write_text("ORIGINAL", encoding="utf-8")
    dbf_symlink = out_dir / "pts.dbf"
    dbf_symlink.symlink_to(outside)

    with pytest.raises(SystemExit, match="symlink"):
        run_worker(
            monkeypatch,
            "conversion_vector_to_vector",
            {
                "input_path": str(src),
                "output_path": str(out_dir / "pts.shp"),
                "output_kind": "gdal",
                "output_driver": "ESRI Shapefile",
            },
        )
    assert outside.read_text(encoding="utf-8") == "ORIGINAL"
    assert dbf_symlink.is_symlink()
    # Refusing before moving any sidecar leaves no partial .shp behind.
    assert not (out_dir / "pts.shp").exists()


def test_move_shapefile_sidecars_exdev_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import errno
    import os

    from geolibre_server.workers.conversion_vector_to_vector import _move_shapefile_sidecars

    stage_dir = tmp_path / "foreign_fs"
    stage_dir.mkdir()
    staged_dbf = stage_dir / "layer.dbf"
    staged_dbf.write_bytes(b"DBF-BYTES")
    exdev_out = tmp_path / "exdev_out"
    exdev_out.mkdir()
    real_replace = os.replace
    exdev_triggered = False

    def _exdev_replace(src_path, dst_path, *args, **kwargs):
        nonlocal exdev_triggered
        if str(src_path) == str(staged_dbf):
            exdev_triggered = True
            raise OSError(errno.EXDEV, "Invalid cross-device link")
        return real_replace(src_path, dst_path, *args, **kwargs)

    monkeypatch.setattr(os, "replace", _exdev_replace)
    _move_shapefile_sidecars([str(staged_dbf)], str(exdev_out), "layer")
    assert exdev_triggered is True
    assert (exdev_out / "layer.dbf").read_bytes() == b"DBF-BYTES"
    assert not staged_dbf.exists()


def test_obia_and_pointcloud_hide_runtime_bootstrap_errors_in_503(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from geolibre_server.app import pointcloud
    from geolibre_server.app.runtime import RuntimeBootstrapError

    secret_detail = (
        "uv pip install failed at /home/secret-user/.cache/uv using "
        "https://alice:topsecret@packages.example.com/simple/pkg.whl?token=tok123&v=1: stderr boom"
    )

    def _boom_runtime() -> str:
        raise RuntimeBootstrapError(secret_detail)

    monkeypatch.setattr(obia, "_ensure_obia_runtime", _boom_runtime)
    with caplog.at_level("WARNING"):
        with pytest.raises(HTTPException) as obia_exc:
            obia._start("obia-segment", "pass", {"segmentation": {"method": "slic", "bands": [1]}})
    assert obia_exc.value.status_code == 503
    assert "/home/secret-user" not in str(obia_exc.value.detail)
    assert "uv pip install" not in str(obia_exc.value.detail)
    assert "topsecret" not in str(obia_exc.value.detail)
    assert "tok123" not in str(obia_exc.value.detail)
    assert "topsecret" not in caplog.text
    assert "tok123" not in caplog.text
    assert "packages.example.com/simple/pkg.whl?v=1" in caplog.text
    assert "stderr boom" in caplog.text

    las_in = tmp_path / "in.las"
    las_in.write_bytes(b"LASF")
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", (str(tmp_path.resolve()),))
    monkeypatch.setattr(pointcloud, "_ensure_pointcloud_runtime", _boom_runtime)
    caplog.clear()
    with caplog.at_level("WARNING"):
        with pytest.raises(HTTPException) as pc_exc:
            pointcloud.pointcloud_apply_labels(
                pointcloud.ApplyLabelsRequest(
                    input_path=str(las_in),
                    output_path=str(tmp_path / "out.las"),
                )
            )
    assert pc_exc.value.status_code == 503
    assert "/home/secret-user" not in str(pc_exc.value.detail)
    assert "uv pip install" not in str(pc_exc.value.detail)
    assert "topsecret" not in str(pc_exc.value.detail)
    assert "tok123" not in str(pc_exc.value.detail)
    assert "topsecret" not in caplog.text
    assert "tok123" not in caplog.text
    assert "packages.example.com/simple/pkg.whl?v=1" in caplog.text
    assert "stderr boom" in caplog.text
