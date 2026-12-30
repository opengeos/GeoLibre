"""Shared managed-runtime infrastructure for sidecar tool integrations.

These helpers bootstrap a uv-managed Python environment and provide the common
job-state model used by the Whitebox and conversion routers. They live here so
neither router has to import private symbols from the other.
"""

from __future__ import annotations

import hashlib
import importlib
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from typing import Any, Callable, Sequence
from urllib.parse import unquote_plus

from pydantic import BaseModel

RUNTIME_DISCOVERY_TIMEOUT_SECS = 5
RUNTIME_CATALOG_TIMEOUT_SECS = 120
RUNTIME_SETUP_TIMEOUT_SECS = 600
# The managed uv is a pinned release archive verified against the SHA-256
# digests below, never a remote install script. To bump it, copy the digests
# from the release's official ``<archive>.sha256`` assets
# (https://github.com/astral-sh/uv/releases/download/<version>/<archive>.sha256).
# This is the source of truth: the desktop app mirrors it in
# apps/geolibre-desktop/src-tauri/src/uv_bootstrap.rs, and
# tests/test_runtime_uv_bootstrap.py fails if the two differ.
UV_VERSION = "0.13.9"
UV_RELEASE_SHA256 = {
    "uv-aarch64-apple-darwin.tar.gz": (
        "5aeca67f2283f75235de40d0bd9c0a5bbc5fce23b6d48b3bf9fa1b2db08382ca"
    ),
    "uv-x86_64-apple-darwin.tar.gz": (
        "617a3211261b0fc739562f0071aa34e9739797c510208ede8e2977c30903d041"
    ),
    "uv-aarch64-unknown-linux-musl.tar.gz": (
        "37fbb7c5bc66cf99c12aa881949d216181e201dec449772c4329e56487d61179"
    ),
    "uv-x86_64-unknown-linux-musl.tar.gz": (
        "58ccf5f1792b8a5a88d01bc910ea131a8b3db4a319a17ad5fad75e0845a3e271"
    ),
    "uv-aarch64-pc-windows-msvc.zip": (
        "72eed595983a4d7d22d79f21065b0f4479cc7e5c7a89104bb410c8f47559a878"
    ),
    "uv-x86_64-pc-windows-msvc.zip": (
        "edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb"
    ),
}


# A mirror of the GitHub release layout (``<base>/<version>/<archive>``) may be
# configured; the pinned digests still decide what is installed.
def _uv_download_base_url() -> str:
    """Read the archive mirror setting and flag the removed installer setting.

    Returns:
        The release-archive base URL, without a trailing slash.
    """
    if os.environ.get("GEOLIBRE_UV_INSTALL_BASE_URL"):
        logging.getLogger(__name__).warning(
            "GEOLIBRE_UV_INSTALL_BASE_URL is no longer used. Set "
            "GEOLIBRE_UV_DOWNLOAD_BASE_URL to a mirror with the release-archive "
            "layout <base>/<version>/<archive>; no install script is executed."
        )
    return os.environ.get(
        "GEOLIBRE_UV_DOWNLOAD_BASE_URL",
        "https://github.com/astral-sh/uv/releases/download",
    ).rstrip("/")


UV_DOWNLOAD_BASE_URL = _uv_download_base_url()
UV_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024

# The Whitebox and conversion routers each guard their own runtime setup with
# their own lock, but both call _install_managed_uv; this shared lock prevents
# two concurrent cold-start bootstraps from racing on the same uv binary.
_UV_INSTALL_LOCK = threading.Lock()

# Thread-safe TTL cache for subprocess runtime import probes and in-process
# optional dependency probes so repeated /status polls do not repeatedly spawn
# Python subprocesses or re-attempt failed imports.
_IMPORT_PROBE_CACHE_LOCK = threading.Lock()
_IMPORT_PROBE_CACHE: dict[tuple[str, str], tuple[float, str | None]] = {}
_IMPORT_PROBE_GLOBAL_GEN = 0
_IMPORT_PROBE_KEY_GENS: dict[str, int] = {}
_IMPORT_PROBE_TTL_SECS = 60.0
_MODULE_IMPORT_CACHE_LOCK = threading.Lock()
_MODULE_IMPORT_CACHE: dict[str, tuple[float, str | None]] = {}


class RuntimeBootstrapError(RuntimeError):
    """Raised when a usable managed runtime cannot be initialized."""


_LOG_URL_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s'\"<>]+")
# Standalone copy for the sidecar package (independent of the python/ wheel);
# covers common credential and OAuth query parameter names in runtime setup URLs.
_SENSITIVE_LOG_QUERY_KEYS = frozenset(
    {
        "accesstoken",
        "accesskey",
        "apikey",
        "auth",
        "authkey",
        "authorization",
        "awsaccesskeyid",
        "bearer",
        "clientsecret",
        "idtoken",
        "key",
        "password",
        "privatekey",
        "pwd",
        "refreshtoken",
        "sastoken",
        "secret",
        "secretkey",
        "sig",
        "signature",
        "subscriptionkey",
        "token",
        "xapikey",
    }
)


def _redact_url_for_log(url: str) -> str:
    """Strip userinfo and credential query/fragment parameters from a URL for logs."""
    before_hash, hash_sep, fragment = url.partition("#")
    base, query_sep, query = before_hash.partition("?")
    scheme_idx = base.find("://")
    if scheme_idx != -1:
        auth_start = scheme_idx + 3
        auth_end = base.find("/", auth_start)
        if auth_end == -1:
            auth_end = len(base)
        authority = base[auth_start:auth_end]
        if "@" in authority:
            base = base[:auth_start] + authority.rsplit("@", 1)[1] + base[auth_end:]

    def _clean_params(raw: str) -> str:
        kept: list[str] = []
        for pair in raw.split("&"):
            if not pair:
                continue
            key = unquote_plus(pair.split("=", 1)[0]).lower().replace("-", "").replace("_", "")
            if key in _SENSITIVE_LOG_QUERY_KEYS or key.startswith(("xamz", "xgoog")):
                continue
            kept.append(pair)
        return "&".join(kept)

    cleaned_query = _clean_params(query) if query_sep else ""
    cleaned_fragment = _clean_params(fragment) if (hash_sep and "=" in fragment) else fragment
    return (
        base
        + (f"?{cleaned_query}" if cleaned_query else "")
        + (f"#{cleaned_fragment}" if (hash_sep and cleaned_fragment) else "")
    )


def redact_log_message(message: object) -> str:
    """Scrub URL userinfo and credential query parameters from a diagnostic log string."""
    return _LOG_URL_RE.sub(lambda match: _redact_url_for_log(match.group(0)), str(message))


class JobState(BaseModel):
    """Serializable state for a background sidecar job."""

    id: str
    status: str
    tool_id: str
    created_at: str
    updated_at: str
    messages: list[str] = []
    outputs: dict[str, Any] = {}
    result: Any = None
    error: str | None = None


def _utc_now() -> str:
    """Return the current UTC timestamp as an ISO string."""
    return datetime.now(timezone.utc).isoformat()


def _clean_env() -> dict[str, str]:
    """Return a Python subprocess environment suitable for extension imports."""
    env = dict(os.environ)
    env.pop("PYTHONHOME", None)
    # PyPI geospatial wheels bundle a matching PROJ database. Inherited search
    # paths can redirect them to an absent or incompatible system installation.
    env.pop("PROJ_DATA", None)
    env.pop("PROJ_LIB", None)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    return env


def _runtime_setup_env(**overrides: str) -> dict[str, str]:
    """Return an environment for managed runtime setup commands."""
    root = _runtime_cache_root()
    env = _clean_env()
    env.setdefault("UV_CACHE_DIR", str(root / "uv-cache"))
    env.setdefault("UV_PYTHON_INSTALL_DIR", str(root / "uv-python"))
    env.update(overrides)
    return env


def _subprocess_startup_kwargs() -> dict[str, Any]:
    """Return platform-specific subprocess startup options."""
    if os.name != "nt":
        return {}
    return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}


def _runtime_cache_root() -> Path:
    """Return the cache root for managed GeoLibre runtime environments."""
    configured = os.environ.get("GEOLIBRE_RUNTIME_DIR")
    if configured:
        return Path(configured).expanduser()
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "GeoLibre"
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "geolibre"


def _managed_uv_dir() -> Path:
    """Return the directory for GeoLibre's managed uv binary."""
    configured = os.environ.get("GEOLIBRE_UV_DIR")
    if configured:
        return Path(configured).expanduser()
    return _runtime_cache_root() / "uv-bin"


def _managed_uv_executable() -> Path:
    """Return the managed uv executable path."""
    suffix = ".exe" if os.name == "nt" else ""
    return _managed_uv_dir() / f"uv{suffix}"


def _venv_python(env_dir: Path) -> Path:
    """Return the Python executable path inside a virtual environment."""
    if os.name == "nt":
        return env_dir / "Scripts" / "python.exe"
    return env_dir / "bin" / "python"


def _uv_release_archive(system: str | None = None, machine: str | None = None) -> str:
    """Return the uv release archive name for a platform.

    Linux uses the statically linked musl build so one archive works on both
    glibc and musl distributions.

    Args:
        system: ``platform.system()`` value; defaults to the running platform.
        machine: ``platform.machine()`` value; defaults to the running platform.

    Returns:
        The archive file name, a key of ``UV_RELEASE_SHA256``.

    Raises:
        RuntimeBootstrapError: If no pinned archive exists for the platform.
    """
    system = (system or platform.system()).lower()
    machine = (machine or platform.machine()).lower()
    arch = {
        "x86_64": "x86_64",
        "amd64": "x86_64",
        "aarch64": "aarch64",
        "arm64": "aarch64",
    }.get(machine)
    target = {
        "darwin": "apple-darwin.tar.gz",
        "linux": "unknown-linux-musl.tar.gz",
        "windows": "pc-windows-msvc.zip",
    }.get(system)
    archive = f"uv-{arch}-{target}" if arch and target else None
    if archive not in UV_RELEASE_SHA256:
        raise RuntimeBootstrapError(
            f"No pinned uv {UV_VERSION} build for {system}/{machine}. Install uv "
            "yourself and put it on PATH, or set GEOLIBRE_UV to its path."
        )
    return archive


def _download_verified(url: str, expected_sha256: str, target: Path) -> None:
    """Stream a URL to ``target`` and verify its SHA-256 digest.

    Args:
        url: The archive URL.
        expected_sha256: The pinned lowercase hex digest.
        target: Where to write the download.

    Raises:
        RuntimeBootstrapError: If the download fails, is too large, or its
            digest does not match the pinned value.
    """
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "GeoLibre uv-bootstrap"},
    )
    digest = hashlib.sha256()
    size = 0
    deadline = monotonic() + RUNTIME_SETUP_TIMEOUT_SECS
    try:
        with urllib.request.urlopen(request, timeout=60) as response, target.open("wb") as out:
            while True:
                if monotonic() >= deadline:
                    raise RuntimeBootstrapError("uv download exceeded the runtime setup deadline")
                # read1 returns after one network read, so a drip-fed response
                # cannot keep one large buffered read inside the socket timeout.
                chunk = response.read1(1024 * 1024)
                if monotonic() >= deadline:
                    raise RuntimeBootstrapError("uv download exceeded the runtime setup deadline")
                if not chunk:
                    break
                size += len(chunk)
                if size > UV_MAX_ARCHIVE_BYTES:
                    raise RuntimeBootstrapError(
                        f"uv download from {url} exceeds {UV_MAX_ARCHIVE_BYTES} bytes"
                    )
                digest.update(chunk)
                out.write(chunk)
    except RuntimeBootstrapError:
        raise
    except Exception as exc:
        raise RuntimeBootstrapError(f"Could not download uv from {url}: {exc}") from exc
    actual = digest.hexdigest()
    if actual != expected_sha256:
        raise RuntimeBootstrapError(
            f"uv download from {url} failed SHA-256 verification "
            f"(expected {expected_sha256}, got {actual}); refusing to install it"
        )


def _uv_binary_names() -> tuple[str, ...]:
    """Return the executables the managed uv install provides, uv first."""
    if os.name == "nt":
        return ("uv.exe", "uvx.exe", "uvw.exe")
    return ("uv", "uvx")


def _extract_uv_binaries(archive: Path, install_dir: Path) -> None:
    """Copy uv's executables out of a verified release archive.

    Only regular files whose base name is a known uv executable are read, so
    archive paths never decide where anything is written.

    Args:
        archive: The verified ``.tar.gz`` or ``.zip`` release archive.
        install_dir: The managed uv directory.

    Raises:
        RuntimeBootstrapError: If the archive is unreadable or lacks uv.
    """
    wanted = set(_uv_binary_names())
    found: dict[str, bytes] = {}
    try:
        if archive.name.endswith(".zip"):
            with zipfile.ZipFile(archive) as bundle:
                for info in bundle.infolist():
                    name = Path(info.filename).name
                    if not info.is_dir() and name in wanted:
                        found[name] = bundle.read(info)
        else:
            with tarfile.open(archive, "r:gz") as bundle:
                for member in bundle.getmembers():
                    name = Path(member.name).name
                    if member.isfile() and name in wanted:
                        extracted = bundle.extractfile(member)
                        if extracted is not None:
                            found[name] = extracted.read()
    except (OSError, tarfile.TarError, zipfile.BadZipFile) as exc:
        raise RuntimeBootstrapError(f"Could not read the uv archive: {exc}") from exc
    primary = _uv_binary_names()[0]
    if primary not in found:
        raise RuntimeBootstrapError(f"The uv archive does not contain {primary}")
    for name, data in found.items():
        staging: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                prefix=f".{name}.", suffix=".tmp", dir=install_dir, delete=False
            ) as output:
                staging = Path(output.name)
                output.write(data)
            staging.chmod(0o755)
            os.replace(staging, install_dir / name)
        except OSError as exc:
            raise RuntimeBootstrapError(f"Could not install {name}: {exc}") from exc
        finally:
            if staging is not None:
                try:
                    staging.unlink(missing_ok=True)
                except OSError:
                    pass


def _is_valid_managed_uv(path: Path) -> bool:
    """Return whether the managed uv binary is present and runnable."""
    if not path.is_file():
        return False
    # Windows executability is extension-based; POSIX needs the execute bit.
    return os.name == "nt" or os.access(path, os.X_OK)


def _install_managed_uv() -> str:
    """Download and install uv into GeoLibre's managed runtime directory."""
    uv = _managed_uv_executable()
    if _is_valid_managed_uv(uv):
        return str(uv)

    with _UV_INSTALL_LOCK:
        # Re-check inside the lock: another router may have installed uv while
        # this caller was waiting.
        if _is_valid_managed_uv(uv):
            return str(uv)
        return _install_managed_uv_locked(uv)


def _install_managed_uv_locked(uv: Path) -> str:
    """Download, verify, and install uv. The caller must hold ``_UV_INSTALL_LOCK``.

    Fetches the pinned ``UV_VERSION`` release archive for this platform,
    checks it against ``UV_RELEASE_SHA256``, and extracts only uv's
    executables. Nothing downloaded is executed or unpacked before the digest
    matches.
    """
    install_dir = _managed_uv_dir()
    install_dir.mkdir(parents=True, exist_ok=True)
    archive_name = _uv_release_archive()
    url = f"{UV_DOWNLOAD_BASE_URL}/{UV_VERSION}/{archive_name}"
    workdir = Path(tempfile.mkdtemp(prefix="geolibre-uv-download-"))
    try:
        archive = workdir / archive_name
        _download_verified(url, UV_RELEASE_SHA256[archive_name], archive)
        _extract_uv_binaries(archive, install_dir)
    finally:
        shutil.rmtree(workdir, ignore_errors=True)
    if not _is_valid_managed_uv(uv):
        raise RuntimeBootstrapError(f"uv install did not create a runnable binary at {uv}")
    return str(uv)


def _uv_executable() -> str:
    """Return the configured or discovered uv executable."""
    configured = os.environ.get("GEOLIBRE_UV")
    if configured:
        resolved = str(Path(configured).expanduser())
        if os.path.isfile(resolved) and os.access(resolved, os.X_OK):
            return resolved
        raise RuntimeBootstrapError(f"Configured uv executable is not valid: {configured}")
    uv = shutil.which("uv")
    if uv:
        return uv
    return _install_managed_uv()


def _normalize_python_probe_key(python_executable: str) -> str:
    # Preserve symlinks: virtualenv bin/python binaries are typically symlinks
    # to the base interpreter, so Path.resolve() would collapse distinct venvs
    # onto the same cache key.
    return os.path.abspath(os.path.expanduser(python_executable))


def probe_python_import(
    python_executable: str,
    code: str,
    *,
    fallback_error: str,
    timeout: float = RUNTIME_DISCOVERY_TIMEOUT_SECS,
    use_cache: bool = True,
) -> str | None:
    """Probe whether *python_executable* can execute *code* cleanly.

    Returns ``None`` on exit code 0 or an error string on failure/timeout.
    Results are cached per ``(resolved_python, code)`` for
    :data:`_IMPORT_PROBE_TTL_SECS` seconds when *use_cache* is True.
    """
    normalized_python = _normalize_python_probe_key(python_executable)
    cache_key = (normalized_python, code)
    probe_gen: tuple[int, int] | None = None
    if use_cache:
        with _IMPORT_PROBE_CACHE_LOCK:
            now = monotonic()
            cached = _IMPORT_PROBE_CACHE.get(cache_key)
            if cached is not None and (now - cached[0]) < _IMPORT_PROBE_TTL_SECS:
                return cached[1]
            probe_gen = (
                _IMPORT_PROBE_GLOBAL_GEN,
                _IMPORT_PROBE_KEY_GENS.get(normalized_python, 0),
            )
    error: str | None = None
    try:
        completed = subprocess.run(
            [python_executable, "-c", code],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=_clean_env(),
            timeout=timeout,
            **_subprocess_startup_kwargs(),
        )
    except subprocess.TimeoutExpired:
        error = f"{python_executable}: import timed out after {timeout} seconds"
    except OSError as exc:
        error = f"{python_executable}: {exc}"
    else:
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip() or fallback_error
            error = f"{python_executable}: {detail}"
    if use_cache and probe_gen is not None:
        with _IMPORT_PROBE_CACHE_LOCK:
            current_gen = (
                _IMPORT_PROBE_GLOBAL_GEN,
                _IMPORT_PROBE_KEY_GENS.get(normalized_python, 0),
            )
            if current_gen == probe_gen:
                _IMPORT_PROBE_CACHE[cache_key] = (monotonic(), error)
    return error


def check_python_import(
    python_executable: str,
    code: str,
    *,
    fallback_error: str,
    timeout: float = RUNTIME_DISCOVERY_TIMEOUT_SECS,
    use_cache: bool = True,
) -> None:
    """Raise :class:`RuntimeBootstrapError` if *python_executable* fails *code*."""
    error = probe_python_import(
        python_executable,
        code,
        fallback_error=fallback_error,
        timeout=timeout,
        use_cache=use_cache,
    )
    if error is not None:
        raise RuntimeBootstrapError(error)


def invalidate_import_probe_cache(python_executable: str | None = None) -> None:
    """Clear cached subprocess import probes (all or for one interpreter)."""
    global _IMPORT_PROBE_GLOBAL_GEN
    with _IMPORT_PROBE_CACHE_LOCK:
        if python_executable is None:
            _IMPORT_PROBE_GLOBAL_GEN += 1
            _IMPORT_PROBE_KEY_GENS.clear()
            _IMPORT_PROBE_CACHE.clear()
            return
        normalized = _normalize_python_probe_key(python_executable)
        if len(_IMPORT_PROBE_KEY_GENS) >= 1024 and normalized not in _IMPORT_PROBE_KEY_GENS:
            _IMPORT_PROBE_GLOBAL_GEN += 1
            _IMPORT_PROBE_KEY_GENS.clear()
        else:
            _IMPORT_PROBE_KEY_GENS[normalized] = _IMPORT_PROBE_KEY_GENS.get(normalized, 0) + 1
        for key in [k for k in _IMPORT_PROBE_CACHE if k[0] == normalized]:
            _IMPORT_PROBE_CACHE.pop(key, None)


def module_import_error(module_name: str, *, use_cache: bool = True) -> str | None:
    """Return the import error for *module_name*, or ``None`` if importable.

    Honors ``sys.modules[module_name] = None`` test injections without poisoning
    the cache, and caches negative import results for :data:`_IMPORT_PROBE_TTL_SECS`
    seconds across repeated status probes.
    """
    if module_name in sys.modules:
        if sys.modules[module_name] is None:
            return f"import of {module_name} halted; None in sys.modules"
        return None
    now = monotonic()
    if use_cache:
        with _MODULE_IMPORT_CACHE_LOCK:
            cached = _MODULE_IMPORT_CACHE.get(module_name)
            if cached is not None and (now - cached[0]) < _IMPORT_PROBE_TTL_SECS:
                return cached[1]
    try:
        importlib.import_module(module_name)
        err: str | None = None
    except Exception as exc:  # noqa: BLE001
        err = str(exc)
    if use_cache:
        with _MODULE_IMPORT_CACHE_LOCK:
            _MODULE_IMPORT_CACHE[module_name] = (monotonic(), err)
    return err


def clear_import_probe_caches() -> None:
    """Clear both subprocess and in-process import probe caches (for tests)."""
    invalidate_import_probe_cache(None)
    with _MODULE_IMPORT_CACHE_LOCK:
        _MODULE_IMPORT_CACHE.clear()


def resolve_configured_python(
    env_vars: str | Sequence[str],
    *,
    label: str,
) -> str | None:
    """Return an explicitly configured Python executable from *env_vars*, if set.

    Raises:
        RuntimeBootstrapError: If the variable is set to a non-executable path.
    """
    names = (env_vars,) if isinstance(env_vars, str) else tuple(env_vars)
    configured = next((os.environ.get(name) for name in names if os.environ.get(name)), None)
    if not configured:
        return None
    resolved = str(Path(configured).expanduser())
    if os.path.isfile(resolved) and os.access(resolved, os.X_OK):
        return resolved
    raise RuntimeBootstrapError(f"Configured {label} Python is not executable: {configured}")


def run_runtime_setup_command(
    command: Sequence[str],
    *,
    label: str,
    env: dict[str, str] | None = None,
    timeout: int = RUNTIME_SETUP_TIMEOUT_SECS,
) -> None:
    """Run a uv command used to create or update a managed Python runtime."""
    completed = subprocess.run(
        list(command),
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=_runtime_setup_env() if env is None else env,
        timeout=timeout,
        **_subprocess_startup_kwargs(),
    )
    if completed.returncode != 0:
        detail = completed.stderr.strip() or completed.stdout.strip()
        raise RuntimeBootstrapError(
            f"{label} runtime setup failed while running {' '.join(command)}. {detail}"
        )


def ensure_managed_venv(
    env_dir: Path,
    *,
    python_version: str,
    packages: Sequence[str],
    check_import: Callable[[str], None],
    lock: threading.Lock,
    label: str,
    uv_executable_fn: Callable[[], str] | None = None,
    run_setup_fn: Callable[[list[str]], None] | None = None,
) -> str:
    """Create or repair a uv-managed virtual environment and return its Python path."""
    python = _venv_python(env_dir)
    runner = run_setup_fn or (lambda cmd: run_runtime_setup_command(cmd, label=label))
    resolve_uv = uv_executable_fn or _uv_executable
    with lock:
        if python.exists():
            try:
                check_import(str(python))
                return str(python)
            except RuntimeBootstrapError:
                pass

        uv = resolve_uv()
        env_dir.parent.mkdir(parents=True, exist_ok=True)
        if not python.exists():
            runner([uv, "venv", "--python", python_version, str(env_dir)])
        runner([uv, "pip", "install", "--python", str(python), *packages])
        invalidate_import_probe_cache(str(python))
        check_import(str(python))
        return str(python)


def ensure_runtime_packages(
    python: str,
    *,
    packages: Sequence[str],
    check_import: Callable[[str], bool],
    lock: threading.Lock,
    label: str,
    timeout: int = RUNTIME_SETUP_TIMEOUT_SECS,
    uv_executable_fn: Callable[[], str] | None = None,
    run_subprocess: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> str:
    """Ensure optional *packages* are installed into an existing managed runtime *python*."""
    if check_import(python):
        return python
    resolve_uv = uv_executable_fn or _uv_executable
    exec_fn = run_subprocess or subprocess.run
    with lock:
        if check_import(python):
            return python
        completed = exec_fn(
            [resolve_uv(), "pip", "install", "--python", python, *packages],
            check=False,
            capture_output=True,
            text=True,
            env=_clean_env(),
            timeout=timeout,
            **_subprocess_startup_kwargs(),
        )
        invalidate_import_probe_cache(python)
        if completed.returncode != 0 or not check_import(python):
            detail = (completed.stderr or completed.stdout or "").strip()[-500:]
            raise RuntimeBootstrapError(f"Could not install {label} support: {detail}")
    return python


def can_bootstrap_uv(
    *,
    which_fn: Callable[[str], str | None] = shutil.which,
    is_valid_managed_fn: Callable[[Path], bool] = _is_valid_managed_uv,
    archive_fn: Callable[[], str] = _uv_release_archive,
) -> bool:
    """Return whether uv is available locally or can be auto-bootstrapped on this platform."""
    configured = os.environ.get("GEOLIBRE_UV")
    if configured:
        resolved = str(Path(configured).expanduser())
        if os.path.isfile(resolved) and os.access(resolved, os.X_OK):
            return True
        raise RuntimeBootstrapError(f"Configured uv executable is not valid: {configured}")
    if which_fn("uv") or is_valid_managed_fn(_managed_uv_executable()):
        return True
    try:
        archive_fn()
        return True
    except RuntimeBootstrapError:
        return False
