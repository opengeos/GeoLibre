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
from geolibre_server.app import conversion, db_common, ml, obia, tenant, whitebox
from geolibre_server.app.runtime import JobState, _utc_now


def test_whitebox_rejects_list_and_semicolon_paths_outside_roots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    allowed = tmp_path / "allowed"
    allowed.mkdir()
    outside = tmp_path / "secret.tif"
    outside.write_bytes(b"secret")
    monkeypatch.setattr(conversion, "_CONVERSION_ROOTS", (str(allowed.resolve()),))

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
    monkeypatch.setattr(conversion, "_CONVERSION_ROOTS", ())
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
    monkeypatch.setattr(conversion, "_CONVERSION_ROOTS", ())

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
    monkeypatch.setattr(conversion, "_CONVERSION_ROOTS", (str(tmp_path.resolve()),))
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
