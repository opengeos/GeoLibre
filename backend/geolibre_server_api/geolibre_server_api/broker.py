"""Server-side credential broker for shared and embedded GeoLibre maps (#1679).

Authors register an upstream service credential once and receive an opaque
``/broker/<id>`` URL to place in shared or embedded ``.geolibre.json`` files.
Viewers fetch tiles or service responses anonymously through that URL; the
server enforces the registration's origin/referrer allowlist, method allowlist,
exact upstream host + path prefix, per-minute rate limit, monthly request cap,
expiry, and revocation, injects the stored secret server-side, and strips
client and upstream credentials.
"""

from __future__ import annotations

import contextvars
import inspect
import ipaddress
import json
import logging
import re
import secrets
import threading
import time
import zlib
from dataclasses import dataclass
from datetime import UTC, datetime
from http.cookiejar import CookieJar
from typing import Literal
from urllib.parse import SplitResult, quote, unquote, urljoin, urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import case, func, or_, select, update
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from geolibre_server_api.auth import (
    Account,
    AuthPrincipal,
    get_session,
    iso_ts,
    require_scope,
)
from geolibre_server_api.broker_models import BrokerCredential
from geolibre_server_api.egress import (
    AsyncGuardedTransport,
    GuardedTransport,
    _internal,
    outbound_deadline,
)
from geolibre_server_api.limits import client_rate_limit_key
from geolibre_server_api.proxy_identity import client_ip

_in_broker_outbound: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "_in_broker_outbound", default=False
)


class _BrokerHttpxRedactingFilter(logging.Filter):
    """Strip query strings from httpx INFO logs emitted during broker requests."""

    def filter(self, record: logging.LogRecord) -> bool:
        if _in_broker_outbound.get() and isinstance(record.args, tuple):
            record.args = tuple(
                arg.copy_with(query=None) if isinstance(arg, httpx.URL) else arg
                for arg in record.args
            )
        return True


def _install_httpx_redacting_filter() -> None:
    httpx_logger = logging.getLogger("httpx")
    if not any(isinstance(f, _BrokerHttpxRedactingFilter) for f in httpx_logger.filters):
        httpx_logger.addFilter(_BrokerHttpxRedactingFilter())


_install_httpx_redacting_filter()

AuthType = Literal["header", "query"]
AllowedMethod = Literal["GET", "HEAD", "POST"]

BROKER_ID_PREFIX = "brk_"
MAX_REDIRECT_HOPS = 5
MAX_RATE_LIMIT_PER_MINUTE = 10_000
MAX_MONTHLY_CAP = 10_000_000
MAX_ALLOWED_ORIGINS = 20
MAX_CREDENTIALS_PER_ACCOUNT = 100
MAX_PROXY_REQUEST_BODY_BYTES = 1 * 1024 * 1024
MAX_PROXY_RESPONSE_BODY_BYTES = 25 * 1024 * 1024
UPSTREAM_TIMEOUT_SECONDS = 30.0
# Wall-clock budget across all redirect hops and response body chunks.
UPSTREAM_TOTAL_DEADLINE_SECONDS = 30.0

BROKER_STATUS_HEADER = "X-GeoLibre-Broker-Status"
BROKER_REMAINING_HEADER = "X-GeoLibre-Broker-Remaining"
EXPOSED_BROKER_HEADERS = (
    f"{BROKER_STATUS_HEADER}, {BROKER_REMAINING_HEADER}, Retry-After, "
    "Content-Range, Content-Length, ETag"
)
ALLOWED_CORS_REQUEST_HEADERS = "Range, Accept, Content-Type, If-None-Match, If-Modified-Since"

ALLOWED_METHODS_SET = frozenset({"GET", "HEAD", "POST"})
REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
HEADER_NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9-]{0,63}$")
QUERY_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
FORBIDDEN_AUTH_HEADERS = frozenset(
    {
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "cookie",
        "origin",
        "referer",
        "te",
        "trailer",
        "upgrade",
        "proxy-authorization",
        "proxy-authenticate",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
    }
)
SAFE_FORWARD_REQUEST_HEADERS = (
    "accept",
    "accept-language",
    "range",
    "if-none-match",
    "if-modified-since",
)
STRIPPED_UPSTREAM_RESPONSE_HEADERS = frozenset(
    {
        "set-cookie",
        "set-cookie2",
        "www-authenticate",
        "proxy-authenticate",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "content-encoding",
        "content-length",
        "cache-control",
        "content-security-policy",
        "x-content-type-options",
        "x-geolibre-broker-status",
        "x-geolibre-broker-remaining",
        "access-control-allow-origin",
        "access-control-allow-credentials",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-expose-headers",
        "vary",
    }
)
PRIVATE_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".intranet", ".home.arpa")


class _NoOpCookieJar(CookieJar):
    """Stdlib CookieJar that never stores or replays cookies across proxied requests."""

    def set_cookie(self, cookie) -> None:  # noqa: ARG002
        return None

    def extract_cookies(self, response, request) -> None:  # noqa: ARG002
        return None

    def add_cookie_header(self, request) -> None:  # noqa: ARG002
        return None


def build_broker_transport() -> httpx.HTTPTransport:
    """Public-only sync egress transport for the credential broker.

    Unlike ``oidc.build_transport()``, this never inherits
    ``GEOLIBRE_OIDC_ALLOWED_NETWORKS`` or ``GEOLIBRE_OIDC_CA_BUNDLE``.
    """
    ssl_context = httpx.create_ssl_context(trust_env=False)
    return GuardedTransport(ssl_context, allowed=())


def build_async_broker_transport() -> AsyncGuardedTransport:
    """Public-only async egress transport for the credential broker.

    Unlike ``oidc.build_transport()``, this never inherits
    ``GEOLIBRE_OIDC_ALLOWED_NETWORKS`` or ``GEOLIBRE_OIDC_CA_BUNDLE``.
    """
    ssl_context = httpx.create_ssl_context(trust_env=False)
    return AsyncGuardedTransport(ssl_context, allowed=())


_STREAM_END = object()


def _is_sync_broker_transport(
    transport: httpx.AsyncBaseTransport | httpx.BaseTransport,
) -> bool:
    """Return True when *transport* should dispatch and close via its sync interface."""
    if not isinstance(transport, httpx.AsyncBaseTransport):
        return True
    if isinstance(transport, httpx.MockTransport):
        handler = getattr(transport, "handler", None)
        if inspect.iscoroutinefunction(handler):
            return False
        if inspect.iscoroutinefunction(getattr(handler, "__call__", None)):
            return False
        return True
    return False


class _SyncToAsyncByteStream(httpx.AsyncByteStream):
    """Adapt an ``httpx.SyncByteStream`` so sync reads and closes stay off the event loop."""

    def __init__(self, stream: httpx.SyncByteStream) -> None:
        self._stream = stream

    async def __aiter__(self):
        iterator = iter(self._stream)
        while True:
            chunk = await run_in_threadpool(next, iterator, _STREAM_END)
            if chunk is _STREAM_END:
                break
            yield chunk

    async def aclose(self) -> None:
        await run_in_threadpool(self._stream.close)


class _CompatAsyncTransport(httpx.AsyncBaseTransport):
    """Bridge sync transports or sync ``httpx.MockTransport`` handlers into ``AsyncClient``."""

    def __init__(self, inner: httpx.AsyncBaseTransport | httpx.BaseTransport) -> None:
        self._inner = inner

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if _is_sync_broker_transport(self._inner):
            response = await run_in_threadpool(self._inner.handle_request, request)
        else:
            response = await self._inner.handle_async_request(request)
        if isinstance(response.stream, httpx.SyncByteStream) and not isinstance(
            response.stream, httpx.AsyncByteStream
        ):
            response.stream = _SyncToAsyncByteStream(response.stream)
        return response

    async def aclose(self) -> None:
        await aclose_broker_transport(self._inner)


async def aclose_broker_transport(
    transport: httpx.AsyncBaseTransport | httpx.BaseTransport,
) -> None:
    """Close *transport* using the same sync or async lifecycle mode as dispatch."""
    if _is_sync_broker_transport(transport):
        await run_in_threadpool(transport.close)
    else:
        await transport.aclose()


def _ensure_async_broker_transport(
    transport: httpx.AsyncBaseTransport | httpx.BaseTransport,
) -> httpx.AsyncBaseTransport:
    if isinstance(transport, httpx.MockTransport) or not isinstance(
        transport, httpx.AsyncBaseTransport
    ):
        return _CompatAsyncTransport(transport)
    return transport


def build_broker_http_client(transport: httpx.BaseTransport) -> httpx.Client:
    """Create a synchronous credential-broker HTTP client over *transport*."""
    _install_httpx_redacting_filter()
    return httpx.Client(
        transport=transport,
        timeout=UPSTREAM_TIMEOUT_SECONDS,
        follow_redirects=False,
        trust_env=False,
        cookies=_NoOpCookieJar(),
    )


def build_async_broker_http_client(
    transport: httpx.AsyncBaseTransport | httpx.BaseTransport,
) -> httpx.AsyncClient:
    """Create the process-wide async credential-broker HTTP client over *transport*."""
    _install_httpx_redacting_filter()
    return httpx.AsyncClient(
        transport=_ensure_async_broker_transport(transport),
        timeout=UPSTREAM_TIMEOUT_SECONDS,
        follow_redirects=False,
        trust_env=False,
        cookies=_NoOpCookieJar(),
    )


class BrokerCredentialCreate(BaseModel):
    """Payload for registering a new brokered credential."""

    name: str = Field(min_length=1, max_length=100)
    upstream_base_url: str = Field(alias="upstreamBaseUrl", min_length=1, max_length=2048)
    auth_type: AuthType = Field(alias="authType")
    auth_name: str = Field(alias="authName", min_length=1, max_length=64)
    auth_prefix: str = Field(default="", alias="authPrefix", max_length=64)
    credential: str = Field(min_length=1, max_length=4096)
    allowed_origins: list[str] = Field(
        alias="allowedOrigins", min_length=1, max_length=MAX_ALLOWED_ORIGINS
    )
    allowed_methods: list[AllowedMethod] = Field(
        default_factory=lambda: ["GET", "HEAD"], alias="allowedMethods", min_length=1, max_length=3
    )
    rate_limit_per_minute: int = Field(
        default=120, alias="rateLimitPerMinute", ge=1, le=MAX_RATE_LIMIT_PER_MINUTE
    )
    monthly_cap: int = Field(default=50_000, alias="monthlyCap", ge=1, le=MAX_MONTHLY_CAP)
    expires_at: str | None = Field(default=None, alias="expiresAt", max_length=64)

    model_config = {"populate_by_name": True}


class BrokerCredentialUpdate(BaseModel):
    """Payload for updating mutable fields on an existing brokered credential."""

    name: str | None = Field(default=None, min_length=1, max_length=100)
    credential: str | None = Field(default=None, min_length=1, max_length=4096)
    allowed_origins: list[str] | None = Field(
        default=None, alias="allowedOrigins", min_length=1, max_length=MAX_ALLOWED_ORIGINS
    )
    allowed_methods: list[AllowedMethod] | None = Field(
        default=None, alias="allowedMethods", min_length=1, max_length=3
    )
    rate_limit_per_minute: int | None = Field(
        default=None, alias="rateLimitPerMinute", ge=1, le=MAX_RATE_LIMIT_PER_MINUTE
    )
    monthly_cap: int | None = Field(default=None, alias="monthlyCap", ge=1, le=MAX_MONTHLY_CAP)
    expires_at: str | None = Field(default=None, alias="expiresAt", max_length=64)
    clear_expiry: bool = Field(default=False, alias="clearExpiry")

    model_config = {"populate_by_name": True}


def _current_month(epoch_seconds: int) -> str:
    return datetime.fromtimestamp(epoch_seconds, UTC).strftime("%Y-%m")


def _parse_iso_utc(value: str) -> datetime:
    normalized = value.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    parsed = datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        raise ValueError("timestamp must include timezone")
    return parsed.astimezone(UTC)


def _is_private_or_local_host(hostname: str) -> bool:
    host = hostname.strip().lower().rstrip(".")
    if not host:
        return True
    if host == "localhost" or any(host.endswith(suffix) for suffix in PRIVATE_HOST_SUFFIXES):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host
    return _internal(address)


def _safe_port(parsed: SplitResult) -> int | None:
    """Read ``parsed.port`` safely, raising ``ValueError`` for invalid ports."""
    return parsed.port


def sanitize_broker_path(pathname: str) -> str | None:
    """Reject traversal, backslashes, query/fragment chars, encoded slashes/dots, and controls."""
    if not pathname.startswith("/"):
        return None
    lower = pathname.lower()
    if (
        "\\" in pathname
        or "\x00" in pathname
        or "\r" in pathname
        or "\n" in pathname
        or "?" in pathname
        or "#" in pathname
        or "%2e" in lower
        or "%2f" in lower
        or "%5c" in lower
        or "%00" in lower
        or "%3f" in lower
        or "%23" in lower
    ):
        return None
    if any(segment == ".." for segment in pathname.split("/")):
        return None
    return pathname


def validate_upstream_base_url(raw: str) -> tuple[str, str, str]:
    """Validate and normalize an upstream HTTPS base URL.

    Returns:
        ``(normalized_base_url, hostname, normalized_path_prefix)``.
    """
    value = raw.strip()
    try:
        parsed = urlsplit(value)
        port = _safe_port(parsed)
    except ValueError as exc:
        raise HTTPException(422, "upstreamBaseUrl must be a valid HTTPS URL") from exc
    if parsed.scheme != "https":
        raise HTTPException(422, "upstreamBaseUrl must use https://")
    if parsed.username or parsed.password:
        raise HTTPException(422, "upstreamBaseUrl must not contain embedded credentials")
    if port not in (None, 443):
        raise HTTPException(422, "upstreamBaseUrl must use the default HTTPS port")
    if parsed.query or parsed.fragment:
        raise HTTPException(422, "upstreamBaseUrl must not include a query string or fragment")
    hostname = (parsed.hostname or "").lower()
    if not hostname or _is_private_or_local_host(hostname):
        raise HTTPException(422, "upstreamBaseUrl must target a public HTTPS host")
    raw_path = parsed.path or "/"
    sanitized_path = sanitize_broker_path(raw_path)
    if sanitized_path is None:
        raise HTTPException(422, "upstreamBaseUrl path contains unsafe characters or traversal")
    host_netloc = f"[{hostname}]" if ":" in hostname else hostname
    normalized_url = urlunsplit(("https", host_netloc, sanitized_path, "", ""))
    return normalized_url, hostname, sanitized_path


def validate_origin(raw: str) -> str:
    """Validate a single exact browser origin (scheme + host + optional non-default port)."""
    value = raw.strip()
    try:
        parsed = urlsplit(value)
        port = _safe_port(parsed)
    except ValueError as exc:
        raise HTTPException(422, f"invalid origin: {raw!r}") from exc
    if (
        parsed.username
        or parsed.password
        or parsed.path not in ("", "/")
        or parsed.query
        or parsed.fragment
    ):
        raise HTTPException(
            422, f"allowedOrigins entries must be bare origins without paths: {raw!r}"
        )
    if parsed.path == "/":
        raise HTTPException(422, f"allowedOrigins entries must not have a trailing slash: {raw!r}")
    hostname = (parsed.hostname or "").lower()
    if not hostname:
        raise HTTPException(422, f"invalid origin: {raw!r}")
    if parsed.scheme == "https":
        default_port = 443
    elif parsed.scheme == "http" and hostname in ("localhost", "127.0.0.1", "::1"):
        default_port = 80
    else:
        raise HTTPException(
            422, f"allowedOrigins must use https:// (or http://localhost for development): {raw!r}"
        )
    host_part = f"[{hostname}]" if ":" in hostname else hostname
    port_part = f":{port}" if port is not None and port != default_port else ""
    return f"{parsed.scheme}://{host_part}{port_part}"


def validate_allowed_origins(origins: list[str]) -> list[str]:
    normalized: list[str] = []
    seen: set[str] = set()
    for entry in origins:
        origin = validate_origin(entry)
        if origin not in seen:
            seen.add(origin)
            normalized.append(origin)
    if not normalized:
        raise HTTPException(422, "at least one allowed origin is required")
    return normalized


def validate_allowed_methods(methods: list[str]) -> list[str]:
    normalized: list[str] = []
    for method in methods:
        upper = method.upper()
        if upper not in ALLOWED_METHODS_SET:
            raise HTTPException(422, f"method {method!r} is not allowed")
        if upper not in normalized:
            normalized.append(upper)
    if not normalized:
        raise HTTPException(422, "at least one allowed method is required")
    return normalized


def validate_auth_config(
    auth_type: AuthType, auth_name: str, auth_prefix: str, credential: str
) -> tuple[str, str]:
    name = auth_name.strip()
    if auth_type == "header":
        if not HEADER_NAME_RE.fullmatch(name) or name.lower() in FORBIDDEN_AUTH_HEADERS:
            raise HTTPException(422, f"authName {auth_name!r} is not an allowed request header")
    else:
        if not QUERY_NAME_RE.fullmatch(name):
            raise HTTPException(422, f"authName {auth_name!r} is not a valid query parameter name")
    for field_name, value in (("authPrefix", auth_prefix), ("credential", credential)):
        if "\r" in value or "\n" in value or "\x00" in value:
            raise HTTPException(422, f"{field_name} must not contain control characters")
        if auth_type == "header" and (
            not value.isascii() or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
        ):
            raise HTTPException(
                422, f"{field_name} for header auth must contain printable ASCII characters only"
            )
    if not credential.strip():
        raise HTTPException(422, "credential must not be blank")
    return name, auth_prefix


def validate_expiry(expires_at: str | None, now_epoch: int) -> str | None:
    if expires_at is None or not expires_at.strip():
        return None
    try:
        parsed = _parse_iso_utc(expires_at)
    except ValueError as exc:
        raise HTTPException(422, "expiresAt must be a valid UTC ISO-8601 timestamp") from exc
    if int(parsed.timestamp()) <= now_epoch:
        raise HTTPException(422, "expiresAt must be in the future")
    return parsed.isoformat().replace("+00:00", "Z")


def path_matches_prefix(pathname: str, prefix: str) -> bool:
    """Return True when ``pathname`` stays inside ``prefix``."""
    if prefix == "/":
        return pathname.startswith("/")
    if prefix.endswith("/"):
        return pathname == prefix or pathname == prefix[:-1] or pathname.startswith(prefix)
    return pathname == prefix or pathname.startswith(prefix + "/")


def is_allowed_upstream_url(url: str, expected_host: str, expected_prefix: str) -> bool:
    """Verify an upstream URL (initial or redirect) stays inside the allowlist."""
    try:
        parsed = urlsplit(url)
        port = _safe_port(parsed)
    except ValueError:
        return False
    if parsed.scheme != "https" or port not in (None, 443):
        return False
    if parsed.username or parsed.password:
        return False
    if (parsed.hostname or "").lower() != expected_host:
        return False
    sanitized = sanitize_broker_path(parsed.path or "/")
    if sanitized is None:
        return False
    return path_matches_prefix(sanitized, expected_prefix)


def _merge_query_params(raw_query: str, auth_name: str, auth_value: str) -> str:
    """Preserve raw query pairs, stripping *auth_name* case-insensitively before appending."""
    auth_lower = auth_name.lower()
    kept: list[str] = []
    if raw_query:
        for pair in raw_query.split("&"):
            if not pair:
                continue
            raw_key = pair.split("=", 1)[0]
            decoded_key = unquote(raw_key.replace("+", " "))
            if decoded_key.lower() == auth_lower:
                continue
            kept.append(pair)
    kept.append(f"{quote(auth_name, safe='')}={quote(auth_value, safe='')}")
    return "&".join(kept)


def build_upstream_target_url(
    base_url: str,
    expected_host: str,
    expected_prefix: str,
    rest_path: str,
    raw_query: str,
    auth_type: str,
    auth_name: str,
    auth_prefix: str,
    secret: str,
) -> str | None:
    """Join a sanitized suffix and query onto the registered upstream base URL."""
    suffix = f"/{rest_path.lstrip('/')}" if rest_path else ""
    if suffix and sanitize_broker_path(suffix) is None:
        return None
    joined_path = expected_prefix
    if suffix:
        if expected_prefix.endswith("/"):
            joined_path = expected_prefix + suffix.lstrip("/")
        else:
            joined_path = expected_prefix + suffix
    if sanitize_broker_path(joined_path) is None:
        return None

    encoded_query = (
        _merge_query_params(raw_query, auth_name, f"{auth_prefix}{secret}")
        if auth_type == "query"
        else raw_query
    )
    host_netloc = f"[{expected_host}]" if ":" in expected_host else expected_host
    target = urlunsplit(("https", host_netloc, joined_path, encoded_query, ""))
    if not is_allowed_upstream_url(target, expected_host, expected_prefix):
        return None
    # Verify base_url agreement (host & prefix).
    if urlsplit(base_url).hostname != expected_host:
        return None
    return target


def extract_caller_origin(request: Request) -> str | None:
    """Extract caller origin from Origin, falling back to Referer only when Origin is absent."""
    origin_header = (request.headers.get("origin") or "").strip()
    if origin_header:
        if origin_header.lower() == "null":
            return None
        try:
            return validate_origin(origin_header)
        except HTTPException:
            return None
    referer_header = (request.headers.get("referer") or "").strip()
    if referer_header:
        try:
            parsed = urlsplit(referer_header)
            port = _safe_port(parsed)
            if parsed.scheme in ("http", "https") and parsed.hostname:
                host = parsed.hostname.lower()
                host_part = f"[{host}]" if ":" in host else host
                default_port = 443 if parsed.scheme == "https" else 80
                port_part = f":{port}" if port is not None and port != default_port else ""
                return validate_origin(f"{parsed.scheme}://{host_part}{port_part}")
        except (ValueError, HTTPException):
            return None
    return None


def _credential_status(
    row: BrokerCredential, now_epoch: int, current_month: str
) -> tuple[str, int, bool]:
    month_used = row.month_requests if row.usage_month == current_month else 0
    cap_reached = month_used >= row.monthly_cap
    if row.revoked_at is not None:
        return "revoked", month_used, cap_reached
    if row.expires_at is not None:
        try:
            if int(_parse_iso_utc(row.expires_at).timestamp()) <= now_epoch:
                return "expired", month_used, cap_reached
        except ValueError:
            return "expired", month_used, cap_reached
    if cap_reached:
        return "cap_reached", month_used, True
    return "active", month_used, False


def broker_credential_json(
    row: BrokerCredential, base_url: str, now_epoch: int
) -> dict[str, object]:
    """Serialize one broker credential registration without ever exposing the secret."""
    current_month = _current_month(now_epoch)
    status, month_used, cap_reached = _credential_status(row, now_epoch, current_month)
    return {
        "id": row.id,
        "name": row.name,
        "brokerUrl": f"{base_url}/broker/{row.id}",
        "upstreamBaseUrl": row.upstream_base_url,
        "authType": row.auth_type,
        "authName": row.auth_name,
        "authPrefix": row.auth_prefix,
        "allowedOrigins": json.loads(row.allowed_origins),
        "allowedMethods": json.loads(row.allowed_methods),
        "rateLimitPerMinute": row.rate_limit_per_minute,
        "monthlyCap": row.monthly_cap,
        "usageMonth": current_month,
        "monthRequests": month_used,
        "totalRequests": row.total_requests,
        "capReached": cap_reached,
        "status": status,
        "expiresAt": row.expires_at,
        "revokedAt": row.revoked_at,
        "createdAt": row.created_at,
        "updatedAt": row.updated_at,
    }


class _MinuteRateLimiter:
    """Thread-safe in-process 60-second sliding-window rate limiter.

    Rate limits are enforced per worker process; the database monthly cap is
    the strict cross-worker spending boundary.
    """

    def __init__(self, max_keys: int = 4096, max_keys_per_scope: int = 256) -> None:
        self._lock = threading.Lock()
        self._hits: dict[str, dict[str, list[int]]] = {}
        self._total_keys = 0
        self._max_keys = max(1, max_keys)
        self._max_keys_per_scope = max(1, min(max_keys_per_scope, self._max_keys))
        self._last_cleanup = -1
        self._last_scope_cleanup: dict[str, int] = {}

    def _prune_stale_locked(self, cutoff: int, scope: str | None = None) -> None:
        scopes = [scope] if scope is not None else list(self._hits.keys())
        for scope_key in scopes:
            buckets = self._hits.get(scope_key)
            if not buckets:
                continue
            stale = [k for k, v in buckets.items() if not v or max(v) <= cutoff]
            for k in stale:
                del buckets[k]
                self._total_keys -= 1
            if not buckets:
                del self._hits[scope_key]
                self._last_scope_cleanup.pop(scope_key, None)

    def allow(
        self, bucket_key: str, limit: int, now_epoch: int, *, scope: str | None = None
    ) -> tuple[bool, int]:
        cutoff = now_epoch - 60
        scope_key = scope if scope is not None else "__default__"
        scope_cap = self._max_keys_per_scope if scope is not None else self._max_keys
        with self._lock:
            buckets = self._hits.get(scope_key)
            is_new = buckets is None or bucket_key not in buckets
            # Because timestamps are integer seconds, nothing can expire within
            # the same epoch second; gating prunes on now_epoch > last_cleanup
            # avoids repeated O(n) scans when a burst hits a full live table.
            if (
                is_new
                and buckets is not None
                and len(buckets) >= scope_cap
                and now_epoch > self._last_scope_cleanup.get(scope_key, -1)
            ):
                self._last_scope_cleanup[scope_key] = now_epoch
                self._prune_stale_locked(cutoff, scope=scope_key)
                buckets = self._hits.get(scope_key)
            if (
                is_new and self._total_keys >= self._max_keys and now_epoch > self._last_cleanup
            ) or (self._total_keys > 2048 and now_epoch - self._last_cleanup >= 30):
                self._last_cleanup = now_epoch
                self._prune_stale_locked(cutoff)
                buckets = self._hits.get(scope_key)
                is_new = buckets is None or bucket_key not in buckets
            if is_new and (
                (buckets is not None and len(buckets) >= scope_cap)
                or self._total_keys >= self._max_keys
            ):
                # Fail closed per scope (or globally at total memory cap)
                # instead of evicting live rate-limit windows.
                return False, 60
            if buckets is None:
                buckets = {}
                self._hits[scope_key] = buckets
            recent = [stamp for stamp in buckets.get(bucket_key, []) if stamp > cutoff]
            if len(recent) >= limit:
                if is_new:
                    self._total_keys += 1
                buckets[bucket_key] = recent
                retry_after = max(1, 60 - (now_epoch - min(recent)))
                return False, retry_after
            recent.append(now_epoch)
            if is_new:
                self._total_keys += 1
            buckets[bucket_key] = recent
            return True, 0


def _connection_nominated_headers(header_values: list[str]) -> set[str]:
    """Return lowercased header names nominated by ``Connection`` headers (RFC 9110)."""
    nominated: set[str] = set()
    for raw in header_values:
        for token in raw.split(","):
            name = token.strip().lower()
            if name and name != "close" and name != "keep-alive":
                nominated.add(name)
    return nominated


def _read_bounded_upstream_body(
    upstream_response: httpx.Response,
    max_bytes: int,
    deadline: float | None = None,
) -> bytes | None:
    """Stream-read an upstream response up to *max_bytes* without unbounded decompression."""
    if deadline is not None and time.monotonic() > deadline:
        raise httpx.TimeoutException("upstream response deadline exceeded")
    if upstream_response.is_stream_consumed:
        data = upstream_response.content
        return data if len(data) <= max_bytes else None
    encoding = (upstream_response.headers.get("content-encoding") or "").strip().lower()
    buf = bytearray()
    if encoding in ("", "identity"):
        for chunk in upstream_response.iter_raw():
            if deadline is not None and time.monotonic() > deadline:
                raise httpx.TimeoutException("upstream response deadline exceeded")
            if len(buf) + len(chunk) > max_bytes:
                return None
            buf.extend(chunk)
        if deadline is not None and time.monotonic() > deadline:
            raise httpx.TimeoutException("upstream response deadline exceeded")
        return bytes(buf)
    if encoding in ("gzip", "x-gzip", "deflate"):
        decompressor = zlib.decompressobj(zlib.MAX_WBITS | 32)
        raw_bytes = 0
        try:
            for chunk in upstream_response.iter_raw():
                if deadline is not None and time.monotonic() > deadline:
                    raise httpx.TimeoutException("upstream response deadline exceeded")
                if not chunk:
                    continue
                raw_bytes += len(chunk)
                if raw_bytes > max_bytes or decompressor.eof:
                    return None
                remaining = max_bytes - len(buf)
                out = decompressor.decompress(chunk, remaining + 1)
                if (
                    len(buf) + len(out) > max_bytes
                    or decompressor.unconsumed_tail
                    or decompressor.unused_data
                ):
                    return None
                buf.extend(out)
            if deadline is not None and time.monotonic() > deadline:
                raise httpx.TimeoutException("upstream response deadline exceeded")
            tail = decompressor.flush()
            if len(buf) + len(tail) > max_bytes:
                return None
            buf.extend(tail)
        except zlib.error:
            return None
        return bytes(buf)
    return None


async def _aread_bounded_upstream_body(
    upstream_response: httpx.Response,
    max_bytes: int,
    deadline: float | None = None,
) -> bytes | None:
    """Asynchronously stream-read an upstream response up to *max_bytes*."""
    if deadline is not None and time.monotonic() > deadline:
        raise httpx.TimeoutException("upstream response deadline exceeded")
    if upstream_response.is_stream_consumed:
        data = upstream_response.content
        return data if len(data) <= max_bytes else None
    encoding = (upstream_response.headers.get("content-encoding") or "").strip().lower()
    buf = bytearray()
    if encoding in ("", "identity"):
        async for chunk in upstream_response.aiter_raw():
            if deadline is not None and time.monotonic() > deadline:
                raise httpx.TimeoutException("upstream response deadline exceeded")
            if len(buf) + len(chunk) > max_bytes:
                return None
            buf.extend(chunk)
        if deadline is not None and time.monotonic() > deadline:
            raise httpx.TimeoutException("upstream response deadline exceeded")
        return bytes(buf)
    if encoding in ("gzip", "x-gzip", "deflate"):
        decompressor = zlib.decompressobj(zlib.MAX_WBITS | 32)
        raw_bytes = 0
        try:
            async for chunk in upstream_response.aiter_raw():
                if deadline is not None and time.monotonic() > deadline:
                    raise httpx.TimeoutException("upstream response deadline exceeded")
                if not chunk:
                    continue
                raw_bytes += len(chunk)
                if raw_bytes > max_bytes or decompressor.eof:
                    return None
                remaining = max_bytes - len(buf)
                out = decompressor.decompress(chunk, remaining + 1)
                if (
                    len(buf) + len(out) > max_bytes
                    or decompressor.unconsumed_tail
                    or decompressor.unused_data
                ):
                    return None
                buf.extend(out)
            if deadline is not None and time.monotonic() > deadline:
                raise httpx.TimeoutException("upstream response deadline exceeded")
            tail = decompressor.flush()
            if len(buf) + len(tail) > max_bytes:
                return None
            buf.extend(tail)
        except zlib.error:
            return None
        return bytes(buf)
    return None


async def _read_bounded_request_body(request: Request, max_bytes: int) -> tuple[bytes | None, bool]:
    """Stream-read a POST body up to *max_bytes*, returning ``(bytes, too_large)``."""
    raw_len = request.headers.get("content-length")
    if raw_len is not None:
        try:
            if int(raw_len.strip()) > max_bytes:
                return None, True
        except ValueError:
            pass
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > max_bytes:
            return None, True
        buf.extend(chunk)
    return bytes(buf), False


def _extract_wire_rest_path(
    raw_wire_path: str, credential_id: str, root_path: str = ""
) -> str | None:
    """Return the raw wire suffix after ``<root_path>/broker/<credential_id>``."""
    trimmed_root = root_path.rstrip("/")
    rel_path = raw_wire_path
    if trimmed_root and (
        raw_wire_path == trimmed_root or raw_wire_path.startswith(trimmed_root + "/")
    ):
        rel_path = raw_wire_path[len(trimmed_root) :] or "/"
    prefix = f"/broker/{credential_id}"
    if rel_path == prefix:
        return ""
    if rel_path.startswith(prefix + "/"):
        return rel_path[len(prefix) + 1 :]
    return None


def _cors_headers_for(
    origin: str | None, allowed_methods: list[str] | None = None
) -> dict[str, str]:
    headers: dict[str, str] = {"Vary": "Origin"}
    if origin:
        headers["Access-Control-Allow-Origin"] = origin
        headers["Access-Control-Expose-Headers"] = EXPOSED_BROKER_HEADERS
        if allowed_methods is not None:
            headers["Access-Control-Allow-Methods"] = ", ".join(["OPTIONS", *allowed_methods])
            headers["Access-Control-Allow-Headers"] = ALLOWED_CORS_REQUEST_HEADERS
            headers["Access-Control-Max-Age"] = "86400"
    return headers


def _broker_error(
    status_code: int,
    message: str,
    broker_status: str,
    origin: str | None = None,
    extra_headers: dict[str, str] | None = None,
    code: str | None = None,
) -> JSONResponse:
    headers = {
        **_cors_headers_for(origin),
        BROKER_STATUS_HEADER: broker_status,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        **(extra_headers or {}),
    }
    payload: dict[str, str] = {"error": message}
    if code:
        payload["code"] = code
    return JSONResponse(payload, status_code=status_code, headers=headers)


def _atomic_consume_monthly_quota(
    session: Session, credential_id: str, current_month: str
) -> tuple[bool, int]:
    """Atomically increment monthly usage if under cap; returns ``(allowed, remaining)``."""
    stmt = (
        update(BrokerCredential)
        .where(
            BrokerCredential.id == credential_id,
            BrokerCredential.revoked_at.is_(None),
            or_(
                BrokerCredential.usage_month < current_month,
                (BrokerCredential.usage_month == current_month)
                & (BrokerCredential.month_requests < BrokerCredential.monthly_cap),
            ),
        )
        .values(
            month_requests=case(
                (
                    BrokerCredential.usage_month == current_month,
                    BrokerCredential.month_requests + 1,
                ),
                else_=1,
            ),
            usage_month=current_month,
            total_requests=BrokerCredential.total_requests + 1,
        )
    )
    result = session.execute(stmt)
    if result.rowcount != 1:
        session.rollback()
        return False, 0
    row = session.get(BrokerCredential, credential_id, populate_existing=True)
    session.commit()
    if row is None:
        return False, 0
    remaining = max(0, row.monthly_cap - row.month_requests)
    return True, remaining


@dataclass(frozen=True)
class _AdmittedProxyPlan:
    """Validated broker proxy request ready for async upstream streaming."""

    target_url: str
    method: str
    body_bytes: bytes | None
    upstream_headers: dict[str, str]
    expected_host: str
    expected_prefix: str
    auth_type: str
    auth_name: str
    auth_prefix: str
    secret: str
    allowed_methods: list[str]
    cors_origin: str | None
    remaining: int


def build_broker_router(base_url: str) -> APIRouter:
    """Create the FastAPI router for credential broker management and proxying."""
    router = APIRouter()
    ip_minute_limiter = _MinuteRateLimiter(max_keys=4096, max_keys_per_scope=256)
    cred_minute_limiter = _MinuteRateLimiter(max_keys=4096)

    @router.get("/api/broker/credentials")
    def list_broker_credentials(
        request: Request,
        limit: int = Query(default=100, ge=1, le=200),
        offset: int = Query(default=0, ge=0),
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        now_epoch = request.app.state.clock()
        rows = session.scalars(
            select(BrokerCredential)
            .where(BrokerCredential.owner_id == principal.account.id)
            .order_by(
                case((BrokerCredential.revoked_at.is_(None), 0), else_=1),
                BrokerCredential.created_at.desc(),
                BrokerCredential.id.desc(),
            )
            .limit(limit)
            .offset(offset)
        ).all()
        return JSONResponse(
            {"credentials": [broker_credential_json(row, base_url, now_epoch) for row in rows]},
            headers={"Cache-Control": "private, no-store"},
        )

    @router.post("/api/broker/credentials", status_code=201)
    def create_broker_credential(
        body: BrokerCredentialCreate,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        if getattr(request.app.state, "secrets_unprotected", False):
            raise HTTPException(
                503,
                "GEOLIBRE_SECRET_KEYS must be configured before registering brokered credentials",
            )
        # Serialize per-owner registration checks on PostgreSQL so concurrent POSTs
        # cannot overshoot MAX_CREDENTIALS_PER_ACCOUNT.
        session.scalar(
            select(Account.id).where(Account.id == principal.account.id).with_for_update()
        )
        existing_count = (
            session.scalar(
                select(func.count())
                .select_from(BrokerCredential)
                .where(
                    BrokerCredential.owner_id == principal.account.id,
                    BrokerCredential.revoked_at.is_(None),
                )
            )
            or 0
        )
        if existing_count >= MAX_CREDENTIALS_PER_ACCOUNT:
            raise HTTPException(
                422, f"maximum of {MAX_CREDENTIALS_PER_ACCOUNT} active broker credentials reached"
            )

        now_epoch = request.app.state.clock()
        timestamp = iso_ts(now_epoch)
        normalized_url, host, path_prefix = validate_upstream_base_url(body.upstream_base_url)
        auth_name, auth_prefix = validate_auth_config(
            body.auth_type, body.auth_name, body.auth_prefix, body.credential
        )
        origins = validate_allowed_origins(body.allowed_origins)
        methods = validate_allowed_methods(body.allowed_methods)
        expires_at = validate_expiry(body.expires_at, now_epoch)
        name = body.name.strip()
        if not name:
            raise HTTPException(422, "name must not be blank")

        row = BrokerCredential(
            id=f"{BROKER_ID_PREFIX}{secrets.token_urlsafe(16)}",
            owner_id=principal.account.id,
            name=name,
            upstream_base_url=normalized_url,
            upstream_host=host,
            upstream_path_prefix=path_prefix,
            auth_type=body.auth_type,
            auth_name=auth_name,
            auth_prefix=auth_prefix,
            encrypted_secret=body.credential,
            allowed_origins=json.dumps(origins),
            allowed_methods=json.dumps(methods),
            rate_limit_per_minute=body.rate_limit_per_minute,
            monthly_cap=body.monthly_cap,
            usage_month=_current_month(now_epoch),
            month_requests=0,
            total_requests=0,
            expires_at=expires_at,
            revoked_at=None,
            created_at=timestamp,
            updated_at=timestamp,
        )
        session.add(row)
        session.commit()
        session.refresh(row)
        return JSONResponse(
            broker_credential_json(row, base_url, now_epoch),
            status_code=201,
            headers={"Cache-Control": "private, no-store"},
        )

    @router.get("/api/broker/credentials/{credential_id}")
    def get_broker_credential(
        credential_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        row = session.scalar(
            select(BrokerCredential).where(
                BrokerCredential.id == credential_id,
                BrokerCredential.owner_id == principal.account.id,
            )
        )
        if row is None:
            raise HTTPException(404, "broker credential not found")
        return JSONResponse(
            broker_credential_json(row, base_url, request.app.state.clock()),
            headers={"Cache-Control": "private, no-store"},
        )

    @router.patch("/api/broker/credentials/{credential_id}")
    def update_broker_credential(
        credential_id: str,
        body: BrokerCredentialUpdate,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        row = session.scalar(
            select(BrokerCredential).where(
                BrokerCredential.id == credential_id,
                BrokerCredential.owner_id == principal.account.id,
            )
        )
        if row is None:
            raise HTTPException(404, "broker credential not found")
        if row.revoked_at is not None:
            raise HTTPException(409, "revoked broker credentials cannot be updated")

        now_epoch = request.app.state.clock()
        updates: dict[str, object] = {"updated_at": iso_ts(now_epoch)}
        if body.name is not None:
            name = body.name.strip()
            if not name:
                raise HTTPException(422, "name must not be blank")
            updates["name"] = name
        if body.credential is not None:
            if getattr(request.app.state, "secrets_unprotected", False):
                raise HTTPException(
                    503,
                    "GEOLIBRE_SECRET_KEYS must be configured before updating brokered credentials",
                )
            validate_auth_config(
                row.auth_type,  # type: ignore[arg-type]
                row.auth_name,
                row.auth_prefix,
                body.credential,
            )
            updates["encrypted_secret"] = body.credential
        if body.allowed_origins is not None:
            updates["allowed_origins"] = json.dumps(validate_allowed_origins(body.allowed_origins))
        if body.allowed_methods is not None:
            updates["allowed_methods"] = json.dumps(validate_allowed_methods(body.allowed_methods))
        if body.rate_limit_per_minute is not None:
            updates["rate_limit_per_minute"] = body.rate_limit_per_minute
        if body.monthly_cap is not None:
            updates["monthly_cap"] = body.monthly_cap
        if body.clear_expiry:
            updates["expires_at"] = None
        elif body.expires_at is not None:
            updates["expires_at"] = validate_expiry(body.expires_at, now_epoch)

        result = session.execute(
            update(BrokerCredential)
            .where(
                BrokerCredential.id == credential_id,
                BrokerCredential.owner_id == principal.account.id,
                BrokerCredential.revoked_at.is_(None),
            )
            .values(**updates)
        )
        if result.rowcount != 1:
            session.rollback()
            raise HTTPException(409, "revoked broker credentials cannot be updated")
        session.commit()
        refreshed = session.get(BrokerCredential, credential_id, populate_existing=True)
        if refreshed is None:
            raise HTTPException(404, "broker credential not found")
        return JSONResponse(
            broker_credential_json(refreshed, base_url, now_epoch),
            headers={"Cache-Control": "private, no-store"},
        )

    @router.delete("/api/broker/credentials/{credential_id}")
    def revoke_broker_credential(
        credential_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        row = session.scalar(
            select(BrokerCredential).where(
                BrokerCredential.id == credential_id,
                BrokerCredential.owner_id == principal.account.id,
            )
        )
        if row is None:
            raise HTTPException(404, "broker credential not found")
        now_epoch = request.app.state.clock()
        if row.revoked_at is None:
            timestamp = iso_ts(now_epoch)
            row.revoked_at = timestamp
            row.updated_at = timestamp
            row.encrypted_secret = None
            session.commit()
            session.refresh(row)
        return JSONResponse(
            broker_credential_json(row, base_url, now_epoch),
            headers={"Cache-Control": "private, no-store"},
        )

    def _admit_proxy_request(
        credential_id: str,
        request: Request,
        body_bytes: bytes | None,
        body_too_large: bool,
    ) -> Response | _AdmittedProxyPlan:
        now_epoch = request.app.state.clock()
        with request.app.state.session_factory() as session:
            row = session.get(BrokerCredential, credential_id)
            if row is None:
                return _broker_error(404, "broker credential not found", "not-found")

            allowed_origins: list[str] = json.loads(row.allowed_origins)
            allowed_methods: list[str] = json.loads(row.allowed_methods)
            caller_origin = extract_caller_origin(request)
            origin_allowed = caller_origin is not None and caller_origin in allowed_origins
            cors_origin = caller_origin if origin_allowed else None

            if request.method == "OPTIONS":
                if not origin_allowed:
                    return _broker_error(403, "origin not allowed", "origin-denied", origin=None)
                return Response(
                    status_code=204, headers=_cors_headers_for(cors_origin, allowed_methods)
                )

            if not origin_allowed:
                return _broker_error(403, "origin not allowed by broker policy", "origin-denied")

            if row.revoked_at is not None or not row.encrypted_secret:
                return _broker_error(
                    403, "broker credential has been revoked", "revoked", origin=cors_origin
                )

            if row.expires_at is not None:
                try:
                    if int(_parse_iso_utc(row.expires_at).timestamp()) <= now_epoch:
                        return _broker_error(
                            403, "broker credential has expired", "expired", origin=cors_origin
                        )
                except ValueError:
                    return _broker_error(
                        403, "broker credential has expired", "expired", origin=cors_origin
                    )

            if request.method not in allowed_methods:
                return _broker_error(
                    405,
                    "method not allowed by broker policy",
                    "method-denied",
                    origin=cors_origin,
                    extra_headers={"Allow": ", ".join(allowed_methods)},
                )

            raw_path_bytes = request.scope.get("raw_path")
            raw_wire_path = (
                raw_path_bytes.decode("latin-1")
                if isinstance(raw_path_bytes, (bytes, bytearray))
                else request.url.path
            )
            if sanitize_broker_path(raw_wire_path) is None:
                return _broker_error(
                    400, "invalid broker request path", "bad-request", origin=cors_origin
                )
            wire_rest_path = _extract_wire_rest_path(
                raw_wire_path, credential_id, str(request.scope.get("root_path") or "")
            )
            if wire_rest_path is None:
                return _broker_error(
                    400, "invalid broker request path", "bad-request", origin=cors_origin
                )
            # Validate path joining before quota admission so bad paths never spend quota.
            if (
                build_upstream_target_url(
                    base_url=row.upstream_base_url,
                    expected_host=row.upstream_host,
                    expected_prefix=row.upstream_path_prefix,
                    rest_path=wire_rest_path,
                    raw_query=request.url.query,
                    auth_type="header",
                    auth_name=row.auth_name,
                    auth_prefix="",
                    secret="check",
                )
                is None
            ):
                return _broker_error(
                    400, "invalid broker request path", "bad-request", origin=cors_origin
                )

            if request.method == "POST" and (
                body_too_large
                or (body_bytes is not None and len(body_bytes) > MAX_PROXY_REQUEST_BODY_BYTES)
            ):
                return _broker_error(
                    413,
                    "request body exceeds broker limit",
                    "payload-too-large",
                    origin=cors_origin,
                )

            peer_ip = client_ip(request)
            if peer_ip is not None:
                per_ip_limit = (
                    max(2, row.rate_limit_per_minute // 2)
                    if row.rate_limit_per_minute >= 4
                    else row.rate_limit_per_minute
                )
                ip_allowed, ip_retry = ip_minute_limiter.allow(
                    f"ip:{client_rate_limit_key(peer_ip)}:{row.id}",
                    per_ip_limit,
                    now_epoch,
                    scope=f"cred-ip:{row.id}",
                )
                if not ip_allowed:
                    return _broker_error(
                        429,
                        "broker rate limit exceeded",
                        "rate-limited",
                        origin=cors_origin,
                        extra_headers={"Retry-After": str(ip_retry)},
                        code="rate_limited",
                    )

            allowed_rate, retry_after = cred_minute_limiter.allow(
                f"cred:{row.id}",
                row.rate_limit_per_minute,
                now_epoch,
            )
            if not allowed_rate:
                return _broker_error(
                    429,
                    "broker rate limit exceeded",
                    "rate-limited",
                    origin=cors_origin,
                    extra_headers={"Retry-After": str(retry_after)},
                    code="rate_limited",
                )

            current_month = _current_month(now_epoch)
            quota_ok, remaining = _atomic_consume_monthly_quota(session, row.id, current_month)
            if not quota_ok:
                latest = session.get(BrokerCredential, row.id, populate_existing=True)
                if latest is None:
                    return _broker_error(
                        404, "broker credential not found", "not-found", origin=cors_origin
                    )
                if latest.revoked_at is not None or not latest.encrypted_secret:
                    return _broker_error(
                        403,
                        "broker credential has been revoked",
                        "revoked",
                        origin=cors_origin,
                    )
                return _broker_error(
                    429,
                    "monthly request cap reached for this brokered credential",
                    "cap-reached",
                    origin=cors_origin,
                    extra_headers={BROKER_REMAINING_HEADER: "0"},
                    code="cap_reached",
                )

            # Capture one consistent snapshot after quota admission so initial URL and
            # any redirect hops always use the same credential secret.
            auth_type = row.auth_type
            auth_name = row.auth_name
            auth_prefix = row.auth_prefix
            secret = row.encrypted_secret
            expected_host = row.upstream_host
            expected_prefix = row.upstream_path_prefix
            upstream_base_url = row.upstream_base_url

        if not secret:
            return _broker_error(
                403, "broker credential has been revoked", "revoked", origin=cors_origin
            )
        target_url = build_upstream_target_url(
            base_url=upstream_base_url,
            expected_host=expected_host,
            expected_prefix=expected_prefix,
            rest_path=wire_rest_path,
            raw_query=request.url.query,
            auth_type=auth_type,
            auth_name=auth_name,
            auth_prefix=auth_prefix,
            secret=secret,
        )
        if target_url is None:
            return _broker_error(
                400, "invalid broker request path", "bad-request", origin=cors_origin
            )

        req_hop_by_hop = _connection_nominated_headers(request.headers.getlist("connection"))
        upstream_headers: dict[str, str] = {"accept-encoding": "identity"}
        for header_name in SAFE_FORWARD_REQUEST_HEADERS:
            if header_name in req_hop_by_hop:
                continue
            header_value = request.headers.get(header_name)
            if header_value:
                upstream_headers[header_name] = header_value
        if request.method == "POST" and "content-type" not in req_hop_by_hop:
            content_type = request.headers.get("content-type")
            if content_type:
                upstream_headers["content-type"] = content_type
        if auth_type == "header":
            upstream_headers[auth_name] = f"{auth_prefix}{secret}"

        return _AdmittedProxyPlan(
            target_url=target_url,
            method=request.method,
            body_bytes=body_bytes if request.method == "POST" else None,
            upstream_headers=upstream_headers,
            expected_host=expected_host,
            expected_prefix=expected_prefix,
            auth_type=auth_type,
            auth_name=auth_name,
            auth_prefix=auth_prefix,
            secret=secret,
            allowed_methods=allowed_methods,
            cors_origin=cors_origin,
            remaining=remaining,
        )

    async def _execute_proxy_async(request: Request, plan: _AdmittedProxyPlan) -> Response:
        http_client: httpx.AsyncClient = request.app.state.broker_http
        current_url = plan.target_url
        current_method = plan.method
        current_body = plan.body_bytes
        upstream_headers = dict(plan.upstream_headers)
        cors_origin = plan.cors_origin

        deadline = time.monotonic() + UPSTREAM_TOTAL_DEADLINE_SECONDS
        token = _in_broker_outbound.set(True)
        try:
            with outbound_deadline(deadline):
                for _hop in range(MAX_REDIRECT_HOPS + 1):
                    remaining_timeout = deadline - time.monotonic()
                    if remaining_timeout <= 0:
                        raise httpx.TimeoutException("upstream request deadline exceeded")
                    hop_timeout = min(UPSTREAM_TIMEOUT_SECONDS, max(0.1, remaining_timeout))
                    async with http_client.stream(
                        current_method,
                        current_url,
                        headers=upstream_headers,
                        content=current_body,
                        follow_redirects=False,
                        timeout=hop_timeout,
                    ) as upstream_response:
                        if time.monotonic() > deadline:
                            raise httpx.TimeoutException("upstream response deadline exceeded")
                        if upstream_response.status_code not in REDIRECT_STATUSES:
                            body_out: bytes | None = None
                            if current_method != "HEAD":
                                body_out = await _aread_bounded_upstream_body(
                                    upstream_response,
                                    MAX_PROXY_RESPONSE_BODY_BYTES,
                                    deadline=deadline,
                                )
                                if body_out is None:
                                    return _broker_error(
                                        502,
                                        "upstream response too large",
                                        "upstream-error",
                                        origin=cors_origin,
                                    )
                            resp_hop_by_hop = _connection_nominated_headers(
                                upstream_response.headers.get_list("connection")
                            )
                            response_headers = _cors_headers_for(cors_origin)
                            for key, value in upstream_response.headers.items():
                                lower_key = key.lower()
                                if (
                                    lower_key in STRIPPED_UPSTREAM_RESPONSE_HEADERS
                                    or lower_key in resp_hop_by_hop
                                ):
                                    continue
                                response_headers[key] = value
                            response_headers["Cache-Control"] = "private, no-store"
                            response_headers["X-Content-Type-Options"] = "nosniff"
                            response_headers["Content-Security-Policy"] = "sandbox"
                            response_headers[BROKER_REMAINING_HEADER] = str(plan.remaining)
                            resp = Response(
                                content=body_out,
                                status_code=upstream_response.status_code,
                                headers=response_headers,
                            )
                            if current_method == "HEAD" and "content-length" in resp.headers:
                                del resp.headers["content-length"]
                            return resp

                        location = upstream_response.headers.get("location")
                        status_code = upstream_response.status_code

                    if not location:
                        return _broker_error(
                            502,
                            "upstream redirect missing location",
                            "redirect-blocked",
                            origin=cors_origin,
                        )
                    next_url = urljoin(current_url, location)
                    if not is_allowed_upstream_url(
                        next_url, plan.expected_host, plan.expected_prefix
                    ):
                        return _broker_error(
                            502,
                            "upstream redirect outside allowlisted host or prefix",
                            "redirect-blocked",
                            origin=cors_origin,
                        )
                    if plan.auth_type == "query":
                        parsed_next = urlsplit(next_url)
                        host_netloc = (
                            f"[{plan.expected_host}]"
                            if ":" in plan.expected_host
                            else plan.expected_host
                        )
                        next_url = urlunsplit(
                            (
                                parsed_next.scheme,
                                host_netloc,
                                parsed_next.path,
                                _merge_query_params(
                                    parsed_next.query,
                                    plan.auth_name,
                                    f"{plan.auth_prefix}{plan.secret}",
                                ),
                                "",
                            )
                        )
                    if status_code in (301, 302, 303) and current_method == "POST":
                        if "GET" not in plan.allowed_methods:
                            return _broker_error(
                                405,
                                "redirected GET method not allowed by broker policy",
                                "method-denied",
                                origin=cors_origin,
                                extra_headers={"Allow": ", ".join(plan.allowed_methods)},
                            )
                        current_method = "GET"
                        current_body = None
                        upstream_headers.pop("content-type", None)
                    current_url = next_url
                return _broker_error(
                    502, "too many upstream redirects", "redirect-blocked", origin=cors_origin
                )
        except httpx.PoolTimeout:
            return _broker_error(
                502, "upstream service unreachable", "upstream-error", origin=cors_origin
            )
        except httpx.TimeoutException:
            return _broker_error(
                504, "upstream service timed out", "upstream-timeout", origin=cors_origin
            )
        except httpx.HTTPError:
            return _broker_error(
                502, "upstream service unreachable", "upstream-error", origin=cors_origin
            )
        finally:
            _in_broker_outbound.reset(token)

    async def _proxy_request(credential_suffix: str, request: Request) -> Response:
        credential_id = f"{BROKER_ID_PREFIX}{credential_suffix}"
        if request.method == "POST":
            body_bytes, body_too_large = await _read_bounded_request_body(
                request, MAX_PROXY_REQUEST_BODY_BYTES
            )
        else:
            body_bytes, body_too_large = None, False
        plan_or_response = await run_in_threadpool(
            _admit_proxy_request, credential_id, request, body_bytes, body_too_large
        )
        if isinstance(plan_or_response, Response):
            return plan_or_response
        return await _execute_proxy_async(request, plan_or_response)

    @router.api_route(
        f"/broker/{BROKER_ID_PREFIX}{{credential_suffix}}",
        methods=["OPTIONS", "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
        include_in_schema=False,
    )
    async def proxy_broker_root(
        credential_suffix: str,
        request: Request,
    ):
        return await _proxy_request(credential_suffix, request)

    @router.api_route(
        f"/broker/{BROKER_ID_PREFIX}{{credential_suffix}}/{{rest_path:path}}",
        methods=["OPTIONS", "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
        include_in_schema=False,
    )
    async def proxy_broker_path(
        credential_suffix: str,
        rest_path: str,  # noqa: ARG001
        request: Request,
    ):
        return await _proxy_request(credential_suffix, request)

    return router
