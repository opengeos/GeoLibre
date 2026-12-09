"""Shared in-memory background job registry, concurrency cap, and cancellation."""

from __future__ import annotations

import asyncio
import json
import subprocess
import threading
import uuid
import weakref
from collections.abc import AsyncIterator, Callable
from typing import Any

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

from geolibre_server.app.runtime import JobState, _utc_now
from geolibre_server.app.tenant import get_current_tenant

_TERMINAL_STATUSES = frozenset({"succeeded", "failed", "cancelled"})
_DEFAULT_SSE_HEARTBEAT_SECS = 15.0
_DEFAULT_MAX_SUBSCRIBERS_PER_JOB = 16
_DEFAULT_SUBSCRIBER_QUEUE_SIZE = 256


def _format_sse_frame(event: str, payload_json: str) -> str:
    return f"event: {event}\ndata: {payload_json}\n\n"


def _format_sse_job(event: str, job: JobState) -> str:
    return _format_sse_frame(event, job.model_dump_json())


def _format_sse_compact(
    event: str,
    job: JobState,
    *,
    message: str | None = None,
) -> str:
    payload: dict[str, Any] = {
        "id": job.id,
        "status": job.status,
        "tool_id": job.tool_id,
        "updated_at": job.updated_at,
    }
    if message is not None:
        payload["message"] = message
    return _format_sse_frame(event, json.dumps(payload, separators=(",", ":")))


def _deliver_to_queue(
    queue: asyncio.Queue[tuple[str, bool]],
    item: tuple[str, bool],
) -> None:
    if queue.full():
        try:
            queue.get_nowait()
        except asyncio.QueueEmpty:
            pass
    try:
        queue.put_nowait(item)
    except asyncio.QueueFull:
        pass


class JobManager:
    """Thread-safe job state store with in-flight limits, eviction, and cancellation.

    Modules that preserve legacy module-level globals (such as ``_JOBS``,
    ``MAX_RETAINED_JOBS``, or ``MAX_IN_FLIGHT_JOBS`` for existing tests that
    monkeypatch them) can supply dynamic accessors so every update and eviction
    honors those overrides.
    """

    def __init__(
        self,
        *,
        busy_detail: str = "Too many jobs in progress; try again shortly.",
        max_retained: int = 100,
        max_in_flight: int = 8,
        max_messages: int = 500,
        max_subscribers_per_job: int = _DEFAULT_MAX_SUBSCRIBERS_PER_JOB,
        subscriber_queue_size: int = _DEFAULT_SUBSCRIBER_QUEUE_SIZE,
        get_jobs: Callable[[], dict[str, JobState]] | None = None,
        get_max_retained: Callable[[], int] | None = None,
        get_max_in_flight: Callable[[], int] | None = None,
    ) -> None:
        self.jobs: dict[str, JobState] = {}
        self.job_owners: dict[str, str | None] = {}
        self.lock = threading.Lock()
        self.processes: dict[str, subprocess.Popen[str]] = {}
        self.cancelled: set[str] = set()
        self._subscribers: dict[
            str, list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[tuple[str, bool]]]]
        ] = {}
        self.busy_detail = busy_detail
        self._max_retained = max_retained
        self._max_in_flight = max_in_flight
        self.max_messages = max_messages
        self.max_subscribers_per_job = max_subscribers_per_job
        self.subscriber_queue_size = subscriber_queue_size
        self._get_jobs = get_jobs
        self._get_max_retained = get_max_retained
        self._get_max_in_flight = get_max_in_flight

    def _store(self) -> dict[str, JobState]:
        return self._get_jobs() if self._get_jobs is not None else self.jobs

    def _retained_limit(self) -> int:
        if self._get_max_retained is not None:
            return self._get_max_retained()
        return self._max_retained

    def _in_flight_limit(self) -> int:
        if self._get_max_in_flight is not None:
            return self._get_max_in_flight()
        return self._max_in_flight

    def _visible_to_tenant_locked(self, job_id: str, tenant_id: str | None) -> bool:
        if job_id not in self.job_owners:
            return True
        return self.job_owners[job_id] == tenant_id

    def get(self, job_id: str, *, tenant_id: str | None = None) -> JobState | None:
        """Return a job's current state, or ``None`` if unknown or owned by another tenant."""
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        with self.lock:
            if not self._visible_to_tenant_locked(job_id, active_tenant):
                return None
            return self._store().get(job_id)

    def list_for_tenant(self, *, tenant_id: str | None = None) -> list[JobState]:
        """Return jobs visible to the calling tenant."""
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        with self.lock:
            return [
                job
                for job_id, job in self._store().items()
                if self._visible_to_tenant_locked(job_id, active_tenant)
            ]

    def is_in_flight(self, job_id: str) -> bool:
        """Return True if *job_id* is pending or running for any tenant."""
        with self.lock:
            job = self._store().get(job_id)
            return job is not None and job.status in {"pending", "running"}

    def snapshot_messages(self, job_id: str) -> list[str]:
        """Return a shallow copy of a job's current messages, or an empty list."""
        with self.lock:
            job = self._store().get(job_id)
            return list(job.messages) if job is not None else []

    def _dispatch_subscribers(
        self,
        subscribers: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[tuple[str, bool]]]],
        frame: str,
        *,
        is_terminal: bool,
    ) -> None:
        item = (frame, is_terminal)
        for loop, queue in subscribers:
            if loop.is_closed():
                continue
            try:
                loop.call_soon_threadsafe(_deliver_to_queue, queue, item)
            except RuntimeError:
                pass

    def subscriber_count(self, job_id: str) -> int:
        """Return the number of active SSE subscribers attached to *job_id*."""
        with self.lock:
            return len(self._subscribers.get(job_id, ()))

    def subscribe(
        self,
        job_id: str,
        *,
        tenant_id: str | None = None,
    ) -> tuple[JobState, asyncio.Queue[tuple[str, bool]] | None, Callable[[], None]] | None:
        """Register an asyncio subscriber queue for *job_id* under tenant isolation.

        Returns ``None`` when the job does not exist or belongs to another tenant.
        When the job is already in a terminal state, returns ``(job, None, noop)``
        so callers can emit the terminal event immediately without registering a
        subscriber.
        """
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        loop = asyncio.get_running_loop()
        with self.lock:
            if not self._visible_to_tenant_locked(job_id, active_tenant):
                return None
            job = self._store().get(job_id)
            if job is None:
                return None
            if job.status in _TERMINAL_STATUSES:
                return job, None, lambda: None
            subs = self._subscribers.setdefault(job_id, [])
            if len(subs) >= self.max_subscribers_per_job:
                raise HTTPException(
                    status_code=429,
                    detail="Too many active progress stream subscribers for this job.",
                )
            queue: asyncio.Queue[tuple[str, bool]] = asyncio.Queue(
                maxsize=self.subscriber_queue_size
            )
            entry = (loop, queue)
            subs.append(entry)

        def _unsubscribe() -> None:
            with self.lock:
                current = self._subscribers.get(job_id)
                if not current:
                    return
                try:
                    current.remove(entry)
                except ValueError:
                    pass
                if not current:
                    self._subscribers.pop(job_id, None)

        return job, queue, _unsubscribe

    async def stream_events(
        self,
        job_id: str,
        *,
        tenant_id: str | None = None,
        request: Request | None = None,
        heartbeat_interval: float = _DEFAULT_SSE_HEARTBEAT_SECS,
        subscription: tuple[JobState, asyncio.Queue[tuple[str, bool]] | None, Callable[[], None]]
        | None = None,
    ) -> AsyncIterator[str]:
        """Yield ``text/event-stream`` chunks for *job_id* until terminal or disconnect."""
        if subscription is None:
            subscription = self.subscribe(job_id, tenant_id=tenant_id)
        if subscription is None:
            return
        initial_job, queue, unsubscribe = subscription
        try:
            if initial_job.status in _TERMINAL_STATUSES or queue is None:
                yield _format_sse_job("complete", initial_job)
                return
            yield _format_sse_job("snapshot", initial_job)
            while True:
                if request is not None and await request.is_disconnected():
                    return
                try:
                    frame, is_terminal = await asyncio.wait_for(
                        queue.get(), timeout=heartbeat_interval
                    )
                except asyncio.TimeoutError:
                    if request is not None and await request.is_disconnected():
                        return
                    yield ": heartbeat\n\n"
                    continue
                yield frame
                if is_terminal:
                    return
        finally:
            unsubscribe()

    def make_sse_response(
        self,
        job_id: str,
        *,
        request: Request | None = None,
        tenant_id: str | None = None,
        heartbeat_interval: float = _DEFAULT_SSE_HEARTBEAT_SECS,
    ) -> StreamingResponse:
        """Build a FastAPI ``text/event-stream`` response enforcing tenant ownership and cap."""
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        # Subscribe atomically under self.lock BEFORE constructing StreamingResponse so
        # 404 (missing/foreign tenant) and 429 (subscriber cap) are returned cleanly
        # before 200 response headers are sent, with no TOCTOU race window.
        subscription = self.subscribe(job_id, tenant_id=active_tenant)
        if subscription is None:
            raise HTTPException(status_code=404, detail="Job not found")
        _initial_job, _queue, unsubscribe = subscription
        stream = self.stream_events(
            job_id,
            tenant_id=active_tenant,
            request=request,
            heartbeat_interval=heartbeat_interval,
            subscription=subscription,
        )
        # If the caller drops the StreamingResponse without ever iterating
        # the async generator, its finally block will never run; attach an
        # idempotent finalizer so GC releases the subscriber slot.
        weakref.finalize(stream, unsubscribe)
        return StreamingResponse(
            stream,
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    def update(self, job_id: str, **patch: Any) -> None:
        """Merge *patch* into an existing job entry and refresh ``updated_at``."""
        with self.lock:
            store = self._store()
            job = store[job_id]
            updated = job.model_copy(update={**patch, "updated_at": _utc_now()})
            store[job_id] = updated
            subscribers = list(self._subscribers.get(job_id, ()))
        if subscribers:
            is_terminal = updated.status in _TERMINAL_STATUSES
            frame = (
                _format_sse_job("complete", updated)
                if is_terminal
                else _format_sse_compact("status", updated)
            )
            self._dispatch_subscribers(subscribers, frame, is_terminal=is_terminal)

    def append_message(self, job_id: str, message: str, *, broadcast: bool = True) -> None:
        """Append a progress line to a job's bounded message log."""
        with self.lock:
            store = self._store()
            job = store[job_id]
            messages = [*job.messages, message]
            if len(messages) > self.max_messages:
                messages = messages[-self.max_messages :]
            updated = job.model_copy(update={"messages": messages, "updated_at": _utc_now()})
            store[job_id] = updated
            subscribers = list(self._subscribers.get(job_id, ())) if broadcast else []
        if subscribers:
            frame = _format_sse_compact("progress", updated, message=message)
            self._dispatch_subscribers(subscribers, frame, is_terminal=False)

    def is_cancelled(self, job_id: str) -> bool:
        """Return True if *job_id* has been marked for cancellation."""
        with self.lock:
            return job_id in self.cancelled

    def register_process(self, job_id: str, process: subprocess.Popen[str]) -> bool:
        """Track a running subprocess and return True if already cancelled."""
        with self.lock:
            self.processes[job_id] = process
            return job_id in self.cancelled

    def clear_process(self, job_id: str) -> None:
        """Remove subprocess and cancellation tracking for a completed job."""
        with self.lock:
            self.processes.pop(job_id, None)
            self.cancelled.discard(job_id)

    def cancel(self, job_id: str, *, tenant_id: str | None = None) -> None:
        """Mark a pending or running job as cancelled and kill its subprocess."""
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        with self.lock:
            if not self._visible_to_tenant_locked(job_id, active_tenant):
                return
            job = self._store().get(job_id)
            if job is None or job.status not in {"pending", "running"}:
                return
            self.cancelled.add(job_id)
            process = self.processes.get(job_id)
        if process is not None and process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass

    def count_in_flight_locked(self) -> int:
        """Return how many jobs are pending or running. Caller must hold ``self.lock``."""
        return sum(1 for job in self._store().values() if job.status in {"pending", "running"})

    def evict_finished_locked(self) -> None:
        """Evict the oldest finished jobs once the retention cap is exceeded.

        Caller must hold ``self.lock``. Running and pending jobs are never evicted.
        """
        store = self._store()
        excess = len(store) - self._retained_limit()
        if excess <= 0:
            return
        finished = sorted(
            (job.created_at, job_id)
            for job_id, job in store.items()
            if job.status in {"succeeded", "failed", "cancelled"}
        )
        for _created_at, job_id in finished[:excess]:
            store.pop(job_id, None)
            self.job_owners.pop(job_id, None)
            self._subscribers.pop(job_id, None)

    def start_thread_job(
        self,
        tool_id: str,
        target: Callable[..., Any],
        args: tuple[Any, ...] = (),
        *,
        tenant_id: str | None = None,
    ) -> JobState:
        """Reserve an in-flight slot, launch *target(job_id, *args)*, and return state."""
        active_tenant = tenant_id if tenant_id is not None else get_current_tenant()
        job_id = str(uuid.uuid4())
        now = _utc_now()
        job = JobState(
            id=job_id,
            status="pending",
            tool_id=tool_id,
            created_at=now,
            updated_at=now,
        )
        with self.lock:
            if self.count_in_flight_locked() >= self._in_flight_limit():
                raise HTTPException(status_code=429, detail=self.busy_detail)
            store = self._store()
            store[job_id] = job
            self.job_owners[job_id] = active_tenant
            self.evict_finished_locked()
        from .tenant import reset_current_tenant, set_current_tenant

        def _run_with_tenant() -> None:
            token = set_current_tenant(active_tenant)
            try:
                target(job_id, *args)
            finally:
                reset_current_tenant(token)

        thread = threading.Thread(target=_run_with_tenant, daemon=True)
        try:
            thread.start()
        except RuntimeError:
            with self.lock:
                self._store().pop(job_id, None)
                self.job_owners.pop(job_id, None)
            raise
        # Re-read under the lock so callers observe an immediate transition to
        # running, falling back to the reserved snapshot if already evicted.
        with self.lock:
            return self._store().get(job_id, job)
