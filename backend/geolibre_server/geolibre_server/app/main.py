"""
GeoLibre processing sidecar (FastAPI).

Each capability lives in its own router: Whitebox tools (``/whitebox``), format
conversion (``/conversion``), raster (``/raster``) and vector (``/vector``)
tools, PostGIS and SQL Server (``/postgis``, ``/mssql``), spatial SQL with
Apache Sedona / SedonaDB (``/sql``), point clouds (``/pointcloud``),
segmentation (``/ml``) and OBIA (``/obia``).
"""

from __future__ import annotations

import hmac
import os
import signal
import threading
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .. import __version__
from .caller_identity import (
    reset_current_caller,
    resolve_caller_from_headers,
    set_current_caller,
)
from .conversion import router as conversion_router
from .ml import aclose_http_clients, stop_child_server
from .ml import router as ml_router
from .mssql import (
    MssqlWriteRolledBack,
    close_mssql_pool,
    mssql_write_rolled_back_handler,
)
from .mssql import (
    router as mssql_router,
)
from .network_policy import apply_gdal_environment, network_mode, remote_dataset_policy
from .obia import router as obia_router
from .pointcloud import router as pointcloud_router
from .postgis import close_postgis_pool
from .postgis import router as postgis_router
from .raster import router as raster_router
from .sql import router as sql_router
from .tenant import (
    is_multi_tenant_enabled,
    normalize_tenant_id,
    reset_current_tenant,
    set_current_tenant,
)
from .vector import router as vector_router
from .whitebox import router as whitebox_router

# A shared secret the caller must present on every request. The desktop shell
# generates a fresh token per launch and passes it via this env var (and to the
# frontend); the Docker image injects it at the nginx proxy. When unset (e.g.
# ``python -m geolibre_server`` for local dev, or the pytest suite) the check is
# skipped so those flows keep working. CORS is *not* a sufficient control on its
# own: a browser can send a simple cross-origin POST without a preflight (CSRF),
# and a DNS-rebinding attacker can read responses too. The token closes both.
SIDECAR_TOKEN = os.environ.get("GEOLIBRE_SIDECAR_TOKEN", "").strip()
# Compared as bytes: Starlette decodes request headers as latin-1, so a header
# with a byte > 0x7F arrives as a non-ASCII ``str`` and ``hmac.compare_digest``
# would raise ``TypeError`` (turning an auth failure into a 500). Encoding both
# sides keeps the comparison constant-time and simply fails to match.
_SIDECAR_TOKEN_BYTES = SIDECAR_TOKEN.encode("utf-8")

# Endpoints reachable without the token: the health probe (used by the Rust
# readiness poll and the frontend before it holds a token) and CORS preflight.
_TOKEN_EXEMPT_PATHS = frozenset({"/health"})


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    try:
        yield
    finally:
        await aclose_http_clients()
        close_postgis_pool()
        close_mssql_pool()


# Strict offline mode: GDAL/PROJ network drivers off before any router
# imports a reader.
apply_gdal_environment()

app = FastAPI(title="GeoLibre Server", version=__version__, lifespan=_lifespan)
app.add_exception_handler(MssqlWriteRolledBack, mssql_write_rolled_back_handler)


@app.middleware("http")
async def bind_tenant_context(request: Request, call_next):
    """Bind optional (or required in multi-tenant mode) tenant isolation context.

    Trust model: the sidecar expects an authenticated reverse proxy or gateway
    (such as nginx with ``GEOLIBRE_TRUSTED_TENANT_HEADER``) to strip untrusted
    client headers and inject ``X-GeoLibre-Tenant`` from a verified identity.
    """
    if request.method == "OPTIONS" or request.url.path in _TOKEN_EXEMPT_PATHS:
        return await call_next(request)
    raw_tenant = request.headers.get("x-geolibre-tenant") or request.headers.get(
        "x-geolibre-session"
    )
    try:
        tenant_id = normalize_tenant_id(raw_tenant)
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
    if is_multi_tenant_enabled() and tenant_id is None:
        return JSONResponse(
            status_code=400,
            content={"detail": "Missing X-GeoLibre-Tenant header"},
        )
    token = set_current_tenant(tenant_id)
    try:
        return await call_next(request)
    finally:
        reset_current_tenant(token)


@app.middleware("http")
async def bind_caller_identity(request: Request, call_next):
    """Bind optional authenticated caller identity and roles for the request.

    Trust model: when ``GEOLIBRE_IDENTITY_JWT_SECRET`` is configured, only
    verified HS256 JWTs in ``X-GeoLibre-Identity-Token`` are accepted.
    Otherwise, when ``GEOLIBRE_TRUST_IDENTITY_HEADERS=1`` is explicitly enabled
    behind an authenticating reverse proxy (such as nginx with
    ``GEOLIBRE_TRUSTED_USER_HEADER`` and ``GEOLIBRE_TRUSTED_ROLES_HEADER``),
    the proxy strips untrusted client headers and injects ``X-GeoLibre-User`` /
    ``X-GeoLibre-Roles``.
    """
    if request.method == "OPTIONS" or request.url.path in _TOKEN_EXEMPT_PATHS:
        return await call_next(request)
    try:
        caller = resolve_caller_from_headers(request.headers)
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
    token = set_current_caller(caller)
    try:
        return await call_next(request)
    finally:
        reset_current_caller(token)


# Registered after tenant and caller-identity middlewares because Starlette
# runs @app.middleware("http") hooks in LIFO order; keeping this outermost of
# the three ensures requests missing the sidecar token always fail with 401
# before any caller or tenant headers are parsed.
@app.middleware("http")
async def require_sidecar_token(request: Request, call_next):
    """Reject requests that do not present the per-launch sidecar token.

    The token may be supplied either as ``X-GeoLibre-Token: <token>`` or as
    ``Authorization: Bearer <token>``. ``OPTIONS`` preflights and ``/health`` are
    exempt so CORS and readiness probing keep working. No-ops when
    ``GEOLIBRE_SIDECAR_TOKEN`` is unset.
    """
    if (
        SIDECAR_TOKEN
        and request.method != "OPTIONS"
        and request.url.path not in _TOKEN_EXEMPT_PATHS
    ):
        provided = request.headers.get("x-geolibre-token", "")
        if not provided:
            auth = request.headers.get("authorization", "")
            if auth.lower().startswith("bearer "):
                provided = auth[7:].strip()
        # Constant-time compare (on bytes; see _SIDECAR_TOKEN_BYTES) so a timing
        # side channel cannot leak the token and a non-ASCII header can't crash.
        if not hmac.compare_digest(provided.encode("utf-8"), _SIDECAR_TOKEN_BYTES):
            return JSONResponse(
                status_code=401,
                content={"detail": "Missing or invalid sidecar token"},
            )
    return await call_next(request)


# Reject requests whose Host header is not a loopback name, blocking
# DNS-rebinding attacks that would otherwise let a remote page treat the sidecar
# as same-origin. ``testserver`` is Starlette's TestClient default host. These
# are the IPv4 loopback names uvicorn binds (``--host 127.0.0.1``); no IPv6
# loopback (``::1``) is listed because the server never binds it — and
# TrustedHostMiddleware's ``Host.split(":")[0]`` mis-parses a bracketed
# ``[::1]:port`` anyway, so IPv6 binding would need revisiting here first.
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=["localhost", "127.0.0.1", "testserver"],
)
# Restrict CORS to the Tauri webview origins and the pinned Vite dev server
# (vite.config.ts sets strictPort on 5173) rather than any localhost port, so a
# stray local web app cannot reach the Whitebox endpoints from a browser.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=(
        r"^(http://localhost:5173|http://127\.0\.0\.1:5173"
        r"|tauri://localhost|http://tauri\.localhost)$"
    ),
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["*"],
)
app.include_router(whitebox_router)
app.include_router(conversion_router)
app.include_router(raster_router)
app.include_router(vector_router)
app.include_router(postgis_router)
app.include_router(mssql_router)
app.include_router(sql_router)
app.include_router(pointcloud_router)
app.include_router(ml_router)
app.include_router(obia_router)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "networkMode": network_mode(),
        "remoteDatasets": remote_dataset_policy(),
    }


@app.post("/shutdown")
def shutdown():
    """Request graceful shutdown of the local sidecar process."""
    if os.environ.get("GEOLIBRE_DISABLE_SHUTDOWN") == "1" or is_multi_tenant_enabled():
        raise HTTPException(status_code=403, detail="Sidecar shutdown is disabled")
    # Stop the launched samgeo-api child (if any) and drain pooled resources so
    # nothing outlives this sidecar.
    stop_child_server()
    close_postgis_pool()
    close_mssql_pool()
    threading.Thread(target=_terminate_current_process, daemon=True).start()
    return {"status": "shutting_down"}


def _terminate_current_process() -> None:
    """Terminate the current process after the response is returned.

    Raises ``SIGINT`` rather than ``SIGTERM`` so uvicorn runs its graceful
    shutdown on every platform. On Windows ``os.kill`` with ``SIGTERM`` maps to
    an uncatchable ``TerminateProcess`` that would bypass lifespan shutdown.
    """
    time.sleep(0.2)
    signal.raise_signal(signal.SIGINT)


@app.get("/token-check")
def token_check():
    """Confirm the caller presented an accepted sidecar token.

    Unlike ``/health`` this route is not token-exempt, so the desktop shell
    probes it to tell whether a sidecar already listening on the port (an orphan
    from a previous launch) accepts this launch's token. It does no work.
    """
    return {"status": "ok"}


def run():
    import uvicorn

    uvicorn.run("geolibre_server.app.main:app", host="127.0.0.1", port=8765, reload=True)


if __name__ == "__main__":
    run()
