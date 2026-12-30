"""Whitebox Next Gen sidecar endpoints."""

from __future__ import annotations

import base64
import contextlib
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from geolibre_server.vector_ops import MAX_FEATURES as MAX_LAYER_FEATURES
from geolibre_server.workers import load_worker_source, worker_path

from . import conversion
from .artifact_store import PerTenantArtifactStore
from .fs_sandbox import is_sandbox_confined, is_within_roots, pinned_working_directory
from .job_manager import JobManager
from .runtime import (
    RUNTIME_CATALOG_TIMEOUT_SECS,
    RUNTIME_SETUP_TIMEOUT_SECS,
    JobState,
    RuntimeBootstrapError,
    _clean_env,
    _runtime_cache_root,
    _runtime_setup_env,
    _subprocess_startup_kwargs,
    _uv_executable,
    check_python_import,
    ensure_managed_venv,
    resolve_configured_python,
    run_runtime_setup_command,
)
from .runtime import (
    _utc_now as _utc_now,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/whitebox", tags=["whitebox"])
WHITEBOX_RUNTIME_PACKAGE = os.environ.get(
    "GEOLIBRE_WHITEBOX_PACKAGE",
    "whitebox-workflows>=2.0.2",
)
WHITEBOX_PYTHON_VERSION = os.environ.get("GEOLIBRE_WHITEBOX_PYTHON_VERSION", "3.12")

_ENSURE_COG_SCRIPT = load_worker_source("whitebox_ensure_cog")


def _whitebox_run_timeout_secs() -> int:
    """Return the wall-clock timeout for a single Whitebox tool run.

    Reads ``GEOLIBRE_WHITEBOX_RUN_TIMEOUT_SECS`` so deployments can tune the
    cap for unusually long jobs; falls back to one hour when unset or invalid.
    """
    raw = os.environ.get("GEOLIBRE_WHITEBOX_RUN_TIMEOUT_SECS")
    if raw:
        try:
            value = int(raw)
            if value > 0:
                return value
        except ValueError:
            pass
    return 3600


def _try_kill(process: subprocess.Popen) -> None:
    """Kill a subprocess, ignoring the error if it has already exited.

    ``Popen.kill`` raises ``ProcessLookupError`` (a subclass of ``OSError``) on
    some platforms when the child is already gone. Swallowing it keeps the
    watchdog Timer callback from leaking an unhandled traceback to stderr.
    """
    with contextlib.suppress(OSError):
        process.kill()


class WhiteboxRunRequest(BaseModel):
    """Request body for a Whitebox tool run."""

    tool_id: str
    parameters: dict[str, Any] = {}
    tool: dict[str, Any] | None = None
    layer_inputs: dict[str, dict[str, Any] | list[dict[str, Any]]] = {}
    include_pro: bool = False
    tier: str = "open"


MAX_RETAINED_JOBS = 100
# Concurrent pending/running Whitebox jobs. Finished jobs are retained up to
# MAX_RETAINED_JOBS; in-flight work is refused with HTTP 429 once this cap is
# hit so a burst of /run calls cannot spawn unbounded tool sessions.
MAX_IN_FLIGHT_JOBS = 8
MAX_JOB_MESSAGES = 500

_JOB_MANAGER = JobManager(
    busy_detail="Too many Whitebox jobs in progress; try again shortly.",
    max_retained=MAX_RETAINED_JOBS,
    max_in_flight=MAX_IN_FLIGHT_JOBS,
    max_messages=MAX_JOB_MESSAGES,
    get_jobs=lambda: _JOBS,
    get_max_retained=lambda: MAX_RETAINED_JOBS,
    get_max_in_flight=lambda: MAX_IN_FLIGHT_JOBS,
)
_JOBS: dict[str, JobState] = _JOB_MANAGER.jobs
_JOBS_LOCK = _JOB_MANAGER.lock
_RUNTIME_SETUP_LOCK = threading.Lock()
_ARTIFACT_STORE = PerTenantArtifactStore("geolibre-whitebox")


def _check_python_import(python_executable: str) -> None:
    """Raise if a Python executable cannot import ``whitebox_workflows``."""
    check_python_import(
        python_executable,
        "import whitebox_workflows as wbw; print(getattr(wbw, '__version__', 'unknown'))",
        fallback_error="whitebox_workflows import failed",
    )


def _explicit_runtime_python() -> str | None:
    """Return an explicitly configured Whitebox Python executable."""
    return resolve_configured_python(("WBW_EXTERNAL_PYTHON", "WBW_PYTHON"), label="Whitebox")


def _managed_runtime_dir() -> Path:
    """Return the managed Whitebox runtime environment directory."""
    configured = os.environ.get("GEOLIBRE_WHITEBOX_ENV")
    if configured:
        return Path(configured).expanduser()
    return _runtime_cache_root() / "whitebox-runtime"


def _run_runtime_setup_command(command: list[str]) -> None:
    """Run a uv command used to create or update the managed runtime."""
    run_runtime_setup_command(
        command,
        label="Whitebox",
        env=_runtime_setup_env(),
        timeout=RUNTIME_SETUP_TIMEOUT_SECS,
    )


def _ensure_managed_runtime() -> str:
    """Create or update the managed Whitebox runtime and return its Python."""
    return ensure_managed_venv(
        _managed_runtime_dir(),
        python_version=WHITEBOX_PYTHON_VERSION,
        packages=(WHITEBOX_RUNTIME_PACKAGE,),
        check_import=_check_python_import,
        lock=_RUNTIME_SETUP_LOCK,
        label="Whitebox",
        uv_executable_fn=lambda: _uv_executable(),
        run_setup_fn=_run_runtime_setup_command,
    )


def _runtime_python() -> tuple[str, bool]:
    """Return the Python executable used for Whitebox and whether it is managed."""
    explicit = _explicit_runtime_python()
    if explicit:
        _check_python_import(explicit)
        return explicit, False
    return _ensure_managed_runtime(), True


def _runtime_import_status() -> tuple[str, str]:
    """Return the Whitebox Python executable and availability message."""
    python, managed = _runtime_python()
    if managed:
        return python, "Managed Whitebox runtime is available."
    return python, "Configured Whitebox runtime is available."


class ExternalRuntimeSession:
    """Whitebox runtime accessed through a Python subprocess."""

    def __init__(self, python_executable: str, include_pro: bool, tier: str):
        """Initialize the subprocess-backed session descriptor.

        Args:
            python_executable: Python executable that can import Whitebox.
            include_pro: Whether Pro tools should be requested.
            tier: Requested Whitebox runtime tier.
        """
        self.python_executable = python_executable
        self.include_pro = bool(include_pro)
        self.tier = str(tier or "open")

    def _invoke(
        self,
        method: str,
        timeout: int = RUNTIME_CATALOG_TIMEOUT_SECS,
        **kwargs: Any,
    ) -> str:
        """Invoke a JSON-oriented Whitebox runtime method."""
        payload = {
            "method": method,
            "include_pro": self.include_pro,
            "tier": self.tier,
            **kwargs,
        }
        runner_script = str(worker_path("whitebox_runner"))
        try:
            completed = subprocess.run(
                [self.python_executable, runner_script, "invoke", json.dumps(payload)],
                check=False,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=_clean_env(),
                timeout=timeout,
                **_subprocess_startup_kwargs(),
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeBootstrapError(
                f"{self.python_executable}: Whitebox runtime probe timed out "
                f"after {timeout} seconds"
            ) from exc
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip() or "unknown runtime error"
            raise RuntimeBootstrapError(f"{self.python_executable}: {detail}")
        return completed.stdout

    def get_runtime_capabilities_json(self) -> str:
        """Return Whitebox runtime capability metadata."""
        return self._invoke("capabilities")

    def list_tool_catalog_json(self) -> str:
        """Return the Whitebox tool catalog as JSON text."""
        return self._invoke("catalog")

    def get_tool_metadata_json(self, tool_id: str) -> str:
        """Return metadata for one Whitebox tool as JSON text."""
        return self._invoke("metadata", tool_id=tool_id)

    def run_tool_json_stream(
        self,
        tool_id: str,
        args_json: str,
        callback: Callable[[Any], None] | None = None,
        working_directory: str | None = None,
        on_process: Callable[[subprocess.Popen[str]], bool] | None = None,
    ) -> str:
        """Run a Whitebox tool and stream progress events to a callback.

        Args:
            tool_id: Whitebox tool identifier.
            args_json: JSON-encoded tool arguments.
            callback: Receives each progress event the runner emits.
            working_directory: Working directory for the runner subprocess.
            on_process: Called with the runner subprocess as soon as it starts,
                so a job can register it for cancellation. Returning True kills
                the subprocess immediately (the job was cancelled before it
                started).

        Returns:
            The runner's JSON result text.

        Raises:
            RuntimeBootstrapError: If the tool fails, times out or is killed.
        """
        payload = {
            "include_pro": self.include_pro,
            "tier": self.tier,
            "tool_id": tool_id,
            "args_json": args_json,
        }
        completed_result = ""
        errors: list[str] = []
        timeout = _whitebox_run_timeout_secs()
        timed_out = threading.Event()
        runner_script = str(worker_path("whitebox_runner"))
        process = subprocess.Popen(
            [self.python_executable, runner_script, "stream", json.dumps(payload)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=_clean_env(),
            cwd=working_directory,
            bufsize=1,
            **_subprocess_startup_kwargs(),
        )

        def _on_timeout() -> None:
            # Only flag a timeout if the process is still running: this avoids a
            # false "timed out" when the timer fires in the narrow window after
            # the process already exited (cleanly or with its own error) but
            # before watchdog.cancel() runs. Gating on liveness is correct on
            # every platform, unlike inspecting the sign of the exit code.
            if process.poll() is None:
                timed_out.set()
                _try_kill(process)

        # Drain stderr in a background thread: a subprocess that fills the
        # stderr pipe buffer (~64 KB on Linux) while we are blocked reading
        # stdout would otherwise deadlock both ends until the watchdog fires.
        stderr_chunks: list[str] = []

        def _drain_stderr() -> None:
            if process.stderr is not None:
                # Keep only a bounded prefix for the one-line error message, then
                # drain and discard the rest so a tool that floods stderr can't
                # balloon sidecar memory (and the pipe never fills).
                stderr_chunks.append(process.stderr.read(8192))
                process.stderr.read()

        try:
            if on_process is not None and on_process(process):
                _try_kill(process)
            if process.stdout is None:
                raise RuntimeBootstrapError("Whitebox subprocess stdout is unexpectedly None")
            stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
            stderr_thread.start()
            # A watchdog kills the subprocess if it exceeds the deadline.
            # ``for line in process.stdout`` blocks until the pipe closes, so a
            # Whitebox tool that hangs without emitting further output would
            # otherwise tie up this worker thread (and leak a child process)
            # indefinitely; process.wait()'s own timeout cannot fire because the
            # loop has already drained stdout.
            watchdog = threading.Timer(timeout, _on_timeout)
            watchdog.daemon = True
            watchdog.start()
            try:
                for line in process.stdout:
                    line = line.rstrip("\r\n")
                    if line.startswith("__WBW_EVENT__"):
                        if callback:
                            callback(
                                base64.b64decode(line[len("__WBW_EVENT__") :]).decode(
                                    "utf-8", "replace"
                                )
                            )
                    elif line.startswith("__WBW_RESULT__"):
                        completed_result = base64.b64decode(line[len("__WBW_RESULT__") :]).decode(
                            "utf-8", "replace"
                        )
                    elif line.startswith("__WBW_ERROR__"):
                        errors.append(
                            base64.b64decode(line[len("__WBW_ERROR__") :]).decode(
                                "utf-8", "replace"
                            )
                        )
                rc = process.wait()
            finally:
                watchdog.cancel()
                # Join here (not after the block) so the drain thread is always
                # awaited even when the stdout loop raises — the bounded timeout
                # keeps it from blocking before the outer finally kills the
                # process on the callback-exception path.
                stderr_thread.join(timeout=5)
            stderr = (stderr_chunks[0] if stderr_chunks else "").strip()
            # ``timed_out`` is only set when the watchdog killed a still-running
            # process (see _on_timeout), so a set flag reliably means a genuine
            # timeout regardless of the resulting exit code.
            if timed_out.is_set():
                raise RuntimeBootstrapError(f"Whitebox tool run timed out after {timeout} seconds")
            if rc != 0 or errors:
                raise RuntimeBootstrapError(
                    "\n".join(errors) or stderr or "Whitebox runtime execution failed"
                )
            return completed_result or "{}"
        finally:
            # Guard against leaking a still-running subprocess if an exception
            # is raised before it exits (e.g. a callback error mid-stream).
            # Reap the child after killing so it doesn't linger as a zombie.
            if process.poll() is None:
                _try_kill(process)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass


def create_runtime_session(include_pro: bool = False, tier: str = "open"):
    """Create a Whitebox runtime session lazily."""
    python, _managed = _runtime_python()
    return ExternalRuntimeSession(
        python,
        include_pro=include_pro,
        tier=tier,
    )


def _catalog_from_payload(payload: Any) -> list[dict[str, Any]]:
    """Extract a catalog list from a Whitebox JSON payload."""
    if isinstance(payload, str):
        payload = json.loads(payload)
    catalog = payload.get("tools", []) if isinstance(payload, dict) else payload
    if not isinstance(catalog, list):
        return []
    return [item for item in catalog if isinstance(item, dict)]


def _humanize_tool_id(tool_id: str) -> str:
    """Return a human-readable label for a Whitebox tool id."""
    text = re.sub(r"[_\-]+", " ", str(tool_id or "").strip())
    return " ".join(part.capitalize() for part in text.split()) or "Tool"


def _clean_params(params: Any) -> list[dict[str, Any]]:
    """Normalize params and drop values the toolbox UI cannot represent."""
    if not isinstance(params, list):
        return []
    cleaned: list[dict[str, Any]] = []
    for param in params:
        if not isinstance(param, dict):
            continue
        name = str(param.get("name", "")).strip()
        if name in {"args", "kwargs", "*args", "**kwargs"} or name.startswith("*"):
            continue
        cleaned.append(_normalize_param(param))
    return cleaned


def _normalize_param(param: dict[str, Any]) -> dict[str, Any]:
    """Normalize one Whitebox parameter for the frontend schema."""
    fixed = dict(param)
    fixed.setdefault("description", "")
    fixed.setdefault("required", False)
    fixed["kind"] = str(fixed.get("kind") or _infer_param_kind(fixed) or "string")
    fixed.setdefault("type", str(fixed.get("data_kind") or fixed["kind"]))
    options = _param_options(fixed)
    if options:
        fixed["options"] = options
    return fixed


def _infer_param_kind(param: dict[str, Any]) -> str:
    """Infer a GeoLibre parameter kind from Whitebox runtime metadata."""
    schema = param.get("schema")
    schema = schema if isinstance(schema, dict) else {}
    dataset = schema.get("dataset")
    dataset = dataset if isinstance(dataset, dict) else {}
    data_kind = str(
        param.get("data_kind") or dataset.get("kind") or param.get("type") or ""
    ).lower()
    role = str(param.get("io_role") or schema.get("kind") or "").lower()
    scalar = str(schema.get("scalar") or "").lower()

    if role == "output":
        return _dataset_param_kind(data_kind, "out")
    if role == "input":
        return _dataset_param_kind(data_kind, "in")
    if data_kind == "bool" or schema.get("kind") == "bool":
        return "bool"
    if schema.get("kind") == "enum" or _param_options(param):
        return "enum"
    if data_kind == "number" or schema.get("kind") == "scalar":
        if scalar in {"int", "integer", "u8", "u16", "u32", "u64", "i8", "i16", "i32", "i64"}:
            return "int"
        return "double"
    return "string"


def _dataset_param_kind(data_kind: str, suffix: str) -> str:
    """Return a dataset parameter kind with the requested in/out suffix."""
    if data_kind in {"raster", "vector", "lidar", "file"}:
        return f"{data_kind}_{suffix}"
    return f"file_{suffix}"


def _param_options(param: dict[str, Any]) -> list[str]:
    """Return enum option values from runtime metadata."""
    raw_options = param.get("options")
    if not raw_options:
        schema = param.get("schema")
        if isinstance(schema, dict):
            raw_options = schema.get("options")
    if not isinstance(raw_options, list):
        return []
    options: list[str] = []
    for option in raw_options:
        if isinstance(option, dict):
            value = option.get("value")
        else:
            value = option
        if value is not None:
            options.append(str(value))
    return options


def _normalize_catalog_item(item: dict[str, Any]) -> dict[str, Any]:
    """Normalize a Whitebox tool manifest for the GeoLibre frontend."""
    fixed = dict(item)
    tool_id = str(fixed.get("id", "")).strip()
    fixed.setdefault("display_name", _humanize_tool_id(tool_id))
    fixed.setdefault("summary", "")
    fixed.setdefault("category", "General")
    tier = str(fixed.get("license_tier_name") or fixed.get("license_tier") or "open")
    fixed["license_tier"] = tier.lower()
    fixed["locked"] = bool(fixed.get("locked", False) or not fixed.get("available", True))
    fixed["params"] = _clean_params(fixed.get("params", []))
    fixed.setdefault("defaults", {})
    return fixed


def _load_catalog(include_pro: bool = False, tier: str = "open") -> list[dict[str, Any]]:
    """Load the live Whitebox tool catalog."""
    session = create_runtime_session(include_pro=include_pro, tier=tier)
    return [
        _normalize_catalog_item(item)
        for item in _catalog_from_payload(session.list_tool_catalog_json())
    ]


def _parse_json_maybe(value: str) -> Any:
    """Parse a JSON string when possible, otherwise return the original text."""
    try:
        return json.loads(value)
    except Exception:
        return value


def _output_extension(kind: str) -> str:
    """Return the default file extension for a Whitebox parameter kind."""
    return {
        "raster_out": ".tif",
        "vector_out": ".geojson",
        "lidar_out": ".laz",
        "file_out": ".txt",
    }.get(kind, "")


def _safe_output_stem(tool_id: str, parameter_name: str) -> str:
    """Return a filesystem-safe output stem."""
    stem = f"{tool_id}_{parameter_name}".strip("_") or "whitebox_output"
    return re.sub(r"[^A-Za-z0-9_]+", "_", stem).strip("_") or "whitebox_output"


def _default_output_path(tool_id: str, parameter_name: str, kind: str) -> str:
    """Return a temporary output path for a Whitebox output parameter."""
    ext = _output_extension(kind)
    folder = _ARTIFACT_STORE.tenant_dir(gettempdir=tempfile.gettempdir, create=True)
    unique = uuid.uuid4().hex[:8]
    stem = _safe_output_stem(tool_id, parameter_name)
    return str(folder / f"{stem}_{unique}{ext}")


def _coerce_value(value: Any, kind: str) -> Any:
    """Coerce a frontend parameter value using its Whitebox kind."""
    if value is None or value == "":
        return None
    if kind == "bool":
        if isinstance(value, bool):
            return value
        return str(value).strip().lower() in {"true", "1", "yes", "y", "on"}
    if kind == "int":
        return int(float(value))
    if kind == "double":
        return float(value)
    return value


# Catalog wording that marks a dataset input as batch-capable. Whitebox tool
# descriptions read "... If omitted, runs in batch mode over all ... files in
# current directory." If a catalog release rephrases this, directory values
# fall through to normal argument coercion instead of enabling batch mode.
_BATCH_DESCRIPTION_PHRASES = ("batch mode", "current directory", "omitted")


def _is_batch_directory_input(param: dict[str, Any]) -> bool:
    """Return whether a parameter supports directory-backed batch mode.

    Args:
        param: Normalized Whitebox parameter metadata.

    Returns:
        True when the parameter is an input dataset that the catalog documents
        as batch-capable when omitted.
    """
    kind = str(param.get("kind") or "")
    description = str(param.get("description") or "").lower()
    return kind.endswith("_in") and all(
        phrase in description for phrase in _BATCH_DESCRIPTION_PHRASES
    )


def _batch_working_directory(value: Any, param: dict[str, Any]) -> str | None:
    """Return the working directory for a batch-mode input value.

    Args:
        value: Frontend parameter value.
        param: Normalized Whitebox parameter metadata.

    Returns:
        The normalized directory path when the value should trigger batch
        mode, otherwise None.
    """
    if not _is_batch_directory_input(param) or not isinstance(value, str):
        return None
    path = Path(value).expanduser()
    # Require an absolute, non-symlinked directory (matching the symlink
    # policy of whitebox_output) and normalize it so the single-directory
    # comparison in _prepare_arguments is not defeated by lexical variants
    # such as /data/./a.
    if not path.is_absolute() or path.is_symlink() or not path.is_dir():
        return None
    return str(path.resolve())


def _looks_geographic_geojson(geojson: dict[str, Any]) -> bool:
    """Return True when a GeoJSON has finite coordinates all inside WGS84 bounds."""
    has_coord = False

    def _walk_coords(coords: Any) -> bool:
        nonlocal has_coord
        if not isinstance(coords, (list, tuple)):
            return True
        if (
            len(coords) >= 2
            and isinstance(coords[0], (int, float))
            and isinstance(coords[1], (int, float))
        ):
            x, y = float(coords[0]), float(coords[1])
            if x == x and y == y and abs(x) != float("inf") and abs(y) != float("inf"):
                has_coord = True
                return abs(x) <= 180.0 and abs(y) <= 90.0
            return True
        return all(_walk_coords(item) for item in coords)

    def _walk_geometry(geom: Any) -> bool:
        if not isinstance(geom, dict):
            return True
        if geom.get("type") == "GeometryCollection":
            return all(_walk_geometry(m) for m in (geom.get("geometries") or []))
        return _walk_coords(geom.get("coordinates"))

    features = geojson.get("features")
    if isinstance(features, list):
        for feature in features:
            if isinstance(feature, dict) and not _walk_geometry(feature.get("geometry")):
                return False
    return has_coord


def _read_geotiff_epsg(path: str) -> int | None:
    """Read a standard EPSG code from a GeoTIFF's GeoKeyDirectoryTag without rasterio.

    The standard desktop sidecar installs ``pyproj`` (via the ``mssql`` extra)
    without ``rasterio``. Reading tag 34735 directly with stdlib ``struct``
    supports both classic TIFF (42) and BigTIFF (43) in little- or big-endian
    byte order so projected-DEM alignment works in the default desktop runtime.
    """
    import struct

    try:
        with open(path, "rb") as fh:
            header = fh.read(16)
            if len(header) < 8:
                return None
            if header[:2] == b"II":
                endian = "<"
            elif header[:2] == b"MM":
                endian = ">"
            else:
                return None
            magic = struct.unpack(f"{endian}H", header[2:4])[0]
            if magic == 42:
                ifd_offset = struct.unpack(f"{endian}I", header[4:8])[0]
                is_bigtiff = False
            elif magic == 43 and len(header) >= 16:
                offset_size, zero = struct.unpack(f"{endian}HH", header[4:8])
                if offset_size != 8 or zero != 0:
                    return None
                ifd_offset = struct.unpack(f"{endian}Q", header[8:16])[0]
                is_bigtiff = True
            else:
                return None

            fh.seek(ifd_offset)
            if is_bigtiff:
                count_bytes = fh.read(8)
                if len(count_bytes) < 8:
                    return None
                num_entries = struct.unpack(f"{endian}Q", count_bytes)[0]
                entry_size = 20
            else:
                count_bytes = fh.read(2)
                if len(count_bytes) < 2:
                    return None
                num_entries = struct.unpack(f"{endian}H", count_bytes)[0]
                entry_size = 12

            if num_entries > 4096:
                return None
            entries = fh.read(num_entries * entry_size)
            if len(entries) < num_entries * entry_size:
                return None

            geokeys_shorts: tuple[int, ...] | None = None
            for idx in range(num_entries):
                entry = entries[idx * entry_size : (idx + 1) * entry_size]
                if is_bigtiff:
                    tag, field_type, count = struct.unpack(f"{endian}HHQ", entry[:12])
                    val_bytes = entry[12:20]
                    inline_max = 4
                else:
                    tag, field_type, count = struct.unpack(f"{endian}HHI", entry[:8])
                    val_bytes = entry[8:12]
                    inline_max = 2
                if tag != 34735 or field_type != 3 or count < 4 or count > 4096:
                    continue
                if count <= inline_max:
                    raw = val_bytes[: count * 2]
                else:
                    val_offset = struct.unpack(f"{endian}{'Q' if is_bigtiff else 'I'}", val_bytes)[
                        0
                    ]
                    fh.seek(val_offset)
                    raw = fh.read(count * 2)
                if len(raw) == count * 2:
                    geokeys_shorts = struct.unpack(f"{endian}{count}H", raw)
                break
    except (OSError, struct.error, ValueError):
        return None

    if not geokeys_shorts or len(geokeys_shorts) < 4:
        return None
    num_keys = geokeys_shorts[3]
    keys: dict[int, int] = {}
    for k in range(num_keys):
        base = 4 + k * 4
        if base + 4 > len(geokeys_shorts):
            break
        key_id, location, _count, value = geokeys_shorts[base : base + 4]
        if location == 0:
            keys[key_id] = value

    model = keys.get(1024)  # GTModelTypeGeoKey
    proj_epsg = keys.get(3072)  # ProjectedCSTypeGeoKey
    geog_epsg = keys.get(2048)  # GeographicTypeGeoKey
    if model == 1 or (model != 2 and proj_epsg is not None):
        code = proj_epsg
    elif model == 3:
        code = None
    else:
        code = geog_epsg
    if isinstance(code, int) and 1 <= code < 32767:
        return code
    return None


def _read_raster_crs(raster_path: str) -> Any:
    """Resolve a raster's CRS as a ``pyproj.CRS``, using rasterio when available."""
    try:
        import pyproj
    except ImportError:
        return None

    try:
        import rasterio

        with rasterio.open(raster_path) as src:
            if src.crs is not None:
                return pyproj.CRS.from_user_input(src.crs)
    except Exception:
        pass

    epsg = _read_geotiff_epsg(raster_path)
    if epsg is None:
        return None
    try:
        return pyproj.CRS.from_epsg(epsg)
    except Exception:
        return None


def _transform_geojson_coordinates(geojson: dict[str, Any], transformer: Any) -> dict[str, Any]:
    """Deep-copy a GeoJSON dict, transform all coordinates, and strip stale bboxes."""
    import copy
    import math

    def _transform_coords(coords: Any) -> Any:
        if not isinstance(coords, list):
            return coords
        if (
            len(coords) >= 2
            and isinstance(coords[0], (int, float))
            and isinstance(coords[1], (int, float))
        ):
            nx, ny = transformer.transform(coords[0], coords[1])
            if not (math.isfinite(nx) and math.isfinite(ny)):
                raise ValueError("Non-finite transformed coordinate")
            return [nx, ny, *coords[2:]]
        return [_transform_coords(item) for item in coords]

    def _transform_geom(geom: Any) -> None:
        if not isinstance(geom, dict):
            return
        geom.pop("bbox", None)
        if geom.get("type") == "GeometryCollection":
            for member in geom.get("geometries") or []:
                _transform_geom(member)
            return
        if "coordinates" in geom:
            geom["coordinates"] = _transform_coords(geom["coordinates"])

    transformed = copy.deepcopy(geojson)
    transformed.pop("bbox", None)
    for feature in transformed.get("features") or []:
        if isinstance(feature, dict):
            feature.pop("bbox", None)
            _transform_geom(feature.get("geometry"))
    return transformed


def _align_geojson_to_raster_crs(
    geojson: dict[str, Any],
    raster_path: str | None,
    aligned_raster_crs: list[Any] | None = None,
) -> dict[str, Any]:
    """Reproject a GeoJSON layer input to match a companion raster's CRS.

    Map layers in GeoLibre are WGS84 GeoJSON (RFC 7946), while loaded DEMs and
    rasters retain their native CRS (e.g. UTM). Whitebox evaluates vector
    coordinates directly in the raster's coordinate space, so unaligned WGS84
    points miss a projected raster (GeoLibre#4235). Degrades cleanly to the
    original GeoJSON when ``pyproj`` is absent or the CRS cannot be resolved.
    """
    if not raster_path:
        return geojson
    try:
        import pyproj
    except ImportError:
        return geojson

    dst_crs = _read_raster_crs(raster_path)
    if dst_crs is None:
        return geojson

    crs_member = geojson.get("crs")
    has_explicit_crs = crs_member is not None
    if has_explicit_crs:
        props = crs_member.get("properties") if isinstance(crs_member, dict) else None
        crs_name = props.get("name") if isinstance(props, dict) else None
        if not isinstance(crs_name, str) or not crs_name.strip():
            return geojson
        try:
            src_crs = pyproj.CRS.from_user_input(crs_name)
        except Exception:
            return geojson
    else:
        if not _looks_geographic_geojson(geojson):
            return geojson
        src_crs = pyproj.CRS.from_epsg(4326)

    try:
        if src_crs == dst_crs:
            return geojson
        transformer = pyproj.Transformer.from_crs(src_crs, dst_crs, always_xy=True)
    except Exception:
        return geojson

    try:
        aligned = _transform_geojson_coordinates(geojson, transformer)
        epsg = dst_crs.to_epsg(min_confidence=100)
        if epsg is not None and epsg != 4326:
            aligned["crs"] = {"type": "name", "properties": {"name": f"EPSG:{epsg}"}}
        else:
            aligned.pop("crs", None)
        if aligned_raster_crs is not None and not aligned_raster_crs:
            aligned_raster_crs.append(dst_crs)
        return aligned
    except Exception:
        return geojson


def _first_raster_input_path(
    request: WhiteboxRunRequest,
    specs: dict[str, dict[str, Any]],
    working_directory: str | None = None,
) -> str | None:
    """Return the first existing confined raster_in path on a run request."""
    base = Path(working_directory) if working_directory else None
    for name, spec in specs.items():
        if str(spec.get("kind") or "") != "raster_in":
            continue
        raw = request.parameters.get(name)
        if not isinstance(raw, str) or not raw.strip():
            continue
        for member in _split_multi_paths(raw):
            if not member:
                continue
            candidate = Path(member).expanduser()
            if not candidate.is_absolute() and base is not None:
                candidate = base / candidate
            try:
                if not is_within_roots(candidate):
                    continue
                if candidate.is_file():
                    return str(candidate)
            except (OSError, ValueError):
                continue
    return None


def _write_layer_input(
    param_name: str,
    layer: dict[str, Any],
    temp_paths: list[Path],
    raster_crs_path: str | None = None,
    aligned_raster_crs: list[Any] | None = None,
) -> str:
    """Write an embedded layer input to a temporary file.

    Args:
        param_name: Parameter name that receives the temporary file path.
        layer: Layer payload from the frontend.
        temp_paths: Collection of temporary paths to remove after execution.
        raster_crs_path: Optional companion raster path whose CRS the GeoJSON
            should be aligned to before writing.
        aligned_raster_crs: Optional collector recording the companion raster
            CRS when the input was aligned so vector outputs can be restored to
            WGS84 after the tool runs.

    Returns:
        Path to the materialized input file.

    Raises:
        ValueError: When the layer payload is not GeoJSON, or exceeds the
            shared feature cap used by vector/PostGIS/Sedona paths.
    """
    geojson = layer.get("geojson")
    if not isinstance(geojson, dict):
        raise ValueError(f"Layer input for {param_name} does not contain GeoJSON.")
    features = geojson.get("features") or []
    if isinstance(features, list) and len(features) > MAX_LAYER_FEATURES:
        raise ValueError(
            f"Layer input for {param_name} exceeds the {MAX_LAYER_FEATURES}-feature limit"
        )
    if raster_crs_path:
        geojson = _align_geojson_to_raster_crs(
            geojson, raster_crs_path, aligned_raster_crs=aligned_raster_crs
        )
    folder = Path(tempfile.mkdtemp(prefix="geolibre-whitebox-input-"))
    temp_paths.append(folder)
    path = folder / f"{_safe_output_stem('input', param_name)}.geojson"
    path.write_text(json.dumps(geojson), encoding="utf-8")
    return str(path)


def _ensure_within_roots(path_value: str) -> None:
    """Reject a Whitebox path argument that escapes the configured roots.

    No-op when ``GEOLIBRE_CONVERSION_ROOTS`` is unset, which only a sidecar
    started by hand gets: the desktop launcher sets it to the user's own
    directories and media, and the Docker/web build (whose sidecar is reachable
    same-origin through the nginx proxy) sets it to its data mount. When set,
    attacker-supplied ``*_in``/``*_out`` paths and batch directories are confined
    to those roots so ``/whitebox/run`` cannot read or overwrite arbitrary
    container files — the same confinement the conversion and raster routers
    already enforce via :func:`_is_within_roots`.

    Args:
        path_value: A path string taken from the run request parameters.

    Raises:
        HTTPException: 403 when a root allowlist is configured and the resolved
            path lies outside every allowlisted root.
    """
    # is_within_roots returns True when no allowlist is configured, so this is a
    # no-op on desktop and only confines paths in the Docker/web build.
    try:
        within_roots = is_within_roots(Path(path_value).expanduser())
    except ValueError as error:
        # e.g. an embedded NUL byte makes Path.resolve() raise; reject with a 403
        # rather than letting it surface as an uncaught 500.
        raise HTTPException(status_code=403, detail=f"Invalid path: {error}") from error
    if not within_roots:
        raise HTTPException(
            status_code=403,
            detail="Path is outside the allowed processing directories",
        )


def _looks_like_fs_path(value: str) -> bool:
    """Whether a parameter value looks like a filesystem path that could escape.

    A value is "escape-shaped" when it is absolute (POSIX ``/…`` or a Windows
    drive ``C:\\…``) or contains a ``..`` parent-traversal segment. Relative
    paths without ``..`` stay under the working directory and cannot reach
    outside the roots, and plain scalar strings (numbers, enums, CRS codes) are
    ignored. This lets the sandbox check key off the *value shape* rather than
    the client-declared ``kind`` — ``request.tool`` is free-form and untrusted,
    so a caller could mislabel a path parameter's ``kind`` to skip a kind-based
    check while still passing a real path Whitebox will act on.

    Args:
        value: A raw string parameter value from the run request.

    Returns:
        True when the value should be confined to the allowlisted roots.
    """
    text = value.strip()
    if not text:
        return False
    if text.startswith(("/", "\\", "~")):
        return True
    if len(text) >= 2 and text[1] == ":" and text[0].isascii() and text[0].isalpha():
        return True
    return ".." in text.replace("\\", "/").split("/")


def _iter_string_values(value: Any):
    """Yield every string contained directly or nested inside lists/tuples/dicts."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _iter_string_values(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from _iter_string_values(item)


def _split_multi_paths(value: str) -> list[str]:
    """Split comma- or semicolon-delimited multi-file Whitebox parameter values."""
    return [item.strip() for item in re.split(r"[,;]", value)]


def _pinned_working_directory(absolute_paths: list[str]) -> str:
    """Choose the root to pin the non-batch subprocess cwd to."""
    return pinned_working_directory(absolute_paths)


def _prepare_arguments(
    request: WhiteboxRunRequest,
    temp_paths: list[Path],
    generated_output_paths: list[Path] | None = None,
    aligned_raster_crs: list[Any] | None = None,
) -> tuple[dict[str, Any], str | None]:
    """Prepare a Whitebox JSON argument payload from a run request.

    Args:
        request: Tool run request from the frontend.
        temp_paths: Collection of temporary paths to remove after execution.
        generated_output_paths: Optional collector for generated default outputs.
        aligned_raster_crs: Optional collector recording the companion raster
            CRS when an embedded vector input was aligned to it.

    Returns:
        A tuple containing the argument payload and an optional subprocess
        working directory for directory-backed batch tools.
    """
    specs = {
        str(param.get("name")): param
        for param in (request.tool or {}).get("params", [])
        if isinstance(param, dict)
    }
    args: dict[str, Any] = {}
    working_directory: str | None = None
    absolute_paths: list[str] = []
    pending_layer_inputs: list[tuple[str, str]] = []
    # Preserve parameter order, then append embedded-only inputs. Browser and
    # in-memory layers intentionally have no matching filesystem parameter.
    names = dict.fromkeys((*request.parameters, *request.layer_inputs))
    for name in names:
        value = request.parameters.get(name)
        spec = specs.get(str(name), {})
        kind = str(spec.get("kind") or "")
        if name in request.layer_inputs:
            # Defer materializing embedded layers until after working_directory
            # is determined so relative companion raster paths resolve against
            # the exact working directory Whitebox will use.
            pending_layer_inputs.append((name, kind))
            continue
        for str_val in _iter_string_values(value):
            members = (
                _split_multi_paths(str_val) if ("," in str_val or ";" in str_val) else [str_val]
            )
            for path_value in members:
                if not _looks_like_fs_path(path_value):
                    continue
                _ensure_within_roots(path_value)
                if Path(path_value).expanduser().is_absolute():
                    absolute_paths.append(path_value)
        batch_directory = _batch_working_directory(value, spec)
        if batch_directory:
            _ensure_within_roots(batch_directory)
            if working_directory and working_directory != batch_directory:
                raise ValueError("Only one Whitebox batch input directory is supported.")
            working_directory = batch_directory
            continue
        coerced = _coerce_value(value, kind)
        if coerced is not None:
            args[name] = coerced

    for name, spec in specs.items():
        kind = str(spec.get("kind") or "")
        if kind.endswith("_out") and not args.get(name) and not working_directory:
            default_path = _default_output_path(request.tool_id, name, kind)
            args[name] = default_path
            if generated_output_paths is not None:
                generated_output_paths.append(Path(default_path))

    # When a root allowlist is configured and this is not a batch run, pin the
    # subprocess working directory to an allowlisted root. Whitebox resolves a
    # *relative* path argument (e.g. "out.tif" — not "escape-shaped", so it skips
    # _ensure_within_roots) against its cwd; without this that cwd is the
    # sidecar's own (WORKDIR /app in the Docker image), letting a relative value
    # read or write outside GEOLIBRE_CONVERSION_ROOTS. Pinning cwd to a root
    # keeps relative paths inside the sandbox. Set after default outputs are
    # generated so their `not working_directory` condition still holds. The root
    # is chosen from the run's absolute paths (so multi-root deployments resolve
    # relative paths under the right root), falling back to the first root.
    roots_confined = is_sandbox_confined()
    if working_directory is None and roots_confined:
        working_directory = _pinned_working_directory(absolute_paths)

    if working_directory is not None and roots_confined:
        base = Path(working_directory)
        for value in args.values():
            for str_val in _iter_string_values(value):
                for member in _split_multi_paths(str_val):
                    if member and not Path(member).is_absolute():
                        _ensure_within_roots(str(base / member))

    if pending_layer_inputs:
        raster_crs_path = _first_raster_input_path(
            request, specs, working_directory=working_directory
        )
        for name, kind in pending_layer_inputs:
            embedded = request.layer_inputs[name]
            if isinstance(embedded, list):
                value = ",".join(
                    _write_layer_input(
                        f"{name}_{index + 1}",
                        layer,
                        temp_paths,
                        raster_crs_path=raster_crs_path,
                        aligned_raster_crs=aligned_raster_crs,
                    )
                    for index, layer in enumerate(embedded)
                )
            else:
                value = _write_layer_input(
                    name,
                    embedded,
                    temp_paths,
                    raster_crs_path=raster_crs_path,
                    aligned_raster_crs=aligned_raster_crs,
                )
            coerced = _coerce_value(value, kind)
            if coerced is not None:
                args[name] = coerced
    return args, working_directory


def _resolve_output_value(value: Any, working_directory: str | None) -> Any:
    """Resolve an output path, expanding ``~`` and joining relative paths to ``working_directory``."""
    if isinstance(value, str) and value.strip():
        expanded = os.path.expanduser(value)
        if os.path.isabs(expanded):
            return os.path.normpath(expanded)
        if working_directory:
            return os.path.normpath(os.path.join(working_directory, expanded))
        return value
    if isinstance(value, dict) and isinstance(value.get("path"), str) and value["path"].strip():
        expanded = os.path.expanduser(value["path"])
        if os.path.isabs(expanded):
            return {**value, "path": os.path.normpath(expanded)}
        if working_directory:
            return {
                **value,
                "path": os.path.normpath(os.path.join(working_directory, expanded)),
            }
    return value


def _extract_outputs(
    result: Any,
    args: dict[str, Any],
    tool: dict[str, Any] | None,
    working_directory: str | None = None,
) -> dict[str, Any]:
    """Extract output paths from runtime result JSON and output parameters."""
    outputs: dict[str, Any] = {}
    output_param_names: set[str] = set()
    for param in (tool or {}).get("params", []):
        if not isinstance(param, dict):
            continue
        name = str(param.get("name") or "")
        if name and str(param.get("kind") or "").endswith("_out"):
            output_param_names.add(name)

    if isinstance(result, dict):
        raw_outputs = result.get("outputs")
        if isinstance(raw_outputs, dict):
            for name, value in raw_outputs.items():
                if not output_param_names or name in output_param_names:
                    outputs[str(name)] = _resolve_output_value(value, working_directory)
        elif not output_param_names:
            outputs.update(result)

    for param in (tool or {}).get("params", []):
        if not isinstance(param, dict):
            continue
        name = str(param.get("name") or "")
        if str(param.get("kind") or "").endswith("_out") and name in args:
            outputs.setdefault(name, _resolve_output_value({"path": args[name]}, working_directory))
    return outputs


def _raster_output_paths(
    args: dict[str, Any],
    tool: dict[str, Any] | None,
    working_directory: str | None = None,
    allowed_temp_paths: list[Path] | None = None,
) -> list[str]:
    """Return existing confined filesystem paths declared as raster outputs."""
    allowed_temps: set[Path] = set()
    for temp in allowed_temp_paths or ():
        try:
            allowed_temps.add(temp.resolve())
        except (OSError, RuntimeError, ValueError):
            continue
    paths: list[str] = []
    for param in (tool or {}).get("params", []):
        if not isinstance(param, dict) or str(param.get("kind") or "") != "raster_out":
            continue
        value = args.get(str(param.get("name") or ""))
        if not isinstance(value, str) or not value.strip():
            continue
        resolved_str = _resolve_output_value(value, working_directory)
        if not isinstance(resolved_str, str) or not resolved_str.strip():
            continue
        try:
            resolved = Path(resolved_str).resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        if resolved not in allowed_temps and not is_within_roots(resolved):
            continue
        if resolved.is_file():
            paths.append(str(resolved))
    return paths


def _ensure_raster_outputs_are_cogs(
    args: dict[str, Any],
    tool: dict[str, Any] | None,
    on_message: Callable[[str], None],
    temp_paths: list[Path],
    working_directory: str | None = None,
    allowed_output_paths: list[Path] | None = None,
) -> None:
    """Convert striped Whitebox raster outputs to valid COGs in place."""
    allowed_paths = [*temp_paths, *(allowed_output_paths or ())]
    paths = _raster_output_paths(
        args, tool, working_directory=working_directory, allowed_temp_paths=allowed_paths
    )
    if not paths:
        return
    python = conversion._runtime_python()
    for path in paths:
        output_path = Path(path)
        descriptor, temporary = tempfile.mkstemp(
            prefix=f".{output_path.name}.",
            suffix=".geolibre-cog.tmp",
            dir=output_path.parent,
        )
        os.close(descriptor)
        temporary_path = Path(temporary)
        temp_paths.append(temporary_path)
        completed = subprocess.run(
            [python, "-c", _ENSURE_COG_SCRIPT, path, temporary],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=_clean_env(),
            timeout=conversion.CONVERSION_RUN_TIMEOUT_SECS,
            **_subprocess_startup_kwargs(),
        )
        if completed.returncode != 0:
            detail = completed.stderr.strip() or completed.stdout.strip()
            raise RuntimeError(f"Could not optimize Whitebox raster output: {detail}")
        converted = False
        for line in completed.stdout.splitlines():
            if not line.startswith(conversion._RESULT_MARKER):
                continue
            try:
                converted = bool(
                    json.loads(line[len(conversion._RESULT_MARKER) :]).get("converted")
                )
            except (json.JSONDecodeError, AttributeError):
                pass
        if converted:
            on_message(f"Converted {Path(path).name} to a Cloud Optimized GeoTIFF.")


def _job_update(job_id: str, **patch: Any) -> None:
    """Update an in-memory Whitebox job."""
    _JOB_MANAGER.update(job_id, **patch)


def _append_job_message(job_id: str, event: Any) -> None:
    """Append a runtime event to a job message log."""
    parsed = _parse_json_maybe(event) if isinstance(event, str) else event
    if isinstance(parsed, dict):
        message = parsed.get("message") or parsed.get("type") or json.dumps(parsed)
    else:
        message = str(parsed)
    _JOB_MANAGER.append_message(job_id, message)


def _is_cancelled(job_id: str) -> bool:
    """Return True if *job_id* has been marked for cancellation.

    Args:
        job_id: The Whitebox job id.

    Returns:
        Whether a client asked to cancel the job.
    """
    return _JOB_MANAGER.is_cancelled(job_id)


def _cancel_job(job_id: str) -> None:
    """Stop a pending or running Whitebox job; it then reports ``cancelled``.

    Args:
        job_id: The Whitebox job id.
    """
    _JOB_MANAGER.cancel(job_id)


class _JobCancelled(Exception):
    """Raised inside a job runner once the job has been cancelled."""


def _raise_if_cancelled(job_id: str) -> None:
    """Abort the job runner when the job has been cancelled.

    Args:
        job_id: The Whitebox job id.

    Raises:
        _JobCancelled: If a client cancelled the job.
    """
    if _is_cancelled(job_id):
        raise _JobCancelled


def _restore_vector_outputs_to_wgs84(
    args: dict[str, Any],
    tool: dict[str, Any] | None,
    source_crs: Any,
    working_directory: str | None = None,
    allowed_output_paths: list[Path] | None = None,
) -> None:
    """Reproject projected GeoJSON vector outputs back to WGS84 after a tool run.

    When an embedded vector input was aligned to a companion projected raster
    (EPSG or custom non-EPSG), Whitebox may emit GeoJSON vector outputs in the
    raster's projected coordinates. Restore WGS84 so map layers render in the
    right place while avoiding double-reprojection when Whitebox already wrote
    WGS84 coordinates.
    """
    if source_crs is None:
        return
    try:
        import pyproj

        wgs84 = pyproj.CRS.from_epsg(4326)
        if source_crs == wgs84:
            return
        source_epsg = source_crs.to_epsg(min_confidence=100)
        default_transformer = pyproj.Transformer.from_crs(source_crs, wgs84, always_xy=True)
    except Exception:
        return

    allowed_temps: set[Path] = set()
    for temp in allowed_output_paths or ():
        try:
            allowed_temps.add(temp.resolve())
        except (OSError, RuntimeError, ValueError):
            continue

    for param in (tool or {}).get("params", []):
        if not isinstance(param, dict) or str(param.get("kind") or "") != "vector_out":
            continue
        value = args.get(str(param.get("name") or ""))
        if not isinstance(value, str) or not value.strip():
            continue
        resolved_str = _resolve_output_value(value, working_directory)
        if not isinstance(resolved_str, str) or not resolved_str.lower().endswith(".geojson"):
            continue
        try:
            resolved = Path(resolved_str).resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        if resolved not in allowed_temps and not is_within_roots(resolved):
            continue
        if not resolved.is_file():
            continue
        try:
            parsed = json.loads(resolved.read_text(encoding="utf-8"))
            if not isinstance(parsed, dict) or parsed.get("type") != "FeatureCollection":
                continue
            out_crs_member = parsed.get("crs")
            if out_crs_member is not None:
                props = (
                    out_crs_member.get("properties") if isinstance(out_crs_member, dict) else None
                )
                out_crs_name = props.get("name") if isinstance(props, dict) else None
                if not isinstance(out_crs_name, str) or not out_crs_name.strip():
                    continue
                out_crs = pyproj.CRS.from_user_input(out_crs_name)
                if out_crs == wgs84:
                    continue
                transformer = pyproj.Transformer.from_crs(out_crs, wgs84, always_xy=True)
            else:
                # For EPSG-tagged inputs, some Whitebox runtimes already
                # reproject GeoJSON outputs back to WGS84; skip if coordinates
                # are already geographic. For non-EPSG inputs, Whitebox had no
                # EPSG tag and always writes raw projected coords (even near a
                # custom origin inside +/-180 and +/-90), so restore unconditionally.
                if source_epsg is not None and _looks_geographic_geojson(parsed):
                    continue
                transformer = default_transformer
            restored = _transform_geojson_coordinates(parsed, transformer)
            restored.pop("crs", None)
            resolved.write_text(json.dumps(restored), encoding="utf-8")
        except Exception:
            continue


def _run_job(job_id: str, request: WhiteboxRunRequest) -> None:
    """Run a Whitebox job in a background thread."""
    temp_paths: list[Path] = []
    generated_output_paths: list[Path] = []
    aligned_raster_crs: list[Any] = []
    try:
        _job_update(job_id, status="running")
        args, working_directory = _prepare_arguments(
            request,
            temp_paths,
            generated_output_paths,
            aligned_raster_crs=aligned_raster_crs,
        )
        _raise_if_cancelled(job_id)
        session = create_runtime_session(
            include_pro=request.include_pro,
            tier=request.tier or "open",
        )
        raw_result = session.run_tool_json_stream(
            request.tool_id,
            json.dumps(args),
            lambda event: _append_job_message(job_id, event),
            working_directory=working_directory,
            on_process=lambda process: _JOB_MANAGER.register_process(job_id, process),
        )
        _raise_if_cancelled(job_id)
        result = _parse_json_maybe(raw_result)
        _ensure_raster_outputs_are_cogs(
            args,
            request.tool,
            lambda message: _append_job_message(job_id, message),
            temp_paths,
            working_directory=working_directory,
            allowed_output_paths=generated_output_paths,
        )
        if aligned_raster_crs:
            _restore_vector_outputs_to_wgs84(
                args,
                request.tool,
                aligned_raster_crs[0],
                working_directory=working_directory,
                allowed_output_paths=generated_output_paths,
            )
        _raise_if_cancelled(job_id)
        _job_update(
            job_id,
            status="succeeded",
            result=result,
            outputs=_extract_outputs(
                result, args, request.tool, working_directory=working_directory
            ),
        )
    except Exception as exc:
        # A cancelled run is killed mid-stream, so the runner reports a failure;
        # the cancellation, not that failure, is what the client asked for.
        if isinstance(exc, _JobCancelled) or _is_cancelled(job_id):
            _job_update(job_id, status="cancelled", error="Cancelled.")
            return
        # The exception (a RuntimeBootstrapError) carries the subprocess's full
        # traceback and interpreter path; log it server-side and surface only a
        # generic message so /run and /jobs/{id} don't leak internals to clients
        # (the sidecar is proxied to the browser build). Streamed progress
        # messages are preserved untouched. Matches /status, /tools, /tools/{id}.
        logger.warning("Whitebox job %s failed", job_id, exc_info=True)
        _job_update(
            job_id,
            status="failed",
            error="Tool execution failed. See the sidecar logs for details.",
        )
    finally:
        _JOB_MANAGER.clear_process(job_id)
        for path in temp_paths:
            if path.is_dir():
                shutil.rmtree(path, ignore_errors=True)
            else:
                path.unlink(missing_ok=True)


@router.get("/status")
def whitebox_status():
    """Return Whitebox runtime availability."""
    try:
        python, message = _runtime_import_status()
        return {
            "available": True,
            "message": message,
            "capabilities": None,
            "python": python,
        }
    except Exception:
        logger.warning("Whitebox runtime unavailable", exc_info=True)
        return {
            "available": False,
            "message": "Whitebox runtime is unavailable",
            "capabilities": None,
            "python": None,
        }


@router.get("/tools")
def whitebox_tools(include_pro: bool = False, tier: str = "open"):
    """Return the Whitebox toolbox catalog."""
    try:
        tools = _load_catalog(include_pro=include_pro, tier=tier)
    except Exception as exc:
        logger.warning("Failed to load Whitebox tool catalog", exc_info=True)
        raise HTTPException(status_code=503, detail="Whitebox tool catalog is unavailable") from exc
    return {"tools": tools, "tool_count": len(tools)}


@router.get("/tools/{tool_id}")
def whitebox_tool(tool_id: str, include_pro: bool = False, tier: str = "open"):
    """Return metadata for one Whitebox tool."""
    try:
        session = create_runtime_session(include_pro=include_pro, tier=tier)
        metadata = _parse_json_maybe(session.get_tool_metadata_json(tool_id))
    except Exception as exc:
        logger.warning("Failed to load metadata for Whitebox tool %s", tool_id, exc_info=True)
        raise HTTPException(
            status_code=503, detail="Whitebox tool metadata is unavailable"
        ) from exc
    return metadata


def _evict_finished_jobs_locked() -> None:
    """Drop the oldest finished jobs once the retention cap is exceeded."""
    _JOB_MANAGER.evict_finished_locked()


def _count_in_flight_jobs_locked() -> int:
    """Return how many jobs are pending or running. Caller must hold ``_JOBS_LOCK``."""
    return _JOB_MANAGER.count_in_flight_locked()


@router.post("/run")
def whitebox_run(request: WhiteboxRunRequest):
    """Start a background Whitebox tool run."""
    tool_id = request.tool_id.strip()
    if not tool_id:
        raise HTTPException(status_code=400, detail="tool_id is required")
    # Reject oversized embedded layers before enqueueing work, matching the
    # 413 vector/PostGIS/Sedona feature cap (defense-in-depth also lives in
    # ``_write_layer_input``).
    for name, value in request.layer_inputs.items():
        layers = value if isinstance(value, list) else [value]
        for layer in layers:
            geojson = layer.get("geojson") if isinstance(layer, dict) else None
            if not isinstance(geojson, dict):
                continue
            features = geojson.get("features") or []
            if isinstance(features, list) and len(features) > MAX_LAYER_FEATURES:
                raise HTTPException(
                    status_code=413,
                    detail=(
                        f"Layer input for {name} exceeds the {MAX_LAYER_FEATURES}-feature limit"
                    ),
                )
    return _JOB_MANAGER.start_thread_job(tool_id, _run_job, (request,))


@router.get("/jobs/{job_id}")
def whitebox_job(job_id: str):
    """Return state for a Whitebox background job."""
    job = _JOB_MANAGER.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return job


@router.get("/jobs/{job_id}/stream")
async def whitebox_job_stream(job_id: str, request: Request):
    """Stream live Server-Sent Events (SSE) progress updates for a Whitebox job."""
    return _JOB_MANAGER.make_sse_response(job_id, request=request)


@router.post("/jobs/{job_id}/cancel")
def whitebox_cancel(job_id: str):
    """Request cancellation of a pending or running Whitebox job.

    Cancelling a job that has already finished is a no-op that returns its final
    state, so a client racing completion never sees an error. Cancellation is
    best-effort: work already completing may still report success, and completed
    output is not rolled back. The response is the current state; clients should
    keep polling until a terminal state.

    Args:
        job_id: The Whitebox job id.

    Returns:
        The job's current state.

    Raises:
        HTTPException: 404 if the job is unknown (or owned by another tenant).
    """
    if _JOB_MANAGER.get(job_id) is None:
        raise HTTPException(status_code=404, detail="Job not found")
    _cancel_job(job_id)
    return _JOB_MANAGER.get(job_id)


def _normalize_output_path(path: str) -> str:
    """Return an absolute, lexically normalized path without following symlinks.

    Symlinks are deliberately not resolved: resolving them would let a symlink
    that points at an allowlisted target masquerade as that target during the
    /output allowlist check. Lexical normalization still collapses ``..`` and
    redundant separators so the comparison is robust.
    """
    expanded = os.path.expanduser(path)
    return os.path.normpath(os.path.abspath(expanded))


def _known_output_paths() -> set[str]:
    """Return the set of output paths produced by jobs visible to the calling tenant."""
    paths: set[str] = set()
    for job in _JOB_MANAGER.list_for_tenant():
        for value in job.outputs.values():
            candidate = value.get("path") if isinstance(value, dict) else value
            if isinstance(candidate, str) and candidate.strip():
                try:
                    paths.add(_normalize_output_path(candidate))
                except OSError:
                    continue
    return paths


def _read_text_no_symlink(output_path: str) -> str:
    """Read a file's text while rejecting a symlinked final path component.

    The path must be the literal (unresolved) output path so that opening with
    ``O_NOFOLLOW`` rejects a final component that was swapped for a symlink
    between the allowlist check and the read. On platforms without
    ``O_NOFOLLOW`` (Windows) the flag degrades to 0 and the upfront
    ``is_symlink`` check is the only mitigation.
    """
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(output_path, flags), "r", encoding="utf-8") as handle:
        return handle.read()


@router.get("/output")
def whitebox_output(path: str):
    """Read a JSON or GeoJSON Whitebox output file."""
    output_path = _normalize_output_path(path)
    if Path(output_path).suffix.lower() not in {".json", ".geojson"}:
        raise HTTPException(status_code=400, detail="Only JSON outputs can be read")
    if output_path not in _known_output_paths():
        raise HTTPException(status_code=403, detail="Path is not a known Whitebox output")
    if is_sandbox_confined():
        # Allow server-generated default outputs under the calling tenant's
        # Whitebox artifact dir as well as paths confined within active sandbox roots.
        resolved_output = Path(output_path).resolve()
        in_default_tmp = _ARTIFACT_STORE.is_managed_path(
            resolved_output, gettempdir=tempfile.gettempdir
        )
        if not in_default_tmp and not is_within_roots(resolved_output):
            raise HTTPException(
                status_code=403, detail="Output path is outside the allowed directories"
            )
    # Reject a symlinked final component before reading. Combined with the
    # O_NOFOLLOW open this closes the symlink-swap TOCTOU on POSIX; on Windows
    # it is the sole mitigation. A swapped intermediate directory is out of
    # scope (it requires write access to the output's parent directory).
    if os.path.islink(output_path):
        raise HTTPException(status_code=403, detail="Output path must not be a symbolic link")
    try:
        return json.loads(_read_text_no_symlink(output_path))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail="Output file not found") from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
