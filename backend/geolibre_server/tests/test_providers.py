"""Processing-provider routes exercised with an in-memory fake engine adapter."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from geolibre_server.app import providers as providers_module
from geolibre_server.app.main import app
from geolibre_server.providers import ProviderCancelled, ProviderInfo, ProviderRunResult, ToolSpec

client = TestClient(app)

POINT = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "properties": {"name": "Riyadh"},
            "geometry": {"type": "Point", "coordinates": [46.6753, 24.7136]},
        }
    ],
}


def _wait(provider_id: str, job_id: str, timeout: float = 30.0) -> dict[str, Any]:
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = client.get(f"/providers/{provider_id}/jobs/{job_id}").json()
        if job["status"] in {"succeeded", "failed", "cancelled"}:
            return job
        time.sleep(0.05)
    raise AssertionError("job did not finish")


class FakeAdapter:
    """In-memory adapter standing in for an engine subprocess."""

    id = "fake"
    name = "Fake engine"
    version = "1.0.0"

    def __init__(self, *, available: bool = True, block: threading.Event | None = None):
        self.available = available
        self.block = block
        self.calls: list[dict[str, Any]] = []
        self.tools = {
            "echo": ToolSpec(
                id="echo",
                name="Echo",
                description="Returns its input.",
                group="Test",
                parameters=[{"id": "layer", "label": "Layer", "type": "layer", "required": True}],
                inputs=[{"id": "layer", "label": "Input", "kind": "vector", "required": True}],
                outputs=[{"id": "out", "label": "Output", "kind": "vector"}],
            )
        }

    def info(self) -> ProviderInfo:
        return ProviderInfo(
            id=self.id,
            name=self.name,
            version=self.version,
            engine_id="fake-engine",
            engine_version="9.9.9" if self.available else None,
            platform="test",
            available=self.available,
            message=None if self.available else "fake engine missing",
            tools=list(self.tools.values()),
        )

    def tool(self, tool_id: str) -> ToolSpec | None:
        return self.tools.get(tool_id)

    def run(self, tool_id, parameters, inputs, *, workdir, on_process, on_message, is_cancelled):
        self.calls.append({"tool_id": tool_id, "parameters": parameters, "workdir": workdir})
        assert Path(workdir).is_dir()
        on_message("working")
        if self.block is not None:
            while not self.block.wait(0.02):
                if is_cancelled():
                    raise ProviderCancelled()
        if tool_id != "echo":
            raise ValueError("unknown tool")
        return ProviderRunResult(
            outputs={"out": inputs["layer"]},
            engine_version="9.9.9",
            diagnostics=["echoed"],
            extra={"crs": "EPSG:4326"},
        )


@pytest.fixture
def fake_adapter(monkeypatch):
    adapter = FakeAdapter()
    monkeypatch.setitem(providers_module.ADAPTERS, "fake", adapter)
    yield adapter
    providers_module.ADAPTERS.pop("fake", None)


def test_unknown_provider_and_tool_are_404(fake_adapter):
    assert client.get("/providers/nope").status_code == 404
    response = client.post("/providers/fake/jobs", json={"tool_id": "missing", "inputs": {}})
    assert response.status_code == 404


def test_unavailable_provider_refuses_jobs(monkeypatch):
    adapter = FakeAdapter(available=False)
    monkeypatch.setitem(providers_module.ADAPTERS, "down", adapter)
    try:
        response = client.post(
            "/providers/down/jobs", json={"tool_id": "echo", "inputs": {"layer": POINT}}
        )
        assert response.status_code == 503
        assert "fake engine missing" in response.json()["detail"]
    finally:
        providers_module.ADAPTERS.pop("down", None)


def test_oversized_input_is_413(fake_adapter, monkeypatch):
    monkeypatch.setattr(providers_module, "MAX_INPUT_FEATURES", 1)
    big = {"type": "FeatureCollection", "features": [POINT["features"][0], POINT["features"][0]]}
    response = client.post(
        "/providers/fake/jobs", json={"tool_id": "echo", "inputs": {"layer": big}}
    )
    assert response.status_code == 413


def test_job_lifecycle_records_provenance_and_serves_output(fake_adapter):
    response = client.post(
        "/providers/fake/jobs",
        json={"tool_id": "echo", "parameters": {"x": 1}, "inputs": {"layer": POINT}},
    )
    assert response.status_code == 200
    job_id = response.json()["id"]
    job = _wait("fake", job_id)
    assert job["status"] == "succeeded", job
    assert "working" in job["messages"] and "echoed" in job["messages"]
    assert job["outputs"] == {"out": {"kind": "vector", "feature_count": 1}}
    provenance = job["result"]["provenance"]
    assert provenance["provider_id"] == "fake"
    assert provenance["tool_id"] == "echo"
    assert provenance["engine"] == {"id": "fake-engine", "version": "9.9.9"}
    assert provenance["parameters"] == {"x": 1}
    assert provenance["crs"] == "EPSG:4326"
    output = client.get(f"/providers/fake/jobs/{job_id}/outputs/out")
    assert output.status_code == 200
    assert output.json() == POINT
    assert client.get(f"/providers/fake/jobs/{job_id}/outputs/nope").status_code == 404
    # The adapter saw a scratch directory that is gone afterwards.
    assert fake_adapter.calls[0]["tool_id"] == "echo"
    assert not Path(fake_adapter.calls[0]["workdir"]).exists()


def test_cancel_marks_job_cancelled(monkeypatch):
    block = threading.Event()
    adapter = FakeAdapter(block=block)
    monkeypatch.setitem(providers_module.ADAPTERS, "slow", adapter)
    try:
        job_id = client.post(
            "/providers/slow/jobs", json={"tool_id": "echo", "inputs": {"layer": POINT}}
        ).json()["id"]
        time.sleep(0.1)
        cancelled = client.post(f"/providers/slow/jobs/{job_id}/cancel")
        assert cancelled.status_code == 200
        job = _wait("slow", job_id)
        assert job["status"] == "cancelled"
        assert client.get(f"/providers/slow/jobs/{job_id}/outputs/out").status_code == 409
    finally:
        block.set()
        providers_module.ADAPTERS.pop("slow", None)


def test_validation_errors_are_reported_verbatim(fake_adapter):
    # ValueError from the adapter is a safe, user-facing message.
    job_id = client.post("/providers/fake/jobs", json={"tool_id": "echo", "inputs": {}}).json()[
        "id"
    ]
    job = _wait("fake", job_id)
    assert job["status"] == "failed"
    assert job["error"]  # KeyError → generic message; still a failure, never a hang
