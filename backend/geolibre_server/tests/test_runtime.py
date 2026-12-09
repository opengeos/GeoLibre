"""Tests for shared managed-runtime environment handling."""

from __future__ import annotations

import importlib
import subprocess
import sys
import types

import pytest

from geolibre_server.app import runtime
from geolibre_server.app.runtime import (
    RuntimeBootstrapError,
    _clean_env,
    check_python_import,
    clear_import_probe_caches,
    invalidate_import_probe_cache,
    module_import_error,
    probe_python_import,
)


def test_clean_env_drops_inherited_proj_search_paths(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Managed geospatial wheels must discover their own bundled PROJ data."""
    monkeypatch.setenv("PROJ_DATA", "/system/share/proj")
    monkeypatch.setenv("PROJ_LIB", "/legacy/system/share/proj")
    monkeypatch.setenv("GEOLIBRE_RUNTIME_DIR", "/managed/geolibre")

    env = _clean_env()

    assert "PROJ_DATA" not in env
    assert "PROJ_LIB" not in env
    assert env["GEOLIBRE_RUNTIME_DIR"] == "/managed/geolibre"


def test_probe_python_import_caches_invalidates_and_maps_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_import_probe_caches()
    calls = {"count": 0}
    clock = {"now": 100.0}
    monkeypatch.setattr(runtime, "monotonic", lambda: clock["now"])

    def fake_run(cmd, **kwargs):
        calls["count"] += 1
        return types.SimpleNamespace(returncode=0, stdout="ok", stderr="")

    monkeypatch.setattr(runtime.subprocess, "run", fake_run)
    assert probe_python_import(sys.executable, "import json", fallback_error="boom") is None
    assert probe_python_import(sys.executable, "import json", fallback_error="boom") is None
    assert calls["count"] == 1

    # Invalidating the interpreter forces a fresh subprocess probe.
    invalidate_import_probe_cache(sys.executable)
    assert probe_python_import(sys.executable, "import json", fallback_error="boom") is None
    assert calls["count"] == 2

    # Advancing beyond TTL also refreshes the cache.
    clock["now"] += runtime._IMPORT_PROBE_TTL_SECS + 1.0
    assert probe_python_import(sys.executable, "import json", fallback_error="boom") is None
    assert calls["count"] == 3

    # Non-zero exit code raises RuntimeBootstrapError via check_python_import.
    def fake_fail(cmd, **kwargs):
        return types.SimpleNamespace(returncode=1, stdout="", stderr="No module named 'nope'")

    monkeypatch.setattr(runtime.subprocess, "run", fake_fail)
    invalidate_import_probe_cache(sys.executable)
    with pytest.raises(RuntimeBootstrapError, match="No module named 'nope'"):
        check_python_import(sys.executable, "import nope", fallback_error="nope failed")

    # Timeout maps cleanly to RuntimeBootstrapError.
    def fake_timeout(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd=cmd, timeout=5)

    monkeypatch.setattr(runtime.subprocess, "run", fake_timeout)
    invalidate_import_probe_cache(sys.executable)
    with pytest.raises(RuntimeBootstrapError, match="timed out"):
        check_python_import(sys.executable, "import slow", fallback_error="slow failed")
    clear_import_probe_caches()


def test_module_import_error_caches_with_ttl_and_honors_sys_modules_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_import_probe_caches()
    calls = {"count": 0}
    clock = {"now": 200.0}
    monkeypatch.setattr(runtime, "monotonic", lambda: clock["now"])
    real_import = importlib.import_module

    def counting_import(name: str, package: str | None = None):
        if name == "_geolibre_missing_test_pkg":
            calls["count"] += 1
            raise ModuleNotFoundError("No module named '_geolibre_missing_test_pkg'")
        return real_import(name, package)

    monkeypatch.setattr(runtime.importlib, "import_module", counting_import)
    err1 = module_import_error("_geolibre_missing_test_pkg")
    err2 = module_import_error("_geolibre_missing_test_pkg")
    assert err1 is not None and err1 == err2
    assert calls["count"] == 1

    # Advancing past TTL expires cached negative module import results.
    clock["now"] += runtime._IMPORT_PROBE_TTL_SECS + 1.0
    assert module_import_error("_geolibre_missing_test_pkg") is not None
    assert calls["count"] == 2

    # Loaded stdlib module returns None, and sys.modules[name] = None overrides it cleanly.
    assert module_import_error("json") is None
    monkeypatch.setitem(sys.modules, "json", None)
    assert module_import_error("json") is not None
    clear_import_probe_caches()


def test_probe_python_import_preserves_distinct_symlinked_venvs(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    clear_import_probe_caches()
    venv_a = tmp_path / "venv-a" / "bin"
    venv_b = tmp_path / "venv-b" / "bin"
    venv_a.mkdir(parents=True)
    venv_b.mkdir(parents=True)
    py_a = venv_a / "python"
    py_b = venv_b / "python"
    py_a.symlink_to(sys.executable)
    py_b.symlink_to(sys.executable)

    probed: list[str] = []

    def fake_run(cmd, **kwargs):
        probed.append(cmd[0])
        rc = 0 if cmd[0] == str(py_a) else 1
        return types.SimpleNamespace(returncode=rc, stdout="", stderr="missing in venv-b")

    monkeypatch.setattr(runtime.subprocess, "run", fake_run)
    assert probe_python_import(str(py_a), "import pkg", fallback_error="err") is None
    err_b = probe_python_import(str(py_b), "import pkg", fallback_error="err")
    assert err_b is not None and "missing in venv-b" in err_b
    assert probed == [str(py_a), str(py_b)]
    clear_import_probe_caches()


def test_probe_python_import_invalidation_prevents_stale_inflight_cache_write(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_import_probe_caches()
    calls = {"count": 0}

    def fake_run(cmd, **kwargs):
        calls["count"] += 1
        if calls["count"] == 1:
            # Simulate runtime setup invalidating the cache while this probe is running.
            invalidate_import_probe_cache(cmd[0])
            return types.SimpleNamespace(returncode=1, stdout="", stderr="stale failure")
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(runtime.subprocess, "run", fake_run)
    err1 = probe_python_import(sys.executable, "import pkg", fallback_error="err")
    assert err1 is not None and "stale failure" in err1
    # Because invalidation occurred mid-flight, the stale failure was not cached.
    assert probe_python_import(sys.executable, "import pkg", fallback_error="err") is None
    assert calls["count"] == 2
    clear_import_probe_caches()
