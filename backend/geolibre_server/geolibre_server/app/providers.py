"""Processing-provider routes: sidecar adapters for external engines.

``GET /providers`` lists every adapter with its availability, engine version and
typed tool catalogue. Jobs follow the Whitebox lifecycle: ``POST
/providers/{id}/jobs`` starts a background run and returns the job state,
``GET /providers/{id}/jobs/{job}`` polls it, ``POST .../cancel`` kills the
engine subprocess, and ``GET .../outputs/{output}`` returns a finished job's
GeoJSON output. Payloads are kept in memory, bounded, and never written outside
the job's scratch directory, which is removed when the job ends.
"""

from __future__ import annotations

import logging
import shutil
import tempfile
import threading
from collections import OrderedDict
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from geolibre_server.providers import (
    MAX_INPUT_FEATURES,
    ProviderAdapter,
    ProviderCancelled,
    default_adapters,
)

from .job_manager import JobManager

router = APIRouter(prefix="/providers", tags=["providers"])
logger = logging.getLogger(__name__)

MAX_RETAINED_JOBS = 50
MAX_IN_FLIGHT_JOBS = 4
MAX_RETAINED_PAYLOADS = 20

_JOB_MANAGER = JobManager(
    busy_detail="Too many provider jobs in progress; try again shortly.",
    max_retained=MAX_RETAINED_JOBS,
    max_in_flight=MAX_IN_FLIGHT_JOBS,
)

# Finished outputs by job id, bounded so a long session cannot grow unbounded.
_PAYLOADS: OrderedDict[str, dict[str, dict[str, Any]]] = OrderedDict()
_PAYLOAD_LOCK = threading.Lock()

ADAPTERS: dict[str, ProviderAdapter] = default_adapters()


class ProviderJobRequest(BaseModel):
    tool_id: str
    parameters: dict[str, Any] = {}
    # Named GeoJSON inputs keyed by the tool's input port id.
    inputs: dict[str, dict[str, Any]] = {}


def _adapter(provider_id: str) -> ProviderAdapter:
    adapter = ADAPTERS.get(provider_id)
    if adapter is None:
        raise HTTPException(status_code=404, detail="Unknown provider")
    return adapter


def _store_payload(job_id: str, outputs: dict[str, dict[str, Any]]) -> None:
    with _PAYLOAD_LOCK:
        _PAYLOADS[job_id] = outputs
        while len(_PAYLOADS) > MAX_RETAINED_PAYLOADS:
            _PAYLOADS.popitem(last=False)


def _run_job(job_id: str, adapter: ProviderAdapter, request: ProviderJobRequest) -> None:
    workdir = tempfile.mkdtemp(prefix="geolibre-provider-")
    try:
        _JOB_MANAGER.update(job_id, status="running")
        result = adapter.run(
            request.tool_id,
            request.parameters,
            request.inputs,
            workdir=workdir,
            on_process=lambda process: _JOB_MANAGER.register_process(job_id, process),
            on_message=lambda message: _JOB_MANAGER.append_message(job_id, message),
            is_cancelled=lambda: _JOB_MANAGER.is_cancelled(job_id),
        )
        if _JOB_MANAGER.is_cancelled(job_id):
            raise ProviderCancelled()
        _store_payload(job_id, result.outputs)
        summary = {
            output_id: {
                "kind": "vector",
                "feature_count": len((payload.get("features") or [])),
            }
            for output_id, payload in result.outputs.items()
        }
        for line in result.diagnostics:
            _JOB_MANAGER.append_message(job_id, line)
        _JOB_MANAGER.update(
            job_id,
            status="succeeded",
            outputs=summary,
            result={
                "provenance": {
                    "provider_id": adapter.id,
                    "tool_id": request.tool_id,
                    "engine": {"id": adapter.info().engine_id, "version": result.engine_version},
                    "parameters": request.parameters,
                    **result.extra,
                }
            },
        )
    except ProviderCancelled:
        _JOB_MANAGER.update(job_id, status="cancelled", error="Cancelled.")
    except ValueError as exc:
        # Parameter/input validation: safe to show.
        _JOB_MANAGER.update(job_id, status="failed", error=str(exc))
    except Exception:  # noqa: BLE001 - never leak subprocess internals to clients
        if _JOB_MANAGER.is_cancelled(job_id):
            _JOB_MANAGER.update(job_id, status="cancelled", error="Cancelled.")
        else:
            logger.warning("Provider job %s failed", job_id, exc_info=True)
            _JOB_MANAGER.update(
                job_id,
                status="failed",
                error="Provider tool failed. See the sidecar logs for details.",
            )
    finally:
        _JOB_MANAGER.clear_process(job_id)
        shutil.rmtree(workdir, ignore_errors=True)


@router.get("")
def list_providers():
    """List adapters, availability, engine versions and tool catalogues."""
    return {"providers": [adapter.info().to_dict() for adapter in ADAPTERS.values()]}


@router.get("/{provider_id}")
def provider_info(provider_id: str):
    return _adapter(provider_id).info().to_dict()


@router.post("/{provider_id}/jobs")
def submit_job(provider_id: str, request: ProviderJobRequest):
    adapter = _adapter(provider_id)
    tool = adapter.tool(request.tool_id.strip())
    if tool is None:
        raise HTTPException(status_code=404, detail="Unknown tool")
    info = adapter.info()
    if not info.available:
        raise HTTPException(status_code=503, detail=info.message or "Provider unavailable")
    for name, payload in request.inputs.items():
        features = payload.get("features") if isinstance(payload, dict) else None
        if isinstance(features, list) and len(features) > MAX_INPUT_FEATURES:
            raise HTTPException(
                status_code=413,
                detail=f"Input {name} exceeds the {MAX_INPUT_FEATURES}-feature limit",
            )
    return _JOB_MANAGER.start_thread_job(request.tool_id, _run_job, (adapter, request))


@router.get("/{provider_id}/jobs/{job_id}")
def job_state(provider_id: str, job_id: str):
    _adapter(provider_id)
    job = _JOB_MANAGER.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return job


@router.get("/{provider_id}/jobs/{job_id}/stream")
async def job_stream(provider_id: str, job_id: str, request: Request):
    _adapter(provider_id)
    return _JOB_MANAGER.make_sse_response(job_id, request=request)


@router.post("/{provider_id}/jobs/{job_id}/cancel")
def cancel_job(provider_id: str, job_id: str):
    _adapter(provider_id)
    if _JOB_MANAGER.get(job_id) is None:
        raise HTTPException(status_code=404, detail="Job not found")
    _JOB_MANAGER.cancel(job_id)
    return _JOB_MANAGER.get(job_id)


@router.get("/{provider_id}/jobs/{job_id}/outputs/{output_id}")
def job_output(provider_id: str, job_id: str, output_id: str):
    _adapter(provider_id)
    job = _JOB_MANAGER.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.status != "succeeded":
        raise HTTPException(status_code=409, detail="Job has no outputs yet")
    with _PAYLOAD_LOCK:
        outputs = _PAYLOADS.get(job_id)
    if not outputs or output_id not in outputs:
        raise HTTPException(status_code=404, detail="Output not found")
    return outputs[output_id]
