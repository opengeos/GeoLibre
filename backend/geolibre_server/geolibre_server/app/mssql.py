"""SQL Server and Azure SQL editable-layer sidecar endpoints."""

from __future__ import annotations

import datetime
import json
import logging
import os
import secrets
import socket
import struct
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from contextlib import contextmanager
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any, Iterator, Literal, Optional, Union

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .caller_identity import get_current_caller
from .db_common import (
    TenantConnectionPool,
    allowlist_from_env,
    check_optimistic_concurrency,
    db_max_features,
    feature_limit_error,
    host_port_allowed,
    json_safe,
    normalize_host,
    plan_feature_diff,
    pool_config_from_env,
    require_features,
    row_state_hash,
    scrub_secrets,
    validate_bbox,
)
from .runtime import module_import_error
from .saved_views import (
    MSSQL_MAX_STATEMENT_PARAMS,
    MSSQL_REQUIRE_VIEW_ENV,
    CompiledViewPredicate,
    SavedViewDefinition,
    compile_tsql_view_predicate,
    geojson_filter_to_wkt,
    is_caller_authorized_for_view,
    keyed_row_state_hash,
    load_saved_view_store,
    resolve_effective_capabilities,
    resolve_saved_view,
    serialize_view_summary,
    validate_features_against_view,
)
from .tenant import get_current_tenant

router = APIRouter(prefix="/mssql", tags=["mssql"])
logger = logging.getLogger(__name__)
_MSSQL_HOSTS_ENV = "GEOLIBRE_MSSQL_HOSTS"
_DESKTOP_AUTH_ENV = "GEOLIBRE_MSSQL_DESKTOP_AUTH"
# Managed identity signs in as the *sidecar host's* Azure identity, not the
# caller's. Behind a shared proxy every browser user holds the same sidecar
# token, so allowing it there would hand any user the server's database
# rights. It is therefore desktop-only unless an operator opts in explicitly.
_ALLOW_MSI_ENV = "GEOLIBRE_MSSQL_ALLOW_MANAGED_IDENTITY"
_DEFAULT_PORT = 1433
_LOGIN_TIMEOUT_S = 10
_QUERY_TIMEOUT_S = 60
_REACHABILITY_TIMEOUT_S = 3
_GEOMETRY_SAMPLE_ROWS = 1000
# getaddrinfo cannot be cancelled, so a lookup the resolver never answers keeps
# its thread until the OS gives up. A small shared pool caps how many such
# threads failed connects can pile up; lookups queued behind them time out.
_DNS_PROBE_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="mssql-dns-probe")
_INTERACTIVE_TIMEOUT_S = 300
_SESSION_IDLE_S = 8 * 3600
_MAX_SESSIONS = 32
_TOKEN_SCOPE = "https://database.windows.net/.default"
_SQL_COPT_SS_ACCESS_TOKEN = 1256
_SQL_SS_TIMESTAMPOFFSET = -155
_SQL_SS_TIME2 = -154
_SQL_TYPE_TIMESTAMP = 93
_PREFERRED_DRIVERS = ("ODBC Driver 18 for SQL Server", "ODBC Driver 17 for SQL Server")
# `json_safe` stringifies these, but SQL Server will not implicitly cast the
# string back (nvarchar -> varbinary is error 257, and the six-digit microsecond
# form is error 241), so the write path rebinds them as native Python values.
_BINARY_COLUMN_TYPES = frozenset({"binary", "varbinary", "image"})
_TEMPORAL_COLUMN_TYPES = frozenset({"datetime", "smalldatetime", "date", "time"})
# pyproj Transformer objects are not documented as thread-safe, and FastAPI
# runs these sync endpoints in a thread pool, so serialize their use.
_TRANSFORM_LOCK = threading.Lock()


def _mssql_conn_healthy(conn: Any) -> bool:
    return not getattr(conn, "closed", False)


def _mssql_conn_probe(conn: Any) -> bool:
    """Verify a checked-out ODBC connection is still live before handing it to a caller."""
    if getattr(conn, "closed", False):
        return False
    # pyodbc's `.closed` flag only reflects local close() calls, not server-side
    # idle disconnects or dropped sockets, so probe the connection before reuse.
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchall()
        conn.rollback()
        return True
    except Exception:  # noqa: BLE001
        return False


def _mssql_conn_reset(conn: Any) -> None:
    rollback = getattr(conn, "rollback", None)
    if rollback is not None:
        rollback()


_MSSQL_PROBE_IDLE_AFTER_SECS = 30.0


def _build_mssql_pool() -> TenantConnectionPool:
    max_per_key, max_total, idle_ttl = pool_config_from_env()
    return TenantConnectionPool(
        max_per_key=max_per_key,
        max_total=max_total,
        idle_ttl_seconds=idle_ttl,
        is_healthy=_mssql_conn_healthy,
        probe_on_checkout=_mssql_conn_probe,
        probe_idle_after_seconds=_MSSQL_PROBE_IDLE_AFTER_SECS,
        reset_conn=_mssql_conn_reset,
    )


_MSSQL_POOL = _build_mssql_pool()


def close_mssql_pool() -> int:
    """Close all idle pooled SQL Server connections across all tenants."""
    return _MSSQL_POOL.close_all()


def pyodbc_import_error() -> Optional[str]:
    return module_import_error("pyodbc")


def azure_identity_import_error() -> Optional[str]:
    return module_import_error("azure.identity")


def _import_pyodbc() -> Any:
    import pyodbc

    return pyodbc


def _select_driver(pyodbc: Any) -> Optional[str]:
    available = set(pyodbc.drivers())
    return next((driver for driver in _PREFERRED_DRIVERS if driver in available), None)


def _managed_identity_allowed() -> bool:
    return os.environ.get(_DESKTOP_AUTH_ENV) == "1" or os.environ.get(_ALLOW_MSI_ENV) == "1"


def available_auth_methods() -> list[str]:
    methods = ["sql", "entra_password", "token"]
    azure = azure_identity_import_error() is None
    if azure:
        methods.append("entra_sp")
        if _managed_identity_allowed():
            methods.append("msi")
    if os.environ.get(_DESKTOP_AUTH_ENV) == "1":
        if azure:
            methods.append("entra_interactive")
        if sys.platform == "win32":
            methods.append("windows")
    return methods


@router.get("/status")
def mssql_status() -> dict[str, Any]:
    error = pyodbc_import_error()
    if error is not None:
        logger.info("pyodbc runtime unavailable: %s", error)
        return {
            "available": False,
            "message": "SQL Server runtime (pyodbc) is not installed.",
            "driver": None,
            "auth_methods": available_auth_methods(),
        }
    try:
        driver = _select_driver(_import_pyodbc())
    except Exception as exc:
        logger.info("SQL Server ODBC driver discovery failed: %s", exc)
        driver = None
    if driver is None:
        return {
            "available": False,
            "message": "Microsoft ODBC Driver 18 for SQL Server is not installed.",
            "driver": None,
            "auth_methods": available_auth_methods(),
        }
    return {
        "available": True,
        "message": f"SQL Server runtime is available ({driver}).",
        "driver": driver,
        "auth_methods": available_auth_methods(),
    }


def _require_runtime() -> tuple[Any, str]:
    if pyodbc_import_error() is not None:
        raise HTTPException(503, "pyodbc is not installed in the sidecar.")
    pyodbc = _import_pyodbc()
    driver = _select_driver(pyodbc)
    if driver is None:
        raise HTTPException(503, "Microsoft ODBC Driver for SQL Server is not installed.")
    return pyodbc, driver


def _odbc_value(value: Any) -> str:
    return "{" + str(value).replace("}", "}}") + "}"


def _parse_server(server: str) -> tuple[str, Optional[str]]:
    value = server.strip()
    if not value:
        raise HTTPException(400, "server is required")
    if any(c in value for c in ",;{}= ") or any(c.isspace() for c in value):
        raise HTTPException(
            400, "Server must be a hostname or IP address, optionally followed by \\\\instance"
        )
    parts = value.split("\\", 1)
    if len(parts) == 2 and (not parts[0] or not parts[1]):
        raise HTTPException(
            400, "Server must be a hostname or IP address, optionally followed by \\\\instance"
        )
    try:
        host = normalize_host(parts[0])
    except (ValueError, TypeError):
        raise HTTPException(
            400, "Server must be a hostname or IP address, optionally followed by \\\\instance"
        ) from None
    return host, parts[1] if len(parts) == 2 else None


AuthMethod = Literal[
    "sql", "windows", "entra_password", "entra_sp", "entra_interactive", "msi", "token"
]


class MssqlAuth(BaseModel):
    method: AuthMethod
    username: Optional[str] = None
    password: Optional[str] = None
    tenant_id: Optional[str] = None
    client_id: Optional[str] = None
    client_secret: Optional[str] = None
    access_token: Optional[str] = None


class MssqlConnectRequest(BaseModel):
    server: str
    port: int = _DEFAULT_PORT
    database: str
    encrypt: bool = True
    trust_server_certificate: bool = False
    auth: MssqlAuth


class MssqlSessionRequest(BaseModel):
    session_id: str


class MssqlReadRequest(BaseModel):
    session_id: str
    schema_name: str = "dbo"
    table: str
    geometry_column: Optional[str] = None
    excluded_fields: list[str] = []
    # Optional WGS84 bounding box [min_x, min_y, max_x, max_y] for spatial filtering.
    bbox: Optional[list[float]] = None
    # Optional name of a server-stored saved view definition (issue #1675 / #3885).
    view_name: Optional[str] = None


class MssqlChangedColumns(BaseModel):
    """Columns the client edited since load for one existing row."""

    key: Union[int, str]
    columns: list[str]


class MssqlWriteRequest(BaseModel):
    session_id: str
    schema_name: str = "dbo"
    table: str
    geometry_column: Optional[str] = None
    geojson: dict
    baseline_keys: Optional[list] = None
    capabilities: Optional[dict[str, bool]] = None
    unchanged_geometry_keys: Optional[list] = None
    changed_columns: Optional[list[MssqlChangedColumns]] = None
    expected_row_hashes: Optional[dict[str, str]] = None
    # Optional name of a server-stored saved view definition (issue #1675 / #3885).
    view_name: Optional[str] = None


def _build_connection_string(
    driver: str,
    host: str,
    instance: Optional[str],
    port: int,
    database: str,
    encrypt: bool,
    trust: bool,
    auth: MssqlAuth,
) -> str:
    server = _odbc_value(f"{host}\\{instance}") if instance else f"tcp:{host},{port}"
    pieces = [
        f"DRIVER={_odbc_value(driver)}",
        f"SERVER={server}",
        f"DATABASE={_odbc_value(database)}",
        f"Encrypt={'yes' if encrypt else 'no'}",
        f"TrustServerCertificate={'yes' if trust else 'no'}",
        f"Connection Timeout={_LOGIN_TIMEOUT_S}",
        "APP=GeoLibre",
    ]
    if auth.method == "sql":
        pieces.extend((f"UID={_odbc_value(auth.username)}", f"PWD={_odbc_value(auth.password)}"))
    elif auth.method == "entra_password":
        pieces.extend(
            (
                "Authentication=ActiveDirectoryPassword",
                f"UID={_odbc_value(auth.username)}",
                f"PWD={_odbc_value(auth.password)}",
            )
        )
    elif auth.method == "windows":
        pieces.append("Trusted_Connection=yes")
    return ";".join(pieces)


@dataclass
class _Session:
    connection_string: str
    credential: Any
    static_token: Optional[str]
    secrets: tuple[str, ...]
    last_used: float
    # Most recent access token fetched for this session, so later error
    # scrubbers cover it too (connect-time secrets alone would not).
    live_token: Optional[str] = None
    host: str = ""
    instance: Optional[str] = None
    port: int = _DEFAULT_PORT
    tenant_id: Optional[str] = None
    pool_key: str = field(default_factory=lambda: secrets.token_hex(16))
    retired: bool = False

    def sensitive(self) -> tuple[str, ...]:
        """Session secrets plus the most recently fetched access token."""
        return (*self.secrets, self.live_token) if self.live_token else self.secrets


_SESSIONS: dict[str, _Session] = {}
_SESSIONS_LOCK = threading.Lock()


def _datetimeoffset_to_str(raw: Any) -> Any:
    """Decode SQL_SS_TIMESTAMPOFFSET_STRUCT, which pyodbc cannot read natively."""
    if not isinstance(raw, (bytes, bytearray)):
        return raw
    year, month, day, hour, minute, second, nanos, tz_h, tz_m = struct.unpack("<6hI2h", raw)
    sign = "-" if tz_h < 0 or tz_m < 0 else "+"
    return (
        f"{year:04d}-{month:02d}-{day:02d} {hour:02d}:{minute:02d}:{second:02d}."
        f"{nanos:09d} {sign}{abs(tz_h):02d}:{abs(tz_m):02d}"
    )


def _time2_to_str(raw: bytes) -> str:
    """Decode SQL_SS_TIME2_STRUCT keeping all seven fractional digits.

    pyodbc's default time path divides the nanosecond fraction down to
    microseconds, so an untouched time(7) column would be rewritten with its
    last digit lost whenever another column on the row is edited.
    """
    hour, minute, second, nanos = struct.unpack("@3HI", raw)
    return f"{hour:02d}:{minute:02d}:{second:02d}.{nanos // 100:07d}"


def _timestamp_to_str(raw: bytes) -> str:
    """Decode TIMESTAMP_STRUCT (datetime2/datetime/smalldatetime) to 7 digits."""
    year, month, day, hour, minute, second, nanos = struct.unpack("@h5HI", raw)
    return (
        f"{year:04d}-{month:02d}-{day:02d} {hour:02d}:{minute:02d}:{second:02d}.{nanos // 100:07d}"
    )


def _unreachable_reason(host: str, instance: Optional[str], port: int) -> Optional[str]:
    # getaddrinfo has no timeout of its own; a hung resolver must not hold the
    # request thread, so an unanswered lookup leaves the driver message alone.
    lookup = _DNS_PROBE_EXECUTOR.submit(socket.getaddrinfo, host, port, type=socket.SOCK_STREAM)
    try:
        lookup.result(timeout=_REACHABILITY_TIMEOUT_S)
    except FutureTimeoutError:
        lookup.cancel()
        return None
    except (socket.gaierror, UnicodeError):
        # IDNA rejects empty or over-long labels before any DNS lookup.
        return f"The host name '{host}' could not be resolved"
    if instance is not None:
        return None
    try:
        with socket.create_connection((host, port), timeout=_REACHABILITY_TIMEOUT_S):
            return None
    except OSError:
        return f"Nothing is accepting connections at {host}:{port}"


def _open_connection(session: _Session) -> Any:
    pyodbc = _import_pyodbc()
    attrs = None
    if session.static_token is not None or session.credential is not None:
        try:
            token = session.static_token or session.credential.get_token(_TOKEN_SCOPE).token
            session.live_token = token
            raw = token.encode("utf-16-le")
            attrs = {_SQL_COPT_SS_ACCESS_TOKEN: struct.pack(f"<I{len(raw)}s", len(raw), raw)}
        except Exception as exc:
            raise HTTPException(
                400,
                f"Microsoft Entra sign-in failed: {scrub_secrets(str(exc), session.sensitive())}",
            ) from exc
    connected = False
    try:
        conn = pyodbc.connect(
            session.connection_string,
            timeout=_LOGIN_TIMEOUT_S,
            autocommit=False,
            **({"attrs_before": attrs} if attrs is not None else {}),
        )
        connected = True
        conn.timeout = _QUERY_TIMEOUT_S
        conn.add_output_converter(_SQL_SS_TIMESTAMPOFFSET, _datetimeoffset_to_str)
        conn.add_output_converter(_SQL_SS_TIME2, _time2_to_str)
        conn.add_output_converter(_SQL_TYPE_TIMESTAMP, _timestamp_to_str)
        return conn
    except Exception as exc:
        driver_message = scrub_secrets(str(exc), session.sensitive())
        reason = (
            _unreachable_reason(session.host, session.instance, session.port)
            if session.host and not connected
            else None
        )
        detail = (
            f"Could not connect to SQL Server: {reason}. Driver message: {driver_message}"
            if reason
            else f"Could not connect to SQL Server: {driver_message}"
        )
        raise HTTPException(400, detail) from exc


class MssqlWriteRolledBack(HTTPException):
    """Write-back failed before commit and rollback succeeded; the table is unchanged."""


async def mssql_write_rolled_back_handler(
    request: Request, exc: MssqlWriteRolledBack
) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "rolled_back": True},
    )


def _safe_rollback(conn: Any, secrets: tuple[str, ...]) -> bool:
    """Roll back without masking the write error that triggered the rollback.

    A broken connection (lost network, query timeout) raises from rollback()
    too; swallowing that keeps the original, scrubbed error and the 400 intact.
    """
    try:
        conn.rollback()
        return True
    except Exception as exc:
        logger.warning("SQL Server rollback failed: %s", scrub_secrets(str(exc), secrets))
        return False


@contextmanager
def _connection(session: _Session) -> Iterator[Any]:
    """Check out a tenant-isolated pooled ODBC connection for *session*.

    On clean exit the connection is rolled back and returned to the session's
    bounded tenant-partitioned pool unless the session was retired mid-flight;
    on any exception it is closed immediately so broken sockets never re-enter
    the pool.
    """
    conn, gen = _MSSQL_POOL._acquire_with_generation(
        session.tenant_id,
        session.pool_key,
        lambda: _open_connection(session),
    )
    broken = False
    try:
        yield conn
    except BaseException:
        broken = True
        raise
    finally:
        _MSSQL_POOL.release(
            session.tenant_id,
            session.pool_key,
            conn,
            broken=broken or session.retired,
            generation=gen,
        )


def _get_session(session_id: str) -> _Session:
    now = time.monotonic()
    active_tenant = get_current_tenant()
    expired_sessions: list[_Session] = []
    with _SESSIONS_LOCK:
        for key in [
            key for key, value in _SESSIONS.items() if now - value.last_used > _SESSION_IDLE_S
        ]:
            expired = _SESSIONS.pop(key)
            expired.retired = True
            expired_sessions.append(expired)
        session = _SESSIONS.get(session_id)
        if session is not None and session.tenant_id == active_tenant:
            session.last_used = now
        else:
            session = None
    for expired in expired_sessions:
        _MSSQL_POOL.close_key(expired.tenant_id, expired.pool_key)
    if session is None:
        raise HTTPException(410, "Unknown or expired SQL Server session; reconnect.")
    return session


def _credential(auth: MssqlAuth) -> Any:
    if auth.method == "token":
        return None
    if auth.method not in {"entra_sp", "entra_interactive", "msi"}:
        return None
    try:
        from azure.identity import (
            ClientSecretCredential,
            InteractiveBrowserCredential,
            ManagedIdentityCredential,
        )

        if auth.method == "entra_sp":
            return ClientSecretCredential(auth.tenant_id, auth.client_id, auth.client_secret)
        if auth.method == "entra_interactive":
            kwargs = {
                k: v for k, v in (("tenant_id", auth.tenant_id), ("client_id", auth.client_id)) if v
            }
            return InteractiveBrowserCredential(timeout=_INTERACTIVE_TIMEOUT_S, **kwargs)
        return ManagedIdentityCredential(
            **({"client_id": auth.client_id} if auth.client_id else {})
        )
    except Exception as exc:
        secrets_to_scrub = tuple(
            secret for secret in (auth.client_secret, auth.password, auth.access_token) if secret
        )
        detail = scrub_secrets(str(exc), secrets_to_scrub)
        raise HTTPException(400, f"Microsoft Entra sign-in failed: {detail}") from exc


def _validate_target(request: MssqlConnectRequest) -> tuple[str, Optional[str]]:
    host, instance = _parse_server(request.server)
    if not request.database.strip():
        raise HTTPException(400, "database is required")
    if not 1 <= request.port <= 65535:
        raise HTTPException(400, "Invalid SQL Server port")
    allowed = allowlist_from_env(
        _MSSQL_HOSTS_ENV, "SQL Server access is disabled; configure GEOLIBRE_MSSQL_HOSTS"
    )
    if allowed is not None and not host_port_allowed(
        allowed, host, None if instance else request.port
    ):
        raise HTTPException(403, "SQL Server host or port is not allowed")
    return host, instance


@router.post("/connect")
def mssql_connect(request: MssqlConnectRequest) -> dict[str, str]:
    pyodbc, driver = _require_runtime()
    host, instance = _validate_target(request)
    method = request.auth.method
    if method == "msi" and not _managed_identity_allowed():
        raise HTTPException(
            403,
            f"Managed identity authentication is disabled; set {_ALLOW_MSI_ENV}=1 to allow it",
        )
    if method not in available_auth_methods():
        if method in {"windows", "entra_interactive"} and os.environ.get(_DESKTOP_AUTH_ENV) != "1":
            raise HTTPException(
                403, "This authentication method is only available in GeoLibre Desktop"
            )
        if method == "windows" and sys.platform != "win32":
            raise HTTPException(
                400, "Windows authentication requires the sidecar to run on Windows"
            )
        raise HTTPException(503, "azure-identity is not installed in the sidecar.")
    required = {
        "sql": ("username", "password"),
        "entra_password": ("username", "password"),
        "entra_sp": ("tenant_id", "client_id", "client_secret"),
        "token": ("access_token",),
    }
    for auth_field in required.get(method, ()):
        if not getattr(request.auth, auth_field):
            raise HTTPException(400, f"{auth_field} is required for {method} authentication")
    cs = _build_connection_string(
        driver,
        host,
        instance,
        request.port,
        request.database,
        request.encrypt,
        request.trust_server_certificate,
        request.auth,
    )
    credential = _credential(request.auth)
    static_token = request.auth.access_token if method == "token" else None
    secret_values = tuple(
        x
        for x in (request.auth.password, request.auth.client_secret, request.auth.access_token)
        if x
    )
    session = _Session(
        connection_string=cs,
        credential=credential,
        static_token=static_token,
        secrets=secret_values,
        last_used=time.monotonic(),
        host=host,
        instance=instance,
        port=request.port,
        tenant_id=get_current_tenant(),
    )
    # The token is fetched once, inside the probe below: _open_connection signs
    # in and surfaces any credential error with the same scrubbed message.
    with _connection(session) as conn:
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT 1")
        except Exception as exc:
            raise HTTPException(
                400,
                f"Could not connect to SQL Server: {scrub_secrets(str(exc), session.sensitive())}",
            ) from exc
    sid = secrets.token_urlsafe(32)
    evicted_session: Optional[_Session] = None
    with _SESSIONS_LOCK:
        if len(_SESSIONS) >= _MAX_SESSIONS:
            oldest = min(_SESSIONS, key=lambda key: _SESSIONS[key].last_used)
            evicted_session = _SESSIONS.pop(oldest, None)
            if evicted_session is not None:
                evicted_session.retired = True
        _SESSIONS[sid] = session
    if evicted_session is not None:
        _MSSQL_POOL.close_key(evicted_session.tenant_id, evicted_session.pool_key)
    return {"session_id": sid}


@router.post("/disconnect")
def mssql_disconnect(request: MssqlSessionRequest) -> dict[str, bool]:
    active_tenant = get_current_tenant()
    removed: Optional[_Session] = None
    with _SESSIONS_LOCK:
        existing = _SESSIONS.get(request.session_id)
        if existing is not None and existing.tenant_id == active_tenant:
            removed = _SESSIONS.pop(request.session_id, None)
            if removed is not None:
                removed.retired = True
    if removed is not None:
        _MSSQL_POOL.close_key(removed.tenant_id, removed.pool_key)
    return {"ok": True}


def _tsql_pk_table_var_type(sql_type: str) -> Optional[str]:
    """Return a lossless T-SQL table-variable column type for *sql_type*, or None."""
    normalized = sql_type.lower()
    if normalized in {
        "int",
        "bigint",
        "smallint",
        "tinyint",
        "uniqueidentifier",
        "date",
        "datetime",
        "smalldatetime",
        "float",
        "real",
        "money",
        "smallmoney",
        "bit",
    }:
        return normalized
    if normalized in {"datetime2", "datetimeoffset", "time"}:
        return f"{normalized}(7)"
    if normalized in {"nvarchar", "nchar"}:
        return "nvarchar(4000)"
    if normalized in {"varchar", "char"}:
        return "varchar(8000)"
    if normalized in {"varbinary", "binary"}:
        return "varbinary(8000)"
    return None


def _q(name: str) -> str:
    return "[" + name.replace("]", "]]") + "]"


def _bind_value(value: Any, sql_type: str) -> Any:
    """Turn a client value back into a type SQL Server can bind.

    Reads run every column through ``json_safe``, so binary columns arrive as
    hex strings and temporal columns as ISO-ish strings. The unchanged values
    are copied into the diff, so both paths must restore the native type or the
    statement fails to bind (errors 257 and 241 respectively).
    """
    if isinstance(value, (dict, list)):
        return json.dumps(value)
    if value is None or not isinstance(value, str):
        return value
    if sql_type in _BINARY_COLUMN_TYPES:
        try:
            return bytes.fromhex(value)
        except ValueError:
            raise HTTPException(400, f"Value for {sql_type} column is not valid hex") from None
    # date.fromisoformat rejects a trailing "Z", which JavaScript's
    # Date.toISOString() emits, so normalize it before parsing.
    if sql_type == "date":
        try:
            return datetime.date.fromisoformat(value.removesuffix("Z"))
        except ValueError:
            raise HTTPException(400, "Value for date column is not a valid date") from None
    if sql_type == "time":
        try:
            # Validate only: pyodbc sends datetime.time as TIME_STRUCT, which
            # drops fractional seconds, so bind the string instead.
            datetime.time.fromisoformat(value.removesuffix("Z"))
            return value.removesuffix("Z")
        except ValueError:
            raise HTTPException(400, "Value for time column is not a valid time") from None
    if sql_type == "datetimeoffset":
        # Read back by _datetimeoffset_to_str in a form SQL Server parses.
        return value
    if sql_type == "datetime2":
        # Validate, but bind the string: a datetime object would cut the seventh
        # fractional digit that the read path preserved.
        try:
            datetime.datetime.fromisoformat(value.removesuffix("Z"))
            return value.removesuffix("Z")
        except ValueError:
            raise HTTPException(
                400, "Value for datetime2 column is not a valid timestamp"
            ) from None
    if sql_type in _TEMPORAL_COLUMN_TYPES:
        try:
            return datetime.datetime.fromisoformat(
                value[:-1] + "+00:00" if value.endswith("Z") else value
            )
        except ValueError:
            raise HTTPException(
                400, f"Value for {sql_type} column is not a valid timestamp"
            ) from None
    return value


def _probe_geometry(
    cur: Any, schema: str, table: str, geometry_column: str
) -> tuple[Optional[int], list[str], bool]:
    geom = _q(geometry_column)
    cur.execute(
        f"SELECT sampled.srid, sampled.geometry_type, COUNT(*) FROM "
        f"(SELECT TOP ({_GEOMETRY_SAMPLE_ROWS}) {geom}.STSrid AS srid, "
        f"{geom}.STGeometryType() AS geometry_type FROM {_q(schema)}.{_q(table)} "
        f"WHERE {geom} IS NOT NULL) AS sampled "
        "GROUP BY sampled.srid, sampled.geometry_type ORDER BY COUNT(*) DESC"
    )
    rows = cur.fetchall()
    if not rows:
        return None, [], False
    srids = {int(row[0]) for row in rows}
    geometry_types = list(dict.fromkeys(row[1] for row in rows))
    return int(rows[0][0]), geometry_types, len(srids) > 1


def _table_info(
    cur: Any, schema: str, table: str, geometry_column: Optional[str] = None
) -> dict[str, Any]:
    cur.execute(
        """
        SELECT t.object_id
        FROM sys.tables t
        JOIN sys.schemas s ON s.schema_id = t.schema_id
        WHERE s.name = ? AND t.name = ?
        """,
        (schema, table),
    )
    obj = cur.fetchone()
    if obj is None:
        raise HTTPException(404, f"Spatial table not found: {schema}.{table}")
    object_id = obj[0]
    cur.execute(
        """
        SELECT c.name, ty.name, c.is_identity, c.default_object_id, c.is_computed
        FROM sys.columns c
        JOIN sys.types ty ON ty.user_type_id = c.user_type_id
        WHERE c.object_id = ?
        ORDER BY c.column_id
        """,
        (object_id,),
    )
    rows = cur.fetchall()
    spatial = [r for r in rows if r[1] in ("geometry", "geography")]
    if not spatial:
        raise HTTPException(404, f"Spatial table not found: {schema}.{table}")
    if geometry_column is not None and not any(r[0] == geometry_column for r in spatial):
        raise HTTPException(
            400, f"Geometry column not found on {schema}.{table}: {geometry_column}"
        )
    selected = next(
        (r for r in spatial if r[0] == geometry_column), sorted(spatial, key=lambda r: r[0])[0]
    )
    geom, column_type = selected[0], selected[1]
    # A spatial column can contain several SRIDs and geometry types. Keep a
    # representative SRID for the layer while exposing mixed data explicitly.
    # Probe a bounded sample; empty spatial columns have no native SRID yet.
    probed_srid, geometry_types, mixed_srid = _probe_geometry(cur, schema, table, geom)
    srid = probed_srid if probed_srid is not None else 4326
    cur.execute(
        """
        SELECT c.name
        FROM sys.indexes i
        JOIN sys.index_columns ic
          ON ic.object_id = i.object_id AND ic.index_id = i.index_id
        JOIN sys.columns c
          ON c.object_id = ic.object_id AND c.column_id = ic.column_id
        WHERE i.is_primary_key = 1 AND i.object_id = ? AND ic.key_ordinal > 0
        ORDER BY ic.key_ordinal
        """,
        (object_id,),
    )
    primary_key_columns = [row[0] for row in cur.fetchall()]
    pk = primary_key_columns[0] if len(primary_key_columns) == 1 else None
    columns = [
        r[0]
        for r in rows
        if r[1] not in ("geometry", "geography", "hierarchyid", "sql_variant", "timestamp")
    ]
    by_name = {r[0]: r for r in rows}
    writable = [c for c in columns if c != pk and not by_name[c][2] and not by_name[c][4]]
    pkrow = by_name.get(pk) if pk else None
    return {
        "geometry_column": geom,
        "column_type": column_type,
        "srid": srid,
        "geometry_type": geometry_types[0] if geometry_types else "Unknown",
        "geometry_types": geometry_types,
        "mixed_geometry": len(geometry_types) > 1,
        "mixed_srid": mixed_srid,
        "primary_key": pk,
        "primary_key_columns": primary_key_columns,
        "pk_is_generated": bool(pkrow and (pkrow[2] or pkrow[3] != 0)),
        "pk_is_identity": bool(pkrow and pkrow[2]),
        "columns": columns,
        "writable": writable,
        "column_types": {r[0]: r[1] for r in rows},
    }


@router.post("/tables")
def mssql_tables(request: MssqlSessionRequest) -> dict[str, Any]:
    session = _get_session(request.session_id)
    pyodbc = _import_pyodbc()
    try:
        with _connection(session) as conn:
            cur = conn.cursor()
            cur.execute(
                """
                SELECT s.name, t.name, c.name, ty.name
                FROM sys.columns c
                JOIN sys.tables t ON t.object_id = c.object_id
                JOIN sys.schemas s ON s.schema_id = t.schema_id
                JOIN sys.types ty ON ty.user_type_id = c.user_type_id
                WHERE ty.name IN ('geometry', 'geography')
                  AND t.is_ms_shipped = 0
                ORDER BY s.name, t.name, c.name
                """
            )
            rows = cur.fetchall()
            cur.execute(
                """
                SELECT s.name, t.name, c.name, ic.key_ordinal
                FROM sys.indexes i
                JOIN sys.index_columns ic
                  ON ic.object_id = i.object_id AND ic.index_id = i.index_id
                JOIN sys.columns c
                  ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                JOIN sys.tables t ON t.object_id = i.object_id
                JOIN sys.schemas s ON s.schema_id = t.schema_id
                WHERE i.is_primary_key = 1 AND ic.key_ordinal > 0
                ORDER BY s.name, t.name, ic.key_ordinal
                """
            )
            pks: dict[tuple[str, str], list[str]] = {}
            for row in cur.fetchall():
                pks.setdefault((row[0], row[1]), []).append(row[2])
            tables = []
            for schema, table, geom, coltype in rows:
                # A table the login cannot SELECT from must not hide the rest
                # of the catalog; its SRID and geometry type remain unknown.
                try:
                    probed_srid, geometry_types, mixed_srid = _probe_geometry(
                        cur, schema, table, geom
                    )
                except pyodbc.Error as exc:
                    logger.info(
                        "SQL Server geometry probe of %s.%s failed: %s",
                        schema,
                        table,
                        scrub_secrets(str(exc), session.sensitive()),
                    )
                    probed_srid, geometry_types, mixed_srid = 0, [], False
                primary_key_columns = pks.get((schema, table), [])
                tables.append(
                    {
                        "schema": schema,
                        "table": table,
                        "geometry_column": geom,
                        "column_type": coltype,
                        "srid": probed_srid if probed_srid is not None else 4326,
                        "geometry_type": geometry_types[0] if geometry_types else "Unknown",
                        "geometry_types": geometry_types,
                        "mixed_geometry": len(geometry_types) > 1,
                        "mixed_srid": mixed_srid,
                        "primary_key": (
                            primary_key_columns[0] if len(primary_key_columns) == 1 else None
                        ),
                        "primary_key_columns": primary_key_columns,
                    }
                )
            return {"tables": tables}
    except HTTPException:
        raise
    except Exception as exc:
        msg = scrub_secrets(str(exc), session.sensitive())
        logger.error("SQL Server table listing failed: %s", msg)
        raise HTTPException(400, f"Could not list tables: {msg}") from exc


@lru_cache(maxsize=64)
def _transformer(src: int, dst: int) -> Any:
    try:
        from pyproj import Transformer

        return Transformer.from_crs(f"EPSG:{src}", f"EPSG:{dst}", always_xy=True)
    except Exception:
        raise HTTPException(400, f"Unsupported SRID {src}") from None


def _wkb_to_geojson(wkb: Optional[bytes], srid: int, column_type: str) -> Optional[dict]:
    if wkb is None:
        return None
    try:
        import shapely
        from shapely.ops import transform

        geometry = shapely.from_wkb(bytes(wkb))
        if srid not in (0, 4326):
            transformer = _transformer(srid, 4326)
            with _TRANSFORM_LOCK:
                geometry = transform(transformer.transform, geometry)
        return json.loads(shapely.to_geojson(geometry))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, f"Could not decode SQL Server geometry: {exc}") from exc


def _orient_for_geography(geometry: Any) -> Any:
    from shapely.geometry import GeometryCollection, MultiPolygon, Polygon
    from shapely.geometry.polygon import orient

    if isinstance(geometry, Polygon):
        return orient(geometry, sign=1.0)
    if isinstance(geometry, MultiPolygon):
        return MultiPolygon([orient(p, sign=1.0) for p in geometry.geoms])
    if isinstance(geometry, GeometryCollection):
        return GeometryCollection([_orient_for_geography(g) for g in geometry.geoms])
    return geometry


def _geojson_to_wkb(geometry: dict, srid: int, column_type: str) -> bytes:
    try:
        import shapely
        from shapely.geometry import shape
        from shapely.ops import transform

        value = shape(geometry)
        # Both column types may carry a non-WGS84 SRID (geography allows other
        # geodetic ones such as 4269), so reproject whenever the SRID differs.
        if srid not in (0, 4326):
            transformer = _transformer(4326, srid)
            with _TRANSFORM_LOCK:
                value = transform(transformer.transform, value)
        if column_type == "geography":
            value = _orient_for_geography(value)
        return shapely.to_wkb(value, output_dimension=2)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(400, f"Could not encode SQL Server geometry: {exc}") from exc


def _bbox_envelope_wkt(
    bbox: tuple[float, float, float, float], srid: int, column_type: str
) -> tuple[str, int]:
    """Build a counter-clockwise WKT polygon envelope and SRID for SQL Server."""
    min_x, min_y, max_x, max_y = bbox
    # SQL Server geography treats single edges spanning >= 180 deg of longitude
    # as ambiguous/antipodal; subdivide wide longitudinal spans into <= 90 deg
    # segments while keeping a simple 4-corner ring for narrower extents.
    if column_type == "geography" and (max_x - min_x) >= 180.0:
        steps = max(2, int((max_x - min_x) // 90.0) + 1)
        xs = [min_x + (max_x - min_x) * idx / steps for idx in range(steps + 1)]
        ring = [(x, min_y) for x in xs] + [(x, max_y) for x in reversed(xs)] + [(min_x, min_y)]
    else:
        ring = [
            (min_x, min_y),
            (max_x, min_y),
            (max_x, max_y),
            (min_x, max_y),
            (min_x, min_y),
        ]
    target_srid = srid
    if target_srid not in (0, 4326):
        transformer = _transformer(4326, target_srid)
        with _TRANSFORM_LOCK:
            ring = [transformer.transform(x, y) for x, y in ring]
    coords = ", ".join(f"{x} {y}" for x, y in ring)
    return f"POLYGON(({coords}))", target_srid


def _clip_geometry_wkt(geometry: dict[str, Any], srid: int, column_type: str) -> tuple[str, int]:
    """Serialize a WGS84 GeoJSON clip Polygon/MultiPolygon into SQL Server WKT."""
    if srid not in (0, 4326):
        transformer = _transformer(4326, srid)

        def _transform_point(x: float, y: float) -> tuple[float, float]:
            with _TRANSFORM_LOCK:
                return transformer.transform(x, y)

        return (
            geojson_filter_to_wkt(
                geometry, column_type=column_type, transform_point=_transform_point
            ),
            srid,
        )
    return geojson_filter_to_wkt(geometry, column_type=column_type), srid


def _resolve_view_table_info(
    cur: Any,
    schema_name: str,
    table: str,
    request_geometry_column: Optional[str],
    view: Optional[SavedViewDefinition],
) -> dict[str, Any]:
    """Resolve table catalog metadata while binding spatial views to one geometry column."""
    if view is not None and view.spatial_filter is not None and view.geometry_column is None:
        info = _table_info(cur, schema_name, table, None)
        if (
            request_geometry_column is not None
            and request_geometry_column != info["geometry_column"]
        ):
            raise HTTPException(
                403,
                (
                    f"Saved view '{view.name}' enforces its spatial filter on geometry column "
                    f"'{info['geometry_column']}', not '{request_geometry_column}'."
                ),
            )
        return info
    effective_geometry_column = (
        view.geometry_column
        if (view is not None and view.geometry_column is not None)
        else request_geometry_column
    )
    return _table_info(cur, schema_name, table, effective_geometry_column)


@router.get("/views")
def mssql_views(
    schema_name: Optional[str] = None,
    table: Optional[str] = None,
) -> dict[str, Any]:
    """List server-configured saved view metadata summaries for SQL Server layers."""
    store = load_saved_view_store()
    caller = get_current_caller()
    items = []
    for view in store.views.values():
        if schema_name is not None and view.schema_name != schema_name:
            continue
        if table is not None and view.table != table:
            continue
        if not is_caller_authorized_for_view(view, caller):
            continue
        is_exempt = bool(
            view.own_features_only and caller is not None and caller.has_any_role(view.exempt_roles)
        )
        items.append(serialize_view_summary(view, is_exempt=is_exempt))
    items.sort(key=lambda entry: entry["name"])
    return {
        "views": items,
        "require_view": store.effective_require_view_for(MSSQL_REQUIRE_VIEW_ENV),
        "require_view_for_tables": sorted(store.require_view_for_tables),
    }


@router.get("/views/{view_name}")
def mssql_view_detail(view_name: str) -> dict[str, Any]:
    """Return metadata for a single server-configured saved view."""
    store = load_saved_view_store()
    view = store.views.get(view_name.strip())
    caller = get_current_caller()
    if view is None or not is_caller_authorized_for_view(view, caller):
        raise HTTPException(404, f"Saved view not found: {view_name}")
    is_exempt = bool(
        view.own_features_only and caller is not None and caller.has_any_role(view.exempt_roles)
    )
    return {"view": serialize_view_summary(view, is_exempt=is_exempt)}


@router.post("/read")
def mssql_read(request: MssqlReadRequest) -> dict[str, Any]:
    session = _get_session(request.session_id)
    limit = db_max_features()
    bbox = validate_bbox(request.bbox)
    caller = get_current_caller()
    view = resolve_saved_view(
        request.view_name,
        schema_name=request.schema_name,
        table=request.table,
        geometry_column=request.geometry_column,
        caller=caller,
        require_view_env=MSSQL_REQUIRE_VIEW_ENV,
    )
    if view is not None and view.capabilities and view.capabilities.get("query") is False:
        raise HTTPException(
            403,
            f"Saved view '{view.name}' does not allow querying features.",
        )
    compiled_view: Optional[CompiledViewPredicate] = None
    try:
        with _connection(session) as conn:
            cur = conn.cursor()
            info = _resolve_view_table_info(
                cur,
                request.schema_name,
                request.table,
                request.geometry_column,
                view,
            )
            if view is not None:
                compiled_view = compile_tsql_view_predicate(
                    view,
                    info,
                    caller,
                    bbox_wkt_builder=_bbox_envelope_wkt,
                    geometry_wkt_builder=_clip_geometry_wkt,
                )
            pk = info["primary_key"]
            # Always fetch all table columns so row_state_hash matches the write
            # endpoint even when excluded_fields or a view field allowlist omits
            # columns from the response.
            read_columns = list(info["columns"])
            selected_columns = (
                (", " + ", ".join(_q(c) for c in read_columns)) if read_columns else ""
            )
            geom = _q(info["geometry_column"])
            params: list[Any] = [limit + 1]
            where_parts: list[str] = []
            if compiled_view is not None and compiled_view.clause is not None:
                where_parts.append(compiled_view.clause)
                params.extend(compiled_view.params)
            if bbox is not None:
                envelope_wkt, envelope_srid = _bbox_envelope_wkt(
                    bbox, info["srid"], info["column_type"]
                )
                spatial_type = "geography" if info["column_type"] == "geography" else "geometry"
                where_parts.append(f"{geom}.STIntersects({spatial_type}::STGeomFromText(?, ?)) = 1")
                params.extend((envelope_wkt, envelope_srid))
            where_clause = (" WHERE " + " AND ".join(where_parts)) if where_parts else ""
            sql = (
                f"SELECT TOP (?) {geom}.STAsBinary(), {geom}.STSrid"
                f"{selected_columns} FROM {_q(request.schema_name)}.{_q(request.table)}"
                f"{where_clause}"
            )
            cur.execute(sql, tuple(params))
            rows = cur.fetchall()
        if len(rows) > limit:
            raise feature_limit_error(limit, "editable layers")
        allowed_fields = compiled_view.allowed_fields if compiled_view is not None else None
        excluded_set = set(request.excluded_fields)
        pk_visible = pk is not None and (allowed_fields is None or pk in allowed_fields)
        use_keyed_row_hash = view is not None and allowed_fields is not None
        features = []
        row_hashes: dict[str, str] = {}
        for row in rows:
            raw = {col: json_safe(val) for col, val in zip(read_columns, row[2:], strict=True)}
            props = {
                k: v
                for k, v in raw.items()
                if k not in excluded_set and (allowed_fields is None or k in allowed_fields)
            }
            geometry = _wkb_to_geojson(
                row[0], int(row[1]) if row[1] is not None else 0, info["column_type"]
            )
            feature = {
                "type": "Feature",
                "geometry": geometry,
                "properties": props,
            }
            if pk_visible and pk is not None and raw.get(pk) is not None:
                feature["id"] = raw[pk]
                if use_keyed_row_hash and view is not None:
                    row_hashes[str(raw[pk])] = keyed_row_state_hash(
                        geometry, raw, view_name=view.name
                    )
                else:
                    row_hashes[str(raw[pk])] = row_state_hash(geometry, raw)
            features.append(feature)
        response: dict[str, Any] = {
            "geojson": {"type": "FeatureCollection", "features": features},
            "schema": request.schema_name,
            "table": request.table,
            "geometry_column": info["geometry_column"],
            "column_type": info["column_type"],
            "srid": info["srid"],
            "primary_key": pk if pk_visible else None,
            "primary_key_columns": info.get("primary_key_columns", []),
            "mixed_geometry": info.get("mixed_geometry", False),
            "mixed_srid": info.get("mixed_srid", False),
            "feature_count": len(features),
            "row_hashes": row_hashes,
        }
        if view is not None and compiled_view is not None:
            caps_override: Optional[dict[str, bool]] = None
            if not pk_visible:
                caps_override = dict(view.capabilities or {})
                caps_override["create"] = False
                caps_override["update"] = False
                caps_override["delete"] = False
            response["view"] = serialize_view_summary(
                view,
                is_exempt=compiled_view.is_exempt,
                capabilities_override=caps_override,
            )
        return response
    except HTTPException:
        raise
    except Exception as exc:
        msg = scrub_secrets(str(exc), session.sensitive())
        logger.error("SQL Server read failed: %s", msg)
        raise HTTPException(400, f"Could not read table: {msg}") from exc


@router.post("/write")
def mssql_write(request: MssqlWriteRequest) -> dict[str, Any]:
    caller = get_current_caller()
    try:
        view = resolve_saved_view(
            request.view_name,
            schema_name=request.schema_name,
            table=request.table,
            geometry_column=request.geometry_column,
            caller=caller,
            require_view_env=MSSQL_REQUIRE_VIEW_ENV,
        )
    except HTTPException as exc:
        raise MssqlWriteRolledBack(exc.status_code, exc.detail) from exc
    submitted = request.geojson.get("features")
    # Deleting every loaded feature is a valid save: with a non-empty baseline the
    # diff deletes exactly those rows. Without one, an empty payload stays an error.
    features = (
        []
        if request.baseline_keys and isinstance(submitted, list) and not submitted
        else require_features(request.geojson)
    )
    session = _get_session(request.session_id)
    inserted = updated = deleted = 0
    skipped: list[str] = []
    with _connection(session) as conn:
        commit_attempted = False
        try:
            cur = conn.cursor()
            info = _resolve_view_table_info(
                cur,
                request.schema_name,
                request.table,
                request.geometry_column,
                view,
            )
            pk = info["primary_key"]
            if pk is None:
                primary_key_columns = info.get("primary_key_columns", [])
                reason = (
                    f"composite primary key ({', '.join(primary_key_columns)})"
                    if len(primary_key_columns) > 1
                    else "no single-column primary key"
                )
                raise HTTPException(
                    400,
                    f"{request.schema_name}.{request.table} has {reason}; write-back requires one.",
                )
            compiled_view: Optional[CompiledViewPredicate] = None
            if view is not None:
                compiled_view = compile_tsql_view_predicate(
                    view,
                    info,
                    caller,
                    bbox_wkt_builder=_bbox_envelope_wkt,
                    geometry_wkt_builder=_clip_geometry_wkt,
                )
                if (
                    compiled_view.allowed_fields is not None
                    and pk not in compiled_view.allowed_fields
                ):
                    raise HTTPException(
                        403,
                        f"Saved view '{view.name}' excludes the primary key '{pk}' "
                        "and is read-only.",
                    )
                validate_features_against_view(
                    features,
                    view=view,
                    compiled_view=compiled_view,
                    table_columns=set(info["columns"]),
                    primary_key=pk,
                    caller=caller,
                )
            effective_capabilities = resolve_effective_capabilities(
                view.capabilities if view is not None else None,
                request.capabilities,
            )
            table_sql = f"{_q(request.schema_name)}.{_q(request.table)}"
            view_where_sql = (
                f" WHERE {compiled_view.clause}"
                if compiled_view is not None and compiled_view.clause is not None
                else ""
            )
            view_where_params = compiled_view.params if compiled_view is not None else ()
            if view_where_params:
                cur.execute(
                    f"SELECT COUNT_BIG(*) FROM {table_sql}{view_where_sql}", view_where_params
                )
            else:
                cur.execute(f"SELECT COUNT_BIG(*) FROM {table_sql}{view_where_sql}")
            limit = db_max_features()
            if cur.fetchone()[0] > limit:
                raise feature_limit_error(limit, "editable write-back")
            writable = [
                column
                for column in info["writable"]
                if compiled_view is None
                or compiled_view.allowed_fields is None
                or column in compiled_view.allowed_fields
            ]
            cols = info["columns"]
            lock_hint = " WITH (UPDLOCK, HOLDLOCK)" if request.expected_row_hashes else ""
            query = (
                f"SELECT {_q(pk)}, {_q(info['geometry_column'])}.STAsBinary(), "
                f"{_q(info['geometry_column'])}.STSrid, "
                f"{', '.join(_q(column) for column in cols)} FROM {table_sql}{lock_hint}"
                f"{view_where_sql}"
            )
            if view_where_params:
                cur.execute(query, view_where_params)
            else:
                cur.execute(query)
            existing = {}
            for row in cur.fetchall():
                values = {c: json_safe(v) for c, v in zip(cols, row[3:], strict=True)}
                existing[json_safe(row[0])] = (
                    _wkb_to_geojson(
                        row[1], int(row[2]) if row[2] is not None else 0, info["column_type"]
                    ),
                    values,
                )
            diff = plan_feature_diff(
                features,
                primary_key=pk,
                writable_columns=writable,
                existing_rows=existing,
                pk_is_generated=info["pk_is_generated"],
                insert_explicit_key=not info["pk_is_identity"],
                baseline_keys=request.baseline_keys,
                capabilities=effective_capabilities,
                table_label=f"{request.schema_name}.{request.table}",
                unchanged_geometry_keys=request.unchanged_geometry_keys,
                changed_columns=(
                    {item.key: item.columns for item in request.changed_columns}
                    if request.changed_columns is not None
                    else None
                ),
            )
            submitted_missing_expected_keys = []
            if request.expected_row_hashes:
                submitted_keys = set()
                for feature in features:
                    props = feature.get("properties") or {}
                    fkey = props.get(pk)
                    if fkey is None:
                        fkey = feature.get("id")
                    if fkey is not None:
                        submitted_keys.add(fkey)
                        if fkey not in existing and str(fkey) in request.expected_row_hashes:
                            submitted_missing_expected_keys.append(fkey)
                if view is not None and request.baseline_keys:
                    for bkey in request.baseline_keys:
                        if (
                            bkey not in submitted_keys
                            and bkey not in existing
                            and str(bkey) in request.expected_row_hashes
                        ):
                            submitted_missing_expected_keys.append(bkey)
            use_keyed_row_hash = (
                view is not None
                and compiled_view is not None
                and compiled_view.allowed_fields is not None
            )
            occ_hash_fn = (
                (lambda g, p: keyed_row_state_hash(g, p, view_name=view.name))
                if use_keyed_row_hash and view is not None
                else row_state_hash
            )
            check_optimistic_concurrency(
                existing,
                request.expected_row_hashes,
                [change.key for change in diff.updates]
                + list(diff.deletes)
                + submitted_missing_expected_keys,
                hash_fn=occ_hash_fn,
            )
            skipped_set = set(diff.skipped_fields)
            if view is not None and view.own_features_only:
                skipped_set.discard(view.creator_column)
            skipped = sorted(skipped_set)
            # Only updates that actually write geometry, and inserts, can store
            # coordinates under an unsafe SRID; the UPDATE below emits the
            # geometry SET under the same `geometry_changed` condition.
            needs_geometry_write = any(
                change.geometry_changed and change.geometry is not None for change in diff.updates
            ) or any(change.geometry is not None for change in diff.inserts)
            if needs_geometry_write and info.get("mixed_srid", False):
                raise HTTPException(
                    400,
                    f"Cannot write geometry to {request.schema_name}.{request.table}: "
                    "rows use mixed SRIDs.",
                )
            if needs_geometry_write and info["srid"] == 0:
                raise HTTPException(
                    400,
                    f"Cannot write geometry to {request.schema_name}.{request.table}: "
                    "the native SRID is unknown (0). Set a known SRID before inserting "
                    "or editing geometries.",
                )
            geom = _q(info["geometry_column"])
            table = f"{_q(request.schema_name)}.{_q(request.table)}"
            expr = f"{info['column_type']}::STGeomFromWKB(?, {int(info['srid'])})"
            types = info["column_types"]
            touched_keys: list[Any] = []

            if view is not None:
                explicit_insert_keys = [
                    change.key for change in diff.inserts if change.key is not None
                ]
                if explicit_insert_keys:
                    for start in range(0, len(explicit_insert_keys), 1000):
                        chunk = [
                            _bind_value(k, types[pk])
                            for k in explicit_insert_keys[start : start + 1000]
                        ]
                        cur.execute(
                            f"SELECT {_q(pk)} FROM {table} "
                            f"WHERE {_q(pk)} IN ({','.join('?' for _ in chunk)})",
                            chunk,
                        )
                        if cur.fetchall():
                            raise HTTPException(
                                403,
                                f"Write rejected: cannot modify feature(s) outside saved view "
                                f"'{view.name}'.",
                            )

            for change in diff.updates:
                update_values = dict(change.values)
                if (
                    view is not None
                    and compiled_view is not None
                    and view.own_features_only
                    and not compiled_view.is_exempt
                ):
                    update_values.pop(view.creator_column, None)
                sets = []
                params = []
                if change.geometry_changed:
                    sets.append(f"{geom} = " + (expr if change.geometry is not None else "NULL"))
                    if change.geometry is not None:
                        params.append(
                            _geojson_to_wkb(change.geometry, info["srid"], info["column_type"])
                        )
                for c, v in update_values.items():
                    sets.append(f"{_q(c)} = ?")
                    params.append(_bind_value(v, types[c]))
                bound_pk = _bind_value(change.key, types[pk])
                params.append(bound_pk)
                if compiled_view is not None and compiled_view.clause is not None:
                    params.extend(compiled_view.params)
                    cur.execute(
                        f"SET NOCOUNT OFF; UPDATE {table} SET {', '.join(sets)} "
                        f"WHERE {_q(pk)} = ? AND ({compiled_view.clause})",
                        params,
                    )
                    if cur.rowcount == 0:
                        assert view is not None
                        raise HTTPException(
                            403,
                            f"Cannot update feature '{change.key}' outside saved view "
                            f"'{view.name}'.",
                        )
                else:
                    cur.execute(f"UPDATE {table} SET {', '.join(sets)} WHERE {_q(pk)} = ?", params)
                if view is not None:
                    touched_keys.append(bound_pk)
                updated += 1
            for change in diff.inserts:
                insert_values = dict(change.values)
                if (
                    view is not None
                    and compiled_view is not None
                    and view.own_features_only
                    and caller is not None
                ):
                    if not compiled_view.is_exempt:
                        insert_values[view.creator_column] = caller.user
                    elif insert_values.get(view.creator_column) is None:
                        insert_values[view.creator_column] = caller.user
                insert_cols = list(insert_values)
                params = []
                geom_expr = expr if change.geometry is not None else "NULL"
                if change.geometry is not None:
                    params.append(
                        _geojson_to_wkb(change.geometry, info["srid"], info["column_type"])
                    )
                params.extend(_bind_value(v, types[c]) for c, v in insert_values.items())
                if change.key is not None:
                    insert_cols.append(pk)
                    params.append(_bind_value(change.key, types[pk]))
                cols_sql = ", ".join([geom] + [_q(c) for c in insert_cols])
                vals_sql = ", ".join(
                    [geom_expr] + ["?"] * (len(params) - (1 if change.geometry is not None else 0))
                )
                if view is not None:
                    pk_var_type = _tsql_pk_table_var_type(types.get(pk, ""))
                    if pk_var_type is not None:
                        # OUTPUT ... INTO a table variable works even when the
                        # target table has enabled triggers (bare OUTPUT without
                        # INTO fails with SQL Server error 334). SET NOCOUNT ON
                        # suppresses the INSERT rowcount result set so pyodbc's
                        # fetchone() reads the final SELECT, and SET NOCOUNT OFF
                        # restores normal rowcount reporting for later statements.
                        cur.execute(
                            f"DECLARE @inserted_keys TABLE ([pk] {pk_var_type}); "
                            "SET NOCOUNT ON; "
                            f"INSERT INTO {table} ({cols_sql}) "
                            f"OUTPUT INSERTED.{_q(pk)} INTO @inserted_keys([pk]) "
                            f"VALUES ({vals_sql}); "
                            "SET NOCOUNT OFF; "
                            "SELECT [pk] FROM @inserted_keys;",
                            params,
                        )
                        returned = cur.fetchone()
                    elif change.key is not None:
                        cur.execute(f"INSERT INTO {table} ({cols_sql}) VALUES ({vals_sql})", params)
                        returned = (_bind_value(change.key, types[pk]),)
                    else:
                        cur.execute(
                            f"INSERT INTO {table} ({cols_sql}) OUTPUT INSERTED.{_q(pk)} "
                            f"VALUES ({vals_sql})",
                            params,
                        )
                        returned = cur.fetchone()
                    if returned is None:
                        raise HTTPException(
                            403,
                            f"Write rejected: inserted feature could not be verified "
                            f"against saved view '{view.name}'.",
                        )
                    touched_keys.append(returned[0])
                else:
                    cur.execute(f"INSERT INTO {table} ({cols_sql}) VALUES ({vals_sql})", params)
                inserted += 1

            view_param_count = len(compiled_view.params) if compiled_view is not None else 0
            scoped_batch_size = max(1, min(1000, MSSQL_MAX_STATEMENT_PARAMS - view_param_count))

            for start in range(0, len(diff.deletes), scoped_batch_size):
                keys = [
                    _bind_value(k, types[pk])
                    for k in diff.deletes[start : start + scoped_batch_size]
                ]
                if compiled_view is not None and compiled_view.clause is not None:
                    cur.execute(
                        f"SET NOCOUNT OFF; DELETE FROM {table} "
                        f"WHERE {_q(pk)} IN ({','.join('?' for _ in keys)}) "
                        f"AND ({compiled_view.clause})",
                        [*keys, *compiled_view.params],
                    )
                    chunk_deleted = max(cur.rowcount, 0)
                    deleted += chunk_deleted
                    if chunk_deleted < len(keys):
                        cur.execute(
                            f"SELECT {_q(pk)} FROM {table} "
                            f"WHERE {_q(pk)} IN ({','.join('?' for _ in keys)})",
                            keys,
                        )
                        if cur.fetchall():
                            assert view is not None
                            raise HTTPException(
                                403,
                                f"Cannot delete feature(s) outside saved view '{view.name}'.",
                            )
                else:
                    cur.execute(
                        f"DELETE FROM {table} WHERE {_q(pk)} IN ({','.join('?' for _ in keys)})",
                        keys,
                    )
                    deleted += max(cur.rowcount, 0)

            # Verify every inserted or updated row against the compiled view
            # predicate AFTER all mutations (including deletes and any AFTER
            # triggers) right before committing.
            if (
                view is not None
                and compiled_view is not None
                and compiled_view.clause is not None
                and touched_keys
            ):
                deduped_touched: list[Any] = []
                seen_safe_keys: set[Any] = set()
                for key in touched_keys:
                    safe_key = json_safe(key)
                    if safe_key not in seen_safe_keys:
                        seen_safe_keys.add(safe_key)
                        deduped_touched.append(key)
                for start in range(0, len(deduped_touched), scoped_batch_size):
                    chunk = deduped_touched[start : start + scoped_batch_size]
                    cur.execute(
                        f"SELECT {_q(pk)}, CASE WHEN ({compiled_view.clause}) THEN 1 ELSE 0 END "
                        f"FROM {table} WHERE {_q(pk)} IN ({','.join('?' for _ in chunk)})",
                        (*compiled_view.params, *chunk),
                    )
                    verified_map = {json_safe(row[0]): bool(row[1]) for row in cur.fetchall()}
                    violations = [
                        key for key in chunk if not verified_map.get(json_safe(key), False)
                    ]
                    if violations:
                        sample = ", ".join(str(json_safe(k)) for k in violations[:5])
                        raise HTTPException(
                            403,
                            f"Write rejected: feature(s) {sample} would fall outside "
                            f"saved view '{view.name}'.",
                        )

            commit_attempted = True
            conn.commit()
        except HTTPException as exc:
            rolled_back = _safe_rollback(conn, session.sensitive())
            if rolled_back and not commit_attempted:
                raise MssqlWriteRolledBack(exc.status_code, exc.detail) from exc
            raise
        except Exception as exc:
            rolled_back = _safe_rollback(conn, session.sensitive())
            msg = scrub_secrets(str(exc), session.sensitive())
            logger.error("SQL Server write-back failed: %s", msg)
            if rolled_back and not commit_attempted:
                raise MssqlWriteRolledBack(400, f"Write-back failed: {msg}") from exc
            raise HTTPException(400, f"Write-back failed: {msg}") from exc
    messages = [
        f"Saved {len(features)} feature(s) to {request.schema_name}.{request.table} "
        f"({inserted} inserted, {updated} updated, {deleted} deleted)"
    ]
    if skipped:
        messages.append("Skipped fields without a matching column: " + ", ".join(skipped))
    return {
        "schema": request.schema_name,
        "table": request.table,
        "feature_count": len(features),
        "inserted": inserted,
        "updated": updated,
        "deleted": deleted,
        "messages": messages,
        "skipped_fields": skipped,
    }
