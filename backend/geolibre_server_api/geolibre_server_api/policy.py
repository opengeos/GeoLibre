"""Organization security policy: the effective (strictest) policy and enforcement helpers."""

from __future__ import annotations

import ipaddress
import json
from collections.abc import Collection
from dataclasses import dataclass
from typing import TYPE_CHECKING

from fastapi import HTTPException, Request
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from geolibre_server_api.auth_models import OAuthSession, PersonalTokenPolicy, Token
from geolibre_server_api.enterprise_models import (
    AccountSecurity,
    FederatedIdentity,
    OrganizationIdentityProvider,
    OrganizationSecurityPolicy,
)
from geolibre_server_api.org_models import Organization, OrganizationMember
from geolibre_server_api.proxy_identity import client_ip, normalize_ip_network, proxy_identity

if TYPE_CHECKING:
    from geolibre_server_api.auth import AuthPrincipal


@dataclass(frozen=True)
class EffectivePolicy:
    idle_timeout: int | None = None
    absolute_lifetime: int | None = None
    password_min_length: int = 8
    password_min_classes: int = 0
    password_max_age_days: int | None = None
    lockout_threshold: int | None = None
    lockout_seconds: int | None = None


def effective_policy(session: Session, account_id: str) -> EffectivePolicy:
    """Combine the policies of every org the account belongs to; the strictest wins."""
    P = OrganizationSecurityPolicy
    row = session.execute(
        select(
            func.min(P.idle_timeout_seconds),
            func.min(P.absolute_session_seconds),
            func.min(P.password_max_age_days),
            func.min(P.lockout_threshold),
            func.max(P.password_min_length),
            func.max(P.password_min_classes),
            func.max(P.lockout_seconds),
        )
        .select_from(OrganizationMember)
        .join(P, P.organization_id == OrganizationMember.organization_id)
        .where(OrganizationMember.account_id == account_id)
    ).one()
    idle, absolute, max_age, threshold, min_length, min_classes, lockout_seconds = row
    return EffectivePolicy(
        idle_timeout=idle,
        absolute_lifetime=absolute,
        password_min_length=max(8, min_length or 8),
        password_min_classes=min_classes or 0,
        password_max_age_days=max_age,
        lockout_threshold=threshold,
        lockout_seconds=lockout_seconds,
    )


def organization_role(session: Session, organization_id: str, account_id: str) -> str | None:
    return session.scalar(
        select(OrganizationMember.role).where(
            OrganizationMember.organization_id == organization_id,
            OrganizationMember.account_id == account_id,
        )
    )


def _ip_in_allowlist(org_policy: OrganizationSecurityPolicy | None, request: Request) -> bool:
    """Return True when ``request`` matches ``org_policy.admin_ip_allowlist_json`` (if set)."""
    if org_policy is None:
        return True
    allowlist = json.loads(org_policy.admin_ip_allowlist_json or "[]")
    if not allowlist:
        return True
    address = client_ip(request)
    return address is not None and any(
        address in normalize_ip_network(ipaddress.ip_network(entry, strict=False))
        for entry in allowlist
    )


def admin_ip_allowed(session: Session, organization_id: str, request: Request) -> bool:
    """Return True when ``request`` satisfies this organization's adminIpAllowlist (if any)."""
    return _ip_in_allowlist(session.get(OrganizationSecurityPolicy, organization_id), request)


def allowed_admin_organization_ids(
    session: Session,
    account_id: str,
    request: Request,
    organization_ids: Collection[str] | None = None,
) -> list[str]:
    """Return organization IDs where ``account_id`` is an admin allowed from this network.

    ``organization_ids`` limits the answer to those organizations.
    """
    query = (
        select(OrganizationMember.organization_id, OrganizationSecurityPolicy)
        .outerjoin(
            OrganizationSecurityPolicy,
            OrganizationSecurityPolicy.organization_id == OrganizationMember.organization_id,
        )
        .where(
            OrganizationMember.account_id == account_id,
            OrganizationMember.role == "administrator",
        )
    )
    if organization_ids is not None:
        query = query.where(OrganizationMember.organization_id.in_(organization_ids))
    rows = session.execute(query).all()
    return [org_id for org_id, org_policy in rows if _ip_in_allowlist(org_policy, request)]


def require_organization_admin(
    session: Session,
    organization_id: str,
    principal: AuthPrincipal,
    request: Request,
    *,
    mutation: bool,
) -> Organization:
    """Require an administrator, honoring this org's IP allowlist and re-auth window."""
    organization = session.get(Organization, organization_id)
    if organization is None:
        raise HTTPException(404, "organization not found")
    if organization_role(session, organization_id, principal.account.id) != "administrator":
        raise HTTPException(403, "organization administrator permission required")
    org_policy = session.get(OrganizationSecurityPolicy, organization_id)
    if org_policy is None:
        return organization
    if not _ip_in_allowlist(org_policy, request):
        raise HTTPException(403, "administrative access is not allowed from this network")
    max_age = org_policy.admin_reauth_seconds
    if mutation and max_age:
        now_ts = request.app.state.clock()
        if (
            principal.verified_authenticated_at is None
            or now_ts - principal.verified_authenticated_at > max_age
        ):
            raise HTTPException(
                401,
                "reauthentication_required",
                headers={
                    "WWW-Authenticate": (
                        f'Bearer error="insufficient_user_authentication", max_age="{max_age}"'
                    )
                },
            )
    return organization


def _trusted_proxy_matches_account(session: Session, request: Request, account_id: str) -> bool:
    """Return True when the request carries a valid trusted-proxy identity for ``account_id``."""
    try:
        identity = proxy_identity(request)
    except ValueError:
        return False
    if identity is None:
        return False
    matched = session.scalar(
        select(FederatedIdentity.id).where(
            FederatedIdentity.provider_key == "trusted-proxy",
            FederatedIdentity.subject == identity.user,
            FederatedIdentity.account_id == account_id,
        )
    )
    return matched is not None


def require_recent_auth(
    session: Session,
    principal: AuthPrincipal,
    now_ts: int,
    *,
    max_age_seconds: int,
    request: Request | None = None,
    allow_trusted_proxy_step_up: bool = False,
) -> None:
    """Require a recently verified authentication before sensitive account mutations.

    When ``allow_trusted_proxy_step_up`` is True, a proxy-only OAuth session
    (whose ``verified_authenticated_at`` is ``None``) may still satisfy the
    recent-auth window if the current request arrives through the configured
    trusted proxy with an identity header matching ``principal.account`` and
    the session itself is within ``max_age_seconds``.
    """
    max_age = max_age_seconds
    org_reauth = session.scalar(
        select(func.min(OrganizationSecurityPolicy.admin_reauth_seconds))
        .select_from(OrganizationMember)
        .join(
            OrganizationSecurityPolicy,
            OrganizationSecurityPolicy.organization_id == OrganizationMember.organization_id,
        )
        .where(
            OrganizationMember.account_id == principal.account.id,
            OrganizationMember.role == "administrator",
            OrganizationSecurityPolicy.admin_reauth_seconds.is_not(None),
            OrganizationSecurityPolicy.admin_reauth_seconds > 0,
        )
    )
    if org_reauth is not None:
        max_age = min(max_age, int(org_reauth))
    if (
        principal.verified_authenticated_at is not None
        and now_ts - principal.verified_authenticated_at <= max_age
    ):
        return
    if (
        allow_trusted_proxy_step_up
        and request is not None
        and principal.session_id is not None
        and now_ts - principal.authenticated_at <= max_age
        and _trusted_proxy_matches_account(session, request, principal.account.id)
    ):
        return
    raise HTTPException(
        401,
        "reauthentication_required",
        headers={
            "WWW-Authenticate": (
                f'Bearer error="insufficient_user_authentication", max_age="{max_age}"'
            )
        },
    )


def ensure_account_security(session: Session, account_id: str) -> AccountSecurity:
    """Get or lazily create the account's security row without committing."""
    existing = session.get(AccountSecurity, account_id)
    if existing is not None:
        return existing
    row = AccountSecurity(account_id=account_id, status="active", failed_login_count=0)
    try:
        # The savepoint keeps the request transaction usable when a concurrent
        # request wins the primary-key insert.
        with session.begin_nested():
            session.add(row)
            session.flush()
    except IntegrityError:
        existing = session.get(AccountSecurity, account_id, populate_existing=True)
        if existing is None:
            raise
        return existing
    return row


def password_policy_error(password: str, policy: EffectivePolicy) -> str | None:
    """Return the first complexity rule the password breaks, or None."""
    if len(password) < policy.password_min_length:
        return f"password must be at least {policy.password_min_length} characters"
    classes = 0
    classes += any("a" <= ch <= "z" for ch in password)
    classes += any("A" <= ch <= "Z" for ch in password)
    classes += any("0" <= ch <= "9" for ch in password)
    classes += any(not (ch.isascii() and ch.isalnum()) for ch in password)
    if classes < policy.password_min_classes:
        return (
            f"password must use at least {policy.password_min_classes} of: "
            "lowercase, uppercase, digits, symbols"
        )
    return None


def record_failed_login(
    session: Session, account_id: str, now_ts: int, policy: EffectivePolicy
) -> None:
    """Atomically count a failed password attempt and lock the account at the threshold."""
    ensure_account_security(session, account_id)
    count = session.execute(
        update(AccountSecurity)
        .where(AccountSecurity.account_id == account_id)
        .values(failed_login_count=AccountSecurity.failed_login_count + 1)
        .returning(AccountSecurity.failed_login_count)
    ).scalar_one()
    if policy.lockout_threshold and count >= policy.lockout_threshold:
        session.execute(
            update(AccountSecurity)
            .where(AccountSecurity.account_id == account_id)
            .values(locked_until=now_ts + (policy.lockout_seconds or 0), failed_login_count=0)
        )
    session.commit()


def record_successful_login(
    session: Session, account_id: str, now_ts: int, *, commit: bool = True
) -> None:
    """Reset lockout counters; start the rotation clock the first time it is seen."""
    security = ensure_account_security(session, account_id)
    security.failed_login_count = 0
    security.locked_until = None
    if security.password_changed_at is None:
        security.password_changed_at = now_ts
    if commit:
        session.commit()


def credential_expired(
    policy: EffectivePolicy, *, authenticated_at: int, last_activity_at: int, now_ts: int
) -> bool:
    """True when the idle or absolute session limit has passed."""
    if policy.absolute_lifetime and authenticated_at + policy.absolute_lifetime <= now_ts:
        return True
    return bool(policy.idle_timeout and now_ts - last_activity_at > policy.idle_timeout)


def password_login_allowed(session: Session, account_id: str) -> bool:
    """False when an org of the account requires SSO and it is not that org's break-glass admin."""
    provider = OrganizationIdentityProvider
    blocking = session.execute(
        select(provider.break_glass_account_id, OrganizationMember.role)
        .join(OrganizationMember, OrganizationMember.organization_id == provider.organization_id)
        .where(
            OrganizationMember.account_id == account_id,
            provider.enabled.is_(True),
            provider.allow_builtin_accounts.is_(False),
        )
    ).all()
    return all(
        break_glass == account_id and role == "administrator" for break_glass, role in blocking
    )


def require_not_break_glass(session: Session, organization_id: str, account_id: str) -> None:
    """Refuse to demote or remove the org's break-glass account; clear it on the provider first."""
    break_glass = session.scalar(
        select(OrganizationIdentityProvider.id).where(
            OrganizationIdentityProvider.organization_id == organization_id,
            OrganizationIdentityProvider.break_glass_account_id == account_id,
        )
    )
    if break_glass is not None:
        raise HTTPException(422, "account is the organization's break-glass administrator")


def is_deactivated(session: Session, account_id: str) -> bool:
    """True when SCIM deactivated the account."""
    status = session.scalar(
        select(AccountSecurity.status).where(AccountSecurity.account_id == account_id)
    )
    return status == "deactivated"


def active_admin_count(
    session: Session, organization_id: str, *, excluding: str | None = None
) -> int:
    """The organization's administrators whose accounts are not deactivated."""
    query = (
        select(func.count())
        .select_from(OrganizationMember)
        .outerjoin(AccountSecurity, AccountSecurity.account_id == OrganizationMember.account_id)
        .where(
            OrganizationMember.organization_id == organization_id,
            OrganizationMember.role == "administrator",
            or_(AccountSecurity.status.is_(None), AccountSecurity.status != "deactivated"),
        )
    )
    if excluding is not None:
        query = query.where(OrganizationMember.account_id != excluding)
    return session.scalar(query) or 0


def is_last_active_admin(session: Session, organization_id: str, account_id: str) -> bool:
    """True when the account is an administrator and no other active administrator remains.

    Demoting, removing, or deactivating it would leave the organization without
    an administrator who can sign in.
    """
    # Lock the organization row on transactional backends (PostgreSQL) with
    # FOR NO KEY UPDATE so concurrent demotions/removals serialize without
    # deadlocking against foreign-key FOR KEY SHARE locks (e.g. SCIM inserts).
    session.execute(
        select(Organization.id)
        .where(Organization.id == organization_id)
        .with_for_update(key_share=True)
    )
    return (
        organization_role(session, organization_id, account_id) == "administrator"
        and active_admin_count(session, organization_id, excluding=account_id) == 0
    )


def revoke_account_credentials(session: Session, account_id: str, now_ts: int) -> None:
    """Public wrapper revoking every live OAuth session and personal token of an account."""
    _revoke_credentials(session, account_id, now_ts)


def _revoke_credentials(session: Session, account_id: str, now_ts: int) -> None:
    """Revoke every live OAuth family and personal token of the account."""
    from geolibre_server_api.auth import backfill_account_policies

    session.execute(
        update(OAuthSession)
        .where(OAuthSession.account_id == account_id, OAuthSession.revoked_at.is_(None))
        .values(revoked_at=now_ts)
    )
    # Legacy tokens get a policy row first so the revocation below covers them.
    # The caller owns the transaction, so the backfill must not commit.
    backfill_account_policies(session, account_id, commit=False)
    session.execute(
        update(PersonalTokenPolicy)
        .where(
            PersonalTokenPolicy.token_digest.in_(
                select(Token.digest).where(Token.account_id == account_id)
            ),
            PersonalTokenPolicy.revoked_at.is_(None),
        )
        .values(revoked_at=now_ts)
    )


def deactivate_account(session: Session, account_id: str, now_ts: int) -> None:
    """Deactivate the account and revoke every OAuth family and personal token.

    The caller commits, so the status flip and the revocations land together.
    """
    security = ensure_account_security(session, account_id)
    security.status = "deactivated"
    security.deactivated_at = now_ts
    _revoke_credentials(session, account_id, now_ts)


def reactivate_account(session: Session, account_id: str, now_ts: int) -> None:
    """Allow sign-in again; nothing issued before or during the deactivation survives.

    Only a deactivated account changes: credentials minted while it was
    deactivated (a code exchange racing the deactivation) are revoked too, and
    an already active account keeps its sessions.
    """
    reactivated = session.execute(
        update(AccountSecurity)
        .where(AccountSecurity.account_id == account_id, AccountSecurity.status == "deactivated")
        .values(status="active", deactivated_at=None)
    ).rowcount
    if reactivated:
        _revoke_credentials(session, account_id, now_ts)
