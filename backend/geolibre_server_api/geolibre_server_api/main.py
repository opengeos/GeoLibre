from __future__ import annotations

import asyncio
import logging
import os
import re
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime, timedelta
from typing import Any, Callable
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy import (
    create_engine,
    event,
    inspect,
)
from sqlalchemy.orm import selectinload, sessionmaker

from geolibre_server_api.account_lifecycle import (
    build_env_lifecycle_delivery,
    build_lifecycle_router,
)
from geolibre_server_api.auth import (
    InsufficientScopeError,
    build_identity_router,
    build_oauth_router,
    cleanup_expired_security_rows,
    make_oauth_config,
)
from geolibre_server_api.auth_models import OAUTH_INDEXES, Base
from geolibre_server_api.broker import (
    BROKER_ID_PREFIX,
    MAX_PROXY_REQUEST_BODY_BYTES,
    build_async_broker_http_client,
    build_async_broker_transport,
    build_broker_router,
)
from geolibre_server_api.broker import (
    build_broker_http_client as build_broker_http_client,
)
from geolibre_server_api.broker import (
    build_broker_transport as build_broker_transport,
)
from geolibre_server_api.broker_models import BROKER_INDEXES
from geolibre_server_api.collab_identity import (
    COLLAB_IDENTITY_SECRET_ENV,
    build_collab_identity_router,
    collab_identity_ttl,
)
from geolibre_server_api.db_migrations import (
    postgresql_upgrade_statements as postgresql_upgrade_statements,
)
from geolibre_server_api.db_migrations import (
    upgrade_postgresql_schema as upgrade_postgresql_schema,
)
from geolibre_server_api.db_migrations import (
    upgrade_sqlite_schema as upgrade_sqlite_schema,
)
from geolibre_server_api.enterprise_admin import build_enterprise_admin_router
from geolibre_server_api.enterprise_models import (
    FEDERATED_IDENTITY_INDEXES,
)
from geolibre_server_api.group_policies import build_group_policy_router
from geolibre_server_api.group_policy_models import (
    GROUP_DEPLOYMENT_POLICY_INDEXES,
)
from geolibre_server_api.limits import (
    DEFAULT_API_RATE,
    DEFAULT_AUTH_RATE,
    DEFAULT_MAX_REQUEST_BYTES,
    RATE_LIMIT_BACKEND_ENV,
    BodySizeLimitMiddleware,
    FixedWindowLimiter,
    RateLimitBackend,
    RateLimitMiddleware,
    build_rate_limit_backend,
    parse_rate,
)
from geolibre_server_api.middleware import (
    PathCORSMiddleware as PathCORSMiddleware,
)
from geolibre_server_api.middleware import (
    SecretStoragePolicyMiddleware as SecretStoragePolicyMiddleware,
)
from geolibre_server_api.middleware import (
    _env_bool as _env_bool,
)
from geolibre_server_api.middleware import (
    _env_optional_int as _env_optional_int,
)
from geolibre_server_api.middleware import (
    _prepare_stored_secrets as _prepare_stored_secrets,
)
from geolibre_server_api.oidc import build_http_client, build_transport
from geolibre_server_api.project_models import (
    PENDING_TRANSFER_INDEX,
    Project,
    ProjectGroup,
    ProjectTransfer,
)
from geolibre_server_api.proxy_identity import load_trusted_proxy_config
from geolibre_server_api.routers import (
    AppContext,
    build_groups_router,
    build_organizations_router,
    build_projects_router,
    build_public_pages_router,
    build_transfers_router,
)
from geolibre_server_api.schemas import (
    DELETE_PROTECTED as DELETE_PROTECTED,
)
from geolibre_server_api.schemas import (
    TRANSFER_INVALID as TRANSFER_INVALID,
)
from geolibre_server_api.schemas import (
    TRANSFER_PENDING as TRANSFER_PENDING,
)
from geolibre_server_api.schemas import (
    TRANSFER_SLUG_CONFLICT as TRANSFER_SLUG_CONFLICT,
)
from geolibre_server_api.schemas import (
    ContentUpdate as ContentUpdate,
)
from geolibre_server_api.schemas import (
    ForkRequest as ForkRequest,
)
from geolibre_server_api.schemas import (
    GroupCreate as GroupCreate,
)
from geolibre_server_api.schemas import (
    GroupInvitationCreate as GroupInvitationCreate,
)
from geolibre_server_api.schemas import (
    GroupMemberChange as GroupMemberChange,
)
from geolibre_server_api.schemas import (
    GroupSettingsPatch as GroupSettingsPatch,
)
from geolibre_server_api.schemas import (
    JoinPolicy as JoinPolicy,
)
from geolibre_server_api.schemas import (
    JoinRequestDecision as JoinRequestDecision,
)
from geolibre_server_api.schemas import (
    OrganizationCreate as OrganizationCreate,
)
from geolibre_server_api.schemas import (
    OrganizationInvitationCreate as OrganizationInvitationCreate,
)
from geolibre_server_api.schemas import (
    OrganizationMemberChange as OrganizationMemberChange,
)
from geolibre_server_api.schemas import (
    OrganizationSettingsPatch as OrganizationSettingsPatch,
)
from geolibre_server_api.schemas import (
    ProjectCreate as ProjectCreate,
)
from geolibre_server_api.schemas import (
    ProjectPatch as ProjectPatch,
)
from geolibre_server_api.schemas import (
    ProjectTransferAccept as ProjectTransferAccept,
)
from geolibre_server_api.schemas import (
    ProjectTransferCreate as ProjectTransferCreate,
)
from geolibre_server_api.schemas import (
    PublicSharingPolicy as PublicSharingPolicy,
)
from geolibre_server_api.schemas import (
    ShareAccessRequest as ShareAccessRequest,
)
from geolibre_server_api.schemas import (
    Visibility as Visibility,
)
from geolibre_server_api.schemas import (
    activity_json as activity_json,
)
from geolibre_server_api.scim import SCIM_MEDIA_TYPE, ScimError, build_scim_router
from geolibre_server_api.secret_crypto import (
    is_production_url,
    secret_storage_policy,
)
from geolibre_server_api.storage import (
    SLUG_RE as SLUG_RE,
)
from geolibre_server_api.storage import (
    FileStorage as FileStorage,
)
from geolibre_server_api.storage import (
    S3Storage as S3Storage,
)
from geolibre_server_api.storage import (
    make_storage as make_storage,
)
from geolibre_server_api.storage import (
    parse_content as parse_content,
)
from geolibre_server_api.storage import (
    slugify as slugify,
)
from geolibre_server_api.storage import (
    title_from as title_from,
)

SHARE_ACCESS_MAX_FAILURES = 10
SHARE_ACCESS_WINDOW_SECONDS = 300
SHARE_ACCESS_MAX_TRACKED_KEYS = 4096
SHARE_EXPIRY_DELTAS = {
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "30d": timedelta(days=30),
}
# One entity-tag (RFC 9110 §8.8.3): optional weak prefix, then a quoted opaque
# value. Matching whole tags keeps a comma inside the quotes part of the tag.
ENTITY_TAG_RE = re.compile(r'(?:W/)?"[^"]*"')
PROJECT_CREATE_PATH_RE = re.compile(r"^/api/projects$")
PROJECT_CONTENT_PATH_RE = re.compile(r"^/api/projects/[^/]+/content$")
THUMBNAIL_UPLOAD_PATH_RE = re.compile(r"^/api/(projects|groups)/[^/]+/thumbnail$")
BROKER_PROXY_PATH_RE = re.compile(rf"^/broker/{BROKER_ID_PREFIX}[^/]+(?:/.*)?$")
IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
OPTIONAL_AUTH_OPENAPI = {"security": [{"HTTPBearer": []}, {}]}

OAUTH_CLEANUP_INTERVAL_SECONDS = 300
logger = logging.getLogger(__name__)


# project_json reads project.owner.username and len(project.versions), both lazy.
# Without these a single listing page (up to 100 rows) fires ~201 queries instead
# of three.
LISTING_EAGER_LOADS = (
    selectinload(Project.owner),
    selectinload(Project.organization),
    selectinload(Project.versions),
    selectinload(Project.group_shares).selectinload(ProjectGroup.group),
)

# transfer_json reads project, from_account, to_account, and to_organization.
TRANSFER_EAGER_LOADS = (
    selectinload(ProjectTransfer.project),
    selectinload(ProjectTransfer.from_account),
    selectinload(ProjectTransfer.to_account),
    selectinload(ProjectTransfer.to_organization),
)


def _positive_int_env(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        parsed = int(raw)
        if parsed > 0:
            return parsed
    except ValueError:
        pass
    logger.warning("Ignoring invalid %s=%r; using default %d", name, raw, default)
    return default


def _optional_positive_int_env(name: str) -> int | None:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return None
    try:
        parsed = int(raw)
        if parsed > 0:
            return parsed
    except ValueError:
        pass
    logger.warning("Ignoring invalid %s=%r; using path-aware defaults", name, raw)
    return None


def _build_engine_kwargs(database_url: str) -> dict[str, Any]:
    """Return SQLAlchemy ``create_engine`` options tuned for SQLite vs. server DBs."""
    is_sqlite = database_url.startswith("sqlite")
    connect_args = {"check_same_thread": False} if is_sqlite else {}
    engine_kwargs: dict[str, Any] = {"connect_args": connect_args}
    if not is_sqlite:
        engine_kwargs["pool_pre_ping"] = True
        engine_kwargs["pool_size"] = _positive_int_env("GEOLIBRE_DB_POOL_SIZE", 10)
        engine_kwargs["max_overflow"] = _positive_int_env("GEOLIBRE_DB_MAX_OVERFLOW", 20)
        engine_kwargs["pool_recycle"] = _positive_int_env("GEOLIBRE_DB_POOL_RECYCLE", 1800)
    return engine_kwargs


def create_app(
    database_url: str | None = None,
    storage=None,
    public_url: str | None = None,
    clock: Callable[[], int] | None = None,
    *,
    oidc_transport: httpx.BaseTransport | None = None,
    broker_transport: httpx.AsyncBaseTransport | httpx.BaseTransport | None = None,
    rate_limit_backend: RateLimitBackend | None = None,
    allow_self_registration: bool | None = None,
    user_storage_quota_bytes: int | None = None,
    org_storage_quota_bytes: int | None = None,
    lifecycle_delivery: Callable[[dict], None] | None = None,
) -> FastAPI:
    """Build the FastAPI app, wiring the engine, sessions, storage, and routes.

    ``oidc_transport`` replaces the network for outbound identity-provider
    calls (tests pass an ``httpx.MockTransport``).
    """
    database_url = database_url or os.getenv(
        "GEOLIBRE_DATABASE_URL", "sqlite:///./geolibre-server-api.db"
    )
    is_sqlite = database_url.startswith("sqlite")
    is_sqlite_memory = is_sqlite and (
        database_url == "sqlite:///:memory:" or ":memory:" in database_url
    )
    engine = create_engine(database_url, **_build_engine_kwargs(database_url))
    if is_sqlite:
        # SQLite disables foreign keys per connection, which makes every
        # ondelete="CASCADE" inert. The ORM cascade covers projects and versions,
        # but tokens have no relationship, so deleting an account would otherwise
        # strand its tokens. Also enable busy_timeout (and WAL for file DBs) so
        # concurrent readers and writers do not fail immediately with database locked.
        @event.listens_for(engine, "connect")
        def _configure_sqlite(dbapi_connection, _record):  # pragma: no cover - driver hook
            dbapi_connection.execute("PRAGMA foreign_keys=ON")
            dbapi_connection.execute("PRAGMA busy_timeout=5000")
            if not is_sqlite_memory:
                dbapi_connection.execute("PRAGMA journal_mode=WAL")

    skip_ddl = os.getenv("GEOLIBRE_SKIP_DDL_CREATE_ALL", "").strip().lower() in {
        "1",
        "true",
        "yes",
    }
    if not skip_ddl:
        Base.metadata.create_all(engine)
        if database_url.startswith("sqlite"):
            upgrade_sqlite_schema(engine)
        elif engine.dialect.name == "postgresql":
            upgrade_postgresql_schema(engine)
        # create_all leaves pre-existing tables untouched, including their indexes.
        # Add the OAuth indexes idempotently when upgrading a persisted database.
        for index in OAUTH_INDEXES:
            index.create(engine, checkfirst=True)
        # create_all does not add an index to an already-existing transfer table.
        PENDING_TRANSFER_INDEX.create(engine, checkfirst=True)
        # Nor the federated identity indexes to a table from an earlier release.
        for index in FEDERATED_IDENTITY_INDEXES:
            index.create(engine, checkfirst=True)
        for index in BROKER_INDEXES:
            index.create(engine, checkfirst=True)
        for index in GROUP_DEPLOYMENT_POLICY_INDEXES:
            index.create(engine, checkfirst=True)
    db_inspector = inspect(engine)
    if skip_ddl and not db_inspector.has_table("projects"):
        engine.dispose()
        raise RuntimeError(
            "Database schema is not initialized (missing 'projects' table). "
            "Run 'alembic upgrade head' before starting with GEOLIBRE_SKIP_DDL_CREATE_ALL."
        )
    owner_col = (
        next(
            (
                column
                for column in db_inspector.get_columns("projects")
                if column["name"] == "owner_id"
            ),
            None,
        )
        if database_url.startswith("sqlite")
        else None
    )
    legacy_project_owner_required = owner_col is not None and not owner_col["nullable"]
    sessions = sessionmaker(engine, expire_on_commit=False)
    oauth_config = make_oauth_config(public_url)
    clock_fn = clock or (lambda: int(datetime.now(UTC).timestamp()))

    def cleanup_oauth_state() -> None:
        with sessions() as cleanup_session:
            cleanup_expired_security_rows(cleanup_session, clock_fn())

    if oauth_config is not None:
        # Bound each sweep so accumulated state cannot stall startup or serving.
        cleanup_oauth_state()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        async def sweep() -> None:
            while True:
                await asyncio.sleep(OAUTH_CLEANUP_INTERVAL_SECONDS)
                try:
                    await asyncio.to_thread(cleanup_oauth_state)
                except Exception:
                    logger.exception("periodic OAuth security-state cleanup failed")

        task = asyncio.create_task(sweep()) if oauth_config is not None else None
        try:
            yield
        finally:
            if task is not None:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
            # Drops pooled IdP/broker connections; the pool reconnects on demand, so a
            # restarted app (tests re-enter the lifespan) keeps working.
            idp_transport.close()
            if broker_http_transport is not idp_transport:
                if isinstance(broker_http_transport, httpx.AsyncBaseTransport):
                    await broker_http_transport.aclose()
                else:
                    broker_http_transport.close()
            if owns_rate_limit_backend and hasattr(resolved_rate_limiter, "close"):
                resolved_rate_limiter.close()

    object_storage = storage or make_storage()
    if inspect(engine).has_table("project_version_usage") and inspect(engine).has_table("versions"):
        from geolibre_server_api.account_lifecycle import backfill_project_version_usage

        with sessions() as backfill_session:
            backfill_project_version_usage(backfill_session, object_storage)
    base_url = (public_url or os.getenv("GEOLIBRE_PUBLIC_URL", "http://localhost:8000")).rstrip("/")
    with secret_storage_policy(base_url):
        secrets_unprotected = _prepare_stored_secrets(engine, base_url)
    viewer_url = os.getenv("GEOLIBRE_VIEWER_URL", "https://app.geolibre.org/").rstrip("/") + "/"
    max_project_bytes = int(os.getenv("GEOLIBRE_MAX_PROJECT_BYTES", str(50 * 1024 * 1024)))
    max_thumbnail_bytes = int(os.getenv("GEOLIBRE_MAX_THUMBNAIL_BYTES", str(5 * 1024 * 1024)))
    sso_only = _env_bool("GEOLIBRE_SSO_ONLY", False)
    self_reg_enabled = (
        allow_self_registration
        if allow_self_registration is not None
        else (False if sso_only else _env_bool("GEOLIBRE_ALLOW_SELF_REGISTRATION", True))
    )
    resolved_user_quota = (
        user_storage_quota_bytes
        if user_storage_quota_bytes is not None
        else _env_optional_int("GEOLIBRE_USER_STORAGE_QUOTA_BYTES")
    )
    resolved_org_quota = (
        org_storage_quota_bytes
        if org_storage_quota_bytes is not None
        else _env_optional_int("GEOLIBRE_ORG_STORAGE_QUOTA_BYTES")
    )

    app = FastAPI(
        title="GeoLibre projects and identity API",
        version="1.0",
        lifespan=lifespan,
    )
    app.state.engine = engine
    app.state.storage = object_storage
    app.state.session_factory = sessions
    app.state.clock = clock_fn
    app.state.oauth_config = oauth_config
    app.state.base_url = base_url
    app.state.allow_self_registration = self_reg_enabled
    app.state.lifecycle_delivery = (
        lifecycle_delivery
        if lifecycle_delivery is not None
        else build_env_lifecycle_delivery(base_url=base_url)
    )
    app.state.trusted_proxy = load_trusted_proxy_config()

    app.add_middleware(SecretStoragePolicyMiddleware, public_url=base_url)

    # True when a key is required but missing: the admin API then
    # refuses to store a new identity-provider secret.
    app.state.secrets_unprotected = secrets_unprotected
    # Outbound identity-provider and credential-broker HTTP; lives for the process.
    idp_transport = oidc_transport or build_transport()
    app.state.oidc_http = build_http_client(idp_transport)
    broker_http_transport = broker_transport or build_async_broker_transport()
    app.state.broker_http = build_async_broker_http_client(broker_http_transport)
    # A declared Content-Length past the route's ceiling is rejected before the
    # body is read. Project upload routes retain the worst-case 6x JSON escape
    # allowance, thumbnail PUT routes use the thumbnail limit, broker proxy
    # POST routes allow at least MAX_PROXY_REQUEST_BODY_BYTES, and standard
    # JSON/auth endpoints use a tight default ceiling. GEOLIBRE_MAX_REQUEST_BYTES
    # explicitly overrides all routes when configured.
    explicit_max_request_bytes = _optional_positive_int_env("GEOLIBRE_MAX_REQUEST_BYTES")
    if explicit_max_request_bytes is not None:
        app.add_middleware(
            BodySizeLimitMiddleware,
            max_bytes=explicit_max_request_bytes,
        )
    else:
        project_body_ceiling = max_project_bytes * 6 + 1024
        thumbnail_body_ceiling = max_thumbnail_bytes + 1024
        broker_body_ceiling = max(DEFAULT_MAX_REQUEST_BYTES, MAX_PROXY_REQUEST_BODY_BYTES + 1024)
        app.add_middleware(
            BodySizeLimitMiddleware,
            max_bytes=DEFAULT_MAX_REQUEST_BYTES,
            path_limits=(
                (frozenset({"POST"}), PROJECT_CREATE_PATH_RE, project_body_ceiling),
                (frozenset({"PUT"}), PROJECT_CONTENT_PATH_RE, project_body_ceiling),
                (frozenset({"PUT"}), THUMBNAIL_UPLOAD_PATH_RE, thumbnail_body_ceiling),
                (frozenset({"POST"}), BROKER_PROXY_PATH_RE, broker_body_ceiling),
            ),
        )
    # Added after the body limit so it wraps it: a throttled client is refused
    # before any body is read.
    auth_rate = parse_rate("GEOLIBRE_RATE_LIMIT_AUTH", DEFAULT_AUTH_RATE)
    api_rate = parse_rate("GEOLIBRE_RATE_LIMIT_API", DEFAULT_API_RATE)
    owns_rate_limit_backend = rate_limit_backend is None
    if rate_limit_backend is not None:
        resolved_rate_limiter: RateLimitBackend = rate_limit_backend
    elif auth_rate or api_rate or os.getenv(RATE_LIMIT_BACKEND_ENV):
        resolved_rate_limiter = build_rate_limit_backend(engine=engine)
    else:
        resolved_rate_limiter = FixedWindowLimiter()
    app.state.rate_limit_backend = resolved_rate_limiter
    if (
        is_production_url(base_url)
        and not app.state.trusted_proxy.networks
        and (auth_rate or api_rate)
    ):
        logger.warning(
            "Client rate limiting uses direct peer addresses. If this API is behind a "
            "reverse proxy, configure GEOLIBRE_TRUSTED_PROXIES to avoid sharing "
            "one rate budget across its users."
        )
    app.add_middleware(
        RateLimitMiddleware,
        auth_rate=auth_rate,
        api_rate=api_rate,
        limiter=resolved_rate_limiter,
    )

    origins = [x.strip() for x in os.getenv("GEOLIBRE_CORS_ORIGINS", "*").split(",") if x.strip()]
    # CORSMiddleware treats a "*" anywhere in the list as allow-all, so a value
    # like "*,https://app.example" would otherwise pair allow-all with
    # allow_credentials=True (the list is not exactly ["*"]) and accept
    # credentialed requests from any origin. Wildcard wins, and drops credentials
    # with it.
    wildcard = "*" in origins

    oauth_origins: set[str] = set()
    if oauth_config is not None:
        for client in oauth_config.clients.values():
            for uri in client.redirect_uris:
                if uri.startswith(("http://", "https://")):
                    parsed = urlparse(uri)
                    oauth_origins.add(f"{parsed.scheme}://{parsed.netloc}")
        for origin in origins:
            if origin in (
                "tauri://localhost",
                "http://tauri.localhost",
                "http://localhost:5173",
                "http://127.0.0.1:5173",
            ):
                oauth_origins.add(origin)
    # Registered last so it is the outermost layer: Starlette wraps in reverse
    # order of registration, and with the body limit outermost its 413 returned
    # without CORS headers, leaving a browser unable to read the documented
    # error body.
    # Always use PathCORSMiddleware so /broker/* enforces per-registration
    # origin allowlists instead of inheriting a wildcard API CORS policy.
    app.add_middleware(
        PathCORSMiddleware,
        api_origins=["*"] if wildcard else origins,
        api_credentials=not wildcard,
        oauth_origins=sorted(oauth_origins)
        if oauth_config is not None
        else (["*"] if wildcard else origins),
    )

    @app.get("/health")
    def health():
        return {"ok": True, "service": "geolibre-server"}

    @app.exception_handler(HTTPException)
    async def http_error(_request: Request, exc: HTTPException):
        detail = exc.detail if isinstance(exc.detail, str) else "request failed"
        return JSONResponse({"error": detail}, status_code=exc.status_code, headers=exc.headers)

    @app.exception_handler(InsufficientScopeError)
    async def insufficient_scope_handler(_request: Request, exc: InsufficientScopeError):
        """Serialize an insufficient-scope failure as a documented 403."""
        return JSONResponse(
            {"error": "insufficient_scope", "requiredScope": exc.required_scope},
            status_code=403,
            headers=exc.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError):
        return JSONResponse({"error": str(exc.errors()[0]["msg"])}, status_code=422)

    @app.exception_handler(ScimError)
    async def scim_error(_request: Request, exc: ScimError):
        """Serialize a SCIM failure as an RFC 7644 error message."""
        return JSONResponse(
            {
                "schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"],
                "status": str(exc.status),
                "detail": exc.detail,
                **({"scimType": exc.scim_type} if exc.scim_type else {}),
            },
            status_code=exc.status,
            media_type=SCIM_MEDIA_TYPE,
            headers=exc.headers,
        )

    @app.exception_handler(Exception)
    async def unexpected_error(_request: Request, exc: Exception):
        # Only HTTPException and RequestValidationError were handled, so anything
        # else (a database error, say) escaped as a plain-text 500 and broke the
        # documented "errors are JSON objects with an error string" contract. The
        # detail is logged rather than returned, so internals are not disclosed.
        logger.exception("unhandled error", exc_info=exc)
        return JSONResponse({"error": "internal server error"}, status_code=500)

    # Identity routes must precede the username/slug catch-alls below.
    app.include_router(build_identity_router())
    app.include_router(build_lifecycle_router())
    app.include_router(build_enterprise_admin_router())
    app.include_router(build_group_policy_router())
    app.include_router(build_scim_router())
    app.include_router(build_broker_router(base_url))
    app.include_router(
        build_collab_identity_router(
            # Verbatim: the relay HMACs with the exact same bytes.
            os.getenv(COLLAB_IDENTITY_SECRET_ENV) or None,
            collab_identity_ttl(),
        )
    )
    if oauth_config is not None:
        app.include_router(build_oauth_router(oauth_config))

    ctx = AppContext(
        base_url=base_url,
        viewer_url=viewer_url,
        object_storage=object_storage,
        sessions=sessions,
        clock_fn=clock_fn,
        is_sqlite=is_sqlite,
        legacy_project_owner_required=legacy_project_owner_required,
        max_project_bytes=max_project_bytes,
        max_thumbnail_bytes=max_thumbnail_bytes,
        resolved_user_quota=resolved_user_quota,
        resolved_org_quota=resolved_org_quota,
        oauth_config=oauth_config,
    )
    app.include_router(build_organizations_router(ctx))
    app.include_router(build_groups_router(ctx))
    app.include_router(build_projects_router(ctx))
    app.include_router(build_transfers_router(ctx))
    # Public catch-all routes (/{username}/{slug}) must remain last.
    app.include_router(build_public_pages_router(ctx))

    return app


def run() -> None:
    import uvicorn

    # A factory, not a module-level `app = create_app()`. Building the app at
    # import time opens the database and creates the storage root as a side
    # effect of importing this module -- which the test suite does, leaving a
    # stray ./geolibre-server-api.db and ./data in whatever directory pytest ran
    # from.
    uvicorn.run(
        "geolibre_server_api.main:create_app",
        factory=True,
        host=os.getenv("GEOLIBRE_HOST", "0.0.0.0"),  # noqa: S104 - containers bind all interfaces
        port=int(os.getenv("GEOLIBRE_PORT", "8000")),
    )
