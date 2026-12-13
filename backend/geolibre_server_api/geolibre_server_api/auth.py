"""Authentication and OAuth for the GeoLibre projects and identity API.

This module owns:

- the password/token primitives (scrypt hashing, SHA-256 digests),
- the ``AuthPrincipal`` identity context and its FastAPI dependencies
  (``get_session``, ``optional_principal``, ``required_principal``,
  ``require_scope``, ``ensure_scope``),
- the identity routes (account creation, personal-token login/revocation,
  ``/api/account``, ``/api/users/me``),
- the OAuth 2.0 Authorization Code + PKCE (S256-only) flow: the server-owned
  login/consent form, token exchange with rotating refresh tokens and reuse
  detection, revocation, and RFC 8414 discovery,
- the consent form's organization single sign-on (the OIDC relying-party work
  lives in ``oidc``) and trusted-proxy sign-in branches.

The flow is deliberately small and pinned to the reference server rather than
delegated to an OAuth framework: public clients only, no client secrets, no
JWTs, no dynamic registration. "authorized" always derives from the consent
form's credential verification; the browser binding and CSRF digests bound
that authorization to the browser that started it.

Security deadlines and state timestamps are integer UTC epoch seconds obtained
from ``request.app.state.clock`` (a callable returning ``int``), which
``main.create_app`` seeds from the wall clock; tests inject a fixed clock
instead of sleeping.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Annotated, Callable, Iterator
from urllib.parse import urlparse, urlunparse

from fastapi import Depends, Header, HTTPException, Request, Security
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import and_, delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from geolibre_server_api.auth_models import (
    Account,
    OAuthAccessToken,
    OAuthAuthorizationCode,
    OAuthSession,
    PersonalTokenPolicy,
    Token,
)
from geolibre_server_api.enterprise_models import (
    AccountSecurity,
    OidcLoginState,
)
from geolibre_server_api.policy import (
    credential_expired,
    effective_policy,
    is_deactivated,
    password_login_allowed,
    record_failed_login,
    record_successful_login,
)

# ---------------------------------------------------------------------------
# Scope vocabulary and grant lifetimes
# ---------------------------------------------------------------------------

PROJECT_SCOPES = ("read:projects", "write:projects", "share:public")
MANAGEMENT_SCOPE = "manage:sessions"
ADMIN_ORG_SCOPE = "admin:org"
# Keep admin:org reserved out of interactive OAuth scopes; it is granted only
# through explicit personal access tokens (PAT_SCOPES).
RESERVED_SCOPES: tuple[str, ...] = (ADMIN_ORG_SCOPE,)
PAT_SCOPES = (*PROJECT_SCOPES, ADMIN_ORG_SCOPE)
KNOWN_SCOPES = (*PROJECT_SCOPES, MANAGEMENT_SCOPE, ADMIN_ORG_SCOPE)
SCOPE_ORDER = KNOWN_SCOPES
PAT_MAX_DAYS = 365

DEFAULT_CODE_TTL_SECONDS = 60
DEFAULT_ACCESS_TTL_SECONDS = 600
MANAGEMENT_TTL_SECONDS = 300
DEFAULT_REFRESH_TTL_SECONDS = 2592000  # 30 days; rotation never extends it.
INTERACTION_TTL_SECONDS = 600
ACCOUNT_EMAIL_REAUTH_MAX_AGE_SECONDS = 900
MAX_FORM_BYTES = 16 * 1024
MAX_PENDING_PER_BINDING = 5

DESKTOP_CLIENT_ID = "geolibre-desktop"
DESKTOP_REDIRECT = "org.geolibre.desktop:/oauth/callback"
BROWSER_COOKIE = "__Host-geolibre_oauth_browser"

# 3-39 chars, starting and ending alphanumeric. The middle group is *not*
# optional: making it so would let a single character through, which contradicts
# both the error text and the limits table in docs/server-api.md.
USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,37}[a-z0-9]$")
# 43 base64url chars (unpadded SHA-256), per RFC 7636.
PKCE_CHALLENGE_RE = re.compile(r"^[A-Za-z0-9._~-]{43}$")
# 43-128 RFC 7636 unreserved chars.
PKCE_VERIFIER_RE = re.compile(r"^[A-Za-z0-9._~-]{43,128}$")
# URL-safe state used for CSRF binding between the app and the server.
STATE_RE = re.compile(r"^[A-Za-z0-9._~-]{16,512}$")


# ---------------------------------------------------------------------------
# Time helpers
# ---------------------------------------------------------------------------


def now() -> str:
    """Current UTC time as an ISO-8601 string with a trailing Z."""
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def iso_ts(epoch_seconds: int) -> str:
    """Format an epoch-seconds timestamp as an ISO-8601 string with a trailing Z."""
    return datetime.fromtimestamp(epoch_seconds, UTC).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------------------
# Password and token primitives
# ---------------------------------------------------------------------------


def password_hash(password: str, salt: bytes | None = None) -> str:
    """Hash a password with scrypt, optionally reusing a caller-provided salt."""
    if not password:
        raise ValueError("password is required")
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    return f"scrypt${salt.hex()}${digest.hex()}"


def password_matches(password: str, encoded: str) -> bool:
    """Return whether ``password`` matches an scrypt-encoded hash, in constant time."""
    try:
        scheme, salt, expected = encoded.split("$")
        if scheme != "scrypt":
            raise ValueError("unsupported password scheme")
        return hmac.compare_digest(
            password_hash(password, bytes.fromhex(salt)).split("$")[2], expected
        )
    except (ValueError, TypeError):
        # Always perform an scrypt derivation on non-password/sentinel hashes
        # (such as "!sso") so response timing matches built-in accounts.
        password_hash(password or "unused")
        return False


def token_digest(token: str) -> str:
    """Hash a raw token to its stored-value SHA-256 digest."""
    return hashlib.sha256(token.encode()).hexdigest()


def base64url_sha256(value: str) -> str:
    digest = hashlib.sha256(value.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def account_json(account: Account) -> dict:
    """Serialize an account with the API's camelCase field names."""
    return {
        "id": account.id,
        "username": account.username,
        "email": account.email,
        "createdAt": account.created_at,
    }


def normalize_email(value: str | None) -> str | None:
    """Lower-case and validate an optional email address.

    Args:
        value: The submitted address, or ``None`` to clear it.

    Returns:
        The normalized address, or ``None`` when no address was given.

    Raises:
        HTTPException: 422 when the address is not a plausible email.
    """
    if value is None:
        return None
    email = value.strip().lower()
    if (
        len(email) > 320
        or not re.fullmatch(
            r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@"
            r"[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\.[a-z]{2,63}",
            email,
        )
        or ".." in email
    ):
        raise HTTPException(422, "email must be a valid email address")
    return email


# ---------------------------------------------------------------------------
# OAuth client registration and issuer configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class OAuthClient:
    client_id: str
    name: str
    redirect_uris: tuple[str, ...]
    scopes: frozenset[str]


@dataclass(frozen=True)
class OAuthConfig:
    issuer: str
    clients: dict[str, OAuthClient]
    code_ttl: int
    access_ttl: int
    refresh_ttl: int
    interaction_ttl: int = INTERACTION_TTL_SECONDS


def positive_int_env(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be a positive integer, got {raw!r}") from exc
    if value <= 0:
        raise RuntimeError(f"{name} must be a positive integer, got {raw!r}")
    return value


def validate_redirect_uri(client_id: str, uri: str) -> None:
    """Validate one exact public-client redirect URI."""
    if "*" in uri:
        raise RuntimeError(f"client {client_id!r} redirect_uri must not be a wildcard: {uri!r}")
    if client_id == DESKTOP_CLIENT_ID:
        if uri != DESKTOP_REDIRECT:
            raise RuntimeError(
                f"client {client_id!r} redirect_uri must be exactly {DESKTOP_REDIRECT!r}"
            )
        return
    try:
        parsed = urlparse(uri)
        port = parsed.port
    except ValueError as exc:
        raise RuntimeError(f"client {client_id!r} has an invalid redirect_uri: {uri!r}") from exc
    if parsed.scheme not in ("https", "http") or not parsed.netloc or not parsed.hostname:
        raise RuntimeError(
            f"client {client_id!r} redirect_uri must be an absolute https URL "
            f"(or loopback http): {uri!r}"
        )
    if parsed.username or parsed.password:
        raise RuntimeError(f"client {client_id!r} redirect_uri must not embed credentials: {uri!r}")
    if parsed.query or parsed.fragment:
        raise RuntimeError(
            f"client {client_id!r} redirect_uri must not contain a query or fragment: {uri!r}"
        )
    if not parsed.path.endswith("/oauth-callback.html"):
        raise RuntimeError(
            f"client {client_id!r} redirect_uri must end in /oauth-callback.html: {uri!r}"
        )
    if parsed.scheme == "http" and (
        parsed.hostname not in ("localhost", "127.0.0.1") or port is None
    ):
        raise RuntimeError(
            f"client {client_id!r} http redirect_uri must be loopback with an explicit port: "
            f"{uri!r}"
        )


def parse_oauth_clients(raw: str | None) -> dict[str, OAuthClient]:
    """Parse exact OAuth public-client registrations; an empty array disables OAuth."""
    if not raw or not raw.strip():
        return {}
    try:
        entries = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"GEOLIBRE_OAUTH_CLIENTS is not valid JSON: {exc}") from exc
    if not isinstance(entries, list):
        raise RuntimeError("GEOLIBRE_OAUTH_CLIENTS must be a JSON array")
    clients: dict[str, OAuthClient] = {}
    required_keys = {"client_id", "name", "redirect_uris", "scopes"}
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != required_keys:
            raise RuntimeError(
                "GEOLIBRE_OAUTH_CLIENTS entries must contain exactly "
                "client_id, name, redirect_uris, and scopes"
            )
        client_id = entry["client_id"]
        name = entry["name"]
        redirect_uris = entry["redirect_uris"]
        scopes = entry["scopes"]
        if client_id not in ("geolibre-web", DESKTOP_CLIENT_ID):
            raise RuntimeError(f"unsupported OAuth client_id: {client_id!r}")
        if client_id in clients:
            raise RuntimeError(f"duplicate OAuth client_id: {client_id!r}")
        if not isinstance(name, str) or not name.strip():
            raise RuntimeError(f"client {client_id!r} needs a non-empty name")
        if (
            not isinstance(redirect_uris, list)
            or not redirect_uris
            or not all(isinstance(uri, str) and uri for uri in redirect_uris)
            or len(redirect_uris) != len(set(redirect_uris))
        ):
            raise RuntimeError(f"client {client_id!r} needs unique, non-empty redirect_uris")
        if (
            not isinstance(scopes, list)
            or not scopes
            or not all(isinstance(scope, str) and scope for scope in scopes)
            or len(scopes) != len(set(scopes))
        ):
            raise RuntimeError(f"client {client_id!r} needs unique, non-empty scopes")
        for uri in redirect_uris:
            validate_redirect_uri(client_id, uri)
        for scope in scopes:
            if scope not in KNOWN_SCOPES:
                raise RuntimeError(f"client {client_id!r} requests unknown scope {scope!r}")
        clients[client_id] = OAuthClient(
            client_id=client_id,
            name=name.strip(),
            redirect_uris=tuple(redirect_uris),
            scopes=frozenset(scopes),
        )
    return clients


def parse_issuer(raw: str) -> str:
    """Validate and normalize the canonical OAuth issuer."""
    try:
        parsed = urlparse(raw)
        port = parsed.port
    except ValueError as exc:
        raise RuntimeError(f"GEOLIBRE_PUBLIC_URL is not a valid URL: {raw!r}") from exc
    if parsed.scheme not in ("https", "http") or not parsed.netloc or not parsed.hostname:
        raise RuntimeError("GEOLIBRE_PUBLIC_URL must be an absolute https URL (or loopback http)")
    if parsed.username or parsed.password:
        raise RuntimeError("GEOLIBRE_PUBLIC_URL must not embed credentials")
    if parsed.query or parsed.fragment:
        raise RuntimeError("GEOLIBRE_PUBLIC_URL must not contain a query or fragment")
    if parsed.scheme == "http" and (
        parsed.hostname not in ("localhost", "127.0.0.1") or port is None
    ):
        raise RuntimeError(
            "GEOLIBRE_PUBLIC_URL http is only allowed on loopback with an explicit port"
        )
    host = parsed.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    default_port = 443 if parsed.scheme == "https" else 80
    netloc = host if port in (None, default_port) else f"{host}:{port}"
    return urlunparse((parsed.scheme, netloc, parsed.path.rstrip("/"), "", "", ""))


def make_oauth_config(public_url: str | None) -> OAuthConfig | None:
    clients = parse_oauth_clients(os.getenv("GEOLIBRE_OAUTH_CLIENTS", "[]"))
    if not clients:
        return None
    issuer = parse_issuer(public_url or os.getenv("GEOLIBRE_PUBLIC_URL", "http://localhost:8000"))
    return OAuthConfig(
        issuer=issuer,
        clients=clients,
        code_ttl=positive_int_env("GEOLIBRE_OAUTH_CODE_TTL_SECONDS", DEFAULT_CODE_TTL_SECONDS),
        access_ttl=positive_int_env(
            "GEOLIBRE_OAUTH_ACCESS_TTL_SECONDS", DEFAULT_ACCESS_TTL_SECONDS
        ),
        refresh_ttl=positive_int_env(
            "GEOLIBRE_OAUTH_REFRESH_TTL_SECONDS", DEFAULT_REFRESH_TTL_SECONDS
        ),
    )


# ---------------------------------------------------------------------------
# Identity context
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AuthPrincipal:
    """The account and effective scopes resolved from one Bearer credential.

    ``session_id`` is set for OAuth access tokens and absent for personal
    tokens. ``credential_id`` is the OAuth family ID or personal-token digest.
    """

    account: Account
    scopes: frozenset[str]
    credential_id: str
    session_id: str | None
    authenticated_at: int
    verified_authenticated_at: int | None = None


class InsufficientScopeError(HTTPException):
    """403 raised when an authenticated principal lacks a required scope."""

    def __init__(self, scope: str):
        super().__init__(
            status_code=403,
            detail="insufficient_scope",
            headers={"WWW-Authenticate": 'Bearer error="insufficient_scope"'},
        )
        self.required_scope = scope


def get_clock(request: Request) -> Callable[[], int]:
    """Return the app's injected epoch-seconds clock (testable time source)."""
    return request.app.state.clock


def get_session(request: Request) -> Iterator[Session]:
    """Yield a request-scoped SQLAlchemy session from the app's factory."""
    factory: sessionmaker = request.app.state.session_factory
    with factory() as session:
        yield session


def bearer_challenge(error: str | None = None) -> dict[str, str]:
    """Build the ``WWW-Authenticate`` challenge for a request."""
    value = "Bearer" if error is None else f'Bearer error="{error}"'
    return {"WWW-Authenticate": value}


def touch_session(session: Session, session_id: str, now_ts: int) -> None:
    """Update an OAuth family's ``last_used_at`` at most once per minute."""
    session.execute(
        update(OAuthSession)
        .where(
            OAuthSession.id == session_id,
            or_(OAuthSession.last_used_at.is_(None), OAuthSession.last_used_at < now_ts - 60),
        )
        .values(last_used_at=now_ts)
    )
    # Always commit so a zero-row UPDATE does not leave an open write
    # transaction holding SQLite's writer slot or a pooled connection.
    session.commit()


def touch_policy(session: Session, token_digest: str, now_ts: int) -> None:
    """Update a PAT policy's ``last_used_at`` at most once per minute."""
    session.execute(
        update(PersonalTokenPolicy)
        .where(
            PersonalTokenPolicy.token_digest == token_digest,
            or_(
                PersonalTokenPolicy.last_used_at.is_(None),
                PersonalTokenPolicy.last_used_at < now_ts - 60,
            ),
        )
        .values(last_used_at=now_ts)
    )
    session.commit()


def backfill_policy(session: Session, digest: str, *, commit: bool = True) -> PersonalTokenPolicy:
    """Create legacy PAT metadata without racing another request doing the same.

    Args:
        session: The request session.
        digest: Digest of the legacy personal token.
        commit: Commit afterwards; pass False when the caller owns the transaction.

    Returns:
        The new or already-existing policy row.
    """
    policy = PersonalTokenPolicy(
        id=str(uuid.uuid4()),
        token_digest=digest,
        label="Legacy personal token",
        scope=" ".join(PROJECT_SCOPES),
        legacy=True,
    )
    try:
        # The savepoint keeps the request transaction usable when another
        # process wins the unique token_digest insert.
        with session.begin_nested():
            session.add(policy)
            session.flush()
    except IntegrityError:
        existing = session.scalar(
            select(PersonalTokenPolicy).where(PersonalTokenPolicy.token_digest == digest)
        )
        if existing is None:
            raise
        return existing
    if commit:
        session.commit()
    return policy


class PasswordLoginError(Exception):
    """A rejected password sign-in; ``code`` is one of the documented reasons."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


# Password-login rejection codes mapped to the token API's status and error.
LOGIN_ERRORS: dict[str, tuple[int, str]] = {
    "invalid": (401, "invalid username or password"),
    "locked": (401, "account temporarily locked"),
    "expired": (403, "password expired"),
    "sso_required": (403, "single sign-on required"),
}
# The same codes as shown on the OAuth consent page.
CONSENT_LOGIN_ERRORS: dict[str, str] = {
    "invalid": "Invalid username or password",
    "locked": "Too many failed sign-in attempts. Try again later.",
    "expired": "Your password has expired. Change it, then sign in again.",
    "sso_required": (
        "Your organization requires single sign-on. Use “Sign in with your organization”."
    ),
}
# Single sign-on and proxy sign-in of a SCIM-deactivated account. Password
# sign-in reports "invalid" instead, so it reveals nothing to a password guesser.
DEACTIVATED_MESSAGE = "This account has been deactivated."


def verify_password_login(
    session: Session,
    username: str,
    password: str,
    now_ts: int,
    *,
    allow_expired: bool = False,
    record_success: bool = True,
) -> Account:
    """Verify built-in credentials under the account's effective security policy."""
    normalized = username.strip().lower()
    account = session.scalar(select(Account).where(Account.username == normalized))
    if account is None:
        # Hash anyway before failing. Short-circuiting here would skip the
        # scrypt call that a real username always pays for, and the timing
        # difference enumerates accounts one request at a time, which a
        # request-count rate limiter does not address.
        password_hash(password or "unused")
        raise PasswordLoginError("invalid")
    security = session.get(AccountSecurity, account.id)
    locked_until = security.locked_until if security is not None else None
    if locked_until is not None and locked_until > now_ts:
        password_hash(password or "unused")
        raise PasswordLoginError("locked")
    policy = effective_policy(session, account.id)
    if not password_matches(password, account.password_hash):
        # Federated/SCIM/proxy accounts carry a sentinel hash ("!sso") and
        # cannot log in by password; do not accumulate lockout state on them.
        if account.password_hash.startswith("scrypt$"):
            record_failed_login(session, account.id, now_ts, policy)
        raise PasswordLoginError("invalid")
    if is_deactivated(session, account.id):
        raise PasswordLoginError("invalid")
    if not password_login_allowed(session, account.id):
        raise PasswordLoginError("sso_required")
    if (
        policy.password_max_age_days
        and security is not None
        and security.password_changed_at is not None
        and security.password_changed_at + policy.password_max_age_days * 86400 <= now_ts
        and not allow_expired
    ):
        raise PasswordLoginError("expired")
    if record_success:
        record_successful_login(session, account.id, now_ts)
    return account


def _mfa_lockout_policy(session: Session, account_id: str):
    """Return an effective lockout policy for MFA failures (defaulting to 5 attempts / 5 min)."""
    from dataclasses import replace

    policy = effective_policy(session, account_id)
    if policy.lockout_threshold:
        return policy
    return replace(policy, lockout_threshold=5, lockout_seconds=300)


_bearer_scheme = HTTPBearer(auto_error=False)


def optional_principal(
    request: Request,
    authorization: Annotated[str | None, Header()] = None,
    session: Session = Depends(get_session),
) -> AuthPrincipal | None:
    """Resolve the Bearer credential, or None for anonymous access.

    A supplied but invalid credential is always a 401, even on an optionally
    authenticated route: that is the documented behavior the public listing
    relies on.
    """
    if not authorization:
        return None
    if not authorization.startswith("Bearer "):
        raise HTTPException(401, "invalid authorization", headers=bearer_challenge("invalid_token"))
    token = authorization[7:]
    digest = token_digest(token)
    now_ts = get_clock(request)()

    access = session.get(OAuthAccessToken, digest)
    if access is not None:
        oauth_session = session.get(OAuthSession, access.session_id)
        if (
            oauth_session is None
            or oauth_session.revoked_at is not None
            or oauth_session.expires_at <= now_ts
            or access.expires_at <= now_ts
        ):
            raise HTTPException(
                401, "invalid or expired token", headers=bearer_challenge("invalid_token")
            )
        account = session.get(Account, oauth_session.account_id)
        if account is None or is_deactivated(session, account.id):
            raise HTTPException(
                401, "invalid or expired token", headers=bearer_challenge("invalid_token")
            )
        authenticated_at = (
            oauth_session.authenticated_at
            if oauth_session.authenticated_at is not None
            else oauth_session.created_at
        )
        if credential_expired(
            effective_policy(session, account.id),
            authenticated_at=authenticated_at,
            last_activity_at=oauth_session.last_used_at or oauth_session.created_at,
            now_ts=now_ts,
        ):
            session.execute(
                update(OAuthSession)
                .where(OAuthSession.id == oauth_session.id)
                .values(revoked_at=now_ts)
            )
            session.commit()
            raise HTTPException(
                401, "invalid or expired token", headers=bearer_challenge("invalid_token")
            )
        touch_session(session, oauth_session.id, now_ts)
        return AuthPrincipal(
            account=account,
            scopes=frozenset(oauth_session.scope.split()),
            credential_id=oauth_session.id,
            session_id=oauth_session.id,
            authenticated_at=authenticated_at,
            verified_authenticated_at=oauth_session.authenticated_at,
        )
    token_row = session.get(Token, digest)
    if token_row is None:
        raise HTTPException(
            401, "invalid or expired token", headers=bearer_challenge("invalid_token")
        )

    policy = session.scalar(
        select(PersonalTokenPolicy).where(PersonalTokenPolicy.token_digest == digest)
    )
    if policy is None:
        policy = backfill_policy(session, digest)
    if policy.revoked_at is not None:
        raise HTTPException(
            401, "invalid or expired token", headers=bearer_challenge("invalid_token")
        )
    if policy.expires_at is not None and policy.expires_at <= now_ts:
        raise HTTPException(
            401, "invalid or expired token", headers=bearer_challenge("invalid_token")
        )
    account = session.get(Account, token_row.account_id)
    if account is None or is_deactivated(session, account.id):
        raise HTTPException(
            401, "invalid or expired token", headers=bearer_challenge("invalid_token")
        )
    token_created = int(
        datetime.fromisoformat(token_row.created_at.replace("Z", "+00:00")).timestamp()
    )
    if credential_expired(
        effective_policy(session, account.id),
        authenticated_at=token_created,
        last_activity_at=policy.last_used_at or token_created,
        now_ts=now_ts,
    ):
        session.execute(
            update(PersonalTokenPolicy)
            .where(PersonalTokenPolicy.id == policy.id)
            .values(revoked_at=now_ts)
        )
        session.commit()
        raise HTTPException(
            401, "invalid or expired token", headers=bearer_challenge("invalid_token")
        )

    touch_policy(session, digest, now_ts)
    return AuthPrincipal(
        account=account,
        scopes=frozenset(policy.scope.split()),
        credential_id=digest,
        session_id=None,
        authenticated_at=token_created,
        verified_authenticated_at=token_created,
    )


def cleanup_expired_security_rows(session: Session, now_ts: int, *, batch_size: int = 200) -> None:
    """Delete bounded batches of expired OAuth state.

    Consumed refresh generations remain attached to active families for reuse
    detection. Deleting an expired family cascades its access/refresh tokens
    and clears the authorization row's session reference; that row can then be
    removed safely.
    """
    changed = False

    expired_session_ids = list(
        session.scalars(
            select(OAuthSession.id).where(OAuthSession.expires_at <= now_ts).limit(batch_size)
        )
    )
    if expired_session_ids:
        session.execute(delete(OAuthSession).where(OAuthSession.id.in_(expired_session_ids)))
        changed = True

    expired_access_digests = list(
        session.scalars(
            select(OAuthAccessToken.digest)
            .where(OAuthAccessToken.expires_at <= now_ts)
            .limit(batch_size)
        )
    )
    if expired_access_digests:
        session.execute(
            delete(OAuthAccessToken).where(OAuthAccessToken.digest.in_(expired_access_digests))
        )
        changed = True

    # Expired single sign-on redirects; deleting an interaction below also
    # cascades any of its login states that are still unexpired.
    expired_login_state_ids = list(
        session.scalars(
            select(OidcLoginState.id).where(OidcLoginState.expires_at <= now_ts).limit(batch_size)
        )
    )
    if expired_login_state_ids:
        session.execute(
            delete(OidcLoginState).where(OidcLoginState.id.in_(expired_login_state_ids))
        )
        changed = True

    expired_interaction_ids = list(
        session.scalars(
            select(OAuthAuthorizationCode.id)
            .where(
                or_(
                    and_(
                        OAuthAuthorizationCode.approved_at.is_(None),
                        OAuthAuthorizationCode.interaction_expires_at <= now_ts,
                    ),
                    and_(
                        OAuthAuthorizationCode.approved_at.is_not(None),
                        OAuthAuthorizationCode.consumed_at.is_(None),
                        OAuthAuthorizationCode.code_expires_at <= now_ts,
                    ),
                    and_(
                        OAuthAuthorizationCode.consumed_at.is_not(None),
                        OAuthAuthorizationCode.session_id.is_(None),
                    ),
                )
            )
            .limit(batch_size)
        )
    )
    if expired_interaction_ids:
        session.execute(
            delete(OAuthAuthorizationCode).where(
                OAuthAuthorizationCode.id.in_(expired_interaction_ids)
            )
        )
        changed = True

    if changed:
        session.commit()


def required_principal(
    principal: AuthPrincipal | None = Depends(optional_principal),
    # Declares the HTTPBearer scheme for OpenAPI/Swagger only; token resolution
    # and validation remain in optional_principal above.
    _credentials: HTTPAuthorizationCredentials | None = Security(_bearer_scheme),
) -> AuthPrincipal:
    """Resolve a Bearer PAT, or reject the request with a Bearer challenge."""
    if principal is None:
        raise HTTPException(401, "authentication required", headers=bearer_challenge())
    return principal


def ensure_scope(principal: AuthPrincipal, scope: str) -> None:
    """Raise ``InsufficientScopeError`` unless ``principal`` holds ``scope``."""
    if scope not in principal.scopes:
        raise InsufficientScopeError(scope)


def require_scope(scope: str):
    """Dependency factory guarding a route with one required project scope."""

    def dependency(principal: AuthPrincipal = Depends(required_principal)) -> AuthPrincipal:
        ensure_scope(principal, scope)
        return principal

    return dependency


def require_any_scope(*scopes: str):
    """Dependency factory accepting any of the listed scopes."""

    def dependency(principal: AuthPrincipal = Depends(required_principal)) -> AuthPrincipal:
        if not any(scope in principal.scopes for scope in scopes):
            raise InsufficientScopeError(scopes[0])
        return principal

    return dependency


def revoke_account_oauth_sessions(session: Session, account_id: str, now_ts: int) -> None:
    """Revoke active OAuth sessions and consume pending authorization codes for an account."""
    session.execute(
        update(OAuthSession)
        .where(OAuthSession.account_id == account_id, OAuthSession.revoked_at.is_(None))
        .values(revoked_at=now_ts)
    )
    session.execute(
        update(OAuthAuthorizationCode)
        .where(
            OAuthAuthorizationCode.account_id == account_id,
            OAuthAuthorizationCode.consumed_at.is_(None),
        )
        .values(consumed_at=now_ts)
    )


# ---------------------------------------------------------------------------
# Personal token issuance (scoped and expiring)
# ---------------------------------------------------------------------------


def validate_pat_scopes(scopes: list[str] | None) -> str:
    """Canonical space-separated scope string for a personal API token.

    None means "old clients, project powers": all three project scopes.
    Management scopes are never granted to PATs; requesting one is a 400
    invalid_scope, never a silent drop.
    """
    if scopes is None:
        selected = list(PROJECT_SCOPES)
    else:
        if not scopes or any(not isinstance(scope, str) or not scope for scope in scopes):
            raise HTTPException(400, "invalid_scope")
        for scope in scopes:
            if scope not in PAT_SCOPES:
                raise HTTPException(400, "invalid_scope")
        selected = list(dict.fromkeys(scopes))
    return " ".join(selected)


def issue_token(
    session: Session,
    account: Account,
    *,
    name: str | None = None,
    scopes: list[str] | None = None,
    expires_in_days: int | None = None,
    clock: Callable[[], int],
    commit: bool = True,
) -> tuple[str, dict]:
    """Mint a PAT and its policy row in one transaction.

    An omitted lifetime keeps the v1 delete-only token lifecycle: the token does
    not expire.
    """
    value = secrets.token_urlsafe(32)
    digest = token_digest(value)
    now_ts = clock()
    expires_at = None if expires_in_days is None else now_ts + expires_in_days * 86400
    scope_str = validate_pat_scopes(scopes)
    policy = PersonalTokenPolicy(
        id=str(uuid.uuid4()),
        token_digest=digest,
        label=(name or "Personal token")[:100],
        scope=scope_str,
        expires_at=expires_at,
        legacy=False,
    )
    session.add(Token(digest=digest, account_id=account.id, created_at=iso_ts(now_ts)))
    # Flush the referencing table before the dependent one: there is no ORM
    # relationship between Token and PersonalTokenPolicy, so the unit of work
    # cannot order these inserts itself, and SQLite's enforced FK would reject
    # the policy row (with no foreign keys the flush order would be arbitrary).
    session.flush()
    session.add(policy)
    if commit:
        session.commit()
    return value, {
        "scopes": sorted(scope_str.split(), key=SCOPE_ORDER.index),
        "expiresAt": iso_ts(expires_at) if expires_at is not None else None,
        "tokenId": policy.id,
    }


# Re-export split identity and OAuth routers/helpers so all existing imports
# from ``geolibre_server_api.auth`` remain valid.
from geolibre_server_api import auth_identity as _auth_identity  # noqa: E402
from geolibre_server_api import auth_oauth as _auth_oauth  # noqa: E402

AccountCreateRequest = _auth_identity.AccountCreateRequest
AccountPatch = _auth_identity.AccountPatch
PasswordChangeRequest = _auth_identity.PasswordChangeRequest
RevokeOtherSessionsRequest = _auth_identity.RevokeOtherSessionsRequest
TokenIssueRequest = _auth_identity.TokenIssueRequest
_validate_pat_lifetime = _auth_identity._validate_pat_lifetime
backfill_account_policies = _auth_identity.backfill_account_policies
build_identity_router = _auth_identity.build_identity_router
owned_project_session = _auth_identity.owned_project_session

_is_form_content_type = _auth_oauth._is_form_content_type
append_redirect_params = _auth_oauth.append_redirect_params
authorization_html_response = _auth_oauth.authorization_html_response
build_oauth_router = _auth_oauth.build_oauth_router
canonical_scope = _auth_oauth.canonical_scope
is_sqlite_lock_error = _auth_oauth.is_sqlite_lock_error
metadata_json = _auth_oauth.metadata_json
no_store_redirect = _auth_oauth.no_store_redirect
oauth_error_page = _auth_oauth.oauth_error_page
oauth_error_redirect = _auth_oauth.oauth_error_redirect
oauth_success_url = _auth_oauth.oauth_success_url
oauth_token_error = _auth_oauth.oauth_token_error
oauth_token_response = _auth_oauth.oauth_token_response
parse_form_fields = _auth_oauth.parse_form_fields
parse_scope_set = _auth_oauth.parse_scope_set
read_form_body = _auth_oauth.read_form_body
render_consent_form = _auth_oauth.render_consent_form
require_issuer_host = _auth_oauth.require_issuer_host
same_origin_allowed = _auth_oauth.same_origin_allowed
scope_description = _auth_oauth.scope_description
validate_authorize_scope = _auth_oauth.validate_authorize_scope
