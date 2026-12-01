"""Authenticated caller identity for server-enforced access control (issue #1675).

Two authentication modes are supported:

1. **Signed JWT mode** (when ``GEOLIBRE_IDENTITY_JWT_SECRET`` is set):
   The caller presents an HS256-signed JWT in ``X-GeoLibre-Identity-Token``.
   Signature, ``alg``, ``exp`` (required), optional ``nbf``, and optional
   ``iss`` / ``aud`` claims are verified using constant-time HMAC-SHA256.
   Unsigned ``X-GeoLibre-User`` / ``X-GeoLibre-Roles`` headers are ignored so
   clients cannot bypass token verification.

2. **Trusted reverse-proxy header mode** (when ``GEOLIBRE_IDENTITY_JWT_SECRET``
   is unset and ``GEOLIBRE_TRUST_IDENTITY_HEADERS=1`` is explicitly enabled):
   An authenticating proxy or gateway strips untrusted client headers (see
   ``docker/nginx.conf`` and ``GEOLIBRE_TRUSTED_USER_HEADER`` /
   ``GEOLIBRE_TRUSTED_ROLES_HEADER``) and injects ``X-GeoLibre-User`` and
   optionally ``X-GeoLibre-Roles`` (comma-separated role names). When neither
   mode is configured, unsigned headers are ignored (fail closed).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import os
import time
from contextvars import ContextVar, Token
from dataclasses import dataclass
from typing import Any, Mapping

from fastapi import HTTPException

_IDENTITY_JWT_SECRET_ENV = "GEOLIBRE_IDENTITY_JWT_SECRET"
_IDENTITY_JWT_ISSUER_ENV = "GEOLIBRE_IDENTITY_JWT_ISSUER"
_IDENTITY_JWT_AUDIENCE_ENV = "GEOLIBRE_IDENTITY_JWT_AUDIENCE"
_TRUST_IDENTITY_HEADERS_ENV = "GEOLIBRE_TRUST_IDENTITY_HEADERS"

_MAX_USER_LENGTH = 255
_MAX_ROLE_LENGTH = 64
_MAX_ROLES = 32


def is_trusted_header_mode_enabled() -> bool:
    """Return True when trusted reverse-proxy identity headers are explicitly opted in."""
    return os.environ.get(_TRUST_IDENTITY_HEADERS_ENV, "").strip().lower() in {
        "1",
        "true",
        "yes",
    }


@dataclass(frozen=True)
class CallerIdentity:
    """Verified identity and roles of the caller for the current request."""

    user: str
    roles: frozenset[str] = frozenset()
    source: str = "header"

    def has_any_role(self, target_roles: frozenset[str] | set[str] | tuple[str, ...]) -> bool:
        """Return True when the caller holds at least one role in *target_roles*."""
        if not target_roles or not self.roles:
            return False
        normalized = {role.strip().lower() for role in target_roles if role and role.strip()}
        return bool(self.roles & normalized)


_CURRENT_CALLER: ContextVar[CallerIdentity | None] = ContextVar("geolibre_caller", default=None)


def get_current_caller() -> CallerIdentity | None:
    """Return the authenticated caller for the active request, or None."""
    return _CURRENT_CALLER.get()


def set_current_caller(caller: CallerIdentity | None) -> Token[CallerIdentity | None]:
    """Bind *caller* to the active execution context."""
    return _CURRENT_CALLER.set(caller)


def reset_current_caller(token: Token[CallerIdentity | None]) -> None:
    """Restore the previous caller context binding."""
    _CURRENT_CALLER.reset(token)


def _validate_user_string(raw: Any, label: str, *, allow_strip: bool = True) -> str:
    if not isinstance(raw, str):
        raise HTTPException(status_code=400, detail=f"Invalid {label}: expected string.")
    if allow_strip:
        cleaned = raw.strip()
    else:
        if raw != raw.strip():
            raise HTTPException(
                status_code=400,
                detail=f"Invalid {label}: must not have leading or trailing whitespace.",
            )
        cleaned = raw
    if (
        not cleaned
        or len(cleaned) > _MAX_USER_LENGTH
        or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned)
    ):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid {label}: must be 1-{_MAX_USER_LENGTH} printable characters.",
        )
    return cleaned


def _is_valid_jwt_timestamp(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    if isinstance(value, float):
        return math.isfinite(value)
    return False


def _normalize_roles(raw_roles: Any, label: str) -> frozenset[str]:
    if raw_roles is None:
        return frozenset()
    if isinstance(raw_roles, str):
        parts = [part.strip() for part in raw_roles.split(",") if part.strip()]
    elif isinstance(raw_roles, list):
        parts = []
        for item in raw_roles:
            if not isinstance(item, str):
                raise HTTPException(
                    status_code=400, detail=f"Invalid {label}: roles must be strings."
                )
            stripped = item.strip()
            if stripped:
                parts.append(stripped)
    else:
        raise HTTPException(status_code=400, detail=f"Invalid {label}: unexpected roles format.")

    if len(parts) > _MAX_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid {label}: too many roles.")

    normalized: set[str] = set()
    for role in parts:
        if len(role) > _MAX_ROLE_LENGTH or any(ord(ch) < 32 or ord(ch) == 127 for ch in role):
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Invalid {label}: role names must be printable and "
                    f"<= {_MAX_ROLE_LENGTH} chars."
                ),
            )
        normalized.add(role.lower())
    return frozenset(normalized)


def _b64url_decode(segment: str) -> bytes:
    if not segment or any(ch.isspace() for ch in segment):
        raise ValueError("empty or whitespace base64url segment")
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def verify_identity_jwt(
    token: str,
    secret: str,
    *,
    now: float | None = None,
    issuer: str | None = None,
    audience: str | None = None,
) -> CallerIdentity:
    """Verify an HS256-signed caller identity JWT and extract user and roles.

    Raises:
        HTTPException: HTTP 401 if the token is malformed, unsigned, expired,
            or fails signature/issuer/audience verification.
    """
    cleaned = token.strip()
    parts = cleaned.split(".")
    if len(parts) != 3:
        raise HTTPException(status_code=401, detail="Invalid caller identity token.")

    header_b64, payload_b64, sig_b64 = parts
    try:
        header = json.loads(_b64url_decode(header_b64).decode("utf-8"))
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        signature = _b64url_decode(sig_b64)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=401, detail="Invalid caller identity token.") from exc

    if not isinstance(header, dict) or header.get("alg") != "HS256":
        raise HTTPException(status_code=401, detail="Unsupported caller identity token algorithm.")
    if "crit" in header:
        raise HTTPException(status_code=401, detail="Unsupported caller identity token header.")
    if not isinstance(payload, dict):
        raise HTTPException(status_code=401, detail="Invalid caller identity token payload.")

    signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
    expected_sig = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    if not hmac.compare_digest(signature, expected_sig):
        raise HTTPException(status_code=401, detail="Invalid caller identity token signature.")

    current_time = time.time() if now is None else now
    exp = payload.get("exp")
    if not _is_valid_jwt_timestamp(exp):
        raise HTTPException(status_code=401, detail="Caller identity token is missing exp.")
    if current_time >= exp:
        raise HTTPException(status_code=401, detail="Caller identity token has expired.")

    if "nbf" in payload:
        nbf = payload["nbf"]
        if not _is_valid_jwt_timestamp(nbf):
            raise HTTPException(status_code=401, detail="Caller identity token has invalid nbf.")
        if current_time < nbf:
            raise HTTPException(status_code=401, detail="Caller identity token is not yet valid.")

    if issuer and payload.get("iss") != issuer:
        raise HTTPException(status_code=401, detail="Caller identity token issuer mismatch.")

    if audience:
        token_aud = payload.get("aud")
        aud_matches = (isinstance(token_aud, str) and token_aud == audience) or (
            isinstance(token_aud, list) and audience in token_aud
        )
        if not aud_matches:
            raise HTTPException(status_code=401, detail="Caller identity token audience mismatch.")

    raw_user = payload.get("sub")
    if raw_user is None:
        raw_user = payload.get("username")
    try:
        user = _validate_user_string(raw_user, "identity token subject", allow_strip=False)
    except HTTPException as exc:
        raise HTTPException(
            status_code=401, detail="Caller identity token is missing a valid subject."
        ) from exc

    raw_roles = payload.get("roles")
    if raw_roles is None and "role" in payload:
        raw_roles = payload.get("role")
    try:
        roles = _normalize_roles(raw_roles, "identity token roles")
    except HTTPException as exc:
        raise HTTPException(
            status_code=401, detail="Caller identity token contains invalid roles."
        ) from exc

    return CallerIdentity(user=user, roles=roles, source="jwt")


def resolve_caller_from_headers(headers: Mapping[str, str]) -> CallerIdentity | None:
    """Resolve authenticated caller identity from request headers.

    When ``GEOLIBRE_IDENTITY_JWT_SECRET`` is configured, only verified HS256
    tokens supplied in ``X-GeoLibre-Identity-Token`` are accepted; unsigned
    ``X-GeoLibre-User`` / ``X-GeoLibre-Roles`` headers are ignored. Otherwise,
    trusted proxy headers are accepted only when
    ``GEOLIBRE_TRUST_IDENTITY_HEADERS=1`` is explicitly enabled.
    """
    jwt_secret = os.environ.get(_IDENTITY_JWT_SECRET_ENV, "").strip()
    if jwt_secret:
        token = headers.get("x-geolibre-identity-token", "").strip()
        if not token:
            return None
        issuer = os.environ.get(_IDENTITY_JWT_ISSUER_ENV, "").strip() or None
        audience = os.environ.get(_IDENTITY_JWT_AUDIENCE_ENV, "").strip() or None
        return verify_identity_jwt(token, jwt_secret, issuer=issuer, audience=audience)

    if not is_trusted_header_mode_enabled():
        return None

    raw_user = headers.get("x-geolibre-user")
    if raw_user is None or not raw_user.strip():
        return None
    user = _validate_user_string(raw_user, "X-GeoLibre-User header", allow_strip=True)
    raw_roles = headers.get("x-geolibre-roles")
    roles = _normalize_roles(raw_roles, "X-GeoLibre-Roles header")
    return CallerIdentity(user=user, roles=roles, source="header")
