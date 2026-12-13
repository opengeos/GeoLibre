"""Identity routes (accounts, personal access tokens, and session management)."""

from __future__ import annotations

import uuid
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from geolibre_server_api.auth import (
    ACCOUNT_EMAIL_REAUTH_MAX_AGE_SECONDS,
    LOGIN_ERRORS,
    MANAGEMENT_SCOPE,
    PAT_MAX_DAYS,
    SCOPE_ORDER,
    USERNAME_RE,
    AuthPrincipal,
    PasswordLoginError,
    _mfa_lockout_policy,
    account_json,
    backfill_policy,
    bearer_challenge,
    get_clock,
    get_session,
    iso_ts,
    issue_token,
    normalize_email,
    now,
    password_hash,
    require_scope,
    required_principal,
    revoke_account_oauth_sessions,
    validate_pat_scopes,
    verify_password_login,
)
from geolibre_server_api.auth_models import (
    Account,
    OAuthSession,
    PersonalTokenPolicy,
    Token,
)
from geolibre_server_api.enterprise_models import AccountSecurity
from geolibre_server_api.policy import (
    effective_policy,
    ensure_account_security,
    password_policy_error,
    record_failed_login,
    record_successful_login,
    require_recent_auth,
)

# ---------------------------------------------------------------------------
# Identity routes (accounts and personal tokens)
# ---------------------------------------------------------------------------


class TokenIssueRequest(BaseModel):
    """Credential body for account creation and token login.

    The scope/lifetime fields are additive so old clients keep working. The
    plan's documented ``invalid_scope`` (400) rejection for scope/lifetime
    values is enforced in the routes, not by Pydantic, so the error
    vocabulary matches the contract.
    """

    username: str = Field(max_length=39)
    password: str = Field(max_length=1024)
    name: str | None = Field(default=None, max_length=100)
    scopes: list[str] | None = None
    expiresInDays: int | None = None
    totpCode: str | None = Field(default=None, max_length=32)


class AccountCreateRequest(TokenIssueRequest):
    """Account-creation body: the token-login fields plus an optional email."""

    email: str | None = Field(default=None, max_length=320)


class AccountPatch(BaseModel):
    """Editable account settings. Only the email address is mutable today."""

    email: str | None = Field(max_length=320)

    model_config = {"extra": "forbid"}


class RevokeOtherSessionsRequest(BaseModel):
    currentSessionId: str

    model_config = {"extra": "forbid"}


class PasswordChangeRequest(BaseModel):
    """Body for ``POST /api/account/password``."""

    username: str = Field(max_length=39)
    current_password: str = Field(alias="currentPassword", max_length=1024)
    new_password: str = Field(alias="newPassword", max_length=1024)
    totp_code: str | None = Field(default=None, alias="totpCode", max_length=32)

    model_config = {"extra": "forbid", "populate_by_name": True}


def owned_project_session(
    session: Session, account_id: str, session_id: str, now_ts: int, *, lock: bool = False
) -> OAuthSession:
    query = select(OAuthSession).where(
        OAuthSession.id == session_id,
        OAuthSession.account_id == account_id,
        OAuthSession.kind == "project",
        OAuthSession.revoked_at.is_(None),
        OAuthSession.expires_at > now_ts,
    )
    if lock:
        query = query.with_for_update()
    project = session.scalar(query)
    if project is None:
        raise HTTPException(404, "not found")
    return project


def backfill_account_policies(session: Session, account_id: str, *, commit: bool = True) -> None:
    """Give every legacy token of the account a policy row.

    Args:
        session: The request session.
        account_id: Account whose legacy tokens are backfilled.
        commit: Commit per row; pass False when the caller owns the transaction.
    """
    missing = session.scalars(
        select(Token.digest)
        .outerjoin(PersonalTokenPolicy, PersonalTokenPolicy.token_digest == Token.digest)
        .where(Token.account_id == account_id, PersonalTokenPolicy.id.is_(None))
    ).all()
    for digest in missing:
        backfill_policy(session, digest, commit=commit)


def _validate_pat_lifetime(days: int | None) -> None:
    """Reject an explicit token lifetime outside the accepted 1-365 day range."""
    if days is not None and not (1 <= days <= PAT_MAX_DAYS):
        raise HTTPException(400, "invalid_request")


def build_identity_router() -> APIRouter:
    """Build the identity routes (accounts, token issuance, /api/users/me)."""
    router = APIRouter()

    @router.post("/api/accounts", status_code=201)
    def create_account(
        body: AccountCreateRequest,
        request: Request,
        session: Session = Depends(get_session),
    ):
        """Create an account and return its bootstrap personal API token once."""
        if not getattr(request.app.state, "allow_self_registration", True):
            raise HTTPException(403, "self-registration is disabled")
        _validate_pat_lifetime(body.expiresInDays)
        # Validate the token policy before creating anything. A bad scope
        # request must not reserve the username without returning a credential.
        validate_pat_scopes(body.scopes)
        username = body.username.strip()
        if not USERNAME_RE.fullmatch(username):
            raise HTTPException(422, "username must be 3-39 lowercase letters, digits, or hyphens")
        if len(body.password) < 8:
            raise HTTPException(422, "password must be at least 8 characters")
        email = normalize_email(body.email)
        if session.scalar(select(Account.id).where(Account.username == username)):
            raise HTTPException(409, "username already exists")
        if email and session.scalar(select(Account.id).where(Account.email == email)):
            raise HTTPException(409, "email already exists")

        account = Account(
            id=str(uuid.uuid4()),
            username=username,
            email=email,
            password_hash=password_hash(body.password),
            created_at=now(),
        )
        session.add(account)
        session.add(
            AccountSecurity(account_id=account.id, password_changed_at=get_clock(request)())
        )
        try:
            session.flush()
        except IntegrityError:
            # The check above and this flush are not atomic, so two requests
            # racing for one username can both pass it. The loser rolls the
            # whole account/token transaction back and receives the stable 409.
            session.rollback()
            raise HTTPException(409, "username or email already exists") from None
        token, extra = issue_token(
            session,
            account,
            name=body.name,
            scopes=body.scopes,
            expires_in_days=body.expiresInDays,
            clock=get_clock(request),
            commit=False,
        )
        session.commit()
        return {"account": account_json(account), "token": token, **extra}

    @router.post("/api/auth/token")
    def login(
        body: TokenIssueRequest,
        request: Request,
        session: Session = Depends(get_session),
    ):
        """Exchange account credentials for a personal API token."""
        from geolibre_server_api.account_lifecycle import record_audit_event, verify_account_mfa

        _validate_pat_lifetime(body.expiresInDays)
        validate_pat_scopes(body.scopes)
        now_ts = get_clock(request)()
        try:
            account = verify_password_login(
                session, body.username, body.password, now_ts, record_success=False
            )
        except PasswordLoginError as exc:
            status, message = LOGIN_ERRORS[exc.code]
            raise HTTPException(status, message) from None
        mfa_ok, mfa_err = verify_account_mfa(session, account.id, body.totpCode, now_ts)
        if not mfa_ok:
            if mfa_err == "invalid_mfa_code":
                record_failed_login(
                    session, account.id, now_ts, _mfa_lockout_policy(session, account.id)
                )
            raise HTTPException(401, mfa_err or "mfa_required")
        record_successful_login(session, account.id, now_ts, commit=False)
        token, extra = issue_token(
            session,
            account,
            name=body.name,
            scopes=body.scopes,
            expires_in_days=body.expiresInDays,
            clock=get_clock(request),
            commit=False,
        )
        record_audit_event(
            session,
            timestamp=now_ts,
            actor_account_id=account.id,
            action="auth.token.issue",
            resource_type="token",
            resource_id=extra.get("tokenId"),
        )
        session.commit()
        return {"account": account_json(account), "token": token, **extra}

    @router.post("/api/account/password", status_code=204)
    def change_password(
        body: PasswordChangeRequest,
        request: Request,
        session: Session = Depends(get_session),
    ):
        """Change a password with the current one; works after the password expired."""
        from geolibre_server_api.account_lifecycle import record_audit_event, verify_account_mfa

        now_ts = get_clock(request)()
        try:
            account = verify_password_login(
                session,
                body.username,
                body.current_password,
                now_ts,
                allow_expired=True,
                record_success=False,
            )
        except PasswordLoginError as exc:
            status, message = LOGIN_ERRORS[exc.code]
            raise HTTPException(status, message) from None
        mfa_ok, mfa_err = verify_account_mfa(session, account.id, body.totp_code, now_ts)
        if not mfa_ok:
            if mfa_err == "invalid_mfa_code":
                record_failed_login(
                    session, account.id, now_ts, _mfa_lockout_policy(session, account.id)
                )
            raise HTTPException(401, mfa_err or "mfa_required")
        if body.new_password == body.current_password:
            raise HTTPException(422, "new password must differ from the current password")
        error = password_policy_error(body.new_password, effective_policy(session, account.id))
        if error:
            raise HTTPException(422, error)
        # Lock the account row so concurrent OAuth code exchanges serialize
        # against password rotation on READ COMMITTED backends (PostgreSQL).
        session.execute(select(Account.id).where(Account.id == account.id).with_for_update())
        record_successful_login(session, account.id, now_ts, commit=False)
        account.password_hash = password_hash(body.new_password)
        ensure_account_security(session, account.id).password_changed_at = now_ts
        # Revoke active OAuth sessions on password change so compromised or
        # stale interactive sessions cannot survive credential rotation.
        revoke_account_oauth_sessions(session, account.id, now_ts)
        record_audit_event(
            session,
            timestamp=now_ts,
            actor_account_id=account.id,
            action="account.password.change",
            resource_type="account",
            resource_id=account.id,
        )
        session.commit()
        return Response(status_code=204)

    @router.delete("/api/auth/token", status_code=204)
    def revoke(
        request: Request,
        principal: AuthPrincipal = Depends(required_principal),
        session: Session = Depends(get_session),
    ):
        """Revoke a PAT or the presented OAuth access token's entire family."""
        if principal.session_id is not None:
            # Revoke the whole session family, never just the presented access
            # token row.
            session.execute(
                update(OAuthSession)
                .where(OAuthSession.id == principal.session_id, OAuthSession.revoked_at.is_(None))
                .values(revoked_at=get_clock(request)())
            )
        else:
            session.execute(delete(Token).where(Token.digest == principal.credential_id))
            session.execute(
                delete(PersonalTokenPolicy).where(
                    PersonalTokenPolicy.token_digest == principal.credential_id
                )
            )
        session.commit()

    @router.get("/api/account")
    def get_account(response: Response, principal: AuthPrincipal = Depends(required_principal)):
        """Return the authenticated account."""
        response.headers["Cache-Control"] = "private, no-store"
        return {"account": account_json(principal.account)}

    @router.patch("/api/account")
    def patch_account(
        body: AccountPatch,
        response: Response,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope("write:projects")),
        session: Session = Depends(get_session),
    ):
        """Change the account's email address (``null`` clears it).

        Changing or clearing the email affects email-addressed invitations and
        password reset delivery, so it requires write:projects and recent
        authentication, clears prior email verification, and invalidates
        outstanding verification and password-reset tokens.
        """
        from geolibre_server_api.account_lifecycle import (
            AccountEmailVerification,
            AccountLifecycleToken,
            account_email_lock,
            record_audit_event,
        )

        account_id = principal.account.id
        now_ts = get_clock(request)()
        require_recent_auth(
            session,
            principal,
            now_ts,
            max_age_seconds=ACCOUNT_EMAIL_REAUTH_MAX_AGE_SECONDS,
            request=request,
            allow_trusted_proxy_step_up=True,
        )
        email = normalize_email(body.email)
        # End any read transaction from dependency/policy checks before waiting
        # on the process-local account mutex so no pooled connection or SQLite
        # writer slot is held while blocked.
        session.rollback()
        with account_email_lock(account_id):
            account = session.scalar(
                select(Account)
                .where(Account.id == account_id)
                .with_for_update(key_share=True)
                .execution_options(populate_existing=True)
            )
            assert account is not None
            if email and session.scalar(
                select(Account.id).where(Account.email == email, Account.id != account.id)
            ):
                raise HTTPException(409, "email already exists")
            previous_email = account.email.strip().lower() if account.email else None
            email_changed = email != previous_email
            try:
                account.email = email
                session.flush()
                if email_changed or email is None:
                    session.execute(
                        delete(AccountEmailVerification).where(
                            AccountEmailVerification.account_id == account.id
                        )
                    )
                if email_changed:
                    session.execute(
                        update(AccountLifecycleToken)
                        .where(
                            AccountLifecycleToken.account_id == account.id,
                            AccountLifecycleToken.purpose.in_(("email_verify", "password_reset")),
                            AccountLifecycleToken.consumed_at.is_(None),
                        )
                        .values(consumed_at=now_ts)
                    )
                    record_audit_event(
                        session,
                        timestamp=now_ts,
                        actor_account_id=account.id,
                        action="account.email.update",
                        resource_type="account",
                        resource_id=account.id,
                        detail={"cleared": email is None},
                    )
                session.commit()
            except IntegrityError:
                session.rollback()
                raise HTTPException(409, "email already exists") from None
            payload = account_json(account)
        response.headers["Cache-Control"] = "private, no-store"
        return {"account": payload}

    @router.get("/api/users/me")
    def get_current_user(
        response: Response, principal: AuthPrincipal = Depends(required_principal)
    ):
        """Return the account, effective scopes, and OAuth session ID when present."""
        response.headers["Cache-Control"] = "private, no-store"
        return {
            "user": account_json(principal.account),
            "sessionId": principal.session_id,
            "scopes": sorted(principal.scopes, key=SCOPE_ORDER.index),
        }

    @router.get("/api/auth/sessions")
    def list_auth_sessions(
        response: Response,
        request: Request,
        limit: int = Query(50, ge=1, le=100),
        offset: int = Query(0, ge=0),
        currentSessionId: str | None = None,
        principal: AuthPrincipal = Depends(require_scope(MANAGEMENT_SCOPE)),
        session: Session = Depends(get_session),
    ):
        """List active project grants and personal tokens, never manager grants.

        Legacy PATs are backfilled before exposure because their policy row
        carries the public revocable ID; the per-account SELECT plus any
        single-row commits is deliberate and cheap for typical accounts. Rows
        are then sorted and sliced in Python rather than in SQL so the
        mixed-kind ordering (oauth + personal-token) stays deterministic and
        the total reflects every active credential family.
        """
        now_ts = get_clock(request)()
        account_id = principal.account.id
        if currentSessionId is not None:
            owned_project_session(session, account_id, currentSessionId, now_ts)
        backfill_account_policies(session, account_id)

        rows: list[tuple[float, dict]] = []
        for grant in session.scalars(
            select(OAuthSession).where(
                OAuthSession.account_id == account_id,
                OAuthSession.kind == "project",
                OAuthSession.revoked_at.is_(None),
                OAuthSession.expires_at > now_ts,
            )
        ):
            rows.append(
                (
                    float(grant.created_at),
                    {
                        "id": grant.id,
                        "kind": "oauth",
                        "clientId": grant.client_id,
                        "label": grant.label,
                        "scopes": grant.scope.split(),
                        "createdAt": iso_ts(grant.created_at),
                        "lastUsedAt": iso_ts(grant.last_used_at)
                        if grant.last_used_at is not None
                        else None,
                        "expiresAt": iso_ts(grant.expires_at),
                        "current": grant.id == currentSessionId,
                        "legacy": False,
                    },
                )
            )
        policies = session.execute(
            select(Token, PersonalTokenPolicy)
            .join(PersonalTokenPolicy, PersonalTokenPolicy.token_digest == Token.digest)
            .where(
                Token.account_id == account_id,
                PersonalTokenPolicy.revoked_at.is_(None),
                or_(
                    PersonalTokenPolicy.expires_at.is_(None),
                    PersonalTokenPolicy.expires_at > now_ts,
                ),
            )
        )
        for token, policy in policies:
            rows.append(
                (
                    datetime.fromisoformat(token.created_at.replace("Z", "+00:00")).timestamp(),
                    {
                        "id": policy.id,
                        "kind": "personal-token",
                        "clientId": None,
                        "label": policy.label,
                        "scopes": policy.scope.split(),
                        "createdAt": token.created_at,
                        "lastUsedAt": iso_ts(policy.last_used_at)
                        if policy.last_used_at is not None
                        else None,
                        "expiresAt": iso_ts(policy.expires_at)
                        if policy.expires_at is not None
                        else None,
                        "current": False,
                        "legacy": policy.legacy,
                    },
                )
            )
        rows.sort(key=lambda entry: (entry[0], entry[1]["id"]), reverse=True)
        response.headers["Cache-Control"] = "private, no-store"
        return {
            "sessions": [item for _, item in rows[offset : offset + limit]],
            "limit": limit,
            "offset": offset,
            "total": len(rows),
        }

    @router.delete("/api/auth/sessions/{session_id}", status_code=204)
    def revoke_auth_session(
        session_id: str,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope(MANAGEMENT_SCOPE)),
        session: Session = Depends(get_session),
    ):
        """Revoke an owned session family or a PAT by its public UUID."""
        account_id = principal.account.id
        grant = session.scalar(
            select(OAuthSession.id).where(
                OAuthSession.id == session_id,
                OAuthSession.account_id == account_id,
                OAuthSession.kind == "project",
            )
        )
        if grant is not None:
            session.execute(
                update(OAuthSession)
                .where(OAuthSession.id == grant, OAuthSession.revoked_at.is_(None))
                .values(revoked_at=get_clock(request)())
            )
        else:
            backfill_account_policies(session, account_id)
            policy = session.scalar(
                select(PersonalTokenPolicy.id)
                .join(Token, Token.digest == PersonalTokenPolicy.token_digest)
                .where(PersonalTokenPolicy.id == session_id, Token.account_id == account_id)
            )
            if policy is None:
                raise HTTPException(404, "not found")
            session.execute(
                update(PersonalTokenPolicy)
                .where(PersonalTokenPolicy.id == policy, PersonalTokenPolicy.revoked_at.is_(None))
                .values(revoked_at=get_clock(request)())
            )
        session.commit()

    @router.post("/api/auth/sessions/revoke-others", status_code=204)
    def revoke_other_auth_sessions(
        body: RevokeOtherSessionsRequest,
        request: Request,
        principal: AuthPrincipal = Depends(require_scope(MANAGEMENT_SCOPE)),
        session: Session = Depends(get_session),
    ):
        """Atomically retire all other credential families and every PAT."""
        account_id = principal.account.id
        now_ts = get_clock(request)()
        backfill_account_policies(session, account_id)
        # Lock the calling manager and the kept project family before mutating
        # anything; refresh and revocation serialize on OAuthSession rows.
        manager = session.scalar(
            select(OAuthSession)
            .where(
                OAuthSession.id == principal.session_id,
                OAuthSession.account_id == account_id,
                OAuthSession.kind == "management",
                OAuthSession.revoked_at.is_(None),
                OAuthSession.expires_at > now_ts,
            )
            .with_for_update()
        )
        if manager is None:
            raise HTTPException(
                401, "invalid or expired token", headers=bearer_challenge("invalid_token")
            )
        owned_project_session(session, account_id, body.currentSessionId, now_ts, lock=True)
        session.execute(
            update(OAuthSession)
            .where(
                OAuthSession.account_id == account_id,
                OAuthSession.id.not_in((body.currentSessionId, manager.id)),
                OAuthSession.revoked_at.is_(None),
            )
            .values(revoked_at=now_ts)
        )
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
        session.commit()

    return router
