"""Centralized filesystem sandbox validation for sidecar processing routes.

Every sidecar router that reads or writes local filesystem paths (conversion,
raster, vector write-back, point cloud, OBIA, and Whitebox) shares the same
root allowlist (``GEOLIBRE_CONVERSION_ROOTS``) and per-tenant workspace
confinement (``GEOLIBRE_TENANT_WORKSPACES_ROOT``) through this module.
"""

from __future__ import annotations

import os
from collections.abc import Iterable, Sequence
from pathlib import Path

from fastapi import HTTPException

from .tenant import is_tenant_workspaces_configured, tenant_workspace_root


def parse_allowed_roots(raw: str | None = None) -> list[str]:
    """Parse ``GEOLIBRE_CONVERSION_ROOTS`` into resolved root directory strings."""
    value = os.environ.get("GEOLIBRE_CONVERSION_ROOTS", "") if raw is None else raw
    return [
        str(Path(root).expanduser().resolve()) for root in value.split(os.pathsep) if root.strip()
    ]


# Optional allowlist of directories that sidecar inputs/outputs must live
# under, set via GEOLIBRE_CONVERSION_ROOTS (os.pathsep-separated). Unset means
# no restriction, which only a sidecar started by hand (development, tests)
# gets: the desktop launcher always sets it to the user's home, the app runtime
# directory, the OS temporary directory, the removable-media mounts that exist
# on macOS and Linux and every non-system drive letter on Windows (see
# sidecar.rs), and the bundled Docker image sets it so the sidecar, which is
# reachable same-origin through the nginx proxy, cannot read or overwrite
# arbitrary container paths.
ALLOWED_ROOTS: list[str] = parse_allowed_roots()

# When set (the desktop launcher sets it; a shared web deployment does not),
# the 403 for a path outside the roots names the roots and the override, so
# the person at the machine can act on it instead of reading a bare refusal.
ROOTS_IN_ERRORS_ENV = "GEOLIBRE_CONVERSION_ROOTS_IN_ERRORS"
OUTSIDE_ROOTS_DETAIL = "Path is outside the allowed conversion directories"


def outside_roots_detail(base: str = OUTSIDE_ROOTS_DETAIL) -> str:
    """The 403 detail for a path outside the roots.

    The first sentence is stable for callers that match on it. When
    ``GEOLIBRE_CONVERSION_ROOTS_IN_ERRORS`` is set the roots and the variable
    that widens them follow, which only a desktop launch asks for.
    """
    if os.environ.get(ROOTS_IN_ERRORS_ENV, "").strip().lower() not in {"1", "true"}:
        return base
    roots = ", ".join(str(root) for root in allowed_roots()) or "(none)"
    return (
        f"{base}. The processing sidecar may only read and write under: {roots}. "
        "Move the file there, or launch GeoLibre with GEOLIBRE_CONVERSION_ROOTS "
        "listing the folders it may use."
    )


def allowed_roots() -> Sequence[str | Path]:
    """Return the active allowlisted sandbox roots."""
    return ALLOWED_ROOTS


def is_sandbox_confined() -> bool:
    """Return True when root allowlist or per-tenant workspace confinement is active."""
    return bool(allowed_roots()) or is_tenant_workspaces_configured()


def resolve_path(
    path: str | Path,
    *,
    invalid_status: int = 400,
    invalid_detail: str = "Invalid file path",
) -> Path:
    """Expand ``~`` and resolve a path, mapping OS/value errors to HTTPException."""
    try:
        return Path(path).expanduser().resolve()
    except (OSError, RuntimeError, ValueError) as exc:
        raise HTTPException(status_code=invalid_status, detail=invalid_detail) from exc


def is_within_roots(path: Path) -> bool:
    """Return whether a resolved path lives under an allowlisted root.

    Uses ``Path.is_relative_to`` so filesystem roots (``/``, a Windows drive)
    work; naive ``startswith(root + sep)`` would produce ``//`` and reject
    valid descendants. When a per-tenant workspace root is configured via
    ``GEOLIBRE_TENANT_WORKSPACES_ROOT``, the path must also reside inside the
    calling tenant's subdirectory.
    """
    try:
        resolved = path.resolve()
    except (OSError, ValueError, RuntimeError):
        return False
    tenant_root = tenant_workspace_root()
    if is_tenant_workspaces_configured():
        # Fail closed: when per-tenant workspace confinement is configured,
        # tenant-less requests must not fall back to shared conversion roots.
        if tenant_root is None:
            return False
        if not (resolved == tenant_root or resolved.is_relative_to(tenant_root)):
            return False
    roots = allowed_roots()
    if not roots:
        return True
    for root in roots:
        try:
            root_path = Path(root)
        except (TypeError, ValueError):
            continue
        if resolved == root_path or resolved.is_relative_to(root_path):
            return True
    return False


def validate_input_path(
    input_path: str,
    *,
    allow_gdb_directory: bool = True,
    outside_detail: str = OUTSIDE_ROOTS_DETAIL,
) -> str:
    """Validate an input path and return it resolved.

    Accepts a regular file or (when ``allow_gdb_directory`` is True) an Esri
    File Geodatabase, which is a directory with a ``.gdb`` suffix rather than a
    single file. Other directories are rejected.
    """
    if not input_path.strip():
        raise HTTPException(status_code=400, detail="input_path is required")
    source = Path(input_path).expanduser()
    # Confine reads to allowlisted roots BEFORE the existence test so
    # out-of-root paths always get the same 403 (a 400/403 split would leak
    # whether a path outside the sandbox exists).
    if not is_within_roots(source):
        raise HTTPException(status_code=403, detail=outside_roots_detail(outside_detail))
    resolved = resolve_path(source, invalid_detail="Invalid input path")
    is_gdb_directory = (
        allow_gdb_directory and resolved.is_dir() and resolved.suffix.lower() == ".gdb"
    )
    if not resolved.is_file() and not is_gdb_directory:
        raise HTTPException(status_code=400, detail=f"Input file not found: {input_path}")
    return str(resolved)


def validate_paths(input_path: str, output_path: str) -> tuple[str, str]:
    """Validate input and output paths and return them canonically resolved."""
    resolved_input = validate_input_path(input_path)
    if not output_path.strip():
        raise HTTPException(status_code=400, detail="output_path is required")
    target = Path(output_path).expanduser()
    # Confine output (and failure-cleanup unlinks) BEFORE checking parent
    # existence so callers cannot probe directories outside the sandbox.
    if not is_within_roots(target):
        raise HTTPException(status_code=403, detail=outside_roots_detail())
    resolved_output = resolve_path(target, invalid_detail="Invalid output path")
    if not resolved_output.parent.is_dir():
        raise HTTPException(
            status_code=400,
            detail=f"Output folder does not exist: {target.parent}",
        )
    # Reading from and writing to the same file would truncate the input.
    if Path(resolved_input) == resolved_output:
        raise HTTPException(
            status_code=400,
            detail="input_path and output_path must be different files",
        )
    # Return canonical paths so the subprocess and failure-cleanup unlink
    # operate on the same resolved paths the allowlist check approved.
    return resolved_input, str(resolved_output)


def validate_extra_input(
    path: str,
    label: str,
    allowed_extensions: Iterable[str] | None = None,
) -> str:
    """Validate a secondary input file path (e.g. a raster clip mask or mosaic operand)."""
    if not path.strip():
        raise HTTPException(status_code=400, detail=f"{label} is required")
    resolved = resolve_path(path, invalid_detail=f"Invalid {label} path")
    # Confine to allowed roots BEFORE probing existence so callers cannot use
    # 400 vs 403 as a filesystem existence oracle, and check extensions on the
    # resolved path so symlinks cannot bypass the format filter.
    if not is_within_roots(resolved):
        raise HTTPException(status_code=403, detail=outside_roots_detail())
    if not resolved.is_file():
        raise HTTPException(status_code=400, detail=f"{label} not found: {path}")
    allowed_set = set(allowed_extensions) if allowed_extensions else None
    if allowed_set and resolved.suffix.lower() not in allowed_set:
        raise HTTPException(
            status_code=400,
            detail=(f"{label} must be one of {sorted(allowed_set)}, got '{resolved.suffix}'"),
        )
    return str(resolved)


def validate_write_path(
    path: str,
    *,
    allowed_extensions: Iterable[str],
) -> Path:
    """Validate and normalize an existing file path for in-place write-back."""
    if not path or not path.strip():
        raise HTTPException(status_code=400, detail="path is required")
    resolved = resolve_path(path, invalid_detail="Invalid file path")
    # Confine writes (and temp files beside the target) BEFORE checking
    # existence so callers cannot probe files outside the sandbox, and check
    # extensions on the resolved path so symlinks cannot bypass format checks.
    if not is_within_roots(resolved):
        raise HTTPException(
            status_code=403,
            detail=outside_roots_detail("Path is outside the allowed directories"),
        )
    allowed_set = set(allowed_extensions)
    if resolved.suffix.lower() not in allowed_set:
        raise HTTPException(
            status_code=400,
            detail=f"Write-back is not supported for '{resolved.suffix}' files yet.",
        )
    if not resolved.is_file():
        raise HTTPException(status_code=400, detail=f"Source file not found: {path}")
    if not os.access(resolved, os.W_OK):
        raise HTTPException(status_code=403, detail=f"Source file is not writable: {path}")
    return resolved


def pinned_working_directory(absolute_paths: list[str]) -> str:
    """Choose the sandbox root to pin a subprocess working directory to.

    Prefers the active tenant workspace when tenant confinement is configured;
    otherwise selects the allowlisted root that already contains one of the
    run's validated absolute path arguments, falling back to the first root.
    """
    if is_tenant_workspaces_configured():
        tenant_root = tenant_workspace_root()
        if tenant_root is None:
            raise HTTPException(
                status_code=403,
                detail="Path is outside the allowed processing directories",
            )
        tenant_root.mkdir(parents=True, exist_ok=True)
        return str(tenant_root)
    roots = allowed_roots()
    if not roots:
        raise ValueError("Sandbox is not confined; no working directory root is configured")
    for path in absolute_paths:
        try:
            resolved = Path(path).expanduser().resolve()
        except (OSError, RuntimeError, ValueError):
            continue
        for root in roots:
            root_path = Path(root)
            if resolved == root_path or resolved.is_relative_to(root_path):
                return str(root)
    return str(roots[0])
