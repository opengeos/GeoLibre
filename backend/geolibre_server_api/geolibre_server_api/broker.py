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

import ipaddress
import json
import re
import secrets
import threading
from datetime import UTC, datetime
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import case, or_, select, update
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from geolibre_server_api.auth import AuthPrincipal, get_session, iso_ts, require_scope
from geolibre_server_api.broker_models import BrokerCredential
from geolibre_server_api.egress import _internal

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
        "access-control-allow-origin",
        "access-control-allow-credentials",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-expose-headers",
        "vary",
    }
)
PRIVATE_HOST_SUFFIXES = (".localhost", ".local", ".internal", ".intranet", ".home.arpa")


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


def sanitize_broker_path(pathname: str) -> str | None:
    """Reject traversal, backslashes, encoded slashes/dots, and control chars."""
    if not pathname.startswith("/"):
        return None
    lower = pathname.lower()
    if (
        "\\" in pathname
        or "\x00" in pathname
        or "\r" in pathname
        or "\n" in pathname
        or "%2e" in lower
        or "%2f" in lower
        or "%5c" in lower
        or "%00" in lower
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
    except ValueError as exc:
        raise HTTPException(422, "upstreamBaseUrl must be a valid HTTPS URL") from exc
    if parsed.scheme != "https":
        raise HTTPException(422, "upstreamBaseUrl must use https://")
    if parsed.username or parsed.password:
        raise HTTPException(422, "upstreamBaseUrl must not contain embedded credentials")
    if parsed.port is not None:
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
    normalized_url = urlunsplit(("https", hostname, sanitized_path, "", ""))
    return normalized_url, hostname, sanitized_path


def validate_origin(raw: str) -> str:
    """Validate a single exact browser origin (scheme + host + optional port)."""
    value = raw.strip()
    try:
        parsed = urlsplit(value)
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
        pass
    elif parsed.scheme == "http" and hostname in ("localhost", "127.0.0.1", "::1"):
        pass
    else:
        raise HTTPException(
            422, f"allowedOrigins must use https:// (or http://localhost for development): {raw!r}"
        )
    host_part = f"[{hostname}]" if ":" in hostname else hostname
    port_part = f":{parsed.port}" if parsed.port is not None else ""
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
    except ValueError:
        return False
    if parsed.scheme != "https" or parsed.port is not None:
        return False
    if parsed.username or parsed.password:
        return False
    if (parsed.hostname or "").lower() != expected_host:
        return False
    sanitized = sanitize_broker_path(parsed.path or "/")
    if sanitized is None:
        return False
    return path_matches_prefix(sanitized, expected_prefix)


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

    query_pairs = parse_qsl(raw_query, keep_blank_values=True)
    if auth_type == "query":
        query_pairs = [(k, v) for k, v in query_pairs if k != auth_name]
        query_pairs.append((auth_name, f"{auth_prefix}{secret}"))
    encoded_query = urlencode(query_pairs, doseq=True)

    target = urlunsplit(("https", expected_host, joined_path, encoded_query, ""))
    if not is_allowed_upstream_url(target, expected_host, expected_prefix):
        return None
    # Verify base_url agreement (host & prefix).
    if urlsplit(base_url).hostname != expected_host:
        return None
    return target


def extract_caller_origin(request: Request) -> str | None:
    """Extract normalized caller origin from Origin header, falling back to Referer."""
    origin_header = (request.headers.get("origin") or "").strip()
    if origin_header and origin_header.lower() != "null":
        try:
            return validate_origin(origin_header)
        except HTTPException:
            return None
    referer_header = (request.headers.get("referer") or "").strip()
    if referer_header:
        try:
            parsed = urlsplit(referer_header)
            if parsed.scheme in ("http", "https") and parsed.hostname:
                host = parsed.hostname.lower()
                host_part = f"[{host}]" if ":" in host else host
                port_part = f":{parsed.port}" if parsed.port is not None else ""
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
    """Thread-safe per-credential 60-second sliding-window rate limiter."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._hits: dict[str, list[int]] = {}

    def allow(self, credential_id: str, limit: int, now_epoch: int) -> tuple[bool, int]:
        cutoff = now_epoch - 60
        with self._lock:
            if len(self._hits) > 2048:
                for stale in [k for k, v in self._hits.items() if not v or v[-1] <= cutoff]:
                    del self._hits[stale]
            recent = [stamp for stamp in self._hits.get(credential_id, []) if stamp > cutoff]
            if len(recent) >= limit:
                self._hits[credential_id] = recent
                retry_after = max(1, 60 - (now_epoch - recent[0]))
                return False, retry_after
            recent.append(now_epoch)
            self._hits[credential_id] = recent
            return True, 0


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
                BrokerCredential.usage_month != current_month,
                BrokerCredential.month_requests < BrokerCredential.monthly_cap,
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
    row = session.get(BrokerCredential, credential_id)
    session.commit()
    if row is None:
        return False, 0
    remaining = max(0, row.monthly_cap - row.month_requests)
    return True, remaining


def build_broker_router(base_url: str) -> APIRouter:
    """Create the FastAPI router for credential broker management and proxying."""
    router = APIRouter()
    minute_limiter = _MinuteRateLimiter()

    @router.get("/api/broker/credentials")
    def list_broker_credentials(
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("read:projects")),
        session: Session = Depends(get_session),
    ):
        now_epoch = request.app.state.clock()
        rows = session.scalars(
            select(BrokerCredential)
            .where(BrokerCredential.owner_id == principal.account.id)
            .order_by(BrokerCredential.created_at.desc())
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
        existing_count = session.scalars(
            select(BrokerCredential.id).where(
                BrokerCredential.owner_id == principal.account.id,
                BrokerCredential.revoked_at.is_(None),
            )
        ).all()
        if len(existing_count) >= MAX_CREDENTIALS_PER_ACCOUNT:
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
        if body.name is not None:
            name = body.name.strip()
            if not name:
                raise HTTPException(422, "name must not be blank")
            row.name = name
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
            row.encrypted_secret = body.credential
        if body.allowed_origins is not None:
            row.allowed_origins = json.dumps(validate_allowed_origins(body.allowed_origins))
        if body.allowed_methods is not None:
            row.allowed_methods = json.dumps(validate_allowed_methods(body.allowed_methods))
        if body.rate_limit_per_minute is not None:
            row.rate_limit_per_minute = body.rate_limit_per_minute
        if body.monthly_cap is not None:
            row.monthly_cap = body.monthly_cap
        if body.clear_expiry:
            row.expires_at = None
        elif body.expires_at is not None:
            row.expires_at = validate_expiry(body.expires_at, now_epoch)
        row.updated_at = iso_ts(now_epoch)
        session.commit()
        session.refresh(row)
        return JSONResponse(
            broker_credential_json(row, base_url, now_epoch),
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

    def _handle_proxy(
        credential_id: str,
        rest_path: str,
        request: Request,
        body_bytes: bytes | None,
    ) -> Response:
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
                if not origin_allowed or row.revoked_at is not None:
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

            target_url = build_upstream_target_url(
                base_url=row.upstream_base_url,
                expected_host=row.upstream_host,
                expected_prefix=row.upstream_path_prefix,
                rest_path=rest_path,
                raw_query=request.url.query,
                auth_type=row.auth_type,
                auth_name=row.auth_name,
                auth_prefix=row.auth_prefix,
                secret=row.encrypted_secret,
            )
            if target_url is None:
                return _broker_error(
                    400, "invalid broker request path", "bad-request", origin=cors_origin
                )

            allowed_rate, retry_after = minute_limiter.allow(
                row.id, row.rate_limit_per_minute, now_epoch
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
                return _broker_error(
                    429,
                    "monthly request cap reached for this brokered credential",
                    "cap-reached",
                    origin=cors_origin,
                    extra_headers={BROKER_REMAINING_HEADER: "0"},
                    code="cap_reached",
                )

            auth_type = row.auth_type
            auth_name = row.auth_name
            auth_prefix = row.auth_prefix
            secret = row.encrypted_secret
            expected_host = row.upstream_host
            expected_prefix = row.upstream_path_prefix

        upstream_headers: dict[str, str] = {}
        for header_name in SAFE_FORWARD_REQUEST_HEADERS:
            header_value = request.headers.get(header_name)
            if header_value:
                upstream_headers[header_name] = header_value
        if request.method == "POST":
            content_type = request.headers.get("content-type")
            if content_type:
                upstream_headers["content-type"] = content_type
        if auth_type == "header":
            upstream_headers[auth_name] = f"{auth_prefix}{secret}"

        if request.method == "POST" and body_bytes is not None:
            if len(body_bytes) > MAX_PROXY_REQUEST_BODY_BYTES:
                return _broker_error(
                    413,
                    "request body exceeds broker limit",
                    "payload-too-large",
                    origin=cors_origin,
                )

        http_client: httpx.Client = request.app.state.broker_http
        current_url = target_url
        current_method = request.method
        current_body = body_bytes if request.method == "POST" else None

        try:
            for _hop in range(MAX_REDIRECT_HOPS + 1):
                upstream_response = http_client.request(
                    current_method,
                    current_url,
                    headers=upstream_headers,
                    content=current_body,
                    follow_redirects=False,
                    timeout=UPSTREAM_TIMEOUT_SECONDS,
                )
                if upstream_response.status_code not in REDIRECT_STATUSES:
                    if len(upstream_response.content) > MAX_PROXY_RESPONSE_BODY_BYTES:
                        return _broker_error(
                            502, "upstream response too large", "upstream-error", origin=cors_origin
                        )
                    response_headers = _cors_headers_for(cors_origin)
                    for key, value in upstream_response.headers.items():
                        if key.lower() in STRIPPED_UPSTREAM_RESPONSE_HEADERS:
                            continue
                        response_headers[key] = value
                    response_headers[BROKER_REMAINING_HEADER] = str(remaining)
                    return Response(
                        content=upstream_response.content if current_method != "HEAD" else b"",
                        status_code=upstream_response.status_code,
                        headers=response_headers,
                    )

                location = upstream_response.headers.get("location")
                if not location:
                    return _broker_error(
                        502,
                        "upstream redirect missing location",
                        "redirect-blocked",
                        origin=cors_origin,
                    )
                next_url = urljoin(current_url, location)
                if not is_allowed_upstream_url(next_url, expected_host, expected_prefix):
                    return _broker_error(
                        502,
                        "upstream redirect outside allowlisted host or prefix",
                        "redirect-blocked",
                        origin=cors_origin,
                    )
                if auth_type == "query":
                    parsed_next = urlsplit(next_url)
                    pairs = [
                        (k, v)
                        for k, v in parse_qsl(parsed_next.query, keep_blank_values=True)
                        if k != auth_name
                    ]
                    pairs.append((auth_name, f"{auth_prefix}{secret}"))
                    next_url = urlunsplit(
                        (
                            parsed_next.scheme,
                            parsed_next.netloc,
                            parsed_next.path,
                            urlencode(pairs, doseq=True),
                            "",
                        )
                    )
                if upstream_response.status_code == 303 and current_method == "POST":
                    current_method = "GET"
                    current_body = None
                    upstream_headers.pop("content-type", None)
                current_url = next_url
            return _broker_error(
                502, "too many upstream redirects", "redirect-blocked", origin=cors_origin
            )
        except httpx.HTTPError:
            return _broker_error(
                502, "upstream service unreachable", "upstream-error", origin=cors_origin
            )

    @router.api_route(
        "/broker/{credential_id}",
        methods=["OPTIONS", "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
        include_in_schema=False,
    )
    async def proxy_broker_root(
        credential_id: str,
        request: Request,
    ):
        body_bytes = await request.body() if request.method == "POST" else None
        return await run_in_threadpool(_handle_proxy, credential_id, "", request, body_bytes)

    @router.api_route(
        "/broker/{credential_id}/{rest_path:path}",
        methods=["OPTIONS", "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
        include_in_schema=False,
    )
    async def proxy_broker_path(
        credential_id: str,
        rest_path: str,
        request: Request,
    ):
        body_bytes = await request.body() if request.method == "POST" else None
        return await run_in_threadpool(_handle_proxy, credential_id, rest_path, request, body_bytes)

    return router
