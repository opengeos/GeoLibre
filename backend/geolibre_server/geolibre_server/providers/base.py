"""Shared contract for provider adapters."""

from __future__ import annotations

import subprocess
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from typing import Any, Protocol

# Mirrors ``vector_ops.MAX_FEATURES`` so a provider job cannot carry more than
# the in-process vector tools accept; kept as its own constant so the providers
# package does not import GeoPandas-adjacent modules.
MAX_INPUT_FEATURES = 50_000


class ProviderCancelled(Exception):
    """Raised inside an adapter once the job was cancelled by the client."""


@dataclass(frozen=True)
class ToolSpec:
    """Typed description of one tool, in the frontend's ``AlgorithmParameter`` vocabulary.

    ``parameters`` entries use the same keys as ``@geolibre/core``'s
    ``AlgorithmParameter`` (``id``, ``label``, ``type``, ``default``,
    ``description``, ``options``, ``min``, ``max``, ``step``) so the dialog can
    render them without a mapping layer.
    """

    id: str
    name: str
    description: str
    group: str
    parameters: list[dict[str, Any]]
    inputs: list[dict[str, Any]]
    outputs: list[dict[str, Any]]
    crs_policy: str = "geographic"
    unit_policy: str | None = None
    supports_cancel: bool = True
    permissions: list[str] = field(default_factory=lambda: ["write-project"])
    reference_tests: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class ProviderInfo:
    id: str
    name: str
    version: str
    engine_id: str
    engine_version: str | None
    platform: str
    available: bool
    message: str | None
    tools: list[ToolSpec]

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "version": self.version,
            "engine": {
                "id": self.engine_id,
                "version": self.engine_version,
                "platform": self.platform,
            },
            "available": self.available,
            "message": self.message,
            "tools": [tool.to_dict() for tool in self.tools],
        }


@dataclass
class ProviderRunResult:
    """What an adapter hands back: named GeoJSON outputs plus provenance."""

    outputs: dict[str, dict[str, Any]]
    engine_version: str | None
    diagnostics: list[str] = field(default_factory=list)
    extra: dict[str, Any] = field(default_factory=dict)


OnProcess = Callable[[subprocess.Popen[str]], bool]
"""Adapter → job-manager hook: register the subprocess; returns True when already cancelled."""

OnMessage = Callable[[str], None]
IsCancelled = Callable[[], bool]


class ProviderAdapter(Protocol):
    """Engine-specific adapter. Implementations must be thread-safe."""

    id: str
    name: str
    version: str

    def info(self) -> ProviderInfo: ...

    def tool(self, tool_id: str) -> ToolSpec | None: ...

    def run(
        self,
        tool_id: str,
        parameters: dict[str, Any],
        inputs: dict[str, dict[str, Any]],
        *,
        workdir: str,
        on_process: OnProcess,
        on_message: OnMessage,
        is_cancelled: IsCancelled,
    ) -> ProviderRunResult: ...
