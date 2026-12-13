"""Built-in request-body size limit and per-client rate limiting.

Both are plain ASGI middleware. By default, rate-limit counters live in-process
(``FixedWindowLimiter`` / ``InMemoryRateLimitBackend``); for multi-worker or
multi-replica deployments, configure ``GEOLIBRE_RATE_LIMIT_BACKEND`` to
``redis`` or ``postgres`` to share fixed-window counters across processes.
"""

from __future__ import annotations

import hashlib
import importlib
import ipaddress
import logging
import math
import os
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from itertools import islice
from typing import Any, Protocol, runtime_checkable

from fastapi import HTTPException
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import Engine
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse

from geolibre_server_api.proxy_identity import client_ip

# Routes that run credential operations, send mail, or call an identity provider:
# the same set docs/server-api.md tells operators to rate-limit at the ingress.
AUTH_PATH_RE = re.compile(
    r"^/(oauth/(authorize|token|sso/callback)|api/(auth/(token|password-reset/(request|confirm)|verify-email/(request|confirm))|accounts|account/(password|mfa/totp(/(enroll|confirm))?)))$"
)
DEFAULT_AUTH_RATE = "30/60"
DEFAULT_API_RATE = "600/60"
DEFAULT_MAX_REQUEST_BYTES = 2 * 1024 * 1024
MAX_TRACKED_CLIENTS = 100_000
RATE_LIMIT_BACKEND_ENV = "GEOLIBRE_RATE_LIMIT_BACKEND"
RATE_LIMIT_REDIS_URL_ENV = "GEOLIBRE_RATE_LIMIT_REDIS_URL"
RATE_LIMIT_POSTGRES_URL_ENV = "GEOLIBRE_RATE_LIMIT_POSTGRES_URL"
RATE_LIMIT_KEY_PREFIX_ENV = "GEOLIBRE_RATE_LIMIT_KEY_PREFIX"
RATE_LIMIT_FAIL_OPEN_ENV = "GEOLIBRE_RATE_LIMIT_FAIL_OPEN"
_VALID_TABLE_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")
logger = logging.getLogger(__name__)


class RequestBodyTooLarge(HTTPException):
    """Raised from the wrapped ``receive`` once a body passes the ceiling.

    A FastAPI ``HTTPException`` so the body parser re-raises it unchanged and
    the app's handler renders the usual ``{"error": ...}`` 413.
    """

    def __init__(self) -> None:
        super().__init__(413, "request body too large")


class BodySizeLimitMiddleware:
    """Reject request bodies larger than the applicable byte ceiling.

    A declared ``Content-Length`` past the limit is refused before any byte is
    read. A body without one (chunked, HTTP/2) is counted as it streams and
    refused as soon as it crosses the limit, so it is never buffered in full.

    When ``path_limits`` is provided, each ``(methods, pattern, limit_bytes)``
    entry overrides ``max_bytes`` for matching requests after stripping any
    ASGI ``root_path``.
    """

    def __init__(
        self,
        app,
        max_bytes: int,
        path_limits: tuple[tuple[frozenset[str] | None, re.Pattern[str], int], ...] = (),
    ):
        self.app = app
        self.max_bytes = max_bytes
        self.path_limits = path_limits

    def _limit_for(self, scope) -> int:
        if not self.path_limits:
            return self.max_bytes
        method = (scope.get("method") or "").upper()
        path = scope.get("path", "")
        root_path = (scope.get("root_path") or "").rstrip("/")
        if root_path and (path == root_path or path.startswith(root_path + "/")):
            path = path[len(root_path) :] or "/"
        for methods, pattern, limit in self.path_limits:
            if (methods is None or method in methods) and pattern.fullmatch(path):
                return limit
        return self.max_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = self._limit_for(scope)
        for name, value in scope.get("headers", ()):
            if name == b"content-length":
                if value.isdigit() and int(value) > limit:
                    await _too_large(scope, receive, send)
                    return
                break

        received = 0

        async def limited_receive():
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    raise RequestBodyTooLarge()
            return message

        started = False

        async def tracking_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except RequestBodyTooLarge:
            if started:
                raise
            await _too_large(scope, receive, send)


async def _too_large(scope, receive, send) -> None:
    response = JSONResponse({"error": "request body too large"}, status_code=413)
    response.headers["Connection"] = "close"
    await response(scope, receive, send)


@dataclass(frozen=True)
class Rate:
    """A request budget: ``limit`` requests per ``window`` seconds."""

    limit: int
    window: int


def parse_rate(name: str, default: str) -> Rate | None:
    """Read a ``<requests>/<seconds>`` rate from the environment.

    Args:
        name: The environment variable.
        default: The value used when the variable is unset or blank.

    Returns:
        The parsed rate, or ``None`` when the value is ``0`` or ``off``
        (limiting disabled).

    Raises:
        RuntimeError: If the value is malformed, so a typo fails startup
            instead of silently disabling the limit.
    """
    raw = os.getenv(name, "").strip() or default
    if raw.lower() in {"0", "off", "false", "no", "none"}:
        return None
    match = re.fullmatch(r"\s*(\d+)\s*/\s*(\d+)\s*", raw)
    if not match or int(match.group(1)) <= 0 or int(match.group(2)) <= 0:
        raise RuntimeError(
            f"{name} must be '<requests>/<seconds>' (for example {default!r}) or 'off': {raw!r}"
        )
    return Rate(int(match.group(1)), int(match.group(2)))


@runtime_checkable
class RateLimitBackend(Protocol):
    """Protocol implemented by pluggable fixed-window rate-limit backends."""

    def hit(self, key: tuple[str, str], rate: Rate) -> float | None:
        """Count one request for ``key = (bucket, client)`` under ``rate``.

        Returns ``None`` when allowed, otherwise seconds until the window resets.
        """
        ...


class FixedWindowLimiter:
    """Thread-safe in-memory fixed-window counters keyed by client and route class.

    Memory is bounded: once ``max_keys`` clients are tracked, expired windows
    are dropped, and if that is not enough the oldest windows go first.
    Eviction frees at least a tenth of capacity to amortize cleanup under churn.
    """

    is_blocking: bool = False

    def __init__(
        self,
        clock: Callable[[], float] = time.monotonic,
        max_keys: int = MAX_TRACKED_CLIENTS,
    ):
        self._clock = clock
        self._max_keys = max_keys
        self._windows: dict[tuple[str, str], tuple[float, int]] = {}
        self._lock = threading.Lock()

    def hit(self, key: tuple[str, str], rate: Rate) -> float | None:
        """Count one request.

        Args:
            key: ``(bucket, client)`` identifying the counter.
            rate: The budget for this bucket.

        Returns:
            ``None`` when the request is allowed, otherwise the seconds until
            the window resets.
        """
        now = self._clock()
        with self._lock:
            expiry, count = self._windows.get(key, (now + rate.window, 0))
            if now >= expiry:
                expiry, count = now + rate.window, 0
                # Reinserting keeps dictionary order aligned with window starts.
                self._windows.pop(key, None)
            if count >= rate.limit:
                return max(0.0, expiry - now)
            if key not in self._windows and len(self._windows) >= self._max_keys:
                self._evict(now)
            self._windows[key] = (expiry, count + 1)
            return None

    def _evict(self, now: float) -> None:
        """Free a batch of slots using each window's own expiry.

        Args:
            now: The current monotonic time. The caller must hold the lock.
        """
        expired = [k for k, (expiry, _count) in self._windows.items() if now >= expiry]
        for k in expired:
            del self._windows[k]
        target = self._max_keys - max(1, self._max_keys // 10)
        overflow = len(self._windows) - target
        if overflow > 0:
            # All expired windows were removed above using their own expiry.
            # Shed the earliest-started remaining windows regardless of their
            # configured duration, without sorting on the request-path lock.
            for k in list(islice(self._windows, overflow)):
                del self._windows[k]

    def close(self) -> None:
        """Release any backend resources (no-op for the in-memory backend)."""


InMemoryRateLimitBackend = FixedWindowLimiter


# Atomic fixed-window counter in Redis: once a key reaches ``limit`` it stops
# incrementing and returns the remaining TTL in milliseconds; if TTL vanished
# between calls it starts a fresh window.
_REDIS_FIXED_WINDOW_LUA = """
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
if current >= limit then
    local pttl = redis.call('PTTL', KEYS[1])
    if pttl <= 0 then
        redis.call('SET', KEYS[1], 1, 'PX', window_ms)
        return 0
    end
    return pttl
end
local count = redis.call('INCR', KEYS[1])
if count == 1 then
    redis.call('PEXPIRE', KEYS[1], window_ms)
end
return 0
""".strip()


class RedisRateLimitBackend:
    """Shared fixed-window rate-limit backend backed by Redis.

    Accepts an injectable Redis-compatible client (exposing ``eval`` and
    optional ``close``) for tests or custom connection pools, or constructs one
    from a Redis URL via :meth:`from_url`.
    """

    is_blocking: bool = True

    def __init__(
        self,
        client: Any,
        *,
        key_prefix: str = "geolibre:ratelimit",
        fail_open: bool = False,
        owns_client: bool = False,
    ) -> None:
        self._client = client
        self._key_prefix = key_prefix.rstrip(":")
        self._fail_open = fail_open
        self._owns_client = owns_client

    @classmethod
    def from_url(
        cls,
        url: str,
        *,
        key_prefix: str = "geolibre:ratelimit",
        fail_open: bool = False,
        socket_timeout: float = 2.0,
    ) -> RedisRateLimitBackend:
        """Build a backend connected to *url* using the optional ``redis`` package."""
        if not url or not url.strip():
            raise RuntimeError(
                f"{RATE_LIMIT_REDIS_URL_ENV} is required when {RATE_LIMIT_BACKEND_ENV}=redis"
            )
        try:
            redis_mod = importlib.import_module("redis")
        except ImportError as exc:
            raise RuntimeError(
                "Redis rate-limit backend requires the 'redis' package to be installed"
            ) from exc
        client = redis_mod.Redis.from_url(
            url.strip(),
            socket_timeout=socket_timeout,
            socket_connect_timeout=socket_timeout,
        )
        return cls(client, key_prefix=key_prefix, fail_open=fail_open, owns_client=True)

    def _redis_key(self, key: tuple[str, str]) -> str:
        bucket, client = key
        return f"{self._key_prefix}:{bucket}:{client}"

    def hit(self, key: tuple[str, str], rate: Rate) -> float | None:
        full_key = self._redis_key(key)
        window_ms = max(1, int(rate.window * 1000))
        try:
            pttl_ms = int(
                self._client.eval(_REDIS_FIXED_WINDOW_LUA, 1, full_key, rate.limit, window_ms)
            )
        except Exception:
            logger.exception("Redis rate-limit backend failed for bucket %s", key[0])
            if self._fail_open:
                return None
            return float(rate.window)
        if pttl_ms <= 0:
            return None
        return max(0.001, pttl_ms / 1000.0)

    def close(self) -> None:
        if self._owns_client and hasattr(self._client, "close"):
            self._client.close()


class PostgresRateLimitBackend:
    """Shared fixed-window rate-limit backend backed by PostgreSQL (or SQLite).

    Uses a single atomic ``INSERT ... ON CONFLICT DO UPDATE ... RETURNING``
    statement so multi-worker deployments share exact rate-limit windows
    without extra round trips. Accepts an injectable SQLAlchemy ``Engine``
    (including SQLite engines in CI) or constructs one via :meth:`from_url`.
    """

    is_blocking: bool = True

    def __init__(
        self,
        engine: Engine,
        *,
        table_name: str = "rate_limit_windows",
        clock: Callable[[], float] = time.time,
        cleanup_interval: float = 60.0,
        fail_open: bool = False,
        owns_engine: bool = False,
        ensure_schema: bool = True,
        statement_timeout_ms: int = 2000,
    ) -> None:
        if not _VALID_TABLE_NAME_RE.fullmatch(table_name):
            raise ValueError(f"invalid rate-limit table name: {table_name!r}")
        if statement_timeout_ms <= 0:
            raise ValueError("statement_timeout_ms must be positive")
        self._engine = engine
        self._table_name = table_name
        self._clock = clock
        self._cleanup_interval = max(1.0, cleanup_interval)
        self._fail_open = fail_open
        self._owns_engine = owns_engine
        self._statement_timeout_ms = int(statement_timeout_ms)
        self._last_cleanup = 0.0
        self._cleanup_lock = threading.Lock()
        self._upsert_sql = text(
            f"INSERT INTO {table_name} (bucket, client, window_expires_at, hit_count) "
            "VALUES (:bucket, :client, :new_expiry, 1) "
            "ON CONFLICT (bucket, client) DO UPDATE SET "
            "hit_count = CASE "
            f"  WHEN {table_name}.window_expires_at <= :now THEN 1 "
            f"  WHEN {table_name}.hit_count <= :limit THEN {table_name}.hit_count + 1 "
            f"  ELSE {table_name}.hit_count "
            "END, "
            "window_expires_at = CASE "
            f"  WHEN {table_name}.window_expires_at <= :now THEN :new_expiry "
            f"  ELSE {table_name}.window_expires_at "
            "END "
            "RETURNING hit_count, window_expires_at"
        )
        self._cleanup_sql = text(f"DELETE FROM {table_name} WHERE window_expires_at <= :now")
        if ensure_schema:
            self._ensure_schema()
        elif not inspect(self._engine).has_table(self._table_name):
            raise RuntimeError(
                f"Rate-limit table {self._table_name!r} is missing while startup DDL is "
                "disabled. Run 'alembic upgrade head' before starting with "
                "GEOLIBRE_SKIP_DDL_CREATE_ALL."
            )

    @classmethod
    def from_url(
        cls,
        database_url: str,
        *,
        table_name: str = "rate_limit_windows",
        clock: Callable[[], float] = time.time,
        cleanup_interval: float = 60.0,
        fail_open: bool = False,
        ensure_schema: bool = True,
        statement_timeout_ms: int = 2000,
    ) -> PostgresRateLimitBackend:
        """Create a dedicated SQLAlchemy engine for *database_url*."""
        if not database_url or not database_url.strip():
            raise RuntimeError(f"A database URL is required when {RATE_LIMIT_BACKEND_ENV}=postgres")
        url = database_url.strip()
        is_sqlite = url.startswith("sqlite")
        if is_sqlite:
            lower_url = url.lower()
            is_private_memory = (
                lower_url in {"sqlite://", "sqlite:///", "sqlite:///:memory:"}
                or (":memory:" in lower_url and "cache=shared" not in lower_url)
                or ("mode=memory" in lower_url and "cache=shared" not in lower_url)
            )
            if is_private_memory:
                raise RuntimeError(
                    "Private in-memory SQLite URLs cannot be used for the threaded SQL "
                    "rate-limit backend because each worker thread sees an empty database; "
                    "use a file-backed SQLite URL or PostgreSQL instead."
                )
        connect_args = {"check_same_thread": False} if is_sqlite else {}
        try:
            engine = create_engine(url, connect_args=connect_args, pool_pre_ping=not is_sqlite)
        except ModuleNotFoundError as exc:
            raise RuntimeError(
                "PostgreSQL rate-limit backend requires a PostgreSQL driver "
                "(e.g. 'psycopg' or 'psycopg2') to be installed"
            ) from exc
        return cls(
            engine,
            table_name=table_name,
            clock=clock,
            cleanup_interval=cleanup_interval,
            fail_open=fail_open,
            owns_engine=True,
            ensure_schema=ensure_schema,
            statement_timeout_ms=statement_timeout_ms,
        )

    def _advisory_lock_key(self) -> int:
        digest = hashlib.sha256(f"geolibre:ratelimit:{self._table_name}".encode()).digest()
        return int.from_bytes(digest[:8], "big", signed=True)

    def _apply_pg_timeouts(self, conn: Any) -> None:
        if conn.dialect.name == "postgresql":
            ms = self._statement_timeout_ms
            conn.execute(text(f"SET LOCAL lock_timeout = '{ms}ms'"))
            conn.execute(text(f"SET LOCAL statement_timeout = '{ms}ms'"))

    def _ensure_schema(self) -> None:
        create_table_sql = text(
            f"CREATE TABLE IF NOT EXISTS {self._table_name} ("
            "bucket TEXT NOT NULL, "
            "client TEXT NOT NULL, "
            "window_expires_at DOUBLE PRECISION NOT NULL, "
            "hit_count INTEGER NOT NULL, "
            "PRIMARY KEY (bucket, client)"
            ")"
        )
        create_index_sql = text(
            f"CREATE INDEX IF NOT EXISTS ix_{self._table_name}_expires "
            f"ON {self._table_name} (window_expires_at)"
        )
        with self._engine.begin() as conn:
            if conn.dialect.name == "postgresql":
                # Serialize concurrent first-time DDL across workers in the same DB.
                conn.execute(
                    text("SELECT pg_advisory_xact_lock(:lock_id)"),
                    {"lock_id": self._advisory_lock_key()},
                )
            conn.execute(create_table_sql)
            conn.execute(create_index_sql)

    def _maybe_cleanup(self, now: float) -> None:
        if now - self._last_cleanup < self._cleanup_interval:
            return
        if not self._cleanup_lock.acquire(blocking=False):
            return
        try:
            if now - self._last_cleanup < self._cleanup_interval:
                return
            self._last_cleanup = now
            with self._engine.begin() as conn:
                self._apply_pg_timeouts(conn)
                conn.execute(self._cleanup_sql, {"now": now})
        except Exception:
            logger.warning("Failed to prune expired rate-limit rows", exc_info=True)
        finally:
            self._cleanup_lock.release()

    def _execute_upsert(
        self, bucket: str, client: str, rate: Rate, now: float
    ) -> tuple[int, float]:
        with self._engine.begin() as conn:
            self._apply_pg_timeouts(conn)
            row = conn.execute(
                self._upsert_sql,
                {
                    "bucket": bucket,
                    "client": client,
                    "now": now,
                    "new_expiry": now + rate.window,
                    "limit": rate.limit,
                },
            ).one()
        return int(row[0]), float(row[1])

    def hit(self, key: tuple[str, str], rate: Rate) -> float | None:
        bucket, client = key
        now = self._clock()
        try:
            count, expiry = self._execute_upsert(bucket, client, rate, now)
            now_after = self._clock()
            # If waiting for a connection or row lock pushed us past the old
            # window expiry, retry once with the fresh timestamp so the client
            # is not rejected with a stale Retry-After for an expired window.
            if count > rate.limit and now_after >= expiry:
                count, expiry = self._execute_upsert(bucket, client, rate, now_after)
                now_after = self._clock()
        except Exception:
            logger.exception("SQL rate-limit backend failed for bucket %s", bucket)
            if self._fail_open:
                return None
            return float(rate.window)
        self._maybe_cleanup(now_after)
        if count <= rate.limit:
            return None
        remaining = expiry - now_after
        if remaining <= 0:
            return None
        return remaining

    def close(self) -> None:
        if self._owns_engine:
            self._engine.dispose()


def _parse_bool_env(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def build_rate_limit_backend(
    *,
    engine: Engine | None = None,
    clock: Callable[[], float] | None = None,
    ensure_schema: bool = True,
) -> RateLimitBackend:
    """Build the configured ``RateLimitBackend`` from environment settings.

    Reads ``GEOLIBRE_RATE_LIMIT_BACKEND`` (``memory`` [default], ``redis``, or
    ``postgres``/``postgresql``/``database``). Unknown values fail startup.
    """
    backend = os.getenv(RATE_LIMIT_BACKEND_ENV, "memory").strip().lower() or "memory"
    fail_open = _parse_bool_env(RATE_LIMIT_FAIL_OPEN_ENV, False)
    if backend == "memory":
        return FixedWindowLimiter(clock=clock or time.monotonic)
    if backend == "redis":
        url = os.getenv(RATE_LIMIT_REDIS_URL_ENV, "").strip()
        key_prefix = os.getenv(RATE_LIMIT_KEY_PREFIX_ENV, "geolibre:ratelimit").strip()
        return RedisRateLimitBackend.from_url(
            url,
            key_prefix=key_prefix or "geolibre:ratelimit",
            fail_open=fail_open,
        )
    if backend in {"postgres", "postgresql", "database", "sql"}:
        explicit_url = os.getenv(RATE_LIMIT_POSTGRES_URL_ENV, "").strip()
        if explicit_url:
            return PostgresRateLimitBackend.from_url(
                explicit_url,
                clock=clock or time.time,
                fail_open=fail_open,
                ensure_schema=ensure_schema,
            )
        if engine is not None:
            return PostgresRateLimitBackend(
                engine,
                clock=clock or time.time,
                fail_open=fail_open,
                owns_engine=False,
                ensure_schema=ensure_schema,
            )
        raise RuntimeError(
            f"{RATE_LIMIT_POSTGRES_URL_ENV} or an application database engine is required "
            f"when {RATE_LIMIT_BACKEND_ENV}={backend!r}"
        )
    raise RuntimeError(
        f"{RATE_LIMIT_BACKEND_ENV} must be 'memory', 'redis', or 'postgres': {backend!r}"
    )


def client_rate_limit_key(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address | None,
) -> str:
    """Normalize a client address for rate-limiting, masking IPv6 hosts to /64."""
    if isinstance(address, ipaddress.IPv6Address):
        return str(ipaddress.IPv6Network((address, 64), strict=False))
    return str(address or "unknown")


class BoundedAttemptTracker:
    """Thread-safe sliding-window attempt tracker with lockout-preserving eviction.

    Non-locked keys (fewer than ``max_failures`` attempts inside
    ``window_seconds``) live in ``_attempts`` (bounded by ``max_keys``). Once a
    key reaches ``max_failures`` attempts it moves to ``_locked`` (bounded by
    ``max_locked_keys``). Spraying unrelated low-failure keys into ``_attempts``
    neither resets live lockouts nor blocks unrelated projects; if ``_locked``
    itself saturates with unexpired lockouts, new lock transitions fail closed
    (returning ``None``) instead of evicting any live lockout.
    """

    def __init__(
        self,
        *,
        max_failures: int,
        window_seconds: float,
        max_keys: int = 4096,
        max_locked_keys: int | None = None,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._max_failures = max_failures
        self._window_seconds = window_seconds
        self._max_keys = max(1, max_keys)
        self._max_locked_keys = max(
            1, max_locked_keys if max_locked_keys is not None else self._max_keys * 4
        )
        self._clock = clock
        self._attempts: dict[tuple[str, str], list[float]] = {}
        self._locked: dict[tuple[str, str], list[float]] = {}
        self._lock = threading.Lock()

    def reserve(self, key: tuple[str, str]) -> float | None:
        """Reserve an attempt slot for ``key`` or return ``None`` if throttled."""
        stamp = self._clock()
        cutoff = stamp - self._window_seconds
        with self._lock:
            locked = self._locked.pop(key, None)
            if locked is not None:
                recent = [seen for seen in locked if seen > cutoff]
                if len(recent) >= self._max_failures:
                    self._locked[key] = recent
                    return None
            else:
                existing = self._attempts.pop(key, None)
                recent = [seen for seen in existing if seen > cutoff] if existing else []
                if len(recent) >= self._max_failures:
                    self._store_locked(key, recent, cutoff)
                    return None

            updated = [*recent, stamp]
            if len(updated) >= self._max_failures:
                if not self._store_locked(key, updated, cutoff):
                    # Preserve the pre-existing failures without evicting any live lockout.
                    if recent:
                        if len(self._attempts) >= self._max_keys:
                            self._evict_attempts(cutoff)
                        self._attempts[key] = recent
                    return None
            else:
                if len(self._attempts) >= self._max_keys:
                    self._evict_attempts(cutoff)
                self._attempts[key] = updated
        return stamp

    def release(self, key: tuple[str, str], stamp: float) -> None:
        """Return a reserved attempt slot that was not a failure."""
        with self._lock:
            stamps = self._attempts.get(key)
            if stamps is not None:
                if stamp in stamps:
                    stamps.remove(stamp)
                if not stamps:
                    del self._attempts[key]
                return
            locked = self._locked.get(key)
            if locked is not None:
                if stamp in locked:
                    locked.remove(stamp)
                if not locked:
                    del self._locked[key]
                elif len(locked) < self._max_failures:
                    del self._locked[key]
                    if len(self._attempts) >= self._max_keys:
                        self._evict_attempts(self._clock() - self._window_seconds)
                    self._attempts[key] = locked

    def _store_locked(self, key: tuple[str, str], stamps: list[float], cutoff: float) -> bool:
        """Record a locked key, failing closed if _locked is full of live lockouts."""
        if key not in self._locked and len(self._locked) >= self._max_locked_keys:
            expired = [
                other
                for other, other_stamps in self._locked.items()
                if len([seen for seen in other_stamps if seen > cutoff]) < self._max_failures
            ]
            for other in expired:
                del self._locked[other]
            if len(self._locked) >= self._max_locked_keys:
                return False
        self._locked[key] = stamps
        return True

    def _evict_attempts(self, cutoff: float) -> None:
        """Drop expired non-locked entries first, then oldest low-count entries."""
        stale_keys = [
            other for other, stamps in self._attempts.items() if not stamps or stamps[-1] <= cutoff
        ]
        for stale in stale_keys:
            del self._attempts[stale]
        target = self._max_keys - max(1, self._max_keys // 10)
        overflow = len(self._attempts) - target
        if overflow <= 0:
            return
        single_shot = [other for other, stamps in self._attempts.items() if len(stamps) == 1]
        for key in single_shot[:overflow]:
            del self._attempts[key]
        overflow = len(self._attempts) - target
        if overflow > 0:
            for oldest in list(islice(self._attempts, overflow)):
                del self._attempts[oldest]


class RateLimitMiddleware:
    """Per-client-IP rate limiting with a stricter budget for credential routes.

    The client is the direct peer, or the ``X-Forwarded-For`` address when the
    peer is in ``GEOLIBRE_TRUSTED_PROXIES``. CORS preflights and ``/health``
    are never counted. IPv6 addresses in one /64 share a budget, preventing
    clients from resetting their budget by rotating host addresses.
    """

    def __init__(
        self,
        app,
        auth_rate: Rate | None,
        api_rate: Rate | None,
        limiter: RateLimitBackend | None = None,
    ):
        self.app = app
        self.auth_rate = auth_rate
        self.api_rate = api_rate
        self.limiter: RateLimitBackend = FixedWindowLimiter() if limiter is None else limiter
        self._warned_missing_client = False

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("method") == "OPTIONS":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        root_path = (scope.get("root_path") or "").rstrip("/")
        if root_path and (path == root_path or path.startswith(root_path + "/")):
            path = path[len(root_path) :] or "/"
        if path == "/health":
            await self.app(scope, receive, send)
            return
        if AUTH_PATH_RE.match(path):
            bucket, rate = "auth", self.auth_rate
        else:
            bucket, rate = "api", self.api_rate
        if rate is None:
            await self.app(scope, receive, send)
            return
        address = client_ip(Request(scope))
        if address is None and not self._warned_missing_client:
            self._warned_missing_client = True
            logger.warning(
                "Rate limiting has no client address; requests share the unknown-client "
                "budget. Configure the ASGI server to supply the original peer address."
            )
        key = (bucket, client_rate_limit_key(address))
        if getattr(self.limiter, "is_blocking", True):
            retry_after = await run_in_threadpool(self.limiter.hit, key, rate)
        else:
            retry_after = self.limiter.hit(key, rate)
        if retry_after is None:
            await self.app(scope, receive, send)
            return
        response = JSONResponse(
            {"error": "too many requests; try again later"},
            status_code=429,
            headers={"Retry-After": str(max(1, math.ceil(retry_after)))},
        )
        await response(scope, receive, send)
