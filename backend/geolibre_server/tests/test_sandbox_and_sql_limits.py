"""Tests for SedonaDB bounded concurrency, widened SQL filter, and centralized fs_sandbox."""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from geolibre_server import sedona_ops
from geolibre_server.app import fs_sandbox, tenant, whitebox
from geolibre_server.app.sql import SqlRunRequest, sql_run
from geolibre_server.sedona_ops import SqlBusyError, SqlTimeout


def test_sedona_bounded_concurrency_rejects_when_timed_out_slot_still_busy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Timed-out Rust queries keep holding their slot until completion; new queries get 429."""
    release_slow = threading.Event()
    started = threading.Event()

    mock_conn = MagicMock()

    def _slow_sql(*_args: object, **_kwargs: object) -> MagicMock:
        started.set()
        release_slow.wait(timeout=5.0)
        df = MagicMock()
        df.limit.return_value.to_pandas.return_value = MagicMock(columns=[])
        return df

    mock_conn.sql = _slow_sql
    fake_mod = type("M", (), {"connect": staticmethod(lambda: mock_conn)})()

    sem = threading.BoundedSemaphore(1)
    monkeypatch.setattr(sedona_ops, "_import_sedona", lambda: fake_mod)
    monkeypatch.setattr(sedona_ops, "sedonadb_import_error", lambda: None)
    monkeypatch.setattr(sedona_ops, "_STATEMENT_TIMEOUT_MS", 80)
    monkeypatch.setattr(sedona_ops, "_QUERY_SEMAPHORE", sem)

    try:
        with pytest.raises(SqlTimeout):
            sedona_ops.run_sql("SELECT 1")
        assert started.is_set()

        # Slot is still occupied by the background thread; direct call raises SqlBusyError.
        with pytest.raises(SqlBusyError):
            sedona_ops.run_sql("SELECT 1")

        # HTTP boundary maps SqlBusyError to 429.
        with pytest.raises(HTTPException) as exc_info:
            sql_run(SqlRunRequest(sql="SELECT 1"))
        assert exc_info.value.status_code == 429
    finally:
        release_slow.set()

    # Wait until the done callback has both closed the connection and released
    # the semaphore slot (mock_conn.close.called flips before sem.release()).
    deadline = time.monotonic() + 5.0
    slot_released = False
    while time.monotonic() < deadline:
        if mock_conn.close.called and sem.acquire(blocking=False):
            sem.release()
            slot_released = True
            break
        time.sleep(0.01)
    mock_conn.close.assert_called_once()
    assert slot_released is True

    # Once released, a fast query succeeds again.
    fast_conn = MagicMock()
    fast_df = MagicMock()
    fast_frame = MagicMock(columns=["a"])
    fast_frame.__len__.return_value = 1
    fast_frame.to_dict.return_value = [{"a": 1}]
    fast_df.limit.return_value.to_pandas.return_value = fast_frame
    fast_conn.sql.return_value = fast_df
    monkeypatch.setattr(
        sedona_ops,
        "_import_sedona",
        lambda: type("M", (), {"connect": staticmethod(lambda: fast_conn)})(),
    )
    res = sedona_ops.run_sql("SELECT 1 AS a")
    assert res["rows"] == [{"a": 1}]


@pytest.mark.parametrize(
    "statement",
    [
        "SELECT * FROM read_csv_auto('/etc/passwd')",
        "SELECT * FROM read_blob('/etc/passwd')",
        "SELECT * FROM read_text('/etc/passwd')",
        "SELECT * FROM parquet_file_metadata('/tmp/a.parquet')",
        "SELECT * FROM parquet_schema('/tmp/a.parquet')",
        "SELECT * FROM csv_auto('/etc/passwd')",
        "SELECT * FROM st_read_spatial('/etc/passwd')",
        "SELECT * FROM iceberg_manifest('/tmp/table')",
        "SELECT * FROM sniff_csv('/etc/passwd')",
        "SELECT * FROM glob('/etc/*')",
    ],
)
def test_widened_forbidden_file_table_functions_rejected(statement: str) -> None:
    with pytest.raises(ValueError, match="table functions"):
        sedona_ops._validate_read_only_sql(statement)


@pytest.mark.parametrize(
    "statement",
    [
        "SELECT ST_Point(1.0, 2.0)",
        "SELECT ST_Buffer(ST_GeomFromText('POINT(0 0)'), 1.0)",
        "SELECT ST_AsGeoJSON(geom) FROM cities WHERE ST_Intersects(geom, ST_Point(0, 0))",
    ],
)
def test_legitimate_sedona_functions_still_allowed(statement: str) -> None:
    sedona_ops._validate_read_only_sql(statement)


def test_fs_sandbox_respects_allowed_roots_and_tenant_confinement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    allowed = tmp_path / "allowed"
    outside = tmp_path / "outside"
    allowed.mkdir()
    outside.mkdir()

    monkeypatch.delenv("GEOLIBRE_TENANT_WORKSPACES_ROOT", raising=False)
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [])
    assert fs_sandbox.is_sandbox_confined() is False
    with pytest.raises(ValueError, match="not confined"):
        fs_sandbox.pinned_working_directory([])

    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [str(allowed.resolve())])
    assert fs_sandbox.is_sandbox_confined() is True
    assert fs_sandbox.is_within_roots(allowed / "a.tif") is True
    assert fs_sandbox.is_within_roots(outside / "a.tif") is False


def test_fs_sandbox_parses_desktop_roots_and_blocks_symlink_escapes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The roots the desktop launcher passes confine every path.

    The launcher joins the user's home, the runtime directory, the temporary
    directory and the media mounts with ``os.pathsep``; a mount that is a
    symlink to the filesystem root (``/Volumes/Macintosh HD`` on macOS) must not
    widen the sandbox, because paths are resolved before the root check.
    """
    home = tmp_path / "home"
    media = tmp_path / "media"
    outside = tmp_path / "outside"
    for folder in (home, media, outside):
        folder.mkdir()
    (outside / "secret.tif").write_bytes(b"x")

    roots = fs_sandbox.parse_allowed_roots(os.pathsep.join([str(home), "", str(media)]))
    assert roots == [str(home.resolve()), str(media.resolve())]

    monkeypatch.delenv("GEOLIBRE_TENANT_WORKSPACES_ROOT", raising=False)
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", roots)
    assert fs_sandbox.is_sandbox_confined() is True
    assert fs_sandbox.is_within_roots(home / "project" / "a.gpkg") is True
    assert fs_sandbox.is_within_roots(media / "usb" / "b.tif") is True
    assert fs_sandbox.is_within_roots(outside / "secret.tif") is False

    escape = media / "escape"
    escape.symlink_to(outside, target_is_directory=True)
    assert fs_sandbox.is_within_roots(escape / "secret.tif") is False
    with pytest.raises(HTTPException) as denied:
        fs_sandbox.validate_input_path(str(escape / "secret.tif"))
    assert denied.value.status_code == 403
    # Inside a root, the same route accepts the file.
    (home / "ok.tif").write_bytes(b"x")
    assert fs_sandbox.validate_input_path(str(home / "ok.tif")) == str((home / "ok.tif").resolve())


def test_fs_sandbox_403_names_the_roots_only_when_the_launcher_asks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The desktop sets GEOLIBRE_CONVERSION_ROOTS_IN_ERRORS so the refusal is actionable."""
    home = tmp_path / "home"
    home.mkdir()
    outside = tmp_path / "outside" / "a.tif"
    outside.parent.mkdir()
    outside.write_bytes(b"x")
    monkeypatch.delenv("GEOLIBRE_TENANT_WORKSPACES_ROOT", raising=False)
    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [str(home.resolve())])

    monkeypatch.delenv(fs_sandbox.ROOTS_IN_ERRORS_ENV, raising=False)
    with pytest.raises(HTTPException) as bare:
        fs_sandbox.validate_input_path(str(outside))
    assert bare.value.status_code == 403
    assert bare.value.detail == fs_sandbox.OUTSIDE_ROOTS_DETAIL

    monkeypatch.setenv(fs_sandbox.ROOTS_IN_ERRORS_ENV, "1")
    with pytest.raises(HTTPException) as named:
        fs_sandbox.validate_input_path(str(outside))
    assert named.value.status_code == 403
    assert named.value.detail.startswith(fs_sandbox.OUTSIDE_ROOTS_DETAIL + ". ")
    assert str(home.resolve()) in named.value.detail
    assert "GEOLIBRE_CONVERSION_ROOTS" in named.value.detail
    with pytest.raises(HTTPException) as write_back:
        fs_sandbox.validate_write_path(str(outside), allowed_extensions={".tif"})
    assert write_back.value.detail.startswith("Path is outside the allowed directories. ")


def test_sedona_invalid_max_concurrent_logs_warning(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("GEOLIBRE_SQL_MAX_CONCURRENT", "not-a-number")
    with caplog.at_level("WARNING", logger=sedona_ops.logger.name):
        assert sedona_ops._read_max_concurrent_queries() == 4
    assert "not-a-number" in caplog.text


def test_whitebox_output_enforces_tenant_workspace_when_conversion_roots_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspaces = tmp_path / "workspaces"
    alice_dir = workspaces / "alice"
    escape_dir = tmp_path / "escape"
    alice_dir.mkdir(parents=True)
    escape_dir.mkdir()

    escaped_output = escape_dir / "leak.geojson"
    escaped_output.write_text('{"type": "FeatureCollection", "features": []}', encoding="utf-8")

    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [])
    monkeypatch.setenv("GEOLIBRE_TENANT_WORKSPACES_ROOT", str(workspaces))
    token = tenant.set_current_tenant("alice")
    try:
        # Pretend the escaped path appeared in a known job output; sandbox check must still 403.
        monkeypatch.setattr(
            whitebox,
            "_known_output_paths",
            lambda: {whitebox._normalize_output_path(str(escaped_output))},
        )
        with pytest.raises(HTTPException) as exc_info:
            whitebox.whitebox_output(str(escaped_output))
        assert exc_info.value.status_code == 403

        # Output inside alice's tenant workspace succeeds.
        ok_output = alice_dir / "ok.geojson"
        ok_output.write_text('{"type": "FeatureCollection", "features": []}', encoding="utf-8")
        monkeypatch.setattr(
            whitebox,
            "_known_output_paths",
            lambda: {whitebox._normalize_output_path(str(ok_output))},
        )
        assert whitebox.whitebox_output(str(ok_output)) == {
            "type": "FeatureCollection",
            "features": [],
        }
    finally:
        tenant.reset_current_tenant(token)
