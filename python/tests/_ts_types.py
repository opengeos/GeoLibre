"""Shared helper for reading ``packages/core/src/types`` TypeScript sources in parity tests."""

from __future__ import annotations

from pathlib import Path


def read_core_types_source(repo: Path) -> str:
    """Return ``packages/core/src/types.ts`` concatenated with all ``types/*.ts`` modules."""
    types_ts = repo / "packages" / "core" / "src" / "types.ts"
    types_dir = repo / "packages" / "core" / "src" / "types"
    parts = [types_ts.read_text(encoding="utf-8")]
    if types_dir.is_dir():
        parts.extend(path.read_text(encoding="utf-8") for path in sorted(types_dir.glob("*.ts")))
    return "\n".join(parts)
