"""Unified per-tenant artifact storage for sidecar routers.

OBIA, Whitebox, and point cloud endpoints all write temporary payloads or job
artifacts to disk. This module provides a single hardened store that:

- isolates per-tenant artifacts under ``tenants/<tenant_id>/`` whenever a
  multi-tenant request context is active (while preserving single-user paths
  when no tenant header is set),
- refuses world- or group-writable shared folders in ``/tmp`` by falling back
  to a private ``0o700`` directory owned by the current process user,
- prunes stale files or job folders without removing in-flight or protected
  dependencies, and
- enforces tenant ownership on job artifact directory lookups.
"""

from __future__ import annotations

import os
import shutil
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable

from .tenant import get_current_tenant

_TENANTS_SUBDIR = "tenants"


def _is_untrusted_shared_dir(folder: Path) -> bool:
    """Return True when *folder* is a symlink or not privately owned with mode ``0o700``."""
    if folder.is_symlink():
        return True
    if not hasattr(os, "getuid"):
        return False
    info = folder.lstat()
    return info.st_uid != os.getuid() or bool(info.st_mode & 0o077)


class PerTenantArtifactStore:
    """Hardened temporary artifact directory with optional per-tenant partitioning.

    In single-user mode (``get_current_tenant() is None``), artifacts live
    directly under the store's base directory. In multi-tenant mode, each
    tenant receives its own ``0o700`` subdirectory under ``<base>/tenants/<id>``.
    """

    def __init__(
        self,
        namespace: str,
        *,
        ephemeral: bool = False,
        fallback_prefix: str | None = None,
    ) -> None:
        self._namespace = namespace
        self._ephemeral = ephemeral
        self._fallback_prefix = fallback_prefix or f"{namespace}-"
        self._lock = threading.Lock()
        self._ephemeral_base: str | None = None
        self._private_fallback_dir: str | None = None

    @property
    def private_fallback_dir(self) -> str | None:
        return self._private_fallback_dir

    @private_fallback_dir.setter
    def private_fallback_dir(self, value: str | None) -> None:
        with self._lock:
            self._private_fallback_dir = value

    def _base_dir(
        self,
        *,
        gettempdir: Callable[[], str] = tempfile.gettempdir,
    ) -> Path:
        if self._ephemeral:
            with self._lock:
                if self._ephemeral_base is None or not Path(self._ephemeral_base).is_dir():
                    self._ephemeral_base = tempfile.mkdtemp(prefix=self._fallback_prefix)
                return Path(self._ephemeral_base)

        folder = Path(gettempdir()) / self._namespace
        if not folder.is_symlink():
            folder.mkdir(mode=0o700, exist_ok=True)
        if _is_untrusted_shared_dir(folder):
            with self._lock:
                if (
                    self._private_fallback_dir is None
                    or not Path(self._private_fallback_dir).is_dir()
                ):
                    self._private_fallback_dir = tempfile.mkdtemp(prefix=self._fallback_prefix)
                return Path(self._private_fallback_dir)
        return folder

    def tenant_dir(
        self,
        tenant_id: str | None = None,
        *,
        gettempdir: Callable[[], str] = tempfile.gettempdir,
        create: bool = True,
    ) -> Path:
        """Return the artifact directory scoped to *tenant_id* (or active request tenant)."""
        active = tenant_id if tenant_id is not None else get_current_tenant()
        base = self._base_dir(gettempdir=gettempdir)
        if not active:
            return base
        if "/" in active or "\\" in active or active in {".", ".."}:
            raise ValueError(f"Invalid tenant artifact directory for tenant {active!r}")
        tenants_root = base / _TENANTS_SUBDIR
        scoped = tenants_root / active
        resolved_base = base.resolve()
        resolved_scoped = scoped.resolve()
        if not resolved_scoped.is_relative_to(resolved_base):
            raise ValueError(f"Invalid tenant artifact directory for tenant {active!r}")
        if create:
            tenants_root.mkdir(mode=0o700, exist_ok=True)
            scoped.mkdir(mode=0o700, exist_ok=True)
        return scoped

    def is_managed_path(
        self,
        path: Path,
        *,
        tenant_id: str | None = None,
        gettempdir: Callable[[], str] = tempfile.gettempdir,
    ) -> bool:
        """Return True when *path* resides inside the active tenant's managed directory."""
        active = tenant_id if tenant_id is not None else get_current_tenant()
        resolved = path.resolve()
        candidates: list[Path] = []
        if self._ephemeral:
            with self._lock:
                if self._ephemeral_base and Path(self._ephemeral_base).is_dir():
                    candidates.append(Path(self._ephemeral_base))
        else:
            default_base = Path(gettempdir()) / self._namespace
            if default_base.exists() and not _is_untrusted_shared_dir(default_base):
                candidates.append(default_base)
            with self._lock:
                if self._private_fallback_dir and Path(self._private_fallback_dir).is_dir():
                    candidates.append(Path(self._private_fallback_dir))

        for base in candidates:
            target = (base / _TENANTS_SUBDIR / active) if active else base
            try:
                resolved_target = target.resolve()
            except OSError:
                continue
            if resolved == resolved_target or resolved.is_relative_to(resolved_target):
                return True
        return False

    def prune_stale_files(
        self,
        pattern: str,
        *,
        max_age_secs: float,
        tenant_id: str | None = None,
        gettempdir: Callable[[], str] = tempfile.gettempdir,
    ) -> Path:
        """Ensure the tenant artifact directory exists and prune stale files matching *pattern*."""
        folder = self.tenant_dir(tenant_id=tenant_id, gettempdir=gettempdir, create=True)
        cutoff = time.time() - max_age_secs
        for stale in folder.glob(pattern):
            try:
                if stale.is_file() and stale.stat().st_mtime < cutoff:
                    stale.unlink()
            except OSError:
                pass
        return folder


class JobArtifactRegistry:
    """Per-tenant registry of private per-job output directories with retention pruning."""

    def __init__(
        self,
        store: PerTenantArtifactStore,
        *,
        max_job_dirs: int = 8,
        max_age_secs: float = 24 * 3600,
    ) -> None:
        self.store = store
        self.max_job_dirs = max_job_dirs
        self.max_age_secs = max_age_secs
        self.lock = threading.Lock()
        self.job_dirs: dict[str, str] = {}
        self.job_tenants: dict[str, str | None] = {}
        self.reserved: set[str] = set()

    def allocate_job_dir(
        self,
        *,
        protect: str | None = None,
        is_in_flight: Callable[[str], bool],
        extra_busy_for_job: Callable[[str], str | None] | None = None,
        on_pruned: Callable[[str], None] | None = None,
        tenant_id: str | None = None,
    ) -> str:
        """Allocate a fresh private directory for one job and prune old folders for that tenant."""
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        base = self.store.tenant_dir(tenant_id=active_tenant, create=True)
        with self.lock:
            jobs = list(self.job_dirs.items())
            reserved = set(self.reserved)
        busy = {Path(protect)} if protect else set()
        busy |= {Path(folder) for folder in reserved}
        for job_id, folder in jobs:
            if is_in_flight(job_id):
                busy.add(Path(folder))
                if extra_busy_for_job is not None:
                    dep = extra_busy_for_job(job_id)
                    if dep:
                        busy.add(Path(dep))

        def mtime(folder: Path) -> float | None:
            try:
                return folder.stat().st_mtime
            except OSError:
                return None

        candidates = [
            (mtime(p), p)
            for p in base.iterdir()
            if p.is_dir() and p.name != _TENANTS_SUBDIR and p not in busy
        ]
        folders = sorted(
            ((t, p) for t, p in candidates if t is not None),
            key=lambda item: item[0],
            reverse=True,
        )
        cutoff = time.time() - self.max_age_secs
        # Only count busy folders inside this tenant's directory so another
        # tenant's active jobs never reduce this tenant's retained finished dirs.
        resolved_base = base.resolve()
        tenant_busy = 0
        for busy_path in busy:
            try:
                if busy_path.parent.resolve() == resolved_base:
                    tenant_busy += 1
            except OSError:
                continue
        keep = max(1, self.max_job_dirs - 1 - tenant_busy)
        for index, (modified, folder) in enumerate(folders):
            if index >= keep or modified < cutoff:
                shutil.rmtree(folder, ignore_errors=True)
        with self.lock:
            for job_id, folder in list(self.job_dirs.items()):
                if not Path(folder).is_dir():
                    del self.job_dirs[job_id]
                    self.job_tenants.pop(job_id, None)
                    if on_pruned is not None:
                        on_pruned(job_id)
            folder = tempfile.mkdtemp(prefix="job-", dir=base)
            self.reserved.add(folder)
        return folder

    def release_reserved(self, folder: str, *, remove: bool = True) -> None:
        with self.lock:
            self.reserved.discard(folder)
        if remove:
            shutil.rmtree(folder, ignore_errors=True)

    def register_job_dir(
        self,
        job_id: str,
        folder: str,
        *,
        tenant_id: str | None = None,
        on_registered: Callable[[], None] | None = None,
    ) -> None:
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        with self.lock:
            self.reserved.discard(folder)
            self.job_dirs[job_id] = folder
            self.job_tenants[job_id] = active_tenant
            if on_registered is not None:
                on_registered()

    def get_job_dir(self, job_id: str, *, tenant_id: str | None = None) -> str | None:
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        with self.lock:
            folder = self.job_dirs.get(job_id)
            if folder is None:
                return None
            owner = self.job_tenants.get(job_id)
            if active_tenant is not None and owner != active_tenant:
                return None
            if active_tenant is None and owner is not None:
                return None
            return folder

    def has_job(self, job_id: str, *, tenant_id: str | None = None) -> bool:
        return self.get_job_dir(job_id, tenant_id=tenant_id) is not None
