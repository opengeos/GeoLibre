"""Shared pytest configuration for the geolibre_server test suite."""

from __future__ import annotations

import pytest


@pytest.fixture
def anyio_backend() -> str:
    """Run ``@pytest.mark.anyio`` tests against asyncio (trio is not a dependency)."""
    return "asyncio"
