"""External-engine provider adapters for the processing sidecar.

Each adapter wraps one external engine behind a process boundary: the engine
runs as a subprocess (or a separate service) and only its inputs/outputs cross
into this MIT-licensed process. The HTTP boundary lives in
:mod:`geolibre_server.app.providers`; this package holds the engine-specific
logic so it can be unit-tested without FastAPI.

No adapter ships with the seam itself. An adapter subclasses
:class:`ProviderAdapter`, and a deployment registers it by extending
:func:`default_adapters` (or by patching ``geolibre_server.app.providers.ADAPTERS``
in tests, as ``tests/test_providers.py`` does with a fake engine).
"""

from .base import (
    MAX_INPUT_FEATURES,
    ProviderAdapter,
    ProviderCancelled,
    ProviderInfo,
    ProviderRunResult,
    ToolSpec,
)

__all__ = [
    "MAX_INPUT_FEATURES",
    "ProviderAdapter",
    "ProviderCancelled",
    "ProviderInfo",
    "ProviderRunResult",
    "ToolSpec",
    "default_adapters",
]


def default_adapters() -> dict[str, ProviderAdapter]:
    """Return the built-in adapters keyed by provider id (none in the base seam)."""
    return {}
