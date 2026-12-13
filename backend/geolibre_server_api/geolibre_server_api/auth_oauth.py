"""OAuth 2.0 Authorization Code + PKCE (S256) routes, consent UI, and helpers."""

from __future__ import annotations

import hmac
import html
import secrets
import uuid
from urllib.parse import parse_qs, urlencode, urlparse

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from sqlalchemy import func, select, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from geolibre_server_api.auth import (
    ADMIN_ORG_SCOPE,
    BROWSER_COOKIE,
    CONSENT_LOGIN_ERRORS,
    DEACTIVATED_MESSAGE,
    KNOWN_SCOPES,
    MANAGEMENT_SCOPE,
    MANAGEMENT_TTL_SECONDS,
    MAX_FORM_BYTES,
    MAX_PENDING_PER_BINDING,
    PKCE_CHALLENGE_RE,
    PKCE_VERIFIER_RE,
    RESERVED_SCOPES,
    SCOPE_ORDER,
    STATE_RE,
    OAuthClient,
    OAuthConfig,
    PasswordLoginError,
    _mfa_lockout_policy,
    base64url_sha256,
    cleanup_expired_security_rows,
    get_clock,
    get_session,
    token_digest,
    verify_password_login,
)
from geolibre_server_api.auth_models import (
    Account,
    OAuthAccessToken,
    OAuthAuthorizationCode,
    OAuthRefreshToken,
    OAuthSession,
)
from geolibre_server_api.enterprise_models import (
    OidcLoginState,
    OrganizationIdentityProvider,
    OrganizationSecurityPolicy,
)
from geolibre_server_api.org_models import Organization
from geolibre_server_api.policy import (
    credential_expired,
    effective_policy,
    is_deactivated,
    record_failed_login,
    record_successful_login,
)
from geolibre_server_api.proxy_identity import proxy_identity

# ---------------------------------------------------------------------------
# OAuth scope/URL helpers shared by the authorize and exchange paths
# ---------------------------------------------------------------------------


def canonical_scope(scope: str) -> str:
    return " ".join(sorted(scope.split(), key=SCOPE_ORDER.index))


def parse_scope_set(scope: str) -> frozenset[str] | None:
    parts = scope.split()
    if not parts or len(parts) != len(set(parts)):
        return None
    if any(part not in KNOWN_SCOPES or part in RESERVED_SCOPES for part in parts):
        return None
    if MANAGEMENT_SCOPE in parts and len(parts) != 1:
        return None
    return frozenset(parts)


def validate_authorize_scope(client: OAuthClient, scope: str) -> str | None:
    """Return the OAuth error code, or None when the scope set is acceptable."""
    parts = parse_scope_set(scope)
    if parts is None or not parts.issubset(client.scopes):
        return "invalid_scope"
    return None


def scope_description(scope: str) -> str:
    return {
        "read:projects": "List and open your projects, including private ones",
        "write:projects": "Create, update, and delete your projects",
        "share:public": "Make your projects publicly visible",
        MANAGEMENT_SCOPE: (
            "List and revoke every sign-in session and personal token on your account"
        ),
        ADMIN_ORG_SCOPE: (
            "Manage organization security policies, identity providers, SCIM tokens, and audit logs"
        ),
    }[scope]


def no_store_redirect(url: str) -> RedirectResponse:
    response = RedirectResponse(url, status_code=303)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


def append_redirect_params(redirect_uri: str, params: list[tuple[str, str]]) -> str:
    separator = "&" if "?" in redirect_uri else "?"
    return redirect_uri + separator + urlencode(params)


def oauth_success_url(issuer: str, redirect_uri: str, code: str, state: str) -> str:
    return append_redirect_params(redirect_uri, [("code", code), ("state", state), ("iss", issuer)])


def oauth_error_redirect(
    issuer: str, redirect_uri: str, error: str, state: str
) -> RedirectResponse:
    params: list[tuple[str, str]] = [("error", error)]
    if state:
        params.append(("state", state))
    params.append(("iss", issuer))
    return no_store_redirect(append_redirect_params(redirect_uri, params))


def authorization_html_response(
    body: str,
    status: int = 200,
    *,
    form_redirect_uri: str | None = None,
    sso_form_action: bool = False,
) -> HTMLResponse:
    response = HTMLResponse(body, status_code=status)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    # Send only the issuer origin to the consent POST (needed for browser
    # validation), never the authorization URL's state/challenge query.
    response.headers["Referrer-Policy"] = "origin"
    # Some browsers apply form-action to the 303 after the consent POST, so the
    # registered callback origin must be allowed even though the form posts here.
    form_action = "'self'"
    if form_redirect_uri is not None:
        redirect = urlparse(form_redirect_uri)
        callback_source = (
            f"{redirect.scheme}://{redirect.netloc}" if redirect.netloc else f"{redirect.scheme}:"
        )
        form_action += f" {callback_source}"
    if sso_form_action:
        # The single sign-on POST is answered with a 303 to the organization's
        # identity provider, whose endpoints are https-only.
        form_action += " https:"
    response.headers["Content-Security-Policy"] = (
        f"default-src 'none'; form-action {form_action}; frame-ancestors 'none'; base-uri 'none'"
    )
    response.headers["X-Frame-Options"] = "DENY"
    return response


def oauth_error_page(status: int, code: str, message: str) -> HTMLResponse:
    body = (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<title>Sign-in error</title></head><body>"
        f"<h1>Sign-in error</h1><p>{html.escape(code)}: {html.escape(message)}</p>"
        "</body></html>"
    )
    return authorization_html_response(body, status)


def render_consent_form(
    config: OAuthConfig,
    client: OAuthClient,
    redirect_uri: str,
    interaction_id: str,
    csrf_value: str,
    label: str,
    scope: str,
    error: str | None,
    *,
    sso_available: bool = False,
    proxy_user: str | None = None,
    reauth: bool = False,
    requested_max_age: int | None = None,
) -> str:
    scope_items = "".join(
        f"<li>{html.escape(scope_description(s))}</li>" for s in canonical_scope(scope).split()
    )
    error_html = f"<p role='alert'>{html.escape(error)}</p>" if error else ""
    if proxy_user is not None:
        credentials_html = (
            "<p>Signed in through your organization's proxy as "
            f"<strong>{html.escape(proxy_user)}</strong>.</p>"
        )
        allow_text = "Allow"
    else:
        credentials_html = (
            "<label>Username <input type='text' name='username' "
            "autocomplete='username' required></label>"
            "<label>Password <input type='password' name='password' "
            "autocomplete='current-password' required></label>"
            "<label>Authenticator or backup code (if MFA enabled) "
            "<input type='text' name='totp_code' autocomplete='one-time-code'></label>"
        )
        allow_text = "Sign in and allow"
    reauth_inputs = ""
    if requested_max_age is not None:
        reauth_inputs += f"<input type='hidden' name='max_age' value='{requested_max_age}'>"
    if reauth or requested_max_age is not None:
        reauth_inputs += "<input type='hidden' name='reauth' value='1'>"
    sso_html = ""
    if sso_available and proxy_user is None:
        sso_html = (
            "<form method='post'>"
            f"<input type='hidden' name='interaction' value='{html.escape(interaction_id)}'>"
            f"<input type='hidden' name='csrf' value='{html.escape(csrf_value)}'>"
            f"<input type='hidden' name='label' value='{html.escape(label)}'>"
            f"{reauth_inputs}"
            "<label>Organization <input type='text' name='organization' "
            "autocomplete='organization' required></label>"
            "<button type='submit' name='decision' value='sso'>"
            "Sign in with your organization</button>"
            "</form>"
        )
    return (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<title>Authorize GeoLibre</title></head><body>"
        f"<h1>Authorize {html.escape(client.name)}</h1>"
        f"<p>Sign in to <strong>{html.escape(config.issuer)}</strong> and allow "
        f"<strong>{html.escape(client.name)}</strong> to access your account.</p>"
        f"<p>You will be returned to <strong>{html.escape(redirect_uri)}</strong>.</p>"
        "<h2>Requested access</h2>"
        f"<ul>{scope_items}</ul>"
        f"{error_html}"
        "<form method='post'>"
        f"<input type='hidden' name='interaction' value='{html.escape(interaction_id)}'>"
        f"<input type='hidden' name='csrf' value='{html.escape(csrf_value)}'>"
        f"{reauth_inputs}"
        "<label>Device label <input type='text' name='label' maxlength='100' "
        f"value='{html.escape(label)}'></label>"
        f"{credentials_html}"
        f"<button type='submit' name='decision' value='allow'>{allow_text}</button>"
        "<button type='submit' name='decision' value='cancel' formnovalidate>Cancel</button>"
        "</form>"
        f"{sso_html}"
        "</body></html>"
    )


def oauth_token_error(status: int, error: str) -> JSONResponse:
    response = JSONResponse({"error": error}, status_code=status)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


def oauth_token_response(payload: dict, status: int = 200) -> JSONResponse:
    response = JSONResponse(payload, status_code=status)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


def is_sqlite_lock_error(session: Session, exc: OperationalError) -> bool:
    """True only for SQLite lock exhaustion, never unrelated database faults."""
    return session.get_bind().dialect.name == "sqlite" and "locked" in str(exc.orig).lower()


# ---------------------------------------------------------------------------
# Bounded form parsing for the OAuth endpoints
# ---------------------------------------------------------------------------


def _is_form_content_type(request: Request) -> bool:
    return (
        request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        == "application/x-www-form-urlencoded"
    )


async def read_form_body(request: Request) -> bytes | None:
    """Read a bounded URL-encoded body asynchronously, if the content type matches."""
    if not _is_form_content_type(request):
        return None
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_FORM_BYTES:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def parse_form_fields(body: bytes) -> dict[str, str] | None:
    """Parse form fields, rejecting duplicate keys (None)."""
    try:
        text = body.decode("utf-8")
    except UnicodeDecodeError:
        return None
    parsed = parse_qs(text, keep_blank_values=True)
    fields: dict[str, str] = {}
    for key, values in parsed.items():
        if len(values) > 1:
            return None
        fields[key] = values[0]
    return fields


def same_origin_allowed(config: OAuthConfig, origin: str | None, referer: str | None) -> bool:
    """The consent POST must come from the issuer's own origin."""
    parsed_issuer = urlparse(config.issuer)
    issuer_origin = f"{parsed_issuer.scheme}://{parsed_issuer.netloc}"
    if origin:
        return origin == issuer_origin
    if referer:
        try:
            parsed = urlparse(referer)
            return f"{parsed.scheme}://{parsed.netloc}" == issuer_origin
        except ValueError:
            return False
    return False


def require_issuer_host(config: OAuthConfig):
    """Reject OAuth requests whose Host differs from the canonical issuer authority."""
    allowed_host = urlparse(config.issuer).netloc.lower()

    def dependency(request: Request) -> None:
        if (request.headers.get("host") or "").lower() != allowed_host:
            raise HTTPException(400, "invalid request host")

    return dependency


def metadata_json(config: OAuthConfig) -> dict:
    base = config.issuer
    return {
        "issuer": config.issuer,
        "authorization_endpoint": f"{base}/oauth/authorize",
        "token_endpoint": f"{base}/oauth/token",
        "revocation_endpoint": f"{base}/oauth/revoke",
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "token_endpoint_auth_methods_supported": ["none"],
        "revocation_endpoint_auth_methods_supported": ["none"],
        "code_challenge_methods_supported": ["S256"],
        "scopes_supported": list(SCOPE_ORDER),
        "authorization_response_iss_parameter_supported": True,
    }


# ---------------------------------------------------------------------------
# OAuth router: authorize (server-owned consent), token, revoke, discovery
# ---------------------------------------------------------------------------


def build_oauth_router(config: OAuthConfig) -> APIRouter:
    """Build the Authorization Code + S256 PKCE surface for an enabled server."""

    # The OIDC relying party layers above this module; import it here, not at
    # module load, so ``oidc`` can depend on ``auth``.
    from geolibre_server_api import oidc

    router = APIRouter(dependencies=[Depends(require_issuer_host(config))])
    # __Host- cookies require Secure; Safari rejects Secure cookies on HTTP
    # loopback, which is permitted only for local development by parse_issuer.
    secure_cookie = config.issuer.startswith("https://")
    browser_cookie = BROWSER_COOKIE if secure_cookie else "geolibre_oauth_browser"
    sso_redirect_uri = f"{config.issuer}/oauth/sso/callback"

    def _sso_available(session: Session, proxy_user: str | None) -> bool:
        """Offer organization sign-in when any provider is enabled (never in proxy mode)."""
        if proxy_user is not None:
            return False
        enabled = session.scalar(
            select(func.count())
            .select_from(OrganizationIdentityProvider)
            .where(OrganizationIdentityProvider.enabled.is_(True))
        )
        return (enabled or 0) > 0

    # -- GET /oauth/authorize: start a pending interaction and render consent --

    def _begin_authorization(
        request: Request,
        session: Session,
    ):
        params = request.query_params
        for key in (
            "response_type",
            "client_id",
            "redirect_uri",
            "scope",
            "state",
            "code_challenge",
            "code_challenge_method",
            "device_label",
            "max_age",
        ):
            if len(params.getlist(key)) > 1:
                return oauth_error_page(400, "invalid_request", "duplicate parameter")
        client_id = params.get("client_id", "")
        redirect_uri = params.get("redirect_uri", "")
        client = config.clients.get(client_id)
        # Validate client and redirect before any redirect response: an unknown
        # client or redirect never gets a Location header.
        if client is None or redirect_uri not in client.redirect_uris:
            return oauth_error_page(400, "invalid_request", "unknown client or redirect URI")
        state = params.get("state", "")
        # Never reflect an unbounded value into a redirect, including the
        # unsupported-response-type branch that precedes state validation.
        if len(state) > 512:
            return oauth_error_page(400, "invalid_request", "state too long")
        if params.get("response_type") != "code":
            return oauth_error_redirect(
                config.issuer, redirect_uri, "unsupported_response_type", state
            )
        if not STATE_RE.fullmatch(state):
            return oauth_error_redirect(config.issuer, redirect_uri, "invalid_request", state)
        scope = params.get("scope", "")
        scope_error = validate_authorize_scope(client, scope)
        if scope_error:
            return oauth_error_redirect(config.issuer, redirect_uri, scope_error, state)
        challenge = params.get("code_challenge", "")
        if not PKCE_CHALLENGE_RE.fullmatch(challenge):
            return oauth_error_redirect(config.issuer, redirect_uri, "invalid_request", state)
        if params.get("code_challenge_method") != "S256":
            return oauth_error_redirect(config.issuer, redirect_uri, "invalid_request", state)
        label = params.get("device_label", "") or client.name
        if len(label) > 100:
            return oauth_error_redirect(config.issuer, redirect_uri, "invalid_request", state)
        raw_max_age = params.get("max_age")
        requested_max_age: int | None = None
        if raw_max_age is not None:
            if not (raw_max_age.isascii() and raw_max_age.isdigit()) or len(raw_max_age) > 10:
                return oauth_error_redirect(config.issuer, redirect_uri, "invalid_request", state)
            requested_max_age = int(raw_max_age)
            if requested_max_age > 2_147_483_647:
                return oauth_error_redirect(config.issuer, redirect_uri, "invalid_request", state)
        reauth_requested = requested_max_age is not None
        try:
            identity = proxy_identity(request)
        except ValueError:
            return oauth_error_page(400, "invalid_request", "invalid proxy identity")
        proxy_user = identity.user if identity is not None else None

        now_ts = get_clock(request)()
        cleanup_expired_security_rows(session, now_ts)
        cookie_value: str | None = None
        cookie_digest: str | None = None
        existing = request.cookies.get(browser_cookie)
        if existing:
            existing_digest = token_digest(existing)
            # One browser cookie binds simultaneous consent forms for every
            # registered client; only the pending cap is per client.
            reusable = session.scalar(
                select(OAuthAuthorizationCode.id).where(
                    OAuthAuthorizationCode.browser_cookie_digest == existing_digest,
                    OAuthAuthorizationCode.interaction_expires_at > now_ts,
                )
            )
            if reusable is not None:
                cookie_value = existing
                cookie_digest = existing_digest
        if cookie_value is None:
            cookie_value = secrets.token_urlsafe(32)
            cookie_digest = token_digest(cookie_value)

        pending = session.scalar(
            select(func.count())
            .select_from(OAuthAuthorizationCode)
            .where(
                OAuthAuthorizationCode.client_id == client_id,
                OAuthAuthorizationCode.browser_cookie_digest == cookie_digest,
                OAuthAuthorizationCode.interaction_expires_at > now_ts,
                OAuthAuthorizationCode.consumed_at.is_(None),
            )
        )
        if (pending or 0) >= MAX_PENDING_PER_BINDING:
            return oauth_error_page(429, "too_many_requests", "too many pending authorizations")

        csrf_value = secrets.token_urlsafe(32)
        interaction = OAuthAuthorizationCode(
            id=str(uuid.uuid4()),
            client_id=client_id,
            redirect_uri=redirect_uri,
            scope=canonical_scope(scope),
            code_challenge=challenge,
            state=state,
            browser_cookie_digest=cookie_digest,
            csrf_digest=token_digest(csrf_value),
            label=label[:100],
            interaction_expires_at=now_ts + config.interaction_ttl,
            requested_max_age=requested_max_age,
        )
        session.add(interaction)
        session.commit()

        sso_available = _sso_available(session, proxy_user)
        response = authorization_html_response(
            render_consent_form(
                config,
                client,
                redirect_uri,
                interaction.id,
                csrf_value,
                label,
                scope,
                None,
                sso_available=sso_available,
                proxy_user=proxy_user,
                reauth=reauth_requested,
                requested_max_age=requested_max_age,
            ),
            form_redirect_uri=redirect_uri,
            sso_form_action=sso_available,
        )
        response.set_cookie(
            browser_cookie,
            cookie_value,
            max_age=config.interaction_ttl,
            httponly=True,
            secure=secure_cookie,
            samesite="lax",
            path="/",
        )
        return response

    @router.get("/oauth/authorize")
    def oauth_authorize(
        request: Request,
        session: Session = Depends(get_session),
    ):
        try:
            return _begin_authorization(request, session)
        except OperationalError as exc:
            session.rollback()
            if not is_sqlite_lock_error(session, exc):
                raise
            return oauth_error_page(503, "temporarily_unavailable", "please try again")

    # -- POST /oauth/authorize: verify credentials and consent, mint the code --

    def _complete_authorization(
        request: Request,
        session: Session,
        body: bytes | None,
    ):
        origin = request.headers.get("origin")
        referer = request.headers.get("referer")
        if not same_origin_allowed(config, origin, referer):
            return oauth_error_page(400, "invalid_request", "cross-origin request rejected")
        if not _is_form_content_type(request):
            return oauth_error_page(400, "invalid_request", "invalid content type")
        if body is None:
            return oauth_error_page(400, "invalid_request", "request body too large")
        fields = parse_form_fields(body)
        if fields is None:
            return oauth_error_page(400, "invalid_request", "malformed form body")

        interaction_id = fields.get("interaction", "")
        csrf = fields.get("csrf", "")
        decision = fields.get("decision", "")
        label = fields.get("label", "").strip()
        username = fields.get("username", "").strip()
        password = fields.get("password", "")
        if not interaction_id or not csrf or decision not in ("allow", "cancel", "sso"):
            return oauth_error_page(400, "invalid_request", "invalid form")
        if not (1 <= len(label) <= 100) or any(ord(c) < 32 for c in label):
            return oauth_error_page(400, "invalid_request", "invalid label")

        now_ts = get_clock(request)()
        cleanup_expired_security_rows(session, now_ts)
        interaction = session.get(OAuthAuthorizationCode, interaction_id)
        if (
            interaction is None
            or interaction.interaction_expires_at <= now_ts
            or interaction.consumed_at is not None
            or interaction.approved_at is not None
        ):
            return oauth_error_page(
                400, "invalid_request", "authorization request expired or already processed"
            )
        cookie = request.cookies.get(browser_cookie)
        if (
            not cookie
            or interaction.browser_cookie_digest is None
            or not hmac.compare_digest(token_digest(cookie), interaction.browser_cookie_digest)
        ):
            return oauth_error_page(400, "invalid_request", "browser session mismatch")
        if not hmac.compare_digest(token_digest(csrf), interaction.csrf_digest):
            return oauth_error_page(400, "invalid_request", "invalid form token")
        client = config.clients.get(interaction.client_id)
        if client is None:
            return oauth_error_page(400, "invalid_request", "unknown client")

        if decision == "cancel":
            # A simultaneous approval may have committed since the pending row
            # was read. Only the winner may claim to have denied consent.
            cancelled = session.execute(
                update(OAuthAuthorizationCode)
                .where(
                    OAuthAuthorizationCode.id == interaction.id,
                    OAuthAuthorizationCode.approved_at.is_(None),
                    OAuthAuthorizationCode.consumed_at.is_(None),
                    OAuthAuthorizationCode.interaction_expires_at > now_ts,
                )
                .values(consumed_at=now_ts)
            ).rowcount
            if not cancelled:
                session.rollback()
                return oauth_error_page(
                    400, "invalid_request", "authorization request already processed"
                )
            session.commit()
            return oauth_error_redirect(
                config.issuer, interaction.redirect_uri, "access_denied", interaction.state
            )

        try:
            identity = proxy_identity(request)
        except ValueError:
            return oauth_error_page(400, "invalid_request", "invalid proxy identity")
        proxy_user = identity.user if identity is not None else None

        # Read requested_max_age from the persisted server-side interaction row
        # rather than client-submitted form fields, so stripping or altering
        # hidden inputs cannot bypass step-up re-authentication.
        requested_max_age = interaction.requested_max_age

        if decision == "sso":
            if identity is not None:
                # The proxy's identity is authoritative; the consent form never
                # offers organization sign-in alongside it.
                return oauth_error_page(
                    400, "invalid_request", "single sign-on is unavailable behind the proxy"
                )
            return _start_single_sign_on(
                session,
                interaction,
                client,
                csrf,
                label,
                fields.get("organization", "").strip().lower(),
                now_ts,
                proxy_user=proxy_user,
                requested_max_age=requested_max_age,
            )

        if identity is not None:
            # The trusted proxy already authenticated this user, without an
            # attested authentication timestamp (authenticated_at stays None).
            try:
                account = oidc.resolve_proxy_account(session, identity, now_ts)
            except oidc.OidcError as exc:
                session.rollback()
                oidc.logger.warning("proxy sign-in rejected: %s", exc)
                return oauth_error_page(400, "invalid_request", "proxy sign-in failed")
            if is_deactivated(session, account.id):
                return _consent_error(
                    session,
                    interaction,
                    client,
                    csrf,
                    label,
                    DEACTIVATED_MESSAGE,
                    proxy_user=proxy_user,
                    requested_max_age=requested_max_age,
                )
            return _approve_interaction(
                session, interaction, account.id, label, now_ts, authenticated_at=None
            )

        # Credential verification: the same scrypt work and lockout/rotation
        # policy as /api/auth/token, plus account TOTP MFA enforcement.
        try:
            account = verify_password_login(
                session, username, password, now_ts, record_success=False
            )
        except PasswordLoginError as exc:
            return _consent_error(
                session,
                interaction,
                client,
                csrf,
                label,
                CONSENT_LOGIN_ERRORS[exc.code],
                proxy_user=proxy_user,
                requested_max_age=requested_max_age,
            )
        from geolibre_server_api.account_lifecycle import verify_account_mfa

        totp_code = fields.get("totp_code", "").strip() or None
        mfa_ok, mfa_err = verify_account_mfa(session, account.id, totp_code, now_ts)
        if not mfa_ok:
            if mfa_err == "invalid_mfa_code":
                record_failed_login(
                    session, account.id, now_ts, _mfa_lockout_policy(session, account.id)
                )
            mfa_message = (
                "Enter your 6-digit authenticator or backup code."
                if mfa_err == "mfa_required"
                else "Invalid authenticator or backup code."
            )
            return _consent_error(
                session,
                interaction,
                client,
                csrf,
                label,
                mfa_message,
                proxy_user=proxy_user,
                requested_max_age=requested_max_age,
            )
        record_successful_login(session, account.id, now_ts, commit=False)
        return _approve_interaction(
            session, interaction, account.id, label, now_ts, authenticated_at=now_ts
        )

    def _start_single_sign_on(
        session: Session,
        interaction: OAuthAuthorizationCode,
        client: OAuthClient,
        csrf: str,
        label: str,
        slug: str,
        now_ts: int,
        *,
        proxy_user: str | None,
        requested_max_age: int | None = None,
    ) -> Response:
        """Redirect the browser to the named organization's identity provider."""
        provider = None
        if slug:
            provider = session.scalar(
                select(OrganizationIdentityProvider)
                .join(Organization, Organization.id == OrganizationIdentityProvider.organization_id)
                .where(Organization.slug == slug, OrganizationIdentityProvider.enabled.is_(True))
            )
        if provider is None:
            return _consent_error(
                session,
                interaction,
                client,
                csrf,
                label,
                "Single sign-on is not configured for that organization",
                proxy_user=proxy_user,
                requested_max_age=requested_max_age,
            )
        org_policy = session.get(OrganizationSecurityPolicy, provider.organization_id)
        policy_max_age = org_policy.admin_reauth_seconds if org_policy is not None else None
        if requested_max_age is not None and policy_max_age is not None:
            max_age = min(requested_max_age, policy_max_age)
        elif requested_max_age is not None:
            max_age = requested_max_age
        elif interaction.scope == MANAGEMENT_SCOPE:
            max_age = policy_max_age
        else:
            max_age = None
        state = secrets.token_urlsafe(32)
        nonce = secrets.token_urlsafe(32)
        code_verifier = secrets.token_urlsafe(64)
        session.add(
            OidcLoginState(
                id=str(uuid.uuid4()),
                state_digest=token_digest(state),
                nonce=nonce,
                code_verifier=code_verifier,
                provider_id=provider.id,
                interaction_id=interaction.id,
                label=label,
                max_age=max_age,
                expires_at=now_ts + config.interaction_ttl,
            )
        )
        session.commit()
        return no_store_redirect(
            oidc.build_authorization_redirect(
                provider,
                redirect_uri=sso_redirect_uri,
                state=state,
                nonce=nonce,
                code_challenge=base64url_sha256(code_verifier),
                max_age=max_age,
            )
        )

    def _consent_error(
        session: Session,
        interaction: OAuthAuthorizationCode,
        client: OAuthClient,
        csrf: str,
        label: str,
        message: str,
        *,
        proxy_user: str | None,
        requested_max_age: int | None = None,
    ) -> HTMLResponse:
        """Re-render the consent form for this interaction with an error message."""
        sso_available = _sso_available(session, proxy_user)
        return authorization_html_response(
            render_consent_form(
                config,
                client,
                interaction.redirect_uri,
                interaction.id,
                csrf,
                label,
                interaction.scope,
                message,
                sso_available=sso_available,
                proxy_user=proxy_user,
                reauth=requested_max_age is not None,
                requested_max_age=requested_max_age,
            ),
            form_redirect_uri=interaction.redirect_uri,
            sso_form_action=sso_available,
        )

    def _approve_interaction(
        session: Session,
        interaction: OAuthAuthorizationCode,
        account_id: str,
        label: str,
        now_ts: int,
        authenticated_at: int | None,
    ) -> Response:
        """Approve a pending interaction for an authenticated account and mint the code."""
        code_value = secrets.token_urlsafe(32)
        # Atomic consume-on-approve: a double submission cannot issue two live
        # codes (the unique code_digest column backs the same guarantee).
        updated = session.execute(
            update(OAuthAuthorizationCode)
            .where(
                OAuthAuthorizationCode.id == interaction.id,
                OAuthAuthorizationCode.approved_at.is_(None),
                OAuthAuthorizationCode.consumed_at.is_(None),
                OAuthAuthorizationCode.interaction_expires_at > now_ts,
            )
            .values(
                account_id=account_id,
                label=label,
                approved_at=now_ts,
                code_digest=token_digest(code_value),
                code_expires_at=now_ts + config.code_ttl,
                authenticated_at=authenticated_at,
            )
        ).rowcount
        if not updated:
            session.rollback()
            return oauth_error_page(
                400, "invalid_request", "authorization request already processed"
            )
        session.commit()
        return no_store_redirect(
            oauth_success_url(
                config.issuer, interaction.redirect_uri, code_value, interaction.state
            )
        )

    @router.post("/oauth/authorize")
    def oauth_authorize_post(
        request: Request,
        body: bytes | None = Depends(read_form_body),
        session: Session = Depends(get_session),
    ):
        try:
            return _complete_authorization(request, session, body)
        except OperationalError as exc:
            session.rollback()
            if not is_sqlite_lock_error(session, exc):
                raise
            return oauth_error_page(503, "temporarily_unavailable", "please try again")

    # -- GET /oauth/sso/callback: the organization IdP returns to the consent --

    def _sso_rejected() -> HTMLResponse:
        # One generic page: the reason is logged, never shown to the browser.
        return oauth_error_page(400, "invalid_request", "single sign-on response rejected")

    def _finish_single_sign_on(request: Request, session: Session):
        params = request.query_params
        if any(len(params.getlist(key)) > 1 for key in ("state", "code", "error")):
            return _sso_rejected()
        state = params.get("state", "")
        if not state:
            return _sso_rejected()
        now_ts = get_clock(request)()
        login_state = session.scalar(
            select(OidcLoginState).where(OidcLoginState.state_digest == token_digest(state))
        )
        if (
            login_state is None
            or login_state.expires_at <= now_ts
            or login_state.consumed_at is not None
        ):
            return _sso_rejected()
        interaction = session.get(OAuthAuthorizationCode, login_state.interaction_id)
        if (
            interaction is None
            or interaction.interaction_expires_at <= now_ts
            or interaction.consumed_at is not None
            or interaction.approved_at is not None
        ):
            return _sso_rejected()
        # The IdP redirect must land in the browser that started consent.
        cookie = request.cookies.get(browser_cookie)
        if (
            not cookie
            or interaction.browser_cookie_digest is None
            or not hmac.compare_digest(token_digest(cookie), interaction.browser_cookie_digest)
        ):
            return _sso_rejected()

        if params.get("error"):
            session.execute(
                update(OidcLoginState)
                .where(OidcLoginState.id == login_state.id, OidcLoginState.consumed_at.is_(None))
                .values(consumed_at=now_ts)
            )
            session.execute(
                update(OAuthAuthorizationCode)
                .where(
                    OAuthAuthorizationCode.id == interaction.id,
                    OAuthAuthorizationCode.approved_at.is_(None),
                    OAuthAuthorizationCode.consumed_at.is_(None),
                )
                .values(consumed_at=now_ts)
            )
            session.commit()
            return oauth_error_redirect(
                config.issuer, interaction.redirect_uri, "access_denied", interaction.state
            )

        code = params.get("code", "")
        if not code:
            return _sso_rejected()
        # Single use: of two concurrent callbacks for one state, only one
        # redeems the provider's code.
        claimed = session.execute(
            update(OidcLoginState)
            .where(OidcLoginState.id == login_state.id, OidcLoginState.consumed_at.is_(None))
            .values(consumed_at=now_ts)
        ).rowcount
        if not claimed:
            session.rollback()
            return _sso_rejected()
        session.commit()

        provider = session.get(OrganizationIdentityProvider, login_state.provider_id)
        if provider is None or not provider.enabled:
            return _sso_rejected()
        http = request.app.state.oidc_http
        # The settings this sign-in validates against; linking re-checks them.
        validated_with = (provider.issuer, provider.jwks_uri)
        try:
            id_token = oidc.exchange_authorization_code(
                http, provider, code, login_state.code_verifier, sso_redirect_uri
            )
            claims = oidc.validate_id_token(
                session,
                http,
                provider,
                id_token,
                nonce=login_state.nonce,
                now_ts=now_ts,
                max_age=login_state.max_age,
            )
            account = oidc.resolve_oidc_account(
                session, provider, claims, now_ts, validated_with=validated_with
            )
        except oidc.OidcError as exc:
            session.rollback()
            oidc.logger.warning("oidc sign-in rejected: %s", exc)
            return _sso_rejected()
        if is_deactivated(session, account.id):
            return oauth_error_page(403, "access_denied", DEACTIVATED_MESSAGE)
        auth_time = claims.get("auth_time")
        authenticated_at = (
            min(auth_time, now_ts)
            if isinstance(auth_time, int) and not isinstance(auth_time, bool)
            else None
        )
        return _approve_interaction(
            session,
            interaction,
            account.id,
            login_state.label,
            now_ts,
            authenticated_at=authenticated_at,
        )

    @router.get("/oauth/sso/callback")
    def oauth_sso_callback(
        request: Request,
        session: Session = Depends(get_session),
    ):
        try:
            return _finish_single_sign_on(request, session)
        except OperationalError as exc:
            session.rollback()
            if not is_sqlite_lock_error(session, exc):
                raise
            return oauth_error_page(503, "temporarily_unavailable", "please try again")

    # -- POST /oauth/token: exchange a code, or rotate a refresh token --

    def exchange_code(
        fields: dict[str, str], client: OAuthClient, session: Session, now_ts: int
    ) -> JSONResponse:
        code = fields.get("code", "")
        redirect_uri = fields.get("redirect_uri", "")
        verifier = fields.get("code_verifier", "")
        if not code or not redirect_uri or not verifier:
            return oauth_token_error(400, "invalid_request")
        if not PKCE_VERIFIER_RE.fullmatch(verifier):
            return oauth_token_error(400, "invalid_grant")
        code_row = session.scalar(
            select(OAuthAuthorizationCode).where(
                OAuthAuthorizationCode.code_digest == token_digest(code)
            )
        )
        if (
            code_row is None
            or code_row.client_id != client.client_id
            or code_row.redirect_uri != redirect_uri
        ):
            return oauth_token_error(400, "invalid_grant")
        computed = base64url_sha256(verifier)
        if not hmac.compare_digest(computed, code_row.code_challenge):
            # Wrong verifier: not an authenticated replay, so no revocation.
            return oauth_token_error(400, "invalid_grant")
        if code_row.account_id is not None:
            # Serialize with change_password (which locks the same account row
            # before revoking sessions and consuming outstanding codes) so a
            # concurrent exchange cannot commit a live session after rotation.
            session.execute(
                select(Account.id).where(Account.id == code_row.account_id).with_for_update()
            )
            code_row = session.scalar(
                select(OAuthAuthorizationCode)
                .where(OAuthAuthorizationCode.id == code_row.id)
                .execution_options(populate_existing=True)
            )
            if code_row is None:
                return oauth_token_error(400, "invalid_grant")
        if code_row.consumed_at is not None:
            # Authenticated replay (correct verifier + binding): revoke the
            # family previously issued for this code, then report invalid_grant.
            if code_row.session_id is not None:
                session.execute(
                    update(OAuthSession)
                    .where(OAuthSession.id == code_row.session_id)
                    .values(revoked_at=now_ts)
                )
                session.commit()
            return oauth_token_error(400, "invalid_grant")
        if (
            code_row.approved_at is None
            or code_row.account_id is None
            or code_row.code_expires_at is None
            or code_row.code_expires_at <= now_ts
            # Deactivated between approval and exchange.
            or is_deactivated(session, code_row.account_id)
        ):
            return oauth_token_error(400, "invalid_grant")

        session_id = str(uuid.uuid4())
        management = code_row.scope == MANAGEMENT_SCOPE
        family_expires = now_ts + (MANAGEMENT_TTL_SECONDS if management else config.refresh_ttl)
        if not management:
            policy = effective_policy(session, code_row.account_id)
            if policy.absolute_lifetime:
                auth_ts = (
                    code_row.authenticated_at if code_row.authenticated_at is not None else now_ts
                )
                family_expires = min(
                    family_expires,
                    auth_ts + policy.absolute_lifetime,
                )
        if family_expires <= now_ts:
            return oauth_token_error(400, "invalid_grant")
        access_expires = min(now_ts + config.access_ttl, family_expires)
        oauth_session = OAuthSession(
            id=session_id,
            account_id=code_row.account_id,
            client_id=client.client_id,
            kind="management" if management else "project",
            scope=code_row.scope,
            label=code_row.label,
            created_at=now_ts,
            expires_at=family_expires,
            rotation_version=0,
            authenticated_at=code_row.authenticated_at,
        )
        access_value = secrets.token_urlsafe(32)
        session.add(oauth_session)
        # The FK requires the family row before its access token.
        session.flush()
        session.add(
            OAuthAccessToken(
                digest=token_digest(access_value),
                session_id=session_id,
                created_at=now_ts,
                expires_at=access_expires,
            )
        )
        if not management:
            refresh_value = secrets.token_urlsafe(32)
            session.add(
                OAuthRefreshToken(
                    digest=token_digest(refresh_value),
                    session_id=session_id,
                    created_at=now_ts,
                    expires_at=family_expires,
                )
            )
        code_id = code_row.id
        consumed = session.execute(
            update(OAuthAuthorizationCode)
            .where(
                OAuthAuthorizationCode.id == code_id,
                OAuthAuthorizationCode.consumed_at.is_(None),
            )
            .values(consumed_at=now_ts, session_id=session_id)
        ).rowcount
        if not consumed:
            # Another correctly bound exchange consumed the code after our
            # initial read. Roll back the provisional family, reload the
            # winner's family ID, and treat this authenticated replay exactly
            # like a sequential replay.
            session.rollback()
            replayed = session.get(OAuthAuthorizationCode, code_id)
            if replayed is not None and replayed.session_id is not None:
                session.execute(
                    update(OAuthSession)
                    .where(OAuthSession.id == replayed.session_id)
                    .values(revoked_at=now_ts)
                )
                session.commit()
            return oauth_token_error(400, "invalid_grant")
        session.commit()
        payload = {
            "access_token": access_value,
            "token_type": "Bearer",
            "expires_in": access_expires - now_ts,
            "scope": code_row.scope,
        }
        if not management:
            payload["refresh_token"] = refresh_value
        return oauth_token_response(payload)

    def refresh_tokens(
        fields: dict[str, str], client: OAuthClient, session: Session, now_ts: int
    ) -> JSONResponse:
        refresh_token = fields.get("refresh_token", "")
        if not refresh_token:
            return oauth_token_error(400, "invalid_request")
        requested_scope = fields.get("scope")
        refresh = session.get(OAuthRefreshToken, token_digest(refresh_token))
        if refresh is None:
            return oauth_token_error(400, "invalid_grant")
        oauth_session = session.get(OAuthSession, refresh.session_id)
        if (
            oauth_session is None
            or oauth_session.client_id != client.client_id
            or oauth_session.kind != "project"
        ):
            return oauth_token_error(400, "invalid_grant")
        if (
            oauth_session.revoked_at is not None
            or oauth_session.expires_at <= now_ts
            or refresh.expires_at <= now_ts
        ):
            return oauth_token_error(400, "invalid_grant")
        policy = effective_policy(session, oauth_session.account_id)
        if is_deactivated(session, oauth_session.account_id) or credential_expired(
            policy,
            authenticated_at=(
                oauth_session.authenticated_at
                if oauth_session.authenticated_at is not None
                else oauth_session.created_at
            ),
            last_activity_at=oauth_session.last_used_at or oauth_session.created_at,
            now_ts=now_ts,
        ):
            session.execute(
                update(OAuthSession)
                .where(OAuthSession.id == oauth_session.id)
                .values(revoked_at=now_ts)
            )
            session.commit()
            return oauth_token_error(400, "invalid_grant")
        if refresh.consumed_at is not None:
            # Reuse: a consumed generation presented with its correct binding
            # revokes the whole family (including any tokens minted by the
            # rotation that consumed it), then reports invalid_grant.
            session.execute(
                update(OAuthSession)
                .where(OAuthSession.id == oauth_session.id)
                .values(revoked_at=now_ts)
            )
            session.commit()
            return oauth_token_error(400, "invalid_grant")
        if requested_scope is not None:
            requested_scope_set = parse_scope_set(requested_scope)
            if requested_scope_set is None or requested_scope_set != frozenset(
                oauth_session.scope.split()
            ):
                return oauth_token_error(400, "invalid_scope")

        # Serialization point shared with revocation: a conditional UPDATE on
        # the family row. If a concurrent revoke wins, this matches 0 rows and
        # no new tokens are issued.
        # The increment is the write that locks this family row, serializing
        # refreshes with each other and with revocation; no reader needs its value.
        rotated = session.execute(
            update(OAuthSession)
            .where(
                OAuthSession.id == oauth_session.id,
                OAuthSession.revoked_at.is_(None),
                OAuthSession.expires_at > now_ts,
            )
            .values(rotation_version=OAuthSession.rotation_version + 1, last_used_at=now_ts)
        ).rowcount
        if not rotated:
            session.rollback()
            return oauth_token_error(400, "invalid_grant")

        active_sessions = select(OAuthSession.id).where(
            OAuthSession.id == oauth_session.id,
            OAuthSession.revoked_at.is_(None),
            OAuthSession.expires_at > now_ts,
        )
        new_refresh_value = secrets.token_urlsafe(32)
        new_refresh_digest = token_digest(new_refresh_value)
        consumed = session.execute(
            update(OAuthRefreshToken)
            .where(
                OAuthRefreshToken.digest == refresh.digest,
                OAuthRefreshToken.consumed_at.is_(None),
                OAuthRefreshToken.session_id.in_(active_sessions),
            )
            .values(consumed_at=now_ts, successor_digest=new_refresh_digest)
        ).rowcount
        if not consumed:
            # Reuse: revoke the whole family, commit, then report invalid_grant.
            session.execute(
                update(OAuthSession)
                .where(OAuthSession.id == oauth_session.id)
                .values(revoked_at=now_ts)
            )
            session.commit()
            return oauth_token_error(400, "invalid_grant")

        access_value = secrets.token_urlsafe(32)
        access_expires = min(now_ts + config.access_ttl, oauth_session.expires_at)
        session.add(
            OAuthAccessToken(
                digest=token_digest(access_value),
                session_id=oauth_session.id,
                created_at=now_ts,
                expires_at=access_expires,
            )
        )
        session.add(
            OAuthRefreshToken(
                digest=new_refresh_digest,
                session_id=oauth_session.id,
                created_at=now_ts,
                expires_at=oauth_session.expires_at,
            )
        )
        session.commit()
        return oauth_token_response(
            {
                "access_token": access_value,
                "token_type": "Bearer",
                "expires_in": access_expires - now_ts,
                "refresh_token": new_refresh_value,
                "scope": oauth_session.scope,
            }
        )

    @router.post("/oauth/token")
    def oauth_token(
        request: Request,
        body: bytes | None = Depends(read_form_body),
        session: Session = Depends(get_session),
    ):
        if not _is_form_content_type(request):
            return oauth_token_error(400, "invalid_request")
        if body is None:
            return oauth_token_error(400, "invalid_request")
        fields = parse_form_fields(body)
        if fields is None:
            return oauth_token_error(400, "invalid_request")
        grant_type = fields.get("grant_type")
        client = config.clients.get(fields.get("client_id", ""))
        if client is None:
            return oauth_token_error(400, "invalid_client")
        now_ts = get_clock(request)()
        try:
            cleanup_expired_security_rows(session, now_ts)
            if grant_type == "authorization_code":
                return exchange_code(fields, client, session, now_ts)
            if grant_type == "refresh_token":
                return refresh_tokens(fields, client, session, now_ts)
        except OperationalError as exc:
            session.rollback()
            if not is_sqlite_lock_error(session, exc):
                raise
            return oauth_token_error(503, "temporarily_unavailable")
        return oauth_token_error(400, "unsupported_grant_type")

    # -- POST /oauth/revoke: revoke an access or refresh token's family --

    @router.post("/oauth/revoke")
    def oauth_revoke(
        request: Request,
        body: bytes | None = Depends(read_form_body),
        session: Session = Depends(get_session),
    ):
        if not _is_form_content_type(request):
            return oauth_token_error(400, "invalid_request")
        if body is None:
            return oauth_token_error(400, "invalid_request")
        fields = parse_form_fields(body)
        if fields is None:
            return oauth_token_error(400, "invalid_request")
        client_id = fields.get("client_id", "")
        token = fields.get("token", "")
        hint = fields.get("token_type_hint")
        if not client_id or not token:
            return oauth_token_error(400, "invalid_request")
        if hint not in (None, "access_token", "refresh_token"):
            return oauth_token_error(400, "unsupported_token_type")
        client = config.clients.get(client_id)
        if client is None:
            return oauth_token_error(400, "invalid_client")
        try:
            digest = token_digest(token)
            session_id: str | None = None
            access = session.get(OAuthAccessToken, digest)
            if access is not None:
                session_id = access.session_id
            else:
                refresh = session.get(OAuthRefreshToken, digest)
                if refresh is not None:
                    session_id = refresh.session_id
            if session_id is not None:
                oauth_session = session.get(OAuthSession, session_id)
                if oauth_session is not None and oauth_session.client_id == client.client_id:
                    session.execute(
                        update(OAuthSession)
                        .where(
                            OAuthSession.id == session_id,
                            OAuthSession.revoked_at.is_(None),
                        )
                        .values(revoked_at=get_clock(request)())
                    )
                    session.commit()
        except OperationalError as exc:
            session.rollback()
            if not is_sqlite_lock_error(session, exc):
                raise
            return oauth_token_error(503, "temporarily_unavailable")
        response = Response(status_code=200)
        response.headers["Cache-Control"] = "no-store"
        response.headers["Pragma"] = "no-cache"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    # -- RFC 8414 discovery --

    def oauth_metadata():
        return metadata_json(config)

    metadata_path = "/.well-known/oauth-authorization-server" + urlparse(config.issuer).path
    router.add_api_route(metadata_path, oauth_metadata, methods=["GET"])

    return router
