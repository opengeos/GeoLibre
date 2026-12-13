"""Enterprise account lifecycle, TOTP MFA, immutable audit logging, and storage quotas.

Adds:
- Email verification and single-use password reset token flows (SHA-256 hashed
  tokens with configurable delivery callback).
- RFC 6238 TOTP MFA (stdlib ``hmac``/``hashlib``) with single-use hashed backup
  codes for local and break-glass accounts.
- Append-only immutable audit log table (``audit_log_entries``) and organization
  audit log query route.
- Per-user and per-organization project storage usage accounting and quota
  enforcement.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import smtplib
import ssl
import struct
import threading
import uuid
import weakref
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from email.message import EmailMessage
from typing import Annotated, Any
from urllib.parse import quote, urlparse

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import (
    ForeignKey,
    Integer,
    String,
    Text,
    func,
    literal,
    or_,
    select,
    type_coerce,
    update,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Mapped, Session, mapped_column

from geolibre_server_api.auth import (
    MANAGEMENT_SCOPE,
    AuthPrincipal,
    _mfa_lockout_policy,
    get_clock,
    get_session,
    iso_ts,
    password_hash,
    password_matches,
    require_any_scope,
    required_principal,
    revoke_account_oauth_sessions,
    token_digest,
)
from geolibre_server_api.auth_models import Account, Base
from geolibre_server_api.policy import (
    effective_policy,
    ensure_account_security,
    is_deactivated,
    password_policy_error,
    record_failed_login,
    require_organization_admin,
    require_recent_auth,
    revoke_account_credentials,
)
from geolibre_server_api.project_models import Project
from geolibre_server_api.secret_crypto import EncryptedText

logger = logging.getLogger(__name__)

EMAIL_VERIFY_TTL_SECONDS = 24 * 3600
PASSWORD_RESET_TTL_SECONDS = 3600
TOTP_STEP_SECONDS = 30
TOTP_DIGITS = 6
BACKUP_CODE_COUNT = 8
MFA_REAUTH_MAX_AGE_SECONDS = 300


# ---------------------------------------------------------------------------
# ORM models
# ---------------------------------------------------------------------------


class AccountEmailVerification(Base):
    """Records the email address last verified by an account."""

    __tablename__ = "account_email_verifications"

    account_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("accounts.id", ondelete="CASCADE"), primary_key=True
    )
    email: Mapped[str] = mapped_column(String(320))
    verified_at: Mapped[int] = mapped_column(Integer)


class AccountLifecycleToken(Base):
    """Single-use SHA-256 hashed token for email verification or password reset."""

    __tablename__ = "account_lifecycle_tokens"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    account_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("accounts.id", ondelete="CASCADE"), index=True
    )
    purpose: Mapped[str] = mapped_column(String(32), index=True)
    token_digest: Mapped[str] = mapped_column(String(64), unique=True)
    target_email: Mapped[str | None] = mapped_column(String(320), nullable=True)
    created_at: Mapped[int] = mapped_column(Integer)
    expires_at: Mapped[int] = mapped_column(Integer, index=True)
    consumed_at: Mapped[int | None] = mapped_column(Integer, nullable=True)


class AccountMfaTotp(Base):
    """Per-account RFC 6238 TOTP configuration and hashed backup codes."""

    __tablename__ = "account_mfa_totp"

    account_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("accounts.id", ondelete="CASCADE"), primary_key=True
    )
    secret_b32: Mapped[str] = mapped_column(EncryptedText)
    enabled: Mapped[bool] = mapped_column(default=False)
    backup_code_hashes_json: Mapped[str] = mapped_column(Text, default="[]")
    created_at: Mapped[int] = mapped_column(Integer)
    confirmed_at: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_used_totp_step: Mapped[int | None] = mapped_column(Integer, nullable=True)


class AuditLogEntry(Base):
    """Append-only immutable audit log entry for enterprise security events."""

    __tablename__ = "audit_log_entries"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    timestamp: Mapped[int] = mapped_column(Integer, index=True)
    actor_account_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    organization_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    action: Mapped[str] = mapped_column(String(64), index=True)
    resource_type: Mapped[str] = mapped_column(String(64))
    resource_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    detail_json: Mapped[str] = mapped_column(Text, default="{}")


class ProjectVersionUsage(Base):
    """Stored byte size per project version for per-user and per-org quotas."""

    __tablename__ = "project_version_usage"

    project_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    number: Mapped[int] = mapped_column(Integer, primary_key=True)
    size_bytes: Mapped[int] = mapped_column(Integer)


# ---------------------------------------------------------------------------
# Audit logging & storage quota helpers
# ---------------------------------------------------------------------------


def record_audit_event(
    session: Session,
    *,
    timestamp: int,
    actor_account_id: str | None,
    action: str,
    resource_type: str,
    resource_id: str | None = None,
    organization_id: str | None = None,
    detail: dict[str, Any] | None = None,
) -> AuditLogEntry:
    """Append an immutable audit log entry to the current database session."""
    entry = AuditLogEntry(
        id=str(uuid.uuid4()),
        timestamp=timestamp,
        actor_account_id=actor_account_id,
        organization_id=organization_id,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        detail_json=json.dumps(detail or {}, sort_keys=True),
    )
    session.add(entry)
    return entry


def audit_entry_json(entry: AuditLogEntry) -> dict[str, Any]:
    return {
        "id": entry.id,
        "timestamp": iso_ts(entry.timestamp),
        "actorAccountId": entry.actor_account_id,
        "organizationId": entry.organization_id,
        "action": entry.action,
        "resourceType": entry.resource_type,
        "resourceId": entry.resource_id,
        "detail": json.loads(entry.detail_json or "{}"),
    }


def personal_storage_bytes(session: Session, account_id: str) -> int:
    total = session.scalar(
        select(func.coalesce(func.sum(ProjectVersionUsage.size_bytes), 0))
        .join(Project, Project.id == ProjectVersionUsage.project_id)
        .where(Project.owner_id == account_id, Project.organization_id.is_(None))
    )
    return int(total or 0)


def organization_storage_bytes(session: Session, organization_id: str) -> int:
    total = session.scalar(
        select(func.coalesce(func.sum(ProjectVersionUsage.size_bytes), 0))
        .join(Project, Project.id == ProjectVersionUsage.project_id)
        .where(Project.organization_id == organization_id)
    )
    return int(total or 0)


def project_storage_bytes(session: Session, project_id: str) -> int:
    total = session.scalar(
        select(func.coalesce(func.sum(ProjectVersionUsage.size_bytes), 0)).where(
            ProjectVersionUsage.project_id == project_id
        )
    )
    return int(total or 0)


def has_verified_email(session: Session, account: Account) -> bool:
    """Return True when ``account`` has a non-empty email matching its verified record."""
    if not account.email or not account.email.strip():
        return False
    normalized = account.email.strip().lower()
    verification = session.get(AccountEmailVerification, account.id)
    if verification is None or not verification.email:
        return False
    return verification.email.strip().lower() == normalized


def backfill_project_version_usage(session: Session, object_storage: Any) -> int:
    """Populate ``project_version_usage`` rows for pre-upgrade versions using object storage.

    Skips versions whose object size cannot be read (so transient storage errors
    never record a permanent zero and are retried on the next startup) and wraps
    each insert in a savepoint so concurrent instance startups cannot fail on a
    duplicate primary key.
    """
    from geolibre_server_api.project_models import Version

    missing = session.scalars(
        select(Version)
        .outerjoin(
            ProjectVersionUsage,
            (ProjectVersionUsage.project_id == Version.project_id)
            & (ProjectVersionUsage.number == Version.number),
        )
        .where(ProjectVersionUsage.project_id.is_(None))
    ).all()
    if not missing:
        return 0
    inserted = 0
    size_fn = getattr(object_storage, "size", None)
    for version in missing:
        try:
            if callable(size_fn):
                measured = size_fn(version.object_key)
                if measured is None:
                    continue
                size_bytes = int(measured)
            else:
                payload = object_storage.get(version.object_key)
                if payload is None:
                    continue
                size_bytes = len(payload)
        except Exception:
            logger.warning(
                "Skipping storage usage backfill for %s v%s due to storage read error",
                version.project_id,
                version.number,
                exc_info=True,
            )
            continue
        try:
            with session.begin_nested():
                session.add(
                    ProjectVersionUsage(
                        project_id=version.project_id,
                        number=version.number,
                        size_bytes=size_bytes,
                    )
                )
                session.flush()
            inserted += 1
        except IntegrityError:
            # Another instance backfilled this version concurrently.
            continue
    session.commit()
    return inserted


def enforce_storage_quota(
    session: Session,
    *,
    account_id: str,
    organization_id: str | None,
    incoming_bytes: int,
    user_quota_bytes: int | None,
    org_quota_bytes: int | None,
) -> None:
    """Reject a project save with 413 when the user or org storage quota would be exceeded.

    Locks the owning ``Organization`` or ``Account`` row ``FOR NO KEY UPDATE``
    inside the active transaction before reading stored usage so concurrent
    saves and transfers for the same owner serialize cleanly under PostgreSQL
    ``READ COMMITTED`` without conflicting with foreign-key ``FOR KEY SHARE``
    locks from reciprocal transfers.
    """
    from geolibre_server_api.org_models import Organization

    if organization_id is not None:
        if org_quota_bytes is not None and org_quota_bytes > 0:
            session.execute(
                select(Organization.id)
                .where(Organization.id == organization_id)
                .with_for_update(key_share=True)
            )
            used = organization_storage_bytes(session, organization_id)
            if used + incoming_bytes > org_quota_bytes:
                raise HTTPException(
                    413,
                    (
                        "organization storage quota exceeded "
                        f"({used + incoming_bytes} > {org_quota_bytes} bytes)"
                    ),
                )
        return
    if user_quota_bytes is not None and user_quota_bytes > 0:
        session.execute(
            select(Account.id).where(Account.id == account_id).with_for_update(key_share=True)
        )
        used = personal_storage_bytes(session, account_id)
        if used + incoming_bytes > user_quota_bytes:
            raise HTTPException(
                413,
                f"user storage quota exceeded ({used + incoming_bytes} > {user_quota_bytes} bytes)",
            )


# ---------------------------------------------------------------------------
# RFC 6238 TOTP MFA (stdlib only)
# ---------------------------------------------------------------------------


def generate_totp_secret() -> str:
    """Generate a 160-bit RFC 4648 base32 secret without padding."""
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def _decode_b32(secret_b32: str) -> bytes:
    cleaned = secret_b32.strip().replace(" ", "").upper()
    pad = (-len(cleaned)) % 8
    return base64.b32decode(cleaned + ("=" * pad), casefold=True)


def totp_code(secret_b32: str, timestamp: int, step: int = TOTP_STEP_SECONDS) -> str:
    """Compute a 6-digit RFC 6238 TOTP code (HMAC-SHA1) for ``timestamp``."""
    key = _decode_b32(secret_b32)
    counter = int(timestamp) // step
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF
    return f"{code_int % (10**TOTP_DIGITS):0{TOTP_DIGITS}d}"


def verify_totp_step(
    secret_b32: str,
    code: str,
    timestamp: int,
    *,
    window: int = 1,
    step: int = TOTP_STEP_SECONDS,
) -> int | None:
    """Verify a 6-digit TOTP code within ``+-window`` steps and return the matched counter."""
    cleaned = code.strip().replace(" ", "")
    if len(cleaned) != TOTP_DIGITS or not (cleaned.isascii() and cleaned.isdigit()):
        return None
    base_counter = int(timestamp) // step
    for delta in range(-window, window + 1):
        counter = base_counter + delta
        if counter < 0:
            continue
        candidate = totp_code(secret_b32, counter * step, step=step)
        if hmac.compare_digest(cleaned, candidate):
            return counter
    return None


def verify_totp_code(
    secret_b32: str,
    code: str,
    timestamp: int,
    *,
    window: int = 1,
    step: int = TOTP_STEP_SECONDS,
) -> bool:
    """Verify a 6-digit TOTP code within ``+-window`` time steps in constant time."""
    return verify_totp_step(secret_b32, code, timestamp, window=window, step=step) is not None


def generate_backup_codes(count: int = BACKUP_CODE_COUNT) -> list[str]:
    """Generate 80-bit human-readable single-use MFA backup codes."""
    return ["-".join(secrets.token_hex(2) for _ in range(5)).upper() for _ in range(count)]


def _normalize_backup_code(code: str) -> str:
    return code.strip().replace(" ", "").replace("-", "").upper()


def _hash_backup_code(code: str) -> str:
    """Hash a backup code with a per-code random salt using scrypt."""
    return password_hash(_normalize_backup_code(code))


_BACKUP_CODE_HEX_LEN = 20
_HEX_CHARS = frozenset("0123456789ABCDEF")


def _is_backup_code_candidate(code: str) -> bool:
    normalized = _normalize_backup_code(code)
    return len(normalized) == _BACKUP_CODE_HEX_LEN and all(ch in _HEX_CHARS for ch in normalized)


def _matches_backup_code(code: str, stored: str) -> bool:
    return password_matches(_normalize_backup_code(code), stored)


def verify_account_mfa(
    session: Session,
    account_id: str,
    code: str | None,
    now_ts: int,
    *,
    commit: bool = False,
) -> tuple[bool, str | None]:
    """Check MFA for ``account_id``.

    Uses both ``FOR UPDATE`` row locking and atomic conditional ``UPDATE``s so
    concurrent logins cannot consume the same single-use backup code twice or
    replay a TOTP time step (RFC 6238 section 5.2) on either PostgreSQL or
    SQLite. By default leaves committing to the caller so token issuance / OAuth
    approval commits atomically.
    """
    mfa = session.get(
        AccountMfaTotp,
        account_id,
        with_for_update=True,
        populate_existing=True,
    )
    if mfa is None or not mfa.enabled:
        return True, None
    if not code or not code.strip():
        return False, "mfa_required"
    matched_step = verify_totp_step(mfa.secret_b32, code, now_ts)
    if matched_step is not None:
        if mfa.last_used_totp_step is not None and matched_step <= mfa.last_used_totp_step:
            return False, "invalid_mfa_code"
        updated = session.execute(
            update(AccountMfaTotp)
            .where(
                AccountMfaTotp.account_id == account_id,
                AccountMfaTotp.enabled.is_(True),
                or_(
                    AccountMfaTotp.last_used_totp_step.is_(None),
                    AccountMfaTotp.last_used_totp_step < matched_step,
                ),
            )
            .values(last_used_totp_step=matched_step)
        )
        if updated.rowcount != 1:
            return False, "invalid_mfa_code"
        session.expire(mfa, ["last_used_totp_step"])
        if commit:
            session.commit()
        return True, None
    if not _is_backup_code_candidate(code):
        return False, "invalid_mfa_code"
    raw_hashes_json = mfa.backup_code_hashes_json or "[]"
    hashes: list[str] = json.loads(raw_hashes_json)
    for idx, stored in enumerate(hashes):
        if _matches_backup_code(code, stored):
            remaining = hashes[:idx] + hashes[idx + 1 :]
            updated = session.execute(
                update(AccountMfaTotp)
                .where(
                    AccountMfaTotp.account_id == account_id,
                    AccountMfaTotp.enabled.is_(True),
                    AccountMfaTotp.backup_code_hashes_json == raw_hashes_json,
                )
                .values(backup_code_hashes_json=json.dumps(remaining))
            )
            if updated.rowcount != 1:
                return False, "invalid_mfa_code"
            session.expire(mfa, ["backup_code_hashes_json"])
            if commit:
                session.commit()
            return True, None
    return False, "invalid_mfa_code"


# ---------------------------------------------------------------------------
# Request schemas & router
# ---------------------------------------------------------------------------


class TokenConfirmBody(BaseModel):
    token: str = Field(min_length=16, max_length=256)
    model_config = {"extra": "forbid"}


class PasswordResetRequestBody(BaseModel):
    identifier: str = Field(min_length=1, max_length=320)
    model_config = {"extra": "forbid"}


class PasswordResetConfirmBody(BaseModel):
    token: str = Field(min_length=16, max_length=256)
    new_password: str = Field(alias="newPassword", min_length=8, max_length=1000)
    model_config = {"extra": "forbid", "populate_by_name": True}


class TotpCodeBody(BaseModel):
    code: str = Field(min_length=4, max_length=32)
    model_config = {"extra": "forbid"}


class LifecycleDeliveryError(RuntimeError):
    """Raised when an external lifecycle email/webhook delivery backend fails."""


class _AccountMutex:
    """Weak-referenceable lock wrapper (compatible with Python 3.11+ WeakValueDictionary)."""

    __slots__ = ("lock", "__weakref__")

    def __init__(self) -> None:
        self.lock = threading.Lock()


_ACCOUNT_EMAIL_LOCKS_GUARD = threading.Lock()
_ACCOUNT_EMAIL_LOCKS: weakref.WeakValueDictionary[str, _AccountMutex] = (
    weakref.WeakValueDictionary()
)


@contextmanager
def account_email_lock(account_id: str) -> Iterator[None]:
    """Provide process-local serialization for account email and lifecycle token mutations.

    Pairs with the database row lock and ``has_verified_email`` checks (which
    fail closed across multiple workers or database replicas).
    """
    with _ACCOUNT_EMAIL_LOCKS_GUARD:
        mutex = _ACCOUNT_EMAIL_LOCKS.get(account_id)
        if mutex is None:
            mutex = _AccountMutex()
            _ACCOUNT_EMAIL_LOCKS[account_id] = mutex
    with mutex.lock:
        yield


def _env_flag(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in {"1", "true", "yes"}


def _validate_webhook_url(raw_url: str) -> str:
    parsed = urlparse(raw_url.strip())
    if parsed.scheme not in {"https", "http"} or not parsed.netloc or not parsed.hostname:
        raise RuntimeError(
            "GEOLIBRE_EMAIL_WEBHOOK_URL must be an absolute https URL (or loopback http)"
        )
    if parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise RuntimeError("GEOLIBRE_EMAIL_WEBHOOK_URL http is only allowed on loopback addresses")
    return raw_url.strip()


def _build_webhook_ssl_context() -> ssl.SSLContext:
    """Build an SSL context honoring operator private CA bundles for webhook delivery."""
    ssl_context = httpx.create_ssl_context(trust_env=False)
    for env_var in ("GEOLIBRE_EMAIL_CA_BUNDLE", "GEOLIBRE_OIDC_CA_BUNDLE"):
        ca_path = os.getenv(env_var, "").strip()
        if ca_path:
            try:
                ssl_context.load_verify_locations(cafile=ca_path)
            except (OSError, ssl.SSLError) as exc:
                raise RuntimeError(f"{env_var} {ca_path!r} cannot be read") from exc
            break
    return ssl_context


def build_env_lifecycle_delivery(*, base_url: str) -> Callable[[dict[str, Any]], None] | None:
    """Build a default lifecycle email delivery callback from environment variables.

    Supports either a webhook (``GEOLIBRE_EMAIL_WEBHOOK_URL``, optional
    ``GEOLIBRE_EMAIL_WEBHOOK_TOKEN``, ``GEOLIBRE_EMAIL_CA_BUNDLE`` /
    ``GEOLIBRE_OIDC_CA_BUNDLE``) or SMTP (``GEOLIBRE_SMTP_HOST``, optional
    ``GEOLIBRE_SMTP_PORT``, ``GEOLIBRE_SMTP_USERNAME``, ``GEOLIBRE_SMTP_PASSWORD``,
    ``GEOLIBRE_SMTP_FROM``, ``GEOLIBRE_SMTP_STARTTLS``, ``GEOLIBRE_SMTP_USE_SSL``).
    Returns ``None`` when neither delivery backend is configured.
    """
    webhook_raw = os.getenv("GEOLIBRE_EMAIL_WEBHOOK_URL", "").strip()
    if webhook_raw:
        webhook_url = _validate_webhook_url(webhook_raw)
        webhook_token = os.getenv("GEOLIBRE_EMAIL_WEBHOOK_TOKEN", "").strip()
        webhook_ssl = _build_webhook_ssl_context()

        def _deliver_webhook(payload: dict[str, Any]) -> None:
            headers = {"Content-Type": "application/json"}
            if webhook_token:
                headers["Authorization"] = f"Bearer {webhook_token}"
            try:
                with httpx.Client(
                    verify=webhook_ssl,
                    timeout=10.0,
                    follow_redirects=False,
                    trust_env=False,
                ) as client:
                    response = client.post(
                        webhook_url,
                        json={**payload, "baseUrl": base_url},
                        headers=headers,
                    )
                    response.raise_for_status()
            except Exception as exc:
                logger.exception(
                    "Failed to deliver %s lifecycle token via webhook for account=%s",
                    payload.get("purpose"),
                    payload.get("accountId"),
                )
                raise LifecycleDeliveryError("lifecycle email delivery failed") from exc

        return _deliver_webhook

    smtp_host = os.getenv("GEOLIBRE_SMTP_HOST", "").strip()
    if not smtp_host:
        return None
    raw_port = os.getenv("GEOLIBRE_SMTP_PORT", "587").strip()
    try:
        smtp_port = int(raw_port)
    except ValueError as exc:
        raise RuntimeError(
            f"GEOLIBRE_SMTP_PORT must be a positive integer, got {raw_port!r}"
        ) from exc
    if smtp_port <= 0 or smtp_port > 65535:
        raise RuntimeError(f"GEOLIBRE_SMTP_PORT must be between 1 and 65535, got {smtp_port}")
    smtp_username = os.getenv("GEOLIBRE_SMTP_USERNAME", "").strip() or None
    smtp_password = os.getenv("GEOLIBRE_SMTP_PASSWORD", "")
    default_host = urlparse(base_url).hostname or "localhost"
    raw_smtp_from = os.getenv("GEOLIBRE_SMTP_FROM", "")
    if "\r" in raw_smtp_from or "\n" in raw_smtp_from:
        raise ValueError("GEOLIBRE_SMTP_FROM must not contain newline characters")
    smtp_from = raw_smtp_from.strip() or f"noreply@{default_host}"
    use_ssl = _env_flag("GEOLIBRE_SMTP_USE_SSL", False)
    use_starttls = _env_flag("GEOLIBRE_SMTP_STARTTLS", not use_ssl)
    if (smtp_username is not None or smtp_password) and not (use_ssl or use_starttls):
        raise ValueError(
            "GEOLIBRE_SMTP_USERNAME requires TLS: "
            "enable GEOLIBRE_SMTP_USE_SSL or GEOLIBRE_SMTP_STARTTLS"
        )
    if not (use_ssl or use_starttls):
        logger.warning(
            "SMTP lifecycle delivery to %s:%s is configured without TLS "
            "(GEOLIBRE_SMTP_USE_SSL=0 and GEOLIBRE_SMTP_STARTTLS=0); "
            "verification and password-reset tokens will be transmitted unencrypted",
            smtp_host,
            smtp_port,
        )

    def _deliver_smtp(payload: dict[str, Any]) -> None:
        recipient = payload.get("email")
        if not recipient:
            return
        purpose = str(payload.get("purpose") or "")
        token = str(payload.get("token") or "")
        expires_at = str(payload.get("expiresAt") or "")
        accepted = False
        try:
            message = EmailMessage()
            message["From"] = smtp_from
            message["To"] = str(recipient)
            if purpose == "email_verify":
                message["Subject"] = "Verify your GeoLibre email address"
                message.set_content(
                    "Use this token to confirm your email address on "
                    f"{base_url}:\n\n{token}\n\nExpires at: {expires_at}\n"
                )
            elif purpose == "password_reset":
                message["Subject"] = "Reset your GeoLibre password"
                message.set_content(
                    "Use this token to reset your password on "
                    f"{base_url}:\n\n{token}\n\nExpires at: {expires_at}\n"
                )
            else:
                message["Subject"] = "GeoLibre account notification"
                message.set_content(f"Token: {token}\nExpires at: {expires_at}\n")
            tls_context = ssl.create_default_context()
            if use_ssl:
                with smtplib.SMTP_SSL(
                    smtp_host, smtp_port, timeout=10, context=tls_context
                ) as client:
                    if smtp_username is not None:
                        client.login(smtp_username, smtp_password)
                    client.send_message(message)
                    accepted = True
            else:
                with smtplib.SMTP(smtp_host, smtp_port, timeout=10) as client:
                    if use_starttls:
                        client.starttls(context=tls_context)
                    if smtp_username is not None:
                        client.login(smtp_username, smtp_password)
                    client.send_message(message)
                    accepted = True
        except Exception as exc:
            if accepted:
                logger.warning(
                    "SMTP cleanup failed after message acceptance for %s account=%s",
                    purpose,
                    payload.get("accountId"),
                    exc_info=True,
                )
                return
            logger.exception(
                "Failed to deliver %s lifecycle email via SMTP for account=%s",
                purpose,
                payload.get("accountId"),
            )
            raise LifecycleDeliveryError("lifecycle email delivery failed") from exc

    return _deliver_smtp


def _deliver_lifecycle_token_state(
    app_state: Any,
    *,
    purpose: str,
    account_id: str,
    username: str,
    email: str | None,
    raw_token: str,
    expires_at: int,
) -> None:
    callback = getattr(app_state, "lifecycle_delivery", None)
    if callable(callback):
        callback(
            {
                "purpose": purpose,
                "accountId": account_id,
                "username": username,
                "email": email,
                "token": raw_token,
                "expiresAt": iso_ts(expires_at),
            }
        )
    else:
        logger.info(
            "Issued %s lifecycle token for account=%s (no delivery handler configured)",
            purpose,
            account_id,
        )


def _deliver_lifecycle_token(
    request: Request,
    *,
    purpose: str,
    account: Account,
    email: str | None,
    raw_token: str,
    expires_at: int,
) -> None:
    _deliver_lifecycle_token_state(
        request.app.state,
        purpose=purpose,
        account_id=account.id,
        username=account.username,
        email=email,
        raw_token=raw_token,
        expires_at=expires_at,
    )


def _process_password_reset_request(app_state: Any, ident: str, now_ts: int) -> None:
    """Look up, issue, and deliver a password reset token off the HTTP response path."""
    delivery_args: tuple[str, str, str, str, int] | None = None
    with app_state.session_factory() as session:
        candidate_id = session.scalar(
            select(Account.id).where((Account.username == ident) | (Account.email == ident))
        )
        session.rollback()
        if candidate_id is None:
            return
        with account_email_lock(candidate_id):
            account = session.scalar(
                select(Account)
                .where(
                    Account.id == candidate_id,
                    (Account.username == ident) | (Account.email == ident),
                )
                .with_for_update(key_share=True)
                .execution_options(populate_existing=True)
            )
            if (
                account is None
                or is_deactivated(session, account.id)
                or not account.password_hash.startswith("scrypt$")
                or not has_verified_email(session, account)
            ):
                return
            verified_email = account.email.strip().lower()
            expires_at = now_ts + PASSWORD_RESET_TTL_SECONDS
            raw_token = secrets.token_urlsafe(32)
            session.add(
                AccountLifecycleToken(
                    id=str(uuid.uuid4()),
                    account_id=account.id,
                    purpose="password_reset",
                    token_digest=token_digest(raw_token),
                    target_email=verified_email,
                    created_at=now_ts,
                    expires_at=expires_at,
                )
            )
            record_audit_event(
                session,
                timestamp=now_ts,
                actor_account_id=account.id,
                action="account.password_reset.request",
                resource_type="account",
                resource_id=account.id,
            )
            session.commit()
            delivery_args = (account.id, account.username, verified_email, raw_token, expires_at)

    if delivery_args is not None:
        account_id, username, verified_email, raw_token, expires_at = delivery_args
        try:
            _deliver_lifecycle_token_state(
                app_state,
                purpose="password_reset",
                account_id=account_id,
                username=username,
                email=verified_email,
                raw_token=raw_token,
                expires_at=expires_at,
            )
        except Exception:
            logger.exception(
                "Background password reset delivery failed for account=%s",
                account_id,
            )


def _require_recent_mfa_auth(session: Session, principal: AuthPrincipal, now_ts: int) -> None:
    """Require a recently authenticated session before mutating TOTP MFA state."""
    require_recent_auth(session, principal, now_ts, max_age_seconds=MFA_REAUTH_MAX_AGE_SECONDS)


def build_lifecycle_router() -> APIRouter:
    """Build email verification, password reset, TOTP MFA, and audit log routes."""
    router = APIRouter()

    @router.post("/api/auth/verify-email/request", status_code=202)
    def request_email_verification(
        request: Request,
        principal: AuthPrincipal = Depends(required_principal),
        session: Session = Depends(get_session),
    ):
        if not callable(getattr(request.app.state, "lifecycle_delivery", None)):
            raise HTTPException(503, "email verification delivery is not configured")
        account_id = principal.account.id
        now_ts = get_clock(request)()
        expires_at = now_ts + EMAIL_VERIFY_TTL_SECONDS
        raw_token = secrets.token_urlsafe(32)
        # End any read transaction before acquiring the account mutex.
        session.rollback()
        with account_email_lock(account_id):
            account = session.scalar(
                select(Account)
                .where(Account.id == account_id)
                .with_for_update(key_share=True)
                .execution_options(populate_existing=True)
            )
            if account is None or not account.email or not account.email.strip():
                raise HTTPException(400, "account has no email address")
            target_email = account.email.strip().lower()
            session.add(
                AccountLifecycleToken(
                    id=str(uuid.uuid4()),
                    account_id=account.id,
                    purpose="email_verify",
                    token_digest=token_digest(raw_token),
                    target_email=target_email,
                    created_at=now_ts,
                    expires_at=expires_at,
                )
            )
            record_audit_event(
                session,
                timestamp=now_ts,
                actor_account_id=account.id,
                action="account.email_verify.request",
                resource_type="account",
                resource_id=account.id,
            )
            session.commit()
        try:
            _deliver_lifecycle_token(
                request,
                purpose="email_verify",
                account=account,
                email=target_email,
                raw_token=raw_token,
                expires_at=expires_at,
            )
        except LifecycleDeliveryError as exc:
            raise HTTPException(502, "could not deliver verification email; please retry") from exc
        return {"status": "sent", "expiresAt": iso_ts(expires_at)}

    @router.post("/api/auth/verify-email/confirm")
    def confirm_email_verification(
        body: TokenConfirmBody,
        request: Request,
        session: Session = Depends(get_session),
    ):
        now_ts = get_clock(request)()
        digest = token_digest(body.token)
        row = session.scalar(
            select(AccountLifecycleToken).where(
                AccountLifecycleToken.token_digest == digest,
                AccountLifecycleToken.purpose == "email_verify",
            )
        )
        if row is None or row.consumed_at is not None or row.expires_at < now_ts:
            raise HTTPException(400, "invalid or expired verification token")
        token_id = row.id
        account_id = row.account_id
        target_email = (row.target_email or "").strip().lower()
        # Release the read transaction and its pooled DB connection before
        # waiting on the process-local account mutex.
        session.rollback()
        with account_email_lock(account_id):
            account = session.scalar(
                select(Account)
                .where(Account.id == account_id)
                .with_for_update(key_share=True)
                .execution_options(populate_existing=True)
            )
            current_email = (account.email or "").strip().lower() if account is not None else ""
            if (
                account is None
                or not current_email
                or not target_email
                or current_email != target_email
            ):
                raise HTTPException(400, "verification token does not match current account email")
            updated = session.execute(
                update(AccountLifecycleToken)
                .where(
                    AccountLifecycleToken.id == token_id,
                    AccountLifecycleToken.consumed_at.is_(None),
                    AccountLifecycleToken.expires_at >= now_ts,
                )
                .values(consumed_at=now_ts)
            )
            if updated.rowcount != 1:
                session.rollback()
                raise HTTPException(400, "verification token already used")
            existing = session.get(AccountEmailVerification, account.id)
            if existing is None:
                session.add(
                    AccountEmailVerification(
                        account_id=account.id, email=current_email, verified_at=now_ts
                    )
                )
            else:
                existing.email = current_email
                existing.verified_at = now_ts
            record_audit_event(
                session,
                timestamp=now_ts,
                actor_account_id=account.id,
                action="account.email_verify.confirm",
                resource_type="account",
                resource_id=account.id,
            )
            session.commit()
            return {"verified": True, "email": account.email, "verifiedAt": iso_ts(now_ts)}

    @router.post("/api/auth/password-reset/request", status_code=202)
    def request_password_reset(
        body: PasswordResetRequestBody,
        request: Request,
        background_tasks: BackgroundTasks,
    ):
        """Issue a single-use password reset token without revealing account existence."""
        ident = body.identifier.strip().lower()
        now_ts = get_clock(request)()
        background_tasks.add_task(_process_password_reset_request, request.app.state, ident, now_ts)
        return {"status": "accepted"}

    @router.post("/api/auth/password-reset/confirm", status_code=204)
    def confirm_password_reset(
        body: PasswordResetConfirmBody,
        request: Request,
        session: Session = Depends(get_session),
    ):
        now_ts = get_clock(request)()
        digest = token_digest(body.token)
        row = session.scalar(
            select(AccountLifecycleToken).where(
                AccountLifecycleToken.token_digest == digest,
                AccountLifecycleToken.purpose == "password_reset",
            )
        )
        if row is None or row.consumed_at is not None or row.expires_at < now_ts:
            raise HTTPException(400, "invalid or expired password reset token")
        token_id = row.id
        account_id = row.account_id
        target_email = (row.target_email or "").strip().lower()
        # Release the read transaction and its pooled DB connection before
        # waiting on the process-local account mutex.
        session.rollback()
        with account_email_lock(account_id):
            account = session.scalar(
                select(Account)
                .where(Account.id == account_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
            if account is None or is_deactivated(session, account.id):
                raise HTTPException(400, "account is unavailable")
            current_email = (account.email or "").strip().lower()
            if (
                not current_email
                or not target_email
                or target_email != current_email
                or not has_verified_email(session, account)
            ):
                raise HTTPException(
                    400, "password reset token does not match a verified account email"
                )
            error = password_policy_error(body.new_password, effective_policy(session, account.id))
            if error:
                raise HTTPException(422, error)
            updated = session.execute(
                update(AccountLifecycleToken)
                .where(
                    AccountLifecycleToken.id == token_id,
                    AccountLifecycleToken.consumed_at.is_(None),
                    AccountLifecycleToken.expires_at >= now_ts,
                )
                .values(consumed_at=now_ts)
            )
            if updated.rowcount != 1:
                session.rollback()
                raise HTTPException(400, "password reset token already used")
            account.password_hash = password_hash(body.new_password)
            sec = ensure_account_security(session, account.id)
            sec.password_changed_at = now_ts
            sec.failed_login_count = 0
            sec.locked_until = None
            revoke_account_oauth_sessions(session, account.id, now_ts)
            revoke_account_credentials(session, account.id, now_ts)
            record_audit_event(
                session,
                timestamp=now_ts,
                actor_account_id=account.id,
                action="account.password_reset.confirm",
                resource_type="account",
                resource_id=account.id,
            )
            session.commit()

    @router.get("/api/account/mfa/totp")
    def get_mfa_totp_status(
        principal: AuthPrincipal = Depends(required_principal),
        session: Session = Depends(get_session),
    ):
        mfa = session.get(AccountMfaTotp, principal.account.id)
        if mfa is None:
            return {"enabled": False, "confirmedAt": None, "backupCodesRemaining": 0}
        hashes = json.loads(mfa.backup_code_hashes_json or "[]")
        return {
            "enabled": bool(mfa.enabled),
            "confirmedAt": iso_ts(mfa.confirmed_at) if mfa.confirmed_at is not None else None,
            "backupCodesRemaining": len(hashes),
        }

    @router.post("/api/account/mfa/totp/enroll", status_code=201)
    def enroll_mfa_totp(
        request: Request,
        response: Response,
        principal: AuthPrincipal = Depends(require_any_scope("write:projects", MANAGEMENT_SCOPE)),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        now_ts = get_clock(request)()
        _require_recent_mfa_auth(session, principal, now_ts)
        if getattr(request.app.state, "secrets_unprotected", False):
            raise HTTPException(
                503,
                "GEOLIBRE_SECRET_KEYS must be configured before enrolling TOTP MFA",
            )
        existing = session.get(AccountMfaTotp, account.id)
        if existing is not None and existing.enabled:
            raise HTTPException(409, "TOTP MFA is already enabled; disable it first to rotate")
        secret_b32 = generate_totp_secret()
        backup_codes = generate_backup_codes()
        hashes_json = json.dumps([_hash_backup_code(code) for code in backup_codes])
        if existing is None:
            session.add(
                AccountMfaTotp(
                    account_id=account.id,
                    secret_b32=secret_b32,
                    enabled=False,
                    backup_code_hashes_json=hashes_json,
                    created_at=now_ts,
                    confirmed_at=None,
                    last_used_totp_step=None,
                )
            )
            record_audit_event(
                session,
                timestamp=now_ts,
                actor_account_id=account.id,
                action="account.mfa_totp.enroll",
                resource_type="account",
                resource_id=account.id,
            )
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                raise HTTPException(
                    409, "TOTP MFA enrollment already in progress or enabled; retry"
                ) from None
        else:
            updated = session.execute(
                update(AccountMfaTotp)
                .where(
                    AccountMfaTotp.account_id == account.id,
                    AccountMfaTotp.enabled.is_(False),
                )
                .values(
                    secret_b32=secret_b32,
                    enabled=False,
                    backup_code_hashes_json=hashes_json,
                    created_at=now_ts,
                    confirmed_at=None,
                    last_used_totp_step=None,
                )
            )
            if updated.rowcount != 1:
                session.rollback()
                raise HTTPException(409, "TOTP MFA is already enabled; disable it first to rotate")
            session.expire(existing)
            record_audit_event(
                session,
                timestamp=now_ts,
                actor_account_id=account.id,
                action="account.mfa_totp.enroll",
                resource_type="account",
                resource_id=account.id,
            )
            session.commit()
        label = quote(account.username or account.email or account.id)
        otpauth_uri = (
            f"otpauth://totp/GeoLibre:{label}?secret={secret_b32}&issuer=GeoLibre"
            f"&digits={TOTP_DIGITS}&period={TOTP_STEP_SECONDS}"
        )
        response.headers["Cache-Control"] = "private, no-store"
        response.headers["Pragma"] = "no-cache"
        return {
            "secret": secret_b32,
            "otpauthUri": otpauth_uri,
            "backupCodes": backup_codes,
        }

    @router.post("/api/account/mfa/totp/confirm")
    def confirm_mfa_totp(
        body: TotpCodeBody,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("write:projects", MANAGEMENT_SCOPE)),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        now_ts = get_clock(request)()
        _require_recent_mfa_auth(session, principal, now_ts)
        row = session.execute(
            select(
                AccountMfaTotp,
                type_coerce(AccountMfaTotp.__table__.c.secret_b32, Text).label("raw_secret_b32"),
            ).where(AccountMfaTotp.account_id == account.id)
        ).one_or_none()
        if row is None:
            raise HTTPException(404, "no pending TOTP enrollment")
        mfa, raw_secret = row
        if mfa.enabled:
            raise HTTPException(409, "TOTP MFA is already enabled")
        sec = ensure_account_security(session, account.id)
        if sec.locked_until is not None and sec.locked_until > now_ts:
            raise HTTPException(429, "account is temporarily locked due to failed attempts")
        pending_secret = mfa.secret_b32
        matched_step = verify_totp_step(pending_secret, body.code, now_ts)
        if matched_step is None:
            record_failed_login(
                session, account.id, now_ts, _mfa_lockout_policy(session, account.id)
            )
            raise HTTPException(400, "invalid TOTP code")
        # Compare the raw stored column value rather than passing plaintext
        # through EncryptedText, because Fernet ciphertexts are randomized.
        updated = session.execute(
            update(AccountMfaTotp)
            .where(
                AccountMfaTotp.account_id == account.id,
                AccountMfaTotp.enabled.is_(False),
                type_coerce(AccountMfaTotp.__table__.c.secret_b32, Text)
                == literal(raw_secret, Text),
            )
            .values(
                enabled=True,
                confirmed_at=now_ts,
                last_used_totp_step=matched_step,
            )
        )
        if updated.rowcount != 1:
            raise HTTPException(
                409,
                "TOTP enrollment changed or is already enabled; "
                "restart confirmation with the current enrollment",
            )
        session.expire(mfa, ["enabled", "confirmed_at", "last_used_totp_step"])
        record_audit_event(
            session,
            timestamp=now_ts,
            actor_account_id=account.id,
            action="account.mfa_totp.confirm",
            resource_type="account",
            resource_id=account.id,
        )
        session.commit()
        return {"enabled": True, "confirmedAt": iso_ts(now_ts)}

    @router.delete("/api/account/mfa/totp", status_code=204)
    def disable_mfa_totp(
        body: TotpCodeBody,
        request: Request,
        principal: AuthPrincipal = Depends(require_any_scope("write:projects", MANAGEMENT_SCOPE)),
        session: Session = Depends(get_session),
    ):
        account = principal.account
        now_ts = get_clock(request)()
        _require_recent_mfa_auth(session, principal, now_ts)
        mfa = session.get(AccountMfaTotp, account.id)
        if mfa is None or not mfa.enabled:
            raise HTTPException(404, "TOTP MFA is not enabled")
        sec = ensure_account_security(session, account.id)
        if sec.locked_until is not None and sec.locked_until > now_ts:
            raise HTTPException(429, "account is temporarily locked due to failed attempts")
        ok, err = verify_account_mfa(session, account.id, body.code, now_ts)
        if not ok:
            if err == "invalid_mfa_code":
                record_failed_login(
                    session, account.id, now_ts, _mfa_lockout_policy(session, account.id)
                )
            raise HTTPException(400, err or "invalid MFA code")
        session.delete(mfa)
        record_audit_event(
            session,
            timestamp=now_ts,
            actor_account_id=account.id,
            action="account.mfa_totp.disable",
            resource_type="account",
            resource_id=account.id,
        )
        session.commit()

    @router.get("/api/organizations/{organization_id}/audit-log")
    def list_organization_audit_log(
        organization_id: str,
        request: Request,
        limit: Annotated[int, Query(ge=1, le=200)] = 50,
        offset: Annotated[int, Query(ge=0)] = 0,
        action: str | None = None,
        principal: AuthPrincipal = Depends(require_any_scope("admin:org", "read:projects")),
        session: Session = Depends(get_session),
    ):
        """Return immutable audit log entries for an organization (administrators only)."""
        require_organization_admin(
            session,
            organization_id,
            principal,
            request,
            mutation=False,
        )
        stmt = select(AuditLogEntry).where(AuditLogEntry.organization_id == organization_id)
        count_stmt = (
            select(func.count())
            .select_from(AuditLogEntry)
            .where(AuditLogEntry.organization_id == organization_id)
        )
        if action:
            stmt = stmt.where(AuditLogEntry.action == action.strip())
            count_stmt = count_stmt.where(AuditLogEntry.action == action.strip())
        entries = session.scalars(
            stmt.order_by(AuditLogEntry.timestamp.desc(), AuditLogEntry.id.desc())
            .offset(offset)
            .limit(limit)
        ).all()
        total = int(session.scalar(count_stmt) or 0)
        return {
            "entries": [audit_entry_json(entry) for entry in entries],
            "limit": limit,
            "offset": offset,
            "total": total,
        }

    return router
